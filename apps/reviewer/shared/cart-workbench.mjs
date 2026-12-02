import {MAX_ZIP_BYTES, MAX_ZIP_FILES} from './asset-package.mjs';
import {resolveCartRecipe} from './cart-recipe.mjs';
import {createDownloadCart} from './download-cart.mjs';
import {
  CONFIGURATION_HASH_UNAVAILABLE, hasConfigurationHashes, MAX_ARCHIVE_MODEL_BYTES,
  prepareDefaultExportRow, prepareExportRow
} from './configuration-export.mjs';
import {createUnityBundle} from './unity-bundle.mjs';

// Each model contributes a GLB and an import marker; the ZIP also holds a manifest and README.
const MAX_ARCHIVE_MODELS = Math.floor((MAX_ZIP_FILES - 2) / 2);

function element(tag, content, className) {
  const node = document.createElement(tag);
  if (content) node.textContent = content;
  if (className) node.className = className;
  return node;
}

function action(label, key, handler) {
  const button = element('button', label, 'light-btn');
  button.type = 'button';
  button.dataset.cartAction = key;
  button.onclick = handler;
  return button;
}

function createCartDialog() {
  const dialog = element('dialog', '', 'download-workbench download-workbench-cart');
  dialog.setAttribute('aria-labelledby', 'workbench-cart-title');
  dialog.innerHTML = `
    <div class="workbench-shell">
      <header class="workbench-heading"><h2 id="workbench-cart-title" data-cart="title">待下载清单</h2>
        <button class="light-btn" type="button" data-cart="close">关闭</button></header>
      <p class="workbench-cart-warning" data-cart="warning" role="status" hidden></p>
      <div class="workbench-cart-rows" data-cart="rows"></div>
      <footer class="workbench-footer">
        <p class="workbench-note" data-cart="status" role="status"></p>
        <div class="workbench-cart-actions">
          <button class="light-btn" type="button" data-cart="check">检查清单</button>
          <button class="light-btn" type="button" data-cart="retry" hidden>重试失败项</button>
          <button class="primary-btn" type="button" data-cart="download">下载可用项</button>
        </div>
      </footer>
    </div>`;
  document.body.append(dialog);
  return dialog;
}

export function mountWorkbenchCart({namespace, resolveAsset, onEdit, onCount, onClose, describe, projectLabel, notify}) {
  const store = createDownloadCart(namespace);
  const checks = new Map();
  const canVerify = hasConfigurationHashes();
  let rows = [];
  let warning = '';
  let loaded = false;
  let disposed = false;
  let dialog;
  let selection;
  let operation;
  let message = '';

  const get = key => dialog?.querySelector(`[data-cart="${key}"]`);
  const checkFor = row => checks.get(row.id)?.revision === row.revision ? checks.get(row.id) : undefined;
  const isCurrent = row => rows.some(candidate => candidate.id === row.id && candidate.revision === row.revision);

  function renderRow(row) {
    const item = element('article', '', 'workbench-cart-row');
    item.dataset.cartRow = row.id;
    const description = element('div');
    const status = checkFor(row);
    const label = status?.kind === 'ready' ? `可下载 · ${(status.bytes / (1024 * 1024)).toFixed(2)} MiB` :
      status?.kind === 'failed' ? `检查失败：${status.message}` : '待检查';
    description.append(element('h3', row.recipe.assetLabel),
      element('p', `${projectLabel?.(row.scope) || row.scope.projectId} / ${describe(row)}`, 'workbench-note'),
      element('p', label, `workbench-cart-result${status ? ` ${status.kind}` : ''}`));
    const actions = element('div', '', 'workbench-cart-row-actions');
    const download = action('单项下载', 'download', () => run([row], {download:true}));
    download.disabled = !canVerify;
    actions.append(action('编辑', 'edit', () => onEdit(row.id)),
      download,
      action('移除', 'remove', async () => {
        try { await store.update({id:row.id, revision:row.revision}); }
        catch (error) { message = error.message; render(); }
      }));
    if (operation) for (const button of actions.children) button.disabled = true;
    item.append(description, actions);
    return item;
  }

  function renderSelectedRow(entry) {
    const item = element('article', '', 'workbench-cart-row');
    const status = selection.results.get(entry.id);
    const text = status?.kind === 'downloaded' ? '已打包' : status?.kind === 'ready' ? '待打包' :
      status?.kind === 'failed' ? `检查失败：${status.message}` : '待检查';
    const description = element('div');
    description.append(element('h3', entry.name),
      element('p', text, `workbench-cart-result${status ? ` ${status.kind}` : ''}`));
    item.append(description);
    return item;
  }

  function pendingSelectedEntries() {
    return selection.entries.filter(entry => {
      const kind = selection.results.get(entry.id)?.kind;
      return kind !== 'downloaded' && kind !== 'failed';
    });
  }

  function render(rebuildRows = true) {
    if (disposed || !dialog) return;
    if (rebuildRows) {
      const active = document.activeElement;
      const focusedRow = active?.closest('[data-cart-row]')?.dataset.cartRow;
      const focusedAction = active?.dataset?.cartAction;
      const nodes = selection ? selection.entries.map(renderSelectedRow) : rows.map(renderRow);
      get('rows').replaceChildren(...nodes);
      if (!selection && focusedRow && focusedAction) {
        nodes.find(node => node.dataset.cartRow === focusedRow)
          ?.querySelector(`[data-cart-action="${focusedAction}"]`)?.focus({preventScroll:true});
      }
    }
    const usable = selection ? pendingSelectedEntries().length : rows.filter(row => checkFor(row)?.kind === 'ready').length;
    const failed = selection ? [...selection.results.values()].filter(status => status.kind === 'failed').length :
      rows.filter(row => checkFor(row)?.kind === 'failed').length;
    const notice = [selection ? '' : warning, canVerify ? '' : CONFIGURATION_HASH_UNAVAILABLE].filter(Boolean).join(' ');
    get('title').textContent = selection ? '下载已选' : '待下载清单';
    get('warning').hidden = !notice;
    get('warning').textContent = notice;
    get('status').textContent = message || (selection ? `${selection.entries.length} 项，使用默认版本` :
      !loaded ? '正在读取清单…' : rows.length ? `${rows.length} 项配置，${usable} 项可下载，${failed} 项检查失败` : '清单为空');
    get('check').hidden = Boolean(selection);
    get('check').disabled = !canVerify || !rows.length || Boolean(operation);
    get('retry').hidden = !failed;
    get('retry').disabled = !canVerify || Boolean(operation);
    get('download').hidden = Boolean(selection && !usable);
    get('download').textContent = selection ? `下载剩余（${usable}）` : '下载可用项';
    get('download').disabled = !canVerify || !usable || Boolean(operation);
  }

  store.subscribe(snapshot => {
    const revisions = new Map(snapshot.rows.map(row => [row.id, row.revision]));
    for (const [id, status] of checks) if (revisions.get(id) !== status.revision) checks.delete(id);
    rows = snapshot.rows;
    warning = snapshot.warning;
    onCount(rows.length);
    if (!selection) render();
  });

  function refresh() {
    return store.refresh().finally(() => { loaded = true; render(); });
  }

  async function resolve(entry, signal) {
    const asset = await resolveAsset(entry.scope, entry.recipe.assetId, signal);
    signal.throwIfAborted();
    return resolveCartRecipe(entry, asset);
  }

  function saveArchive(archive) {
    const url = URL.createObjectURL(new Blob([archive], {type:'application/zip'}));
    const link = element('a');
    link.href = url;
    link.download = 'unity-assets.zip';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function prepareEntry(entry, signal, download, batch) {
    if (batch) {
      const asset = await resolveAsset(batch.scope, entry.id, signal);
      signal.throwIfAborted();
      return prepareDefaultExportRow(asset, batch.scope, {signal});
    }
    const row = await resolve(entry, signal);
    const checkedModelSha256 = download ? checkFor(entry)?.sha256 : undefined;
    return prepareExportRow(row, {signal, checkedModelSha256});
  }

  async function run(entries, {download = false, batch} = {}) {
    if (disposed || !canVerify || !entries.length || operation && !operation.signal.aborted) return;
    const startedWithStorage = !warning;
    const controller = new AbortController();
    const {signal} = controller;
    operation = controller;
    const entryIsCurrent = batch ? () => selection === batch : isCurrent;
    const results = batch?.results ?? checks;
    const packed = [];
    let modelBytes = 0;
    let archiveBytes = 0;
    let ready = 0;
    let failed = 0;
    let overflow = 0;
    try {
      for (const [index, entry] of entries.entries()) {
        if (signal.aborted) return;
        if (!entryIsCurrent(entry)) continue;
        if (packed.length >= MAX_ARCHIVE_MODELS) {
          overflow += entries.length - index;
          break;
        }
        message = `${download ? '组装' : '检查'} ${index + 1}/${entries.length} · ${batch ? entry.name : entry.recipe.assetLabel}`;
        render(!batch);
        try {
          const prepared = await prepareEntry(entry, signal, download, batch);
          if (signal.aborted) return;
          if (!entryIsCurrent(entry)) continue;
          const bytes = prepared.bytes.byteLength;
          results.set(entry.id, {revision:entry.revision, kind:'ready', bytes, sha256:prepared.modelSha256});
          ready++;
          if (!download) continue;
          if (bytes + modelBytes > MAX_ARCHIVE_MODEL_BYTES || prepared.archiveByteLength + archiveBytes > MAX_ZIP_BYTES) {
            overflow++;
            continue;
          }
          modelBytes += bytes;
          archiveBytes += prepared.archiveByteLength;
          packed.push({entry, prepared});
        } catch (error) {
          if (signal.aborted) return;
          if (!entryIsCurrent(entry)) continue;
          failed++;
          results.set(entry.id, {revision:entry.revision, kind:'failed', message:error.message});
        }
      }
      if (!download) {
        message = `检查完成，${ready} 项可下载，${failed} 项失败`;
        return;
      }
      const current = packed.filter(({entry}) => entryIsCurrent(entry));
      if (current.length) {
        const archive = await createUnityBundle(current.map(({prepared}) => prepared));
        if (!batch) {
          await refresh();
          if (signal.aborted) return;
          if (startedWithStorage && warning) {
            message = '无法确认清单的最新状态，请重新打开清单后再下载';
            return;
          }
        }
        if (signal.aborted) return;
        if (current.some(({entry}) => !entryIsCurrent(entry))) {
          message = '清单在打包期间已更新，请再次下载';
          return;
        }
        saveArchive(archive);
        if (batch) for (const {entry} of current) results.set(entry.id, {kind:'downloaded'});
      }
      const segments = [current.length ? `已下载 ${current.length} 项` : '没有可下载的配置'];
      if (failed) segments.push(`${failed} 项失败`);
      if (overflow) segments.push(`${overflow} 项超过单包容量，${batch ? '可下载剩余项' : '可单项下载'}`);
      if (current.length !== packed.length) segments.push('已略过打包期间变更的配置');
      message = segments.join('，');
    } catch (error) {
      if (!signal.aborted) message = `打包失败：${error.message}`;
    } finally {
      if (operation === controller) {
        if (signal.aborted) message = '';
        operation = undefined;
        render();
      }
    }
  }

  function close() {
    operation?.abort();
    if (dialog?.open) {
      dialog.close();
      onClose?.();
    }
  }

  function showDialog() {
    if (!dialog) {
      dialog = createCartDialog();
      get('close').onclick = close;
      dialog.addEventListener('cancel', () => { operation?.abort(); onClose?.(); });
      get('check').onclick = () => run(rows);
      get('retry').onclick = () => selection
        ? run(selection.entries.filter(entry => selection.results.get(entry.id)?.kind === 'failed'), {download:true, batch:selection})
        : run(rows.filter(row => checkFor(row)?.kind === 'failed'));
      get('download').onclick = () => selection ? run(pendingSelectedEntries(), {download:true, batch:selection}) :
        run(rows.filter(row => checkFor(row)?.kind === 'ready'), {download:true});
    }
    render();
    if (!dialog.open) dialog.showModal();
  }

  function open() {
    if (disposed) return;
    if (selection) {
      operation?.abort();
      selection = undefined;
      message = '';
    }
    showDialog();
    refresh().catch(error => notify(`读取清单失败：${error.message}`));
  }

  function downloadSelected(scope, entries) {
    if (disposed || !entries.length || operation && !operation.signal.aborted) return;
    selection = {scope:{...scope}, entries:entries.map(({id, name}) => ({id, name})), results:new Map()};
    message = '';
    showDialog();
    return run(selection.entries, {download:true, batch:selection});
  }

  refresh().catch(error => notify(`读取清单失败：${error.message}`));

  return {
    get count() { return rows.length; },
    get isInMemory() { return Boolean(warning); },
    open, close, resolve, downloadSelected,
    cancelPending: () => operation?.abort(),
    report(value) {
      if (!dialog?.open) return false;
      message = value;
      render();
      return true;
    },
    find: async id => (await refresh()).rows.find(row => row.id === id),
    save: intent => store.update(intent),
    dispose() {
      disposed = true;
      operation?.abort();
      store.dispose();
      dialog?.remove();
    }
  };
}
