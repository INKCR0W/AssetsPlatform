import {createHash} from 'node:crypto';
import {
  lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, rmdir
} from 'node:fs/promises';
import path from 'node:path';
import {assertTeamState, teamLimits, validTeamId, validateTeamScope} from '../apps/reviewer/shared/team-client.mjs';
import {claimStateOwnership} from '../apps/reviewer/state-ownership.mjs';

const MiB = 1024 * 1024;
const stateLimit = 16 * MiB;
const blobLimit = 64 * MiB;
const manifestLimit = 64 * MiB;
const format = 'assets-platform-managed-state/1';
const sha256 = /^[0-9a-f]{64}$/;
const blobName = /^[0-9a-f]{64}\.(?:glb|png|jpg)$/;
const fileLimits = new Map([
  ['ingest/state.json', stateLimit], ['ingest-config.json', 256 * 1024],
  ['team/state.json', teamLimits.stateBytes], ['team/config.json', 128 * 1024]
]);
const emptyIngest = {schema:1, batches:[], publications:[]};
const emptyTeam = {schema:1, scopes:{}};

function within(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

async function regularInfo(file, limit) {
  const info = await lstat(file, {bigint:true});
  if (!info.isFile() || info.isSymbolicLink() || info.size > BigInt(limit)) {
    throw Error(`需要在容量限制内的普通文件：${file}`);
  }
  return info;
}

async function assertDirectory(directory, allowMissing = false) {
  let info;
  try { info = await lstat(directory); }
  catch (error) {
    if (allowMissing && error.code === 'ENOENT') return false;
    throw error;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error(`需要实际目录：${directory}`);
  return true;
}

async function readOrCopy(file, limit, {to, collect = false} = {}) {
  const {dev, ino, size} = await regularInfo(file, limit);
  const source = await open(file, 'r');
  let destination;
  try {
    const actual = await source.stat({bigint:true});
    if (actual.dev !== dev || actual.ino !== ino || actual.size !== size) throw Error(`读取前文件已变更：${file}`);
    if (to) destination = await open(to, 'wx', 0o600);
    const hash = createHash('sha256');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of source.createReadStream({autoClose:false})) {
      bytes += chunk.length;
      if (bytes > limit || bytes > Number(size)) throw Error(`读取期间文件超出容量：${file}`);
      hash.update(chunk);
      if (collect) chunks.push(chunk);
      if (destination) await destination.writeFile(chunk);
    }
    if (bytes !== Number(size)) throw Error(`读取期间文件长度变更：${file}`);
    if (destination) await destination.sync();
    return {bytes, sha256:hash.digest('hex'), ...(collect ? {data:Buffer.concat(chunks, bytes)} : {})};
  } finally {
    try { await destination?.close(); }
    finally { await source.close(); }
  }
}

function decodeJSON(data, filename) {
  try { return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(data)); }
  catch (error) { throw Error(`无法读取 JSON：${filename}`, {cause:error}); }
}

async function addJSON(directory, relative, value) {
  const limit = relative === 'manifest.json' ? manifestLimit : fileLimits.get(relative);
  const bytes = Buffer.from(JSON.stringify(value));
  if (!limit || bytes.length > limit) throw Error(`生成的备份文件超出容量限制：${relative}`);
  const file = await open(path.join(directory, relative), 'wx', 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally { await file.close(); }
  return {path:relative, bytes:bytes.length, sha256:createHash('sha256').update(bytes).digest('hex')};
}

function referencedBlobs(data) {
  if (data?.schema !== 1 || !Array.isArray(data.batches) || !Array.isArray(data.publications)) {
    throw Error('入库状态格式无效');
  }
  const names = new Set();
  function add(name, expectedDigest) {
    if (typeof name !== 'string' || !blobName.test(name) ||
        (expectedDigest !== undefined && name.slice(0, 64) !== expectedDigest)) {
      throw Error('入库状态包含无效的文件引用');
    }
    names.add(name);
  }
  for (const batch of data.batches) {
    if (!Array.isArray(batch?.files)) throw Error('入库批次的文件列表无效');
    for (const file of batch.files) {
      add(file?.original, file?.metadata?.sha256);
      if (file?.preview) add(file.preview.filename, file.preview.digest);
    }
  }
  for (const publication of data.publications) {
    if (!Array.isArray(publication?.blobs)) throw Error('入库发布记录的文件列表无效');
    for (const name of publication.blobs) add(name);
  }
  return names;
}

function assertTeamSnapshot(value) {
  if (value?.schema !== 1 || !value.scopes || typeof value.scopes !== 'object' || Array.isArray(value.scopes)) {
    throw Error('共享评阅状态格式无效');
  }
  for (const [key, scope] of Object.entries(value.scopes)) {
    const pair = JSON.parse(key);
    if (!Array.isArray(pair) || pair.length !== 2 || validateTeamScope(...pair) !== key) throw Error('共享评阅范围无效');
    assertTeamState(scope);
  }
}

function assertPortableConfig(relative, value) {
  if (!Array.isArray(value?.projects) || !value.projects.length) throw Error(`备份配置缺少目录：${relative}`);
  if (relative === 'team/config.json') {
    if (value.stateFile !== 'state.json') throw Error('共享评阅备份配置须使用随包状态文件');
    for (const row of value.projects) validateTeamScope(row?.projectId, row?.datasetId);
    if (value.users !== undefined && (!Array.isArray(value.users) || value.users.some(row =>
      !validTeamId(row?.id) || typeof row.name !== 'string' || !row.name || row.name.length > 60 ||
      row.name.trim() !== row.name || /[\u0000-\u001f\u007f]/u.test(row.name)))) throw Error('共享评阅配置的用户记录无效');
    return;
  }
  if (value.stateDir !== 'ingest' || value.projects.length > 64 || value.projects.some(row =>
    typeof row?.projectId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(row.projectId) ||
    typeof row.datasetId !== 'string' || !row.datasetId || row.datasetId.length > 240 ||
    row.datasetId.trim() !== row.datasetId || /[\u0000-\u001f\u007f]/u.test(row.datasetId) ||
    typeof row.assetRoot !== 'string' || !/^\/(?:[A-Za-z0-9._-]+\/)*$/.test(row.assetRoot) ||
    row.assetRoot.split('/').some(part => part.startsWith('.')))) {
    throw Error('入库备份配置无效');
  }
}

async function addPortableConfig(directory, relative, config) {
  assertPortableConfig(relative, config);
  return addJSON(directory, relative, config);
}

async function publishDirectory(output, entry, protectedPaths, write) {
  const absolute = path.resolve(output);
  const parent = await realpath(path.dirname(absolute));
  const destination = path.join(parent, path.basename(absolute));
  for (const source of protectedPaths.filter(Boolean)) {
    if (within(source, destination) || within(destination, source)) throw Error('输出目录必须独立于源文件和服务目录');
  }
  await mkdir(destination, {mode:0o700});
  let stage;
  try {
    stage = await mkdtemp(path.join(destination, '.partial-'));
    const details = await write(stage);
    const published = path.join(destination, entry);
    await rename(stage, published);
    return {path:published, ...details};
  } catch (error) {
    try {
      if (stage && await realpath(stage) === stage && within(destination, stage)) {
        await rm(stage, {recursive:true, maxRetries:2});
      }
      await rmdir(destination);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `${error.message}，清理临时输出失败`);
    }
    throw error;
  }
}

async function copyJSON(root, relative, source, fallback, validate) {
  await mkdir(path.dirname(path.join(root, relative)), {recursive:true});
  const to = path.join(root, relative);
  let copied;
  try { copied = await readOrCopy(source, fileLimits.get(relative), {to, collect:true}); }
  catch (error) {
    if (error.code !== 'ENOENT' || error.path !== source) throw error;
    return {entry:await addJSON(root, relative, fallback), parsed:validate(fallback), usedDefault:true};
  }
  const {data, ...rest} = copied;
  return {entry:{path:relative, ...rest}, parsed:validate(decodeJSON(data, source))};
}

export async function backupManagedState({stateDir, ingestProjects, team, staticRoot, output}) {
  const ownership = await claimStateOwnership({ingestDirectory:stateDir, teamFile:team?.stateFile});
  try {
    return await publishDirectory(output, 'snapshot', [stateDir, team?.stateFile, staticRoot], async root => {
      const stateFile = path.join(stateDir, 'state.json');
      const blobDir = path.join(stateDir, 'blobs');
      const {entry, parsed:names, usedDefault} = await copyJSON(root, 'ingest/state.json', stateFile, emptyIngest, referencedBlobs);
      const files = [entry];
      if (await assertDirectory(blobDir, true) && usedDefault && (await readdir(blobDir)).some(name => blobName.test(name))) {
        throw Error('入库状态文件缺失，磁盘上仍有素材字节');
      }
      await mkdir(path.join(root, 'ingest/blobs'));
      for (const name of [...names].sort()) {
        const relative = 'ingest/blobs/' + name;
        const actual = await readOrCopy(path.join(blobDir, name), blobLimit, {to:path.join(root, relative)});
        if (actual.sha256 !== name.slice(0, 64)) throw Error(`入库素材摘要不匹配：${name}`);
        files.push({path:relative, ...actual});
      }
      if (ingestProjects?.length) {
        files.push(await addPortableConfig(root, 'ingest-config.json', {stateDir:'ingest', projects:ingestProjects}));
      }
      if (team) {
        const {entry:teamEntry} = await copyJSON(root, 'team/state.json', team.stateFile, emptyTeam, assertTeamSnapshot);
        const users = [...team.legacyNames].map(([id, name]) => ({id, name}));
        files.push(teamEntry, await addPortableConfig(root, 'team/config.json', {
          stateFile:'state.json',
          projects:[...team.scopes].map(scope => {
            const [projectId, datasetId] = JSON.parse(scope);
            return {projectId, datasetId};
          }),
          ...(users.length ? {users} : {})
        }));
      }
      const manifest = {format, files};
      manifestEntries(manifest);
      await addJSON(root, 'manifest.json', manifest);
      return {blobs:names.size, sharedReviews:Boolean(team), ingestionConfig:Boolean(ingestProjects?.length)};
    });
  } finally { await ownership.release(); }
}

function manifestEntries(data) {
  if (data?.format !== format || !Array.isArray(data.files)) throw Error('不支持的状态备份格式');
  const entries = new Map();
  for (const entry of data.files) {
    const relative = entry?.path;
    if (typeof relative !== 'string' || entries.has(relative)) throw Error('备份文件列表无效');
    const limit = relative.startsWith('ingest/blobs/') && blobName.test(relative.slice('ingest/blobs/'.length))
      ? blobLimit : fileLimits.get(relative);
    if (!limit || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || entry.bytes > limit ||
        typeof entry.sha256 !== 'string' || !sha256.test(entry.sha256)) throw Error(`备份文件记录无效：${relative}`);
    entries.set(relative, {...entry, limit});
  }
  if (!entries.has('ingest/state.json') || entries.has('team/state.json') !== entries.has('team/config.json')) {
    throw Error('备份缺少必要的状态或配置文件');
  }
  return entries;
}

async function checkSnapshot(backup, output) {
  const root = path.join(await realpath(backup), 'snapshot');
  await assertDirectory(root);
  const manifestPath = path.join(root, 'manifest.json');
  const {data} = await readOrCopy(manifestPath, manifestLimit, {collect:true});
  const entries = manifestEntries(decodeJSON(data, manifestPath));
  const directories = ['ingest', 'ingest/blobs'];
  const sharedReviews = entries.has('team/state.json');
  if (sharedReviews) directories.push('team');
  for (const relative of directories) {
    await assertDirectory(path.join(root, relative));
    if (output) await mkdir(path.join(output, relative));
  }
  const blobs = new Set();
  let referenced;
  for (const [relative, entry] of entries) {
    const file = path.join(root, relative);
    const to = output ? path.join(output, relative) : undefined;
    const collect = !relative.startsWith('ingest/blobs/');
    const actual = await readOrCopy(file, entry.limit, {to, collect});
    if (actual.bytes !== entry.bytes || actual.sha256 !== entry.sha256) throw Error(`备份文件摘要不匹配：${relative}`);
    if (relative.startsWith('ingest/blobs/')) {
      const name = path.basename(relative);
      if (actual.sha256 !== name.slice(0, 64)) throw Error(`备份素材摘要不匹配：${name}`);
      blobs.add(name);
    } else if (relative === 'ingest/state.json') referenced = referencedBlobs(decodeJSON(actual.data, relative));
    else if (relative === 'team/state.json') assertTeamSnapshot(decodeJSON(actual.data, relative));
    else assertPortableConfig(relative, decodeJSON(actual.data, relative));
  }
  if (referenced.size !== blobs.size || [...referenced].some(name => !blobs.has(name))) throw Error('备份未覆盖完整的入库文件引用');
  return {blobs:blobs.size, sharedReviews, ingestionConfig:entries.has('ingest-config.json')};
}

export function verifyManagedState(backup) {
  return checkSnapshot(backup);
}

export async function restoreManagedState({backup, output, staticRoot}) {
  return publishDirectory(output, 'state', [await realpath(backup), staticRoot], root => checkSnapshot(backup, root));
}
