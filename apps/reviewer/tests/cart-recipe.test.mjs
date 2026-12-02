import test from 'node:test';
import assert from 'node:assert/strict';
import {captureCartRecipe, isCartEntry, resolveCartRecipe} from '../shared/cart-recipe.mjs';
import {createDownloadCart} from '../shared/download-cart.mjs';

const hash = char => char.repeat(64);
const scope = {projectId:'collection-a', datasetId:'release-1'};

function fixture() {
  const textures = [{id:'blue', label:'Blue', materialLabel:'Wood', materialIndex:0, channel:'baseColor',
    url:'/assets/light-blue.png', sourceUrl:'/assets/full-blue.png', sourceSha256:hash('a')}];
  const motions = [{id:'sway', index:1, label:'Sway', url:'/assets/sway.glb'},
    {id:'bounce', index:0, label:'Bounce', url:'/assets/bounce.glb'}];
  const shaders = [{id:'paper', label:'Paper', materialLabel:'Wood', materialIndex:0, mode:'pbr', unityShaderId:'paper-v1'}];
  const version = {id:'standard', label:'Standard', url:'/assets/model.glb', textures, motions, shaders};
  const asset = {id:'crate', name:'Crate', versions:[version]};
  const recipe = captureCartRecipe({asset, version, textures, motions, shaders, nativeClips:[{index:0, label:'Turn'}],
    defaultClipKey:'motion:sway', defaultClipName:'Sway',
    approvedSources:{model:hash('b'), textures:[null], motions:[hash('c'), hash('d')],
      preview:{model:hash('b'), textures:[hash('e')], motions:[hash('c'),hash('d')]}}});
  return {entry:{id:'row', revision:1, scope, recipe}, asset, version};
}

test('cart records exact choices and hashes without URLs or baked model data', () => {
  const {entry, asset, version} = fixture();
  const restored = JSON.parse(JSON.stringify(entry));
  assert.equal(isCartEntry(restored), true);
  assert.doesNotMatch(JSON.stringify(restored), /\/assets\/|approvedBytes|sourceUrl|modelUrl/);
  version.url = '/assets/moved-model.glb';
  version.motions.reverse();
  const row = resolveCartRecipe(restored, asset);
  assert.equal(row.projectId, scope.projectId);
  assert.equal(row.datasetId, scope.datasetId);
  assert.equal(row.version.url, '/assets/moved-model.glb');
  assert.equal(row.version.previewSha256, hash('b'));
  assert.equal(row.version.sourceSha256, hash('b'));
  assert.equal(row.version.textures[0].previewSha256, hash('e'));
  assert.equal(row.textures[0].sourceSha256, hash('a'));
  assert.deepEqual(row.motions.map(motion => motion.id), ['sway', 'bounce']);
  assert.equal(row.defaultClipIndex, 1);
  assert.equal(row.defaultClipName, 'Sway');
});

test('same IDs do not substitute changed versions, slots, shaders or motion clips', () => {
  const changes = [
    [version => { version.id = 'upgraded'; }, /版本/],
    [version => { version.previewSha256 = hash('f'); }, /模型版本的内容/],
    [version => { version.textures[0].materialIndex = 1; }, /贴图/],
    [version => { version.textures[0].channel = 'emissive'; }, /贴图/],
    [version => { version.shaders[0].unityShaderId = 'paper-v2'; }, /着色器/],
    [version => { version.motions[0].index = 2; }, /动作/]
  ];
  for (const [change, expected] of changes) {
    const {entry, asset, version} = fixture();
    change(version);
    assert.throws(() => resolveCartRecipe(entry, asset), expected);
  }
});

test('source hashes first declared after saving do not replace approved original hashes', () => {
  const {entry, asset, version} = fixture();
  delete entry.recipe.textures[0].sourceSha256;
  delete entry.recipe.motions[0].sourceSha256;
  version.motions[0].sourceSha256 = hash('f');
  const row = resolveCartRecipe(entry, asset);
  assert.equal(row.textures[0].sourceSha256, hash('a'));
  assert.equal(row.motions[0].sourceSha256, hash('f'));
  assert.equal(row.approvedSources.textures[0], undefined);
  assert.equal(row.approvedSources.motions[0], undefined);
  assert.equal(row.approvedSources.motions[1], hash('d'));
});

test('memory fallback discloses unavailable persistence and rejects stale revisions', async t => {
  let sequence = 0;
  const cart = createDownloadCart('/project-directory.json', {getIndexedDB:() => undefined, makeId:() => `row-${++sequence}`});
  t.after(() => cart.dispose());
  const {entry:{recipe}} = fixture();
  const initial = await cart.refresh();
  assert.match(initial.warning, /当前页面/);
  const first = (await cart.update({scope, recipe})).rows[0];
  const updated = (await cart.update({...first, recipe:{...recipe, assetLabel:'New label'}})).rows[0];
  assert.equal(updated.id, first.id);
  assert.equal(updated.revision, first.revision + 1);
  await assert.rejects(cart.update({id:first.id, revision:first.revision}), /已在其他标签页更新/);
  assert.deepEqual((await cart.refresh()).rows, [updated]);
  await assert.rejects(cart.update({...updated, scope:{...scope, projectId:'collection-b'}}), /已在其他标签页更新/);
  assert.deepEqual((await cart.update({id:updated.id, revision:updated.revision})).rows, []);
});
