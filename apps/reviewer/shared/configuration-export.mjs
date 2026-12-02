import {PREVIEW_LIMITS, readBoundedResponse} from '../viewer.mjs';
import {inspectModel, prepareModel} from './asset-package.mjs';
import {animationNameHash, modelContentHash, prepareUnityConfiguration, unityConfigurationArchiveByteLength} from './unity-bundle.mjs';

export const MAX_CONFIGURATION_INPUT_BYTES = 128 * 1024 * 1024;
export const MAX_ARCHIVE_MODEL_BYTES = 128 * 1024 * 1024;
export const CONFIGURATION_HASH_UNAVAILABLE = '请使用 HTTPS 或 localhost 才能校验、保存和下载选配。';
const PREVIEW_TEXTURE_BYTES = 16 * 1024 * 1024;

export function hasConfigurationHashes() {
  return typeof globalThis.crypto?.subtle?.digest === 'function';
}

function requireConfigurationHashes() {
  if (!hasConfigurationHashes()) throw Error(CONFIGURATION_HASH_UNAVAILABLE);
}

export async function readAsset(url, limit, signal) {
  signal?.throwIfAborted();
  const response = await fetch(url, {signal, redirect:'error', cache:'no-store'});
  if (!response.ok) {
    await response.body?.cancel();
    throw Error(`读取资源失败（HTTP ${response.status}）`);
  }
  const bytes = await readBoundedResponse(response, limit);
  signal?.throwIfAborted();
  return bytes;
}

async function readNamedAsset(url, limit, signal, description) {
  try {
    return await readAsset(url, limit, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw Error(`${description}：${error.message}`, {cause:error});
  }
}

function originalUrl(asset) {
  return asset.sourceUrl || asset.url;
}

export function sharesPreviewSource(asset) {
  return originalUrl(asset) === asset.url;
}

function ingredientDigest(bytes, digests) {
  if (!digests.has(bytes)) digests.set(bytes, modelContentHash(bytes));
  return digests.get(bytes);
}

export async function verifyAssetContent(bytes, asset, message, {original = false, approvedDigest, digests} = {}) {
  const sameFile = sharesPreviewSource(asset);
  const expectations = original
    ? [approvedDigest, asset.sourceSha256, sameFile ? asset.previewSha256 : undefined]
    : [approvedDigest, asset.previewSha256, sameFile ? asset.sourceSha256 : undefined];
  const pins = expectations.filter(Boolean);
  if (!pins.length) return;
  requireConfigurationHashes();
  const digest = await (digests ? ingredientDigest(bytes, digests) : modelContentHash(bytes));
  if (pins.some(expected => digest !== expected)) throw Error(message);
}

function createConfigurationReader(signal, {model, modelUrl} = {}) {
  let available = MAX_CONFIGURATION_INPUT_BYTES - (model?.byteLength ?? 0);
  const parts = new Map(model ? [[modelUrl, model]] : []);
  return async (url, limit, description) => {
    signal?.throwIfAborted();
    const existing = parts.get(url);
    if (existing) {
      if (existing.byteLength > limit) throw Error(`${description}：文件超出大小限制`);
      return existing;
    }
    if (available <= 0) throw Error('配置使用的资源文件过大');
    const bytes = await readNamedAsset(url, Math.min(limit, available), signal, description);
    available -= bytes.byteLength;
    parts.set(url, bytes);
    return bytes;
  };
}

export async function readConfigurationAssets(model, textures, motions, {modelUrl, signal, original = false, approvedSources}) {
  const readPart = createConfigurationReader(signal, {model, modelUrl});
  const verifyInputs = original || hasConfigurationHashes();
  const digests = new Map();

  const textureData = [];
  for (const [index, texture] of textures.entries()) {
    const url = original ? originalUrl(texture) : texture.url;
    const mimeType = original ? texture.sourceMimeType || texture.mimeType : texture.mimeType;
    const limit = original ? PREVIEW_LIMITS.imageBytes : PREVIEW_TEXTURE_BYTES;
    const description = `贴图「${texture.label}」`;
    const bytes = await readPart(url, limit, description);
    const approvedDigest = original ? approvedSources?.textures?.[index] : approvedSources?.preview?.textures?.[index];
    if (verifyInputs) await verifyAssetContent(bytes, texture,
      `${description}与已登记或已确认的内容不一致`, {original, approvedDigest, digests});
    textureData.push({bytes, mimeType, materialIndex:texture.materialIndex, channel:texture.channel ?? 'baseColor'});
  }

  const extraClips = [];
  for (const [index, clip] of motions.entries()) {
    const url = original ? originalUrl(clip) : clip.url;
    const description = `外部动作「${clip.label}」`;
    const bytes = await readPart(url, PREVIEW_LIMITS.downloadBytes, description);
    const approvedDigest = original ? approvedSources?.motions?.[index] : approvedSources?.preview?.motions?.[index];
    if (verifyInputs) await verifyAssetContent(bytes, clip,
      `${description}与已登记或已确认的内容不一致`, {original, approvedDigest, digests});
    extraClips.push({bytes, index:clip.index});
  }
  return {textures:textureData, extraClips};
}

export async function approveSharedInputs({version, model, textures, motions, ingredients}, signal) {
  requireConfigurationHashes();
  const digests = new Map();
  async function hashParts(parts) {
    const hashes = [];
    for (const {bytes} of parts) {
      signal?.throwIfAborted();
      hashes.push(await ingredientDigest(bytes, digests));
    }
    return hashes;
  }

  signal?.throwIfAborted();
  const preview = {
    model:await ingredientDigest(model, digests),
    textures:await hashParts(ingredients.textures),
    motions:await hashParts(ingredients.extraClips)
  };
  signal?.throwIfAborted();
  return {
    model:sharesPreviewSource(version) ? preview.model : null,
    textures:textures.map((asset, index) => sharesPreviewSource(asset) ? preview.textures[index] : null),
    motions:motions.map((asset, index) => sharesPreviewSource(asset) ? preview.motions[index] : null),
    preview
  };
}

function verifyOriginalSelection(model, row) {
  const {materials, clips, usedMaterialIndices} = inspectModel(model, {configuration:true});
  const usedMaterials = new Set(usedMaterialIndices);
  if ([...row.textures, ...row.shaders].some(({materialIndex, materialLabel}) =>
    !usedMaterials.has(materialIndex) || materials[materialIndex]?.label !== materialLabel) ||
      row.nativeClips.some(clip => clips[clip.index]?.label !== clip.label)) {
    throw Error('原始模型的材质或动画与网页预览不一致');
  }
}

async function verifyUnpinnedPreviews(row, signal, expectedPreview = '选入清单时') {
  const readPart = createConfigurationReader(signal);
  const digests = new Map();
  async function verify(asset, approvedOriginal, limit, description) {
    if (approvedOriginal || sharesPreviewSource(asset) || !asset.previewSha256) return;
    const bytes = await readPart(asset.url, limit, description);
    await verifyAssetContent(bytes, asset, `${description}内容与${expectedPreview}不一致`, {digests});
  }
  const {approvedSources} = row;
  await verify(row.version, approvedSources?.model, PREVIEW_LIMITS.downloadBytes, `模型「${row.asset.name}」的预览`);
  for (const [index, texture] of row.textures.entries()) {
    await verify(texture, approvedSources?.textures?.[index], PREVIEW_TEXTURE_BYTES, `贴图「${texture.label}」的预览`);
  }
  for (const [index, motion] of row.motions.entries()) {
    await verify(motion, approvedSources?.motions?.[index], PREVIEW_LIMITS.downloadBytes, `外部动作「${motion.label}」的预览`);
  }
}

export function bakeConfiguration(model, row, ingredients, validatePreview) {
  return prepareModel(model, {
    ...ingredients, clips:row.nativeClips.map(clip => clip.index),
    shaders:row.shaders.map(({materialIndex, mode, unityShaderId}) => ({materialIndex, mode, unityShaderId})),
    defaultClipIndex:row.defaultClipIndex, validatePreview
  });
}

async function readOriginalModel(row, signal) {
  const modelUrl = originalUrl(row.version);
  const model = await readNamedAsset(modelUrl, PREVIEW_LIMITS.downloadBytes, signal, `原始模型「${row.asset.name}」`);
  await verifyAssetContent(model, row.version, '原始模型内容与已确认的版本不一致，请检查入库记录或重新预览', {
    original:true, approvedDigest:row.approvedSources?.model
  });
  signal?.throwIfAborted();
  return {model, modelUrl};
}

async function finishExportRow(row, {bytes, unityMaterials, defaultClipName}, {signal, checkedModelSha256}) {
  const [modelSha256, defaultClipNameSha256] = await Promise.all([
    modelContentHash(bytes), animationNameHash(defaultClipName)
  ]);
  signal?.throwIfAborted();
  if (checkedModelSha256 !== undefined && checkedModelSha256 !== modelSha256) {
    throw Error('原件在检查后已变更，请重新检查此配置');
  }
  const prepared = {...row, bytes, unityMaterials, modelSha256, defaultClipNameSha256, defaultClipName};
  const unityConfiguration = await prepareUnityConfiguration(prepared);
  signal?.throwIfAborted();
  return {...prepared, archiveByteLength:unityConfigurationArchiveByteLength(unityConfiguration)};
}

export async function prepareExportRow(row, {signal, checkedModelSha256} = {}) {
  requireConfigurationHashes();
  await verifyUnpinnedPreviews(row, signal);
  const {model, modelUrl} = await readOriginalModel(row, signal);
  verifyOriginalSelection(model, row);
  const ingredients = await readConfigurationAssets(model, row.textures, row.motions, {
    modelUrl, signal, original:true, approvedSources:row.approvedSources
  });
  signal?.throwIfAborted();
  const sameFileInputs = [row.version, ...row.textures, ...row.motions].every(sharesPreviewSource);
  const prepared = bakeConfiguration(model, row, ingredients, sameFileInputs);
  if (prepared.defaultClipName !== row.defaultClipName) throw Error('原始模型的默认动画与网页预览不一致');
  return finishExportRow(row, prepared, {signal, checkedModelSha256});
}

export async function prepareDefaultExportRow(asset, {projectId, datasetId}, {signal} = {}) {
  requireConfigurationHashes();
  const version = asset?.versions?.find(candidate => candidate.id === asset.activeVersionId);
  if (!version) throw Error('目录中找不到默认模型版本');
  const row = {projectId, datasetId, asset, version, textures:[], motions:[], shaders:[],
    approvedSources:{model:version.sourceSha256}};
  await verifyUnpinnedPreviews(row, signal, '目录登记的摘要');
  const {model} = await readOriginalModel(row, signal);
  const {clips} = inspectModel(model);
  const prepared = prepareModel(model, {validatePreview:sharesPreviewSource(version)});
  return finishExportRow({...row, motionLabels:clips.map(clip => clip.label)}, prepared, {signal});
}
