import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {MAX_ZIP_BYTES, prepareModel} from '../shared/asset-package.mjs';
import {
  animationNameHash, createUnityBundle, modelContentHash, prepareUnityConfiguration, unityConfigurationArchiveByteLength
} from '../shared/unity-bundle.mjs';

function unpackStoredEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const files = new Map();
  for (let offset = 0; view.getUint32(offset, true) === 0x04034b50;) {
    const size = view.getUint32(offset + 18, true);
    const nameLength = view.getUint16(offset + 26, true);
    const name = decoder.decode(bytes.subarray(offset + 30, offset + 30 + nameLength));
    const start = offset + 30 + nameLength + view.getUint16(offset + 28, true);
    files.set(name, bytes.subarray(start, start + size));
    offset = start + size;
  }
  return files;
}

test('mixed archives identify every row scope and preserve the same path when exported alone', async () => {
  const bytes = await readFile(new URL('../demo-b/assets/cube.glb', import.meta.url));
  const row = {projectId:'demo-a', datasetId:'example-v1', asset:{id:'same', name:'同名模型'},
    version:{id:'standard', label:'标准版'}, bytes, modelSha256:await modelContentHash(bytes),
    motionLabels:[], defaultClipName:null, defaultClipNameSha256:null};
  const second = {...row, projectId:'demo-b'};
  const decoder = new TextDecoder();
  const readManifest = files => JSON.parse(decoder.decode(files.get('manifest.json')));
  const archive = unpackStoredEntries(await createUnityBundle([row, second]));
  const manifest = readManifest(archive);
  assert.equal(manifest.format, 'asset-workbench-unity/2');
  assert.equal(manifest.projectId, undefined);
  assert.deepEqual(manifest.items.map(({projectId, datasetId}) => ({projectId, datasetId})), [
    {projectId:'demo-a', datasetId:'example-v1'}, {projectId:'demo-b', datasetId:'example-v1'}
  ]);
  assert.notEqual(manifest.items[0].model, manifest.items[1].model);
  const lone = unpackStoredEntries(await createUnityBundle([second], row));
  const loneManifest = readManifest(lone);
  assert.equal(loneManifest.format, 'asset-workbench-unity/1');
  assert.equal(loneManifest.projectId, 'demo-b');
  assert.equal(loneManifest.datasetId, 'example-v1');
  assert.equal(loneManifest.items[0].projectId, undefined);
  assert.equal(loneManifest.items[0].model, manifest.items[1].model);
  const marker = loneManifest.items[0].model.replace(/[^/]+$/, 'asset.json');
  assert.deepEqual(archive.get(marker), lone.get(marker));
  await assert.rejects(createUnityBundle([{...row, datasetId:undefined}], second), /缺少项目和数据集身份/);
});

test('per-row Unity preparation rejects a mapping that exceeds the import marker cap', async () => {
  const unityMaterials = Array.from({length:1000}, (_, materialIndex) =>
    ({materialIndex, materialMarker:`AssetsPlatformMaterial_${materialIndex}`, shaderId:'preview-shader'}));
  const row = {projectId:'demo-a', datasetId:'example-v1', asset:{id:'model', name:'模型'},
    version:{id:'v1', label:'版本'}, bytes:new Uint8Array(), modelSha256:'a'.repeat(64),
    motionLabels:[], defaultClipName:null, defaultClipNameSha256:null, unityMaterials};
  await assert.rejects(prepareUnityConfiguration(row), /着色器映射超过导入容量/);
  await assert.rejects(createUnityBundle([row]), /着色器映射超过导入容量/);
});

test('per-row byte bounds cover single and mixed archives with long UTF-8 manifest labels', async () => {
  const bytes = await readFile(new URL('../demo-b/assets/cube.glb', import.meta.url));
  const label = '组队动作 🌊 "回合"\n'.repeat(4096);
  const row = {projectId:'demo-a', datasetId:'目录一', asset:{id:'护盾', name:'同名模型'},
    version:{id:'standard', label:'标准版'}, bytes, modelSha256:await modelContentHash(bytes),
    motionLabels:[label, label], defaultClipName:label, defaultClipNameSha256:await animationNameHash(label)};
  const second = {...row, projectId:'demo-b', unityMaterials:[{
    materialIndex:0, materialMarker:'AssetsPlatformMaterial_0', shaderId:'demo-shader'
  }]};
  const configuration = await prepareUnityConfiguration(row);
  const firstBound = unityConfigurationArchiveByteLength(configuration);
  const secondBound = unityConfigurationArchiveByteLength(await prepareUnityConfiguration(second));
  assert.ok(firstBound > bytes.byteLength + new TextEncoder().encode(label).byteLength * 3);
  assert.ok((await createUnityBundle([row])).byteLength <= firstBound);
  assert.ok((await createUnityBundle([row, row])).byteLength <= firstBound * 2);
  assert.ok((await createUnityBundle([row, second])).byteLength <= firstBound + secondBound);

  const overhead = firstBound - bytes.byteLength;
  assert.equal(unityConfigurationArchiveByteLength({...configuration, bytes:{byteLength:MAX_ZIP_BYTES - overhead}}), MAX_ZIP_BYTES);
  assert.throws(() => unityConfigurationArchiveByteLength({...configuration, bytes:{byteLength:MAX_ZIP_BYTES - overhead + 1}}),
    /单个模型与导出清单超过 ZIP 容量限制/);
});

test('repeat downloads of a modified configuration get a separate Unity import path', async () => {
  const base = new URL('../demo-a/assets/', import.meta.url);
  const model = await readFile(new URL('crate-standard.glb', base));
  const texture = {bytes:await readFile(new URL('wood-blue.png', base)), mimeType:'image/png', materialIndex:0};
  const original = prepareModel(model).bytes;
  const replacement = prepareModel(model, {texture}).bytes;
  const target = {projectId:'demo-a', datasetId:'example-v1'};
  async function exportFile(bytes) {
    const modelSha256 = await modelContentHash(bytes);
    const row = {asset:{id:'crate', name:'木箱'}, version:{id:'standard', label:'标准版'},
      bytes, modelSha256, motionLabels:['目录显示名'], defaultClipName:'原地转向',
      defaultClipNameSha256:await animationNameHash('原地转向')};
    const files = unpackStoredEntries(await createUnityBundle([row], target));
    const decoder = new TextDecoder();
    const manifest = JSON.parse(decoder.decode(files.get('manifest.json')));
    const entry = manifest.items[0];
    assert.equal(entry.modelSha256, createHash('sha256').update(bytes).digest('hex'));
    assert.deepEqual(files.get(entry.model), bytes);
    const folder = entry.model.split('/')[0];
    const marker = JSON.parse(decoder.decode(files.get(folder + '/asset.json')));
    assert.deepEqual(marker, {
      format:'asset-workbench-unity/configuration/2', model:entry.model, animationCount:1,
      defaultClipNameSha256:createHash('sha256').update('原地转向', 'utf8').digest('hex')
    });
    assert.deepEqual(entry.animations, ['目录显示名']);
    assert.equal(entry.defaultClipName, '原地转向');
    return folder;
  }
  const originalPath = await exportFile(original);
  assert.equal(await exportFile(original), originalPath);
  assert.notEqual(await exportFile(replacement), originalPath);
});

test('lists each selected material and texture in the root manifest only', async () => {
  const base = new URL('../demo-a/assets/', import.meta.url);
  const bytes = await readFile(new URL('crate-light.glb', base));
  const chosen = [
    {id:'leather', label:'蓝色皮革', materialIndex:0, materialLabel:'皮革'},
    {id:'metal', label:'黑色金属', materialIndex:1, materialLabel:'金属'}
  ];
  const row = {asset:{id:'crate', name:'木箱'}, version:{id:'light', label:'轻量版'},
    bytes, modelSha256:await modelContentHash(bytes), motionLabels:[], defaultClipName:null,
    defaultClipNameSha256:null,
    textures:chosen.map(texture => ({...texture, sourceUrl:'/private/asset.png'}))};
  const files = unpackStoredEntries(await createUnityBundle([row], {projectId:'demo-a', datasetId:'example-v1'}));
  const decoder = new TextDecoder();
  const [entry] = JSON.parse(decoder.decode(files.get('manifest.json'))).items;
  assert.deepEqual(entry.textures, chosen);
  assert.equal(entry.texture, '蓝色皮革、黑色金属');
  const marker = JSON.parse(decoder.decode(files.get(entry.model.split('/')[0] + '/asset.json')));
  assert.deepEqual(marker, {
    format:'asset-workbench-unity/configuration/2', model:entry.model, animationCount:0,
    defaultClipNameSha256:null
  });
});

test('keeps 800 full names in the manifest and bounds the Unity import marker', async () => {
  const bytes = await readFile(new URL('../demo-a/assets/crate-standard.glb', import.meta.url));
  const motionLabels = Array.from({length:800}, (_, index) => 'LongAnimationVariant_'.repeat(6) + index);
  const defaultClipName = '非常长的动作名称'.repeat(5000);
  const row = {asset:{id:'crate', name:'木箱'}, version:{id:'standard', label:'标准版'},
    bytes, modelSha256:await modelContentHash(bytes), motionLabels, defaultClipName,
    defaultClipNameSha256:await animationNameHash(defaultClipName)};
  const files = unpackStoredEntries(await createUnityBundle([row], {projectId:'demo-a', datasetId:'example-v1'}));
  const decoder = new TextDecoder();
  const manifest = files.get('manifest.json');
  assert.ok(manifest.byteLength > 64 * 1024);
  const [entry] = JSON.parse(decoder.decode(manifest)).items;
  assert.deepEqual(entry.animations, motionLabels);
  assert.equal(entry.defaultClipName, defaultClipName);
  const markerBytes = files.get(entry.model.split('/')[0] + '/asset.json');
  assert.ok(markerBytes.byteLength < 1024);
  const marker = JSON.parse(decoder.decode(markerBytes));
  assert.equal(marker.animationCount, 800);
  assert.equal(marker.defaultClipNameSha256, createHash('sha256').update(defaultClipName, 'utf8').digest('hex'));
});

test('uses stable model paths across cart order and deduplicates identical archive files', async () => {
  const bytes = await readFile(new URL('../demo-a/assets/crate-light.glb', import.meta.url));
  const scope = {projectId:'demo-a', datasetId:'example-v1'};
  const modelSha256 = await modelContentHash(bytes);
  const first = {asset:{id:'asset-1',name:'木箱'}, version:{id:'light',label:'轻量版'},
    bytes,modelSha256,motionLabels:[],defaultClipName:null,defaultClipNameSha256:null};
  const second = {...first,asset:{id:'asset-2',name:'其它箱子'}};
  const decoder = new TextDecoder();
  const manifest = files => JSON.parse(decoder.decode(files.get('manifest.json')));
  const ordered = unpackStoredEntries(await createUnityBundle([first,second],scope));
  const reordered = unpackStoredEntries(await createUnityBundle([second,first,first],scope));
  const [firstPath,secondPath] = manifest(ordered).items.map(item => item.model);
  assert.notEqual(firstPath,secondPath);
  assert.deepEqual(manifest(reordered).items.map(item => item.model),[secondPath,firstPath,firstPath]);
  assert.equal([...reordered.keys()].filter(path => path.endsWith('.glb')).length,2);
  const otherScope = unpackStoredEntries(await createUnityBundle([first],{...scope,datasetId:'other'}));
  assert.notEqual(manifest(otherScope).items[0].model,firstPath);
});

test('writes a compact native shader mapping for Unity and records selected channels in the manifest', async () => {
  const base = new URL('../demo-a/assets/', import.meta.url);
  const original = await readFile(new URL('crate-light.glb',base));
  const texture = {id:'night',label:'窗户发光图',materialIndex:0,materialLabel:'木材',channel:'emissive'};
  const shader = {id:'unity-wood',label:'木箱 Shader',materialIndex:0,materialLabel:'木材',mode:'pbr',unityShaderId:'Prop.Wood'};
  const {bytes,unityMaterials} = prepareModel(original,{
    shaders:[shader], textures:[{...texture,bytes:await readFile(new URL('wood-blue.png',base)),mimeType:'image/png'}]
  });
  const modelSha256 = await modelContentHash(bytes);
  const row = {asset:{id:'crate',name:'木箱'},version:{id:'light',label:'轻量版'},bytes,modelSha256,
    motionLabels:[],defaultClipName:null,defaultClipNameSha256:null,
    textures:[texture],shaders:[shader],unityMaterials};
  const scope = {projectId:'demo-a',datasetId:'example-v1'};
  const files = unpackStoredEntries(await createUnityBundle([row],scope));
  const decoder = new TextDecoder();
  const [entry] = JSON.parse(decoder.decode(files.get('manifest.json'))).items;
  assert.deepEqual(entry.textures,[texture]);
  assert.deepEqual(entry.shaders,[shader]);
  const folder = entry.model.split('/')[0];
  const marker = JSON.parse(decoder.decode(files.get(`${folder}/asset.json`)));
  assert.deepEqual(marker,{format:'asset-workbench-unity/configuration/3',model:entry.model,
    animationCount:0,defaultClipNameSha256:null,modelSha256,unityMaterials});
  await assert.rejects(createUnityBundle([{...row,unityMaterials:[...unityMaterials,...unityMaterials]}],scope),/材质槽重复/);
});

test('omits the native animation array when all animations are deselected', async () => {
  const model = await readFile(new URL('../demo-a/assets/crate-standard.glb', import.meta.url));
  const prepared = prepareModel(model, {clips:[]});
  const view = new DataView(prepared.bytes.buffer, prepared.bytes.byteOffset, prepared.bytes.byteLength);
  const jsonBytes = view.getUint32(12, true);
  const document = JSON.parse(new TextDecoder().decode(prepared.bytes.subarray(20, 20 + jsonBytes)));
  assert.equal(Object.hasOwn(document, 'animations'), false);
  assert.equal(prepared.animationData, null);
  assert.equal(prepared.defaultClipName, null);
});
