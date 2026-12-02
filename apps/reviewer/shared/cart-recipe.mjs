import {PORTABLE_SHADER_MODES, TEXTURE_CHANNELS, UNITY_SHADER_ID_PATTERN} from './asset-package.mjs';

const hashPattern = /^[0-9a-f]{64}$/;
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const validLabel = value => typeof value === 'string' && value.length <= 8192;
const validIndex = value => Number.isSafeInteger(value) && value >= 0;
const validHash = value => typeof value === 'string' && hashPattern.test(value);
const optionalHash = value => value === undefined || validHash(value);

export function sameCartScope(a, b) {
  return a.projectId === b.projectId && a.datasetId === b.datasetId;
}

function pinContent(asset, {source, preview}) {
  const sourceSha256 = asset.sourceSha256 ?? source ?? undefined;
  const previewSha256 = preview ?? asset.previewSha256 ?? undefined;
  return {
    ...(sourceSha256 === undefined ? {} : {sourceSha256}),
    ...(previewSha256 === undefined ? {} : {previewSha256})
  };
}

export function captureCartRecipe(row) {
  const {asset, version, textures, shaders, motions, nativeClips, defaultClipKey, defaultClipName, approvedSources} = row;
  return {
    assetId:asset.id, assetLabel:String(asset.name), versionId:version.id, versionLabel:String(version.label),
    model:pinContent(version, {source:approvedSources.model, preview:approvedSources.preview?.model}),
    textures:textures.map(({id, materialIndex, materialLabel, channel, label}, index) => ({
      id, materialIndex, materialLabel, channel:channel ?? 'baseColor', label,
      ...pinContent(textures[index], {source:approvedSources.textures[index], preview:approvedSources.preview?.textures[index]})
    })),
    shaders:shaders.map(({id, materialIndex, materialLabel, mode, unityShaderId, label}) => ({
      materialIndex, materialLabel, mode, label,
      ...(id === undefined ? {} : {id}), ...(unityShaderId === undefined ? {} : {unityShaderId})
    })),
    motions:motions.map(({id, index, label}, position) => ({
      id, index, label,
      ...pinContent(motions[position], {source:approvedSources.motions[position], preview:approvedSources.preview?.motions[position]})
    })),
    nativeClips:nativeClips.map(({index, label}) => ({index,label})),
    defaultClipKey:defaultClipKey ?? null,
    defaultClipName:defaultClipName ?? null
  };
}

function validPin(value) {
  return value && optionalHash(value.sourceSha256) && validHash(value.previewSha256);
}

function validPickArray(picks, limit, validate, pickId) {
  return Array.isArray(picks) && picks.length <= limit && Array.from(picks).every(pick => pick && validate(pick)) &&
    new Set(picks.map(pickId)).size === picks.length;
}

function clipKeys({nativeClips, motions}) {
  return [...nativeClips.map(clip => `native:${clip.index}`), ...motions.map(clip => `motion:${clip.id}`)];
}

function validRecipe(recipe) {
  if (!recipe || !validId(recipe.assetId) || !validId(recipe.versionId) ||
      !validLabel(recipe.assetLabel) || !validLabel(recipe.versionLabel) || !validPin(recipe.model)) return false;
  const material = pick => validIndex(pick.materialIndex) && validLabel(pick.materialLabel) && validLabel(pick.label);
  const clip = pick => validIndex(pick.index) && validLabel(pick.label);
  if (!validPickArray(recipe.textures, 8192, pick => validId(pick.id) && material(pick) &&
        TEXTURE_CHANNELS.includes(pick.channel) && validPin(pick), pick => `${pick.materialIndex}:${pick.channel}`) ||
      !validPickArray(recipe.shaders, 2048, pick => material(pick) && PORTABLE_SHADER_MODES.includes(pick.mode) &&
        (pick.id === undefined || validId(pick.id)) && (pick.unityShaderId === undefined ||
          (pick.id !== undefined && typeof pick.unityShaderId === 'string' && UNITY_SHADER_ID_PATTERN.test(pick.unityShaderId))),
        pick => pick.materialIndex) ||
      !validPickArray(recipe.motions, 32, pick => validId(pick.id) && clip(pick) && validPin(pick), pick => pick.id) ||
      !validPickArray(recipe.nativeClips, 1024, clip, pick => pick.index)) return false;
  const keys = clipKeys(recipe);
  return keys.length ? keys.includes(recipe.defaultClipKey) && validLabel(recipe.defaultClipName) :
    recipe.defaultClipKey === null && recipe.defaultClipName === null;
}

export function isCartEntry(entry) {
  return Boolean(entry && validId(entry.id) && Number.isSafeInteger(entry.revision) && entry.revision > 0 &&
    validId(entry.scope?.projectId) && validId(entry.scope?.datasetId) && validRecipe(entry.recipe));
}

function resolvePinnedAsset(asset, pin, message) {
  for (const key of ['sourceSha256', 'previewSha256']) {
    if (asset[key] && pin[key] && asset[key] !== pin[key]) throw Error(message);
  }
  return {...asset, ...pinContent(asset, {source:pin.sourceSha256, preview:pin.previewSha256})};
}

export function resolveCartRecipe(entry, asset) {
  const {recipe, scope, id, revision} = entry;
  if (asset?.id !== recipe.assetId) throw Error('目录中的模型已不可用');
  const current = asset.versions.find(candidate => candidate.id === recipe.versionId);
  if (!current) throw Error('清单中的模型版本已不可用');
  const version = resolvePinnedAsset(current, recipe.model, '模型版本的内容已变更');
  const textures = recipe.textures.map(pick => {
    const texture = version.textures.find(candidate => candidate.id === pick.id &&
      candidate.materialIndex === pick.materialIndex && (candidate.channel ?? 'baseColor') === pick.channel);
    const error = `贴图「${pick.label}」的登记或内容已变更`;
    if (!texture) throw Error(error);
    return {...resolvePinnedAsset(texture, pick, error), materialLabel:pick.materialLabel, channel:pick.channel};
  });
  const shaders = recipe.shaders.map(pick => {
    if (pick.id === undefined) return pick;
    const shader = version.shaders.find(candidate => candidate.id === pick.id && candidate.materialIndex === pick.materialIndex &&
      candidate.mode === pick.mode && candidate.unityShaderId === pick.unityShaderId);
    if (!shader) throw Error(`着色器「${pick.label}」的登记已变更`);
    return {...shader, materialLabel:pick.materialLabel};
  });
  const motions = recipe.motions.map(pick => {
    const motion = version.motions.find(candidate => candidate.id === pick.id && candidate.index === pick.index);
    const error = `动作「${pick.label}」的登记或内容已变更`;
    if (!motion) throw Error(error);
    return resolvePinnedAsset(motion, pick, error);
  });
  const {nativeClips, defaultClipKey, defaultClipName} = recipe;
  const pinnedTextures = new Map(textures.map(texture => [texture.id, texture]));
  const pinnedMotions = new Map(motions.map(motion => [motion.id, motion]));
  version.textures = version.textures.map(texture => pinnedTextures.get(texture.id) ?? texture);
  version.motions = version.motions.map(motion => pinnedMotions.get(motion.id) ?? motion);
  return {
    ...scope, id, revision, asset, version, textures, shaders, motions, nativeClips,
    defaultClipIndex:defaultClipKey === null ? undefined : clipKeys(recipe).indexOf(defaultClipKey),
    defaultClipKey:defaultClipKey ?? undefined, defaultClipName,
    motionLabels:[...nativeClips.map(clip => clip.label), ...motions.map(clip => clip.label)],
    approvedSources:{model:recipe.model.sourceSha256, textures:recipe.textures.map(texture => texture.sourceSha256),
      motions:recipe.motions.map(clip => clip.sourceSha256)}
  };
}

export function describeCartEntry({recipe}) {
  return {
    version:{label:recipe.versionLabel}, textures:recipe.textures, shaders:recipe.shaders,
    defaultClipName:recipe.defaultClipName,
    motionLabels:[...recipe.nativeClips, ...recipe.motions].map(clip => clip.label)
  };
}
