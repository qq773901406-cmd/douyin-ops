import { browserUploadReview, dailyPreview, dailyPublicationUnclear, previewConflict, shanghaiDay, validReviewDay } from '../shared/automation-model.mjs';

const labels = { selecting: '选品中', rendering: '制作中', publishing: '发布中', preview: '预览成片', submitted: '已提交待审核', published: '已确认发布', failed: '已停止', uncertain: '结果待核实', skipped: '今日已跳过' };
export const platformLabels = { published: '已发布', pending: '审核中', rejected: '未通过', unknown: '状态待确认' };
export { previewConflict };
export const platformState = run => !dailyPreview(run) && Object.hasOwn(platformLabels, run.platformReview?.state) && Number.isFinite(Date.parse(run.platformObservedAt || run.platformReview?.observedAt)) ? run.platformReview.state : '';
export const needsReconcile = run => !dailyPreview(run) && (dailyPublicationUnclear(run) ||
  run.status === 'submitted' && !['published', 'rejected'].includes(platformState(run)));
export const runTitle = run => run.title || (run.productionMode === 'ai-pet' ? 'AI 萌宠有声视频' : run.sourceMode === 'news' ? '每日资讯速览' : '每日商品介绍');
export function runLabel(run) {
  if (previewConflict(run)) return '预览与投稿标记冲突';
  const upload = browserUploadReview(run);
  if (upload) return upload === 'draft' ? '已上传 · 待核对草稿' : '上传结果待核实';
  if (dailyPublicationUnclear(run)) return '提交结果待核实';
  if (run.status === 'selecting' && run.productionMode === 'ai-pet') return '采集萌宠参考中';
  if (run.status === 'selecting' && run.sourceMode === 'news') return '整理资讯中';
  return run.status === 'submitted' && platformState(run) ? '已提交' : labels[run.status] || run.status;
}

const pageSize = 12;
export const recordFilters = { all: '全部', review: '待核实或审核', problems: '异常', submitted: '已提交', preview: '预览' };
export const recordSources = { all: '全部内容', pet: 'AI 萌宠', news: '资讯图卡', products: '商品图卡', other: '未标明来源' };
export const recordTriggers = { all: '全部触发方式', scheduler: '定时触发', preview: '仅预览', other: '其他或未标明' };
export const recordSource = run => run.productionMode === 'ai-pet' ? 'pet' : run.sourceMode === 'news' ? 'news' :
  run.sourceMode === 'products' ? 'products' : 'other';
// A preview never counts as scheduled evidence, including inconsistent legacy
// rows. A scheduler attempt is distinct from a confirmed submission.
export const recordTrigger = run => dailyPreview(run) ? 'preview' :
  run.trigger === 'scheduler' ? 'scheduler' : 'other';
export const pendingReview = (run, resolution) => previewConflict(run) || needsReconcile(run) || run.generationState === 'uncertain' && !resolution?.abandoned;

function dateWords(day) {
  if (!validReviewDay(day)) return '';
  const [year, month, date] = day.split('-');
  return `${day} ${year}/${month}/${date} ${year}/${+month}/${+date} ${year}年${+month}月${+date}日`;
}

function matches(run, terms, trigger, source, review) {
  if (!terms.length) return true;
  const started = Date.parse(run.startedAt);
  const day = Number.isFinite(started) && Math.abs(started) < 8.64e15 - 86400000 ? shanghaiDay(started) : '';
  const sources = [run.sourceArticles, run.sourceReferences].filter(Array.isArray).flat();
  const content = [run.id, runTitle(run), dateWords(run.day), day !== run.day && dateWords(day) || '',
    run.message, run.binding?.accountId, run.workspaceAccount,
    run.boundWorkId, run.platformWorkId, run.platformUrl, run.publishedUrl, run.draftId, run.videoId, run.sha256,
    runLabel(run), platformLabels[review], recordTriggers[trigger], recordSources[source],
    ...sources.map(row => row?.title)].join(' ').normalize('NFKC').toLowerCase();
  return terms.every(term => content.includes(term));
}

export function dailyPage(runs, resolutions, { query = '', source = 'all', trigger = 'all', group = 'all', page = 1, locate = '' } = {}) {
  const terms = query.normalize('NFKC').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const counts = Object.fromEntries(Object.keys(recordFilters).map(key => [key, 0]));
  const rows = [];
  for (let i = runs.length - 1; i >= 0; --i) {
    const run = runs[i], mode = recordSource(run), origin = recordTrigger(run);
    if (source !== 'all' && source !== mode || trigger !== 'all' && trigger !== origin) continue;
    const review = platformState(run);
    if (!matches(run, terms, origin, mode, review)) continue;
    const flags = { all: true, review: pendingReview(run, resolutions.get(run.id)),
      problems: previewConflict(run) || ['failed', 'uncertain'].includes(run.status) || review === 'rejected',
      submitted: origin !== 'preview' && ['submitted', 'published'].includes(run.status), preview: origin === 'preview' };
    for (const key in flags) if (flags[key]) ++counts[key];
    if (flags[group]) rows.push(run);
  }
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const located = locate ? rows.findIndex(run => run.id === locate) : -1;
  page = located >= 0 ? 1 + Math.floor(located / pageSize) : Math.min(pages, Math.max(1, Number.isSafeInteger(page) ? page : 1));
  const start = (page - 1) * pageSize;
  return { rows: rows.slice(start, start + pageSize), counts, pages, page, total: rows.length,
    from: rows.length ? start + 1 : 0, to: Math.min(rows.length, start + pageSize) };
}
