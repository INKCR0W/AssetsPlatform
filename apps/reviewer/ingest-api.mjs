import {createHash, randomUUID} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat, mkdir, open, readFile, readdir, realpath, rename, unlink} from 'node:fs/promises';
import path from 'node:path';
import {readAssetShards} from './adapters/indexed-data.mjs';
import {conflictingVersionLabels, IngestValidationError, inspectIngestFile, prepareIngestPublication, validateIngestPlan} from './ingest-publication.mjs';
import {likelyNonBaseMap, suggestIngestBindings} from './ingest-suggestions.mjs';
import {inspectModel, PORTABLE_SHADER_MODES, TEXTURE_CHANNELS, UNITY_SHADER_ID_PATTERN} from './shared/asset-package.mjs';
import {appendModelVariants, resolveDownloadAsset} from './shared/download-catalog.mjs';
import {createJSONBudget, readBoundedJSON} from './shared/json-budget.mjs';
import {createResourceResolver, resolveResourceRoot, validateResourceReference} from './shared/resource-url.mjs';
import {normalizeAssetTag, teamLimits} from './shared/team-client.mjs';

const prefix = '/api/v1/ingest-batches';
const localOrigin = 'http://assets.ingestion.local';
const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value);
const safeDataset = value => typeof value === 'string' && value.length <= 240 && value.trim() === value && value &&
  !/[\u0000-\u001f\u007f]/u.test(value);
const safeRoot = value => typeof value === 'string' && /^\/(?:[A-Za-z0-9._-]+\/)*$/.test(value) &&
  !value.split('/').some(part => part.startsWith('.'));
const blobPattern = /^[0-9a-f]{64}\.(?:glb|png|jpg)$/;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const scope = (projectId, datasetId) => JSON.stringify([projectId, datasetId]);
const mediaTypes = {glb:'model/gltf-binary', png:'image/png', jpg:'image/jpeg'};
const sources = new Set(['', 'original', 'purchased', 'reference', 'other']);
const MiB = 1024 * 1024;
const limits = {fileBytes:64*MiB, imageBytes:32*MiB, batchBytes:192*MiB, storedBytes:2*1024*MiB,
  bodyBytes:256*1024, stateBytes:16*MiB, batches:256, files:48, simultaneousUploads:4};
const draftLimits = {files:limits.files, versions:20, bindings:80, shadersPerVersion:32};

class IngestRequestError extends Error {
  constructor(status, code, message, headers) {
    super(message);
    Object.assign(this, {status, code, headers});
  }
}

function requireRequest(ok, status, code, message, headers) {
  if (!ok) throw new IngestRequestError(status, code, message, headers);
}

function sendJSON(response, status, data, headers) {
  if (response.destroyed) return;
  response.writeHead(status, {
    'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff', ...headers
  });
  response.end(JSON.stringify(data));
}

function contained(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..'+path.sep);
}

async function regularInfo(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink()) throw Error('Ingestion storage requires regular files');
  return info;
}

async function readBoundedFile(file, limit) {
  const info = await regularInfo(file);
  if (info.size > limit) throw Error('Ingestion storage file exceeds its limit');
  const bytes = await readFile(file);
  if (bytes.length !== info.size) throw Error('Ingestion storage file changed during read');
  return bytes;
}

async function readDiskJSON(file, limit) {
  const bytes = await readBoundedFile(file, limit);
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
}

function registeredURL(value, base) {
  if (typeof value !== 'string' || !value || value.startsWith('//') || /[\\%:\u0000-\u0020\u007f]/u.test(value) ||
      value.split('/').includes('..')) throw Error('Invalid registered project resource path');
  const url = new URL(value, base);
  if (url.origin !== localOrigin || url.search || url.hash) throw Error('Invalid registered project resource URL');
  return url;
}

function catalogueDescriptorURL(value) {
  const url = new URL(validateResourceReference(value),localOrigin+'/');
  if (url.origin !== localOrigin || url.search || url.hash || url.username || url.password) {
    throw Error('Invalid registered project resource URL');
  }
  return url;
}

async function readProjectDescriptor(root, descriptorURL) {
  const descriptorFile=await realpath(path.resolve(root,'.'+decodeURIComponent(descriptorURL.pathname)));
  if (!contained(root,descriptorFile)) throw Error('Ingestion project descriptor escapes the served directory');
  return readDiskJSON(descriptorFile,2*MiB);
}

function catalogueResolvers(root, registered, projects) {
  let pendingRoots;
  const resolvers=new Map();
  async function registeredRoots() {
    const roots=[];
    for (const entry of registered.values()) {
      const enabled=projects.get(entry.id);
      if (enabled) {
        roots.push(enabled.assetRoot);
        continue;
      }
      const descriptorURL=catalogueDescriptorURL(entry.config);
      const descriptor=await readProjectDescriptor(root,descriptorURL);
      const assetRoot=resolveResourceRoot(descriptor.assetRoot,descriptorURL);
      if (descriptor.id!==entry.id || new URL(assetRoot).origin!==localOrigin ||
          entry.assetRoot!==undefined && resolveResourceRoot(entry.assetRoot,descriptorURL)!==assetRoot) {
        throw Error('Ingestion catalogue project root does not match the directory');
      }
      roots.push(assetRoot);
    }
    return roots;
  }
  return async project => {
    if (resolvers.has(project.projectId)) return resolvers.get(project.projectId);
    pendingRoots ??= registeredRoots().catch(error=>{pendingRoots=undefined;throw error;});
    const registeredProjectRoots=await pendingRoots;
    const resolver=createResourceResolver({origin:localOrigin,assetRoot:project.assetRoot,
      resourceMounts:project.resourceMounts,registeredProjectRoots});
    resolvers.set(project.projectId,resolver);
    return resolver;
  };
}

async function canonicalStatePath(statePath) {
  let ancestor = path.dirname(statePath);
  while (true) {
    try {
      const resolved = await realpath(ancestor);
      return path.join(resolved,path.relative(ancestor,statePath));
    } catch (error) {
      const parent = path.dirname(ancestor);
      if (error.code !== 'ENOENT' || parent === ancestor) throw error;
      ancestor = parent;
    }
  }
}

async function prepareStateDirectory(statePath, root, configFile, createStateDirectory) {
  const stateDir = await canonicalStatePath(path.resolve(statePath));
  if (contained(root,stateDir) || contained(stateDir,root) || (configFile && contained(stateDir,configFile))) {
    throw Error('Ingestion state directory must be separate from files being served and the configuration');
  }
  if (createStateDirectory) await mkdir(stateDir,{recursive:true,mode:0o700});
  const info = await lstat(stateDir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('Ingestion state directory cannot be an alias');
  return stateDir;
}

export async function resolveIngestConfiguration({configFile, staticRoot, defaultStateDir, createStateDirectory = true}) {
  const root = await realpath(staticRoot);
  const file = configFile && await realpath(configFile);
  if (file && contained(root,file)) throw Error('Ingestion configuration must be outside the served directory');
  const config = file ? await readDiskJSON(file,limits.bodyBytes) : null;
  if (file && (!config || typeof config.stateDir !== 'string' || !config.stateDir || !Array.isArray(config.projects) ||
      !config.projects.length || config.projects.length > 64)) throw Error('Invalid ingestion configuration');
  const statePath = file ? path.resolve(path.dirname(file),config.stateDir) : defaultStateDir;
  if (typeof statePath !== 'string' || !statePath) throw Error('An ingestion state directory is required');

  const directory = await readDiskJSON(path.join(root,'project-directory.json'),2*MiB);
  const registered = new Map((directory.projects || []).map(entry=>[entry.id,entry]));
  const projects = new Map(), assetsRoots = new Map();
  const declarations = config?.projects || [...registered.keys()].map(projectId=>({projectId}));
  async function addProject(entry) {
    const projectId = entry?.projectId;
    if (!(config ? id(projectId) : safeDataset(projectId)) || projects.has(projectId)) {
      throw Error('Invalid ingestion project declaration');
    }
    const registration = registered.get(projectId);
    const descriptorURL = registeredURL(registration?.config,localOrigin+'/');
    const descriptor = await readProjectDescriptor(root,descriptorURL);
    if (!config && descriptor.dataKind !== 'indexed') return;
    const descriptorRoot = registeredURL(descriptor.assetRoot,descriptorURL).pathname;
    const datasetId = config ? entry.datasetId : descriptor.datasetId;
    const assetRoot = config ? entry.assetRoot : descriptorRoot;
    if (!safeDataset(datasetId) || !safeRoot(assetRoot)) {
      throw Error('Invalid ingestion project declaration');
    }
    if (descriptor.id !== projectId || descriptor.datasetId !== datasetId ||
        descriptor.dataKind !== 'indexed' || descriptorRoot !== assetRoot ||
        (registration.assetRoot !== undefined && registeredURL(registration.assetRoot,descriptorURL).pathname !== descriptorRoot)) {
      throw Error('Ingestion project must match its indexed descriptor and dataset');
    }
    const assetDirectory=await realpath(path.join(root,assetRoot.slice(1)));
    if (!contained(root,assetDirectory)) {
      throw Error('Ingestion project asset root escapes the served directory');
    }
    if (assetsRoots.has(assetRoot)) {
      if (!config) projects.delete(assetsRoots.get(assetRoot));
      throw Error('Ingestion projects must have distinct asset roots');
    }
    assetsRoots.set(assetRoot,projectId);
    projects.set(projectId,{projectId,datasetId,assetRoot,key:scope(projectId,datasetId),
      assetDirectory,objectNames:descriptor.objectNames,resourceMounts:descriptor.resourceMounts,
      jsonLimits:descriptor.config?.jsonLimits,
      overlayPath:assetRoot+'assets/ingested/'});
  }
  for (const entry of declarations) {
    try {
      await addProject(entry);
    } catch (error) {
      if (config) throw error;
      console.warn('Skipping automatic ingestion for project',JSON.stringify(entry.projectId),error.message);
    }
  }
  const stateDir = await prepareStateDirectory(statePath,root,file,createStateDirectory);
  return {stateDir,projects,catalogueResolver:catalogueResolvers(root,registered,projects)};
}

async function atomicWrite(file, bytes) {
  const temporary = path.join(path.dirname(file),'.'+randomUUID()+'.tmp');
  try {
    const handle = await open(temporary,'wx',0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temporary,file);
  } catch (error) {
    await unlink(temporary).catch(cleanup => {
      if (cleanup.code !== 'ENOENT') console.error('Ingestion temporary file cleanup failed:',cleanup.code);
    });
    throw error;
  }
}

async function openStore(stateDir) {
  const blobDir = path.join(stateDir,'blobs');
  await mkdir(blobDir,{mode:0o700}).catch(error=>{if(error.code !== 'EEXIST')throw error;});
  const directory = await lstat(blobDir);
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw Error('Invalid ingestion blob directory');
  const stateFile = path.join(stateDir,'state.json');
  let state = {schema:1,batches:[],publications:[]};
  let restored = false;
  try {
    state = await readDiskJSON(stateFile,limits.stateBytes);
    restored = true;
  }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (state?.schema !== 1 || !Array.isArray(state.batches) ||
      state.batches.filter(batch=>!batch?.published).length > limits.batches || !Array.isArray(state.publications)) {
    throw Error('Invalid ingestion state');
  }
  const blobs = new Map();
  let storedBytes = 0;
  for (const name of await readdir(blobDir)) {
    if (!blobPattern.test(name)) continue;
    const size = (await regularInfo(path.join(blobDir,name))).size;
    if (size > limits.fileBytes) throw Error('Invalid ingestion blob size');
    blobs.set(name,size);
    storedBytes += size;
  }
  const readers = new Map();
  const garbage = new Set(restored ? blobs.keys() : []);

  function trackFiles(files) {
    for (const file of files) {
      garbage.add(file.original);
      if (file.preview) garbage.add(file.preview.filename);
    }
  }

  async function collectGarbage() {
    if (!garbage.size) return;
    const referenced = new Set(state.publications.flatMap(record => record.blobs));
    for (const batch of state.batches) {
      for (const file of batch.files) {
        referenced.add(file.original);
        if (file.preview) referenced.add(file.preview.filename);
      }
    }
    for (const filename of garbage) {
      if (referenced.has(filename) || !blobs.has(filename)) {
        garbage.delete(filename);
        continue;
      }
      if (readers.has(filename)) continue;
      try { await unlink(path.join(blobDir,filename)); }
      catch (error) {
        if (error.code !== 'ENOENT') {
          console.error('Ingestion blob cleanup failed:',error.code);
          continue;
        }
      }
      storedBytes -= blobs.get(filename);
      blobs.delete(filename);
      garbage.delete(filename);
    }
  }

  await collectGarbage();
  let pending = Promise.resolve();
  function mutate(work) {
    const next = pending.then(async () => {
      try { return await work(); }
      finally { await collectGarbage(); }
    });
    pending = next.catch(()=>{});
    return next;
  }

  function pin(filename) {
    readers.set(filename,(readers.get(filename) || 0) + 1);
    return () => {
      const remaining = readers.get(filename) - 1;
      if (remaining) readers.set(filename,remaining);
      else {
        readers.delete(filename);
        if (garbage.has(filename)) {
          mutate(()=>{}).catch(error => console.error('Ingestion blob cleanup failed:',error.code || error.name));
        }
      }
    };
  }

  return {
    get state() { return state; },
    mutate,
    trackFiles,
    async save(next) {
      const serialized = Buffer.from(JSON.stringify(next));
      requireRequest(serialized.length <= limits.stateBytes,409,'STATE_LIMIT','入库记录已达容量上限。');
      await atomicWrite(stateFile,serialized);
      state = next;
    },
    async saveBlob(bytes, sha, extension) {
      const filename = sha+'.'+extension;
      if (!blobPattern.test(filename) || bytes.length > limits.fileBytes || digest(bytes) !== sha) {
        throw Error('Invalid ingestion blob');
      }
      if (!blobs.has(filename)) {
        requireRequest(storedBytes+bytes.length <= limits.storedBytes,409,'STORAGE_LIMIT','入库文件已达存储上限。');
        await atomicWrite(path.join(blobDir,filename),bytes);
        blobs.set(filename,bytes.length);
        storedBytes += bytes.length;
        garbage.add(filename);
      }
      return filename;
    },
    async loadBlob(filename) {
      if (!blobPattern.test(filename) || !blobs.has(filename)) throw Error('Missing ingestion blob');
      const bytes = await readBoundedFile(path.join(blobDir,filename),limits.fileBytes);
      if (digest(bytes) !== filename.slice(0,64)) throw Error('Ingestion file checksum mismatch');
      return bytes;
    },
    async sendBlob(request,response,filename,cacheControl) {
      if (!blobPattern.test(filename) || !blobs.has(filename)) throw Error('Missing ingestion blob');
      const release = pin(filename);
      let stream;
      try {
        const file=path.join(blobDir,filename), info=await regularInfo(file);
        if (response.destroyed) return;
        if (request.method !== 'HEAD') {
          stream = createReadStream(file);
          stream.once('close',release);
          stream.on('error',()=>response.destroy());
          response.once('close',()=>stream.destroy());
        }
        response.writeHead(200,{
          'Content-Type':mediaTypes[filename.split('.').at(-1)],
          'Content-Length':info.size,'Cache-Control':cacheControl,'X-Content-Type-Options':'nosniff'
        });
        if (stream) stream.pipe(response);
        else response.end();
      } catch (error) {
        stream?.destroy();
        throw error;
      } finally {
        if (!stream) release();
      }
    }
  };
}

async function readBytes(request, limit) {
  requireRequest(Number(request.headers['content-length']) <= limit || request.headers['content-length'] === undefined,
    413,'BODY_TOO_LARGE','请求超出容量限制。');
  return new Promise((resolve,reject)=>{
    let size=0;
    let exceeded=false;
    const chunks=[];
    request.on('data',chunk=>{
      size+=chunk.length;
      if (size <= limit) chunks.push(chunk);
      else if (!exceeded) {
        exceeded=true;
        chunks.length=0;
        reject(new IngestRequestError(413,'BODY_TOO_LARGE','请求超出容量限制。'));
      }
    });
    request.once('end',()=>{
      if (size > limit) reject(new IngestRequestError(413,'BODY_TOO_LARGE','请求超出容量限制。'));
      else resolve(Buffer.concat(chunks,size));
    });
    request.once('aborted',()=>reject(new IngestRequestError(400,'REQUEST_ABORTED','请求已中断。')));
    request.once('error',reject);
  });
}

function contentType(request) {
  return request.headers['content-type']?.split(';',1)[0].trim().toLowerCase();
}

async function readJSON(request) {
  requireRequest(contentType(request)==='application/json',415,'INVALID_CONTENT_TYPE','请发送 application/json。');
  const raw=await readBytes(request,limits.bodyBytes);
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)); }
  catch { throw new IngestRequestError(400,'INVALID_JSON','无法读取请求 JSON。'); }
}

function uploadName(request) {
  let name;
  try { name = decodeURIComponent(request.headers['x-file-name'] || ''); }
  catch { throw new IngestRequestError(400,'INVALID_FILE_NAME','无法读取 X-File-Name。'); }
  requireRequest(name && name.length <= 240 && !/[/\\\u0000-\u001f\u007f]/u.test(name),
    400,'INVALID_FILE_NAME','请在 X-File-Name 中提供文件名。');
  const extension=path.extname(name).toLowerCase().slice(1).replace(/^jpeg$/,'jpg');
  requireRequest(Object.hasOwn(mediaTypes,extension),415,'INVALID_FILE_TYPE','支持自包含 GLB、PNG 或 JPG 文件。');
  return {name,extension,relativePath:uploadRelativePath(request.headers['x-relative-path'],name)};
}

function uploadRelativePath(header,name) {
  if (header===undefined) return undefined;
  let relativePath;
  try { relativePath=decodeURIComponent(header).replaceAll('\\','/'); }
  catch { throw new IngestRequestError(400,'INVALID_RELATIVE_PATH','无法读取 X-Relative-Path。'); }
  const segments=relativePath.split('/');
  requireRequest(relativePath.length<=512 && segments.length<=17 && segments.at(-1)===name &&
    segments.every(segment=>segment && segment.length<=240 && segment!=='.' && segment!=='..' &&
      !/[:\u0000-\u001f\u007f]/u.test(segment)),
    400,'INVALID_RELATIVE_PATH','请提供以文件名结尾的批次相对路径。');
  return relativePath;
}

const textField=(value,length)=>typeof value === 'string' && value.length <= length && !/[\u0000-\u001f\u007f]/u.test(value);
const optionalId=value=>value==null || value==='' || id(value);
const optionalIndex=value=>value==null || Number.isSafeInteger(value) && value>=0;

function parseTags(values) {
  requireRequest(Array.isArray(values) && values.length <= teamLimits.tagsPerAsset,
    400,'INVALID_TAGS','每个版本最多提交 '+teamLimits.tagsPerAsset+' 个标签。');
  const tags = [];
  const seen = new Set();
  for (const value of values) {
    const tag = normalizeAssetTag(value);
    requireRequest(tag,400,'INVALID_TAGS','标签不能为空，最长 '+teamLimits.tag+' 个字符。');
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags;
}

function parseShaders(values) {
  requireRequest(Array.isArray(values) && values.length <= draftLimits.shadersPerVersion,
    400,'INVALID_SHADERS','着色器选项超出每个版本的数量上限。');
  const ids = new Set();
  return values.map(shader => {
    requireRequest(shader && id(shader.id) && !ids.has(shader.id) && textField(shader.label,80) && shader.label.trim() &&
      Number.isSafeInteger(shader.materialIndex) && shader.materialIndex>=0 && PORTABLE_SHADER_MODES.includes(shader.mode) &&
      (shader.unityShaderId===undefined || typeof shader.unityShaderId==='string' && UNITY_SHADER_ID_PATTERN.test(shader.unityShaderId)),
      400,'INVALID_SHADERS','着色器选项需要唯一标识、名称、材质槽和受支持的模式。');
    ids.add(shader.id);
    return {id:shader.id,label:shader.label.trim(),materialIndex:shader.materialIndex,mode:shader.mode,
      ...(shader.unityShaderId===undefined ? {} : {unityShaderId:shader.unityShaderId})};
  });
}

function parsePlan(body, target) {
  const {versions,bindings}=body ?? {};
  const optionsOnly=Boolean(target?.versionId);
  requireRequest(Array.isArray(versions)&&versions.length<=draftLimits.versions&&
    Array.isArray(bindings)&&bindings.length<=draftLimits.bindings&&(!optionsOnly||versions.length===1),
    400,'INVALID_PLAN','入库计划需要 versions 和 bindings。');
  const versionsOk=versions.every(version=>version && id(version.id) && (target || textField(version.name,100)) &&
    (optionsOnly ? version.modelFileId==null && version.tags===undefined : textField(version.label,80) && optionalId(version.modelFileId)) &&
    sources.has(version.source??''));
  const bindingsOk=bindings.every(binding=>binding && id(binding.id) && id(binding.fileId) &&
    optionalId(binding.versionId) && ['texture','animation'].includes(binding.kind) &&
    (binding.channel===undefined || binding.kind==='texture' && TEXTURE_CHANNELS.includes(binding.channel)) &&
    optionalIndex(binding.materialIndex) && optionalIndex(binding.clipIndex));
  requireRequest(versionsOk&&bindingsOk&&new Set(versions.map(v=>v.id)).size===versions.length&&
    new Set(bindings.map(binding=>binding.id)).size===bindings.length,400,'INVALID_PLAN','模型版本、附件或标识不正确。');
  return {
    versions:versions.map(({id,name,label,modelFileId,source,tags,shaders})=>({
      id,name:target?.name ?? name,label:optionsOnly ? target.versionLabel : label,modelFileId:optionsOnly ? undefined : modelFileId,
      source:optionsOnly ? undefined : source,
      ...(tags === undefined ? {} : {tags:parseTags(tags)}),
      ...(shaders === undefined ? {} : {shaders:parseShaders(shaders)})
    })),
    bindings:bindings.map(({id,fileId,kind,versionId,materialIndex,clipIndex,channel})=>({
      id,fileId,kind,versionId,materialIndex,clipIndex,channel
    }))
  };
}

function planWithoutFile(plan, fileId) {
  const removed = new Set(plan.versions.filter(version => version.modelFileId===fileId).map(version => version.id));
  return {
    versions:plan.versions.filter(version => !removed.has(version.id)),
    bindings:plan.bindings.filter(binding => binding.fileId!==fileId).map(binding => {
      if (!removed.has(binding.versionId)) return binding;
      return {...binding,versionId:null,...(binding.kind==='texture' ? {materialIndex:null} : {})};
    })
  };
}

async function projectFile(project,pathname) {
  const relative=pathname.slice(project.assetRoot.length);
  if (!pathname.startsWith(project.assetRoot) || !relative ||
      relative.split('/').some(part => !part || part.startsWith('.') || /[\\:]/u.test(part))) {
    throw Error('Invalid ingestion project file path');
  }
  const file=await realpath(path.resolve(project.assetDirectory,relative));
  if (!contained(project.assetDirectory,file)) throw Error('Ingestion project file escapes the project root');
  return file;
}

function catalogueReader(project, resolve) {
  const budget=createJSONBudget(project);
  return async reference => {
    const url=new URL(resolve(reference));
    const fragment=url.hash.slice(1);
    const file=await projectFile(project,decodeURIComponent(url.pathname).replace(/\/+/g,'/'));
    const bytes=await readBoundedFile(file,Math.min(budget.downloadLimit,budget.totalDownloadLimit-budget.downloaded));
    const data=await readBoundedJSON(new Response(bytes),{budget,context:url.pathname,gzip:url.pathname.endsWith('.gz')});
    if (!fragment) return data;
    const key=decodeURIComponent(fragment);
    if (!data?.records || !Object.hasOwn(data.records,key)) throw Error('Ingestion catalogue record not found');
    return data.records[key];
  };
}

async function staticCatalogueObject(project, objectId, resolve) {
  const read=catalogueReader(project,resolve);
  const objectCatalogue=await read('assets/objects-catalog.json');
  const rows=objectCatalogue?.objects ?? objectCatalogue?.assets;
  if (!Array.isArray(rows)) throw Error('Invalid ingestion object catalogue');
  const object=rows.find(record => record && String(record.id)===objectId);
  if (!object) return;
  const explicit=object.assemblyModelUrl || object.modelUrl || object.materialModelUrl;
  let base={};
  const usableId=value=>typeof value==='string' && value.trim()!=='' || Number.isFinite(value);
  if ([object.assetId,object.prefabId,object.sourceId].some(usableId)) {
    const catalog=await read('assets/catalog.json');
    const assets=catalog.assetShards ? await readAssetShards(catalog.assetShards,read,project.jsonLimits) : catalog.assets;
    if (!Array.isArray(assets)) throw Error('Invalid ingestion resource catalogue');
    base=assets.find(record=>usableId(object.assetId) && record?.id===object.assetId) ??
      assets.find(record=>usableId(object.prefabId) && record?.id===object.prefabId) ??
      assets.find(record=>usableId(object.sourceId) && record?.sourceId===object.sourceId) ?? {};
  }
  const modelUrl=resolve(explicit || base.modelUrl);
  const rawName=object.name || base.name || object.id;
  const variants=object.variants || (explicit ? [] : base.variants);
  const sourceModelUrl=object.sourceModelUrl === undefined && modelUrl===resolve(base.modelUrl)
    ? base.sourceModelUrl : object.sourceModelUrl;
  const resolvedSource=resolve(sourceModelUrl);
  const sameModel=modelUrl===resolve(base.modelUrl) && (resolvedSource||modelUrl)===(resolve(base.sourceModelUrl)||resolve(base.modelUrl));
  return {
    id:objectId,name:String(object.displayName || project.objectNames?.[rawName] || rawName),
    modelUrl,modelAsset:object.modelAsset || (explicit ? undefined : base.modelAsset),
    sourceModelUrl:resolvedSource,
    sourceModelSha256:object.sourceModelSha256 ?? (sameModel ? base.sourceModelSha256 : undefined),
    previewModelSha256:object.previewModelSha256 ?? (sameModel ? base.previewModelSha256 : undefined),
    downloadOptions:object.downloadOptions ?? (sameModel ? base.downloadOptions : undefined),
    variants:Array.isArray(variants) ? variants.filter(Boolean)
      .map(variant => ({...variant,modelUrl:resolve(variant.modelUrl),sourceModelUrl:resolve(variant.sourceModelUrl)})) : []
  };
}

function batching(store, projects, catalogueResolver) {
  async function targetObject(project,objectId) {
    requireRequest(textField(objectId,240) && objectId.trim(),400,'INVALID_TARGET_OBJECT','请选择有效的已有模型。');
    const publications=store.state.publications.filter(record=>record.key===project.key);
    const published=publications.flatMap(record=>record.objects).find(object=>String(object.id)===objectId);
    const object=published || await staticCatalogueObject(project,objectId,(await catalogueResolver(project)).resolve);
    requireRequest(object,404,'TARGET_NOT_FOUND','找不到可追加内容的已有模型。');
    return {object,publications};
  }

  async function appendTarget(project, objectId) {
    const {object,publications}=await targetObject(project,objectId);
    const downloadable=object && resolveDownloadAsset(object);
    requireRequest(downloadable,404,'TARGET_NOT_FOUND','找不到可追加版本的已有模型。');
    const existingLabels=downloadable.versions.map(version=>version.label);
    for (const publication of publications) {
      for (const addition of publication.versionAdditions || []) {
        if (addition.objectId===objectId) existingLabels.push(...addition.variants.map(variant=>variant.label));
      }
    }
    return {target:{id:objectId,name:String(object.name)},existingLabels};
  }

  async function optionTarget(project,objectId,versionId) {
    requireRequest(textField(versionId,240) && versionId.trim(),400,'INVALID_TARGET_VERSION','请选择有效的模型版本。');
    const {object,publications}=await targetObject(project,objectId);
    const {resolve}=await catalogueResolver(project);
    const additions=publications.flatMap(record=>record.versionAdditions || [])
      .filter(addition=>addition.objectId===objectId).flatMap(addition=>addition.variants);
    const variants=appendModelVariants(object,additions);
    const version=resolveDownloadAsset({...object,variants},undefined,resolve)?.versions.find(entry=>entry.id===versionId);
    requireRequest(version,404,'TARGET_VERSION_NOT_FOUND','找不到可追加选配的已有版本。');
    const options=publications.flatMap(record=>record.optionAdditions || [])
      .filter(addition=>addition.objectId===objectId && addition.versionId===versionId);
    const existingOptions={};
    for (const kind of ['textures','motions','shaders']) {
      existingOptions[kind]=new Set([...version[kind],...options.flatMap(addition=>addition.options[kind] || [])].map(option=>option.id));
    }
    return {target:{id:objectId,name:String(object.name),versionId,versionLabel:String(version.label)},
      version,publications,options,existingOptions};
  }

  async function readTargetModel(project,{target,version,publications,options}) {
    async function read(url) {
      const resource=new URL(url);
      const pathname=decodeURIComponent(resource.pathname).replace(/\/+/g,'/');
      requireRequest(resource.origin===localOrigin&&!resource.search&&!resource.hash,422,'TARGET_MODEL_UNAVAILABLE','无法读取此版本的模型文件。');
      if (pathname.startsWith(project.overlayPath)) {
        const blob=pathname.slice(project.overlayPath.length);
        requireRequest(blobPattern.test(blob)&&publications.some(record=>record.blobs.includes(blob)),
          422,'TARGET_MODEL_UNAVAILABLE','无法读取此版本的模型文件。');
        return store.loadBlob(blob);
      }
      try { return await readBoundedFile(await projectFile(project,pathname),limits.fileBytes); }
      catch (error) {
        if (error.code==='ENOENT' || error.code==='ENOTDIR') {
          throw new IngestRequestError(422,'TARGET_MODEL_UNAVAILABLE','无法读取此版本的模型文件。');
        }
        throw error;
      }
    }
    const [data,previewData]=await Promise.all([read(version.sourceUrl),version.sourceUrl===version.url ? undefined : read(version.url)]);
    const sha256=digest(data), previewSha256=previewData ? digest(previewData) : sha256;
    requireRequest(!version.sourceSha256 || version.sourceSha256===sha256,409,'TARGET_VERSION_CHANGED',
      '模型原件已变更，请检查目录中的文件与内容摘要。');
    requireRequest(!version.previewSha256 || version.previewSha256===previewSha256,409,'TARGET_VERSION_CHANGED',
      '模型预览已变更，请检查目录中的文件与内容摘要。');
    const changed=options.some(addition => (addition.modelSha256 !== undefined && addition.modelSha256 !== sha256) ||
      (addition.previewSha256 !== undefined && addition.previewSha256 !== previewSha256));
    requireRequest(!changed,
      409,'TARGET_VERSION_CHANGED','此版本已有选配绑定到不同的模型文件，请登记新版本。');
    let details;
    try {
      const source=inspectModel(data,{configuration:true});
      const preview=previewData ? inspectModel(previewData,{configuration:true}) : source;
      details={...preview,usedMaterialIndices:preview.usedMaterialIndices.filter(index=>source.usedMaterialIndices.includes(index))};
    }
    catch { throw new IngestRequestError(422,'TARGET_MODEL_UNAVAILABLE','此版本没有受支持的模型文件。'); }
    const metadata={...details,name:target.name,kindHint:'model',sha256,previewSha256,previewUrl:new URL(version.url).pathname};
    return {data,metadata,...(previewData ? {preview:{bytes:previewData}} : {})};
  }

  async function planContext(batch) {
    if (!batch.target) return {};
    const project=projects.get(batch.projectId);
    const {id,versionId,model}=batch.target;
    if (!versionId) return appendTarget(project,id);
    const option=await optionTarget(project,id,versionId);
    const targetModel=await readTargetModel(project,option);
    requireRequest(model.sha256===targetModel.metadata.sha256 && model.previewSha256===targetModel.metadata.previewSha256,
      409,'TARGET_VERSION_CHANGED','此版本的模型文件已变更，请新建选配草稿。');
    return {targetModel,existingOptions:option.existingOptions};
  }

  function draft(batchId) {
    const batch=store.state.batches.find(record=>record.id===batchId);
    requireRequest(batch && projects.get(batch.projectId)?.datasetId===batch.datasetId,
      404,'BATCH_NOT_FOUND','找不到此入库批次。');
    return batch;
  }

  function draftOnly(batch) {
    requireRequest(!batch.published,409,'BATCH_PUBLISHED','该批次已入库。');
  }

  function atRevision(batch, revision) {
    requireRequest(batch.revision===revision,409,'STALE_REVISION','草稿已更新，请重新读取后校验。');
  }

  function ifMatch(request) {
    const header=request.headers['if-match'];
    requireRequest(typeof header==='string'&&/^"\d+"$/.test(header),428,'REVISION_REQUIRED','请在 If-Match 中发送草稿修订号。');
    return Number(header.slice(1,-1));
  }

  async function persistBatch(batch, publications=store.state.publications) {
    const updated={...batch,updatedAt:new Date().toISOString()};
    const batches=store.state.batches.map(record=>record.id===batch.id?updated:record);
    await store.save({...store.state,batches,publications});
  }

  function draftBox(project) {
    const batches = store.state.batches.filter(batch => !batch.published &&
      batch.projectId===project.projectId && batch.datasetId===project.datasetId)
      .reverse().sort((a,b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
      .map(batch => ({
        batchId:batch.id,revision:batch.revision,fileCount:batch.files.length,
        versionCount:batch.plan.versions.length,
        title:batch.target?.name || batch.plan.versions.find(version=>version.name.trim())?.name.trim() || batch.files[0]?.metadata.name,
        target:batch.target,
        updatedAt:batch.updatedAt
      }));
    return {limits:draftLimits,batches};
  }

  async function loadFiles(batch) {
    const attached=new Set([
      ...batch.plan.versions.map(version=>version.modelFileId),
      ...batch.plan.bindings.map(binding=>binding.fileId)
    ]);
    const files=new Map();
    for (const record of batch.files) {
      const fileId=record.metadata.fileId;
      if (!attached.has(fileId) || record.metadata.error) {
        files.set(fileId,{metadata:record.metadata});
        continue;
      }
      const [data,preview]=await Promise.all([
        store.loadBlob(record.original),record.preview && store.loadBlob(record.preview.filename)
      ]);
      files.set(fileId,{metadata:record.metadata,data,
        ...(preview ? {preview:{...record.preview,bytes:preview}} : {})});
    }
    return files;
  }

  let activeUploads=0;
  async function upload(request,response,batchId,fileId) {
    requireRequest(id(fileId),400,'INVALID_FILE_ID','文件标识不正确。');
    requireRequest(contentType(request)==='application/octet-stream',415,'INVALID_CONTENT_TYPE','请发送 application/octet-stream。');
    const {name,extension,relativePath}=uploadName(request);
    const current=draft(batchId);
    draftOnly(current);
    requireRequest(activeUploads < limits.simultaneousUploads,429,'UPLOAD_BUSY','同时上传过多，请稍后重试。',{'Retry-After':'2'});
    activeUploads++;
    try {
      const data=await readBytes(request,extension==='glb'?limits.fileBytes:limits.imageBytes);
      const sha256=digest(data);
      const uploaded=await store.mutate(async()=>{
        const batch=draft(batchId);
        draftOnly(batch);
        atRevision(batch,current.revision);
        const previous=batch.files.find(file=>file.metadata.fileId===fileId);
        if (previous) {
          requireRequest(previous.metadata.sha256===sha256 && previous.metadata.name===name &&
            previous.metadata.relativePath===relativePath,
            409,'FILE_ID_CONFLICT','该文件标识已用于其他内容。');
          return {metadata:previous.metadata,status:200};
        }
        const size=batch.files.reduce((total,file)=>total+file.metadata.bytes,0)+data.length;
        requireRequest(batch.files.length<limits.files&&size<=limits.batchBytes,409,'STAGING_LIMIT','批次暂存已达上限。');
        const inspected=await inspectIngestFile(name,data);
        if (inspected?.metadata?.sha256!==sha256) throw Error('Invalid inspected file digest');
        const metadata={...inspected.metadata,fileId,...(relativePath===undefined?{}:{relativePath})};
        if (metadata.kindHint==='texture' && likelyNonBaseMap(metadata)) metadata.needsTextureChannelConfirmation=true;
        const original=await store.saveBlob(data,sha256,extension);
        const file={metadata,original};
        if (inspected.preview) {
          const {digest,extension,mimeType,bytes}=inspected.preview;
          file.preview={digest,extension,mimeType,filename:await store.saveBlob(bytes,digest,extension)};
        }
        // Files are immutable, but adding any unvalidated input invalidates the existing receipt.
        await persistBatch({...batch,files:[...batch.files,file],validation:undefined});
        return {metadata,status:201};
      });
      sendJSON(response,uploaded.status,uploaded.metadata);
    } finally { activeUploads--; }
  }

  async function modify(request,response,batchId,action) {
    const body=await readJSON(request);
    const result=await store.mutate(async()=>{
      const batch=draft(batchId);
      if (action!=='publish') draftOnly(batch);
      if (action==='plan') {
        atRevision(batch,ifMatch(request));
        const revision=batch.revision+1;
        await persistBatch({...batch,plan:parsePlan(body,batch.target),revision,validation:undefined});
        return {data:{revision},headers:{ETag:'"'+revision+'"'}};
      }
      if (action==='validate') {
        atRevision(batch,body?.revision);
        const validation=validateIngestPlan(batch,await loadFiles(batch),await planContext(batch));
        await persistBatch({...batch,validation});
        return {data:validation};
      }
      const key=request.headers['idempotency-key'];
      requireRequest(typeof key==='string'&&/^[!-~]{1,160}$/.test(key),400,'IDEMPOTENCY_KEY_REQUIRED','请在 Idempotency-Key 中提供发布标识。');
      const intent=JSON.stringify([body?.revision,body?.validationId]);
      if (batch.published?.key===key) {
        requireRequest(batch.published.intent===intent,409,'IDEMPOTENCY_KEY_CONFLICT','发布标识已用于其他请求。');
        return {data:batch.published.result};
      }
      draftOnly(batch);
      atRevision(batch,body?.revision);
      requireRequest(batch.validation?.validationId && batch.validation.validationId===body?.validationId,
        409,'VALIDATION_REQUIRED','请重新校验当前草稿。');
      requireRequest(!batch.validation.issues.some(issue=>issue.severity==='error'),422,'VALIDATION_BLOCKED','先处理阻塞问题，再重新校验。');
      const context=await planContext(batch);
      if (context.existingLabels) {
        requireRequest(!conflictingVersionLabels(batch.plan.versions,context.existingLabels).size,
          409,'VERSION_LABEL_CONFLICT','这个模型已有同名版本，请更改版本名后重新校验。');
      }
      const files=await loadFiles(batch);
      let prepared;
      try { prepared=prepareIngestPublication(batch,files,context); }
      catch (error) {
        if (error instanceof IngestValidationError && error.validation.issues.some(issue=>issue.code==='OPTION_ID_CONFLICT')) {
          throw new IngestRequestError(409,'OPTION_ID_CONFLICT','已有同标识的选配，请更改后重新校验。');
        }
        throw error;
      }
      const {assets,objects,blobs,versionAdditions,optionAdditions}=prepared;
      const publishedBlobs=new Set();
      for (const blob of blobs) publishedBlobs.add(await store.saveBlob(blob.bytes,blob.digest,blob.extension));
      const publication={key:scope(batch.projectId,batch.datasetId),assets,objects,versionAdditions,optionAdditions,blobs:[...publishedBlobs]};
      const publishedObjects=optionAdditions ? [{...batch.target,variants:[{id:batch.target.versionId,label:batch.target.versionLabel}]}]
        : versionAdditions ? [{...batch.target,variants:versionAdditions[0].variants}] : objects;
      const output={status:'published',published:publishedObjects.flatMap(object=>object.variants.map(version=>({
        id:version.id, objectId:object.id, name:object.name, label:version.label
      })))};
      await persistBatch({...batch,published:{key,intent,result:output}},[...store.state.publications,publication]);
      return {data:output};
    });
    sendJSON(response,200,result.data,result.headers);
  }

  async function discard(request,response,batchId,fileId) {
    const result=await store.mutate(async()=>{
      const batch=draft(batchId);
      draftOnly(batch);
      atRevision(batch,ifMatch(request));
      if (!fileId) {
        const batches=store.state.batches.filter(record=>record.id!==batchId);
        await store.save({...store.state,batches});
        store.trackFiles(batch.files);
        return {};
      }
      const file=batch.files.find(record=>record.metadata.fileId===fileId);
      requireRequest(file,404,'FILE_NOT_FOUND','找不到该暂存文件。');
      const files=batch.files.filter(record=>record!==file);
      const plan=planWithoutFile(batch.plan,fileId);
      const revision=batch.revision+1;
      await persistBatch({...batch,files,plan,revision,validation:undefined});
      store.trackFiles([file]);
      return {revision,plan};
    });
    const headers=fileId ? {ETag:'"'+result.revision+'"'} : undefined;
    sendJSON(response,200,result,headers);
  }

  async function suggest(request,response,batchId) {
    const body=await readJSON(request);
    const batch=draft(batchId);
    draftOnly(batch);
    atRevision(batch,body?.revision);
    const plan=body && Object.hasOwn(body,'plan') ? parsePlan(body.plan,batch.target) : batch.plan;
    const files=batch.files.map(record=>record.metadata);
    const targetModel=batch.target?.model;
    const configured=targetModel ? {...plan,versions:plan.versions.map(version=>({...version,modelFileId:'target:model'}))} : plan;
    if (targetModel) files.push({...targetModel,fileId:'target:model',name:batch.target.name});
    const suggestions=suggestIngestBindings(configured,files);
    sendJSON(response,200,{revision:batch.revision,suggestions});
  }

  return async function handle(request,response,pathname) {
    if (pathname===prefix && ['GET','POST'].includes(request.method)) {
      const params = request.method==='GET' ? new URL(request.url,localOrigin).searchParams : null;
      if (params && !params.toString()) {
        const entries = [...projects.values()].map(({projectId,datasetId})=>({projectId,datasetId}));
        return sendJSON(response,200,{projects:entries});
      }
      const {projectId,datasetId,targetObjectId,targetVersionId} = params
        ? Object.fromEntries(params) : (await readJSON(request)) ?? {};
      const project=projects.get(projectId);
      requireRequest(project&&project.datasetId===datasetId,
        404,'PROJECT_NOT_FOUND','找不到可入库的资产目录。');
      if (request.method==='GET') {
        const result=draftBox(project);
        if (targetVersionId!==undefined) result.target=(await optionTarget(project,targetObjectId,targetVersionId)).target;
        else if (targetObjectId!==undefined) result.target=(await appendTarget(project,targetObjectId)).target;
        return sendJSON(response,200,result);
      }
      const batch=await store.mutate(async()=>{
        requireRequest(store.state.batches.filter(record=>!record.published).length < limits.batches,409,'BATCH_LIMIT','服务已达到草稿数量上限。');
        let target,versions=[];
        if (targetVersionId!==undefined) {
          const selection=await optionTarget(project,targetObjectId,targetVersionId);
          target={...selection.target,model:(await readTargetModel(project,selection)).metadata};
          versions=[{id:'target-version',name:target.name,label:target.versionLabel}];
        } else if (targetObjectId!==undefined) {
          target=(await appendTarget(project,targetObjectId)).target;
        }
        const batch={id:randomUUID(),projectId:project.projectId,datasetId:project.datasetId,
          target,revision:0,files:[],plan:{versions,bindings:[]},updatedAt:new Date().toISOString()};
        await store.save({...store.state,batches:[...store.state.batches,batch]});
        return batch;
      });
      return sendJSON(response,201,{batchId:batch.id,revision:0,limits:draftLimits,
        target:batch.target,...(batch.target?.versionId ? {plan:batch.plan} : {})},{ETag:'"0"'});
    }

    const route=/^\/api\/v1\/ingest-batches\/([A-Za-z0-9_-]+)(?:\/(files|plan|suggest|validate|publish)(?:\/([A-Za-z0-9_-]+)(?:\/(preview))?)?)?$/.exec(pathname);
    requireRequest(route,404,'ROUTE_NOT_FOUND','找不到此入库接口。');
    const [,batchId,action,fileId,preview]=route;
    const batch=draft(batchId);
    if (request.method==='GET'&&!action) {
      return sendJSON(response,200,{
        batchId:batch.id,projectId:batch.projectId,datasetId:batch.datasetId,revision:batch.revision,
        limits:draftLimits,plan:batch.plan,
        target:batch.target,
        files:batch.files.map(file=>file.metadata),validation:batch.validation,
        status:batch.published?'published':'draft',published:batch.published?.result.published
      },{ETag:'"'+batch.revision+'"'});
    }
    if (request.method==='PUT'&&action==='files'&&fileId&&!preview) return upload(request,response,batchId,fileId);
    if (['GET','HEAD'].includes(request.method)&&action==='files'&&fileId&&preview) {
      const file=batch.files.find(item=>item.metadata.fileId===fileId);
      requireRequest(file&&!file.metadata.error,404,'PREVIEW_NOT_FOUND','找不到文件预览。');
      return store.sendBlob(request,response,file.preview?.filename||file.original,'no-store');
    }
    if (request.method==='POST'&&action==='suggest'&&!fileId) return suggest(request,response,batchId);
    if (request.method==='DELETE'&&(!action || (action==='files'&&fileId&&!preview))) {
      return discard(request,response,batchId,fileId);
    }
    if (!fileId&&(request.method==='PUT'&&action==='plan'||request.method==='POST'&&['validate','publish'].includes(action))) {
      return modify(request,response,batchId,action);
    }
    throw new IngestRequestError(404,'ROUTE_NOT_FOUND','找不到此入库接口。');
  };
}

export async function createIngestAPI(options) {
  return openIngestAPI(await resolveIngestConfiguration(options));
}

export async function openIngestAPI({stateDir,projects,catalogueResolver}) {
  const store=await openStore(stateDir);
  const handleBatch=batching(store,projects,catalogueResolver);
  const registered=[...projects.values()].sort((a,b)=>b.overlayPath.length-a.overlayPath.length);

  return async function handleIngestRequest(request,response,pathname) {
    const isBatch=pathname===prefix||pathname.startsWith(prefix+'/');
    const project=registered.find(entry=>pathname.startsWith(entry.overlayPath));
    if (!isBatch&&!project) return false;
    try {
      if (isBatch) await handleBatch(request,response,pathname);
      else if (['GET','HEAD'].includes(request.method)) {
        const relative=pathname.slice(project.overlayPath.length);
        const visible=store.state.publications.filter(publication=>publication.key===project.key);
        if (relative==='index.json') {
          const catalogue={assets:visible.flatMap(record=>record.assets),objects:visible.flatMap(record=>record.objects)};
          const versionAdditions=visible.flatMap(record=>record.versionAdditions || []);
          if (versionAdditions.length) catalogue.versionAdditions=versionAdditions;
          const optionAdditions=visible.flatMap(record=>record.optionAdditions || []);
          if (optionAdditions.length) catalogue.optionAdditions=optionAdditions;
          if (request.method==='HEAD') {
            response.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
            response.end();
          } else sendJSON(response,200,catalogue);
        } else {
          requireRequest(blobPattern.test(relative)&&visible.some(record=>record.blobs.includes(relative)),
            404,'ASSET_NOT_FOUND','找不到已入库的文件。');
          await store.sendBlob(request,response,relative,'private, max-age=31536000, immutable');
        }
      } else throw new IngestRequestError(405,'METHOD_NOT_ALLOWED','不支持此方法。',{Allow:'GET, HEAD'});
    } catch (error) {
      if (error instanceof IngestRequestError || error instanceof IngestValidationError) {
        sendJSON(response,error.status,{error:{code:error.code,message:error.message}},error.headers);
      } else {
        console.error('Ingestion request failed:',error.code||error.name,error.message);
        sendJSON(response,500,{error:{code:'INGEST_FAILED',message:'入库请求暂时无法完成。'}});
      }
    } finally { if (!request.readableEnded&&!request.destroyed) request.resume(); }
    return true;
  };
}
