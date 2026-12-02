import {appendDownloadOptions, appendModelVariants, isLibraryModel, resolveDownloadAsset} from './download-catalog.mjs';
import {createProjectJSONReader, loadProjectData, objectCategory, verifyRegisteredProject} from './project-loader.mjs';

export function normalizeResource(record) {
  return {
    ...record,
    id:String(record.id),
    name:record.name || '未命名资产',
    type:record.type || 'other',
    isObject:false,
    originalUrl:record.imageUrl || record.originalUrl,
    notes:Array.isArray(record.notes) ? record.notes : [record.notes].filter(Boolean)
  };
}

function isUsableIdentity(id) {
  return (typeof id === 'string' && id.trim() !== '') || Number.isFinite(id);
}

function normalizeObject(record, base, objectNames) {
  const explicitModel = record.assemblyModelUrl || record.modelUrl || record.materialModelUrl;
  const modelUrl = explicitModel || base.modelUrl;
  const matchingPreview = modelUrl === base.modelUrl;
  const sourceModelUrl = record.sourceModelUrl === undefined
    ? (matchingPreview ? base.sourceModelUrl : undefined) : record.sourceModelUrl;
  const matchingSource = (sourceModelUrl || modelUrl) === (base.sourceModelUrl || base.modelUrl);
  const inheritsDownload = matchingPreview && matchingSource;
  const merged = {...base, ...record};
  const rawName = record.name || base.name || record.id;
  return {
    ...merged,
    id:String(record.id),
    name:record.displayName || objectNames[rawName] || rawName,
    originalName:record.originalName || rawName,
    type:'object',
    isObject:true,
    category:objectCategory(merged),
    modelUrl,
    sourceModelUrl,
    sourceModelSha256:record.sourceModelSha256 ?? (inheritsDownload ? base.sourceModelSha256 : undefined),
    previewModelSha256:record.previewModelSha256 ?? (inheritsDownload ? base.previewModelSha256 : undefined),
    downloadOptions:record.downloadOptions ?? (inheritsDownload ? base.downloadOptions : undefined),
    modelAsset:record.modelAsset || (explicitModel ? undefined : base.modelAsset),
    variants:record.variants || (explicitModel ? [] : base.variants),
    previewUrl:record.previewUrl || record.thumbnailUrl || base.previewUrl,
    notes:Array.isArray(record.notes) ? record.notes : Array.isArray(base.notes) ? base.notes : [],
    provenance:record.provenance || base.provenance || {},
    assemblyStatus:record.assemblyStatus || '源对象静态重组'
  };
}

export function projectLibraryItems(data, objectNames = {}) {
  const basesById = new Map();
  const basesBySourceId = new Map();
  const resources = data.catalog.assets.map(record => {
    const resource = normalizeResource(record);
    if (isUsableIdentity(record.id) && !basesById.has(resource.id)) basesById.set(resource.id, resource);
    if (isUsableIdentity(record.sourceId) && !basesBySourceId.has(record.sourceId)) basesBySourceId.set(record.sourceId, resource);
    return resource;
  });
  const objects = (data.objectCatalog.objects || data.objectCatalog.assets).map((record, index) => {
    const base = basesById.get(record.assetId) ?? basesById.get(record.prefabId) ?? basesBySourceId.get(record.sourceId) ?? {};
    const item = normalizeObject(record, base, objectNames);
    const additions = data.versionAdditions?.get(item.id);
    if (additions?.length) {
      item.variants = appendModelVariants(item, additions);
      const tags = item.variants.flatMap(variant =>
        variant?.ingestedAddition && Array.isArray(variant.tags) ? variant.tags : []);
      item.tags = [...new Set([...(Array.isArray(item.tags) ? item.tags : []), ...tags])];
    }
    const options = data.optionAdditions?.get(item.id);
    if (options?.length) item.variants = appendDownloadOptions(item, options);
    item.catalogOrder = index;
    return item;
  });
  return {objects, resources, basesBySourceId};
}

export function createCartAssetResolver(registry, {fetchFile = globalThis.fetch} = {}) {
  const catalogs = new WeakMap();

  async function loadAssets(project, signal) {
    await verifyRegisteredProject(project, {fetchFile, signal});
    const read = createProjectJSONReader(project.config, {fetchFile});
    const data = await loadProjectData(project, (url, required) => read(url, required, {signal, cache:'no-store'}));
    const {objects} = projectLibraryItems(data, project.objectNames);
    return new Map(objects.map(object => [object.id, object]));
  }

  return async ({projectId, datasetId}, assetId, signal) => {
    signal?.throwIfAborted();
    const project = registry.forProject(projectId);
    if (project.config.datasetId !== datasetId) throw Error('清单中的数据集已更换，请从当前目录重新选配');
    let current = signal && catalogs.get(signal);
    if (!current || current.projectId !== projectId) {
      current = {projectId, assets:loadAssets(project, signal)};
      if (signal) catalogs.set(signal, current);
    }
    const item = (await current.assets).get(assetId);
    signal?.throwIfAborted();
    if (!item || !isLibraryModel(item)) throw Error('目录中找不到清单里的模型');
    const asset = resolveDownloadAsset(item, null, project.config.resourceResolver.resolve);
    return {...asset, projectLabel:project.config.label};
  };
}
