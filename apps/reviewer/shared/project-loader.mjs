import { createJSONBudget, readBoundedJSON } from './json-budget.mjs';
// One bootstrap and resolver for every registered project/dataset.
import {
  createProjectScope, createResourceResolver, getResourceResolver, resolveResourceRoot, validateResourceReference
} from './resource-url.mjs';
import { record, requireField, validateProjectDescriptor, validateProjectStorage, validateCatalogData } from './project-schema.mjs';
export { validateProjectDescriptor, validateProjectStorage, validateCatalogData } from './project-schema.mjs';
function safeConfig(value, base) {
  validateResourceReference(value);
  if (typeof value !== 'string' || /[\\\0-\x20]/.test(value) || value.startsWith('//') || value.split('/').includes('..')) throw Error('Unsafe registered project config');
  const u = new URL(value, base),
    origin = new URL(base).origin;
  if (u.origin !== origin || !['http:', 'https:'].includes(u.protocol) || u.search || u.hash || u.username || u.password) throw Error('项目配置必须位于当前已授权站点');
  return u;
}
export function resolveProjectDirectory(directory, search = '', base = 'http://localhost/') {
  requireField(record(directory) && Array.isArray(directory.projects) && directory.projects.length > 0 && directory.projects.length <= 128, 'project-directory.json.projects', 'required non-empty array');
  if (directory.schema !== undefined) requireField(directory.schema === 'asset-review-project-directory/1', 'project-directory.json.schema', 'unsupported schema');
  const entries = directory.projects,
    ids = new Set();
  for (const p of entries) {
    if (!record(p) || typeof p.id !== 'string' || !p.id || ids.has(p.id)) throw Error('Duplicate/missing registered project identity');
    ids.add(p.id);
    safeConfig(p.config, base);
  }
  const requested = new URLSearchParams(search).get('project') || directory.defaultProject,
    entry = entries.find(p => p.id === requested);
  if (!entry) throw Error('未知资产项目；不会读取未登记的目录');
  return {
    ...entry,
    url: safeConfig(entry.config, base).href
  };
}
function descriptorReader(fetchFile, signal) {
  const budget = createJSONBudget({
    jsonLimits: {
      downloadBytes: 2 * 1024 * 1024,
      decodedBytes: 2 * 1024 * 1024,
      totalDownloadBytes: 16 * 1024 * 1024,
      totalDecodedBytes: 16 * 1024 * 1024
    }
  });
  return async url => {
    const response = await fetchFile(url, {redirect:'error', cache:'no-store', signal});
    if (!response.ok) throw Error(`${url}: 项目配置读取失败`);
    return readBoundedJSON(response, {budget, context:String(url)});
  };
}

export async function loadProject({
  fetchJSON = descriptorReader(globalThis.fetch),
  location = globalThis.location
} = {}) {
  const directoryUrl = new URL('project-directory.json', location.href),
    directory = await fetchJSON(directoryUrl.href),
    entry = resolveProjectDirectory(directory, location.search, location.href);
  const registry = new Map();
  for (const registered of directory.projects) {
    const url = safeConfig(registered.config, location.href).href;
    try {
      const descriptor = validateProjectDescriptor(await fetchJSON(url), registered, url);
      const root = resolveResourceRoot(descriptor.assetRoot, url);
      if (registered.assetRoot !== undefined && resolveResourceRoot(registered.assetRoot, url) !== root) {
        throw Error('descriptor root differs from registered project root');
      }
      registry.set(registered.id, {descriptor, root, entry:{...registered, url}});
    } catch (error) {
      throw Error(`${url}: ${error.message}`);
    }
  }
  validateProjectStorage([...registry.values()].map(project => project.descriptor));

  function forProject(id) {
    const registered = registry.get(id);
    if (!registered) throw Error('清单中的项目已不在当前目录登记表里');
    const {descriptor, root:assetRoot, entry} = registered;
    const config = {
      ...descriptor.config,
      projectId: descriptor.id,
      datasetId: descriptor.datasetId || 'verified',
      assetRoot,
      nativeModuleBase: descriptor.nativeModuleBase || '/entity/',
      dataKind: descriptor.dataKind || 'indexed',
      renderer: descriptor.renderer || {
        kind: 'three',
        module: './viewer-source.mjs'
      },
      origin: new URL(location.href).origin,
      resourceMounts: descriptor.resourceMounts,
      externalOrigins: descriptor.externalOrigins || [],
      registeredProjectRoots: [...registry].filter(([key]) => key !== id).map(([, project]) => project.root)
    };
    config.resourceResolver = createResourceResolver(config);
    return {
      config,
      typeLabels: descriptor.typeLabels || {},
      categoryLabels: descriptor.categoryLabels || {},
      objectNames: descriptor.objectNames || {},
      defaultProfiles: descriptor.defaultProfiles || [],
      directory,
      directoryUrl:directoryUrl.href,
      entry,
      descriptor,
      forProject
    };
  }
  return forProject(entry.id);
}
export function assetURL(config, path) {
  return getResourceResolver(config).resolve(path);
}

export async function verifyRegisteredProject(project, {fetchFile, signal}) {
  const read = descriptorReader(fetchFile, signal);
  const currentDirectory = await read(project.directoryUrl);
  const search = new URLSearchParams({project:project.entry.id});
  const current = resolveProjectDirectory(currentDirectory, search, project.directoryUrl);
  const routes = directory => JSON.stringify(directory.projects.map(({id, config, assetRoot}) =>
    [id, config, assetRoot]).sort(([a], [b]) => a.localeCompare(b)));
  if (current.url !== project.entry.url || routes(currentDirectory) !== routes(project.directory)) {
    throw Error('项目登记已变更，请刷新页面后重新检查');
  }
  const descriptor = validateProjectDescriptor(await read(current.url), current, current.url);
  if (descriptor.datasetId !== project.config.datasetId) throw Error('清单中的数据集已更换，请从当前目录重新选配');
  if (descriptor.dataKind !== project.config.dataKind ||
      resolveResourceRoot(descriptor.assetRoot, current.url) !== project.config.assetRoot ||
      JSON.stringify(descriptor.resourceMounts) !== JSON.stringify(project.descriptor.resourceMounts) ||
      JSON.stringify(descriptor.externalOrigins) !== JSON.stringify(project.descriptor.externalOrigins)) {
    throw Error('项目资源范围已变更，请刷新页面后重新检查');
  }
  signal?.throwIfAborted();
}

export function createProjectJSONReader(config, {
  resolver = getResourceResolver(config), scope = createProjectScope(resolver), fetchFile = globalThis.fetch
} = {}) {
  const budget = createJSONBudget(config);
  return (url, required = true, options = {}) => scope.run(async signal => {
    const resolved = new URL(resolver.resolve(url));
    const key = resolved.hash.slice(1);
    resolved.hash = '';
    const path = resolved.href;
    const response = await fetchFile(path, {...options, signal, redirect:'error'});
    if (!response.ok) {
      if (!required) return null;
      throw Error(`${path} 读取失败 (${response.status})`);
    }
    const data = await readBoundedJSON(response, {budget, context:path, gzip:resolved.pathname.endsWith('.gz')});
    signal.throwIfAborted();
    if (!key) return data;
    const record = data.records?.[decodeURIComponent(key)];
    if (!record && required) throw Error('索引分片缺少对应源记录');
    return record || null;
  }, {signal:options.signal});
}
export async function loadProjectData(project, readJSON) {
  if (project.config.dataKind !== 'indexed') throw Error('Portable reviewer supports indexed data only');
  const module = await import('../adapters/indexed-data.mjs');
  return validateCatalogData(await (module.loadData || module.loadEntityData)({
    readJSON,
    config: project.config,
    baseUrl: project.config.assetRoot
  }), project.config.projectId);
}
export function objectCategory(record) {
  return record.objectCategory || record.category || 'other';
}
