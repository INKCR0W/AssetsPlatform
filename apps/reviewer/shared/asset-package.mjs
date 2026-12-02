import {createSourceAnimation, imageDimensions, parseGLB, PREVIEW_LIMITS} from '../viewer.mjs';

const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;
const GLB_MAGIC = 0x46546c67;
export const MAX_ZIP_BYTES = 256 * 1024 * 1024;
export const MAX_ZIP_FILES = 2048;
export const ZIP_END_BYTES = 22;
const ZIP_LOCAL_HEADER_BYTES = 30;
const ZIP_DIRECTORY_HEADER_BYTES = 46;
const MAX_CURVE_VALUES = 1024 * 1024;
const UNLIT_EXTENSION = 'KHR_materials_unlit';
const textureInfoKeys = new Map([
  ['baseColor', 'baseColorTexture'],
  ['normal', 'normalTexture'],
  ['metallicRoughness', 'metallicRoughnessTexture'],
  ['emissive', 'emissiveTexture']
]);
export const TEXTURE_CHANNELS = Object.freeze([...textureInfoKeys.keys()]);
export const PORTABLE_SHADER_MODES = Object.freeze(['pbr', 'unlit']);
export const UNITY_SHADER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const TRACK_TYPES = {translation:['VEC3',3], rotation:['VEC4',4], scale:['VEC3',3]};
const interpolationModes = new Set(['LINEAR','STEP','CUBICSPLINE']);
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8',{fatal:true});
const align4 = size => Math.ceil(size / 4) * 4;

function modelBytes(input) {
  const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : input;
  if (!(bytes instanceof Uint8Array)) throw TypeError('需要二进制文件');
  return bytes;
}

function unpackGLB(input) {
  const bytes = modelBytes(input);
  if (bytes.length < 28 || bytes.length > PREVIEW_LIMITS.downloadBytes) throw Error('GLB 文件大小超出支持范围');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const jsonLength = view.getUint32(12,true);
  const binHeader = 20 + jsonLength;
  if (view.getUint32(0,true) !== GLB_MAGIC || view.getUint32(4,true) !== 2 ||
      view.getUint32(8,true) !== bytes.length || view.getUint32(16,true) !== JSON_CHUNK ||
      !jsonLength || jsonLength % 4 || jsonLength > PREVIEW_LIMITS.jsonBytes || binHeader + 8 > bytes.length ||
      view.getUint32(binHeader + 4,true) !== BIN_CHUNK) throw Error('仅支持自包含 GLB 2.0 文件');
  const binLength = view.getUint32(binHeader,true);
  const binEnd = binHeader + 8 + binLength;
  if (binEnd > bytes.length || binLength % 4) throw Error('GLB 二进制区块不完整');
  const binary = bytes.subarray(binHeader + 8,binEnd);
  for (let offset = binEnd; offset < bytes.length;) {
    if (offset + 8 > bytes.length) throw Error('GLB 扩展区块不完整');
    const length = view.getUint32(offset,true);
    const type = view.getUint32(offset + 4,true);
    offset += 8 + length;
    if (offset > bytes.length || length % 4 || type === JSON_CHUNK || type === BIN_CHUNK) {
      throw Error('GLB 扩展区块无效');
    }
  }
  const document = JSON.parse(decoder.decode(bytes.subarray(20,binHeader)));
  for (const key of ['materials','animations','nodes','skins','scenes','bufferViews','accessors','images',
    'extensionsUsed','extensionsRequired']) {
    if (document?.[key] !== undefined && !Array.isArray(document[key])) throw Error('GLB 数据结构无效：' + key);
  }
  const buffer = document?.buffers?.[0];
  if (document?.asset?.version !== '2.0' || !Array.isArray(document.buffers) || document.buffers.length !== 1 ||
      !buffer || buffer.uri !== undefined ||
      !Number.isSafeInteger(buffer.byteLength) || buffer.byteLength < 0 || binary.length < buffer.byteLength ||
      binary.length - buffer.byteLength > 3 ||
      (document.images || []).some(image => image?.uri !== undefined && !/^data:image\/(?:png|jpeg);base64,/.test(image.uri))) {
    throw Error('GLB 含外部依赖或无效的内嵌缓冲区');
  }
  return {bytes,document,binary:binary.subarray(0,buffer.byteLength),extraChunks:bytes.subarray(binEnd),curveValues:0};
}

function combine(parts, size = parts.reduce((total,part) => total + part.length,0)) {
  const result = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    result.set(part,offset);
    offset += part.length;
  }
  return result;
}

function binaryBuilder(document, binary) {
  const parts = [binary];
  let size = binary.length;
  return {
    addView(bytes) {
      const byteOffset = align4(size);
      const padding = byteOffset - size;
      size = byteOffset + bytes.length;
      if (size > PREVIEW_LIMITS.downloadBytes) throw Error('组装后模型文件过大');
      parts.push(new Uint8Array(padding),bytes);
      return (document.bufferViews ||= []).push({buffer:0,byteOffset,byteLength:bytes.length}) - 1;
    },
    finish() {
      document.buffers[0].byteLength = size;
      return combine(parts,align4(size));
    }
  };
}

function packGLB(document, binary, extraChunks) {
  const json = encoder.encode(JSON.stringify(document));
  const jsonLength = align4(json.length);
  const binHeader = 20 + jsonLength;
  const binEnd = binHeader + 8 + binary.length;
  const size = binEnd + extraChunks.length;
  if (jsonLength > PREVIEW_LIMITS.jsonBytes || size > PREVIEW_LIMITS.downloadBytes) throw Error('组装后模型文件过大');
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  view.setUint32(0,GLB_MAGIC,true);
  view.setUint32(4,2,true);
  view.setUint32(8,size,true);
  view.setUint32(12,jsonLength,true);
  view.setUint32(16,JSON_CHUNK,true);
  bytes.fill(0x20,20,binHeader);
  bytes.set(json,20);
  view.setUint32(binHeader,binary.length,true);
  view.setUint32(binHeader + 4,BIN_CHUNK,true);
  bytes.set(binary,binHeader + 8);
  bytes.set(extraChunks,binEnd);
  return bytes;
}

function usedMaterialIndices(document) {
  const hasScene = Boolean(document.scenes?.[document.scene ?? 0]);
  const meshIndices = hasScene || document.nodes?.length
    ? Array.from(visibleSceneNodes(document), index => document.nodes[index].mesh)
    : (document.meshes || []).map((_, index) => index);
  const indices = new Set();
  for (const meshIndex of new Set(meshIndices)) {
    for (const primitive of document.meshes?.[meshIndex]?.primitives || []) {
      const {material, mode = 4} = primitive;
      if ([4,5,6].includes(mode) && Number.isSafeInteger(material) && document.materials?.[material]) {
        indices.add(material);
      }
    }
  }
  return indices;
}

export function inspectModel(input, {configuration = false} = {}) {
  const {document} = unpackGLB(input);
  const names = (entries, prefix) => entries.map((entry,index) => ({
    index,label:typeof entry?.name === 'string' && entry.name.trim() ? entry.name : `${prefix} ${index + 1}`
  }));
  return {
    materials:names(document.materials || [],'材质'),clips:names(document.animations || [],'动画'),
    ...(configuration ? {usedMaterialIndices:[...usedMaterialIndices(document)]} : {})
  };
}

function markUnityMaterial(material, materialIndex, shaderId, names) {
  const prefix = `AssetsPlatformMaterial_${materialIndex}`;
  let materialMarker = prefix;
  for (let suffix = 2; names.has(materialMarker.toLowerCase()); suffix++) materialMarker = `${prefix}_${suffix}`;
  names.add(materialMarker.toLowerCase());

  const {name, extras} = material;
  const sourceExtras = extras && typeof extras === 'object' && !Array.isArray(extras)
    ? extras : (extras === undefined ? {} : {sourceExtras:extras});
  material.name = materialMarker;
  material.extras = {...sourceExtras, assetPlatformUnityShader:{shaderId, sourceName:name}};
  return {materialIndex, materialMarker, shaderId};
}

function applyShaders(document, shaders, usedMaterials) {
  if (!Array.isArray(shaders) || shaders.length > PREVIEW_LIMITS.materials ||
      new Set(shaders.map(entry => entry?.materialIndex)).size !== shaders.length) {
    throw Error('所选着色器材质槽重复或无效');
  }
  const unityMaterials = [];
  if (!shaders.length) return {changed:false, unityMaterials};
  const materialNames = new Set(document.materials?.flatMap(material =>
    typeof material?.name === 'string' ? [material.name.toLowerCase()] : []));
  let modeChanged = false;
  for (const entry of shaders) {
    const {materialIndex, mode, unityShaderId} = entry || {};
    if (!usedMaterials.has(materialIndex) || !PORTABLE_SHADER_MODES.includes(mode)) throw Error('所选着色器或材质槽无效');
    const material = document.materials[materialIndex];
    const extensions = material.extensions;
    if (extensions !== undefined && (!extensions || Array.isArray(extensions) || typeof extensions !== 'object')) {
      throw Error('模型材质扩展无效');
    }
    const isUnlit = Boolean(extensions && Object.hasOwn(extensions, UNLIT_EXTENSION));
    if (mode === 'unlit' && !isUnlit) {
      (material.extensions ||= {})[UNLIT_EXTENSION] = {};
      modeChanged = true;
    } else if (mode === 'pbr' && isUnlit) {
      delete extensions[UNLIT_EXTENSION];
      if (!Object.keys(extensions).length) delete material.extensions;
      modeChanged = true;
    }
    if (unityShaderId === undefined) continue;
    if (typeof unityShaderId !== 'string' || !UNITY_SHADER_ID_PATTERN.test(unityShaderId)) {
      throw Error('Unity 着色器标识无效');
    }
    unityMaterials.push(markUnityMaterial(material,materialIndex,unityShaderId,materialNames));
  }
  if (modeChanged) updateUnlitDeclaration(document);
  unityMaterials.sort((a,b) => a.materialIndex - b.materialIndex);
  return {changed:modeChanged || unityMaterials.length > 0, unityMaterials};
}

function updateUnlitDeclaration(document) {
  if (document.materials.some(material => material?.extensions && Object.hasOwn(material.extensions, UNLIT_EXTENSION))) {
    if (!(document.extensionsUsed ||= []).includes(UNLIT_EXTENSION)) document.extensionsUsed.push(UNLIT_EXTENSION);
  } else {
    for (const key of ['extensionsUsed','extensionsRequired']) {
      if (!document[key]) continue;
      const remaining = document[key].filter(extension => extension !== UNLIT_EXTENSION);
      if (remaining.length) document[key] = remaining;
      else delete document[key];
    }
  }
}

function replaceTexture(document, builder, texture, usedMaterials) {
  const {materialIndex,mimeType,channel = 'baseColor'} = texture || {};
  const material = usedMaterials.has(materialIndex) && document.materials[materialIndex];
  const bytes = modelBytes(texture?.bytes);
  if (!material || !['image/png','image/jpeg'].includes(mimeType) || bytes.length > PREVIEW_LIMITS.imageBytes) {
    throw Error('贴图格式、大小或材质槽无效');
  }
  imageDimensions(new Uint8Array(bytes).buffer,mimeType);
  const infoKey = textureInfoKeys.get(channel);
  const owner = channel === 'baseColor' || channel === 'metallicRoughness'
    ? (material.pbrMetallicRoughness ||= {}) : material;
  const previous = owner[infoKey];
  const coord = previous?.extensions?.KHR_texture_transform?.texCoord ?? previous?.texCoord ?? 0;
  const primitives = (document.meshes || []).flatMap(mesh => mesh.primitives || []);
  const targets = primitives.filter(primitive => primitive.material === materialIndex);
  if (coord !== 0 || !targets.length || targets.some(primitive => primitive.attributes?.TEXCOORD_0 === undefined)) {
    throw Error('所选材质槽未使用可预览的 UV0');
  }
  const image = (document.images ||= []).push({bufferView:builder.addView(bytes),mimeType}) - 1;
  const sampler = document.textures?.[previous?.index]?.sampler;
  const index = (document.textures ||= []).push(sampler == null ? {source:image} : {source:image,sampler}) - 1;
  owner[infoKey] = {...previous,index};
  if (channel === 'emissive' && !previous && material.emissiveFactor === undefined) {
    material.emissiveFactor = [1,1,1];
  }
}

function accessorRows(asset,index,type,width) {
  const accessor = asset.document.accessors?.[index];
  const buffer = asset.document.bufferViews?.[accessor?.bufferView];
  const count = accessor?.count;
  const bufferOffset = buffer?.byteOffset ?? 0;
  const start = bufferOffset + (accessor?.byteOffset ?? 0);
  const stride = buffer?.byteStride ?? width * 4;
  const end = start + (count - 1) * stride + width * 4;
  if (!accessor || accessor.type !== type || accessor.componentType !== 5126 || accessor.sparse ||
      !buffer || buffer.buffer !== 0 || !Number.isSafeInteger(count) || count < 1 ||
      !Number.isSafeInteger(bufferOffset) || bufferOffset < 0 || !Number.isSafeInteger(buffer.byteLength) ||
      !Number.isSafeInteger(stride) || stride < width * 4 || stride % 4 ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start % 4 ||
      start < bufferOffset || end > bufferOffset + buffer.byteLength || end > asset.binary.length) {
    throw Error('动画只有在使用有效的内嵌浮点曲线时才能预览或复制');
  }
  asset.curveValues += count * width;
  if (asset.curveValues > MAX_CURVE_VALUES) throw Error('动画曲线超出处理容量');
  const view = new DataView(asset.binary.buffer,asset.binary.byteOffset,asset.binary.length);
  return Array.from({length:count},(_,row) => Array.from({length:width},(_,column) => {
    const value = view.getFloat32(start + row * stride + column * 4,true);
    if (!Number.isFinite(value)) throw Error('动画曲线含无效数值');
    return value;
  }));
}

function readTrack(asset,clip,channel) {
  const path = channel?.target?.path;
  const node = channel?.target?.node;
  const target = Number.isSafeInteger(node) && asset.document.nodes?.[node];
  const sampler = clip.samplers?.[channel?.sampler];
  const interpolation = sampler?.interpolation ?? 'LINEAR';
  if (!target || target.matrix || !Object.hasOwn(TRACK_TYPES,path) || !sampler || !interpolationModes.has(interpolation) ||
      channel.extensions || channel.target.extensions || sampler.extensions) {
    throw Error('不支持当前动画通道');
  }
  const [type,width] = TRACK_TYPES[path];
  const times = accessorRows(asset,sampler.input,'SCALAR',1).map(row => row[0]);
  if (times.some((time,index) => time < 0 || (index > 0 && time <= times[index-1]))) throw Error('动画关键帧时间无效');
  const values = accessorRows(asset,sampler.output,type,width);
  if (interpolation === 'CUBICSPLINE' ? values.length !== 3 * times.length : values.length !== times.length) {
    throw Error('动画时间与关键帧数量不匹配');
  }
  if (path === 'rotation' && values.some((value,index) =>
    (interpolation !== 'CUBICSPLINE' || index % 3 === 1) && Math.hypot(...value) < 1e-10)) {
    throw Error('动画含无效的旋转关键帧');
  }
  return {node,path,interpolation,times,values,type,width};
}

function readClip(asset,clip) {
  if (!Array.isArray(clip?.channels) || !clip.channels.length || clip.channels.length > PREVIEW_LIMITS.nodes * 3 ||
      clip.extensions) throw Error('未找到支持的动画通道');
  const keys = new Set();
  return clip.channels.map(channel => {
    const track = readTrack(asset,clip,channel);
    const key = `${track.node}:${track.path}`;
    if (keys.has(key)) throw Error('动画含重复的绑定目标');
    keys.add(key);
    return track;
  });
}

function nodeRest(node) {
  return {
    translation:node.translation ?? [0,0,0], rotation:node.rotation ?? [0,0,0,1], scale:node.scale ?? [1,1,1]
  };
}

const RIG_MISMATCH = '外部动画与当前模型的节点或骨架绑定不同';
const IDENTITY_REST = JSON.stringify(nodeRest({}));
const IDENTITY_MATRIX = JSON.stringify([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]);

function rigLayout(asset) {
  const {document} = asset;
  const nodes = document.nodes || [];
  if (!nodes.length || nodes.length > PREVIEW_LIMITS.nodes) throw Error(RIG_MISMATCH);
  const active = visibleSceneNodes(document);
  const parents = new Map();
  const names = new Map();
  const joints = new Set();
  for (const index of active) {
    const {name,children = []} = nodes[index];
    if (typeof name === 'string' && name.trim()) names.set(name,names.has(name) ? null : index);
    for (const child of children) {
      if (!active.has(child) || parents.has(child)) throw Error(RIG_MISMATCH);
      parents.set(child,index);
    }
  }
  const skins = document.skins || [];
  if (skins.length > 1024) throw Error(RIG_MISMATCH);
  let jointCount = 0;
  for (const skin of skins) {
    if (!Array.isArray(skin?.joints) || !skin.joints.length || skin.joints.length > nodes.length ||
        new Set(skin.joints).size !== skin.joints.length) throw Error(RIG_MISMATCH);
    jointCount += skin.joints.length;
    if (jointCount * 16 > MAX_CURVE_VALUES) throw Error(RIG_MISMATCH);
    for (const index of skin.joints) joints.add(index);
    if (skin.skeleton !== undefined) joints.add(skin.skeleton);
  }
  return {asset,nodes,active,parents,names,joints,skins,bindMatrices:new Map()};
}

function rigLineage(rig,index) {
  const lineage = [];
  while (index !== undefined) {
    if (!rig.active.has(index) || lineage.length > PREVIEW_LIMITS.depth) throw Error(RIG_MISMATCH);
    lineage.push(index);
    index = rig.parents.get(index);
  }
  return lineage;
}

function bindingPath(rig,index,other,animated) {
  return rigLineage(rig,index).flatMap(ancestor => {
    const node = rig.nodes[ancestor];
    const name = node.name;
    const rest = JSON.stringify(node.matrix ?? nodeRest(node));
    const neutral = rest === IDENTITY_REST || rest === IDENTITY_MATRIX;
    // An unmatched static identity helper cannot change an animated descendant's local frame.
    if (ancestor !== index && !other.names.has(name) && neutral && !animated.has(ancestor) &&
        !rig.joints.has(ancestor) && node.mesh === undefined && node.skin === undefined) return [];
    if (rig.names.get(name) !== ancestor || !Number.isSafeInteger(other.names.get(name))) throw Error(RIG_MISMATCH);
    return [[name,rest]];
  });
}

function affectedSkinSignatures(rig,other,animated) {
  const skinnedNodes = new Set([...animated].map(index => rig.nodes[index].skin));
  const affected = new Set(animated);
  const remaining = [...animated];
  while (remaining.length) {
    for (const child of rig.nodes[remaining.pop()].children || []) {
      if (affected.has(child)) continue;
      affected.add(child);
      remaining.push(child);
    }
  }
  const signatures = new Set();
  for (const [index,skin] of rig.skins.entries()) {
    if (!skinnedNodes.has(index) && !skin.joints.some(joint => affected.has(joint))) continue;
    if (!rig.bindMatrices.has(index)) {
      const matrices = skin.inverseBindMatrices === undefined ? null
        : accessorRows(rig.asset,skin.inverseBindMatrices,'MAT4',16);
      if (matrices && matrices.length < skin.joints.length) throw Error(RIG_MISMATCH);
      rig.bindMatrices.set(index,matrices);
    }
    const matrices = rig.bindMatrices.get(index);
    const members = skin.joints.map((joint,row) => JSON.stringify([
      bindingPath(rig,joint,other,animated),matrices?.[row] ?? null
    ]));
    const anchor = skin.skeleton === undefined ? null : bindingPath(rig,skin.skeleton,other,animated);
    signatures.add(JSON.stringify([anchor,members.sort()]));
  }
  return [...signatures].sort();
}

function rebindExternalTracks(source,target,tracks) {
  const sourceAnimated = new Set(tracks.map(track => track.node));
  const renamed = tracks.map(track => {
    const name = source.nodes[track.node].name;
    const node = target.names.get(name);
    if (!Number.isSafeInteger(node) || target.nodes[node].matrix || source.names.get(name) !== track.node) {
      throw Error(RIG_MISMATCH);
    }
    return {...track,node};
  });
  const targetAnimated = new Set(renamed.map(track => track.node));
  const sourcePaths = [...sourceAnimated].map(node => bindingPath(source,node,target,sourceAnimated));
  const targetPaths = [...targetAnimated].map(node => bindingPath(target,node,source,targetAnimated));
  if (JSON.stringify(sourcePaths) !== JSON.stringify(targetPaths) ||
      JSON.stringify(affectedSkinSignatures(source,target,sourceAnimated)) !==
      JSON.stringify(affectedSkinSignatures(target,source,targetAnimated))) throw Error(RIG_MISMATCH);
  return renamed;
}

function appendFloats(document,builder,rows,type, bounds) {
  const width = rows[0].length;
  const bytes = new Uint8Array(rows.length * width * 4);
  const view = new DataView(bytes.buffer);
  rows.forEach((row,index) => row.forEach((value,column) => view.setFloat32((index * width + column) * 4,value,true)));
  return (document.accessors ||= []).push({bufferView:builder.addView(bytes),componentType:5126,count:rows.length,type,...bounds}) - 1;
}

function appendExternalClip(document,builder,name,tracks) {
  const samplers = tracks.map(track => ({
    input:appendFloats(document,builder,track.times.map(time => [time]),'SCALAR',{min:[track.times[0]],max:[track.times.at(-1)]}),
    output:appendFloats(document,builder,track.values,track.type),
    interpolation:track.interpolation
  }));
  return {name,samplers,channels:tracks.map((track,sampler) => ({sampler,target:{node:track.node,path:track.path}}))};
}

function sidecarTrack(track,nodeId) {
  const {path,interpolation,times,values} = track;
  if (interpolation !== 'CUBICSPLINE') return {nodeId,path,interpolation,times,values};
  return {nodeId,path,interpolation,times,
    values:values.filter((_,index) => index % 3 === 1),
    inTangents:values.filter((_,index) => index % 3 === 0),
    outTangents:values.filter((_,index) => index % 3 === 2)};
}

function visibleSceneNodes(document) {
  const nodes = document.nodes || [];
  const scene = document.scenes?.[document.scene ?? 0];
  const children = new Set(nodes.flatMap(node => node.children || []));
  const remaining = [...(scene ? scene.nodes || [] : nodes.map((_,index) => index).filter(index => !children.has(index)))];
  const visited = new Set();
  while (remaining.length) {
    const index = remaining.pop();
    if (!nodes[index] || visited.has(index)) continue;
    visited.add(index);
    for (const child of nodes[index].children || []) remaining.push(child);
  }
  return visited;
}

function createAnimationSidecar(asset,clips,warnings) {
  const nodes = new Map();
  const usedIds = new Set(asset.document.nodes?.map(node => node.extras?.sourceId));
  const assignedIds = new Set();
  const activeNodes = visibleSceneNodes(asset.document);
  const register = index => {
    if (nodes.has(index)) return nodes.get(index).id;
    const node = asset.document.nodes[index];
    let id = node.extras?.sourceId;
    if (typeof id !== 'string' || !id || assignedIds.has(id)) {
      id = `workbench-node-${index}`;
      while (usedIds.has(id)) id += '_';
      usedIds.add(id);
      node.extras = {...node.extras,sourceId:id};
    }
    assignedIds.add(id);
    nodes.set(index,{id,glbNodeIndex:index,...nodeRest(node)});
    return id;
  };
  const result = [];
  for (const [index,entry] of clips.entries()) {
    try {
      const tracks = entry.tracks ?? readClip(asset,entry.clip);
      if (tracks.some(track => !activeNodes.has(track.node))) throw Error('动画目标未包含在预览场景中');
      const duration = Math.max(...tracks.map(track => track.times.at(-1)));
      if (!(duration > 0)) throw Error('没有可播放的时间范围');
      result.push({id:`clip-${index}`,name:entry.label,duration,tracks:tracks.map(track => sidecarTrack(track,register(track.node)))});
    } catch (error) {
      if (entry.tracks) throw Error(`外部动画「${entry.label}」不能应用：${error.message}`);
      warnings.push(`「${entry.label}」保留在导出模型中，当前浏览器无法预览：${error.message}`);
    }
  }
  if (!result.length) return null;
  const sourceId = typeof asset.document.extras?.sourceId === 'string' && asset.document.extras.sourceId || 'asset-workbench';
  asset.document.extras = {...asset.document.extras,sourceId};
  return {schemaVersion:1,coordinateSystem:'glTF',sourceId,nodes:[...nodes.values()],clips:result};
}

export function prepareModel(input, {
  texture, textures, shaders = [], clips, extraClips = [], defaultClipIndex, validatePreview = true
} = {}) {
  const asset = unpackGLB(input);
  const {document,binary} = asset;
  const native = document.animations || [];
  const indices = clips ?? native.map((_,index) => index);
  if (!Array.isArray(indices) || indices.length > 1024 || new Set(indices).size !== indices.length ||
      indices.some(index => !Number.isSafeInteger(index) || !native[index]) ||
      !Array.isArray(extraClips) || extraClips.length > 32 || indices.length + extraClips.length > 1024) {
    throw Error('动画选择无效或超出支持范围');
  }
  if (defaultClipIndex !== undefined && (!Number.isSafeInteger(defaultClipIndex) || defaultClipIndex < 0 ||
      defaultClipIndex >= indices.length + extraClips.length)) {
    throw Error('默认动画须为所选动画之一');
  }
  const replacements = textures ?? (texture ? [texture] : []);
  if ((texture && textures !== undefined) || !Array.isArray(replacements) ||
      replacements.length > PREVIEW_LIMITS.materials * TEXTURE_CHANNELS.length || replacements.some(entry =>
        !Number.isSafeInteger(entry?.materialIndex) || !textureInfoKeys.has(entry.channel === undefined ? 'baseColor' : entry.channel)) ||
      new Set(replacements.map(({materialIndex, channel = 'baseColor'}) => `${materialIndex}/${channel}`)).size !== replacements.length) {
    throw Error('所选贴图材质槽重复或无效');
  }
  const usedMaterials = replacements.length || (Array.isArray(shaders) && shaders.length)
    ? usedMaterialIndices(document) : null;
  const {changed:shadersChanged, unityMaterials} = applyShaders(document,shaders,usedMaterials);
  const clipsChanged = indices.length !== native.length || indices.some((value,index) => value !== index);
  let changed = shadersChanged || replacements.length > 0 || clipsChanged || extraClips.length > 0;
  const builder = binaryBuilder(document,binary);
  for (const replacement of replacements) replaceTexture(document,builder,replacement,usedMaterials);
  const selected = indices.map(index => ({clip:native[index],label:native[index].name || `动画 ${index + 1}`}));
  if (extraClips.length) {
    const targetRig = rigLayout(asset);
    for (const entry of extraClips) {
      const external = unpackGLB(entry?.bytes);
      const clip = Number.isSafeInteger(entry.index) && external.document.animations?.[entry.index];
      const tracks = rebindExternalTracks(rigLayout(external),targetRig,readClip(external,clip));
      if (!tracks.some(track => track.times.at(-1) > 0)) throw Error('外部动画没有可播放的时间范围');
      asset.curveValues += external.curveValues;
      if (asset.curveValues > MAX_CURVE_VALUES) throw Error('动画曲线超出处理容量');
      const label = clip.name || `外部动画 ${entry.index + 1}`;
      selected.push({clip:appendExternalClip(document,builder,label,tracks),label,tracks});
    }
  }
  const warnings = [];
  const animationData = validatePreview ? createAnimationSidecar(asset,selected,warnings) : null;
  const authoredNames = new Set(selected.map(entry => entry.clip.name).filter(Boolean));
  const usedNames = new Set();
  for (const entry of selected) {
    const original = entry.clip.name;
    let name = original;
    if (!original || usedNames.has(original)) {
      const label = original || entry.label;
      name = label;
      for (let suffix = 2; authoredNames.has(name) || usedNames.has(name); suffix++) name = `${label} (${suffix})`;
      entry.clip = {...entry.clip,name};
      changed = true;
    }
    usedNames.add(name);
  }
  const defaultClipName = selected[defaultClipIndex ?? 0]?.clip.name ?? null;
  if (animationData) changed = true;
  if (changed) {
    if (selected.length) document.animations = selected.map(entry => entry.clip);
    else delete document.animations;
  }
  const bytes = changed ? packGLB(document,builder.finish(),asset.extraChunks) : new Uint8Array(asset.bytes);
  const geometry = parseGLB(bytes,{validatePreviewImages:validatePreview});
  if (!animationData) return {bytes,animationData:null,defaultClipName,unityMaterials,warnings};
  const evaluated = createSourceAnimation(geometry,animationData);
  const playable = new Set(evaluated.clips.map(clip => clip.id));
  for (const clip of animationData.clips) {
    if (playable.has(clip.id)) continue;
    const index = Number(clip.id.slice('clip-'.length));
    if (selected[index].tracks) throw Error(`外部动画「${clip.name}」未绑定到可预览模型`);
    warnings.push(`「${clip.name}」保留在导出模型中，当前浏览器无法预览。`);
  }
  animationData.clips = animationData.clips.filter(clip => playable.has(clip.id));
  return {bytes,animationData:animationData.clips.length ? animationData : null,defaultClipName,unityMaterials,warnings};
}

const crcTable = Uint32Array.from({length:256},(_,index) => {
  let crc = index;
  for (let bit=0; bit<8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc >>> 0;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const value of bytes) crc = crcTable[(crc ^ value) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function zipEntryByteLength(pathByteLength, dataByteLength) {
  return ZIP_LOCAL_HEADER_BYTES + ZIP_DIRECTORY_HEADER_BYTES + 2 * pathByteLength + dataByteLength;
}

function zipEntry(path,data,offset) {
  const local = new Uint8Array(ZIP_LOCAL_HEADER_BYTES + path.length);
  const header = new DataView(local.buffer);
  const checksum = crc32(data);
  header.setUint32(0,0x04034b50,true);
  header.setUint16(4,20,true);
  header.setUint16(6,0x800,true);
  header.setUint16(12,0x21,true);
  header.setUint32(14,checksum,true);
  header.setUint32(18,data.length,true);
  header.setUint32(22,data.length,true);
  header.setUint16(26,path.length,true);
  local.set(path,ZIP_LOCAL_HEADER_BYTES);
  const central = new Uint8Array(ZIP_DIRECTORY_HEADER_BYTES + path.length);
  const entry = new DataView(central.buffer);
  entry.setUint32(0,0x02014b50,true);
  entry.setUint16(4,20,true);
  entry.setUint16(6,20,true);
  entry.setUint16(8,0x800,true);
  entry.setUint16(14,0x21,true);
  entry.setUint32(16,checksum,true);
  entry.setUint32(20,data.length,true);
  entry.setUint32(24,data.length,true);
  entry.setUint16(28,path.length,true);
  entry.setUint32(42,offset,true);
  central.set(path,ZIP_DIRECTORY_HEADER_BYTES);
  return {local,central};
}

export function makeZip(entries) {
  if (!Array.isArray(entries) || entries.length > MAX_ZIP_FILES) throw Error('待打包文件过多');
  const files = new Set(), folders = new Set(), locals = [], directory = [];
  let offset = 0, directorySize = 0;
  for (const {name,data} of entries) {
    if (typeof name !== 'string' || name.length > 512 || /[\\<>:"|?*\x00-\x1f\x7f]/.test(name) ||
        !(data instanceof Uint8Array) ||
        name.split('/').some(part => !part || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
      throw Error('打包路径或文件无效');
    }
    const key = name.normalize('NFC').toLowerCase();
    if (files.has(key) || folders.has(key)) throw Error('打包路径重复');
    for (let slash=key.indexOf('/'); slash!==-1; slash=key.indexOf('/',slash+1)) {
      const folder = key.slice(0,slash);
      if (files.has(folder)) throw Error('打包路径与目录冲突');
      folders.add(folder);
    }
    files.add(key);
    const path = encoder.encode(name);
    if (offset + directorySize + zipEntryByteLength(path.length,data.length) + ZIP_END_BYTES > MAX_ZIP_BYTES) {
      throw Error('下载包超过 256 MiB');
    }
    const {local,central} = zipEntry(path,data,offset);
    locals.push(local,data);
    directory.push(central);
    offset += local.length + data.length;
    directorySize += central.length;
  }
  const end = new Uint8Array(ZIP_END_BYTES);
  const footer = new DataView(end.buffer);
  footer.setUint32(0,0x06054b50,true);
  footer.setUint16(8,entries.length,true);
  footer.setUint16(10,entries.length,true);
  footer.setUint32(12,directorySize,true);
  footer.setUint32(16,offset,true);
  return combine([...locals,...directory,end]);
}
