import { esc } from './workspace-ui.js';

const names = {
  productionMode: { 'ai-pet': 'AI 萌宠有声视频', cards: '本地静音图卡' },
  mode: { news: '资讯', products: '商品' },
  executionMode: { once: '只执行一次', daily: '每天执行' }
};

// Both sides use the same normalized form model. Keep paths and multi-line
// notes literal, and never include unrelated account or connection data.
export function settingChanges(group, saved, draft) {
  const rows = [];
  function add(label, before, after, key = '') {
    const format = value => Object.hasOwn(names[key] || {}, value) ? names[key][value] : (value || '未填写');
    if (before !== after) rows.push({ label, saved: format(before), draft: format(after) });
  }
  if (group === 'source') {
    add('商品日报目录', saved, draft);
  } else if (group === 'content-source') {
    add('内容类型', saved.mode, draft.mode, 'mode');
    add('RSS 地址', saved.feedUrl, draft.feedUrl);
    add('关键词', saved.keywords, draft.keywords);
  } else if (group === 'schedule') {
    add('执行方式', saved.executionMode, draft.executionMode, 'executionMode');
    add('单次日期（北京时间）', saved.executionDate, draft.executionDate);
    add('开始时间（北京时间）', saved.startTime, draft.startTime);
  } else if (group === 'production-settings') {
    add('成片方式', saved.productionMode, draft.productionMode, 'productionMode');
    const before = saved.petSettings, after = draft.petSettings;
    add('本地剧本模型', before.model, after.model);
    add('首帧画面说明', before.visualBrief, after.visualBrief);
    const method = settings => settings.shotPrompts ? '使用固定英文提示词' : '由模型生成分镜';
    add('分镜方式', method(before), method(after));
    for (const [key, title] of Object.entries({ referenceUrls: '参考链接', firstFrames: '首帧图片', shotBriefs: '动作说明', shotPrompts: '固定提示词' })) {
      const left = before[key] || [], right = after[key] || [];
      for (let i = 0; i < Math.max(left.length, right.length); i++) {
        const label = key.startsWith('shot') ? `镜头 ${i + 1} · ${title}` : `${title} ${i + 1}`;
        add(label, left[i] || '', right[i] || '');
      }
    }
  }
  return rows;
}

export function settingsComparison(rows) {
  return rows.map(row => `<div class="daily-change">
    <strong>${esc(row.label)}</strong>
    <dl><div><dt>已保存</dt><dd>${esc(row.saved)}</dd></div>
    <div><dt>本页草稿</dt><dd>${esc(row.draft)}</dd></div></dl>
  </div>`).join('');
}
