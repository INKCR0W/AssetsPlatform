import {inspectModel} from './asset-package.mjs';
import {captureCartRecipe, describeCartEntry, sameCartScope} from './cart-recipe.mjs';
import {mountWorkbenchCart} from './cart-workbench.mjs';
import {
  approveSharedInputs, bakeConfiguration, CONFIGURATION_HASH_UNAVAILABLE, hasConfigurationHashes,
  readAsset, readConfigurationAssets, sharesPreviewSource, verifyAssetContent
} from './configuration-export.mjs';
import {describePreviewFailure} from './preview-failure.mjs';
import {PREVIEW_LIMITS} from '../viewer.mjs';

const MAX_EXTRA_CLIPS = 32;
const camera = {yaw: 0.6, pitch: 0.33, zoom: 3.8};
const textureChannels = new Map([
  ['baseColor', '底色贴图'], ['normal', '法线贴图'],
  ['metallicRoughness', '金属度 / 粗糙度贴图'], ['emissive', '自发光贴图']
]);
const shaderModes = [
  {mode:'pbr', label:'PBR（受光）'},
  {mode:'unlit', label:'无光照'}
];

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function option(value, label) {
  const node = el('option', label);
  node.value = value;
  return node;
}

function checkOption(label, checked, change) {
  const wrapper = el('label');
  const input = el('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.onchange = () => change(input.checked);
  wrapper.append(input, el('span', label));
  return wrapper;
}

function own(object, key) {
  return object && Object.hasOwn(object, key) ? object[key] : undefined;
}

function textureChannel(texture) {
  return texture.channel ?? 'baseColor';
}

function textureKey(texture) {
  return `${texture.materialIndex}:${textureChannel(texture)}`;
}

function describe(row) {
  let clips = row.motionLabels.length ? row.motionLabels.join('、') : '无动画';
  if (row.motionLabels.length > 1 && row.defaultClipName) clips += `（默认 ${row.defaultClipName}）`;
  const materials = [
    ...row.shaders.map(shader => `${shader.materialLabel} · ${shader.label}${shader.unityShaderId ? '（Unity）' : ''}`),
    ...row.textures.map(texture => `${texture.materialLabel} · ${textureChannels.get(textureChannel(texture))} ${texture.label}`)
  ];
  return [row.version.label, materials.join('、') || '原材质', clips].join(' / ');
}

function summarize(row) {
  const materials = row.shaders.length + row.textures.length;
  return [row.version.label, materials ? `${materials} 项材质改动` : '原材质',
    row.motionLabels.length ? `${row.motionLabels.length} 个动画` : '无动画'].join(' · ');
}

function createDialogs() {
  const editor = el('dialog', undefined, 'download-workbench');
  editor.setAttribute('aria-labelledby', 'workbench-title');
  editor.innerHTML = `
    <div class="workbench-shell">
      <header class="workbench-heading">
        <h2 id="workbench-title"></h2>
        <div><button class="light-btn" type="button" data-wb="open-details" hidden>查看模型详情</button>
          <button class="light-btn" type="button" data-wb="open-cart"></button>
          <button class="light-btn" type="button" data-wb="close-editor">关闭</button></div>
      </header>
      <div class="workbench-body">
        <section class="workbench-preview" aria-labelledby="workbench-preview-title">
          <div class="workbench-preview-heading">
            <h3 id="workbench-preview-title">选配预览</h3>
            <button class="light-btn" type="button" data-wb="reset-camera" disabled>重置视角</button>
          </div>
          <div data-wb="stage" class="workbench-stage"></div>
          <div class="workbench-play" data-wb="play-controls" hidden>
            <label>预览动作 <select data-wb="play-clip"></select></label>
            <button type="button" class="light-btn" data-wb="play">播放</button>
          </div>
          <p data-wb="preview-status" class="workbench-note" role="status"></p>
        </section>
        <div class="workbench-options">
          <label class="workbench-field">模型版本 <select data-wb="version"></select></label>
          <section class="workbench-materials" aria-labelledby="workbench-material-title">
            <h3 id="workbench-material-title">材质选配</h3>
            <p class="workbench-note" data-wb="material-note"></p>
            <div class="workbench-material-slots" data-wb="material-slots"></div>
          </section>
          <fieldset>
            <legend>导出动画</legend>
            <div class="workbench-clips" data-wb="clips"></div>
            <label class="workbench-field workbench-material-field workbench-default-clip" data-wb="default-clip-row" hidden>
              <span>Unity 默认动作</span><select data-wb="default-clip"></select>
            </label>
          </fieldset>
          <section class="workbench-team" aria-label="投票、标签与评论">
            <div class="workbench-team-heading"><h3>版本评阅</h3>
              <span class="workbench-note" data-wb="team-mode"></span>
              <button type="button" class="text-btn" data-wb="team-refresh" hidden>刷新</button></div>
            <div class="workbench-votes">
              <button type="button" class="light-btn" data-wb="vote-up"></button>
              <button type="button" class="light-btn" data-wb="vote-down"></button>
            </div>
            <div class="workbench-tags" data-wb="tags"></div>
            <form class="workbench-inline" data-wb="tag-form">
              <input type="text" data-wb="tag" aria-label="新标签" placeholder="新标签" maxlength="32" required>
              <button class="light-btn">添加标签</button>
            </form>
            <details class="workbench-comments"><summary data-wb="comments-title">评论</summary>
              <ul data-wb="comments"></ul>
              <form class="workbench-inline" data-wb="comment-form">
                <textarea data-wb="comment" aria-label="版本评论" placeholder="记录这个版本的使用意见" maxlength="500" rows="2" required></textarea>
                <button class="light-btn">发表</button>
              </form>
            </details>
            <p class="workbench-note" data-wb="team-status" role="status"></p>
          </section>
        </div>
      </div>
      <footer class="workbench-footer">
        <div class="workbench-summary">
          <p data-wb="summary"></p>
          <p class="workbench-note" data-wb="add-status" role="status"></p>
        </div>
        <button class="primary-btn" type="button" data-wb="add"></button>
      </footer>
    </div>`;
  document.body.append(editor);
  return editor;
}

export function mountDownloadWorkbench({
  config, resolveAsset, team, createViewer, notify = () => {}, onCartChanged, onTagsChanged, onEditorClosed,
  cartNamespace, resolveCartAsset, openCartProject, cartProjectLabel
}) {
  const scope = {projectId:config.projectId, datasetId:config.datasetId};
  const canVerify = hasConfigurationHashes();
  let editor, selected, viewer, frame = 0, previewAbort, versionAbort;
  let parkedDraft;
  let snapshot, teamBusy = false, teamError = '';
  let cartEditAbort;
  let disposed = false;
  const get = key => editor.querySelector(`[data-wb="${key}"]`);
  const canWrite = () => snapshot?.mode === 'shared' || snapshot?.mode === 'local';
  const cart = mountWorkbenchCart({
    namespace:cartNamespace, resolveAsset:resolveCartAsset, onEdit:editSaved, notify,
    projectLabel:cartProjectLabel,
    describe:entry => describe(describeCartEntry(entry)),
    onCount(count) {
      if (editor) get('open-cart').textContent = `待下载（${count}）`;
      onCartChanged?.(count);
    },
    onClose:() => cartEditAbort?.abort()
  });

  function stopsPlayback() {
    cancelAnimationFrame(frame);
    frame = 0;
    if (editor) get('play').textContent = '播放';
  }

  function stopPreview() {
    stopsPlayback();
    previewAbort?.abort();
    viewer?.dispose();
    viewer = undefined;
  }

  function releaseEditor() {
    versionAbort?.abort();
    stopPreview();
    selected = undefined;
  }

  function discardParkedConfiguration(keepAssetId) {
    if (parkedDraft?.assetId !== keepAssetId) parkedDraft = undefined;
  }

  function snapshotTags(value) {
    return JSON.stringify(Object.entries(value?.assets || {})
      .filter(([, asset]) => asset.tags?.length).map(([id, asset]) => [id, asset.tags]));
  }

  async function updateTeam(action) {
    if (!team || teamBusy || disposed) return false;
    teamBusy = true;
    teamError = '';
    renderTeam();
    try {
      const next = await action();
      if (disposed) return false;
      const changedTags = snapshotTags(next) !== snapshotTags(snapshot);
      snapshot = next;
      if (changedTags) onTagsChanged?.();
      return canWrite();
    } catch (error) {
      teamError = error.message;
      return false;
    } finally {
      teamBusy = false;
      renderTeam();
    }
  }

  function tagsFor(item) {
    const id = typeof item === 'string' ? item : item?.id;
    return own(snapshot?.assets, id)?.tags || [];
  }

  function renderTeam() {
    if (!editor || !selected || disposed) return;
    const asset = own(snapshot?.assets, selected.asset.id);
    const record = own(asset?.versions, selected.version.id);
    const mode = snapshot?.mode;
    get('team-mode').textContent = mode === 'shared' ? '本机共用记录' :
      mode === 'local' ? '浏览器记录' : team && !teamError ? '正在读取评阅记录' : '评阅记录不可用';
    get('team-refresh').hidden = !team || mode === 'local';
    get('team-refresh').disabled = teamBusy;
    get('tag-form').hidden = !canWrite();
    get('comment-form').hidden = !canWrite();
    for (const [key, side, title] of [['vote-up','up','可用'], ['vote-down','down','有问题']]) {
      const vote = get(key);
      vote.textContent = `${title} ${record?.[side] || 0}`;
      vote.setAttribute('aria-pressed', String(record?.myVote === side));
      vote.disabled = teamBusy || !canWrite();
    }
    for (const key of ['tag-form', 'comment-form']) {
      get(key).querySelector('button').disabled = teamBusy;
    }
    get('tags').replaceChildren(...tagsFor(selected.asset).map(tag => el('span', tag)));
    const comments = record?.comments || [];
    get('comments-title').textContent = `评论 ${comments.length}`;
    get('comments').replaceChildren(...comments.map(comment => {
      const item = el('li');
      item.append(el('strong', comment.name), el('p', comment.text));
      return item;
    }));
    get('team-status').textContent = teamError;
  }

  function runVersionAction(method, fields) {
    if (!selected || !canWrite()) return;
    const target = {assetId: selected.asset.id, versionId: selected.version.id};
    return updateTeam(() => team[method]({...target, ...fields}));
  }

  function bindTeam() {
    for (const [key,side] of [['vote-up','up'],['vote-down','down']]) {
      get(key).onclick = () => {
        const asset = own(snapshot?.assets, selected.asset.id);
        const vote = own(asset?.versions, selected.version.id)?.myVote;
        return runVersionAction('vote', {vote: vote === side ? null : side});
      };
    }
    get('tag-form').onsubmit = event => {
      event.preventDefault();
      const input = get('tag');
      const choice = selected;
      const draft = input.value;
      return runVersionAction('addTag', {tag:draft.trim()})?.then(saved => {
        if (saved && selected === choice && input.value === draft) input.value = '';
      });
    };
    get('comment-form').onsubmit = event => {
      event.preventDefault();
      const input = get('comment');
      const version = versionAbort;
      const draft = input.value;
      return runVersionAction('comment', {text:draft.trim()})?.then(saved => {
        if (saved && version && !version.signal.aborted && input.value === draft) input.value = '';
      });
    };
    get('team-refresh').onclick = () => updateTeam(() => team.load());
  }

  function togglePlay() {
    if (!viewer) return;
    if (frame) {
      stopsPlayback();
      viewer.resetAnimation?.();
      return;
    }
    const clip = viewer.getAnimationClips().find(entry => entry.id === get('play-clip').value);
    if (!clip) return;
    const start = performance.now();
    get('play').textContent = '停止';
    function play(now) {
      viewer.setAnimationTime(clip.id, ((now - start) / 1000) % clip.duration);
      frame = requestAnimationFrame(play);
    }
    frame = requestAnimationFrame(play);
  }

  function ensureDialogs() {
    if (editor) return;
    editor = createDialogs();
    get('close-editor').onclick = () => {
      discardParkedConfiguration();
      releaseEditor();
      editor.close();
    };
    get('open-details').onclick = () => {
      const {asset, draft, drafts, onOpenDetails, version} = selected;
      if (viewer) draft.camera = viewer.getCamera?.();
      parkedDraft = {assetId:asset.id, drafts};
      releaseEditor();
      editor.close();
      onOpenDetails(version.id);
    };
    editor.addEventListener('cancel', () => {
      discardParkedConfiguration();
      releaseEditor();
    });
    editor.addEventListener('close', () => {
      if (editor.open) return;
      releaseEditor();
      if (!disposed) onEditorClosed?.();
    });
    get('open-cart').onclick = openCart;
    get('add').onclick = keepConfiguration;
    get('play').onclick = togglePlay;
    get('reset-camera').onclick = () => viewer?.setCamera?.(camera);
    get('play-clip').onchange = () => {
      selected.draft.auditionName = get('play-clip').selectedOptions[0]?.textContent;
      stopsPlayback();
      viewer?.resetAnimation?.();
    };
    get('default-clip').onchange = () => {
      selected.draft.defaultClipKey = get('default-clip').value;
      refreshPreview();
    };
    get('version').onchange = () => loadVersion(selected.asset.versions.find(version => version.id === get('version').value));
    bindTeam();
  }

  function renderMaterialSlots({version, inspected, draft}) {
    const {textureIds, shaderChoices} = draft;
    const slots = new Map(inspected.usedMaterialIndices.map(index => [index, {
      material:inspected.materials[index], channels:new Map(), shaders:[]
    }]));
    const labelCounts = new Map();
    for (const {material} of slots.values()) labelCounts.set(material.label, (labelCounts.get(material.label) || 0) + 1);
    for (const texture of version.textures || []) {
      const channels = slots.get(texture.materialIndex)?.channels;
      const channel = textureChannel(texture);
      if (!channels || !textureChannels.has(channel)) continue;
      if (!channels.has(channel)) channels.set(channel, []);
      channels.get(channel).push(texture);
    }
    for (const shader of version.shaders || []) slots.get(shader.materialIndex)?.shaders.push(shader);
    get('material-note').textContent = slots.size ? '所选材质和贴图将写入导出的 GLB。' : '这个模型未声明可选配的材质槽。';
    get('material-slots').replaceChildren(...Array.from(slots, ([materialIndex, {material, channels, shaders:registered}]) => {
      const fieldset = el('fieldset', undefined, 'workbench-material-slot');
      const slotLabel = labelCounts.get(material.label) > 1 ? `${material.label} · 槽 ${materialIndex + 1}` : material.label;
      const legend = el('legend', slotLabel);
      legend.title = `材质槽 ${materialIndex + 1}`;
      fieldset.append(legend);

      const shaders = new Map([...shaderModes, ...registered]
        .map(choice => [choice.id ? `catalog:${choice.id}` : `builtin:${choice.mode}`, choice]));
      const shaderLabel = el('label', undefined, 'workbench-field workbench-material-field');
      const shaderSelect = el('select');
      shaderSelect.dataset.wb = 'shader';
      shaderSelect.dataset.materialIndex = materialIndex;
      shaderSelect.append(option('', '源 GLB 着色'), ...Array.from(shaders, ([id, choice]) =>
        option(id, choice.unityShaderId ? `${choice.label} · Unity 项目` : choice.label)));
      const activeShader = shaderChoices.get(materialIndex);
      shaderSelect.value = activeShader ? (activeShader.id ? `catalog:${activeShader.id}` : `builtin:${activeShader.mode}`) : '';
      shaderLabel.append(el('span', '着色器'), shaderSelect);
      fieldset.append(shaderLabel);

      const shaderNote = el('p', undefined, 'workbench-note');
      const hasOtherChannels = [...channels.keys()].some(channel => channel !== 'baseColor');
      function showShaderNote(shader) {
        const fallback = shaderModes.find(choice => choice.mode === shader?.mode)?.label;
        const notes = [];
        if (shader?.unityShaderId) notes.push(`目标 Unity 工程需配置着色器绑定。网页使用${fallback}预览。`);
        if (shader?.mode === 'unlit' && hasOtherChannels) notes.push('无光照预览使用底色贴图，其他贴图仍保留在文件中。');
        shaderNote.textContent = notes.join(' ');
      }
      showShaderNote(activeShader);
      shaderSelect.onchange = () => {
        const shader = shaders.get(shaderSelect.value);
        if (shader) shaderChoices.set(materialIndex, {...shader, materialIndex, materialLabel:material.label});
        else shaderChoices.delete(materialIndex);
        showShaderNote(shader);
        refreshPreview();
      };

      for (const [channel, title] of textureChannels) {
        const textures = channels.get(channel);
        if (!textures?.length) continue;
        const key = textureKey({materialIndex, channel});
        const label = el('label', undefined, 'workbench-field workbench-material-field');
        const select = el('select');
        select.dataset.wb = 'texture';
        select.dataset.materialIndex = materialIndex;
        select.dataset.channel = channel;
        select.append(option('', '原贴图'), ...textures.map(texture => option(texture.id, texture.label)));
        select.value = textureIds.get(key) || '';
        select.onchange = () => {
          if (select.value) textureIds.set(key, select.value);
          else textureIds.delete(key);
          refreshPreview();
        };
        label.append(el('span', title), select);
        fieldset.append(label);
      }
      fieldset.append(shaderNote);
      return fieldset;
    }));
  }

  function renderIngredients() {
    const {version, inspected, draft} = selected;
    const {clips, extraIds} = draft;
    renderMaterialSlots(selected);
    const choices = [
      ...(inspected?.clips || []).map(clip => checkOption(clip.label, clips.has(clip.index), checked => {
        if (checked) clips.add(clip.index);
        else clips.delete(clip.index);
        refreshPreview();
      })),
      ...(version.motions || []).map(clip => checkOption(clip.label, extraIds.has(clip.id), checked => {
        if (checked) extraIds.add(clip.id);
        else extraIds.delete(clip.id);
        refreshPreview();
      }))
    ];
    get('clips').replaceChildren(...(choices.length ? choices : [el('p', '无已登记的动画', 'workbench-note')]));
  }

  function renderDefaultClip({draft}, nativeClips, motions) {
    const clips = [
      ...nativeClips.map(clip => ({key:`native:${clip.index}`, label:clip.label})),
      ...motions.map(clip => ({key:`motion:${clip.id}`, label:clip.label}))
    ];
    const remembered = clips.findIndex(clip => clip.key === draft.defaultClipKey);
    const index = clips.length ? Math.max(0, remembered) : undefined;
    draft.defaultClipKey = clips[index]?.key;
    const select = get('default-clip');
    select.replaceChildren(...clips.map(({key, label}) => option(key, label)));
    if (draft.defaultClipKey) select.value = draft.defaultClipKey;
    get('default-clip-row').hidden = clips.length < 2;
    return index;
  }

  async function loadVersion(version, row) {
    if (!version || !selected) return;
    const choice = selected;
    if (viewer && choice.draft) choice.draft.camera = viewer.getCamera?.();
    versionAbort?.abort();
    stopPreview();
    const controller = new AbortController();
    versionAbort = controller;
    let draft = choice.drafts.get(version.id);
    if (!draft) {
      draft = {
        textureIds:new Map(row?.textures.map(texture => [textureKey(texture), texture.id])),
        shaderChoices:new Map(row?.shaders.map(shader => [shader.materialIndex, shader])),
        clips:row ? new Set(row.nativeClips.map(clip => clip.index)) : undefined,
        extraIds:new Set(row?.motions.map(clip => clip.id)),
        defaultClipKey:row?.defaultClipKey,
        pinnedVersion:row?.version
      };
      choice.drafts.set(version.id, draft);
    }
    version = draft.pinnedVersion ?? version;
    Object.assign(choice, {version, draft, model:undefined, inspected:undefined, prepared:undefined});
    get('version').value = version.id;
    get('add').disabled = true;
    get('add-status').textContent = '';
    get('summary').textContent = '';
    get('preview-status').textContent = '正在读取模型…';
    get('play-controls').hidden = true;
    get('reset-camera').disabled = true;
    get('stage').replaceChildren();
    get('material-note').textContent = '';
    get('material-slots').replaceChildren();
    get('clips').replaceChildren();
    get('default-clip-row').hidden = true;
    get('comment').value = '';
    renderTeam();
    try {
      const bytes = await readAsset(version.url, PREVIEW_LIMITS.downloadBytes, controller.signal);
      if (canVerify) await verifyAssetContent(bytes, version, '模型内容与入库记录不一致');
      if (controller.signal.aborted) return;
      const inspected = inspectModel(bytes, {configuration:true});
      choice.model = bytes;
      choice.inspected = inspected;
      draft.clips ??= new Set(inspected.clips.map(clip => clip.index));
      renderIngredients();
      await refreshPreview();
    } catch (error) {
      if (!controller.signal.aborted) get('preview-status').textContent = `无法加载模型：${error.message}`;
    }
  }

  async function refreshPreview() {
    if (viewer && selected?.draft) selected.draft.camera = viewer.getCamera?.();
    stopPreview();
    if (!selected?.model) return;
    get('stage').replaceChildren();
    const choice = selected;
    const controller = new AbortController();
    previewAbort = controller;
    const {version, model, inspected, draft} = choice;
    const {textureIds, shaderChoices, clips, extraIds} = draft;
    const usedMaterials = new Set(inspected.usedMaterialIndices);
    const textures = (version.textures || [])
      .filter(texture => textureIds.get(textureKey(texture)) === texture.id && usedMaterials.has(texture.materialIndex))
      .map(texture => ({...texture, channel:textureChannel(texture), materialLabel:inspected.materials[texture.materialIndex].label}));
    const shaders = inspected.usedMaterialIndices.flatMap(index => shaderChoices.has(index) ? [shaderChoices.get(index)] : []);
    const motions = (version.motions || []).filter(clip => extraIds.has(clip.id));
    const nativeClips = inspected.clips.filter(clip => clips.has(clip.index));
    const defaultClipIndex = renderDefaultClip(choice, nativeClips, motions);
    const row = {asset:choice.asset, version, textures, shaders, motions, nativeClips,
      defaultClipIndex, defaultClipKey:draft.defaultClipKey,
      motionLabels:[...nativeClips.map(clip => clip.label), ...motions.map(clip => clip.label)]};
    choice.prepared = undefined;
    get('add').disabled = true;
    get('add-status').textContent = '';
    get('summary').textContent = summarize(row);
    get('play-controls').hidden = true;
    get('reset-camera').disabled = true;
    get('preview-status').textContent = '正在准备预览…';
    try {
      if (motions.length > MAX_EXTRA_CLIPS) throw Error(`每份配置最多可添加 ${MAX_EXTRA_CLIPS} 个外部动作`);
      const ingredients = await readConfigurationAssets(model, textures, motions, {
        modelUrl:version.url, signal:controller.signal
      });
      if (controller.signal.aborted) return;
      const prepared = bakeConfiguration(model, row, ingredients, true);
      const hasSeparateSource = !sharesPreviewSource(version) ||
        textures.some(texture => !sharesPreviewSource(texture)) || motions.some(clip => !sharesPreviewSource(clip));
      const approvedSources = canVerify
        ? await approveSharedInputs({version, model, textures, motions, ingredients}, controller.signal)
        : undefined;
      if (controller.signal.aborted) return;
      const warnings = [...prepared.warnings];
      try {
        const next = await createViewer(get('stage'), prepared.bytes, {
          signal:controller.signal, animationData:prepared.animationData, camera:draft.camera || camera
        });
        if (controller.signal.aborted) { next.dispose(); return; }
        viewer = next;
        warnings.push(...(viewer.warnings || []));
      } catch (error) {
        if (controller.signal.aborted) return;
        if (describePreviewFailure(error).kind !== 'graphics-unavailable') throw error;
        get('stage').replaceChildren();
        warnings.unshift(canVerify ? '当前浏览器的 WebGL 预览不可用，已校验的配置仍可导出。' : '当前浏览器的 WebGL 预览不可用。');
      }
      if (canVerify) choice.prepared = {
        ...row, approvedSources, defaultClipName:prepared.defaultClipName
      };
      const playable = viewer?.getAnimationClips?.() || [];
      get('play-clip').replaceChildren(...playable.map(clip => option(clip.id, clip.name || clip.id)));
      const audition = playable.find(clip => clip.name === draft.auditionName);
      if (audition) get('play-clip').value = audition.id;
      get('play-controls').hidden = !playable.length;
      get('reset-camera').disabled = !viewer;
      if (hasSeparateSource) warnings.push('网页使用轻量预览，下载使用原分辨率');
      get('preview-status').textContent = [...new Set(warnings)].join('；');
      get('add').disabled = !canVerify || choice.saving === true;
      if (!canVerify) get('add-status').textContent = CONFIGURATION_HASH_UNAVAILABLE;
    } catch (error) {
      if (!controller.signal.aborted) get('preview-status').textContent = `无法预览配置：${error.message}`;
    }
  }

  function openEditor(asset, initialVariant, {row, onOpenDetails} = {}) {
    ensureDialogs();
    const version = asset.versions.find(candidate => candidate.id === initialVariant) || asset.versions[0];
    const drafts = !row && parkedDraft?.assetId === asset.id ? parkedDraft.drafts : new Map();
    discardParkedConfiguration();
    releaseEditor();
    selected = {asset, version, rowId:row?.id, rowRevision:row?.revision, drafts, onOpenDetails};
    editor.querySelector('#workbench-title').textContent = asset.name;
    get('version').replaceChildren(...asset.versions.map(entry => option(entry.id, entry.label)));
    get('open-details').hidden = !onOpenDetails;
    get('tag').value = '';
    get('add').textContent = row ? '保存到清单' : '加入待下载';
    get('open-cart').textContent = `待下载（${cart.count}）`;
    if (!editor.open) editor.showModal();
    editor.querySelector('.workbench-body').scrollTop = 0;
    loadVersion(version, row);
    if (team && snapshot?.mode === 'shared') updateTeam(() => team.load());
  }

  function configure(item, variant, {onOpenDetails} = {}) {
    cartEditAbort?.abort();
    let asset;
    try {
      asset = resolveAsset(item, variant);
    } catch (error) {
      notify(`读取模型配置失败：${error.message}`);
      return false;
    }
    if (!asset?.versions?.length) {
      notify('当前资产无可配置的模型文件');
      return false;
    }
    openEditor(asset, (typeof variant === 'string' ? variant : variant?.id) || asset.activeVersionId, {onOpenDetails});
    return true;
  }

  async function editSaved(id) {
    if (disposed) return;
    cartEditAbort?.abort();
    const controller = new AbortController();
    cartEditAbort = controller;
    try {
      const entry = await cart.find(id);
      controller.signal.throwIfAborted();
      if (!entry) throw Error('清单中已没有这项配置');
      if (!sameCartScope(entry.scope, scope)) {
        if (cart.isInMemory) throw Error('浏览器未能保存清单，请先留在当前页面处理');
        if (!openCartProject) throw Error('无法打开这项配置的来源目录');
        await openCartProject(entry);
        return;
      }
      const row = await cart.resolve(entry, controller.signal);
      controller.signal.throwIfAborted();
      cartEditAbort = undefined;
      cart.close();
      openEditor(row.asset, row.version.id, {row});
    } catch (error) {
      const message = `无法编辑清单：${error.message}`;
      if (!controller.signal.aborted && !cart.report(message)) notify(message);
    } finally {
      if (cartEditAbort === controller) cartEditAbort = undefined;
    }
  }

  async function keepConfiguration() {
    const choice = selected;
    if (!choice?.prepared || choice.saving) return;
    choice.saving = true;
    get('add').disabled = true;
    const {rowId, rowRevision, prepared} = choice;
    try {
      const {warning} = await cart.save({scope, recipe:captureCartRecipe(prepared), id:rowId, revision:rowRevision});
      if (choice !== selected) return;
      choice.rowId = undefined;
      choice.rowRevision = undefined;
      get('add').textContent = '加入待下载';
      get('add-status').textContent = warning || (rowId === undefined ? '已加入清单' : '已更新配置');
    } catch (error) {
      if (choice === selected) get('add-status').textContent = error.message;
    } finally {
      choice.saving = false;
      if (choice === selected) get('add').disabled = !choice.prepared;
    }
  }

  function openCart() {
    if (editor?.open && frame) {
      stopsPlayback();
      viewer?.resetAnimation?.();
    }
    cart.open();
  }

  if (team) updateTeam(() => team.load());
  return {
    configure, openCart, editSaved, tagsFor, discardParkedConfiguration,
    downloadSelected: entries => cart.downloadSelected(scope, entries),
    get count() { return cart.count; },
    get isEditorOpen() { return Boolean(editor?.open); },
    cancelPending() {
      cartEditAbort?.abort();
      cart.cancelPending();
    },
    dispose() {
      disposed = true;
      discardParkedConfiguration();
      releaseEditor();
      cartEditAbort?.abort();
      cart.dispose();
      editor?.remove();
    }
  };
}
