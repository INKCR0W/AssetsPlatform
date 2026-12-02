import {PORTABLE_SHADER_MODES, TEXTURE_CHANNELS, UNITY_SHADER_ID_PATTERN} from './asset-package.mjs';

const MODEL_PATH = /\.glb$/i;
const IMAGE_FORMATS = new Map([['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg']]);
const optionKinds = ['textures', 'motions', 'shaders'];
const sha256Pattern = /^[0-9a-f]{64}$/;

function pathname(url) {
  try { return new URL(url, 'http://localhost').pathname; } catch { return ''; }
}

function extension(url) {
  return pathname(url).split('.').pop().toLowerCase();
}

function sourceModelUrl(record) {
  const url = record?.sourceModelUrl;
  return typeof url === 'string' && url ? url : undefined;
}

export function hasDownloadModel(record) {
  if (typeof record?.modelUrl !== 'string' || !record.modelUrl || !pathname(record.modelUrl)) return false;
  return record.modelAsset?.format === 'glb' || MODEL_PATH.test(pathname(record.modelUrl));
}

export function modelVariants(item) {
  return Array.isArray(item.variants)
    ? item.variants.filter(variant => typeof variant?.id === 'string' && variant.id && hasDownloadModel(variant))
    : [];
}

export function galleryModel(item) {
  const version = selectLibraryModelVersion(item, libraryModelVersions(item));
  if (!version) return item;
  if (usesBaseModel(item, version)) return item;
  return {...item, modelUrl:version.modelUrl, modelAsset:version.modelAsset,
    sourceModelUrl:sourceModelUrl(version), sourceModelSha256:version.sourceModelSha256,
    resourceBaseUrl:version.resourceBaseUrl, previewUrl:version.previewUrl};
}

export function isLibraryModel(item) {
  return item.isObject && (hasDownloadModel(item) || modelVariants(item).length > 0);
}

function usesBaseModel(item, version) {
  const baseSource = sourceModelUrl(item) || item.modelUrl;
  return !version.ingestedAddition && version.modelUrl === item.modelUrl &&
    (sourceModelUrl(version) || baseSource) === baseSource;
}

function implicitBaseVariant(item, variants) {
  if (!hasDownloadModel(item) || variants.some(version => usesBaseModel(item, version))) return;
  const ids = new Set(variants.map(version => version.id));
  let id = 'base';
  while (ids.has(id)) id += '-model';
  return {
    id, label:'默认版', modelUrl:item.modelUrl, modelAsset:item.modelAsset, sourceModelUrl:sourceModelUrl(item),
    sourceModelSha256:item.sourceModelSha256, downloadOptions:item.downloadOptions,
    resourceBaseUrl:item.resourceBaseUrl, previewUrl:item.previewUrl, implicitBase:true
  };
}

export function libraryModelVersions(item) {
  const versions = new Map();
  for (const version of modelVariants(item)) {
    if (!versions.has(version.id)) versions.set(version.id, version);
  }
  const entries = [...versions.values()];
  const base = implicitBaseVariant(item, entries);
  return base ? [base, ...entries] : entries;
}

export function selectLibraryModelVersion(item, versions, versionId) {
  return versions.find(version => version.id === versionId) ||
    versions.find(version => usesBaseModel(item, version)) || versions[0];
}

export function appendModelVariants(item, additions) {
  const original = Array.isArray(item.variants) ? item.variants : [];
  const ids = new Set(original.map(version => version?.id));
  const appended = [];
  for (const version of modelVariants({variants:additions})) {
    if (ids.has(version.id)) continue;
    ids.add(version.id);
    appended.push({...version, ingestedAddition:true});
  }
  if (!appended.length) return original;
  const base = implicitBaseVariant(item, modelVariants(item));
  return [...(base ? [base] : []), ...original, ...appended];
}

function effectiveOptions(item, version) {
  return version.downloadOptions ?? (usesBaseModel(item, version) ? item.downloadOptions : undefined);
}

export function appendDownloadOptions(item, additions) {
  const updates = new Map();
  const versions = new Map(libraryModelVersions(item).map(version => [version.id, version]));
  for (const {versionId, options, assetIds, modelSha256, previewSha256} of additions) {
    const version = updates.get(versionId) || versions.get(versionId);
    if (!version) continue;
    const existing = effectiveOptions(item, version);
    const downloadOptions = {...existing};
    for (const kind of optionKinds) {
      if (!options[kind]?.length) continue;
      const entries = Array.isArray(existing?.[kind]) ? existing[kind] : [];
      downloadOptions[kind] = [...entries, ...options[kind]];
    }
    const declaredIdentity = modelSha256 ? {sourceModelSha256:modelSha256, previewModelSha256:previewSha256} : {};
    updates.set(versionId, {...version, ...declaredIdentity, downloadOptions,
      ingestedOptionAssetIds:[...new Set([...(version.ingestedOptionAssetIds || []), ...assetIds])]});
  }
  if (!updates.size) return item.variants;
  const original = Array.isArray(item.variants) ? item.variants : [];
  const originalIds = new Set(original.map(version => version?.id));
  const inserted = [...updates.values()].filter(version => !originalIds.has(version.id));
  return [...inserted, ...original.map(version => updates.get(version?.id) || version)];
}

function registeredOptions(options, resolve, kind) {
  const seen = new Set();
  if (!Array.isArray(options)) return [];
  return options.flatMap(option => {
    if (typeof option?.id !== 'string' || !option.id || seen.has(option.id) ||
        typeof option.url !== 'string' || !option.url) return [];
    const hashes = {};
    for (const key of ['sourceSha256', 'previewSha256']) {
      if (option[key] === undefined) continue;
      if (typeof option[key] !== 'string' || !sha256Pattern.test(option[key])) return [];
      hashes[key] = option[key];
    }
    const url = resolve(option.url);
    const label = typeof option.label === 'string' && option.label ? option.label : option.id;
    if (kind === 'texture') {
      const mimeType = IMAGE_FORMATS.get(extension(url));
      const channel = option.channel ?? 'baseColor';
      if (!mimeType || !Number.isSafeInteger(option.materialIndex) || option.materialIndex < 0 ||
          !TEXTURE_CHANNELS.includes(channel)) return [];
      const sourceUrl = option.sourceTextureUrl ? resolve(option.sourceTextureUrl) : url;
      const sourceMimeType = IMAGE_FORMATS.get(extension(sourceUrl));
      if (!sourceMimeType) return [];
      seen.add(option.id);
      return [{id:option.id, label, url, mimeType, sourceUrl, sourceMimeType, materialIndex:option.materialIndex, channel, ...hashes}];
    }
    if (extension(url) !== 'glb' || !Number.isSafeInteger(option.index) || option.index < 0) return [];
    const sourceUrl = option.sourceMotionUrl ? resolve(option.sourceMotionUrl) : undefined;
    if (sourceUrl !== undefined && extension(sourceUrl) !== 'glb') return [];
    seen.add(option.id);
    return [{id:option.id, label, url, index:option.index, ...(sourceUrl ? {sourceUrl} : {}), ...hashes}];
  });
}

function registeredShaders(options) {
  const seen = new Set();
  if (!Array.isArray(options)) return [];
  return options.flatMap(option => {
    const {id, label, materialIndex, mode, unityShaderId} = option || {};
    if (typeof id !== 'string' || !id || id.startsWith('builtin:') || seen.has(id) ||
        !Number.isSafeInteger(materialIndex) || materialIndex < 0 || !PORTABLE_SHADER_MODES.includes(mode) ||
        (unityShaderId !== undefined && (typeof unityShaderId !== 'string' || !UNITY_SHADER_ID_PATTERN.test(unityShaderId)))) return [];
    seen.add(id);
    return [{id, label:typeof label === 'string' && label ? label : id, materialIndex, mode,
      ...(unityShaderId === undefined ? {} : {unityShaderId})}];
  });
}

export function configurationSearchLabels(item) {
  const labels = [];
  for (const version of libraryModelVersions(item)) {
    if (typeof version.label === 'string') labels.push(version.label);
    const options = effectiveOptions(item, version);
    for (const kind of optionKinds) {
      if (!Array.isArray(options?.[kind])) continue;
      for (const choice of options[kind]) {
        const label = choice?.label || choice?.id;
        if (typeof label === 'string') labels.push(label);
      }
    }
  }
  return labels;
}

export function resolveDownloadAsset(item, activeVariant, resolve = url => url) {
  const entries = libraryModelVersions(item);
  const baseSource = sourceModelUrl(item) || item.modelUrl;
  if (!entries.length) return null;
  const versions = entries.map(entry => {
    const sameModel = usesBaseModel(item, entry);
    const options = effectiveOptions(item, entry);
    const url = resolve(entry.modelUrl);
    const original = sourceModelUrl(entry) || (sameModel ? baseSource : entry.modelUrl);
    const sourceSha256 = entry.sourceModelSha256 ?? (sameModel ? item.sourceModelSha256 : undefined);
    const previewSha256 = entry.previewModelSha256 ?? (sameModel ? item.previewModelSha256 : undefined);
    return {
      id:entry.id, label:entry.label || entry.id, url, sourceUrl:resolve(original),
      ...(sourceSha256 === undefined ? {} : {sourceSha256}),
      ...(previewSha256 === undefined ? {} : {previewSha256}),
      textures:registeredOptions(options?.textures, resolve, 'texture'),
      motions:registeredOptions(options?.motions, resolve, 'motion'),
      shaders:registeredShaders(options?.shaders)
    };
  });
  return {id:item.id, name:item.name, versions,
    activeVersionId:selectLibraryModelVersion(item, entries, activeVariant?.id).id};
}
