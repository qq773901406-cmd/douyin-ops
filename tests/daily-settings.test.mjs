import test from 'node:test';
import assert from 'node:assert/strict';
import { settingChanges, settingsComparison } from '../public/daily-settings.js';

test('冲突只展示有差异的字段，分镜逐段标明，既有绑定和未变的路径不外泄', () => {
  const saved = { productionMode: 'ai-pet', browserId: 'browser-secret',
    petSettings: { firstFrames: ['private.png'], model: 'local',
      shotBriefs: ['初见', '跳起', '坐下', '回头'], shotPrompts: ['a', 'b', 'c', 'd'] } };
  const draft = structuredClone(saved);
  draft.petSettings.shotBriefs[1] = '<img onerror=1>';
  draft.petSettings.shotPrompts[3] = 'new & updated';
  draft.petSettings.firstFrames.push('second.png');
  const rows = settingChanges('production-settings', saved, draft);
  assert.deepEqual(rows, [
    { label: '首帧图片 2', saved: '未填写', draft: 'second.png' },
    { label: '镜头 2 · 动作说明', saved: '跳起', draft: '<img onerror=1>' },
    { label: '镜头 4 · 固定提示词', saved: 'd', draft: 'new & updated' }
  ]);
  const html = settingsComparison(rows);
  assert.doesNotMatch(html, /<img|private|browser-secret|shotBriefs/);
  assert.match(html, /&lt;img onerror=1&gt;/);
  assert.match(html, /new &amp; updated/);
  delete draft.petSettings.shotPrompts;
  assert.match(settingsComparison(settingChanges('production-settings', saved, draft)), /由模型生成分镜/);
});

test('执行方式、日期、RSS 和目录变化都用页面用语，并保留原有空值', () => {
  const plan = { executionMode: 'daily', executionDate: '', startTime: '06:00' };
  assert.deepEqual(settingChanges('schedule', plan, { ...plan }), []);
  assert.deepEqual(settingChanges('schedule', plan, { ...plan, executionMode: 'once', executionDate: '2026-11-03' }), [
    { label: '执行方式', saved: '每天执行', draft: '只执行一次' },
    { label: '单次日期（北京时间）', saved: '未填写', draft: '2026-11-03' }
  ]);
  assert.deepEqual(settingChanges('source', 'inbox', ''), [{ label: '商品日报目录', saved: 'inbox', draft: '未填写' }]);
  const source = { mode: 'products', feedUrl: 'test', keywords: '' };
  assert.deepEqual(settingChanges('content-source', source, { ...source, mode: 'news', keywords: '萌宠' }),
    [{ label: '内容类型', saved: '商品', draft: '资讯' }, { label: '关键词', saved: '未填写', draft: '萌宠' }]);
});
