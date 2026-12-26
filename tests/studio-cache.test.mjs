import { test } from 'node:test';
import assert from 'node:assert/strict';
import { studioKey, studioCache, readStudioCache, legacyStudioKey } from '../public/studio-cache.js';
import { newVideo } from '../workbuddy/connector/lib/video-projects.mjs';
import { createVideoStudio } from '../public/video-studio.js';
import { esc } from '../public/workspace-ui.js';

function memory() {
  const map = new Map();
  return { getItem:key => map.get(key) ?? null, setItem:(key,value) => map.set(key,value), removeItem:key => map.delete(key) };
}
const account = '橘猫';
const project = { ...newVideo('kitten'), id:'movie', updatedAt:'2026-03-10T15:00:00Z', asset:'first.mp4',
  localVideo:{ sha256:'a'.repeat(64), path:'first.mp4', fileName:'原始片名.mp4', size:142, duration:8.502, width:720, height:1286 },
  aiGenerated:true, generationReceipt:{ enabled:true }, sourceMediaTaskId:'task-1', sourceProductionId:'daily-1' };
const state = { account, videos:[project] };

test('制作台恢复镜头和新成片，平台回执只来自工作区，原有声明与旧文件的哈希不会被缓存覆盖', () => {
  const storage = memory(), key = studioKey(account);
  const edited = { ...structuredClone(project), title:'未保存', aiGenerated:false };
  edited.shots[0].seconds = '';
  edited.shots[0].reviewNotes = '待对照原视频';
  edited.localVideo.sha256 = 'b'.repeat(64);
  const raw = studioCache(account,edited);
  for (const field of ['generationReceipt','sourceMediaTaskId','sourceProductionId'])
    assert.equal(Object.hasOwn(JSON.parse(raw).project,field),false);
  storage.setItem(key,raw);
  const entry = readStudioCache(state,storage);
  assert.equal(entry.project.title,'未保存');
  assert.equal(entry.project.aiGenerated,true);
  assert.equal(entry.project.shots[0].seconds,'');
  assert.equal(entry.project.shots[0].reviewNotes,'待对照原视频');
  assert.deepEqual(entry.project.localVideo,project.localVideo);
  edited.asset = edited.localVideo.path = 'recent.mp4';
  storage.setItem(key,studioCache(account,edited));
  assert.deepEqual(readStudioCache(state,storage).project.localVideo,edited.localVideo);
  assert.equal(readStudioCache({account:'另一个账号',videos:[]},storage),null);
});

test('损坏或跨账号的制作暂存可导出，旧版仅恢复工作区中版次一致的记录', () => {
  const storage = memory();
  const old = JSON.stringify({ version:1, project });
  storage.setItem(legacyStudioKey,old);
  assert.equal(readStudioCache(state,storage).source,legacyStudioKey);
  assert.equal(readStudioCache(state,storage).project.id,project.id);
  for (const videos of [[],[{...project,updatedAt:'new'}]]) {
    assert.ok(readStudioCache({account,videos},storage).problem);
    assert.equal(storage.getItem(legacyStudioKey),old);
  }
  for (const raw of ['{', 'null', '[]', studioCache('another',project),
    JSON.stringify({version:2,account,project:{shots:[null]}}),
    JSON.stringify({version:2,account,project:{shots:[{id:'x'},{id:'x'}]}})]) {
    storage.setItem(studioKey(account),raw);
    assert.ok(readStudioCache(state,storage).problem);
    assert.equal(storage.getItem(studioKey(account)),raw);
  }
});

test('制作台延迟读取账号，切换不串表单，清除编辑只影响对应工作区，列表显示真实成片时长', t => {
  globalThis.sessionStorage = memory();
  globalThis.document = { addEventListener() {}, querySelector:() => null };
  globalThis.window = { addEventListener() {} };
  t.after(() => { delete globalThis.document; delete globalThis.window; delete globalThis.sessionStorage; });
  let workspace = { account:'初始缓存', videos:[] };
  const studio = createVideoStudio({getState:()=>workspace,esc});
  for (const name of [account,'布偶']) {
    sessionStorage.setItem(studioKey(name),studioCache(name,{...newVideo('kitten'),title:name+'专属草稿'}));
  }
  workspace = state;
  studio.reset({ preserveEditor:true });
  assert.match(studio.render(),/橘猫专属草稿/);
  assert.match(studio.render(),/成片 8.502 秒/);
  workspace = { account:'布偶', videos:[] };
  studio.unmount();
  assert.doesNotMatch(studio.render(),/橘猫专属草稿/);
  assert.match(studio.render(),/布偶专属草稿/);
  studio.reset();
  assert.equal(sessionStorage.getItem(studioKey('布偶')),null);
  workspace = state;
  assert.match(studio.render(),/橘猫专属草稿/);
});
