import { importReviewBackup, canRestoreReviewSnapshot, restoreReviewSnapshot } from './shared/review-import.mjs';
import { commonIndexedProfiles } from './shared/common-render-profiles.mjs';
import { exportAssetIndex, reviewBackupIdentity, reviewExportBlob, reviewSnapshotBlob, reviewStateSnapshot } from './shared/review-export.mjs';
import { describePreviewFailure, showPreviewFailure } from './shared/preview-failure-5e4d0bcf88f3.mjs';
import { guardStartup } from './shared/startup-state.mjs';
import { mountPartnerSelections } from './shared/selection-client.mjs';
let partnerSelections = null,
  legacySelected = [];
import { createViewer, createThumbnailRenderer, configureRenderer, renderIdentity, downloadResource } from './shared/viewer-adapter.mjs';
import { createPreviewQueue } from './shared/preview-queue.mjs';
import { createWorkbench, createWorkbenchState } from './shared/workbench.mjs';
import { loadProject, loadProjectData, assetURL } from './shared/project-loader.mjs';
import { createProjectJSONReader } from './shared/project-loader.mjs';
import { createCartAssetResolver, normalizeResource, projectLibraryItems } from './shared/project-library.mjs';
import { browserStorage, loadReviewState, createReviewWriter } from './shared/selection-state.mjs';
import { configureShell as mountShell, renderEvidenceSections } from './shared/shell-controller.mjs';
import { getResourceResolver, mapResourceData, createProjectScope } from './shared/resource-url.mjs';
import {
  configurationSearchLabels, galleryModel, isLibraryModel, libraryModelVersions,
  resolveDownloadAsset, selectLibraryModelVersion
} from './shared/download-catalog.mjs';
import { mountDownloadWorkbench } from './shared/download-workbench.mjs';
import { createTeamClient, TeamInputError } from './shared/team-client.mjs';
const project = await guardStartup(() => loadProject());
const {
  config,
  typeLabels: projectTypeLabels,
  categoryLabels,
  objectNames
} = project;
const typeLabels = {
  mesh: '模型',
  material: '材质',
  texture: '贴图',
  animation: '动作',
  prefab: 'Prefab',
  shader: '着色器',
  audio: '音频',
  object: '物件',
  other: '其他',
  ...projectTypeLabels
};
// Project descriptors select data and capabilities, never a project-specific landing page.
config.capabilities = {
  ...config.capabilities,
  weaponSpotlight: false,
  effects: false,
  research: false
};
const resourceResolver = getResourceResolver(config),
  resourceScope = createProjectScope(resourceResolver),
  readJSON = createProjectJSONReader(config, {resolver:resourceResolver, scope:resourceScope});
const modelLibrary = config.dataKind === 'indexed';
let downloadWorkbench = null, teamTag = '';
let composerOpener, detailOpener;
let defaultProfiles = project.defaultProfiles;
await guardStartup(() => configureRenderer(config));
import { createPlaybackTimeline } from './shared/playback-timeline.mjs';
import { verifiedAnimationRecord, resolveAnimation, verifiedViewerClips } from './shared/animation-contract.mjs';
const {
  REVIEW_STATUSES,
  sanitizeReviews,
  parseReviewImport,
  countByType,
  readDefaultProfile,
  writeDefaultProfile,
  PAGE_SIZE,
  PAGE_SIZE_OPTIONS,
  pageSlice,
  paginationTokens,
  resolveJumpPage,
  createBatchReviewIntent,
  selectionRange,
  adjacentAsset,
  detailShortcut
} = createWorkbench(config);
const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
})[char]);
const fmt = value => value === undefined || value === null ? '未提取' : Number(value).toLocaleString('zh-CN');
const KEY = config.reviewKey;
const AUTO_ADVANCE_KEY = 'assets-platform:reviewer:auto-advance';
const PAGE_SIZE_KEY = 'assets-platform:reviewer:page-size';
let catalog,
  objectCatalog,
  profileSources = [],
  diagnostics = new Map(),
  resources = [],
  objects = [],
  profiles = [...defaultProfiles],
  items = [],
  itemMap = new Map(),
  resourceMap = new Map(),
  sourceMap = new Map();
let state = {
  ...createWorkbenchState(),
  page: resolveJumpPage(new URL(location.href).searchParams.get('page'), Number.MAX_SAFE_INTEGER) ?? 1,
  pageSize: PAGE_SIZE,
  animation: 'all',
  facets: {
    ...(config.defaultFacets || {})
  },
  layout: 'grid'
};
let projectData,
  currentVariant = null,
  hierarchyRequest = 0,
  resourceRequest = 0,
  hierarchyAbort = null,
  resourceAbort = null;
let reviews = Object.create(null),
  selected = new Set(),
  storageOK = true,
  current = null,
  detailOrder = [],
  filtered = [],
  pageItems = [],
  selectionAnchor = null,
  comparison = false,
  viewerA = null,
  viewerB = null,
  viewerRequest = 0,
  viewerLoading = false,
  viewerAbort = null,
  syncing = false,
  profileA = config.defaultProfile,
  profileB = 'toon',
  defaultProfile = config.defaultProfile,
  materialRules = {
    version: 1,
    flatCanopySourceMaterialIds: []
  },
  commentTimer,
  saveStatusTimer,
  batchSaveTimer,
  toastTimer;
let weaponEffects = null,
  animationMode = 'constraint',
  actionLibrary = new Map(),
  activeActionId = null,
  actionGroup = 'recommended';
function actionsFor(item) {
  return (actionLibrary.get(item?.id)?.actions || []).filter(a => a.status === 'ready');
}
function currentAction() {
  if (!current || !matchesBaseModel(current, currentVariant)) return null;
  return actionsFor(current).find(a => a.id === activeActionId) || null;
}
function actionRole(a) {
  return a.classification === 'derived_source_state_flow' ? '指定条件完整流程' : a.classification === 'static_pose' ? '静态姿势（无运动）' : a.role || '独立源片段';
}
function renderActionChoices() {
  const list = actionsFor(current),
    select = $('#animation-clip');
  if (!list.length) return;
  const visible = actionGroup === 'recommended' ? list.filter(a => a.recommended) : actionGroup === 'clips' ? list.filter(a => a.classification !== 'derived_source_state_flow') : [];
  select.innerHTML = visible.map(a => `<option value="${esc(a.id)}">${esc(a.name)} (${formatAnimationTime(a.duration)})</option>`).join('');
  select.disabled = actionGroup === 'references';
  if (actionGroup === 'references') select.innerHTML = '<option>未转换引用不提供播放</option>';else select.value = activeActionId;
  $('#animation-library').value = actionGroup;
}
async function selectAction(id, autoplay = false) {
  const action = actionsFor(current).find(a => a.id === id);
  if (!action) return;
  pausePlayback();
  activeActionId = id;
  actionGroup = action.classification === 'derived_source_state_flow' || actionGroup === 'recommended' && action.recommended ? 'recommended' : 'clips';
  const itemId = current?.id,
    resumeEpoch = animationPauseEpoch,
    pending = startViewers(true, false),
    request = viewerRequest;
  await pending;
  if (request === viewerRequest && current?.id === itemId && currentAction()?.id === id && animationClips.some(c => c.id === action.clipId)) {
    if (autoplay && action.classification !== 'static_pose' && actionGroup !== 'references' && resumeEpoch === animationPauseEpoch && !document.hidden) playback.play();
    $('.preview-panel').focus({
      preventScroll: true
    });
  }
}
async function changeActionGroup(group) {
  pausePlayback();
  actionGroup = group;
  const list = actionsFor(current),
    eligible = group === 'recommended' ? list.filter(a => a.recommended) : list.filter(a => a.classification !== 'derived_source_state_flow');
  if (group === 'references') {
    renderActionChoices();
    updateAnimationControls(playback.getState());
    $('#animation-status').textContent = `${relatedResources(current, 'animation').filter(r => !list.some(a => a.sourceClipId === r.sourceId)).length} 个未转换引用`;
    return;
  }
  if (!eligible.some(a => a.id === activeActionId) && eligible.length) {
    activeActionId = eligible[0].id;
    await startViewers(true, false);
  } else {
    renderActionChoices();
    updateAnimationControls(playback.getState());
  }
}
function selectedAnimationRecord(item) {
  return resolveAnimation({
    enabled: config.verifiedAnimation,
    item,
    base: animationRecords.get(item.id),
    action: actionsFor(item).find(a => a.id === activeActionId),
    mode: animationMode,
    references: relatedResources(item, 'animation')
  }).record;
}
async function changeAnimationMode(mode) {
  pausePlayback();
  animationMode = mode === 'source' ? 'source' : 'constraint';
  await startViewers(true);
}
let thumbnailObserver,
  thumbnailEpoch = 0,
  previewQueue,
  animationRecords = new Map(),
  animationClips = [],
  animationPauseEpoch = 0;
const playback = createPlaybackTimeline({
  onFrame: applyAnimationFrame,
  onState: updateAnimationControls
});
const thumbnailKey = (item, profileId = defaultProfile) => renderIdentity(item, viewerProfile(profileById(profileId)), materialRules);
function showToast(message) {
  $('#toast').textContent = message;
  $('#toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('#toast').hidden = true, 4200);
}
function showReviewImportResult(message) {
  const status = $('#audit-modal').open && $('#audit-import-status');
  if (!status) return showToast(message);
  status.textContent = message;
  status.scrollIntoView({ block: 'nearest' });
}
function reviewOf(item) {
  return reviews[item.id] || {
    status: 'pending',
    comment: ''
  };
}
let reviewWriter, commentDirty = false, commentBaseline = '';
function persist(intent) {
  const expectedSelection = new Set(selected);
  if (intent.selection?.clear) expectedSelection.clear();
  for (const id of intent.selection?.add || []) expectedSelection.add(id);
  for (const id of intent.selection?.remove || []) expectedSelection.delete(id);
  const previousRows = state.view === 'selected' || state.view === 'reviewed' ? filterItems() : null;
  reviewWriter ||= createReviewWriter(browserStorage, config);
  const saved = reviewWriter.save(intent, {reviews, selected, legacySelected});
  const known = new Set(itemMap.keys());
  reviews = sanitizeReviews(saved.reviews, known);
  selected = new Set(saved.selected.filter(id => known.has(id)));
  legacySelected = saved.legacySelected;
  storageOK = saved.ok;
  $('#storage-warning').hidden = storageOK;
  const selectionRebased = selected.size !== expectedSelection.size || [...selected].some(id => !expectedSelection.has(id));
  const currentRows = previousRows && filterItems();
  if (previousRows && (selectionRebased || state.view === 'reviewed') && (previousRows.length !== currentRows.length || previousRows.some((item, index) => item !== currentRows[index]))) {
    render();
  } else if (selectionRebased) {
    // Keep existing cards (and keyboard focus) when only selection decoration changed.
    updateSelectionCards();
    renderStats();
  }
  if (selectionRebased && current) $('#detail-selected').checked = selected.has(current.id);
  partnerSelections?.changed();
  return storageOK;
}
function loadState() {
  const saved = loadReviewState(browserStorage, config);
  reviews = saved.reviews;
  selected = new Set(saved.selected);
  legacySelected = saved.legacySelected;
  storageOK = saved.ok;
}
function categoryLabel(id) {
  return categoryLabels[id] || objectCatalog?.categories?.find(c => c.id === id)?.label || catalog?.categories?.find(c => c.id === id)?.label || typeLabels[id] || '其他';
}
const relatedFields = ['assetIds', 'resourceIds', 'meshIds', 'materialIds', 'textureIds', 'shaderIds', 'animationIds',
  'prefabId', 'assetId', 'meshLinks', 'materialLinks', 'textureLinks', 'shaderLinks', 'animationLinks',
  'components', 'links', 'relations'];
function allRelatedIds(object) {
  if (Array.isArray(object.assetIds)) {
    const ids = new Set(object.assetIds.filter(id => resourceMap.has(id)));
    const root = sourceMap.get(object.sourceId);
    if (root?.type === 'prefab') ids.add(root.id);
    return [...ids];
  }
  const ids = new Set();
  const accept = value => {
    if (!value) return;
    if (typeof value === 'string') {
      if (resourceMap.has(value)) ids.add(value);else if (sourceMap.has(value)) ids.add(sourceMap.get(value).id);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(accept);
      return;
    }
    if (typeof value === 'object') {
      accept(value.id);
      accept(value.assetId);
      accept(value.sourceId);
      accept(value.meshId);
      accept(value.materialId);
      accept(value.textureId);
      accept(value.shaderId);
      accept(value.animationId);
      accept(value.materials);
      accept(value.textures);
      accept(value.textureLinks);
    }
  };
  relatedFields.forEach(key => accept(object[key]));
  if (object.sourceId && sourceMap.has(object.sourceId)) ids.add(sourceMap.get(object.sourceId).id);
  for (const id of ids) {
    const resource = resourceMap.get(id);
    if (resource?.type === 'material') {
      accept(resource.textureLinks);
      accept(resource.shaderLinks);
      accept(resource.shaderIds);
    }
  }
  return [...ids];
}
function relatedResources(object, type) {
  return (object.relatedIds || []).map(id => resourceMap.get(id)).filter(a => a && (!type || a.type === type));
}
function dependencyResources(dependencies, type) {
  return (dependencies?.[{
    mesh: 'meshSourceIds',
    material: 'materialSourceIds',
    texture: 'textureSourceIds'
  }[type]] || []).map(id => sourceMap.get(id)).filter(resource => resource?.type === type);
}
function relatedCount(object, type) {
  const diagnostic = diagnostics.get(object.id);
  return diagnostic && ['mesh', 'material', 'texture'].includes(type) ? dependencyResources(diagnostic.activeRenderDependencies, type).length : relatedResources(object, type).length;
}
function searchText(item) {
  const tags = Array.isArray(item.tags) ? item.tags : [];
  const usePaths = Array.isArray(item.usagePaths) ? item.usagePaths : [];
  const configuration = modelLibrary && item.isObject ? configurationSearchLabels(item) : [];
  return [
    item.source, item.sourceLabel, item.nativeType, item.typeLabel, item.description, item.nativeProvenance,
    item.provenance?.sourceBundle, item.provenance?.serializedFile, ...usePaths, item.id, item.name,
    item.originalName, item.sourceId, item.category, item.provenance?.sourceFile, item.provenance?.pathId,
    ...tags, ...configuration, ...(item.relatedIds || []).map(id => resourceMap.get(id)?.name),
    ...(canPlayAnimation(item) ? ['原曲线可播', '离线约束', 'IK'] : [])
  ].filter(value => value !== undefined && value !== null).join(' ').toLowerCase();
}
function normalizeProfiles(data) {
  if (config.capabilities.sourceEvidenceOnlyProfiles) {
    return (data?.profiles || []).filter(record => !defaultProfiles.some(p => p.id === record.id)).map(record => ({
      ...record,
      implemented: false,
      status: 'not-implemented',
      description: record.description || '源着色器资料。浏览器渲染待实现。'
    }));
  }
  const list = Array.isArray(data) ? data : data?.profiles || [];
  return list.map(record => {
    const approximation = record.webApproximation || record.browserApproximation || {};
    const id = record.id;
    const params = approximation.parameters || approximation.uniforms || record.parameters || {};
    const implemented = approximation.implemented !== false && record.implemented !== false && Object.keys(params).length > 0;
    return {
      ...record,
      id,
      label: record.label || record.name || {
        paradise_marsh: 'Paradise Marsh',
        cozy_island: 'CozyIsland',
        hamsters_away: 'HamstersAway'
      }[id] || id,
      mode: approximation.mode || record.mode || (id === 'paradise_marsh' ? 'material' : 'toon'),
      parameters: params,
      implemented,
      status: implemented ? 'evidence-based-approximation' : 'not-implemented',
      description: approximation.description || record.description || record.summary || '浏览器预览使用已恢复的材质参数。',
      unsupportedFeatures: record.unsupportedFeatures || approximation.unsupportedFeatures || [],
      sourceEvidence: record.sourceEvidence || [],
      raw: record
    };
  });
}
function ingestPageUrl(targetObjectId, targetVersionId) {
  const url = new URL('ingest.html', location.href);
  url.search = new URLSearchParams({project:config.projectId, dataset:config.datasetId});
  if (targetObjectId) url.searchParams.set('targetObjectId', targetObjectId);
  if (targetVersionId) url.searchParams.set('targetVersionId', targetVersionId);
  return url.href;
}

async function init() {
  loadState();
  try {
    const size = Number(browserStorage.getItem(PAGE_SIZE_KEY));
    if (PAGE_SIZE_OPTIONS.includes(size)) state.pageSize = size;
  } catch {
    state.pageSize = PAGE_SIZE;
  }
  $('#page-size').value = String(state.pageSize);
  try {
    $('#review-auto-advance').checked = browserStorage.getItem(AUTO_ADVANCE_KEY) !== 'false';
  } catch {
    $('#review-auto-advance').checked = true;
  }
  try {
    projectData = await loadProjectData(project, readJSON);
    catalog = projectData.catalog;
    objectCatalog = projectData.objectCatalog;
    if (projectData.profiles) defaultProfiles = projectData.profiles;
    if (projectData.defaultFilters && !config.defaultFacets) state.facets = {
      ...projectData.defaultFilters
    };
    ({resources, objects, basesBySourceId:sourceMap} = projectLibraryItems(projectData, objectNames));
    resourceMap = new Map(resources.map(a => [a.id, a]));
    if (!objects.length && !projectData.ingestEnabled) throw Error('物件目录暂不可用');
    diagnostics = new Map((projectData.diagnostics?.objects || []).filter(d => objects.some(item => item.id === d.objectId && item.sourceId === d.sourceId)).map(d => [d.objectId, d]));
    for (const object of objects) {
      object.relatedIds = allRelatedIds(object);
      if (diagnostics.has(object.id)) {
        object.name += '（白材质模板）';
        object.description = '未配置身体贴图的 Boid 静态模板；运行时外观尚未恢复。另有已配置的 Frog Instance 可查看。';
      }
    }
    const animationIndex = projectData.animationIndex,
      actionIndex = projectData.actionIndex;
    animationRecords = new Map((animationIndex?.objects || []).filter(record => objects.some(object => object.id === record.objectId && object.sourceId === record.sourceId)).map(record => [record.objectId, record]));
    actionLibrary = new Map((actionIndex?.objects || []).map(o => [o.objectId, o]));
    const evidence = projectData.evidence;
    profileSources = evidence?.sources || [];
    profiles = config.renderer.kind === 'entity' ? [...defaultProfiles] : commonIndexedProfiles([...defaultProfiles, ...normalizeProfiles(evidence)]);
    materialRules = projectData.materialRules || {
      version: 1,
      flatCanopySourceMaterialIds: []
    };
    defaultProfile = readDefaultProfile(browserStorage, profiles);
    profileA = defaultProfile;
    profileB = config.compareProfile || profiles.find(p => p.id !== profileA && p.implemented)?.id || profileA;
    items = [...objects, ...resources];
    itemMap = new Map(items.map(a => [a.id, a]));
    for (const item of items) item.searchText = searchText(item);
    if (projectData.datasets) {
      for (const dataset of Object.values(projectData.datasets)) for (const raw of dataset.resources || []) {
        if (!itemMap.has(raw.id)) {
          const item = normalizeResource(raw);
          item.searchText = searchText(item);
          itemMap.set(item.id, item);
          items.push(item);
        }
      }
    }
    const known = new Set(itemMap.keys());
    reviews = sanitizeReviews(reviews, known);
    selected = new Set([...selected].filter(id => known.has(id)));
    configureShell();
    const ingest = $('#open-ingest');
    ingest.hidden = !projectData.ingestEnabled;
    if (projectData.ingestEnabled) ingest.href = ingestPageUrl();
    buildProfiles();
    buildAudit();
    if (modelLibrary) mountModelLibrary();
    renderNavigation();
    render();
    partnerSelections = await mountPartnerSelections({
      enabled: config.sharedSelections,
      siteId: config.siteId,
      legacyKey: KEY,
      items,
      getSelected: () => selected,
      replaceSelected: ids => {
        selected = new Set(ids);
        renderNavigation();
        render();
      },
      openItem: item => item.isObject ? openDetail(item) : openResource(item),
      getProfile: () => profileById(defaultProfile)
    });
    if (config.capabilities.research) await buildResearch();
    if (config.capabilities.effects) await buildWeaponEffects();
    isReviewImportReady = true;
    $('#import-btn').disabled = $('#mobile-import').disabled = $('#audit-import').disabled = false;
    const pageUrl = new URL(location.href);
    const query = pageUrl.searchParams;
    const cartRow = query.get('cart');
    if (cartRow && downloadWorkbench) {
      query.delete('cart');
      globalThis.history?.replaceState(globalThis.history.state, '', pageUrl);
      await downloadWorkbench.editSaved(cartRow);
    }
    const linkedObject = itemMap.get(query.get('objectId'));
    if (linkedObject && isLibraryModel(linkedObject)) await openDetail(linkedObject, query.get('versionId'));
  } catch (error) {
    $('#load-error').hidden = false;
    $('#load-error').textContent = `${error.message}。请刷新重试；已保留当前审阅记录。`;
    $('#result-description').textContent = '物件目录尚未成功载入';
    console.error(error);
  }
  $('#storage-warning').hidden = storageOK;
}
function isObjectView() {
  return state.view === 'objects';
}
function activeCollection() {
  const collection = state.view === 'objects' ? objects : state.view === 'technical' ? activeResources()
    : state.view === 'selected' ? items.filter(a => selected.has(a.id)) : items.filter(a => reviewOf(a).status !== 'pending');
  return modelLibrary ? collection.filter(isLibraryModel) : collection;
}
function visibleSelection() {
  if (!modelLibrary) return selected;
  return new Set([...selected].filter(id => {
    const item = itemMap.get(id);
    return item && isLibraryModel(item);
  }));
}
function libraryTags(item) {
  return [...new Set([
    ...(Array.isArray(item.tags) ? item.tags.filter(tag => typeof tag === 'string' && tag) : []),
    ...(downloadWorkbench?.tagsFor(item) || [])
  ])];
}
function refreshLibraryTags() {
  const tags = new Set(objects.filter(isLibraryModel).flatMap(libraryTags));
  if (teamTag && !tags.has(teamTag)) teamTag = '';
  const filter = $('#team-tag-filter');
  const options = [...tags].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  filter.replaceChildren(new Option('全部标签', ''), ...options.map(tag => new Option(tag, tag)));
  filter.value = teamTag;
  filter.hidden = !options.length;
}
function mountModelLibrary() {
  const cart = $('#open-download-cart');
  $('[data-view="technical"]').hidden = true;
  $('#preview-filter').hidden = true;
  let team;
  try {
    team = createTeamClient({projectId:config.projectId, datasetId:config.datasetId});
  } catch (error) {
    if (!(error instanceof TeamInputError)) throw error;
    console.warn('当前目录无法启用团队记录：', error.message);
  }
  downloadWorkbench = mountDownloadWorkbench({
    config, team, createViewer, notify:showToast,
    cartNamespace:new URL('project-directory.json', location.href).pathname,
    cartProjectLabel: ({projectId}) => project.directory.projects.find(entry => entry.id === projectId)?.label,
    resolveCartAsset:createCartAssetResolver(project),
    openCartProject: ({id, scope}) => {
      const target = project.forProject(scope.projectId);
      if (target.config.datasetId !== scope.datasetId) throw Error('清单中的数据集已更换');
      const url = new URL(location.href);
      url.search = new URLSearchParams({project:scope.projectId, cart:id});
      location.assign(url.href);
    },
    resolveAsset: (item, variant) => isLibraryModel(item)
      ? resolveDownloadAsset(item, variant, url => resourceResolver.resolve(url)) : null,
    onCartChanged: count => { $('#download-cart-count').textContent = count; },
    onTagsChanged: () => { refreshLibraryTags(); render(); },
    onEditorClosed: () => {
      const opener = composerOpener;
      composerOpener = undefined;
      if ($('#detail-modal').open) return;
      scheduleCardPreviews();
      restoreGalleryFocus(opener);
    }
  });
  cart.hidden = false;
  cart.onclick = () => downloadWorkbench.openCart();
  $('#team-tag-filter').onchange = event => {
    teamTag = event.target.value;
    state.page = 1;
    render();
  };
  refreshLibraryTags();
}
function renderNavigation() {
  if (projectData?.filterOptions) renderDynamicFacets();
  const objectMode = isObjectView(),
    collection = activeCollection(),
    groupBy = objectMode ? 'category' : 'type',
    groups = [...new Set(collection.map(item => item[groupBy]))];
  $('#tabs').innerHTML = `<button class="tab active" data-${groupBy}="all" aria-pressed="true">全部 <span>${collection.length}</span></button>` + groups.map(group => `<button class="tab" data-${groupBy}="${esc(group)}" aria-pressed="false">${esc(objectMode ? categoryLabel(group) : typeLabels[group] || '其他')} <span>${collection.filter(item => item[groupBy] === group).length}</span></button>`).join('');
  $('#category-filter').innerHTML = '<option value="all">类别</option>' + [...new Set(collection.map(a => a.category))].map(category => `<option value="${esc(category)}">${esc(categoryLabel(category))}</option>`).join('');
  $('#category-filter').value = state.category;
  $('#category-filter').hidden = objectMode;
  $$('[data-type]').forEach(button => button.onclick = () => {
    state.type = button.dataset.type;
    state.page = 1;
    render();
  });
  $$('[data-category]').forEach(button => button.onclick = () => {
    state.category = button.dataset.category;
    $('#category-filter').value = state.category;
    state.page = 1;
    render();
  });
}
function renderStats() {
  const visibleObjects = modelLibrary ? objects.filter(isLibraryModel) : objects;
  const ids = modelLibrary ? new Set(visibleObjects.map(item => item.id)) : null;
  const assessable = ids ? items.filter(item => ids.has(item.id)) : items;
  const selectedCount = visibleSelection().size;
  const resourceCount = modelLibrary
    ? new Set(visibleObjects.flatMap(item => item.relatedIds || [])).size : activeResources().length;
  $('#object-count').textContent = visibleObjects.length;
  $('#all-count').textContent = resourceCount;
  $('#stat-mesh').textContent = visibleObjects.length;
  $('#stat-preview').textContent = resourceCount;
  const reviewed = assessable.filter(a => reviewOf(a).status !== 'pending').length;
  $('#stat-reviewed').textContent = reviewed;
  $('#stat-progress').textContent = '/' + assessable.length;
  $('#selected-count').textContent = selectedCount;
  $('#reviewed-count').textContent = reviewed;
  $('#selection-bar').hidden = !selectedCount;
  $('#selection-number').textContent = selectedCount;
  const downloadSelected = $('#download-selected');
  downloadSelected.hidden = !downloadWorkbench;
  downloadSelected.textContent = selectedCount ? `下载已选（${fmt(selectedCount)}）` : '下载已选';
  $('#compare-btn').disabled = selectedCount < 2 || selectedCount > 4;
  $('#page-selection').hidden = !pageItems.length;
  $('#select-page').disabled = pageItems.every(item => selected.has(item.id));
  $('#deselect-page').disabled = pageItems.every(item => !selected.has(item.id));
}
function canPlayAnimation(item) {
  const record = animationRecords.get(item.id);
  return item.isObject && record?.status === 'ready' && record.skinBindingVerified === true && record.sourceCurvesVerified === true && record.pixelVerified === true && typeof record.dataUrl === 'string' && typeof record.modelUrl === 'string' && Array.isArray(record.playableClipIds) && record.playableClipIds.length > 0 && Array.isArray(record.verifiedPlayableClipIds) && record.playableClipIds.every(id => record.verifiedPlayableClipIds.includes(id));
}
function hasAnimationReferences(item) {
  return item.isObject ? relatedResources(item, 'animation').length > 0 || (item.animationLinks || []).length > 0 : item.type === 'animation' && !!item.sourceId;
}
function hasEffectEvidence(item) {
  return item.effectStatus === 'static-evidence';
}
function hasApproximateEffects(item) {
  return item.effectStatus === 'approximate-effect';
}
function animationFilterMatches(item) {
  return state.animation === 'all' || state.animation === 'references' && hasAnimationReferences(item) || state.animation === 'playable' && canPlayAnimation(item) || state.animation === 'effects' && hasEffectEvidence(item) || state.animation === 'approximate' && hasApproximateEffects(item);
}
function renderAnimationFilterCounts() {
  const scope = filterItems(true),
    references = scope.filter(hasAnimationReferences).length,
    playable = scope.filter(canPlayAnimation).length,
    effects = scope.filter(hasEffectEvidence).length,
    approx = scope.filter(hasApproximateEffects).length;
  $('#animation-filter').innerHTML = `<option value="all">动作与特效</option><option value="references">动画引用（${references}）</option><option value="playable">可播片段（${playable}）</option><option value="effects">特效静态证据（${effects}）</option><option value="approximate">近似特效（${approx}）</option>`;
  $('#animation-filter').value = state.animation;
}
async function buildResearch() {
  const data = mapResourceData(await readJSON(assetURL(config, config.researchUrl), false), resourceResolver);
  const content = $('#research-content');
  if (!data) {
    content.innerHTML = '<p>程序与地形证据尚未导入此候选。</p>';
    return;
  }
  content.innerHTML = `<p class="resource-note">${esc(data.scope || '仅静态分析原始文件，未执行游戏二进制。')}</p><div class="research-facts">${(data.facts || []).map(f => `<section><span>${esc(f.label)}</span><strong>${esc(f.value)}</strong><p>${esc(f.note || '')}</p></section>`).join('')}</div>${(data.sections || []).map(section => `<section class="research-section"><h3>${esc(section.title)}</h3><p>${esc(section.summary)}</p>${section.points ? '<ul>' + section.points.map(point => `<li>${esc(point)}</li>`).join('') + '</ul>' : ''}${(section.sources || []).map(source => `<a class="light-btn" href="${esc(source.url)}" download>${esc(source.label)}</a>`).join(' ')}</section>`).join('')}<p class="resource-note">${esc(data.limitations || '静态 CIL 与资源引用不能证明运行时效果，推断另作标注。')}</p>`;
}
function focusWeapons() {
  changeView('objects');
  state.category = 'weapons';
  state.page = 1;
  renderNavigation();
  render();
  $('#tabs').scrollIntoView({
    block: 'start'
  });
}
async function buildWeaponEffects() {
  const content = $('#weapon-effects-content');
  weaponEffects = mapResourceData(await readJSON(assetURL(config, config.effectsUrl), false), resourceResolver);
  if (!weaponEffects) {
    content.innerHTML = '<p>本批尚未接入特效静态证据。没有可播放或近似特效，原曲线不触发枪口、弹道或弹壳。</p>';
    return;
  }
  content.innerHTML = renderWeaponEffects(weaponEffects);
}
function renderWeaponEffects(data) {
  return `<p class="resource-note">此处提供静态资源记录。游戏程序集、显卡程序、粒子、逆向运动学与物理效果未运行。</p><div class="effect-evidence-grid">${(data.sections || []).map(s => `<section class="research-section"><span class="evidence-label">${esc(s.level || '已核对')}</span><h3>${esc(s.title)}</h3><p>${esc(s.summary)}</p><ul>${(s.points || []).map(p => `<li>${esc(p)}</li>`).join('')}</ul>${(s.sources || []).map(r => `<a class="light-btn" href="${esc(r.url)}" download>${esc(r.label)}</a>`).join('')}</section>`).join('')}</div><h3>源贴图</h3><div class="effect-textures">${(data.figures || []).map(f => `<figure><img src="${esc(f.url)}" loading="lazy" alt="${esc(f.name)} 原始贴图"><figcaption><strong>${esc(f.name)}</strong><br>${esc(f.label)}<br><small>${esc(f.sourceObject)}</small></figcaption></figure>`).join('')}</div><h3>静态网格</h3><ul>${(data.meshes || []).map(m => `<li>${esc(m.name)}（${m.vertices} 顶点，${m.triangles} 面） <a href="${esc(m.objUrl)}" download>OBJ</a> / <a href="${esc(m.jsonUrl)}" download>原坐标 JSON</a></li>`).join('')}</ul><p>${esc(data.limitations || '静态程序不能证明实际运行时像素。')}</p>`;
}
function hasPreview(item) {
  return !!(item.previewUrl || item.modelUrl || (modelLibrary && isLibraryModel(item)));
}
function facetMatches(item) {
  return Object.entries(state.facets).every(([key, value]) => !item.isObject && ['publication', 'renderer'].includes(key) || value === 'all' || value === false || value === '' || (Array.isArray(item.facets?.[key]) ? item.facets[key].includes(value) : item.facets?.[key] === value));
}
function filterItems(ignoreAnimation = false) {
  const query = state.query.toLowerCase().split(/\s+/).filter(Boolean);
  let result = activeCollection().filter(a => {
    const tags = modelLibrary && (teamTag || query.length) ? libraryTags(a) : [];
    const search = tags.length ? a.searchText + ' ' + tags.join(' ').toLowerCase() : a.searchText;
    return (!teamTag || tags.includes(teamTag)) && facetMatches(a) &&
      (state.type === 'all' || a.type === state.type) && (state.category === 'all' || a.category === state.category) &&
      query.every(q => search.includes(q)) && (state.review === 'all' || reviewOf(a).status === state.review) &&
      (modelLibrary || state.preview === 'all' || (state.preview === 'yes') === hasPreview(a)) &&
      (!config.capabilities.animationFilters || ignoreAnimation || animationFilterMatches(a));
  });
  result.sort((a, b) => state.sort === 'triangles' ? (b.triangleCount ?? -1) - (a.triangleCount ?? -1) || a.name.localeCompare(b.name) : state.sort === 'name' ? a.name.localeCompare(b.name, undefined, {
    numeric: true
  }) : state.sort === 'type' ? a.type.localeCompare(b.type) || a.name.localeCompare(b.name) : Number(!!b.featured) - Number(!!a.featured) || (b.sortRank || 0) - (a.sortRank || 0) || Number(hasPreview(b)) - Number(hasPreview(a)) || (a.isObject && b.isObject ? a.catalogOrder - b.catalogOrder : 0) || a.name.localeCompare(b.name, undefined, {
    numeric: true
  }));
  return result;
}
function neutralFallbacks(item) {
  return (item.materialLinks || []).filter(material => (material.portNotes || []).some(note => /shown neutral|neutral fallback/i.test(note)));
}
function previewLabel(item) {
  if (item.assemblyStatus && item.sourceRecord) return item.assemblyStatus;
  if (item.previewStatusLabel) return item.previewStatusLabel;
  if (config.presentation === 'indexed-source') {
    if (item.appearanceStatus === 'partial_custom_shader') return '水面待恢复';
    if (item.isObject && !item.modelUrl) return '无完整预览';
    if (item.isObject && neutralFallbacks(item).length) return '部分使用中性材质';
    if (item.isObject) return item.materialReady === false ? '材质待补' : '静态预览';
    return {
      'mesh-clay': '中性材质网格',
      'original-texture': '原始贴图',
      'linked-texture': '关联贴图',
      'metadata-only': '仅元数据',
      'hierarchy-clay': '源层级白模'
    }[item.previewMode] || '源资源预览';
  }
  if (diagnostics.has(item.id)) return '白材质模板';
  if (item.isObject && neutralFallbacks(item).length) return '部分使用中性材质';
  if (item.isObject) return item.materialReady === false ? '材质待补' : '源材质预览';
  return {
    'mesh-clay': '中性材质预览',
    'original-texture': '原始贴图',
    'linked-texture': '关联贴图',
    'metadata-only': '仅元数据',
    'hierarchy-clay': '层级白模'
  }[item.previewMode] || '源资源预览';
}
function imageHTML(item, original = false, renderMode = false) {
  if (renderMode && item.modelUrl) {
    const cached = previewQueue?.peek(thumbnailKey(item));
    const source = cached || item.previewUrl || (config.pendingPreview && assetURL(config, config.pendingPreview));
    const imageSource = source ? `src="${esc(source)}"` : 'hidden';
    return `<span class="rendered-preview" data-render-id="${esc(item.id)}"><img ${imageSource} alt="${esc(item.name)}" loading="lazy" decoding="async"><span class="render-preview-state" ${source ? 'hidden' : ''}>生成缩略图中</span></span>`;
  }
  const url = original ? item.originalUrl || item.previewUrl : item.previewUrl;
  return url ? `<img src="${esc(url)}" alt="${esc(item.name)}" loading="lazy" decoding="async">` : '<div class="placeholder-preview">无预览</div>';
}
function cardHTML(item) {
  const status = reviewOf(item).status;
  const type = item.isObject ? categoryLabel(item.category) : typeLabels[item.type] || '其他';
  const isList = state.layout === 'list';
  const tags = modelLibrary ? libraryTags(item) : [];
  const counts = isList && item.isObject
    ? ['mesh', 'material', 'texture'].map(type => [type, relatedCount(item, type)])
    : [];
  const resources = counts.filter(([, count]) => count).map(([type, count]) => `${count} ${typeLabels[type]}`);
  const meta = isList
    ? `<div class="card-meta"><span>${esc(type)}</span><span>${item.triangleCount == null ? '面数未提取' : fmt(item.triangleCount) + ' 面'}</span>${resources.length ? `<span>${esc(resources.join(' / '))}</span>` : ''}</div>`
    : '';
  const openLabel = modelLibrary ? `选配 ${item.name}` : `查看 ${item.name} 详情`;
  return `<article class="asset-card ${item.isObject ? 'object-card' : ''} ${selected.has(item.id) ? 'selected' : ''}" data-id="${esc(item.id)}">
    <input class="card-check" type="checkbox" aria-label="选择 ${esc(item.name)}" ${selected.has(item.id) ? 'checked' : ''}>
    <span class="card-review ${status}">${REVIEW_STATUSES[status]}</span>
    <button class="card-preview ${state.bg}" aria-label="${esc(openLabel)}">${imageHTML(modelLibrary ? galleryModel(item) : item, false, true)}${isList ? '' : `<span class="card-type">${esc(type)}</span>`}</button>
    <div class="card-body" role="button" tabindex="0" aria-label="${esc(openLabel)}"><h3 title="${esc(item.name)}">${esc(item.name)}</h3>${meta}${tags.length ? `<p class="card-library-tags">${esc(tags.join(' / '))}</p>` : ''}</div>
  </article>`;
}

function galleryOpener(element) {
  const card = element?.closest?.('.asset-card');
  if (!card) return;
  return {id:card.dataset.id, selector:element.classList.contains('card-body') ? '.card-body' : '.card-preview'};
}

function restoreGalleryFocus(opener) {
  if (!opener || document.querySelector('dialog[open]')) return;
  const card = $$('.asset-card').find(candidate => candidate.dataset.id === opener.id);
  card?.querySelector(opener.selector)?.focus({preventScroll:true});
}

function openFromGallery(item, trigger) {
  const opener = galleryOpener(trigger);
  if (downloadWorkbench?.configure(item, undefined, {onOpenDetails: versionId => openDetail(item, versionId, opener)})) {
    composerOpener = opener;
    scheduleCardPreviews();
    return;
  }
  openDetail(item, undefined, opener);
}
function renderActiveFilters() {
  const host = $('#active-filters');
  const controls = [
    $('#category-filter'), $('#preview-filter'), $('#animation-filter'), ...$$('[data-facet]')
  ];
  const chips = [];
  for (const control of controls) {
    const option = control.selectedOptions?.[0];
    if (control.hidden || !option?.value || option.value === 'all') continue;
    const label = control.getAttribute('aria-label');
    const name = option.textContent;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'filter-chip';
    chip.setAttribute('aria-label', `清除筛选：${label}，${name}`);
    const remove = document.createElement('span');
    remove.textContent = '×';
    remove.setAttribute('aria-hidden', 'true');
    chip.textContent = name;
    chip.append(remove);
    const index = chips.length;
    chip.onclick = () => {
      control.value = 'all';
      control.dispatchEvent(new Event('change', {bubbles: true}));
      const nextFocus = host.children[index] || host.lastElementChild || $('#more-filters summary');
      nextFocus.focus({preventScroll: true});
    };
    chips.push(chip);
  }
  host.replaceChildren(...chips);
  host.hidden = !chips.length;
}
function render() {
  document.body.dataset.mode = isObjectView() ? 'objects' : 'technical';
  const rows = filterItems();
  if (selectionAnchor && (rows.length !== filtered.length || rows.some((item, index) => item !== filtered[index]))) {
    selectionAnchor = null;
  }
  filtered = rows;
  const page = pageSlice(filtered, state.page, state.pageSize);
  state.page = page.page;
  pageItems = page.items;
  syncPageURL();
  $('#grid').className = 'grid' + (isObjectView() ? ' object-grid' : '') + (state.layout === 'list' ? ' list-view' : '');
  $('#grid').innerHTML = page.items.map(cardHTML).join('');
  $('#empty').hidden = filtered.length > 0;
  $('#result-description').textContent = '';
  renderPagination(page);
  if (config.capabilities.animationFilters) renderAnimationFilterCounts();
  renderActiveFilters();
  $$('[data-view]').forEach(button => button.classList.toggle('active', button.dataset.view === state.view));
  $$('#tabs .tab').forEach(button => {
    const active = button.dataset.type === state.type || button.dataset.category === state.category;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  $$('.asset-card').forEach(card => {
    const item = itemMap.get(card.dataset.id);
    const checkbox = card.querySelector('.card-check');
    let shiftClick = false;
    checkbox.onclick = event => { shiftClick = event.shiftKey; };
    checkbox.onchange = event => {
      const ids = shiftClick ? selectionRange(filtered, selectionAnchor, item.id) : [item.id];
      shiftClick = false;
      selectionAnchor = item.id;
      updateListSelection(ids, event.target.checked);
    };
    card.querySelector('.card-preview').onclick = event => openFromGallery(item, event.currentTarget);
    card.querySelector('.card-body').onclick = event => openFromGallery(item, event.currentTarget);
    card.querySelector('.card-body').onkeydown = event => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openFromGallery(item, event.currentTarget);
      }
    };
    const image = card.querySelector('img');
    const previewItem = modelLibrary ? galleryModel(item) : item;
    if (image && !previewItem.modelUrl) image.onerror = () => image.replaceWith(Object.assign(document.createElement('div'), {
      className: 'placeholder-preview',
      textContent: '缩略图读取失败'
    }));
  });
  renderStats();
  scheduleCardPreviews();
}
function renderPagination(page) {
  const hasMultiplePages = page.totalPages > 1;
  $('#shown-count').textContent = hasMultiplePages
    ? `${fmt(page.start)}–${fmt(page.end)} / ${fmt(page.total)} 项`
    : `${fmt(page.total)} 项`;
  $('#page-controls').hidden = $('#page-summary').hidden = !hasMultiplePages;
  $('#page-jump').value = String(page.page);
  $('#page-prev').disabled = !page.hasPrevious;
  $('#page-next').disabled = !page.hasNext;
  $('#page-numbers').innerHTML = paginationTokens(page.page, page.totalPages).map(token => typeof token === 'number' ? `<button class="page-number ${token === page.page ? 'active' : ''}" data-page="${token}" aria-label="第 ${token} 页" ${token === page.page ? 'aria-current="page"' : ''}>${token}</button>` : '<span class="page-ellipsis" aria-hidden="true">…</span>').join('');
  $$('[data-page]').forEach(button => button.onclick = () => goToPage(Number(button.dataset.page)));
  $('#grid').setAttribute('aria-label', page.total ? `第 ${page.page} 页，显示第 ${page.start} 至 ${page.end} 项，共 ${page.total} 项` : '没有匹配资产');
}
function syncPageURL() {
  const url = new URL(location.href);
  if (state.page === 1) {
    if (!url.searchParams.has('page')) return;
    url.searchParams.delete('page');
  } else {
    if (url.searchParams.get('page') === String(state.page)) return;
    url.searchParams.set('page', state.page);
  }
  globalThis.history?.replaceState(history.state, '', url.href);
}
function goToPage(requestedPage) {
  const page = resolveJumpPage(requestedPage, Math.ceil(filtered.length / state.pageSize));
  if (page === null || page === state.page) return;
  state.page = page;
  render();
  const grid = $('#grid');
  grid.focus({
    preventScroll: true
  });
  grid.scrollIntoView?.({
    block: 'start',
    behavior: 'auto'
  });
}
function updateSelectionCards() {
  $$('.asset-card').forEach(card => {
    const checked = selected.has(card.dataset.id);
    card.querySelector('.card-check').checked = checked;
    card.classList.toggle('selected', checked);
  });
  renderStats();
}
function updateListSelection(ids, on) {
  if (!ids.length) return;
  persist({selection: on ? {add: ids} : {remove: ids}});
  if (state.view === 'selected') render();else updateSelectionCards();
}
function toggleSelection(id, on) {
  persist({selection: on ? {add: [id]} : {remove: [id]}});
  renderStats();
}
function renderMetrics(rows) {
  return rows.map(([label, value]) => `<div><span>${esc(label)}</span><strong>${esc(value ?? '未提取')}</strong></div>`).join('');
}
function metricHTML(item) {
  let rows;
  if (item.isObject) rows = [[diagnostics.has(item.id) ? '启用模型资源' : '模型资源', relatedCount(item, 'mesh') || item.meshCount || '未关联'], [diagnostics.has(item.id) ? '启用材质' : '关联材质', relatedCount(item, 'material')], [diagnostics.has(item.id) ? '身体贴图' : '关联贴图', relatedCount(item, 'texture')], ['原始节点', item.nodeCount ?? '见层级']];else if (item.type === 'texture') rows = [['尺寸', `${item.width ?? '未知'} × ${item.height ?? '未知'}`], ['格式', item.format || '未提取'], ['路径编号', item.provenance?.pathId], ['预览', previewLabel(item)]];else if (item.type === 'animation') rows = [['时长', item.duration === undefined ? '未提取' : item.duration + ' 秒'], ['采样率', item.sampleRate], ['循环', item.loop === undefined ? '未提取' : item.loop ? '是' : '否'], ['播放', '本页未实现']];else if (item.type === 'program') rows = [['程序集', item.assembly], ['文件大小', fmt(item.byteSize) + ' B'], ['来源', 'ILSpy重建'], ['执行', '未执行']];else if (item.type === 'material') rows = [['着色器', item.shaderName], ['关联贴图', item.textureCount], ['浮点参数', item.floatParameterCount], ['颜色参数', item.colorParameterCount]];else rows = [['顶点', fmt(item.vertexCount)], ['三角面', fmt(item.triangleCount)], ['材质', item.materialIds?.length ?? '未关联'], ['骨骼', item.boneCount ?? '未提取']];
  return renderMetrics(rows);
}
function coverageText(item) {
  const c = item.sourceCoverage || {};
  return [[c.nodeCount, '源节点'], [c.visibleMeshInstances, '可见网格实例'], [c.referencedMaterials, '材质引用'], [c.referencedTextures, '贴图引用'], [c.linkedAnimationClips, '动作元数据'], [c.omittedRenderers, '未显示渲染器']].filter(([n]) => n !== undefined && n > 0).map(([n, label]) => n + ' ' + label).join('、');
}
function printable(value) {
  return value === null || value === undefined ? '未提取' : typeof value === 'object' ? JSON.stringify(value) : String(value);
}
function provenanceHTML(item, {showGeometry = true} = {}) {
  const p = item.provenance || {},
    rows = [['资源包', p.sourceBundle], ['序列化文件', p.serializedFile], ['恢复性质', p.label], ['源文件', p.sourceFile], ['路径编号', p.pathId], ['稳定标识', item.sourceId || item.id], ['源归档', p.archive], ['原始名称', item.originalName], ['顶点 / 面', item.vertexCount !== undefined ? `${fmt(item.vertexCount)} / ${fmt(item.triangleCount)}` : null], ['数据通道', item.channels], ['源着色器', item.shaderName], ['使用位置', item.usagePaths], ['坐标转换', item.coordinateSystem || item.boundsCoordinateSystem], ['源对象 SHA256', p.sourceObjectSha256]];
  return rows.filter(([label, value]) => (showGeometry || label !== '顶点 / 面') &&
    value !== null && value !== undefined && value !== '').map(([label, value]) => `<dt>${esc(label)}</dt><dd>${esc(printable(value))}</dd>`).join('');
}
function downloadsHTML(item) {
  const modelUrl = item.sourceModelUrl || (item.modelAsset ? null : item.modelUrl);
  const modelLabel = item.sourceModelUrl ? '原始 GLB' : item.isObject ? '轨道 GLB' : '几何 GLB';
  return [[item.metadataUrl, item.metadataUrl?.includes('#') ? '索引分片' : '元数据'], [modelUrl, modelLabel], [item.ikMetadataUrl, '约束数据'], [animationRecords.get(item.id)?.variants?.constraint?.modelUrl, '约束 GLB'], [item.originalUrl, '原始图像'], [item.sourceCodeUrl, '反编译文本'], ...(item.downloads || []).filter(d => d.kind === 'url').map(d => [d.url, d.label])].filter(([url]) => url).map(([url, label]) => `<a class="light-btn" href="${esc(url)}" download>${esc(label)}</a>`).join('');
}
function matchesBaseModel(item, variant) {
  if (!variant) return true;
  if (variant.ingestedAddition) return false;
  if (variant.modelAsset) return variant.modelAsset === item.modelAsset &&
    (!variant.modelUrl || variant.modelUrl === item.modelUrl);
  return !!variant.modelUrl && variant.modelUrl === item.modelUrl &&
    (variant.sourceModelUrl || item.sourceModelUrl || variant.modelUrl) === (item.sourceModelUrl || item.modelUrl);
}
function detailModelVersions(item) {
  return modelLibrary && item.isObject ? libraryModelVersions(item) : item.variants || [];
}
function activeDetail(item, variant, animationRecord) {
  const sameModel = matchesBaseModel(item, variant);
  const entry = variant ? {
    ...(sameModel ? item : {}),
    ...variant,
    id: item.id,
    name: item.name,
    type: item.type,
    isObject: item.isObject,
    modelUrl: variant.modelUrl ?? (sameModel ? item.modelUrl : undefined),
    modelAsset: variant.modelAsset ?? (sameModel ? item.modelAsset : undefined),
    resourceBaseUrl: variant.resourceBaseUrl ?? item.resourceBaseUrl
  } : item;
  const declaredRelations = variant && [...relatedFields, 'relatedIds', 'sourceId'].some(key => Object.hasOwn(variant, key));
  const originalLinks = declaredRelations ? [...new Set([
    ...allRelatedIds(variant), ...(Array.isArray(variant.relatedIds) ? variant.relatedIds.filter(id => resourceMap.has(id)) : [])
  ])] : sameModel ? item.relatedIds : undefined;
  const links = variant?.ingestedOptionAssetIds?.length
    ? [...new Set([...(originalLinks || []), ...variant.ingestedOptionAssetIds.filter(id => resourceMap.has(id))])]
    : originalLinks;
  const modelUrl = animationRecord?.modelUrl || entry.modelUrl;
  const usesAnimationModel = modelUrl !== entry.modelUrl;
  return {
    entry, links, modelUrl,
    modelAsset: usesAnimationModel ? undefined : entry.modelAsset,
    variantLabel: variant?.label || variant?.id,
    usesAnimationModel, sameModel, useBaseDiagnostics: sameModel && !declaredRelations
  };
}
function detailFileName(url) {
  if (!url) return '';
  const name = new URL(url, location.href).pathname.split('/').pop();
  try { return decodeURIComponent(name); } catch { return name; }
}
function detailModelFormat(detail) {
  const format = detail.modelAsset?.format || /\.(glb|gltf)$/i.exec(detailFileName(detail.modelUrl))?.[1];
  return format?.toUpperCase() || (detail.modelUrl ? '模型文件' : '');
}
function detailResourceMetric(value, links, type) {
  if (value != null) return fmt(value);
  const count = links?.filter(id => resourceMap.get(id)?.type === type).length;
  return count ? `登记 ${count} 项` : '未提取';
}
function detailMetricHTML(item, detail, stats) {
  const {entry, links, usesAnimationModel} = detail;
  if (!detail.modelUrl && !item.isObject && item.type !== 'mesh') return metricHTML(entry);
  const declared = usesAnimationModel ? {} : entry;
  return renderMetrics([
    ['类别', item.isObject ? categoryLabel(item.category) : typeLabels[item.type] || '其他'],
    ['格式', detailModelFormat(detail) || '资源索引'],
    ['三角面', fmt(stats?.triangles ?? declared.triangleCount)],
    ['顶点', fmt(stats?.vertices ?? declared.vertexCount)],
    ['材质', detailResourceMetric(stats?.materials ?? declared.materialCount, links, 'material')],
    ['贴图', detailResourceMetric(stats?.textures ?? declared.textureCount, links, 'texture')]
  ]);
}
function detailRelationsHTML(item, detail) {
  if (detail.useBaseDiagnostics && diagnostics.has(item.id)) return relationsHTML(item);
  const groups = modelLibrary ? ['mesh', 'material', 'texture', 'shader', 'animation', 'prefab']
    : ['mesh', 'material', 'texture', 'animation', 'prefab'];
  const links = {...detail.entry, relatedIds:detail.links};
  const present = groups.map(type => [type, relatedResources(links, type)]).filter(([, resources]) => resources.length);
  const empty = groups.filter(type => !present.some(([kind]) => type === kind));
  const model = detail.modelUrl && empty.includes('mesh')
    ? `<p class="detail-component-file"><strong>模型文件</strong> ${esc(detailFileName(detail.modelUrl) || detail.variantLabel || item.name)}</p>`
    : '';
  const missing = empty.filter(type => type !== 'mesh' || !model)
    .map(type => type === 'animation' ? '动作' : typeLabels[type] || 'Prefab');
  return `${detail.useBaseDiagnostics ? sourceObjectLinksHTML(item) : ''}<h3>组成</h3>${model}` +
    present.map(([type, resources]) => relationGroupHTML(type, resources)).join('') +
    (missing.length ? `<p class="relation-empty">未登记组成引用：${esc(missing.join('、'))}</p>` : '');
}
function renderDetailAsset(item, detail) {
  const {entry, modelUrl, modelAsset, variantLabel} = detail;
  const isGLB = detailModelFormat(detail) === 'GLB';
  const hasImage = Boolean(entry.originalUrl || entry.previewUrl);
  $('#detail-current-model').textContent = modelUrl
    ? `当前预览：${variantLabel || (detail.usesAnimationModel ? '动作模型' : '默认模型')}`
    : hasImage ? '图像预览' : '该条目未提供可预览文件';
  $('#detail-metrics').innerHTML = detailMetricHTML(item, detail);
  $('#detail-provenance').innerHTML = provenanceHTML(entry, {showGeometry:false});
  $('.detail-source .technical-details').hidden = Boolean(entry.ingestedAddition);
  const original = detail.usesAnimationModel ? undefined : entry.sourceModelUrl;
  const downloadModel = original || (modelAsset ? null : modelUrl);
  const filename = detailFileName(original || modelUrl);
  const file = $('#detail-download-file');
  file.textContent = filename;
  file.hidden = !filename;
  const metadata = entry.metadataUrl;
  const constraint = detail.sameModel ? animationRecords.get(item.id)?.variants?.constraint?.modelUrl : null;
  const links = [
    [downloadModel, original ? '下载原始 GLB' : isGLB ? '下载当前 GLB' : '下载当前模型', 'primary-btn'],
    [metadata, metadata?.includes('#') ? '索引分片' : '下载元数据', modelUrl ? 'light-btn' : 'primary-btn'],
    [entry.ikMetadataUrl, '约束数据'],
    [constraint !== modelUrl ? constraint : null, '约束 GLB'],
    [entry.originalUrl, '原始图像'],
    [entry.sourceCodeUrl, '反编译文本'],
    ...(Array.isArray(entry.downloads) ? entry.downloads.filter(link => link?.kind === 'url').map(link => [link.url, link.label]) : [])
  ];
  const container = $('#detail-downloads');
  const available = links.filter(([url]) => url);
  container.replaceChildren();
  container.innerHTML = available.map(([url,label,kind='light-btn']) => `<a class="${kind}" href="${esc(url)}" download>${esc(label)}</a>`).join('');
  bindResourceDownloads({...entry, modelUrl, modelAsset}, container);
  partnerSelections?.decorateDownloads(item, container);
  if (projectData.ingestEnabled && isLibraryModel(item)) {
    const append = document.createElement('a');
    append.id = 'append-version';
    append.className = 'light-btn';
    append.href = ingestPageUrl(item.id);
    append.textContent = '追加版本';
    container.append(append);
    if (currentVariant?.id) {
      const options = document.createElement('a');
      options.className = 'light-btn';
      options.href = ingestPageUrl(item.id, currentVariant.id);
      options.textContent = '补充选项';
      container.append(options);
    }
  }
  $('#detail-download-message').textContent = !modelUrl && !hasImage
    ? available.length ? '当前条目提供索引或其他附件。' : '目录未提供可下载文件。'
    : '';
  if (downloadWorkbench) {
    const configure = $('#configure-download');
    configure.hidden = !isLibraryModel(item);
    configure.onclick = () => {
      pausePlayback();
      downloadWorkbench.configure(item, currentVariant);
    };
  }
  const relationHost = $('#object-relations');
  relationHost.innerHTML = detailRelationsHTML(item, detail);
  relationHost.hidden = false;
  $$('#object-relations [data-related]').forEach(button => button.onclick = () => openResource(resourceMap.get(button.dataset.related)));
  $$('#object-relations [data-object-related]').forEach(button => button.onclick = () => {
    const related = itemMap.get(button.dataset.objectRelated);
    if (related?.isObject) openDetail(related);
  });
}
function relationGroupHTML(type, linked, label = type === 'animation' ? '动作' : typeLabels[type] || '其他', empty = '无关联') {
  const textures = type === 'texture';
  const thumbnails = textures ? new Set(linked.filter(resource => resource.previewUrl).slice(0, 12)) : null;
  const buttons = linked.map(resource => {
    const name = esc(resource.name);
    const image = thumbnails?.has(resource)
      ? `<img src="${esc(resource.previewUrl)}" alt="" loading="lazy" decoding="async">`
      : '';
    return `<button data-related="${esc(resource.id)}" title="${name}">${image}<span>${name}</span>${type === 'animation' ? '<small>未转换</small>' : ''}</button>`;
  }).join('');
  const content = linked.length
    ? `<div class="relation-list${textures ? ' relation-list--textures' : ''}">${buttons}</div>`
    : `<div class="relation-empty">${esc(empty)}</div>`;
  return `<details class="relation-group" ${linked.length && ['material', 'texture'].includes(type) ? 'open' : ''}><summary>${esc(label)}<span>${linked.length} 项</span></summary>${content}</details>`;
}
function sourceObjectLinksHTML(item) {
  const diagnostic = diagnostics.get(item.id);
  if (diagnostic) {
    const related = (diagnostic.relatedSourceObjects || []).filter(link => itemMap.get(link.objectId)?.sourceId === link.sourceId);
    return `<section class="source-object-diagnostic"><h3>白材质模板</h3><p>${esc(diagnostic.displayNotice)}</p>${related.map(link => `<button class="primary-btn" data-object-related="${esc(link.objectId)}">查看原有贴图实例 ${esc(link.name)}</button><p>${esc(link.relationship)}</p>`).join('')}<details><summary>静态源证据与未恢复范围</summary><p>启用 ${diagnostic.activeRenderDependencies.enabledRendererCount} 个渲染器，其中 ${diagnostic.activeRenderDependencies.sourceZeroScaleRendererCount} 个保留源零缩放。禁用组件不参与预览。${esc(diagnostic.geometryFindings.note)}</p><p>${esc(diagnostic.runtimeEvidenceSummary.notes.join('；'))}</p><a href="${esc(assetURL(config, '/assets/object-display-diagnostics.json'))}" download>下载诊断与精确引用依据</a></details></section>`;
  }
  const parent = [...diagnostics.values()].find(d => (d.relatedSourceObjects || []).some(link => link.objectId === item.id && link.sourceId === item.sourceId));
  return parent ? `<section class="source-object-diagnostic"><h3>原贴图实例</h3><p>当前物件的源材质 Frog_Mat 绑定 FrogTex。该物件与白材质 Boid 模板共用 15 份源网格和 UV，各自保留源对象和材质绑定。</p><button class="light-btn" data-object-related="${esc(parent.objectId)}">查看白材质 Boid 模板与诊断</button></section>` : '';
}
function relationsHTML(item) {
  if (!item.isObject) return '';
  const diagnostic = diagnostics.get(item.id);
  if (diagnostic) return sourceObjectLinksHTML(item) + '<h3>启用组件</h3>' + ['mesh', 'material', 'texture'].map(type => relationGroupHTML(type, dependencyResources(diagnostic.activeRenderDependencies, type), typeLabels[type], type === 'texture' ? '当前启用材质未绑定身体贴图；FrogTex 只出现在下方禁用组件。' : '没有此类引用。')).join('') + '<h3>禁用组件</h3><p class="resource-note">禁用组件 Cube 的材质 Spectral_Test2 引用 FrogTex。</p>' + ['mesh', 'material', 'texture'].map(type => relationGroupHTML(type, dependencyResources(diagnostic.inactiveComponentReferences, type))).join('') + relationGroupHTML('animation', relatedResources(item, 'animation'), '动作元数据', '无关联');
  return sourceObjectLinksHTML(item) + '<h3>组成</h3>' + ['mesh', 'material', 'texture', 'animation', 'prefab'].map(type => relationGroupHTML(type, relatedResources(item, type))).join('');
}
function profileById(id) {
  return profiles.find(p => p.id === id) || profiles[0];
}
function profileTitle(profile) {
  return profile.status === 'evidence-based-approximation' && !/近似/.test(profile.label) ? profile.label + '（近似）' : profile.label;
}
function viewerProfile(profile) {
  const mode = profile.mode === 'banded' || profile.mode === 'banded_toon' || profile.mode === 'mk-toon' ? 'toon' : profile.mode === 'source' ? 'material' : profile.mode;
  return {
    ...profile,
    mode,
    parameters: profile.parameters || {}
  };
}
function buildProfiles() {
  const implemented = profiles.filter(p => p.implemented);
  const options = implemented.map(profile => `<option value="${esc(profile.id)}">${esc(profileTitle(profile))}</option>`).join('');
  for (const [id, value] of [['default-profile', defaultProfile], ['profile-a', profileA], ['profile-b', profileB]]) {
    $('#' + id).innerHTML = options;
    $('#' + id).value = value;
  }
  $('#profiles-content').innerHTML = profiles.map(p => `<section class="profile-evidence-card"><h3>${esc(p.label)}</h3><p>${esc(p.implemented ? p.description || '' : '尚未支持')}</p>${p.unsupportedFeatures?.length ? `<details><summary>限制与参数</summary><p>${esc(p.unsupportedFeatures.join('；'))}</p><code>${esc(JSON.stringify(p.parameters || {}))}</code></details>` : ''}</section>`).join('');
}
function hasCanopyRule(item) {
  return item?.isObject && ((item.materialLinks || []).some(material => (materialRules.flatCanopySourceMaterialIds || []).includes(material.sourceId)) || (materialRules.flatCanopyTriangleRules || []).some(rule => (rule.objectSourceIds || []).includes(item.sourceId)));
}
function canopyRuleNote(item, id) {
  return hasCanopyRule(item) && viewerProfile(profileById(id)).mode === 'toon' ? ' 卡通预设使用源贴图主色和透明轮廓。树冠颜色固定，着色采用自定义规则。' : '';
}
function updateProfileNotes() {
  for (const [suffix, id] of [['a', profileA], ['b', profileB]]) {
    const profile = profileById(id);
    const note = $(`#profile-note-${suffix}`);
    note.textContent = (comparison ? `视图 ${suffix.toUpperCase()}：` : '') + (profile.description || '') + canopyRuleNote(current, id);
    note.hidden = (suffix === 'b' && !comparison) || !note.textContent;
  }
}
function syncCamera(camera, source) {
  if (syncing) return;
  syncing = true;
  try {
    (source === 'a' ? viewerB : viewerA)?.setCamera(camera);
  } finally {
    syncing = false;
  }
}
function pausePlayback() {
  animationPauseEpoch++;
  playback.pause();
}
function formatAnimationTime(seconds) {
  return (Number.isFinite(seconds) ? seconds : 0).toFixed(2) + ' 秒';
}
function applyAnimationFrame(state) {
  try {
    for (const viewer of [viewerA, viewerB]) {
      if (!viewer) continue;
      if (state.clipId) viewer.setAnimationTime?.(state.clipId, state.time, {reframe: state.reason === 'seek'});else viewer.resetAnimation?.();
    }
  } catch (error) {
    pausePlayback();
    $('#animation-controls').hidden = true;
    $('#animation-status').textContent = '动作预览已停止：' + error.message + '。保留静态几何与源元数据。';
  }
}
function updateAnimationControls(state) {
  $('#animation-toggle').setAttribute('aria-label', state.playing ? '暂停当前原始动作' : '播放当前原始动作');
  $('#animation-toggle').setAttribute('aria-pressed', String(state.playing));
  $('#animation-clip').value = currentAction()?.id || state.clipId || '';
  $('#animation-speed').value = String(state.speed);
  $('#animation-seek').value = state.duration ? String(Math.round(state.time / state.duration * 1000)) : '0';
  $('#animation-seek').setAttribute('aria-valuetext', formatAnimationTime(state.time) + ' / ' + formatAnimationTime(state.duration));
  $('#animation-time').textContent = formatAnimationTime(state.time) + ' / ' + formatAnimationTime(state.duration);
  const clip = animationClips.find(clip => clip.id === state.clipId);
  $('#animation-repeat').value = state.loopMode || 'source';
  const action = currentAction();
  const flowNote = action?.classification === 'derived_source_state_flow' ? '流程由 12 段源状态组成，30 条装弹事件保留为注释。' : '';
  $('#animation-current-summary').textContent = action ? `${actionRole(action)}。${action.conditions || ''}${flowNote}` : '';
  const pose = action?.classification === 'static_pose';
  $('#animation-toggle').disabled = pose || actionGroup === 'references';
  $('#animation-repeat').disabled = pose || actionGroup === 'references';
  $('#animation-seek').disabled = pose || actionGroup === 'references';
  $('#animation-speed').disabled = pose || actionGroup === 'references';
  $('#animation-toggle').textContent = pose ? '静态姿势' : state.playing ? '暂停' : '播放';
  $('#animation-source').hidden = !sourceMap.has(clip?.sourceId);
  $('#animation-loop').textContent = clip ? state.loopMode === 'repeat' ? '重复当前选择' : state.loopMode === 'once' ? '仅一次' : clip.loop ? '源设置：循环' : '源设置：单次' : '';
  const clipNote = clip?.limitations?.[0] || '';
  if ($('#animation-clip-note').textContent !== clipNote) $('#animation-clip-note').textContent = clipNote;
  $('#animation-clip-note').hidden = !clipNote;
  const clipEvidence = clip?.limitations?.slice(1).join('；') || '';
  if ($('#animation-clip-limitations-text').textContent !== clipEvidence) $('#animation-clip-limitations-text').textContent = clipEvidence;
  $('#animation-clip-limitations').hidden = !clipEvidence;
}
function showAnimationAvailability(item, record, detail) {
  $('#animation-library-wrap').hidden = !detail.sameModel || !actionsFor(item).length;
  const base = animationRecords.get(item.id),
    hasConstraint = detail.sameModel && verifiedAnimationRecord(base?.variants?.constraint);
  $('#animation-mode-wrap').hidden = !hasConstraint;
  $('#animation-mode').value = hasConstraint ? animationMode : 'source';
  $('#animation-heading-label').textContent = record ? '动作' : '动作引用';
  const hasReferences = item.isObject && detail.links?.some(id => resourceMap.get(id)?.type === 'animation');
  $('#animation-panel').hidden = !hasReferences && !record;
  $('#animation-controls').hidden = true;
  $('#animation-status').textContent = record ? '载入中…' : hasReferences ? '尚未转换' : '';
  $('#animation-source').hidden = true;
  const evidence = $('#animation-evidence-link');
  evidence.hidden = true;
  evidence.removeAttribute('href');
  $('#preview-playback-note').textContent = '';
  $('#animation-loop').textContent = '';
  $('#animation-limitations').hidden = true;
  $('#animation-limitations').innerHTML = '';
  $('#animation-overall-limitations').hidden = true;
  $('#animation-overall-limitations-text').textContent = '';
}
function bindAnimationControls(item, record, preserved, animationData) {
  animationClips = verifiedViewerClips(record, viewerA?.getAnimationClips?.() || []).map(clip => ({
    ...clip,
    sourceId: clip.sourceId || clip.sourceClipId
  }));
  playback.configure(animationClips);
  $('#animation-controls').hidden = !animationClips.length;
  $('#animation-panel').hidden = !animationClips.length && !record && !relatedResources(item, 'animation').length;
  $('#animation-clip').disabled = false;
  $('#animation-clip').innerHTML = animationClips.map(clip => `<option value="${esc(clip.id)}">${esc(clip.name || clip.id)} (${formatAnimationTime(clip.duration)})</option>`).join('');
  const action = currentAction();
  if (action && animationClips.some(c => c.id === action.clipId)) playback.select(action.clipId);
  renderActionChoices();
  const known = actionsFor(item),
    unavailable = known.length ? relatedResources(item, 'animation').filter(r => !known.some(a => a.sourceClipId === r.sourceId)).map(r => ({
      sourceClipId: r.sourceId,
      name: r.name,
      reason: '尚未转换或验证，仅保留源引用。'
    })) : animationData?.unsupportedClips || [];
  $('#animation-limitations').hidden = !unavailable.length;
  $('#animation-limitations').innerHTML = unavailable.length ? `<summary>暂不可播（${unavailable.length}）</summary><ul>${unavailable.map(clip => `<li><strong>${esc(clip.name || clip.sourceClipId)}</strong>：${esc(clip.reason || '目标或曲线未验证')}</li>`).join('')}</ul>` : '';
  const warnings = viewerA?.getAnimationDiagnostics?.() || viewerA?.animationWarnings || [];
  const limitations = [...(record?.limitations || []), ...warnings.filter(warning => !unavailable.some(clip => clip.sourceClipId === warning.clipId || clip.sourceClipId === warning.sourceClipId)).map(warning => warning.reason || String(warning))];
  $('#animation-overall-limitations').hidden = !limitations.length;
  $('#animation-overall-limitations-text').textContent = limitations.join('；');
  if (animationClips.length) $('#animation-status').textContent = '';
  else if (record) $('#animation-status').textContent = '动作无法播放';
  if (!preserved && (animationClips.find(c => c.id === playback.getState().clipId)?.duration || Infinity) < 0.2) playback.setSpeed(0.1);
  if (preserved && animationClips.some(clip => clip.id === preserved.clipId)) {
    playback.select(preserved.clipId);
    playback.setSpeed(preserved.speed);
    playback.setLoopMode(preserved.loopMode || 'source');
    playback.seek(preserved.time);
    if (preserved.playing && preserved.resumeEpoch === animationPauseEpoch && !document.hidden) playback.play();
  }
  updateAnimationControls(playback.getState());
  if (action) {
    $('#animation-evidence-link').href = action.evidenceUrl || selectedAnimationRecord(item).metadataUrl;
    $('#animation-evidence-link').hidden = false;
  } else $('#animation-evidence-link').hidden = true;
  for (const button of $$('#object-relations [data-related]')) {
    const resource = resourceMap.get(button.dataset.related);
    if (resource?.type !== 'animation') continue;
    const linked = known.find(a => a.sourceClipId === resource.sourceId),
      clip = animationClips.find(c => c.sourceId === resource.sourceId);
    if (linked) {
      button.innerHTML = esc(resource.name) + `<small>${linked.classification === 'static_pose' ? '静态姿势' : '可播放'}</small>`;
      button.classList.add('animation-playable');
      button.title = '在预览区查看';
      button.onclick = () => selectAction(linked.id, true);
    } else if (clip) {
      button.onclick = () => selectPlayableClip(clip.id, true);
    }
  }
}
function selectPlayableClip(id, autoplay = false) {
  pausePlayback();
  const clip = animationClips.find(clip => clip.id === id);
  if (!clip || !playback.select(id)) return;
  playback.setSpeed(clip.duration < 0.2 ? 0.1 : 1);
  if (autoplay) playback.play();
  $('.preview-panel').focus({
    preventScroll: true
  });
}
function showModelWarnings(...viewers) {
  const maxVisible = 5;
  const maxLength = 240;
  const warnings = new Set();
  for (const viewer of viewers) {
    for (const warning of viewer?.warnings || []) {
      if (warning.trim()) warnings.add(warning);
    }
  }
  const entries = [...warnings].slice(0, maxVisible).map(warning => {
    const entry = document.createElement('li');
    entry.textContent = warning.length > maxLength ? warning.slice(0, maxLength - 1) + '…' : warning;
    return entry;
  });
  const omitted = warnings.size - entries.length;
  const extra = $('#model-warnings-extra');
  $('#model-warnings-list').replaceChildren(...entries);
  extra.textContent = omitted ? `另有 ${omitted} 条预览限制未显示` : '';
  extra.hidden = !omitted;
  $('#model-warnings').hidden = !entries.length;
}
async function startViewers(preserveCamera = false, preservePlayback = true) {
  const previousCamera = preserveCamera ? viewerA?.getCamera?.() : undefined,
    preserved = preserveCamera && preservePlayback ? {
      ...playback.getState(),
      resumeEpoch: animationPauseEpoch
    } : null;
  playback.pause();
  animationClips = [];
  viewerAbort?.abort();
  const abort = new AbortController();
  viewerAbort = abort;
  const request = ++viewerRequest;
  viewerA?.dispose();
  viewerB?.dispose();
  viewerA = null;
  viewerB = null;
  showModelWarnings();
  playback.configure([]);
  const item = current;
  if (!item) return;
  const candidateRecord = item.isObject && matchesBaseModel(item, currentVariant) ? selectedAnimationRecord(item) : null;
  const animationRecord = candidateRecord && canPlayAnimation(item) ? candidateRecord : null;
  const detail = activeDetail(item, currentVariant, animationRecord);
  const {entry, modelUrl, modelAsset} = detail;
  renderDetailAsset(item, detail);
  viewerLoading = true;
  $('#toggle-render-compare').disabled = true;
  showAnimationAvailability(item, animationRecord, detail);
  const stageA = $('#preview-stage'),
    stageB = $('#preview-stage-b');
  stageA.className = 'preview-stage ' + state.bg;
  stageB.className = 'preview-stage ' + state.bg;
  stageA.innerHTML = imageHTML(entry, true);
  stageB.innerHTML = imageHTML(entry, true);
  const metadataOnly = !modelUrl && !entry.originalUrl && !entry.previewUrl;
  $('#detail-preview-empty').hidden = !metadataOnly;
  $('#render-viewports').hidden = metadataOnly;
  $('#compare-pane').hidden = !comparison || !modelUrl;
  $('#render-viewports').classList.toggle('comparing', comparison && !!modelUrl);
  $('#toggle-render-compare').textContent = comparison ? '结束对比' : '渲染对比';
  $('#toggle-render-compare').hidden = !modelUrl;
  $('#toggle-render-compare').title = config.renderer.compare === false ? '当前格式暂不支持双视图' : '对比两种渲染方式';
  $('#profile-a').disabled = !modelUrl;
  $('#profile-b').disabled = !modelUrl;
  $('#wireframe-btn').hidden = !modelUrl;
  $('#reset-camera').hidden = !modelUrl;
  $('#wireframe-btn').classList.remove('active');
  updateProfileNotes();
  if (!modelUrl) {
    $('#preview-caption').textContent = metadataOnly ? '' : previewLabel(entry);
    viewerLoading = false;
    $('#toggle-render-compare').disabled = config.renderer.compare === false;
    return;
  }
  $('#preview-caption').textContent = '载入中…';
  let animationData = null;
  if (animationRecord?.dataUrl) {
    try {
      animationData = await readJSON(animationRecord.dataUrl, true, {
        signal: abort.signal
      });
    } catch {
      if (request !== viewerRequest) return;
      $('#animation-status').textContent = '动作数据读取失败，保留静态物件与元数据。';
    }
    if (request !== viewerRequest) return;
  }
  try {
    const requestedProfileA = profileA;
    const a = await createViewer(stageA, modelUrl, {
      profile: viewerProfile(profileById(requestedProfileA)),
      modelAsset,
      resourceBaseUrl: entry.resourceBaseUrl,
      materialRules,
      signal: abort.signal,
      camera: previousCamera,
      animationData,
      onCameraChange: camera => syncCamera(camera, 'a')
    });
    if (request !== viewerRequest) {
      a.dispose();
      return;
    }
    viewerA = a;
    if (profileA !== requestedProfileA) a.setProfile?.(viewerProfile(profileById(profileA)));
    if (a.stats) $('#detail-metrics').innerHTML = detailMetricHTML(item, detail, a.stats);
    if (comparison) {
      const requestedProfileB = profileB;
      const b = await createViewer(stageB, modelUrl, {
        profile: viewerProfile(profileById(requestedProfileB)),
        modelAsset,
        resourceBaseUrl: entry.resourceBaseUrl,
        materialRules,
        signal: abort.signal,
        camera: a.getCamera?.(),
        animationData,
        onCameraChange: camera => syncCamera(camera, 'b')
      });
      if (request !== viewerRequest) {
        b.dispose();
        return;
      }
      viewerB = b;
      if (profileB !== requestedProfileB) b.setProfile?.(viewerProfile(profileById(profileB)));
    }
    if (detail.sameModel) bindAnimationControls(item, animationRecord, preserved, animationData);
    $('#preview-caption').textContent = '';
    const playbackNote = $('#preview-playback-note');
    playbackNote.textContent = animationClips.length ? '播放器使用已验证的源轨道或离线约束结果。播放范围可覆盖源片段的完整时域。纯事件片段无骨骼运动。原始轨道缺少逆向运动学约束。物理、音效、事件和完整动画控制器未重现。' : '';
    $('#preview-interaction').textContent = comparison ? '双视图共享机位与动作时间。拖动旋转，滚轮缩放。' : '拖动旋转，滚轮缩放。';
    showModelWarnings(viewerA, viewerB);
  } catch (error) {
    if (request !== viewerRequest) return;
    showModelWarnings();
    viewerA?.dispose();
    viewerB?.dispose();
    viewerA = null;
    viewerB = null;
    abort.abort();
    pausePlayback();
    $('#animation-controls').hidden = true;
    const failure = describePreviewFailure(error);
    $('#preview-caption').textContent = failure.title;
    $('#preview-disclaimer').textContent = failure.guidance + ' ' + $('#preview-disclaimer').textContent;
    stageA.innerHTML = entry.originalUrl || entry.previewUrl ? imageHTML(entry, true) : '';
    stageB.innerHTML = entry.originalUrl || entry.previewUrl ? imageHTML(entry, true) : '';
    showPreviewFailure(stageA, failure);
    if (comparison) showPreviewFailure(stageB, failure);
    $('#wireframe-btn').hidden = true;
    $('#reset-camera').hidden = true;
  } finally {
    if (request === viewerRequest) {
      viewerLoading = false;
      $('#toggle-render-compare').disabled = config.renderer.compare === false;
    }
  }
}
async function openDetail(item, versionId, opener) {
  downloadWorkbench?.discardParkedConfiguration?.(item.id);
  thumbnailObserver?.disconnect();
  previewQueue?.cancel();
  if (current) saveComment();
  current = item;
  const libraryModel = modelLibrary && item.isObject;
  const detailVariants = detailModelVersions(item);
  currentVariant = (libraryModel ? selectLibraryModelVersion(item, detailVariants, versionId) :
    detailVariants.find(variant => variant.id === versionId) ||
    detailVariants.find(variant => matchesBaseModel(item, variant)) || detailVariants[0]) || null;
  const variants = $('#resource-variant');
  variants.hidden = libraryModel ? detailVariants.length < 2 : !detailVariants.length;
  variants.innerHTML = detailVariants.map(v => `<option value="${esc(v.id)}">${esc(v.label || v.id)}</option>`).join('');
  variants.value = currentVariant?.id || '';
  const library = actionLibrary.get(item.id),
    ready = actionsFor(item);
  activeActionId = ready.find(a => a.id === library?.defaultActionId)?.id || ready.find(a => a.recommended)?.id || ready[0]?.id || null;
  actionGroup = 'recommended';
  profileA = defaultProfile;
  if (profileB === profileA) {
    profileB = profiles.find(profile => profile.implemented && profile.id === 'hamsters_away' && profile.id !== profileA)?.id || profiles.find(profile => profile.implemented && profile.id !== profileA)?.id || profileA;
    $('#profile-b').value = profileB;
  }
  $('#profile-a').value = profileA;
  if (!$('#detail-modal').open) {
    detailOpener = opener || galleryOpener(document.activeElement);
    $('#detail-modal').showModal();
  }
  $('#detail-title').textContent = item.name;
  $('#detail-id').textContent = item.sourceId || item.id;
  detailOrder = [];
  updateDetailNavigation(filterItems());
  $('#detail-tags').innerHTML = `<span id="detail-review" class="card-review"></span><span>${esc(item.isObject ? categoryLabel(item.category) : typeLabels[item.type] || '其他')}</span>`;
  $('#detail-selected').checked = selected.has(item.id);
  $('#comment').value = reviewOf(item).comment || '';
  commentBaseline = $('#comment').value;
  commentDirty = false;
  updateReviewButtons();
  setSaveStatus(storageOK ? '' : '存储不可用，请导出备份', !storageOK);
  $('#preview-interaction').textContent = '';
  $('#preview-playback-note').textContent = '';
  $('#preview-disclaimer').textContent = item.isObject ? '几何、材质和贴图按源引用组合。预览支持贴图、透明裁切及部分材质参数。游戏脚本、风、粒子与源光照未重现。动画通过验证后可播放。' : item.type === 'program' ? '文本由程序集反编译重建，供静态阅读。原程序集未执行。' : item.type === 'animation' ? '此资源提供动作元数据。播放器需要经过验证的物件绑定。' : item.type === 'material' ? '此处显示贴图引用。材质渲染可在完整物件中查看。' : '独立白模只显示几何。可在完整物件中查看材质组合。';
  const assemblyStatus = item.assemblyStatus === 'CPU parsed; GPU unverified' ? '模型数据已解析，显卡渲染待验证' : item.assemblyStatusLabel || item.assemblyStatus || '';
  $('#assembly-evidence').hidden = !item.isObject && !item.notes?.length;
  $('#assembly-evidence').innerHTML = [
    ...(item.isObject ? [assemblyStatus, item.description, item.sourceCoverage && coverageText(item)] : []),
    ...(item.notes || [])
  ].filter(Boolean).map(note => `<p>${esc(note)}</p>`).join('');
  if (item.isObject && neutralFallbacks(item).length) {
    const warning = document.createElement('p');
    warning.className = 'source-fallback-warning';
    warning.textContent = '以下程序化材质以中性颜色显示：' + neutralFallbacks(item).map(material => material.name).join('、') + '。';
    $('#assembly-evidence').append(warning);
  }
  if (item.displayWarning) {
    const warning = document.createElement('p');
    warning.className = 'source-fallback-warning';
    warning.textContent = item.displayWarning;
    $('#assembly-evidence').append(warning);
  }
  $('.detail-layout').scrollTop = 0;
  $('.detail-info').scrollTop = 0;
  loadDetailEvidence(item);
  await startViewers();
}
async function openResource(resource) {
  if (!resource) return;
  if (resource.modelUrl || resource.variants?.some(variant => variant.modelUrl)) {
    await openDetail(resource);
    return;
  }
  pausePlayback();
  resourceAbort?.abort();
  resourceAbort = new AbortController();
  const resourceId = resource.id,
    request = ++resourceRequest;
  $('#resource-modal').dataset.resourceId = resourceId;
  $('#resource-title').textContent = resource.name;
  $('#resource-content').innerHTML = (resource.previewUrl ? imageHTML(resource, true) : '') + `<div class="detail-metrics">${metricHTML(resource)}</div><p class="resource-note">${esc(previewLabel(resource))}。${esc(resource.notes?.join('；') || '')}</p><dl>${provenanceHTML(resource)}</dl><div class="detail-downloads">${downloadsHTML(resource)}</div>`;
  $('#resource-modal').showModal();
  bindResourceDownloads(resource, $('#resource-content'));
  if (resource.metadataUrl) {
    try {
      const metadata = await readJSON(resource.metadataUrl, true, {
        signal: resourceAbort.signal
      });
      if (request !== resourceRequest || $('#resource-modal').dataset.resourceId !== resourceId) return;
      const sections = [['源浮点参数', metadata.floatParameters], ['源颜色参数', metadata.colorParameters], ['源着色器关键字', metadata.shaderKeywords], ['原始动画统计', metadata.animation || metadata.curveCounts]];
      for (const [label, data] of sections) {
        if (!data) continue;
        const detail = document.createElement('details');
        detail.className = 'source-parameters';
        const summary = document.createElement('summary');
        summary.textContent = label;
        detail.append(summary);
        const list = document.createElement('dl');
        for (const [key, value] of Object.entries(data)) {
          const term = document.createElement('dt'),
            description = document.createElement('dd');
          term.textContent = key;
          description.textContent = printable(value);
          list.append(term, description);
        }
        detail.append(list);
        $('#resource-content').append(detail);
      }
    } catch {
      if (request !== resourceRequest || $('#resource-modal').dataset.resourceId !== resourceId) return;
      const notice = document.createElement('p');
      notice.className = 'resource-note';
      notice.textContent = '完整元数据读取失败；仍可使用下载链接重试。';
      $('#resource-content').append(notice);
    }
  }
}
function loadDetailEvidence(item) {
  const {entry} = activeDetail(item, currentVariant);
  loadObjectHierarchy(entry);
  loadItemEvidence(entry);
}

async function loadObjectHierarchy(item) {
  hierarchyAbort?.abort();
  const sequence = ++hierarchyRequest;
  $('#assembly-evidence').querySelector('.hierarchy-tree')?.remove();
  if (!item.isObject || !item.metadataUrl) return;
  hierarchyAbort = new AbortController();
  try {
    const metadata = await readJSON(item.metadataUrl, true, {
      signal: hierarchyAbort.signal
    });
    if (sequence !== hierarchyRequest || current?.id !== item.id) return;
    const nodes = metadata.sourceHierarchy?.nodes;
    if (!Array.isArray(nodes) || !nodes.length) return;
    const detail = document.createElement('details');
    detail.className = 'hierarchy-tree';
    const summary = document.createElement('summary');
    summary.textContent = `原始层级（${nodes.length} 个节点）`;
    detail.append(summary);
    const list = document.createElement('div');
    list.className = 'hierarchy-nodes';
    for (const node of nodes) {
      const row = document.createElement('div');
      row.className = 'hierarchy-node' + (node.active === false ? ' inactive' : '');
      const depth = Math.max(0, (node.hierarchy_path || '').split('/').filter(Boolean).length - 1);
      row.style.paddingLeft = Math.min(depth, 10) * 12 + 'px';
      row.textContent = (node.name || node.hierarchy_path || '未命名节点') + (node.active === false ? '（已禁用）' : '');
      row.title = node.hierarchy_path || '';
      list.append(row);
    }
    detail.append(list);
    $('#assembly-evidence').append(detail);
  } catch (error) {
    if (sequence === hierarchyRequest && current?.id === item.id) console.warn('无法读取模型层级', error);
  }
}
function updateReviewButtons() {
  const status = reviewOf(current).status;
  $$('.review-buttons button').forEach(button => {
    const active = button.dataset.status === status;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  const tag = $('#detail-review');
  tag.className = 'card-review ' + status;
  tag.textContent = REVIEW_STATUSES[status];
}
function setSaveStatus(message, isError = false) {
  clearTimeout(saveStatusTimer);
  const status = $('#save-status');
  status.classList.toggle('error', isError);
  status.textContent = message;
}
function showSaveStatus() {
  setSaveStatus(storageOK ? '已保存' : '保存失败，请导出备份', !storageOK);
  if (storageOK) saveStatusTimer = setTimeout(() => {
    const status = $('#save-status');
    if (status.textContent === '已保存') status.textContent = '';
  }, 1800);
}
function saveComment() {
  clearTimeout(commentTimer);
  if (!current || !commentDirty) return;
  commentDirty = false;
  if ($('#comment').value === commentBaseline) {
    setSaveStatus(storageOK ? '' : '存储不可用，请导出备份', !storageOK);
    return;
  }
  commentBaseline = $('#comment').value;
  persist({patch: {id: current.id, comment: commentBaseline, updatedAt: new Date().toISOString()}});
  showSaveStatus();
}
function closeDetail() {
  downloadWorkbench?.discardParkedConfiguration?.();
  hierarchyAbort?.abort();
  hierarchyRequest++;
  evidenceSequence++;
  viewerAbort?.abort();
  viewerAbort = null;
  viewerLoading = false;
  $('#toggle-render-compare').disabled = config.renderer.compare === false;
  pausePlayback();
  animationClips = [];
  saveComment();
  viewerRequest++;
  viewerA?.dispose();
  viewerB?.dispose();
  viewerA = null;
  viewerB = null;
  showModelWarnings();
  current = null;
  detailOrder = [];
  render();
  restoreGalleryFocus(detailOpener);
  detailOpener = undefined;
}
function resetFilters() {
  teamTag = '';
  $('#team-tag-filter').value = '';
  state = {
    ...state,
    type: 'all',
    category: 'all',
    query: '',
    review: 'all',
    preview: 'all',
    animation: 'all',
    facets: {
      ...(config.defaultFacets || {})
    },
    page: 1
  };
  if (config.capabilities.animationFilters) $('#animation-filter').value = 'all';
  $('#search').value = '';
  $('#category-filter').value = 'all';
  $('#review-filter').value = 'all';
  $('#preview-filter').value = 'all';
  renderFacetControls();
  renderNavigation();
  render();
}
function changeView(view) {
  state.view = view;
  resetFilters();
  if (view === 'selected' || view === 'reviewed') {
    for (const key of Object.keys(state.facets)) state.facets[key] = 'all';
    renderFacetControls();
    render();
  }
}
function download(name, content, type) {
  const blob = content instanceof Blob ? content : new Blob([content], {
      type
    }),
    url = URL.createObjectURL(blob),
    anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function exportJSON(all = false) {
  const selection = all ? selected : visibleSelection();
  const subset = all ? items : items.filter(a => selection.has(a.id));
  const payload = {
    ...reviewBackupIdentity(config),
    exportedAt: new Date().toISOString(),
    catalogVersion: catalog.version,
    objectCatalogVersion: objectCatalog.version,
    scope: all ? 'full-catalogue' : 'selected',
    notice: '包含目录索引、选择和审阅记录；恢复须符合导入大小限制；不包含模型字节、完整依赖或原工程备份。个人审阅记录来自当前浏览器，不自动同步。',
    selected: [...selection],
    reviews: Object.fromEntries(Object.entries(reviews).filter(([id]) => all || selection.has(id))),
    ...(config.compactExports ? {
      animationPreviewRecords: [...animationRecords.values()],
      actionLibraryRecords: [...actionLibrary.values()]
    } : {}),
    assetMetadataOnly: true,
    assets: exportAssetIndex(subset)
  };
  const {blob, restorable} = reviewExportBlob(payload, config);
  if (!restorable) alert(`目录报告超过 ${config.importLimitMiB} MiB 导入上限，不能用于恢复。请另用“导出完整审阅快照”；若快照也超限，请保留当前浏览器状态。`);
  download(`${config.exportPrefix}_${all ? 'Catalogue' : 'Review'}_${new Date().toISOString().slice(0, 10)}.json`, blob, 'application/json');
  showToast(restorable ? (all ? '完整目录与审阅记录已导出' : '所选物件与审阅记录已导出') : '目录报告已导出，但超过导入上限，不能恢复');
}
function exportReviewSnapshot() {
  if (!isReviewImportReady) {
    showToast('资产目录尚未载入，不能导出可恢复快照');
    return;
  }
  reviewWriter ||= createReviewWriter(browserStorage, config);
  const intent = current && commentDirty && $('#comment').value !== commentBaseline
    ? {patch: {id: current.id, comment: $('#comment').value, updatedAt: new Date().toISOString()}} : {};
  const latest = reviewWriter.snapshot({reviews, selected, legacySelected}, intent);
  const known = new Set(itemMap.keys());
  const snapshotReviews = sanitizeReviews(latest.reviews, known);
  const snapshotSelected = latest.selected.filter(id => known.has(id));
  const {blob, restorable} = reviewSnapshotBlob(reviewStateSnapshot(config, snapshotReviews, snapshotSelected), config);
  if (!restorable) {
    alert(`完整审阅快照超过 ${config.importLimitMiB} MiB 导入上限，未导出可恢复备份。请保留当前浏览器状态，不要清理或替换；需要维护者协助处理。`);
    return;
  }
  download(`${config.exportPrefix}_ReviewSnapshot_${new Date().toISOString().slice(0, 10)}.json`, blob, 'application/json');
  showToast(latest.ok ? '完整审阅快照已导出（审阅和选择，不含资产索引或模型）' : '已导出可读取的审阅快照；存储不可用或损坏，无法确认其他标签页的最新更改');
}
function exportCSV() {
  const selection = visibleSelection();
  const rows = [['ID', 'Name', 'Type', 'Source file', 'Path ID', 'Vertices', 'Triangles', 'Preview mode', 'Review', 'Comment'], ...items.filter(a => selection.has(a.id)).map(a => [a.id, a.name, a.type, a.provenance?.sourceFile, a.provenance?.pathId, a.vertexCount, a.triangleCount, previewLabel(a), REVIEW_STATUSES[reviewOf(a).status], reviewOf(a).comment])];
  const safe = value => {
    let text = String(value ?? '');
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  download(config.exportPrefix + "_Review.csv", '\ufeff' + rows.map(row => row.map(safe).join(',')).join('\r\n'), 'text/csv;charset=utf-8');
  showToast('所选条目的审阅 CSV 已导出');
}
function buildAudit() {
  const content = $('#audit-content');
  content.replaceChildren();
  for (const section of config.auditSections || []) {
    const heading = document.createElement('h3');
    heading.textContent = section.title;
    const paragraph = document.createElement('p');
    paragraph.textContent = section.text;
    content.append(heading, paragraph);
  }
  for (const note of objectCatalog.scopeNotes || []) {
    const p = document.createElement('p');
    p.textContent = note;
    content.append(p);
  }
  const button = document.createElement('button');
  button.className = 'primary-btn';
  button.textContent = '导出';
  button.onclick = () => exportJSON(true);
  content.append(button);
  const snapshot = document.createElement('button');
  snapshot.className = 'primary-btn';
  snapshot.textContent = '导出快照';
  snapshot.onclick = exportReviewSnapshot;
  content.append(snapshot);
  const load = document.createElement('button');
  load.id = 'audit-import';
  load.className = 'light-btn';
  load.textContent = '导入';
  load.disabled = !isReviewImportReady;
  const importStatus = document.createElement('div');
  importStatus.id = 'audit-import-status';
  importStatus.setAttribute('role', 'status');
  load.onclick = () => {
    importStatus.textContent = '';
    $('#import-file').click();
  };
  content.append(load);
  const restore = document.createElement('button');
  restore.id = 'restore-review-btn';
  restore.className = 'light-btn';
  restore.textContent = '恢复快照';
  restore.disabled = !canRestoreReviewSnapshot(config);
  restore.title = restore.disabled ? '仅支持单存储键的本地审阅' : '替换当前审阅与选择；请先导出完整备份';
  restore.onclick = () => $('#restore-file').click();
  content.append(restore, importStatus);
}
function compareSelected() {
  const selection = visibleSelection();
  const list = items.filter(a => selection.has(a.id));
  if (list.length < 2 || list.length > 4) {
    showToast('请选择 2–4 项比较');
    return;
  }
  $('#compare-grid').style.setProperty('--cols', list.length);
  $('#compare-grid').innerHTML = list.map(item => `<section class="compare-item"><div class="compare-image ${state.bg}">${imageHTML(modelLibrary ? galleryModel(item) : item, false, true)}</div><h3>${esc(item.name)}</h3><div class="detail-metrics">${metricHTML(item)}</div><dl><dt>类型</dt><dd>${esc(typeLabels[item.type] || '其他')}</dd><dt>审阅</dt><dd>${esc(REVIEW_STATUSES[reviewOf(item).status])}</dd><dt>备注</dt><dd data-comment="${esc(item.id)}"></dd></dl><button class="primary-btn" data-open="${esc(item.id)}">查看详情</button></section>`).join('');
  $$('[data-comment]').forEach(element => element.textContent = reviewOf(itemMap.get(element.dataset.comment)).comment || '未填写');
  $$('[data-open]').forEach(button => button.onclick = () => {
    $('#compare-modal').close();
    openDetail(itemMap.get(button.dataset.open));
  });
  $('#compare-modal').showModal();
  scheduleCardPreviews();
}
$$('[data-view]').forEach(button => button.onclick = () => changeView(button.dataset.view));
$('.brand').onclick = event => {
  event.preventDefault();
  changeView('objects');
};
$('#search').oninput = event => {
  state.query = event.target.value.trim();
  state.page = 1;
  render();
};
$('#category-filter').onchange = event => {
  state.category = event.target.value;
  state.page = 1;
  render();
};
$('#review-filter').onchange = event => {
  state.review = event.target.value;
  state.page = 1;
  render();
};
$('#preview-filter').onchange = event => {
  state.preview = event.target.value;
  state.page = 1;
  render();
};
$('#sort').onchange = event => {
  state.sort = event.target.value;
  state.page = 1;
  render();
};
$('#clear-filters').onclick = resetFilters;
$('#empty-reset').onclick = resetFilters;
document.addEventListener('click', event => {
  const menu = $('.toolbar-menu[open]');
  if (menu && !event.composedPath().includes(menu)) menu.open = false;
});
$('#page-prev').onclick = () => goToPage(state.page - 1);
$('#page-next').onclick = () => goToPage(state.page + 1);
$('#page-jump').onkeydown = event => {
  if (event.key !== 'Enter' || event.altKey || event.ctrlKey || event.metaKey) return;
  event.preventDefault();
  goToPage(event.target.value);
  event.target.value = String(state.page);
};
$('#page-size').onchange = event => {
  const size = Number(event.target.value);
  if (!PAGE_SIZE_OPTIONS.includes(size)) return;
  state.pageSize = size;
  try {
    browserStorage.setItem(PAGE_SIZE_KEY, String(size));
  } catch {
    showToast('未能保存');
  }
  state.page = 1;
  render();
};
$('#select-page').onclick = () => updateListSelection(pageItems.map(item => item.id), true);
$('#deselect-page').onclick = () => updateListSelection(pageItems.map(item => item.id), false);
$$('[data-bg]').forEach(button => button.onclick = () => {
  state.bg = button.dataset.bg;
  $$('[data-bg]').forEach(other => other.classList.toggle('active', other === button));
  render();
  $('#preview-stage').className = 'preview-stage ' + state.bg;
  $('#preview-stage-b').className = 'preview-stage ' + state.bg;
});
$('#clear-selection').onclick = () => {
  persist({selection: modelLibrary ? {remove: [...visibleSelection()]} : {clear: true}});
  selectionAnchor = null;
  render();
};
$$('[data-batch-status]').forEach(button => button.onclick = () => {
  const selection = visibleSelection();
  if (!selection.size || (selection.size > PAGE_SIZE && !confirm(`标记已选的 ${selection.size} 项资产？`))) return;
  const intent = createBatchReviewIntent(selection, button.dataset.batchStatus, new Date().toISOString());
  const saved = persist(intent);
  renderNavigation();
  render();
  const status = $('#batch-save-status');
  clearTimeout(batchSaveTimer);
  status.textContent = saved ? '已保存' : '';
  if (saved) batchSaveTimer = setTimeout(() => { status.textContent = ''; }, 1800);
  else showToast('保存失败，请导出备份');
});
$('#compare-btn').onclick = compareSelected;
$('#download-selected').onclick = () => downloadWorkbench?.downloadSelected(
  [...visibleSelection()].map(id => ({id, name:itemMap.get(id).name}))
);
$('#export-csv').onclick = exportCSV;
$('#export-json').onclick = () => exportJSON(false);
$('#export-snapshot').onclick = exportReviewSnapshot;
$('#export-all').onclick = () => exportJSON(true);
$('#audit-btn').onclick = () => $('#audit-modal').showModal();
$('#profiles-btn').onclick = () => $('#profiles-modal').showModal();
$('#import-btn').onclick = () => $('#import-file').click();
$('#mobile-import').onclick = () => $('#import-file').click();
$('#mobile-audit').onclick = () => $('#audit-modal').showModal();
$('#resource-variant').onchange = event => {
  if (!current) return;
  const next = detailModelVersions(current).find(version => version.id === event.target.value);
  if (!next || next.id === currentVariant?.id) return;
  currentVariant = next;
  loadDetailEvidence(current);
  startViewers(false, false);
};
$('#detail-selected').onchange = event => {
  if (current) toggleSelection(current.id, event.target.checked);
};
$$('.close-modal').forEach(button => button.onclick = () => button.closest('dialog').close());
$('#detail-modal').addEventListener('close', closeDetail);
$('#resource-modal').addEventListener('close', () => {
  resourceAbort?.abort();
  resourceRequest++;
});
$('#compare-modal').addEventListener('close', () => {
  if (!$('#detail-modal').open) scheduleCardPreviews();
});
$('#review-auto-advance').onchange = event => {
  try {
    browserStorage.setItem(AUTO_ADVANCE_KEY, String(event.target.checked));
  } catch {
    showToast('未能保存');
  }
};
$$('.review-buttons button').forEach(button => button.onclick = () => markReview(button.dataset.status, true));

function markReview(status, advance = false) {
  if (!current) return;
  saveComment();
  const next = advance && $('#review-auto-advance').checked
    ? adjacentAsset(reviewOrder(filterItems()), current.id, 1)
    : null;
  const saved = persist({patch: {id: current.id, status, updatedAt: new Date().toISOString()}});
  const rows = filterItems();
  updateReviewButtons();
  updateDetailNavigation(rows);
  renderStats();
  if (saved && next) showAdjacent(next, rows);
  showSaveStatus();
}
$('#comment').oninput = () => {
  commentDirty = true;
  clearTimeout(commentTimer);
  setSaveStatus('正在保存…');
  commentTimer = setTimeout(saveComment, 350);
};
$('#reset-camera').onclick = () => {
  viewerA?.reset();
  if (viewerA?.getCamera) viewerB?.setCamera(viewerA.getCamera());else viewerB?.reset();
};
$('#wireframe-btn').onclick = () => {
  const button = $('#wireframe-btn');
  button.classList.toggle('active');
  viewerA?.wireframe(button.classList.contains('active'));
  viewerB?.wireframe(button.classList.contains('active'));
};
$('#toggle-render-compare').onclick = () => {
  if (viewerLoading || config.renderer.compare === false) return;
  comparison = !comparison;
  startViewers(true);
};
$('#default-profile').onchange = event => setDefaultPreview(event.target.value);
$('#profile-a').onchange = event => {
  profileA = event.target.value;
  viewerA?.setProfile(viewerProfile(profileById(profileA)));
  updateProfileNotes();
};
$('#profile-b').onchange = event => {
  profileB = event.target.value;
  viewerB?.setProfile(viewerProfile(profileById(profileB)));
  updateProfileNotes();
};
function reviewOrder(rows) {
  if (rows.includes(current)) {
    detailOrder = rows;
    return rows;
  }
  // The current asset can leave the filter when its review status changes.
  const visible = new Set(rows);
  return detailOrder.filter(item => item === current || visible.has(item));
}
function updateDetailNavigation(rows) {
  const index = rows.indexOf(current);
  $('#detail-index').textContent = index >= 0 ? `${index + 1} / ${rows.length}` : '';
  const order = reviewOrder(rows);
  $('#prev-asset').disabled = !adjacentAsset(order, current.id, -1);
  $('#next-asset').disabled = !adjacentAsset(order, current.id, 1);
}
function showAdjacent(item, rows) {
  const index = rows.indexOf(item);
  if (index < 0) return;
  state.page = Math.floor(index / state.pageSize) + 1;
  openDetail(item);
}
function adjacent(direction) {
  if (!current) return;
  saveComment();
  const rows = filterItems();
  const target = adjacentAsset(reviewOrder(rows), current.id, direction);
  if (target) showAdjacent(target, rows);
}
$('#prev-asset').onclick = () => adjacent(-1);
$('#next-asset').onclick = () => adjacent(1);
document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
  const active = document.activeElement;
  const editing = active?.isContentEditable || active?.matches('textarea, select, input:not([type=checkbox])');
  const dialogs = [...document.querySelectorAll('dialog[open]')];
  const detail = $('#detail-modal');
  if (dialogs.length) {
    if (dialogs.length !== 1 || dialogs[0] !== detail || !current) return;
    const action = detailShortcut(event, {
      editing,
      commentFocused: active === $('#comment'),
      spaceTarget: active?.matches('button, a, summary, input[type=checkbox]:not(#detail-selected)'),
      viewerFocused: active?.tagName === 'CANVAS'
    });
    if (!action) return;
    event.preventDefault();
    if (event.repeat && ['review', 'blurComment', 'close', 'selection'].includes(action.type)) return;
    switch (action.type) {
      case 'review': markReview(action.status, true); break;
      case 'adjacent': adjacent(action.direction); break;
      case 'comment': $('#comment').focus(); break;
      case 'blurComment':
        saveComment();
        $('.preview-panel').focus({preventScroll: true});
        break;
      case 'close': detail.close(); break;
      case 'selection': $('#detail-selected').click(); break;
    }
    return;
  }
  const menu = $('.toolbar-menu[open]');
  if (event.key === 'Escape' && menu) {
    event.preventDefault();
    menu.open = false;
    menu.querySelector('summary').focus({preventScroll: true});
    return;
  }
  if (editing || active?.tagName === 'INPUT') return;
  if (event.key === '/') {
    event.preventDefault();
    $('#search').focus();
  } else if (event.key === '[' || event.key === 'PageUp' || event.key === ']' || event.key === 'PageDown') {
    event.preventDefault();
    goToPage(state.page + (event.key === '[' || event.key === 'PageUp' ? -1 : 1));
  }
}, {capture: true});
$('#animation-mode').onchange = event => changeAnimationMode(event.target.value);
$('#animation-stop').onclick = () => {
  pausePlayback();
  playback.seek(0);
};
$('#animation-toggle').onclick = () => {
  if (actionGroup === 'references' || currentAction()?.classification === 'static_pose') return;
  if (playback.getState().playing) pausePlayback();else playback.play();
};
$('#animation-clip').onchange = event => actionsFor(current).length ? selectAction(event.target.value, false) : selectPlayableClip(event.target.value);
$('#animation-library').onchange = event => changeActionGroup(event.target.value);
$('#animation-repeat').onchange = event => playback.setLoopMode(event.target.value);
$('#animation-seek').oninput = event => playback.seek(Number(event.target.value) / 1000 * playback.getState().duration);
$('#animation-speed').onchange = event => playback.setSpeed(event.target.value);
$('#animation-source').onclick = () => {
  const clip = animationClips.find(clip => clip.id === playback.getState().clipId);
  openResource(sourceMap.get(clip?.sourceId));
};
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    pausePlayback();
    thumbnailObserver?.disconnect();
    ++thumbnailEpoch;
    previewQueue?.cancel();
  } else if (!$('#detail-modal').open) scheduleCardPreviews();
});
window.addEventListener('pagehide', () => {
  ++restoreGeneration;
  resourceScope.invalidate();
  resourceAbort?.abort();
  hierarchyAbort?.abort();
  hierarchyRequest++;
  resourceRequest++;
  pausePlayback();
  viewerAbort?.abort();
  viewerRequest++;
  evidenceSequence++;
  viewerA?.dispose();
  viewerB?.dispose();
  viewerA = viewerB = null;
  showModelWarnings();
});
window.addEventListener('pagehide', saveComment);
window.addEventListener('pagehide', event => {
  thumbnailObserver?.disconnect();
  if (event.persisted) {
    downloadWorkbench?.cancelPending();
    previewQueue?.cancel();
  } else {
    downloadWorkbench?.dispose();
    previewQueue?.dispose();
    previewQueue = null;
  }
});
window.addEventListener('pageshow', event => {
  if (event.persisted) {
    if (current && $('#detail-modal').open) startViewers(false, false);else scheduleCardPreviews();
  }
});
let restoreGeneration = 0;
let isReviewImportReady = false;
$('#import-file').onchange = async event => {
  const generation = ++restoreGeneration;
  const identity = [config.projectId, config.datasetId, config.reviewKey];
  const file = event.target.files[0];
  if (!file) return;
  try {
    if (!isReviewImportReady) throw Error('资产目录尚未载入');
    if (file.size > config.importLimitMiB * 1024 * 1024) throw Error(`文件超过 ${config.importLimitMiB} MB，请使用本站导出的审阅 JSON`);
    const text = await file.text();
    if (!isReviewImportReady || generation !== restoreGeneration || identity.some((value, index) => value !== [config.projectId, config.datasetId, config.reviewKey][index])) return;
    const imported = importReviewBackup({
      text,
      knownIds: new Set(itemMap.keys()),
      parse: parseReviewImport,
      config,
      confirmLegacy: message => window.confirm(message)
    });
    if (!imported) return;
    const isSaved = persist({reviews: imported.reviews, selection: {add: imported.selected}});
    if (current) {
      if (Object.hasOwn(imported.reviews, current.id)) {
        clearTimeout(commentTimer);
        $('#comment').value = reviewOf(current).comment;
        commentBaseline = $('#comment').value;
        commentDirty = false;
        updateReviewButtons();
        const status = $('#save-status');
        status.textContent = storageOK ? '' : '存储不可用，请导出备份';
        status.className = storageOK ? 'save-status' : 'save-status error';
      }
      $('#detail-selected').checked = selected.has(current.id);
    }
    render();
    const count = Object.keys(imported.reviews).length;
    showReviewImportResult(isSaved
      ? `已合并 ${count} 条有效记录并保存到当前浏览器。`
      : `已在当前页面合并 ${count} 条有效记录，浏览器未能完整保存。请在刷新或离开前导出备份。`);
  } catch (error) {
    if (generation === restoreGeneration) showReviewImportResult('导入失败：' + error.message);
  } finally {
    if (generation === restoreGeneration) event.target.value = '';
  }
};
$('#restore-file').onchange = async event => {
  const generation = ++restoreGeneration;
  const identity = [config.projectId, config.datasetId, config.reviewKey, config.sharedSelections, config.selectionStorageKey];
  const knownIds = new Set(itemMap.keys());
  const file = event.target.files[0];
  if (!file) return;
  try {
    if (file.size > config.importLimitMiB * 1024 * 1024) throw Error(`文件超过 ${config.importLimitMiB} MB`);
    const text = await file.text();
    if (generation !== restoreGeneration || identity.some((value, index) => value !== [config.projectId, config.datasetId, config.reviewKey, config.sharedSelections, config.selectionStorageKey][index])) return;
    const snapshot = restoreReviewSnapshot({
      text, knownIds, parse: parseReviewImport,
      config, storage: browserStorage, confirmReplace: message => window.confirm(message)
    });
    if (!snapshot) return;
    // Persist succeeded; only now replace memory and discard the old comment timer.
    clearTimeout(commentTimer);
    commentDirty = false;
    reviewWriter?.reset();
    reviews = snapshot.reviews;
    selected = new Set(snapshot.selected);
    legacySelected = [];
    storageOK = true;
    $('#storage-warning').hidden = true;
    if (current) {
      $('#comment').value = reviewOf(current).comment;
      commentBaseline = $('#comment').value;
      commentDirty = false;
      $('#detail-selected').checked = selected.has(current.id);
      updateReviewButtons();
      $('#save-status').textContent = '';
      $('#save-status').className = 'save-status';
    }
    render();
    showToast(`已精确恢复 ${Object.keys(reviews).length} 条审阅和 ${selected.size} 项选择；原记录已替换。`);
  } catch (error) {
    showToast('恢复失败：' + error.message);
  } finally {
    if (generation === restoreGeneration) event.target.value = '';
  }
};
function setDefaultPreview(value) {
  const result = writeDefaultProfile(browserStorage, value, profiles);
  defaultProfile = result.profileId;
  $('#default-profile').value = defaultProfile;
  const note = $('#default-profile-note');
  note.textContent = result.saved ? '' : '本次已应用，但浏览器无法保存；刷新后会恢复默认';
  note.hidden = result.saved;
  profileA = defaultProfile;
  $('#profile-a').value = profileA;
  if (current) {
    viewerA?.setProfile(viewerProfile(profileById(profileA)));
    updateProfileNotes();
  }
  render();
}
function scheduleCardPreviews() {
  thumbnailObserver?.disconnect();
  const epoch = ++thumbnailEpoch;
  previewQueue?.cancel();
  if (downloadWorkbench?.isEditorOpen) return;
  const scope = $('#compare-modal').open ? $('#compare-modal') : $('#grid');
  const nodes = [...scope.querySelectorAll('[data-render-id]')];
  if (!nodes.length) return;
  previewQueue ??= createPreviewQueue({
    rendererFactory: () => createThumbnailRenderer({
      width: 384,
      height: 320,
      cacheSize: 4,
      onInvalidate: invalidatePreviews
    }),
    maxEntries: config.renderer.maxEntries || 512
  });
  const submitted = new Map(),
    visible = new Set();
  const id = defaultProfile,
    profile = viewerProfile(profileById(id));
  const load = node => {
    if (epoch !== thumbnailEpoch || document.hidden) return;
    const base = itemMap.get(node.dataset.renderId);
    const item = modelLibrary && base ? galleryModel(base) : base,
      image = node.querySelector('img'),
      label = node.querySelector('.render-preview-state');
    if (!item || !image || !label) return;
    const key = thumbnailKey(item, id);
    if (submitted.get(node) === key) return;
    submitted.set(node, key);
    image.onerror = () => {
      image.hidden = true;
      label.hidden = false;
    };
    previewQueue.request(key, item.modelUrl, {
      profile,
      materialRules,
      modelAsset: item.modelAsset,
      resourceBaseUrl: item.resourceBaseUrl
    }, result => {
      if (epoch !== thumbnailEpoch || !node.isConnected || submitted.get(node) !== key) return;
      if (result.status === 'ready') {
        image.onerror = () => {
          image.hidden = true;
          label.textContent = '缩略图读取失败';
          label.className = 'render-preview-state error';
          label.hidden = false;
        };
        image.src = result.url;
        image.hidden = false;
        label.hidden = true;
      } else {
        label.textContent = '缩略图生成失败';
        label.className = 'render-preview-state error';
        label.hidden = false;
      }
    });
  };
  if (typeof IntersectionObserver === 'function') {
    thumbnailObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) visible.add(entry.target);else {
          visible.delete(entry.target);
          submitted.delete(entry.target);
        }
      }
      for (const node of visible) load(node);
      previewQueue.retain([...visible].map(node => {
        const item = itemMap.get(node.dataset.renderId);
        return item ? thumbnailKey(item, id) : null;
      }).filter(Boolean));
    }, {
      rootMargin: '160px'
    });
    nodes.forEach(node => thumbnailObserver.observe(node));
  } else nodes.forEach(load);
}
if (config.capabilities.animationFilters) $('#animation-filter').onchange = event => {
  state.animation = event.target.value;
  state.page = 1;
  render();
};
if (config.capabilities.research) $('#research-btn').onclick = () => $('#research-modal').showModal();
if (config.capabilities.weaponSpotlight) {
  $('#weapons-btn').onclick = focusWeapons;
  $('#filter-weapons').onclick = focusWeapons;
  $('#open-featured-weapon').onclick = () => {
    const item = objects.find(a => a.category === 'weapons' && a.modelUrl);
    if (item) openDetail(item);else focusWeapons();
  };
}
if (config.capabilities.effects) for (const id of ['#weapon-effects-btn', '#open-effect-evidence']) $(id).onclick = () => $('#weapon-effects-modal').showModal();
function invalidatePreviews() {
  thumbnailObserver?.disconnect();
  thumbnailEpoch++;
  previewQueue?.dispose();
  previewQueue = null;
  if (!document.hidden && !$('#detail-modal').open) queueMicrotask(scheduleCardPreviews);
}
function activeResources() {
  return projectData?.datasets?.[config.datasetId]?.resources?.map(raw => itemMap.get(raw.id) || raw) || resources;
}
function renderDynamicFacets() {
  const host = $('#facet-filters');
  host.replaceChildren();
  const keys = isObjectView() ? ['publication', 'source', 'type', 'status', 'renderer'] : state.view === 'technical' ? ['librarySource', 'status'] : [];
  for (const key of keys) {
    const label = {
      publication: '发布范围',
      source: '来源项目',
      type: '物件类型',
      status: '预览状态',
      renderer: '渲染组件',
      librarySource: '资源来源'
    }[key];
    const control = document.createElement('select');
    control.dataset.facet = key;
    control.setAttribute('aria-label', label);
    const options = key === 'librarySource' ? (projectData.datasets?.[config.datasetId]?.sources || []).map(s => ({
      value: s.id,
      label: s.label || s.id
    })) : projectData.filterOptions[key] || [];
    for (const option of [{
      value: 'all',
      label
    }, ...options]) {
      const el = document.createElement('option');
      el.value = option.value;
      el.textContent = option.label;
      control.append(el);
    }
    control.value = state.facets[key] ?? 'all';
    control.onchange = () => {
      state.facets[key] = control.value;
      if (key === 'publication' && control.value === 'quarantined') {
        state.facets.status = 'all';
        renderFacetControls();
      }
      state.page = 1;
      render();
    };
    host.append(control);
  }
}
function renderFacetControls() {
  for (const control of $$('[data-facet]')) control.value = state.facets[control.dataset.facet] ?? 'all';
}
function configureShell() {
  if (projectData.filterOptions) {
    config.facets = (config.facetKeys || ['publication', 'source', 'type', 'status', 'renderer']).map(key => ({
      key,
      label: {
        publication: '发布范围',
        source: '来源项目',
        type: '物件类型',
        status: '预览状态',
        renderer: '渲染组件'
      }[key] || key,
      options: [{
        value: 'all',
        label: '全部'
      }, ...(projectData.filterOptions[key] || [])]
    }));
  }
  mountShell({
    project,
    state,
    onFacets: (key, value) => {
      state.facets[key] = value;
      if (key === 'publication' && value === 'quarantined') {
        state.facets.status = 'all';
        renderFacetControls();
      }
      state.page = 1;
      render();
    },
    onLayout: layout => {
      state.layout = layout;
      render();
    },
    onDataset: changeDataset,
    onProjectLeave: () => {
      ++restoreGeneration;
      resourceScope.invalidate();
      resourceAbort?.abort();
      hierarchyAbort?.abort();
      viewerAbort?.abort();
      viewerRequest++;
      evidenceSequence++;
      hierarchyRequest++;
      resourceRequest++;
      pausePlayback();
      thumbnailObserver?.disconnect();
      previewQueue?.dispose();
      previewQueue = null;
      viewerA?.dispose();
      viewerB?.dispose();
      viewerA = viewerB = null;
    }
  });
  if (projectData.datasets) {
    const select = $('#dataset-select');
    select.hidden = false;
    for (const dataset of Object.values(projectData.datasets)) {
      const option = document.createElement('option');
      option.value = dataset.id;
      option.textContent = dataset.label;
      select.append(option);
    }
    select.value = config.datasetId;
  }
}
function changeDataset(id) {
  if (!projectData.datasets?.[id] || id === config.datasetId) return;
  ++restoreGeneration;
  resourceScope.invalidate();
  resourceAbort?.abort();
  hierarchyAbort?.abort();
  resourceRequest++;
  hierarchyRequest++;
  evidenceSequence++;
  viewerAbort?.abort();
  viewerRequest++;
  viewerA?.dispose();
  viewerB?.dispose();
  viewerA = viewerB = null;
  pausePlayback();
  previewQueue?.dispose();
  previewQueue = null;
  thumbnailObserver?.disconnect();
  thumbnailEpoch++;
  if ($('#detail-modal').open) $('#detail-modal').close();
  config.datasetId = id;
  for (const key of ['source', 'type', 'librarySource']) state.facets[key] = 'all';
  state.facets.libraryDataset = id;
  state.view = 'technical';
  state.page = 1;
  renderNavigation();
  render();
}
let evidenceSequence = 0;
async function loadItemEvidence(item) {
  const sequence = ++evidenceSequence,
    container = $('#item-evidence');
  container.replaceChildren();
  container.hidden = true;
  if (!projectData.loadEvidence) return;
  try {
    const evidence = await projectData.loadEvidence(item, {
      readJSON
    });
    if (sequence !== evidenceSequence || current?.id !== item.id) return;
    renderEvidenceSections(container, evidence);
  } catch {
    if (sequence !== evidenceSequence || current?.id !== item.id) return;
    container.hidden = false;
    container.textContent = '资源详情读取失败；原始目录与下载链接仍保留，请重新打开重试。';
  }
}
function bindResourceDownloads(item, container) {
  if (!item.modelAsset || !['glb', 'gltf'].includes(item.modelAsset.format)) return;
  const button = document.createElement('button');
  button.className = 'light-btn';
  button.textContent = '下载 ' + item.modelAsset.format.toUpperCase();
  if (item.modelAsset.format === 'gltf') {
    button.disabled = true;
    button.textContent = 'glTF';
    button.title = 'glTF 需要完整依赖目录。';
  }
  button.onclick = async () => {
    if (button.disabled) return;
    button.disabled = true;
    try {
      const result = await downloadResource(item, {
        resourceBaseUrl: item.resourceBaseUrl
      });
      if (!result || result.supported === false) throw Error(result?.reason || '此格式未提供已验证下载');
      const url = URL.createObjectURL(result.blob || new Blob([result.bytes], {
          type: result.type || 'application/octet-stream'
        })),
        link = document.createElement('a');
      link.href = url;
      link.download = result.filename || item.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      showToast('下载未完成：' + error.message);
    } finally {
      button.disabled = false;
    }
  };
  container.append(button);
}
init();
