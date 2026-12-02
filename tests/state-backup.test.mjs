import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {access, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {createIngestAPI} from '../apps/reviewer/ingest-api.mjs';
import {claimStateOwnership} from '../apps/reviewer/state-ownership.mjs';
import {createTeamAPI} from '../apps/reviewer/team-api.mjs';

const run = promisify(execFile);
const staticRoot = fileURLToPath(new URL('../apps/reviewer/', import.meta.url));
const cli = fileURLToPath(new URL('../scripts/state-backup.mjs', import.meta.url));
const scope = {projectId:'demo-a', datasetId:'example-v1'};
const batchRoute = '/api/v1/ingest-batches';
const reviewRoute = '/api/workbench?' + new URLSearchParams(scope);
const overlay = '/demo-a/assets/ingested/';
const digest = data => createHash('sha256').update(data).digest('hex');
const cleanEnv = {...process.env, ASSETS_INGEST_CONFIG:'', ASSETS_STATE_DIR:'', ASSETS_TEAM_CONFIG:''};

function command(args, environment = {}) {
  return run(process.execPath, [cli, ...args], {env:{...cleanEnv, ...environment}})
    .then(({stdout}) => JSON.parse(stdout));
}

async function scratch(t) {
  const folder = await mkdtemp(path.join(tmpdir(), 'assets-managed-backup-'));
  t.after(async () => {
    const resolved = path.resolve(folder);
    assert.equal(path.dirname(resolved), path.resolve(tmpdir()));
    await rm(resolved, {recursive:true, force:true, maxRetries:2});
  });
  return folder;
}

async function site({ASSETS_INGEST_CONFIG, ASSETS_TEAM_CONFIG, ASSETS_STATE_DIR}) {
  const ingest = await createIngestAPI({configFile:ASSETS_INGEST_CONFIG, defaultStateDir:ASSETS_STATE_DIR, staticRoot});
  const team = ASSETS_TEAM_CONFIG && await createTeamAPI({configFile:ASSETS_TEAM_CONFIG, staticRoot});
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (team && url.pathname === '/api/workbench') return void team(request, response);
    ingest(request, response, url.pathname).then(handled => {
      if (!handled) response.writeHead(404).end();
    }, error => response.destroy(error));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  return {
    async send(route, status, method = 'GET', data, headers = {}) {
      const raw = Buffer.isBuffer(data);
      const response = await fetch(base + route, {
        method, headers:{...(data !== undefined ? {'Content-Type':raw ? 'application/octet-stream' : 'application/json'} : {}), ...headers},
        body:raw ? data : JSON.stringify(data)
      });
      const body = response.headers.get('Content-Type')?.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer());
      assert.equal(response.status, status, JSON.stringify(body));
      return body;
    },
    close() {
      return new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
  };
}

test('offline backup restores publication receipts, draft inputs and shared reviews in a fresh runnable state location', async t => {
  const folder = await scratch(t);
  const settings = {
    ASSETS_INGEST_CONFIG:path.join(folder, 'ingest-config.json'),
    ASSETS_TEAM_CONFIG:path.join(folder, 'team-config.json')
  };
  await writeFile(settings.ASSETS_INGEST_CONFIG, JSON.stringify({stateDir:'assets', projects:[{...scope, assetRoot:'/demo-a/'}]}));
  await writeFile(settings.ASSETS_TEAM_CONFIG, JSON.stringify({stateFile:'team-data.json', projects:[scope], users:[{id:'artist', name:' artist '}]}));
  const source = await site(settings);
  const model = await readFile(path.join(staticRoot, 'demo-a', 'assets', 'crate-standard.glb'));
  const draftModel = await readFile(path.join(staticRoot, 'demo-a', 'assets', 'crate-light.glb'));
  let published, draft, publishRequest, receipt;
  const publishHeader = {'Idempotency-Key':'snapshot-fixture'};
  try {
    published = batchRoute + '/' + (await source.send(batchRoute, 201, 'POST', scope)).batchId;
    await source.send(published + '/files/model', 201, 'PUT', model, {'X-File-Name':'crate-standard.glb'});
    await source.send(published + '/plan', 200, 'PUT', {
      versions:[{id:'standard', name:'木箱', label:'标准版', modelFileId:'model'}], bindings:[]
    }, {'If-Match':'"0"'});
    const {validationId, revision} = await source.send(published + '/validate', 200, 'POST', {revision:1});
    publishRequest = {validationId, revision};
    receipt = await source.send(published + '/publish', 200, 'POST', publishRequest, publishHeader);
    draft = batchRoute + '/' + (await source.send(batchRoute, 201, 'POST', scope)).batchId;
    await source.send(draft + '/files/draft-model', 201, 'PUT', draftModel, {'X-File-Name':'crate-light.glb'});
    await source.send(reviewRoute, 200, 'POST', {type:'tag', assetId:receipt.published[0].objectId, tag:'已核对'});
  } finally { await source.close(); }

  const output = path.join(folder, 'backup');
  const sourceBefore = await readFile(path.join(folder, 'assets', 'state.json'));
  const saved = await command(['backup', '--output', output], settings);
  assert.equal(saved.blobs, 2);
  assert.equal(saved.sharedReviews, true);
  assert.deepEqual(await readFile(path.join(folder, 'assets', 'state.json')), sourceBefore);
  assert.equal((await command(['verify', '--backup', output])).blobs, 2);

  const destination = path.join(folder, 'restored');
  const restoreArgs = ['restore', '--backup', output, '--output', destination];
  const recovered = await command(restoreArgs);
  assert.equal(recovered.path, path.join(destination, 'state'));
  assert.deepEqual(await readFile(path.join(recovered.path, 'ingest', 'state.json')), sourceBefore);
  await assert.rejects(command(restoreArgs), /EEXIST/);
  const restored = await site(recovered.environment);
  try {
    assert.deepEqual(await restored.send(published + '/publish', 200, 'POST', publishRequest, publishHeader), receipt);
    assert.deepEqual(await restored.send(overlay + digest(model) + '.glb', 200), model);
    assert.deepEqual(await restored.send(draft + '/files/draft-model/preview', 200), draftModel);
    assert.deepEqual((await restored.send(reviewRoute, 200)).assets[receipt.published[0].objectId].tags, ['已核对']);
  } finally { await restored.close(); }
});

test('backup captures original and derivative closure and rejects active state and damaged output', async t => {
  const folder = await scratch(t);
  const stateDir = path.join(folder, 'source');
  const blobs = path.join(stateDir, 'blobs');
  await mkdir(blobs, {recursive:true});
  const data = ['original bytes', 'preview bytes', 'unreferenced bytes'];
  const [original, preview, orphan] = data.map(value => digest(value) + '.png');
  for (const [index, name] of [original, preview, orphan].entries()) await writeFile(path.join(blobs, name), data[index]);
  await writeFile(path.join(stateDir, 'state.json'), JSON.stringify({schema:1, publications:[], batches:[{files:[{
    metadata:{sha256:original.slice(0, 64)}, original, preview:{filename:preview, digest:preview.slice(0, 64)}
  }]}]}));
  const output = path.join(folder, 'backup');
  const args = ['backup', '--output', output];
  const env = {ASSETS_STATE_DIR:stateDir};
  const lock = await claimStateOwnership({ingestDirectory:stateDir});
  try {
    await assert.rejects(command(args, env), /in use|locked|正在使用/i);
    await assert.rejects(access(output), {code:'ENOENT'});
  } finally { await lock.release(); }

  const result = await command(args, env);
  assert.equal(result.blobs, 2);
  assert.equal(result.sharedReviews, false);
  await assert.rejects(access(path.join(result.path, 'ingest', 'blobs', orphan)), {code:'ENOENT'});
  assert.equal(await readFile(path.join(blobs, orphan), 'utf8'), data[2]);

  await writeFile(path.join(result.path, 'ingest', 'blobs', preview), 'changed fixture');
  await assert.rejects(command(['verify', '--backup', output]), /备份文件摘要不匹配/);
  const restore = path.join(folder, 'restore');
  await assert.rejects(command(['restore', '--backup', output, '--output', restore]), /备份文件摘要不匹配/);
  await assert.rejects(access(restore), {code:'ENOENT'});
});

test('a source with missing state or a missing referenced blob cannot publish a snapshot', async t => {
  const folder = await scratch(t);
  const stateDir = path.join(folder, 'source');
  const blobs = path.join(stateDir, 'blobs');
  await mkdir(blobs, {recursive:true});
  const name = digest('old bytes') + '.glb';
  await writeFile(path.join(blobs, name), 'old bytes');
  const output = path.join(folder, 'backup');
  const args = ['backup', '--output', output];
  const env = {ASSETS_STATE_DIR:stateDir};
  await assert.rejects(command(args, env), /入库状态文件缺失/);
  await assert.rejects(access(output), {code:'ENOENT'});

  const state = {schema:1, batches:[], publications:[{blobs:[digest('missing bytes') + '.glb']}]};
  await writeFile(path.join(stateDir, 'state.json'), JSON.stringify(state));
  await assert.rejects(command(args, env), /ENOENT/);
  await assert.rejects(access(output), {code:'ENOENT'});
  assert.equal(await readFile(path.join(blobs, name), 'utf8'), 'old bytes');
});

test('near-limit shared configuration remains readable after backup, verification and restore', async t => {
  const folder = await scratch(t);
  const stateDir = path.join(folder, 'source');
  await mkdir(stateDir);
  const teamConfig = path.join(folder, 'configured-team.json');
  const users = Array.from({length:1250}, (_, index) => ({
    id:`artist-${index}`, name:'旧资产贡献人'.repeat(4)
  }));
  const config = {stateFile:'previous-team-state.json', projects:[scope], users};
  const compact = Buffer.from(JSON.stringify(config));
  const configLimit = 128 * 1024;
  assert(compact.length < configLimit && compact.length > configLimit * 0.9);
  assert(Buffer.byteLength(JSON.stringify(config, null, 2)) > configLimit);
  await writeFile(teamConfig, compact);

  const output = path.join(folder, 'backup');
  const saved = await command(['backup', '--output', output], {ASSETS_STATE_DIR:stateDir, ASSETS_TEAM_CONFIG:teamConfig});
  const portable = await readFile(path.join(saved.path, 'team', 'config.json'));
  assert(portable.length <= configLimit);
  assert.deepEqual(JSON.parse(portable).users, users);
  assert.equal((await command(['verify', '--backup', output])).sharedReviews, true);
  const recovered = await command(['restore', '--backup', output, '--output', path.join(folder, 'restored')]);
  const restored = await site(recovered.environment);
  try { assert.equal((await restored.send(reviewRoute, 200)).mode, 'shared'); }
  finally { await restored.close(); }
});
