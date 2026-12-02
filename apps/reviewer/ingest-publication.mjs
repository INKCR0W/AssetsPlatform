import {createHash, randomUUID} from 'node:crypto';
import {extname} from 'node:path';
import {inspectModel, prepareModel} from './shared/asset-package.mjs';
import {PREVIEW_LIMITS} from './viewer.mjs';
import {preparePreviewGLBAsync, preparePreviewImage, readEmbeddedGLB, validateEmbeddedImages} from './prepare-preview-glb.mjs';

const MODEL_TYPE = 'model/gltf-binary';
const extensions = new Map([
  ['.glb',{extension:'glb',mimeType:MODEL_TYPE,kindHint:'model'}],
  ['.png',{extension:'png',mimeType:'image/png',kindHint:'texture'}],
  ['.jpg',{extension:'jpg',mimeType:'image/jpeg',kindHint:'texture'}],
  ['.jpeg',{extension:'jpg',mimeType:'image/jpeg',kindHint:'texture'}]
]);
const sourceNames = new Map([['original','自制'],['purchased','购买'],['reference','参考'],['other','其他']]);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const identifier = (prefix,...components) => prefix + '-' + digest(JSON.stringify(components)).slice(0,32);
const modelInput = (file,preview) => (preview ? file.preview?.bytes : undefined) || file.data;
const distinct = values => [...new Set(values)];

export async function inspectIngestFile(name, input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const type = extensions.get(extname(name).toLowerCase());
  const metadata = {name,bytes:bytes.length,sha256:digest(bytes),materials:[],clips:[],kindHint:'unknown',...type};
  let preview;
  try {
    if (!type) throw Error('请选择自包含 GLB 或 PNG/JPG 文件。');
    if (!bytes.length || bytes.length > (type.kindHint === 'model' ? PREVIEW_LIMITS.downloadBytes : PREVIEW_LIMITS.imageBytes)) {
      throw Error('文件大小超出支持范围。');
    }
    if (type.kindHint === 'texture') {
      const {width,height,preview:derivative,previewPixels} = await preparePreviewImage(bytes,type.mimeType);
      Object.assign(metadata,{width,height,previewPixels});
      preview = derivative;
    } else {
      const {document,binary} = readEmbeddedGLB(bytes,name);
      Object.assign(metadata,inspectModel(bytes,{configuration:true}));
      await validateEmbeddedImages(document,binary);
      if (!document.meshes?.length && metadata.clips.length) {
        metadata.kindHint = 'animation';
      } else {
        const {geometry,preview:derivative} = await preparePreviewGLBAsync(bytes,document,binary);
        Object.assign(metadata,{vertexCount:geometry.vertices,triangleCount:geometry.triangles,warnings:geometry.warnings});
        preview = derivative;
      }
    }
  } catch (error) {
    metadata.error = error.message;
  }
  return {
    metadata,
    ...(preview ? {preview:{bytes:preview,digest:digest(preview),extension:metadata.extension,mimeType:metadata.mimeType}} : {})
  };
}

function bindingOptions(binding,file,preview) {
  const bytes = modelInput(file,preview);
  if (binding.kind === 'texture') {
    return {textures:[{
      bytes,mimeType:file.metadata.mimeType,materialIndex:binding.materialIndex,
      channel:binding.channel
    }]};
  }
  return {extraClips:[{bytes,index:binding.clipIndex}]};
}

function bindingKey(binding,sha256) {
  return JSON.stringify(binding.kind === 'texture'
    ? [binding.kind,sha256,binding.materialIndex,binding.channel || 'baseColor']
    : [binding.kind,sha256,binding.clipIndex]);
}

function validateBinding(binding,file,model) {
  // An option must work on its own. The workbench checks budgets for each selected recipe.
  prepareModel(modelInput(model,true),{...bindingOptions(binding,file,true),clips:[]});
  if (model.preview || file.preview) {
    prepareModel(model.data,{...bindingOptions(binding,file,false),clips:[],validatePreview:false});
  }
}

export function conflictingVersionLabels(versions, existingLabels) {
  const key=label=>String(label).normalize('NFKC').trim().toLowerCase();
  const taken=new Set(existingLabels.map(key));
  const conflicting=new Set();
  for (const version of versions) {
    const label=key(version.label);
    if (!label) continue;
    if (taken.has(label)) conflicting.add(version.id);
    taken.add(label);
  }
  return conflicting;
}

export function validateIngestPlan(batch,files,{existingLabels=[],targetModel,existingOptions}={}) {
  const {versions,bindings} = batch.plan;
  const versionIds = new Set(versions.map(version => version.id));
  const usedFiles = new Set();
  const issues = [];
  const identities = new Set();
  const optionsOnly=Boolean(batch.target?.versionId);
  const conflicting=batch.target && !optionsOnly ? conflictingVersionLabels(versions,existingLabels) : new Set();
  function add(severity,code,message,versionId,bindingId,fileId,shaderId) {
    issues.push({severity,code,message,versionId,bindingId,fileId,...(shaderId ? {shaderId} : {})});
  }
  if (!versions.length) add('error','EMPTY_PLAN','至少需要一个模型版本。');
  if (optionsOnly && !bindings.length && !versions.some(version=>version.shaders?.length)) {
    add('error','EMPTY_OPTIONS','至少添加一项贴图、动画或着色器选项。');
  }
  for (const binding of bindings) {
    usedFiles.add(binding.fileId);
    if (!versionIds.has(binding.versionId)) {
      add('error','BINDING_VERSION_MISSING','请选择模型版本。',undefined,binding.id,binding.fileId);
    }
  }
  for (const version of versions) {
    const model = optionsOnly ? targetModel : files.get(version.modelFileId);
    const id = version.id;
    const name = version.name.trim(), label = version.label.trim();
    const identity = JSON.stringify([name,label]);
    if (!name || !label) add('error','VERSION_IDENTITY_MISSING','请填写模型名和版本名。',id);
    else if (conflicting.has(id)) add('error','DUPLICATE_VERSION_LABEL','这个模型已有同名版本，请改用其他版本名。',id);
    else if (identities.has(identity)) add('error','DUPLICATE_VERSION','该模型版本重复。',id);
    identities.add(identity);
    if (!optionsOnly && !version.source) add('warning','SOURCE_UNSET','未填写来源。',id);
    if (version.modelFileId) usedFiles.add(version.modelFileId);
    if (!model || model.metadata.kindHint !== 'model' || model.metadata.error) {
      add('error','MODEL_REQUIRED',model?.metadata.error || '请选择可预览的 GLB。',id,undefined,version.modelFileId);
      continue;
    }
    for (const warning of (model.metadata.warnings || []).slice(0,20)) {
      add('warning','MODEL_PREVIEW_LIMITATION',warning,id,undefined,version.modelFileId);
    }
    if (version.shaders?.length) {
      const {usedMaterialIndices} = inspectModel(model.data,{configuration:true});
      const previewSlots = model.preview
        ? new Set(inspectModel(model.preview.bytes,{configuration:true}).usedMaterialIndices)
        : new Set(usedMaterialIndices);
      for (const shader of version.shaders) {
        if (existingOptions?.shaders.has(shader.id)) {
          add('error','OPTION_ID_CONFLICT','已有同标识的着色器选项。',id,undefined,undefined,shader.id);
        } else if (!usedMaterialIndices.includes(shader.materialIndex) || !previewSlots.has(shader.materialIndex)) {
          add('error','SHADER_SLOT_REQUIRED','请选择模型实际使用的材质槽。',id,undefined,version.modelFileId,shader.id);
        }
      }
    }
    const assigned = bindings.filter(binding => binding.versionId === id);
    const seenBindings = new Set();
    for (const binding of assigned) {
      const optionKind = binding.kind === 'texture' ? 'textures' : 'motions';
      if (existingOptions?.[optionKind].has(binding.id)) {
        add('error','OPTION_ID_CONFLICT','已有同标识的选配。',id,binding.id,binding.fileId);
        continue;
      }
      const file = files.get(binding.fileId);
      if (!file || file.metadata.error) {
        add('error','FILE_UNAVAILABLE',file?.metadata.error || '找不到附件。',id,binding.id,binding.fileId);
        continue;
      }
      const index = binding.kind === 'texture' ? binding.materialIndex : binding.clipIndex;
      if (binding.kind === 'texture' && (file.metadata.kindHint !== 'texture' || !model.metadata.materials.some(slot => slot.index === index))) {
        add('error','MATERIAL_SLOT_REQUIRED','请选择有效贴图和对应的材质槽。',id,binding.id,binding.fileId);
        continue;
      }
      if (binding.kind === 'animation' && !file.metadata.clips.some(clip => clip.index === index)) {
        add('error','CLIP_REQUIRED','请选择文件中的动画片段。',id,binding.id,binding.fileId);
        continue;
      }
      const key = bindingKey(binding,file.metadata.sha256);
      if (seenBindings.has(key)) {
        add('warning','DUPLICATE_BINDING','附件已绑定到相同位置。',id,binding.id,binding.fileId);
        continue;
      }
      seenBindings.add(key);
      try {
        validateBinding(binding,file,model);
      } catch (error) {
        add('error',binding.kind === 'texture' ? 'TEXTURE_INCOMPATIBLE' : 'ANIMATION_INCOMPATIBLE',
          error.message,id,binding.id,binding.fileId);
      }
    }
  }
  for (const [fileId,{metadata}] of files) {
    if (!usedFiles.has(fileId)) add('warning','FILE_UNASSIGNED',metadata.name + ' 未绑定。',undefined,undefined,fileId);
  }
  return {
    validationId:randomUUID(),
    revision:batch.revision,
    issues,
    versions:versions.map(({id}) => ({id,ready:!issues.some(issue => issue.versionId === id && issue.severity === 'error')}))
  };
}

export class IngestValidationError extends Error {
  constructor(validation) {
    super('请先处理入库错误。');
    this.status = 422;
    this.code = 'VALIDATION_BLOCKED';
    this.validation = validation;
  }
}

function modelPaths(file,register) {
  const {metadata} = file;
  const original = register(file);
  const modelUrl = register(file,true);
  return {
    modelUrl, vertexCount:metadata.vertexCount, triangleCount:metadata.triangleCount,
    materialCount:metadata.materials.length,
    ...(original === modelUrl ? {} : {sourceModelUrl:original,sourceModelSha256:metadata.sha256})
  };
}

function attachments(batch,bindings,files,register) {
  const records = new Map();
  const options = {textures:[],motions:[]};
  const seen = new Set();
  for (const binding of bindings) {
    const file = files.get(binding.fileId);
    const {metadata} = file;
    const texture = binding.kind === 'texture';
    const index = texture ? binding.materialIndex : binding.clipIndex;
    const key = bindingKey(binding,metadata.sha256);
    if (seen.has(key)) continue;
    seen.add(key);
    const original = register(file);
    const preview = register(file,true);
    const digests = {sourceSha256:metadata.sha256,previewSha256:file.preview?.digest || metadata.sha256};
    const id = identifier(texture ? 'ingested-texture' : 'ingested-motion',batch.id,metadata.sha256,texture ? null : index);
    if (texture) {
      records.set(id,{id,name:metadata.name,type:'texture',category:'model',previewUrl:preview,imageUrl:original});
      options.textures.push({
        id:binding.id,label:metadata.name,url:preview,materialIndex:index,...digests,
        ...(binding.channel === undefined ? {} : {channel:binding.channel}),
        ...(preview === original ? {} : {sourceTextureUrl:original})
      });
    } else {
      const label = metadata.clips.find(clip => clip.index === index).label;
      records.set(id,{id,name:label,type:'animation',category:'model',downloads:[{kind:'url',label:'GLB',url:original}]});
      options.motions.push({
        id:binding.id,label,url:preview,index,...digests,
        ...(preview === original ? {} : {sourceMotionUrl:original})
      });
    }
  }
  return {records,options};
}

export function prepareIngestPublication(batch,files,context) {
  const validation = validateIngestPlan(batch,files,context);
  if (validation.issues.some(issue => issue.severity === 'error')) throw new IngestValidationError(validation);
  const assets = new Map(), groups = new Map(), blobs = new Map();
  function register(file,usePreview = false) {
    const derivative = usePreview && file.preview;
    const entry = derivative || {digest:file.metadata.sha256,extension:file.metadata.extension,bytes:file.data};
    const key = entry.digest + '.' + entry.extension;
    blobs.set(key,entry);
    return 'assets/ingested/' + key;
  }
  if (batch.target?.versionId) {
    const {shaders} = batch.plan.versions[0];
    const {records,options} = attachments(batch,batch.plan.bindings,files,register);
    if (shaders?.length) options.shaders = shaders;
    const {id:objectId,versionId,model:{sha256:modelSha256,previewSha256}}=batch.target;
    const optionAdditions = [{objectId,versionId,modelSha256,previewSha256,assetIds:[...records.keys()],options}];
    return {assets:[...records.values()],objects:[],blobs:[...blobs.values()],optionAdditions};
  }
  for (const version of batch.plan.versions) {
    const name = version.name.trim(), label = version.label.trim();
    const group = groups.get(name) || [];
    groups.set(name,group);
    const model = files.get(version.modelFileId);
    const paths = modelPaths(model,register);
    const assetId = identifier('ingested-mesh',batch.id,version.id);
    assets.set(assetId,{id:assetId,name:name + ' · ' + label,type:'mesh',category:'model',...paths});
    const {records,options} = attachments(batch,batch.plan.bindings.filter(item => item.versionId === version.id),files,register);
    if (version.shaders?.length) options.shaders = version.shaders;
    for (const [id,record] of records) assets.set(id,record);
    const sourceTag = sourceNames.get(version.source);
    const tags = distinct([...(sourceTag ? [sourceTag] : []), ...(version.tags || [])]);
    group.push({
      id:batch.target ? identifier('ingested-version',batch.id,version.id) : version.id,
      label,assetId,assetIds:[assetId,...records.keys()],type:'object',...paths,
      ...(batch.target ? {sourceModelUrl:paths.sourceModelUrl || paths.modelUrl,sourceModelSha256:model.metadata.sha256} : {}),
      sourceKind:version.source || '',tags,downloadOptions:options
    });
  }
  if (batch.target) {
    const versionAdditions=[{objectId:batch.target.id,variants:[...groups.values()].flat()}];
    return {assets:[...assets.values()],objects:[],blobs:[...blobs.values()],versionAdditions};
  }
  const objects = [...groups].map(([name,variants]) => {
    const {id:_baseId,label:_baseLabel,...base} = variants[0];
    return {...base,id:identifier('ingested-object',batch.id,name),name,category:'model',variants,
      tags:distinct(variants.flatMap(variant => variant.tags))};
  });
  return {assets:[...assets.values()],objects,blobs:[...blobs.values()]};
}
