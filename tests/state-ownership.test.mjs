import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {link, mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {claimStateOwnership} from '../apps/reviewer/state-ownership.mjs';
import {startLocalTestServer} from '../scripts/local-test-server.mjs';

const script = fileURLToPath(new URL('../apps/reviewer/server.mjs', import.meta.url));
const scope = new URLSearchParams({projectId:'demo-a', datasetId:'example-v1'});

async function isolatedServices(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'assets-state-ownership-'));
  const servers = [];
  t.after(async () => {
    await Promise.all(servers.map(server => server.stop()));
    await rm(root, {recursive:true, force:true, maxRetries:3, retryDelay:50});
  });
  return {
    root,
    start(stateDir, teamConfig) {
      const server = startLocalTestServer(script, {stateDir, teamConfig});
      servers.push(server);
      return server;
    }
  };
}

test('one process owns ingestion state until exit and a crash permits restart', async t => {
  const {root, start} = await isolatedServices(t);
  const stateDir = path.join(root, 'ingest');
  const owner = start(stateDir);
  const url = await owner.waitUntilReady();
  const contender = start(stateDir);
  await assert.rejects(contender.waitUntilReady(), /Asset state is already in use: .*state\.json/);
  const independent = start(path.join(root, 'other'));
  await independent.waitUntilReady();

  const batchUrl = '/api/v1/ingest-batches';
  const create = await fetch(url + batchUrl, {
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify(Object.fromEntries(scope))
  });
  assert.equal(create.status, 201);
  const draft = await create.json();
  await owner.stop('SIGKILL');
  const recovered = await start(stateDir).waitUntilReady();
  const response = await fetch(recovered + batchUrl + '/' + draft.batchId);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).batchId, draft.batchId);
});

test('shared team file blocks another service before it opens or cleans its own ingest store', async t => {
  const {root, start} = await isolatedServices(t);
  const teamDirectory = path.join(root, 'team');
  const teamAlias = path.join(root, 'team-alias');
  await mkdir(teamDirectory);
  await symlink(teamDirectory, teamAlias, process.platform === 'win32' ? 'junction' : 'dir');
  const teamConfig = path.join(root, 'team.json');
  const aliasConfig = path.join(root, 'alias.json');
  const stateFile = path.join(teamDirectory, 'records.json');
  const grants = {projects:[Object.fromEntries(scope)]};
  await writeFile(teamConfig, JSON.stringify({...grants,stateFile}));
  await writeFile(aliasConfig, JSON.stringify({...grants,stateFile:path.join(teamAlias,'records.json')}));

  const owner = start(path.join(root, 'one'), teamConfig);
  const url = await owner.waitUntilReady();
  const tags = await fetch(url + '/api/workbench?' + scope, {
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({type:'tag',assetId:'object-demo-a',tag:'ownership'})
  });
  assert.equal(tags.status, 200);
  assert.deepEqual((await tags.json()).assets['object-demo-a'].tags, ['ownership']);
  const savedTeam = await readFile(stateFile);

  const otherState = path.join(root, 'two');
  const blobs = path.join(otherState, 'blobs');
  await mkdir(blobs, {recursive:true});
  await writeFile(path.join(otherState, 'state.json'), JSON.stringify({schema:1,batches:[],publications:[]}));
  const pending = Buffer.from('test-only unreferenced bytes');
  const pendingName = createHash('sha256').update(pending).digest('hex') + '.png';
  const pendingFile = path.join(blobs, pendingName);
  await writeFile(pendingFile, pending);
  await assert.rejects(start(otherState, aliasConfig).waitUntilReady(), /Asset state is already in use: .*records\.json/);
  assert.deepEqual(await readFile(pendingFile), pending);
  assert.deepEqual(await readFile(stateFile), savedTeam);
  await owner.stop('SIGKILL');

  const restarted = await start(otherState, aliasConfig).waitUntilReady();
  assert.deepEqual(await readFile(stateFile), savedTeam);
  await assert.rejects(readFile(pendingFile), {code:'ENOENT'});
  assert.equal((await fetch(restarted + '/api/workbench?' + scope)).status, 200);
});

test('state hardlinks are rejected before reading the aliased records', async t => {
  const {root, start} = await isolatedServices(t);
  const directory = path.join(root, 'ingest');
  await mkdir(directory);
  const source = path.join(root, 'existing.json');
  await writeFile(source, '{}');
  await link(source, path.join(directory, 'state.json'));
  await assert.rejects(start(directory).waitUntilReady(), /regular file with no aliases.*state\.json/);
  assert.equal(await readFile(source, 'utf8'), '{}');
});

test('offline ownership releases explicitly without terminating the caller', async t => {
  const {root, start} = await isolatedServices(t);
  const directory = path.join(root, 'ingest');
  await mkdir(directory);
  const lease = await claimStateOwnership({ingestDirectory:directory});
  try {
    await assert.rejects(start(directory).waitUntilReady(), /Asset state is already in use/);
  } finally {
    await lease.release();
  }
  await start(directory).waitUntilReady();
});

test('a partial claim releases its first state while the contender remains alive', async t => {
  const {root} = await isolatedServices(t);
  const directory = path.join(root, 'first');
  const teamFile = path.join(root, 'second.json');
  await mkdir(directory);
  const team = await claimStateOwnership({teamFile});
  try {
    await assert.rejects(claimStateOwnership({ingestDirectory:directory,teamFile}), /Asset state is already in use/);
    const independent = await claimStateOwnership({ingestDirectory:directory});
    await independent.release();
  } finally {
    await team.release();
  }
});

test('ownership matches filesystem case handling before team state exists', async t => {
  const {root} = await isolatedServices(t);
  await writeFile(path.join(root, 'case-probe'), '');
  const caseInsensitive = await readFile(path.join(root, 'CASE-PROBE')).then(() => true, error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
  const first = await claimStateOwnership({teamFile:path.join(root, 'records.json')});
  try {
    const alias = claimStateOwnership({teamFile:path.join(root, 'RECORDS.json')});
    if (caseInsensitive) await assert.rejects(alias, /Asset state is already in use/);
    else await (await alias).release();
  } finally {
    await first.release();
  }
});
