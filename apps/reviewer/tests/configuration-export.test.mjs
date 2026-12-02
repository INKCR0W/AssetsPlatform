import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import test from 'node:test';
import {PREVIEW_LIMITS} from '../viewer.mjs';
import {inspectModel, prepareModel} from '../shared/asset-package.mjs';
import {approveSharedInputs, prepareDefaultExportRow, prepareExportRow, readConfigurationAssets} from '../shared/configuration-export.mjs';
import {animationNameHash, modelContentHash, prepareUnityConfiguration} from '../shared/unity-bundle.mjs';

const fixtureRoot = new URL('../demo-a/assets/', import.meta.url);

async function fixture(t) {
  const [model, texture] = await Promise.all([
    readFile(new URL('crate-standard.glb', fixtureRoot)), readFile(new URL('wood-blue.png', fixtureRoot))
  ]);
  const routes = new Map([['/original.glb', model], ['/original.png', texture]]);
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    const route = routes.get(request.url);
    if (typeof route === 'function') route(response);
    else if (route) response.end(route);
    else response.writeHead(404).end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const {materials, clips} = inspectModel(model, {configuration:true});
  const row = {
    projectId:'demo-a', datasetId:'example-v1',
    asset:{id:'crate', name:'木箱'}, version:{id:'standard', label:'标准版', url:`${base}/preview.glb`, sourceUrl:`${base}/original.glb`},
    textures:[{id:'blue', label:'蓝纹', url:`${base}/preview.png`, sourceUrl:`${base}/original.png`, mimeType:'image/png',
      materialIndex:0, materialLabel:materials[0].label, channel:'baseColor'}],
    shaders:[], motions:[], nativeClips:clips, motionLabels:clips.map(clip => clip.label), defaultClipName:clips[0].label
  };
  return {model, texture, routes, requests, row};
}

test('checks and rechecks one prepared configuration against materialized original bytes', async t => {
  const {model, routes, requests, row} = await fixture(t);
  const first = await prepareExportRow(row);
  assert.deepEqual(requests, ['/original.glb','/original.png']);
  assert.equal(first.modelSha256, await modelContentHash(first.bytes));
  assert.ok(first.archiveByteLength > first.bytes.byteLength);
  assert.equal(first.defaultClipNameSha256, await animationNameHash(row.defaultClipName));
  assert.equal((await prepareExportRow(row, {checkedModelSha256:first.modelSha256})).modelSha256, first.modelSha256);

  routes.set('/original.glb', prepareModel(model, {shaders:[{materialIndex:0, mode:'unlit'}], validatePreview:false}).bytes);
  await assert.rejects(prepareExportRow(row, {checkedModelSha256:first.modelSha256}), /原件在检查后已变更/);
});

test('animated configurations with shared originals retain previous bytes and Unity import folder', async t => {
  const {model, texture, row} = await fixture(t);
  const shared = {...row, version:{...row.version, url:row.version.sourceUrl},
    textures:row.textures.map(option => ({...option, url:option.sourceUrl}))};
  const before = prepareModel(model, {clips:shared.nativeClips.map(clip => clip.index),
    textures:[{bytes:texture, mimeType:'image/png', materialIndex:0, channel:'baseColor'}], validatePreview:true});
  const legacy = await prepareUnityConfiguration({...shared, bytes:before.bytes, unityMaterials:before.unityMaterials,
    modelSha256:await modelContentHash(before.bytes), defaultClipNameSha256:await animationNameHash(before.defaultClipName)});

  const prepared = await prepareExportRow(shared);
  assert.deepEqual(prepared.bytes, before.bytes);
  assert.equal((await prepareUnityConfiguration(prepared)).details.model, legacy.details.model);
});

test('identifies a missing or changed attachment without invalidating a different configuration', async t => {
  const {routes, texture, row} = await fixture(t);
  routes.delete('/original.png');
  await assert.rejects(prepareExportRow(row), /贴图「蓝纹」.*HTTP 404/);
  assert.ok((await prepareExportRow({...row, textures:[]})).bytes.length);

  routes.set('/original.png', texture);
  await assert.rejects(prepareExportRow({...row, approvedSources:{textures:['0'.repeat(64)]}}), /贴图「蓝纹」.*内容不一致/);
});

test('rejects an over-budget original and cancels a pending original read', async t => {
  const {routes, row} = await fixture(t);
  routes.set('/original.glb', response => response.writeHead(200, {'Content-Length':PREVIEW_LIMITS.downloadBytes + 1}).end());
  await assert.rejects(prepareExportRow(row), /原始模型「木箱」.*download bytes/);

  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  routes.set('/original.glb', response => {
    response.writeHead(200).flushHeaders();
    markStarted();
  });
  const cancellation = new AbortController();
  const result = assert.rejects(prepareExportRow(row, {signal:cancellation.signal}), {name:'AbortError'});
  await started;
  cancellation.abort();
  await result;
});

test('captures observed preview hashes and only shares original hashes for identical URLs', async t => {
  const {model, texture, row} = await fixture(t);
  const sameFile = {...row.textures[0], sourceUrl:row.textures[0].url};
  const approved = await approveSharedInputs({version:row.version, model, textures:[sameFile], motions:[],
    ingredients:{textures:[{bytes:texture}], extraClips:[]}});
  assert.deepEqual(approved, {model:null, textures:[await modelContentHash(texture)], motions:[],
    preview:{model:await modelContentHash(model), textures:[await modelContentHash(texture)], motions:[]}});
});

test('unavailable WebCrypto permits read-only preview and prevents approving or exporting it', async t => {
  const {model, texture, routes, requests, row} = await fixture(t);
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', {configurable:true, value:{}});
  t.after(() => Object.defineProperty(globalThis, 'crypto', original));
  routes.set('/preview.png', texture);
  const selected = {...row.textures[0], previewSha256:'0'.repeat(64)};
  const result = await readConfigurationAssets(model, [selected], [], {modelUrl:row.version.url});
  assert.deepEqual(Buffer.from(result.textures[0].bytes), texture);
  await assert.rejects(approveSharedInputs({}), /HTTPS 或 localhost/);
  await assert.rejects(prepareExportRow(row), /HTTPS 或 localhost/);
  assert.deepEqual(requests, ['/preview.png']);
});

test('validates observed split previews when the cart has no saved original digest', async t => {
  const {model, texture, routes, requests, row} = await fixture(t);
  const sourceHash = await modelContentHash(model);
  const textureHash = await modelContentHash(texture);
  row.version = {...row.version, previewSha256:sourceHash};
  row.textures = [{...row.textures[0], previewSha256:textureHash}];
  routes.set('/preview.glb', model);
  routes.set('/preview.png', texture);

  assert.ok((await prepareExportRow(row)).bytes.length);
  assert.deepEqual(requests, ['/preview.glb', '/preview.png', '/original.glb', '/original.png']);
  const changed = prepareModel(model, {shaders:[{materialIndex:0, mode:'unlit'}], validatePreview:false}).bytes;
  routes.set('/preview.glb', changed);
  routes.set('/original.glb', changed);
  row.version.sourceSha256 = await modelContentHash(changed);
  await assert.rejects(prepareExportRow(row), /模型.*预览内容与选入清单时不一致/);

  routes.set('/original.glb', model);
  requests.length = 0;
  row.version.sourceSha256 = sourceHash;
  row.approvedSources = {model:sourceHash, textures:[textureHash]};
  assert.ok((await prepareExportRow(row)).bytes.length);
  assert.deepEqual(requests, ['/original.glb', '/original.png']);
});

test('bulk default uses the active version and matches the default editor package', async t => {
  const {model, requests, row} = await fixture(t);
  const sourceHash = await modelContentHash(model);
  const version = {...row.version, url:row.version.sourceUrl, sourceSha256:sourceHash, previewSha256:sourceHash,
    textures:row.textures, motions:[{url:'./unused.glb', index:0}], shaders:[{materialIndex:0, mode:'unlit'}]};
  const asset = {...row.asset, activeVersionId:version.id, versions:[{id:'other', url:'./wrong.glb'}, version]};

  const bulk = await prepareDefaultExportRow(asset, row);
  assert.deepEqual(requests, ['/original.glb']);
  const edited = await prepareExportRow({...row, asset, version, textures:[]});
  assert.deepEqual(bulk.bytes, edited.bytes);
  assert.equal(bulk.archiveByteLength, edited.archiveByteLength);
  assert.deepEqual((await prepareUnityConfiguration(bulk)).details, (await prepareUnityConfiguration(edited)).details);
});

test('bulk default downloads the pinned split original even without a preview file', async t => {
  const {routes, requests, row} = await fixture(t);
  const model = await readFile(new URL('cube.glb', fixtureRoot));
  routes.set('/original.glb', model);
  const version = {...row.version, sourceSha256:await modelContentHash(model)};
  const asset = {...row.asset, activeVersionId:version.id, versions:[version]};

  const bulk = await prepareDefaultExportRow(asset, row);
  assert.deepEqual(requests, ['/original.glb']);
  assert.deepEqual(Buffer.from(bulk.bytes), model);
  assert.deepEqual(bulk.motionLabels, []);
  assert.equal(bulk.defaultClipNameSha256, null);
});

test('bulk default rejects missing variants and changed model pins', async t => {
  const {model, routes, requests, row} = await fixture(t);
  const version = {...row.version, previewSha256:'0'.repeat(64)};
  const asset = {...row.asset, activeVersionId:'missing', versions:[version]};
  await assert.rejects(prepareDefaultExportRow(asset, row), /默认模型版本/);
  assert.deepEqual(requests, []);

  asset.activeVersionId = version.id;
  routes.set('/preview.glb', model);
  await assert.rejects(prepareDefaultExportRow(asset, row), /预览内容.*不一致/);
  assert.deepEqual(requests, ['/preview.glb']);

  version.url = version.sourceUrl;
  version.sourceSha256 = await modelContentHash(model);
  await assert.rejects(prepareDefaultExportRow(asset, row), /原始模型内容.*不一致/);
  assert.deepEqual(requests, ['/preview.glb', '/original.glb']);
});
