import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewDraft, settingsDraft, saveSettingsDraft, readSettingsDraft, settingsImpact } from '../public/automation-draft.js';

const item = { id: 'video', createdAt: '2026-01-01', status: 'pending', title: '原标题', caption: '一\r\n二',
  contentDeclaration: 'ai-generated', sourceSize: 22, sourceMtime: 21 };
const config = { accountId: 'test', reviewWorkspace: '甲', reviewSince: '2025-01-01', publishChannel: 'openapi',
  openApiAccountKey: 'fingerprint', openApiWorkspace: '甲' };
const next = { title: '新标题', caption: '新文案' };

function storage(t) {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const values = new Map();
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
    getItem: key => values.get(key) ?? null
  } });
  t.after(() => {
    if (before) Object.defineProperty(globalThis, 'sessionStorage', before);
    else delete globalThis.sessionStorage;
  });
  return values;
}

test('只暂存改动过的标题和正文，不恢复审批授权、投稿信息与上次排期', t => {
  const stored = storage(t);
  const draft = reviewDraft(item, config);
  assert.equal(draft.changed({ ...item, caption: '一\n二' }), false);
  assert.equal(draft.save({ ...next, reviewed: true, scheduledAt: 'tomorrow', upload: 'receipt' }), true);
  const raw = Array.from(stored.values())[0];
  assert.doesNotMatch(raw, /reviewed|tomorrow|receipt/);
  assert.deepEqual(reviewDraft(item, config).read(), next);
  assert.equal(draft.save(item), true);
  assert.equal(stored.size, 0);
});

test('未保存的声明可以单独恢复，不能覆盖已有声明或替用户勾选审批', t => {
  const stored = storage(t);
  const original = { ...item, contentDeclaration: '' };
  const draft = reviewDraft(original, config);
  assert.equal(draft.changed(draft.base), false);
  const data = { ...draft.base, contentDeclaration: 'ai-generated' };
  assert.equal(draft.save({ ...data, reviewed: 'on' }), true);
  assert.deepEqual(draft.read(), data);
  assert.equal(reviewDraft(item, config).read(), null);
  assert.equal(reviewDraft({ ...original, aiGenerated: true }, config).read(), null);
  const [key, raw] = [...stored][0];
  stored.set(key, JSON.stringify({ ...JSON.parse(raw), contentDeclaration: 'unrecognized' }));
  assert.equal(draft.read(), null);
  assert.equal(draft.save(draft.base), true);
  assert.equal(stored.size, 0);
});

test('来源、审批状态、工作区、账号指纹、已保存文案变化后不自动套用缓存', t => {
  storage(t);
  assert.ok(reviewDraft(item, config).save(next));
  for (const key of Object.keys(item))
    assert.equal(reviewDraft({ ...item, [key]: 'changed' }, config).read(), null, key);
  for (const key of Object.keys(config))
    assert.equal(reviewDraft(item, { ...config, [key]: 'changed' }).read(), null, key);
  assert.deepEqual(reviewDraft(item, { ...config, dailyTime: '21:00' }).read(), next);
  reviewDraft(item, config).clear();
  assert.equal(reviewDraft(item, config).read(), null);
});

test('暂存被禁用、容量不足、内容损坏或过长均允许继续正常编辑', t => {
  const stored = storage(t);
  const draft = reviewDraft(item, config);
  draft.save(next);
  const key = [...stored.keys()][0], data = JSON.parse(stored.get(key));
  for (const caption of [null, {}, 1234, 'x'.repeat(2001)]) {
    stored.set(key, JSON.stringify({ ...data, caption }));
    assert.equal(draft.read(), null);
  }
  stored.set(key, '{');
  assert.equal(draft.read(), null);
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get() { throw new Error('unavailable'); } });
  assert.equal(draft.save(next), false);
  assert.equal(draft.read(), null);
  assert.equal(draft.clear(), false);
  assert.equal(draft.changed(next), true);
});

test('设置暂存绑定原账号和目录，不同版本不得继承，官方通道只保留本来的浏览器设置', t => {
  const stored = storage(t);
  const current = { ...config, folder: 'videos', dailyTime: '20:00', browserId: '', enabled: true };
  const changes = { ...current, dailyTime: '21:00', browserId: 'different-browser', enabled: false };
  const draft = settingsDraft(current, changes);
  assert.equal(settingsDraft(current, current), null);
  assert.deepEqual(draft.data, { dailyTime: '21:00', browserId: '', folder: 'videos' });
  assert.ok(saveSettingsDraft(draft));
  assert.deepEqual(readSettingsDraft(current), draft);
  for (const key of ['accountId', 'folder', 'dailyTime', 'reviewSince', 'reviewWorkspace', 'openApiAccountKey'])
    assert.equal(readSettingsDraft({ ...current, [key]: 'other' }), null);
  const hint = settingsImpact({ config: current, items: [{ status: 'approved' }, { status: 'pending' }] }, draft, true);
  assert.match(hint, /将暂停/);
  assert.match(hint, /1 条已批准/);
  assert.ok(saveSettingsDraft(null));
  assert.equal(stored.size, 0);
});
