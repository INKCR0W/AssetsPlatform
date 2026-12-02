import {makeZip, MAX_ZIP_BYTES, UNITY_SHADER_ID_PATTERN, zipEntryByteLength, ZIP_END_BYTES} from './asset-package.mjs';

const encoded = new TextEncoder();
const MAX_IMPORT_MARKER_BYTES = 64 * 1024;
const sha256Pattern = /^[0-9a-f]{64}$/;

function slug(value) {
  const safe = String(value).normalize('NFC').replace(/[^\p{L}\p{M}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '');
  return [...safe].slice(0, 36).join('') || 'model';
}

function json(data) {
  return encoded.encode(JSON.stringify(data, null, 2) + '\n');
}

async function sha256(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export const modelContentHash = sha256;

export function animationNameHash(name) {
  return name === null ? null : sha256(encoded.encode(name));
}

function importMaterials(entries = []) {
  const materials = entries.map(({materialIndex, materialMarker, shaderId}) => {
    const prefix = `AssetsPlatformMaterial_${materialIndex}`;
    const suffix = typeof materialMarker === 'string' && materialMarker.startsWith(prefix)
      ? materialMarker.slice(prefix.length) : null;
    if (!Number.isSafeInteger(materialIndex) || materialIndex < 0 ||
        (suffix !== '' && !/^_[0-9]+$/.test(suffix)) || typeof shaderId !== 'string' || !UNITY_SHADER_ID_PATTERN.test(shaderId)) {
      throw Error('模型配置的 Unity 着色器映射无效');
    }
    return {materialIndex, materialMarker, shaderId};
  }).sort((a,b) => a.materialIndex - b.materialIndex);
  if (new Set(materials.map(material => material.materialIndex)).size !== materials.length) {
    throw Error('模型配置的 Unity 着色器材质槽重复');
  }
  return materials;
}

function configurationScope(row, fallbackScope) {
  const scope = row.projectId !== undefined || row.datasetId !== undefined ? row : fallbackScope;
  const {projectId, datasetId} = scope ?? {};
  if (typeof projectId !== 'string' || !projectId || typeof datasetId !== 'string' || !datasetId) {
    throw Error('模型配置缺少项目和数据集身份');
  }
  return {projectId, datasetId};
}

export async function prepareUnityConfiguration(row, fallbackScope) {
  const scope = configurationScope(row, fallbackScope);
  const {projectId, datasetId} = scope;
  const {modelSha256, defaultClipNameSha256} = row;
  if (!sha256Pattern.test(modelSha256)) throw Error('模型配置缺少内容摘要');
  const modelFile = `${slug(row.asset.name)}-${slug(row.version.id)}.glb`;
  const animationCount = row.motionLabels.length;
  if (animationCount ? !sha256Pattern.test(defaultClipNameSha256) : defaultClipNameSha256 !== null) {
    throw Error('模型配置的默认动画无效');
  }
  const unityMaterials = importMaterials(row.unityMaterials);
  const configurationSha256 = await sha256(json([projectId,datasetId,row.asset.id,row.version.id,
    modelFile,modelSha256,animationCount,defaultClipNameSha256,unityMaterials]));
  const folder = `${slug(row.asset.id)}-${configurationSha256.slice(0, 24)}`;
  const model = `${folder}/${modelFile}`;
  const textures = (row.textures || []).map(({id,label,materialIndex,materialLabel,channel}) =>
    ({id,label,materialIndex,materialLabel,channel}));
  const shaders = (row.shaders || []).map(({id,label,materialIndex,materialLabel,mode,unityShaderId}) =>
    ({id,label,materialIndex,materialLabel,mode,unityShaderId}));
  const details = {
    assetId:row.asset.id, name:row.asset.name, versionId:row.version.id,
    version:row.version.label, model, modelFile, modelSha256,
    texture:textures.map(texture => texture.label).join('、') || null, textures,
    animations:row.motionLabels, defaultClipName:row.defaultClipName,
    ...(shaders.length ? {shaders} : {})
  };
  const native = unityMaterials.length > 0;
  const marker = json({
    format:`asset-workbench-unity/configuration/${native ? '3' : '2'}`, model, animationCount, defaultClipNameSha256,
    ...(native ? {modelSha256, unityMaterials} : {})
  });
  if (marker.byteLength > MAX_IMPORT_MARKER_BYTES) throw Error('模型配置的 Unity 着色器映射超过导入容量');
  return {details, folder, marker, bytes:row.bytes, configurationSha256, native, scope};
}

function modelEntries({details, folder, marker, bytes}) {
  return [{name:details.model, data:bytes}, {name:`${folder}/asset.json`, data:marker}];
}

function scopedManifest(configurations) {
  return {format:'asset-workbench-unity/2', items:configurations.map(({details, scope}) => ({...scope, ...details}))};
}

function bundleDocuments(manifest, hasNativeMaterials) {
  const readme = ['将需要的模型目录解压至已安装 Unity glTFast（com.unity.cloud.gltfast）的工程 Assets 目录。GLB 内已包含该配置的网格、材质、贴图与动画。'];
  if (hasNativeMaterials) {
    readme.push('Unity 专用着色器需要目标工程安装 AssetsPlatform 导入脚本并登记相应着色器映射。');
  }
  return [{name:'manifest.json', data:json(manifest)},
    {name:'README.txt', data:encoded.encode(readme.join('\n') + '\n')}];
}

export function unityConfigurationArchiveByteLength(configuration) {
  // 单项混合格式携带来源字段和独立 ZIP 固定开销，求和覆盖任一合并包
  const entries = [...modelEntries(configuration),
    ...bundleDocuments(scopedManifest([configuration]), configuration.native)];
  const byteLength = entries.reduce((total, {name, data}) =>
    total + zipEntryByteLength(encoded.encode(name).length, data.byteLength), ZIP_END_BYTES);
  if (byteLength > MAX_ZIP_BYTES) throw Error('单个模型与导出清单超过 ZIP 容量限制（256 MiB）');
  return byteLength;
}

export async function createUnityBundle(rows, fallbackScope) {
  const configurations = await Promise.all(rows.map(row => prepareUnityConfiguration(row, fallbackScope)));

  const entries = [];
  const folders = new Map();
  for (const configuration of configurations) {
    const {folder, configurationSha256} = configuration;
    const previous = folders.get(folder);
    if (previous) {
      if (previous !== configurationSha256) throw Error('模型配置路径冲突');
      continue;
    }
    folders.set(folder, configurationSha256);
    entries.push(...modelEntries(configuration));
  }
  const firstScope = configurations[0]?.scope ?? fallbackScope;
  const mixed = configurations.some(({scope}) =>
    scope.projectId !== firstScope.projectId || scope.datasetId !== firstScope.datasetId);
  const manifest = mixed
    ? scopedManifest(configurations)
    : {format:'asset-workbench-unity/1', ...configurationScope({}, firstScope),
      items:configurations.map(({details}) => details)};
  entries.push(...bundleDocuments(manifest, configurations.some(({native}) => native)));
  return makeZip(entries);
}
