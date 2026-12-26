import assert from 'node:assert/strict';
import test from 'node:test';
import { oldPlannerKey, plannerKey, plannerCache, readPlannerCache } from '../public/planner-cache.js';
import { blank, editDraft } from '../public/planner-model.js';
import { createPublishPlanner } from '../public/publish-planner.js';

function memory() {
  const map = new Map();
  return { getItem:key => map.get(key) ?? null, setItem:(key, value) => map.set(key, value), removeItem:key => map.delete(key) };
}
const draft = { id:'original', pubTitle:'本机原稿', status:'待检查', asset:'cat.mp4', platformWorkId:'saved', aiGenerated:true };
const state = { account:'账号一', drafts:[draft] };

test('选择新视频后刷新保留文件名和哈希，旧缓存不能把另一条片的回执带入表单', () => {
  const storage = memory(), path = 'test.mov';
  const upload = { path, fileName:'原文件.mov', size:1200, sha256:'b'.repeat(64) };
  const row = { ...draft, localVideo:{ ...upload, path:draft.asset, sha256:'c'.repeat(64) } };
  const current = { ...state, drafts:[row] };
  const values = { ...editDraft(row), asset:path, localVideo:upload };
  const key = plannerKey(state.account);
  const raw = plannerCache(state.account, row.id, JSON.stringify(row), values);
  storage.setItem(key,raw);
  assert.deepEqual(readPlannerCache(current,storage).values.localVideo,upload);
  const stale = JSON.parse(raw);
  stale.values.localVideo.path = 'unrelated.mov';
  storage.setItem(key,JSON.stringify(stale));
  assert.ok(readPlannerCache(current,storage).problem);
  delete stale.values.localVideo;
  storage.setItem(key,JSON.stringify(stale));
  assert.equal(readPlannerCache(current,storage).values.localVideo,undefined);
  stale.values.asset = row.asset;
  stale.values.localVideo = { ...upload, path:row.asset };
  storage.setItem(key,JSON.stringify(stale));
  assert.deepEqual(readPlannerCache(current,storage).values.localVideo,row.localVideo);
});

test('草稿暂存按工作区隔离，恢复草稿时平台字段来自当前记录并识别并发修改', () => {
  const storage = memory();
  const values = { ...editDraft(draft), pubTitle:'本机编辑', platformWorkId:'other', sourceEditionId:'elsewhere', aiGenerated:false };
  const raw = plannerCache(state.account, draft.id, JSON.stringify(draft), values);
  storage.setItem(plannerKey(state.account), raw);
  for (const key of ['platformWorkId', 'sourceEditionId', 'aiGenerated']) assert.ok(!Object.hasOwn(JSON.parse(raw).values,key));
  assert.equal(readPlannerCache({ ...state, account:'账号二' },storage),null);
  assert.equal(readPlannerCache(state,storage).stale,false);
  const entry = readPlannerCache({ ...state, drafts:[{ ...draft, platformWorkId:'changed' }] },storage);
  assert.equal(entry.values.platformWorkId,'changed');
  assert.equal(entry.values.sourceEditionId,undefined);
  assert.equal(entry.values.aiGenerated,true);
  assert.equal(entry.values.pubTitle,'本机编辑');
  assert.equal(entry.stale,true);
  assert.equal(readPlannerCache({ ...state, drafts:[] },storage).stale,true);
  assert.equal(storage.getItem(plannerKey(state.account)),raw);
});

test('兼容旧版暂存只自动恢复匹配原稿，未匹配或损坏的原文不会被删除', () => {
  const storage = memory();
  const raw = JSON.stringify({ id:draft.id, baseline:JSON.stringify(draft), values: { ...editDraft(draft), caption:'旧版暂存' } });
  storage.setItem(oldPlannerKey, raw);
  assert.equal(readPlannerCache(state,storage).values.caption,'旧版暂存');
  assert.ok(readPlannerCache({ ...state, drafts:[] },storage).problem);
  assert.equal(storage.getItem(oldPlannerKey),raw);
  for (const invalid of ['{', 'null', '{}', JSON.stringify({ account:state.account, id:null, values: { asset: [] } })]) {
    storage.setItem(plannerKey(state.account),invalid);
    assert.ok(readPlannerCache(state,storage).problem);
    assert.equal(storage.getItem(plannerKey(state.account)),invalid);
  }
});

test('切换账号后编辑器不会带出其他账号的暂存内容，切回可恢复，显式重置只清除当前账号', t => {
  const storage = memory();
  let workspace = { account:'账号一', drafts:[], metrics:[] };
  globalThis.document = { addEventListener() {} };
  globalThis.window = { addEventListener() {} };
  globalThis.sessionStorage = storage;
  t.after(() => { delete globalThis.document; delete globalThis.window; delete globalThis.sessionStorage; });
  for (const account of ['账号一','账号二'])
    storage.setItem(plannerKey(account), plannerCache(account, null, null, { ...blank(), pubTitle:account + '未保存' }));
  const planner = createPublishPlanner({ getState:() => workspace });
  assert.match(planner.render(),/账号一未保存/);
  workspace = { ...workspace, account:'账号二' };
  planner.reset({ preserveEditor:true });
  assert.doesNotMatch(planner.render(),/账号一未保存/);
  assert.match(planner.render(),/账号二未保存/);
  planner.reset();
  assert.equal(storage.getItem(plannerKey('账号二')), null);
  workspace = { ...workspace, account:'账号一' };
  assert.match(planner.render(),/账号一未保存/);
});
