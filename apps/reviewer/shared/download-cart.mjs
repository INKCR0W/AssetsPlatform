import {isCartEntry, sameCartScope} from './cart-recipe.mjs';

const DATABASE = 'assets-platform-download-cart';
const STORE = 'carts';
const MAX_ITEMS = 32;
const MAX_METADATA_CHARS = 2 * 1024 * 1024;

class CartIntentError extends Error {}

function readRows(value) {
  if (value === undefined) return [];
  if (value?.schema !== 1 || !Array.isArray(value.rows) || value.rows.length > MAX_ITEMS ||
      !Array.from(value.rows).every(isCartEntry) || new Set(value.rows.map(row => row.id)).size !== value.rows.length ||
      JSON.stringify(value.rows).length > MAX_METADATA_CHARS) throw Error('浏览器中已有的清单数据无法读取，原记录已保留');
  return value.rows;
}

function applyIntent(rows, {id, revision, scope, recipe}, makeId) {
  if (id === undefined && rows.length >= MAX_ITEMS) throw new CartIntentError(`清单最多可放 ${MAX_ITEMS} 项配置`);
  const previous = id === undefined ? undefined : rows.find(row => row.id === id);
  if (id !== undefined && (!previous || previous.revision !== revision || (recipe && !sameCartScope(previous.scope, scope)))) {
    throw new CartIntentError('该项清单已在其他标签页更新，请重新打开');
  }
  if (!recipe) return rows.filter(row => row.id !== id);
  const next = {id:previous?.id ?? makeId(), revision:(previous?.revision ?? 0) + 1, scope, recipe};
  if (!isCartEntry(next)) throw new CartIntentError('选配信息无法保存，请检查模型和资源标识');
  const updated = previous ? rows.map(row => row.id === next.id ? next : row) : [...rows, next];
  if (JSON.stringify(updated).length > MAX_METADATA_CHARS) throw new CartIntentError('清单中保存的选项过多，请分批下载');
  return updated;
}

function openDatabase(api) {
  return new Promise((resolve, reject) => {
    const request = api.open(DATABASE, 1);
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(Error('该浏览器清单正在其他页面升级'));
    };
    request.onerror = () => reject(Error('无法打开浏览器清单', {cause:request.error}));
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      if (blocked) database.close();
      else resolve(database);
    };
  });
}

function transact(database, namespace, update) {
  return new Promise((resolve, reject) => {
    const transaction = update ? database.transaction(STORE, 'readwrite', {durability:'strict'}) :
      database.transaction(STORE);
    const store = transaction.objectStore(STORE);
    const request = store.get(namespace);
    let rows;
    let failure;
    request.onsuccess = () => {
      try {
        rows = readRows(request.result);
        if (update) {
          rows = update(rows);
          store.put({schema:1, rows}, namespace);
        }
      } catch (error) {
        failure = error;
        transaction.abort();
      }
    };
    transaction.onabort = () => reject(failure ?? Error('浏览器清单事务失败', {cause:transaction.error}));
    transaction.oncomplete = () => resolve(rows);
  });
}

export function createDownloadCart(namespace, {
  getIndexedDB = () => globalThis.indexedDB,
  makeId = () => globalThis.crypto.randomUUID(),
  events = globalThis.window,
  makeChannel = typeof globalThis.window?.BroadcastChannel === 'function'
    ? () => new globalThis.window.BroadcastChannel(DATABASE) : undefined
} = {}) {
  let rows = [];
  let warning = '';
  let database;
  let connected = false;
  let disposed = false;
  let queue = Promise.resolve();
  let channel;
  const listeners = new Set();

  function snapshot() {
    return {rows, warning};
  }

  function publish() {
    if (disposed) return;
    for (const listener of listeners) listener(snapshot());
  }

  function useMemory(error) {
    database?.close();
    database = undefined;
    warning = `${error.message}。本次变更只在当前页面保留。`;
  }

  async function connect() {
    if (connected || disposed) return;
    connected = true;
    try {
      const api = getIndexedDB();
      if (!api) throw Error('浏览器清单存储不可用');
      database = await openDatabase(api);
      if (disposed) database.close();
    } catch (error) {
      useMemory(error);
    }
  }

  function serialize(task) {
    const next = queue.then(task);
    queue = next.catch(() => {});
    return next;
  }

  function refresh() {
    return serialize(async () => {
      await connect();
      if (database && !disposed) {
        try { rows = await transact(database, namespace); }
        catch (error) { useMemory(error); }
      }
      publish();
      return snapshot();
    });
  }

  function update(intent) {
    return serialize(async () => {
      await connect();
      if (disposed) throw Error('清单页面已关闭');
      const apply = current => applyIntent(current, intent, makeId);
      let persisted = false;
      if (database) {
        try {
          rows = await transact(database, namespace, apply);
          persisted = true;
        } catch (error) {
          if (error instanceof CartIntentError) {
            try { rows = await transact(database, namespace); }
            catch (readError) { useMemory(readError); }
            publish();
            throw error;
          }
          useMemory(error);
        }
      }
      if (!persisted) rows = apply(rows);
      if (persisted && !disposed && channel) {
        try { channel.postMessage({namespace}); }
        catch (error) { console.warn('其他页面的清单将在打开时更新', error); }
      }
      publish();
      return snapshot();
    });
  }

  const refreshFromEvent = () => { refresh().catch(error => console.error('下载清单刷新失败', error)); };
  try {
    channel = makeChannel?.();
    if (channel) channel.onmessage = event => {
      if (event.data?.namespace === namespace && database) refreshFromEvent();
    };
  } catch (error) {
    console.warn('下载清单的跨页面刷新不可用', error);
  }
  events?.addEventListener('focus', refreshFromEvent);
  events?.addEventListener('pageshow', refreshFromEvent);

  return {
    refresh, update,
    subscribe(listener) {
      listeners.add(listener);
      listener(snapshot());
    },
    dispose() {
      disposed = true;
      listeners.clear();
      events?.removeEventListener('focus', refreshFromEvent);
      events?.removeEventListener('pageshow', refreshFromEvent);
      channel?.close();
      database?.close();
    }
  };
}
