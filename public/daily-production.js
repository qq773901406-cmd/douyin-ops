import { esc, dialog, download } from './workspace-ui.js';
import { inspectPreview } from './preview-resume.js';
import { settingChanges, settingsComparison } from './daily-settings.js';
import { newVideo, petBriefsFromVideo, kittenDuetPrompts, kittenDuetStory, petPromptIssue, actionSignature } from '../workbuddy/connector/lib/video-projects.mjs';
import { browserUploadReview, dailyPublicationUnclear, hasWorkBinding } from '../shared/automation-model.mjs';

import { dailyPage, recordFilters, recordSources, recordTriggers, recordTrigger, recordSource, platformLabels,
  platformState, pendingReview, previewConflict, needsReconcile, runTitle, runLabel } from './daily-records.js';

const scheduleLabels = { paused: '计划已暂停', running: '正在执行', waiting: '等待开始', due: '已到执行时间', done: '今日任务已结束', missed: '已错过今日时段' };
const checkLabels = { ok: '已就绪', warning: '需留意', blocked: '待处理', unknown: '待检查' };
const workLink = value => typeof value === 'string' && /^https:\/\/(?:www\.douyin\.com\/video\/\d{1,32}|v\.douyin\.com\/[A-Za-z0-9_-]{3,80}\/)$/.test(value) ? value : '';
const defaultNewsFeed = 'https://www.ithome.com/rss/';
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, dateStyle: 'short', timeStyle: 'medium' });
const when = value => value && Number.isFinite(new Date(value).getTime()) ? clock.format(new Date(value)) : '—';
function sourceLink(value) {
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : ''; } catch { return ''; }
}

const localShotLabels = {
  'verified-file': '原片哈希匹配', uncertain: '结果待核实，禁止重提', submitted: '已有提交记录，仅查询',
  queued: '上次记录为排队中', running: '上次记录为生成中', 'not-dispatched': '上次未发出点击',
  completed: '记录为已生成，待取回原片', failed: '生成异常，需核实', 'check-evidence': '文件或回执异常', unverified: '待核对',
};
const localPublicationLabels = {
  'no-receipt': '未找到发布交接回执', pending: '等待审批', approved: '排期已批准', running: '交接记录显示执行中',
  submitting: '提交中，待核实', submitted: '已提交，审核结果待核实', published: '本地记录为已发布',
  uncertain: '交接或发布结果待核实', failed: '执行失败', missed: '排期已错过', cancelled: '排期已取消',
};

export function jimengProgress(status, loading = false) {
  let content = '<p class="form-hint">核对本机保存的首帧、原片和交接回执。不会打开浏览器、生成视频或更改排期。</p>';
  if (loading) content = '<p role="status">正在核对本地文件…</p>';
  else if (status?.issue) content = `<p role="alert">${esc(status.issue)}</p>`;
  else if (status && !status.available) content = '<p>当前数据目录还没有即梦任务索引。</p>';
  else if (status) {
    const review = status.queueVerified && Object.hasOwn(platformLabels, status.review?.state) && Number.isFinite(Date.parse(status.review.observedAt)) ? status.review : null;
    const url = review?.state === 'published' ? workLink(review.url) : '';
    const publication = review && status.publication === 'submitted' ? '已提交' : Object.hasOwn(localPublicationLabels, status.publication) ? localPublicationLabels[status.publication] : '交接状态待核实';
    content = `<p><strong>原片已核对 ${esc(status.sourceCount)} / 4</strong> · ${publication}${status.pausedAsRecorded ? ' · 上次记录为暂停跟进' : ''}</p>
      ${status.handoffResponseMissing && status.queueVerified ? '<p class="form-hint">原交接响应未收到。这里显示同一条队列的执行凭据，已保留原请求，不会重复提交。</p>' : ''}
      ${status.publicationIssue ? `<p role="alert">${esc(status.publicationIssue)}</p>` : ''}
      ${status.queueVerified && status.publication === 'approved' ? `<p>本地排期 ${esc(when(status.scheduledAt))}${status.schedulerEnabled === false ? ' · 发布调度已暂停' : ''}</p>` : ''}
      ${review ? `<p>上次审核记录 · ${platformLabels[review.state]} · ${esc(when(review.observedAt))}${url ? ` · <a href="${esc(url)}" target="_blank" rel="noopener noreferrer">查看作品</a>` : ''}</p>` : ''}
      <p class="form-hint">本地进度记录于 ${esc(when(status.recordedAt))}，文件核对时间为 ${esc(when(status.checkedAt))}（北京时间）。未查询即梦或抖音实时状态。</p>
      ${status.shots.map(shot => {
        const label = Object.hasOwn(localShotLabels, shot.status) ? localShotLabels[shot.status] : '待核对';
        const level = shot.issue || shot.status === 'failed' ? 'blocked' : shot.sourceVerified ? 'ok' : 'warning';
        const diagnostic = shot.status === 'not-dispatched' && ['element_not_visible', 'no_effect'].includes(shot.diagnostic)
          ? (shot.diagnostic === 'element_not_visible' ? ' · BrowserSkill 判定生成按钮不可见，点击未送出' : ' · 工具回执显示操作未生效') +
            '。同轮记录未见新任务或人工接管，积分无变化。后续需重新核对页面和余额。' : '';
        return `<div class="daily-check daily-check-${level}"><span class="daily-check-state">镜头 ${esc(shot.shot)}</span>
          <div><strong>${label}</strong><p>${shot.frameVerified ? '首帧已核对' : '首帧待核对'}${diagnostic}${shot.recordedAt ? ' · 记录时间 ' + esc(when(shot.recordedAt)) : ''}${shot.issue ? ' · ' + esc(shot.issue) : ''}</p></div></div>`;
      }).join('')}`;
  }
  return `<section class="card daily-section" id="daily-jimeng" aria-label="即梦本地进度"><div class="card-title"><h3>即梦本地进度</h3>
    <button type="button" class="button button-light" data-daily="jimeng-status" ${loading ? 'disabled' : ''}>${status ? '重新核对' : '核对镜头'}</button></div>
    <div aria-live="polite">${content}</div></section>`;
}

export function createDailyProduction({ notify, refreshWorkspace, getVideos = () => [] }) {
  let snapshot, problem = '', loading = false, busy = false, authorized = false;
  let briefSource = 'kitten-duet';
  let jimeng, checkingJimeng = false;
  let syncedWorkspace, timer, exporting = false;
  let sourceDraft = null, contentDraft = null, productionDraft = null, scheduleDraft = null, browsers = [], browserId = '', loadVersion = 0;
  const isBusy = () => busy || snapshot?.busy;
  const isNews = () => snapshot?.config.sourceMode === 'news';
  const isPet = () => snapshot?.config.productionMode === 'ai-pet';
  let resolutions = new Map();
  const generationResolution = run => resolutions.get(run?.id);
  const productionConfig = () => ({ productionMode: snapshot.config.productionMode || 'cards', petSettings: { model: '', referenceUrls: [], firstFrames: [], visualBrief: '', duration: 20, audioMode: 'original-music', ...snapshot.config.petSettings } });
  const sourceConfig = () => ({ mode: snapshot.config.sourceMode || 'products', feedUrl: snapshot.config.newsFeedUrl || defaultNewsFeed, keywords: snapshot.config.newsKeywords || '' });
  const scheduleConfig = () => ({ startTime: snapshot.config.startTime, executionMode: snapshot.config.executionMode || 'daily', executionDate: snapshot.config.executionDate || '' });
  const isOnce = () => snapshot?.config.executionMode === 'once';
  const scheduleText = () => isOnce() ? `仅 ${snapshot.config.executionDate} ${snapshot.config.startTime} 执行一次` : `每天 ${snapshot.config.startTime}`;
  const settingGroups = {
    'production-settings': { title: '成片方式', keys: ['productionMode', 'petSettings'], saved: productionConfig, draft: () => productionDraft, discard: () => { productionDraft = null; } },
    'content-source': { title: '内容来源', keys: ['sourceMode', 'newsFeedUrl', 'newsKeywords'], saved: sourceConfig, draft: () => contentDraft, discard: () => { contentDraft = null; } },
    source: { title: '商品日报目录', keys: ['sourceFolder'], saved: () => snapshot.config.sourceFolder, draft: () => sourceDraft, discard: () => { sourceDraft = null; } },
    schedule: { title: '执行计划', keys: ['startTime', 'executionMode', 'executionDate', 'retryOfRunId'], saved: scheduleConfig, draft: () => scheduleDraft, discard: () => { scheduleDraft = null; } }
  };
  const conflicts = new Set();
  const hasUnsavedSettings = () => Object.values(settingGroups).some(group => group.draft() !== null);
  const pendingBrowser = () => browserId && browserId !== snapshot.config.browserId;
  const cannotEnable = () => !!(snapshot?.busy || hasUnsavedSettings() || pendingBrowser());
  const saveDisabled = action => isBusy() || conflicts.has(action) || settingGroups[action].draft() === null;
  function clearConsent() {
    authorized = false;
    const consent = document.querySelector('[data-daily-consent]');
    if (consent) consent.checked = false;
  }
  function draftWarnings() {
    return Object.entries(settingGroups).map(([id, group]) => {
      if (group.draft() === null) return '';
      const inactive = id === 'content-source' && isPet() || id === 'source' && (isPet() || isNews());
      if (!conflicts.has(id) && !inactive) return '';
      const changes = settingChanges(id, group.saved(), group.draft());
      return `<section class="notice orange daily-conflict" role="alert">
        <b>${group.title}${conflicts.has(id) ? '或绑定账号已在别处修改' : '草稿已保留'}</b>
        <p>${inactive ? '当前模式未使用这项设置。切回原模式可以继续编辑，或在这里丢弃草稿。' : '本页草稿仍在，保存前请核对两份内容。保留草稿后还需手动保存。'}</p>
        <details data-daily-detail="diff-${id}"><summary>对比已保存内容与本页草稿（${changes.length} 处不同）</summary>
          ${settingsComparison(changes)}
        </details>
        <div class="form-actions">
          <button class="button button-light" data-daily="discard-draft" data-group="${id}" ${busy ? 'disabled' : ''}>丢弃此项草稿</button>
          ${inactive ? '' : `<button class="button button-light" data-daily="keep-draft" data-group="${id}" ${busy ? 'disabled' : ''}>保留我的草稿</button>`}
        </div>
      </section>`;
    }).join('');
  }
  async function request(route = '', body, { conditional = false, complete = false, revision = snapshot?.revision } = {}) {
    const mutation = body !== undefined;
    const headers = mutation ? { 'Content-Type': 'application/json', 'If-Match': revision || 'missing' } : {};
    const inspecting = route.startsWith('/preview-resume-state?');
    if (mutation || !route && !complete || inspecting) headers['X-Doufeng-Daily-View'] = 'panel';
    if (!route && conditional && snapshot?.panelRevision) headers['X-Doufeng-Daily-Revision'] = snapshot.panelRevision;
    const timeout = inspecting || ['/connect', '/sync', '/resume-generation'].includes(route) ? 180000 : ['/check', '/toggle', '/jimeng-status'].includes(route) ? 60000 : 20000;
    const response = await fetch('/api/daily-production' + route, {
      method: mutation ? 'POST' : 'GET',
      headers,
      body: mutation ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || '操作未完成');
    return data;
  }
  function acceptSnapshot(value, saved = '') {
    if (!value?.config || !value.revision || !Array.isArray(value.runs)) throw new Error('每日生产状态不完整，请刷新后核对。');
    const previous = snapshot;
    snapshot = value;
    if (previous) {
      const changed = key => JSON.stringify(previous.config[key]) !== JSON.stringify(value.config[key]);
      if (JSON.stringify(previous.config) !== JSON.stringify(value.config)) clearConsent();
      for (const [id, group] of Object.entries(settingGroups)) {
        if (group.draft() !== null && !settingChanges(id, group.saved(), group.draft()).length) group.discard();
        if (saved === id || group.draft() === null) conflicts.delete(id);
        else if (group.keys.some(changed) || changed('accountId') || changed('browserId')) conflicts.add(id);
      }
    }
    resolutions = new Map((value.generationResolutionStatus || []).map(row => [row.runId, row]));
  }
  function warningMarkup(warnings, title = '处理提示', key = 'sync-warnings') {
    return warnings?.length ? `<details class="daily-warnings" data-daily-detail="${esc(key)}"><summary>${esc(title)}（${warnings.length}）</summary>${warnings.map(w => `<p class="form-hint">${esc(typeof w === 'string' ? w : w?.message || JSON.stringify(w))}</p>`).join('')}</details>` : '';
  }
  function summaryMarkup() {
    const today = snapshot.todayRun;
    const unresolved = snapshot.runs.filter(run => pendingReview(run, generationResolution(run))).length;
    return `<section class="daily-summary" aria-label="每日生产概况">
      <div class="card"><span class="daily-summary-label">今日状态</span><strong>${esc(scheduleLabels[snapshot.scheduleState] || (snapshot.config.enabled ? '等待开始' : '计划已暂停'))}</strong><small>${today ? `${esc(runLabel(today))}${platformState(today) ? ` · 平台${platformLabels[platformState(today)]}` : ''} · ${esc(runTitle(today))}` : '今天还没有正式执行记录'}</small></div>
      <div class="card"><span class="daily-summary-label">待核实 / 待审核</span><strong>${unresolved} 条</strong><small>${unresolved ? '<button class="text-link" data-daily="review-records">查看待核实或审核的记录</button>' : '暂无需要核实的生成或发布记录'}</small></div>
      <div class="card"><span class="daily-summary-label">下次执行 · 北京时间</span><strong class="daily-next-run">${when(snapshot.nextRunAt)}</strong><small>${esc(scheduleText())} · 电脑和本地服务需持续运行</small></div>
    </section>`;
  }
  function articleMarkup(item) {
    const link = sourceLink(item.url);
    return `<li><b>${link ? `<a href="${esc(link)}" target="_blank" rel="noopener noreferrer">${esc(item.title || '查看原文')}</a>` : esc(item.title || '资讯原文')}</b><small>${esc(item.sourceName || '公开资讯源')}${item.publishedAt ? ` · ${when(item.publishedAt)}` : ''}</small></li>`;
  }
  function petFrameLabels(paths) {
    const count = new Set(paths).size;
    return Array.from({ length: 4 }, (_, i) => !count ? '未选首帧' : count > 4 ? '请核对首帧数量'
      : `首帧 ${i % count + 1}${i >= count ? '（复用）' : ''}`);
  }
  function fixedSummary(prompts) {
    const story = kittenDuetStory(prompts);
    return story ? '双猫脚本已固定。模型仅搭配标题和简介。' + story
      : '自定义固定动作。视频使用下方英文，中文说明只供本地模型写文案和故事。';
  }
  function promptIssue(prompts, i) {
    const text = prompts[i].trim();
    if (!text) return '请填写本镜英文提示词。';
    const issue = petPromptIssue(text);
    if (issue) return issue;
    const earlier = prompts.findIndex(p => actionSignature(p.trim()) === actionSignature(text));
    return earlier < i ? `与镜头 ${earlier + 1} 重复，请换一个动作。` : '';
  }
  function fixedControls(pet) {
    const disabled = isBusy() ? 'disabled' : '';
    if (!pet.shotPrompts) return `<div class="pet-fixed-controls"><button type="button" class="button button-light" data-daily="pet-fixed-duet" ${disabled}>固定双猫击掌四镜</button>
      <button type="button" class="button button-light" data-daily="pet-fixed-custom" ${disabled}>自己填写四镜英文</button>
      <small>固定时直接使用下方英文生成视频。双猫模板配四张对应首帧，左橘右黑白，第三镜举错爪。现有图片不会被替换。</small></div>`;
    return `<div class="pet-fixed-controls"><strong>已选固定动作</strong>
      <button type="button" class="button button-light" data-daily="pet-unlock" ${disabled}>改回模型写分镜</button>
      <small data-pet-story>${esc(fixedSummary(pet.shotPrompts))}</small>
      <small>每镜 80–450 个英文字符。修改任一段英文会改用自定义故事。保存后仍需检查实际画面，同一套双猫脚本完成后不会重复生成。</small></div>`;
  }
  function fixedField(prompts, i) {
    if (!prompts) return '';
    const issue = promptIssue(prompts, i);
    return `<label for="daily-pet-prompt-${i}">镜头 ${i + 1} 实际使用的英文</label>
      <textarea id="daily-pet-prompt-${i}" rows="4" maxlength="450" lang="en" aria-describedby="pet-prompt-check-${i}" aria-invalid="${!!issue}" ${isBusy() ? 'disabled' : ''}>${esc(prompts[i])}</textarea>
      <small id="pet-prompt-check-${i}" class="${issue ? 'form-error' : ''}">${esc(issue || prompts[i].trim().length + ' / 450')}</small>`;
  }
  function refreshPromptIssues(prompts) {
    const story = document.querySelector('[data-pet-story]');
    if (story) story.textContent = fixedSummary(prompts);
    prompts.forEach((text, i) => {
      const issue = promptIssue(prompts, i);
      const hint = document.querySelector('#pet-prompt-check-' + i);
      const note = document.querySelector('#daily-pet-shot-' + i);
      if (note) note.readOnly = !!kittenDuetStory(prompts);
      document.querySelector('#daily-pet-prompt-' + i)?.setAttribute('aria-invalid', String(!!issue));
      if (hint) {
        hint.textContent = issue || text.trim().length + ' / 450';
        hint.className = issue ? 'form-error' : '';
      }
    });
  }
  function petBriefMarkup(pet) {
    const labels = petFrameLabels(pet.firstFrames);
    const projects = getVideos().filter(video => video.shots?.length === 4 && video.shots.every(shot => shot.seconds === 5));
    const hints = ['谁先动，爪子朝哪里伸', '同伴如何回应，眼神看向哪里', '哪只爪子抬起，在哪停住', '怎么收爪，停在哪个表情'];
    const fixed = !!pet.shotPrompts;
    return `<details class="pet-shot-briefs" data-daily-detail="pet-shot-briefs" ${fixed || pet.shotBriefs?.some(Boolean) ? 'open' : ''}>
      <summary>逐镜动作和首帧（选填）</summary>
      <p class="form-hint">按图片路径首次出现的顺序轮用首帧。每镜 5 秒。请核对每幅图的开场姿势、动作方向和收尾。${fixed ? '' : '动作说明留空时由本地模型设计。'}</p>
      ${fixed ? '' : `
      <div class="field"><label for="daily-pet-brief-source">从四镜脚本带入动作</label>
        <select id="daily-pet-brief-source" ${isBusy() ? 'disabled' : ''}>
          <option value="kitten-duet" ${briefSource === 'kitten-duet' ? 'selected' : ''}>双猫击掌 · 举错爪</option>
          ${projects.map(video => `<option value="video:${esc(video.id)}" ${briefSource === 'video:' + video.id ? 'selected' : ''}>${esc(video.title)}</option>`).join('')}
        </select>
        <button class="button button-light" data-daily="pet-apply-briefs" type="button" ${isBusy() ? 'disabled' : ''}>仅带入四段动作</button>
        <small>只填写下方四格，不更换首帧。保存前检查每镜开场和动作是否相符。</small>
      </div>`}
      ${fixedControls(pet)}
      ${labels.map((label, i) => `<div class="field"><label for="daily-pet-shot-${i}">镜头 ${i + 1} · ${i * 5}–${(i + 1) * 5} 秒 · <span data-pet-frame="${i}">${label}</span>${fixed ? ' · 动作说明' : ''}</label>
        <input id="daily-pet-shot-${i}" type="text" maxlength="180" placeholder="${hints[i]}" value="${esc(pet.shotBriefs?.[i] || '')}" ${isBusy() ? 'disabled' : ''} ${kittenDuetStory(pet.shotPrompts) ? 'readonly' : ''}>
        ${fixedField(pet.shotPrompts, i)}</div>`).join('')}
    </details>`;
  }
  function productionMarkup() {
    const config = productionDraft || productionConfig(), pet = config.petSettings;
    return `<section class="card daily-section"><div class="card-title"><h3>成片方式</h3><span class="pill">已保存：${isPet() ? 'AI 萌宠有声视频' : '静音图卡字幕'}</span></div>
      <div class="field"><label for="daily-production-mode">每日制作流程</label><select id="daily-production-mode" ${isBusy() ? 'disabled' : ''}><option value="ai-pet" ${config.productionMode === 'ai-pet' ? 'selected' : ''}>萌宠参考 → AI 原创剧情 → AI 动态视频＋配乐</option><option value="cards" ${config.productionMode === 'cards' ? 'selected' : ''}>资讯／商品静音图卡</option></select></div>
      ${config.productionMode === 'ai-pet' ? `<p>读取萌宠选题与参考内容，使用本地模型或固定分镜制作约 20 秒萌宠动态视频，加入原创配乐。按镜头使用角色首帧，每次生成新画面。</p><div class="field"><label for="daily-pet-urls">萌宠参考内容链接（每行一个，最多 3 个）</label><textarea id="daily-pet-urls" rows="3" ${isBusy() ? 'disabled' : ''}>${esc(pet.referenceUrls.join('\n'))}</textarea><small>只取可核对的主题和文字，不搬运参考视频。需要登录或验证时保留失败原因。</small></div><div class="field"><label for="daily-pet-model">本地剧情模型</label><input id="daily-pet-model" value="${esc(pet.model)}" placeholder="已安装的本地模型名称" ${isBusy() ? 'disabled' : ''}></div><div class="field"><label for="daily-pet-frames">AI 萌宠角色首帧（本机图片路径，每行一个）</label><textarea id="daily-pet-frames" rows="3" ${isBusy() ? 'disabled' : ''}>${esc(pet.firstFrames.join('\n'))}</textarea></div><div class="field"><label for="daily-pet-visual-brief">首帧画面说明（选填，最多 1500 字）</label><input id="daily-pet-visual-brief" type="text" maxlength="1500" value="${esc(pet.visualBrief)}" ${isBusy() ? 'disabled' : ''}><small>用单段文字按实际首帧描述已有小猫的外观和场景，帮助剧情保持一致，避免新增画面中不存在的人物、动物或道具。</small></div>${petBriefMarkup(pet)}<p class="form-hint">成片使用原创配乐，当前没有启用中文旁白。缺少真实生成结果、动态画面或非静音音轨时停止，不降级为图卡。公共免费生成额度与排队时间以服务实际结果为准。</p>` : '<p class="form-hint">此模式制作静音图卡。历史图卡记录保留原来的制作方式。</p>'}
      <button class="button button-green" data-daily="production-settings" ${saveDisabled('production-settings') ? 'disabled' : ''}>保存成片方式</button><p class="form-hint">修改成片方式或模型、素材后暂停计划，重新检查运行条件后开启。</p></section>`;
  }
  function contentSourceMarkup() {
    if (isPet()) return '';
    const config = contentDraft || sourceConfig();
    const news = config.mode === 'news';
    const items = [...(snapshot.newsItems || [])].sort((a, b) => (Date.parse(b.publishedAt) || 0) - (Date.parse(a.publishedAt) || 0)).slice(0, 5);
    return `<section class="card daily-section daily-content-source"><div class="card-title"><h3>制作什么内容</h3><span class="pill">已保存：${isNews() ? '资讯视频' : '商品介绍'}</span></div>
      <p>图卡模式使用公开资讯或商品图片制作字幕视频，不调用 AI 生成动态画面。</p>
      <div class="daily-source-modes" role="group" aria-label="内容来源模式">
        <label class="check-row"><input type="radio" name="daily-source-mode" value="news" ${news ? 'checked' : ''} ${isBusy() ? 'disabled' : ''}>资讯视频（推荐）</label>
        <label class="check-row"><input type="radio" name="daily-source-mode" value="products" ${!news ? 'checked' : ''} ${isBusy() ? 'disabled' : ''}>商品介绍</label>
      </div>
      ${news ? `<div class="field"><label for="daily-news-feed">公开 RSS 资讯源（HTTPS）</label><input id="daily-news-feed" type="url" value="${esc(config.feedUrl)}" ${isBusy() ? 'disabled' : ''}><small>默认 IT 之家科技资讯。支持填写其他使用 HTTPS 的公开 RSS 地址。</small></div><div class="field"><label for="daily-news-keywords">关注关键词（选填）</label><input id="daily-news-keywords" value="${esc(config.keywords)}" placeholder="例如：人工智能,手机,机器人" ${isBusy() ? 'disabled' : ''}><small>多个词用逗号隔开，留空采集该来源的全部资讯。</small></div><p class="form-hint">每条视频选取最近 48 小时内尚未发布的最多 3 条资讯，按时间选择，无热度排名数据。使用原创文字排版，不下载他人的视频或配图；成片为静音图卡字幕视频，无旁白，不是 AI 动态视频。</p>` : '<p class="form-hint">沿用已有的本地商品日报、商品图片和商品库。保存模式后可在下方设置商品目录。</p>'}
      <div class="form-actions"><button class="button button-green" data-daily="content-source" ${saveDisabled('content-source') ? 'disabled' : ''}>保存内容来源</button><button class="button button-light" data-daily="default-news" ${isBusy() || conflicts.has('content-source') ? 'disabled' : ''}>一键使用科技资讯</button>${isNews() ? `<button class="button button-light" data-daily="sync" ${isBusy() || hasUnsavedSettings() ? 'disabled' : ''}>立即采集资讯</button>` : ''}</div>
      <p class="form-hint">更改内容来源会暂停计划，需核对账号后重新开启。“一键使用科技资讯”只保存来源，不会开启发布。<b data-unsaved-content ${contentDraft === null ? 'hidden' : ''}>内容来源尚未保存。</b></p>
      ${isNews() ? `<div class="daily-news-preview"><h4>最近采集的资讯</h4>${items.length ? `<ul class="daily-news-articles">${items.map(articleMarkup).join('')}</ul>` : '<p class="muted">保存来源后点击“立即采集资讯”，原文链接会显示在这里。</p>'}<p class="form-hint">可用于下一条视频：${snapshot.eligible} 条。同一篇已提交、已发布或结果待核实的资讯不会重复选入；仅生成预览不消耗资讯。</p></div>` : ''}
    </section>`;
  }
  function readinessMarkup() {
    const readiness = snapshot.readiness;
    const actionText = { sync: isPet() ? '采集萌宠参考' : isNews() ? '采集资讯' : '同步商品', connect: '识别账号', check: '检查环境', shop: isNews() ? '采集资讯' : '查看商品', automation: '查看发布队列', reconcile: '核实记录' };
    const checks = readiness?.checks || [];
    return `<section class="card daily-section"><div class="card-title"><h3>运行准备</h3><button class="button button-light" data-daily="check" ${isBusy() || hasUnsavedSettings() ? 'disabled' : ''}>检查运行条件</button></div>
      <p class="form-hint">${readiness?.checkedAt ? `检查时间：${when(readiness.checkedAt)}。` : `先检查来源、${isNews() ? '资讯' : '商品'}、制作环境和发布账号。`}检查不会生成视频或发布作品。</p>
      ${checks.length ? `<ul class="daily-readiness">${checks.map(check => {
        const state = Object.hasOwn(checkLabels, check.state) ? check.state : 'unknown';
        const action = Object.hasOwn(actionText, check.action) ? isNews() && check.action === 'shop' ? 'sync' : check.action : '';
        const navigation = ['shop', 'automation'].includes(action);
        return `<li class="daily-check daily-check-${state}"><span class="daily-check-state">${checkLabels[state]}</span><div><b>${esc(check.label)}</b><p>${esc(check.message)}</p></div>${action ? `<button class="text-link" ${navigation ? `data-go="${action}"` : `data-daily="${action}"`} ${!navigation && (isBusy() || hasUnsavedSettings()) ? 'disabled' : ''}>${actionText[action]}</button>` : ''}</li>`;
      }).join('')}</ul>` : '<p class="muted">尚无准备检查结果，点击上方按钮获取。</p>'}
      ${snapshot.environment?.message ? `<p class="form-hint">制作环境：${esc(snapshot.environment.message)}${snapshot.environment.checkedAt ? `（${when(snapshot.environment.checkedAt)}）` : ''}</p>` : ''}
    </section>`;
  }
  function setupMarkup() {
    return `<section class="card daily-section"><div class="card-title"><h3>首次连接，以后沿用</h3><span class="pill">本机保存</span></div>
      ${!isPet() && !isNews() ? `<details data-daily-detail="source" ${!snapshot.lastSync || sourceDraft !== null ? 'open' : ''}><summary>商品日报来源</summary>
        <div class="field"><label for="daily-source-folder">原选品项目的 output 目录</label><input id="daily-source-folder" value="${esc(sourceDraft ?? snapshot.config.sourceFolder)}" ${isBusy() ? 'disabled' : ''}><small>可直接使用默认收件目录，也可只改一次为原项目的 output、日期或单品目录。</small></div>
        <p class="form-hint">自动识别 01_全链路分析.md、05_发布文案.md 和 06_素材/images/；只导入有图片的新商品，保留已有编辑。更换来源会暂停计划。</p>
        <div class="form-actions"><button class="button button-light" data-daily="source" ${saveDisabled('source') ? 'disabled' : ''}>保存来源</button><button class="button button-light" data-daily="sync" ${isBusy() || hasUnsavedSettings() ? 'disabled' : ''}>立即同步商品</button></div>
      </details>` : ''}
      ${snapshot.lastSync ? `<p class="form-hint">上次${isNews() ? '采集' : '同步'} ${when(snapshot.lastSync.at)}：新增 ${snapshot.lastSync.added} ${isNews() ? '条' : '款'}，已有 ${snapshot.lastSync.existing} ${isNews() ? '条' : '款'}。</p>${warningMarkup(snapshot.lastSync.warnings, isNews() ? '采集提示' : '导入提示')}` : ''}
      <div class="form-actions"><button class="button button-light" data-daily="connect" ${isBusy() ? 'disabled' : ''}>自动识别抖音账号</button><button class="text-link" data-daily="browsers" ${isBusy() ? 'disabled' : ''}>选择浏览器</button>
        ${browsers.length ? `<select id="daily-browser" aria-label="发布浏览器" ${isBusy() ? 'disabled' : ''}><option value="">自动选择唯一连接</option>${browsers.map(b => `<option value="${esc(b.id)}" ${b.id === browserId ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select>` : ''}
      </div>${pendingBrowser() ? '<p class="form-hint"><b>浏览器选择尚未绑定。</b>请识别并核对账号，或改回已保存的浏览器。</p>' : ''}<p class="form-hint">登录状态沿用本机浏览器。只有一个连接时自动选择；不需要填写账号编号。</p>
    </section>`;
  }
  function scheduleMarkup() {
    const settings = scheduleDraft || scheduleConfig();
    const once = settings.executionMode === 'once';
    return `<section class="card daily-section"><div class="card-title"><h3>${esc(scheduleText())} · ${isPet() ? 'AI 萌宠有声视频' : '本地图卡合成'} · 抖音 1 条</h3><span class="pill">${snapshot.config.enabled ? '已开启' : '已暂停'}</span></div>
      <p>${isPet() ? '采集萌宠参考 → AI 原创故事与分镜 → 生成新动态镜头 → 原创配乐与剪辑 → 检查后公开发布。' : isNews() ? '自动采集公开资讯 → 选择近 48 小时的最新内容 → 制作原创静音图卡字幕视频 → 制作完成后公开发布。' : '从商品库选择尚未发布的商品 → 商品图片配字幕 → 生成竖屏视频 → 制作完成后公开发布。'}</p>
      ${snapshot.config.retryOfRunId ? '<p class="form-hint"><b>本次是针对提交前失败记录重新授权的一次尝试。</b>原失败记录保留；本次结束即暂停，不自动重试。</p>' : ''}
      <p class="form-hint">${isPet() ? '每天新生成约 20 秒萌宠剧情，保留来源和 AI 生成回执。' : isNews() ? '免费生成资讯速览，成片保留原文出处。' : '普通商品介绍，不挂商品链接。'}同一账号每天最多 1 条。单次计划完成、跳过或失败后暂停，过期不顺延；每日计划若已过开工时间或今天已有执行记录，从明天开始。</p>
      <div class="daily-schedule"><div class="field"><label for="daily-execution-mode">执行方式</label><select id="daily-execution-mode" ${isBusy() ? 'disabled' : ''}><option value="once" ${once ? 'selected' : ''}>只执行一次，随后暂停</option><option value="daily" ${!once ? 'selected' : ''}>每天执行，直到手动暂停</option></select></div>${once ? `<div class="field"><label for="daily-execution-date">单次日期（北京时间）</label><input id="daily-execution-date" type="date" required value="${esc(settings.executionDate)}" ${isBusy() ? 'disabled' : ''}></div>` : ''}<div class="field"><label for="daily-start-time">开始时间（北京时间）</label><input id="daily-start-time" type="time" required step="60" value="${esc(settings.startTime)}" ${isBusy() ? 'disabled' : ''}></div><button class="button button-light" data-daily="schedule" ${saveDisabled('schedule') ? 'disabled' : ''}>保存执行计划</button></div>
      <p class="form-hint">更改执行方式、日期或时间后计划暂停，核对后重新开启。允许在计划时间后 6 小时内开工；单次计划不会改到其他日期。<b data-unsaved-settings ${hasUnsavedSettings() ? '' : 'hidden'}>有尚未保存的设置，请先保存后再检查或启动。</b></p>
      <p>目标抖音号：<b>${esc(snapshot.config.accountId || '尚未绑定')}</b> · ${isPet() ? '参考内容' : isNews() ? '可选资讯' : '可选商品'}：<b>${snapshot.eligible}</b> ${isNews() ? '条' : '款'}</p>
      ${!snapshot.config.enabled ? `<label class="check-row"><input type="checkbox" data-daily-consent ${authorized ? 'checked' : ''} ${busy || cannotEnable() ? 'disabled' : ''}>允许${esc(scheduleText())}，${isPet() ? '采集已保存的萌宠参考内容，使用本地模型改写原创故事，再生成 1 条 AI 萌宠动态视频并加入原创配乐' : isNews() ? '从已保存的公开 RSS 来源选择最近 48 小时内最多 3 条资讯，制作 1 条原创排版的静音图卡字幕视频' : '从我的商品库选 1 款，使用已有图片和文案制作 1 条商品介绍视频'}，并公开发布到抖音号 ${esc(snapshot.config.accountId || '尚未绑定')}，无需逐条批准。${isOnce() ? '本次结束即暂停，不授权后续日期的发布。' : '此授权持续每天执行，直到我暂停或修改计划。'}</label>` : ''}
      ${snapshot.busy ? '<p class="form-hint">当前任务正在处理，可随时暂停后续发布。</p>' : ''}
      <div class="form-actions"><button class="button button-green" data-daily="toggle" ${busy || !snapshot.config.enabled && (!authorized || cannotEnable()) ? 'disabled' : ''}>${snapshot.config.enabled ? '暂停生产计划' : isOnce() ? '开启单次生产' : '开启每日生产'}</button><button class="button button-light" data-daily="preview" ${isBusy() || hasUnsavedSettings() ? 'disabled' : ''}>仅生成一条预览</button><button class="button button-light" data-daily="export" ${exporting || busy ? 'disabled' : ''}>导出运行记录</button></div>
    </section>`;
  }
  const initialRecords = () => ({ group: 'all', source: 'all', trigger: 'all', query: '', page: 1, locate: '' });
  const records = initialRecords();
  function runMarkup(run) {
    const reviewState = platformState(run);
    const resolution = generationResolution(run);
    const platformLink = !previewConflict(run) && workLink(run.platformUrl);
    const link = platformLink || (!previewConflict(run) && run.status === 'published' ? workLink(run.publishedUrl) : '');
    return `<article class="automation-item${records.locate && run.id === records.locate ? ' df-located' : ''}"><span class="pill">${esc(runLabel(run))}</span><h3>${esc(runTitle(run))}</h3>
      <small>${when(run.startedAt)}${recordTrigger(run) !== 'other' ? ' · ' + recordTriggers[recordTrigger(run)] : ''}${run.binding?.executionMode === 'once' && !run.previewOnly ? ' · 单次计划' : ''}${run.binding?.retryOfRunId && !run.previewOnly ? ' · 重新授权的一次尝试' : ''}${run.seconds ? ` · ${esc(run.seconds)} 秒` : ''}</small><p>${reviewState ? '提交时回执：' : ''}${esc(run.message || '')}</p>
      ${reviewState ? `<p><b>平台审核：${platformLabels[reviewState]}</b></p><p class="form-hint">最近回采：${when(run.platformObservedAt || run.platformReview.observedAt)}。提交记录保留，用于防止重复发布。</p>` : ''}
      ${recordEvidence(run)}${warningMarkup(run.warnings, '处理提示', `run-${run.id}`)}
      ${run.productionMode === 'ai-pet' ? `<details class="daily-warnings" data-daily-detail="pet-sources-${esc(run.id)}"><summary>萌宠参考与生成检查</summary><ul class="daily-news-articles">${(run.sourceReferences || []).map(articleMarkup).join('')}</ul><p class="form-hint">声音：${run.audioVerification?.nonSilent ? '已验证非静音音轨' : '尚未完成'}；动态镜头：${run.motionVerification?.passed ? '已通过技术检查' : '尚未完成'}。技术检查不能替代画面与听感审看。</p></details>` : run.sourceMode === 'news' || run.sourceArticles?.length ? `<details class="daily-warnings" data-daily-detail="articles-${esc(run.id)}"><summary>资讯出处${run.sourceArticles?.length ? `（${run.sourceArticles.length}）` : ''}</summary>${run.sourceArticles?.length ? `<ul class="daily-news-articles">${run.sourceArticles.map(articleMarkup).join('')}</ul>` : '<p class="form-hint">此记录未保存原文链接。</p>'}</details>` : ''}
      ${run.hasAsset || run.asset ? `<video class="automation-review-video" ${run.sha256 ? 'data-daily-asset="' + esc(run.sha256) + '"' : ''} controls preload="none" src="/api/daily-production/media?id=${encodeURIComponent(run.id)}"></video>` : ''}
      ${needsReconcile(run) ? `<button class="button button-light" data-daily="reconcile" data-id="${esc(run.id)}" ${busy ? 'disabled' : ''}>核实发布结果</button>` : ''}
      ${resolution?.issue ? `<p class="form-hint">${esc(resolution.issue)}</p>${snapshot.jimengAvailable ? '<button class="text-link" data-daily="jump-jimeng">查看即梦进度区</button>' : ''}`
        : resolution?.abandoned ? '<p class="form-hint"><b>已放弃取回此预览。</b>原生成结果仍不确定，原回执保留；这不是成功成片或发布记录。需要继续制作时，请另建一条预览。</p>'
        : run.generationState === 'uncertain' ? `<p class="form-hint">生成结果仍不确定，请先检查原任务回执。${resolution?.canAbandon ? '确认不再取回此预览后，可保留原回执并另建预览。' : '此记录尚不能放弃取回。'}</p>
          ${resolution?.canAbandon ? `<div class="form-actions">
            <button class="button button-light" data-daily="inspect-resume" data-id="${esc(run.id)}" ${isBusy() || hasUnsavedSettings() ? 'disabled' : ''}>检查原预览断点</button>
            <button class="text-link" data-daily="resolve-generation" data-id="${esc(run.id)}" ${isBusy() ? 'disabled' : ''}>处理未取回的预览</button></div>` : ''}` : ''}
      ${link ? `<a class="button button-light" href="${esc(link)}" target="_blank" rel="noopener noreferrer">${platformLink ? '查看已绑定作品' : '查看作品'}</a>` : ''}
      ${previewConflict(run) ? '<p class="form-hint">这条记录同时带有预览和投稿标记。请核对原执行凭据，已排除出自动回采和已提交统计。</p>' :
        browserUploadReview(run) ? '<p class="form-hint">请查看抖音草稿箱和作品管理，系统不会重复上传。</p>' :
        dailyPublicationUnclear(run) ? '<p class="form-hint">请先到抖音核实这次提交。此任务不会自动重发。</p>' : ''}
    </article>`;
  }
  function recordEvidence(run) {
    const rows = [
      ['运行编号', run.id], ['计划日期', run.day], ['触发方式', recordTriggers[recordTrigger(run)]],
      ['内容', recordSources[recordSource(run)]], ['目标抖音号', run.binding?.accountId],
      ['开工时间', run.startedAt && when(run.startedAt)], ['结束时间', run.finishedAt && when(run.finishedAt)],
      ['恢复归档', run.archiveRecoveredAt && when(run.archiveRecoveredAt)],
      ['视频编号', run.videoId], ['草稿编号', run.draftId],
      ['成片 SHA-256', run.sha256], ['开始提交', run.submitStartedAt && when(run.submitStartedAt)],
      ['已绑定作品', run.platformWorkId || run.boundWorkId]
    ];
    return `<details class="daily-warnings" data-daily-detail="receipt-${esc(run.id)}"><summary>执行凭据与时间</summary>
      <dl class="daily-receipt">${rows.filter(([, value]) => value).map(([label, value]) => `<dt>${label}</dt><dd>${esc(value)}</dd>`).join('')}</dl>
      <p class="form-hint">时间为北京时间。开始提交只表示发起过操作，发布和审核以实际回执为准。</p>
    </details>`;
  }
  function recordRows() {
    const view = dailyPage(snapshot.runs, resolutions, records);
    records.page = view.page;
    const navigation = view.pages > 1 ? `<div class="daily-pages">
      <button class="button button-light" data-daily="previous" ${view.page === 1 ? 'disabled' : ''}>上一页</button>
      <label>第 <input type="number" min="1" max="${view.pages}" step="1" id="daily-jump" aria-label="跳到执行记录页码" value="${view.page}"> / ${view.pages} 页</label>
      <button class="button button-light" data-daily="next" ${view.page === view.pages ? 'disabled' : ''}>下一页</button>
    </div>` : '';
    return `<div class="daily-filters" role="group" aria-label="筛选运行记录">${Object.entries(recordFilters).map(([id, title]) =>
      `<button class="button button-light" data-daily-filter="${id}" aria-pressed="${id === records.group}" ${busy ? 'disabled' : ''}>${title} ${view.counts[id]}</button>`).join('')}</div>
      <div class="daily-range"><span class="muted" role="status">${view.total ? `${view.from}–${view.to} / ${view.total} 条` : '暂无符合条件的记录'}</span>${navigation}</div>
      ${view.rows.map(runMarkup).join('')}`;
  }
  function recordsMarkup() {
    const options = (items, selected) => Object.entries(items).map(([id, label]) =>
      `<option value="${id}" ${id === selected ? 'selected' : ''}>${label}</option>`).join('');
    return `<section class="card daily-section" id="daily-records"><div class="card-title"><h3>每天的执行结果</h3><span class="pill">共 ${snapshot.runs.length} 条</span></div>
      <div class="daily-search">
        <input id="daily-query" type="search" maxlength="160" aria-label="搜索执行记录" placeholder="标题、日期、账号、编号或提示" value="${esc(records.query)}">
        <select id="daily-trigger" aria-label="触发方式">${options(recordTriggers, records.trigger)}</select>
        <select id="daily-source-filter" aria-label="制作内容">${options(recordSources, records.source)}</select>
        <button class="button button-light" data-daily="clear-records">重置筛选</button>
      </div>
      <div data-daily-rows>${recordRows()}</div>
    </section>`;
  }
  function changeRecords(changes, reset = false) {
    Object.assign(records, { page: 1, locate: '' }, changes);
    const list = document.querySelector('[data-daily-rows]');
    if (!list) return;
    replaceContent(list, recordRows());
    if (reset) {
      document.querySelector('#daily-query').value = records.query;
      document.querySelector('#daily-trigger').value = records.trigger;
      document.querySelector('#daily-source-filter').value = records.source;
    }
  }
  function markup() {
    if (!snapshot) return `<div class="card empty">${esc(problem || '正在读取每日生产状态…')}</div>`;
    return `${problem ? `<div class="notice orange" role="alert">${esc(problem)}</div>` : ''}${busy ? '<p role="status">正在处理，请稍候…</p>' : ''}
      ${summaryMarkup()}${snapshot.jimengAvailable || isPet() ? jimengProgress(jimeng, checkingJimeng) : ''}
      ${snapshot.executionWait ? `<p role="status" class="notice orange">${esc(snapshot.executionWait)} 本次尚未开始采集或制作，系统会在原定时段内再次检查。</p>` : ''}
      <div id="daily-draft-warnings">${draftWarnings()}</div>${productionMarkup()}${contentSourceMarkup()}${readinessMarkup()}${scheduleMarkup()}${setupMarkup()}
      <section class="card daily-section"><div class="card-title"><h3>当前接入情况</h3></div><p><b>${isPet() ? '萌宠参考' : isNews() ? '资讯' : '商品'}来源：</b>${esc(snapshot.sourceMessage)}</p><p><b>视频制作：</b>${isPet() ? '真实 AI 生成动态镜头，约 20 秒，加入原创配乐；完成视频运动、非静音音频与解码检查后才进入发布。缺依赖时停止，不回退图卡。' : isNews() ? '本机生成 720×1280 原创静音图卡字幕视频，无旁白，不下载他人视频或配图，不调用付费模型。' : '本机生成 720×1280 静音字幕视频，无旁白，不调用付费模型。'}</p><p><b>效果数据：</b>${esc(snapshot.metricsMessage)}</p>${!isPet() && !isNews() ? '<div class="form-actions"><button class="button button-light" data-go="shop">查看 / 导入商品库</button></div>' : ''}${snapshot.error ? `<p class="form-error" role="alert">${esc(snapshot.error)}</p>` : ''}</section>
      ${recordsMarkup()}`;
  }
  function replaceContent(el, html) {
    const details = new Map([...el.querySelectorAll('[data-daily-detail]')].map(item => [item.dataset.dailyDetail, item.open]));
    const videos = new Map([...el.querySelectorAll('video[data-daily-asset]')].filter(video => video.currentTime > 0)
      .map(video => [video.dataset.dailyAsset, video]));
    el.innerHTML = html;
    for (const item of el.querySelectorAll('[data-daily-detail]')) {
      if (details.has(item.dataset.dailyDetail)) item.open = details.get(item.dataset.dailyDetail);
    }
    for (const video of el.querySelectorAll('video[data-daily-asset]')) {
      const retained = videos.get(video.dataset.dailyAsset);
      if (retained && retained.getAttribute('src') === video.getAttribute('src')) video.replaceWith(retained);
    }
  }
  function update() {
    const el = document.querySelector('#daily-production-root');
    if (el) replaceContent(el, markup());
    refreshControls();
  }
  function refreshControls() {
    document.querySelectorAll('[data-daily="refresh"]').forEach(button => { button.disabled = busy || loading; });
  }
  // Re-check focus after both awaits. The user can start typing or begin a
  // mutation while a poll is in flight. In that case keep the displayed
  // snapshot and its write revision together until the next successful read.
  async function load({ background = false } = {}) {
    if (loading || busy) return;
    const version = ++loadVersion;
    const defer = () => {
      if (version !== loadVersion || busy) return true;
      const root = document.querySelector('#daily-production-root');
      return background && (document.hidden || !root) || !!root && pauseRefresh(root);
    };
    if (defer()) return;
    loading = true;
    refreshControls();
    let repaint = false;
    try {
      const data = await request('', undefined, { conditional: background && !problem });
      if (defer()) return;
      if (data.unchanged && (!snapshot?.panelRevision || snapshot.panelRevision !== data.panelRevision))
        throw new Error('生产状态版本不匹配，请重新刷新。');
      let warning = '', synced = false;
      const reloadWorkspace = !background || !data.workspaceRevision || data.workspaceRevision !== syncedWorkspace;
      if (reloadWorkspace) {
        try { synced = (await refreshWorkspace()) !== false; }
        catch (error) { warning = `生产状态已更新，但工作区列表刷新失败：${error.message}。可稍后刷新页面。`; }
        if (defer()) return;
        if (synced) syncedWorkspace = data.workspaceRevision;
      }
      repaint = !data.unchanged || synced || problem !== warning;
      if (!data.unchanged) acceptSnapshot(data);
      else snapshot.workspaceRevision = data.workspaceRevision;
      problem = warning;
    } catch (error) {
      if (!defer()) {
        const message = `状态刷新失败：${error.message}`;
        repaint = problem !== message;
        problem = message;
      }
    } finally {
      if (version === loadVersion) {
        loading = false;
        if (repaint) update();
        else refreshControls();
      }
    }
  }
  async function refreshWorkspaceSafely() {
    const revision = snapshot?.workspaceRevision;
    try { if (await refreshWorkspace() !== false) syncedWorkspace = revision; }
    catch (error) { problem = `操作已保存，但工作区列表刷新失败：${error.message}。可稍后刷新页面。`; }
  }
  async function recoverSnapshot(error) {
    problem = error.message;
    clearConsent();
    try { acceptSnapshot(await request()); }
    catch { problem += '；暂时无法更新状态，请刷新后再操作。'; }
  }
  function beginMutation() { busy = true; loading = false; ++loadVersion; update(); }
  function updateSettingButtons() {
    const unsaved = hasUnsavedSettings();
    for (const action of ['sync', 'preview', 'check', 'inspect-resume']) {
      document.querySelectorAll(`[data-daily="${action}"]`).forEach(button => { button.disabled = isBusy() || unsaved; });
    }
    const toggle = document.querySelector('[data-daily="toggle"]');
    if (toggle) toggle.disabled = busy || !snapshot.config.enabled && (!authorized || cannotEnable());
    for (const [id, group] of Object.entries(settingGroups)) {
      if (group.draft() === null) conflicts.delete(id);
      const button = document.querySelector(`[data-daily="${id}"]`);
      if (button) button.disabled = saveDisabled(id);
    }
    const consent = document.querySelector('[data-daily-consent]');
    if (consent) consent.disabled = busy || cannotEnable();
    const defaults = document.querySelector('[data-daily="default-news"]');
    if (defaults) defaults.disabled = isBusy() || conflicts.has('content-source');
    const warnings = document.querySelector('#daily-draft-warnings');
    if (warnings && (warnings.childElementCount || conflicts.size)) replaceContent(warnings, draftWarnings());
    const hint = document.querySelector('[data-unsaved-settings]');
    if (hint) hint.hidden = !unsaved;
    const contentHint = document.querySelector('[data-unsaved-content]');
    if (contentHint) contentHint.hidden = contentDraft === null;
  }
  function editProduction(key, value) {
    productionDraft = structuredClone(productionDraft || productionConfig());
    if (key === 'productionMode') productionDraft.productionMode = value;
    else if (key === 'shotBriefs' && !value.some(Boolean) || key === 'shotPrompts' && value === null) delete productionDraft.petSettings[key];
    else productionDraft.petSettings[key] = value;
    if (!settingChanges('production-settings', productionConfig(), productionDraft).length) productionDraft = null;
    clearConsent();
  }
  function editContent(key, value) {
    contentDraft = { ...(contentDraft || sourceConfig()), [key]: value };
    const saved = sourceConfig();
    if (Object.keys(saved).every(field => saved[field] === contentDraft[field])) contentDraft = null;
    clearConsent();
  }
  function editSchedule(key, value) {
    scheduleDraft = { ...(scheduleDraft || scheduleConfig()), [key]: value };
    if (key === 'executionMode') scheduleDraft.executionDate = value === 'once' ? scheduleDraft.executionDate || new Date(Date.now() + 32 * 3600000).toISOString().slice(0, 10) : '';
    const saved = scheduleConfig();
    if (Object.keys(saved).every(field => saved[field] === scheduleDraft[field])) scheduleDraft = null;
    clearConsent();
  }
  document.addEventListener('input', event => {
    if (!snapshot) return;
    if (event.target.id === 'daily-query') { changeRecords({ query: event.target.value }); return; }
    if (event.target.id === 'daily-pet-model') editProduction('model', event.target.value);
    else if (event.target.id === 'daily-pet-urls') editProduction('referenceUrls', event.target.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean));
    else if (event.target.id === 'daily-pet-frames') {
      const paths = event.target.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
      editProduction('firstFrames', paths);
      const labels = petFrameLabels(paths);
      for (const node of document.querySelectorAll('[data-pet-frame]')) node.textContent = labels[Number(node.dataset.petFrame)];
    }
    else if (/^daily-pet-prompt-[0-3]$/.test(event.target.id)) {
      const current = (productionDraft || productionConfig()).petSettings.shotPrompts;
      if (!current || isBusy()) return;
      const prompts = [...current];
      prompts[Number(event.target.id.at(-1))] = event.target.value.replace(/[\r\n]+/gu, ' ');
      event.target.value = prompts[Number(event.target.id.at(-1))];
      editProduction('shotPrompts', prompts);
      refreshPromptIssues(prompts);
    }
    else if (/^daily-pet-shot-[0-3]$/.test(event.target.id)) {
      const notes = [...((productionDraft || productionConfig()).petSettings.shotBriefs || ['', '', '', ''])];
      notes[Number(event.target.id.at(-1))] = event.target.value;
      editProduction('shotBriefs', notes);
    }
    else if (event.target.id === 'daily-pet-visual-brief') editProduction('visualBrief', event.target.value);
    else if (event.target.id === 'daily-source-folder') { sourceDraft = event.target.value === snapshot.config.sourceFolder ? null : event.target.value; clearConsent(); }
    else if (event.target.id === 'daily-start-time') editSchedule('startTime', event.target.value);
    else if (event.target.id === 'daily-execution-date') editSchedule('executionDate', event.target.value);
    else if (event.target.id === 'daily-news-feed') editContent('feedUrl', event.target.value);
    else if (event.target.id === 'daily-news-keywords') editContent('keywords', event.target.value);
    else return;
    updateSettingButtons();
  });
  document.addEventListener('keydown', event => {
    if (!snapshot || event.key !== 'Enter' || event.isComposing || event.target.id !== 'daily-jump') return;
    event.preventDefault();
    changeRecords({ page: Number(event.target.value) });
    document.querySelector('#daily-jump')?.focus({ preventScroll: true });
  });

  document.addEventListener('change', event => {
    if (!snapshot) return;
    if (event.target.id === 'daily-trigger') { changeRecords({ trigger: event.target.value }); return; }
    if (event.target.id === 'daily-source-filter') { changeRecords({ source: event.target.value }); return; }
    if (event.target.id === 'daily-jump') { changeRecords({ page: Number(event.target.value) }); return; }
    if (event.target.id === 'daily-pet-brief-source') briefSource = event.target.value;
    if (event.target.id === 'daily-production-mode') { editProduction('productionMode', event.target.value); update(); }
    if (event.target.matches('[data-daily-consent]')) { authorized = event.target.checked && !busy && !cannotEnable(); updateSettingButtons(); }
    if (event.target.id === 'daily-browser') { browserId = event.target.value; clearConsent(); update(); }
    if (event.target.id === 'daily-execution-mode') { editSchedule('executionMode', event.target.value); update(); }
    if (event.target.name === 'daily-source-mode') { editContent('mode', event.target.value); update(); }
  });
  async function inspectResume(run) {
    const revision = snapshot.revision, original = snapshot;
    const current = () => !!run && snapshot === original && !snapshot.config.enabled && !isBusy() && !hasUnsavedSettings() &&
      run.previewOnly === true && run.trigger === 'preview' && run.status === 'failed' && run.generationState === 'uncertain' &&
      generationResolution(run)?.canAbandon && !generationResolution(run).issue;
    if (!current() || document.querySelector('dialog[open]')) return;
    await inspectPreview({ run, revision, current, when, request, submit: async body => {
      if (!current()) throw new Error('已保存的生产状态发生变化。');
      beginMutation();
      try {
        acceptSnapshot(await request('/resume-generation', body));
        problem = '';
        notify('已保存这条预览的续作请求，请在执行记录中查看结果。');
        await refreshWorkspaceSafely();
      } catch (error) {
        await recoverSnapshot(error);
        throw error;
      } finally { busy = false; update(); }
    } });
  }
  function resolveGeneration(run) {
    if (!run || !generationResolution(run)?.canAbandon || isBusy() || snapshot.config.enabled) { notify('当前记录不能处置，请暂停计划并刷新后核实。'); return; }
    const el = dialog('放弃取回本次预览', `<p>${esc(runTitle(run))}。原生成结果仍不确定。确认后保留原任务和回执，并记录你已放弃取回这条预览；不会把它标记为生成成功。</p><p>此操作不会立即生成、启用计划或发布。继续制作时，需要另建一条预览。</p><form><div class="field"><label for="daily-generation-note">核实说明</label><textarea id="daily-generation-note" name="note" required minlength="10" maxlength="1500" rows="3" placeholder="说明已检查的原任务结果及放弃取回原因"></textarea></div><label class="check-row"><input name="confirmed" type="checkbox" required>我已核实原任务，并决定放弃取回此预览，保留未知结果与原回执</label><p class="form-error" role="alert"></p><button class="button button-green">确认放弃取回</button></form>`);
    let pending = false;
    const form = el.querySelector('form');
    el.querySelector('[data-dialog-close]').onclick = () => { if (!pending) el.close(); };
    el.addEventListener('cancel', event => { if (pending) event.preventDefault(); });
    form.onsubmit = async event => {
      event.preventDefault(); event.stopPropagation();
      if (pending || isBusy()) return;
      const note = form.elements.note.value.trim();
      if (!form.elements.confirmed.checked || note.length < 10 || note.length > 1500) { el.querySelector('.form-error').textContent = '请填写 10 至 1500 字的核实说明，并勾选确认。'; return; }
      const body = { id: run.id, action: 'abandon-preview', confirmed: true, note };
      const controls = [...el.querySelectorAll('button,input,textarea')].map(input => [input, input.disabled]);
      pending = true; beginMutation();
      controls.forEach(([input]) => { input.disabled = true; });
      el.querySelector('.form-error').textContent = '';
      try {
        acceptSnapshot(await request('/resolve-generation', body)); problem = '';
        el.close(); notify('已记录放弃取回，原未知回执保留；可另建预览。');
      } catch (error) {
        await recoverSnapshot(error);
        el.querySelector('.form-error').textContent = problem;
      } finally {
        pending = busy = false;
        controls.forEach(([input, disabled]) => { input.disabled = disabled; });
        update();
      }
    };
  }
  function reconcile(run) {
    if (!run) { notify('暂无待核实记录，请刷新后查看最新状态。'); return; }
    const revision = snapshot.revision, bound = hasWorkBinding(run, 'daily');
    const upload = !bound && browserUploadReview(run);
    const el = dialog('核实发布结果', `<p>${esc(runTitle(run))}${run.binding?.accountId ? `（抖音号 ${esc(run.binding.accountId)}）` : ''}。请到抖音确认后选择实际结果。仍有草稿、定时或审核中的作品时，请保留原记录。</p>
      ${bound ? '<p>此记录已关联平台作品，只能核实对应的公开链接。</p>' : ''}
      <form><div class="field"><label for="daily-result">结果</label><select id="daily-result" name="result" required>
        <option value="">请选择核实结果</option><option value="published">作品已经公开</option><option value="not-published" ${bound ? 'disabled' : ''}>确认完全未发布</option>
      </select></div><div class="field"><label for="daily-url">已发布作品链接</label><input id="daily-url" type="url" name="url" disabled></div>
      ${upload ? '<div id="daily-clear-field" hidden><label class="check-row"><input type="checkbox" name="draftCleared">我已确认没有本条草稿、定时作品或审核中的投稿</label></div>' : ''}
      <label class="check-row"><input name="confirmed" type="checkbox" required>我已在抖音核实此条视频</label>
      <p class="form-error" role="alert"></p><button class="button button-green">保存核实结果</button></form>`);
    let pending = false;
    const form = el.querySelector('form');
    const result = form.elements.result;
    const url = form.elements.url;
    result.onchange = () => {
      url.required = result.value === 'published';
      url.disabled = !url.required;
      form.elements.confirmed.checked = false;
      if (upload) {
        el.querySelector('#daily-clear-field').hidden = result.value !== 'not-published';
        form.elements.draftCleared.required = result.value === 'not-published';
        form.elements.draftCleared.checked = false;
      }
    };
    const close = el.querySelector('[data-dialog-close]');
    close.onclick = () => { if (!pending) el.close(); };
    el.addEventListener('cancel', event => { if (pending) event.preventDefault(); });
    form.onsubmit = async event => {
      event.preventDefault(); event.stopPropagation();
      if (pending || busy) return;
      if (revision !== snapshot.revision) {
        el.querySelector('.form-error').textContent = '记录已经变化，请关闭窗口，核对最新记录后再操作。';
        return;
      }
      const body = { ...Object.fromEntries(new FormData(form)), id: run.id, confirmed: form.elements.confirmed.checked };
      if (upload) body.draftCleared = form.elements.draftCleared.checked;
      const controls = [...el.querySelectorAll('button,input,select')].map(input => [input, input.disabled]);
      pending = true; beginMutation();
      controls.forEach(([input]) => { input.disabled = true; });
      el.querySelector('.form-error').textContent = '';
      try {
        acceptSnapshot(await request('/reconcile', body, { revision })); problem = '';
        el.close(); notify('核实结果已保存');
        await refreshWorkspaceSafely();
      } catch (error) {
        await recoverSnapshot(error);
        el.querySelector('.form-error').textContent = revision !== snapshot.revision ?
          '记录已经变化，请关闭窗口，核对最新结果。' : problem;
      } finally {
        pending = busy = false;
        controls.forEach(([input, disabled]) => { input.disabled = disabled; });
        if (snapshot.revision !== revision) form.querySelector('button').disabled = true;
        update();
      }
    };
  }
  document.addEventListener('click', async event => {
    const filter = event.target.closest('[data-daily-filter]');
    if (filter && !busy && snapshot && Object.hasOwn(recordFilters, filter.dataset.dailyFilter)) {
      changeRecords({ group: filter.dataset.dailyFilter });
      document.querySelector(`[data-daily-filter="${records.group}"]`)?.focus({ preventScroll: true });
      return;
    }
    const button = event.target.closest('[data-daily]');
    if (!button || button.disabled || busy) return;
    const action = button.dataset.daily;
    if (action === 'refresh') { await load(); return; }
    if (!snapshot) return;
    if (action === 'clear-records' || action === 'review-records') {
      changeRecords({ ...initialRecords(), group: action === 'review-records' ? 'review' : 'all' }, true);
      if (action === 'review-records') {
        document.querySelector('#daily-records')?.scrollIntoView({ block: 'start' });
        document.querySelector('[data-daily-filter="review"]')?.focus({ preventScroll: true });
      }
      return;
    }
    if (action === 'next' || action === 'previous') {
      changeRecords({ page: records.page + (action === 'next' ? 1 : -1) });
      const target = document.querySelector(`[data-daily="${action}"]:not(:disabled)`) || document.querySelector('#daily-jump');
      target?.focus({ preventScroll: true });
      return;
    }
    if (action === 'discard-draft' || action === 'keep-draft') {
      const id = button.dataset.group;
      if (!Object.hasOwn(settingGroups, id)) return;
      if (action === 'discard-draft') settingGroups[id].discard();
      conflicts.delete(id);
      clearConsent();
      update();
      return;
    }
    if (['pet-fixed-duet', 'pet-fixed-custom', 'pet-unlock'].includes(action)) {
      const config = productionDraft || productionConfig();
      if (isBusy() || config.productionMode !== 'ai-pet') return;
      const pet = config.petSettings;
      if (action === 'pet-unlock') {
        if (!pet.shotPrompts || pet.shotPrompts.some(prompt => prompt.trim()) &&
          !confirm('切回模型写分镜会移除草稿里的四段固定英文，中文动作说明和首帧都会保留。继续吗？')) return;
        editProduction('shotPrompts', null);
      } else if (pet.shotPrompts) return;
      else if (action === 'pet-fixed-duet') {
        const notes = petBriefsFromVideo(newVideo('kitten-duet'));
        if (pet.shotBriefs?.some((note, i) => note.trim() && note !== notes[i]) &&
          !confirm('固定双猫脚本会替换四格动作说明并填入英文。现有首帧保留。继续吗？')) return;
        editProduction('shotBriefs', notes);
        editProduction('shotPrompts', kittenDuetPrompts());
      } else editProduction('shotPrompts', ['', '', '', '']);
      update();
      document.querySelector(action === 'pet-unlock' ? '#daily-pet-shot-0' : '#daily-pet-prompt-0')?.focus();
      notify('已更新当前草稿，尚未保存。');
      return;
    }
    if (action === 'pet-apply-briefs') {
      const config = productionDraft || productionConfig();
      if (isBusy() || config.productionMode !== 'ai-pet' || config.petSettings.shotPrompts) return;
      try {
        const project = briefSource === 'kitten-duet' ? newVideo('kitten-duet')
          : getVideos().find(video => 'video:' + video.id === briefSource);
        if (!project) throw new Error('这个制作项目已变更或移除，请重新选择。');
        const next = petBriefsFromVideo(project);
        const previous = config.petSettings.shotBriefs;
        if (previous?.some((note, i) => note.trim() && note !== next[i])
          && !confirm('当前四格中已有不同的动作说明。要替换这四格吗？其他设置和原项目都会保留。')) return;
        editProduction('shotBriefs', next); update();
        document.querySelector('#daily-pet-shot-0')?.focus();
        notify('四段动作已填入，尚未保存。请先核对首帧与动作方向。');
      } catch (error) { notify(error.message); }
      return;
    }
    if (action === 'jump-jimeng') {
      document.querySelector('#daily-jimeng')?.scrollIntoView({ block: 'center' });
      document.querySelector('[data-daily="jimeng-status"]')?.focus({ preventScroll: true });
      return;
    }
    if (action === 'inspect-resume') { await inspectResume(snapshot.runs.find(row => row.id === button.dataset.id)); return; }
    if (action === 'jimeng-status') {
      if (checkingJimeng) return;
      checkingJimeng = true; update();
      try { jimeng = await request('/jimeng-status'); }
      catch { jimeng = { issue: '读取本机即梦记录失败，请检查工作台连接后再次核对。' }; }
      finally { checkingJimeng = false; update(); }
      return;
    }
    if (action === 'resolve-generation') { resolveGeneration(snapshot.runs.find(r => r.id === button.dataset.id)); return; }
    if (action === 'reconcile') {
      const run = button.dataset.id ? snapshot.runs.find(r => r.id === button.dataset.id && needsReconcile(r)) :
        snapshot.runs.find(r => r.status === 'uncertain' && needsReconcile(r)) || snapshot.runs.find(needsReconcile);
      if (!run) {
        const preview = snapshot.runs.find(r => generationResolution(r)?.canAbandon);
        if (preview) await inspectResume(preview);
        else if (snapshot.runs.some(r => generationResolution(r)?.issue)) document.querySelector('#daily-jimeng')?.scrollIntoView({ block: 'center' });
        else notify('暂无待核实记录，请刷新后查看。');
      }
      else reconcile(run);
      return;
    }
    if (action === 'export') {
      if (exporting) return;
      const revision = snapshot.revision;
      button.disabled = exporting = true;
      try {
        const full = await request('', undefined, { complete: true });
        if (full.revision !== revision || revision !== snapshot.revision)
          throw new Error('运行记录已更新，请刷新后重新导出。');
        if (!Array.isArray(full.runs) || full.panelRevision || full.unchanged)
          throw new Error('未取得完整记录，请稍后重新导出。');
        download({ ...full, exportedAt: new Date().toISOString() }, 'doufeng-daily-production.json');
      } catch (error) { notify(error.message); }
      finally {
        exporting = false;
        const current = document.querySelector('[data-daily="export"]');
        if (current) current.disabled = busy;
      }
      return;
    }
    if (!['production-settings', 'browsers', 'toggle', 'source', 'content-source', 'default-news', 'schedule', 'sync', 'connect', 'preview', 'check'].includes(action)) return;
    const saving = action === 'default-news' ? 'content-source' : action;
    if (conflicts.has(saving)) { notify('已保存的设置有变化，请先核对本页草稿。'); return; }
    if (action === 'default-news' && contentDraft && !confirm('将替换本页未保存的内容来源并保存科技资讯，继续吗？')) return;
    if (['sync', 'check', 'preview'].includes(action) && (isBusy() || hasUnsavedSettings())) return;
    const enabling = action === 'toggle' && !snapshot.config.enabled;
    if (enabling && (!authorized || cannotEnable())) return;
    const authorizedConfig = enabling ? JSON.stringify(snapshot.config) : '';
    if (action === 'production-settings' && productionDraft?.petSettings.shotPrompts) {
      const prompts = productionDraft.petSettings.shotPrompts;
      const bad = prompts.findIndex((_, i) => !!promptIssue(prompts, i));
      if (bad >= 0) {
        notify(`镜头 ${bad + 1} 的英文提示词需要修改。${promptIssue(prompts, bad)}`);
        const section = document.querySelector('.pet-shot-briefs');
        if (section) section.open = true;
        document.querySelector('#daily-pet-prompt-' + bad)?.focus();
        return;
      }
    }
    if (action === 'schedule' && (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(scheduleDraft?.startTime || '') || scheduleDraft.executionMode === 'once' && !/^\d{4}-\d{2}-\d{2}$/.test(scheduleDraft.executionDate))) { notify('请选择有效的开始时间和单次日期。'); return; }
    if (action === 'content-source' && (contentDraft || sourceConfig()).mode === 'news') {
      const feed = sourceLink((contentDraft || sourceConfig()).feedUrl);
      if (!feed || new URL(feed).protocol !== 'https:') { notify('请填写有效的公开 HTTPS RSS 地址。'); return; }
    }
    beginMutation();
    try {
      if (action === 'browsers') {
        browsers = (await request('/browsers')).browsers;
        if (browserId && !browsers.some(browser => browser.id === browserId)) { browserId = ''; clearConsent(); }
        if (!browsers.length) throw new Error('没有可用浏览器，请连接扩展后重试。');
        problem = '';
      } else {
        if (enabling && !isPet() && !snapshot.eligible) {
          acceptSnapshot(await request('/sync', {}));
          if (!authorized || cannotEnable() || JSON.stringify(snapshot.config) !== authorizedConfig)
            throw new Error('同步期间账号或生产设置已变化，未发送开启请求。请重新核对。');
        }
        const body = action === 'toggle' ? { enabled: enabling, authorized: enabling && authorized }
          : action === 'production-settings' ? (productionDraft || productionConfig())
          : action === 'source' ? { folder: sourceDraft ?? snapshot.config.sourceFolder }
          : action === 'content-source' ? { ...(contentDraft || sourceConfig()) }
          : action === 'default-news' ? { mode: 'news', feedUrl: defaultNewsFeed, keywords: '' }
          : action === 'schedule' ? { ...scheduleDraft }
          : action === 'connect' ? { browserId } : {};
        acceptSnapshot(await request('/' + saving, body), saving);
        if (Object.hasOwn(settingGroups, saving)) {
          settingGroups[saving].discard();
          clearConsent();
        }
        if (action === 'connect' || action === 'toggle') clearConsent();
        if (action === 'toggle' && snapshot.config.enabled !== enabling)
          throw new Error('当前开关状态已变化，请核实最新计划。不会重复发送操作。');
        problem = '';
        notify({
          preview: '已开始生成预览，不会发布', source: '来源已保存，以后开工前自动同步',
          'production-settings': '成片方式已保存，请检查制作条件后开启计划',
          'content-source': '内容来源已保存，请核对后重新开启计划',
          'default-news': '已保存科技资讯来源，可先采集资讯和生成预览',
          schedule: `已保存：${scheduleText()}，请核对并重新开启计划`,
          sync: isPet() ? '萌宠参考采集完成' : isNews() ? '资讯采集完成' : '商品同步完成', connect: '账号已识别，请核对目标抖音号',
          check: '运行条件检查完成，请查看准备清单',
          toggle: snapshot.config.enabled ? `已开启：${scheduleText()}` : '已暂停生产计划'
        }[action]);
        if (['preview', 'sync', 'toggle'].includes(action)) await refreshWorkspaceSafely();
      }
    } catch (error) { await recoverSnapshot(error); }
    finally { busy = false; update(); }
  });
  function editing(root) {
    const active = document.activeElement;
    return root.contains(active) && (active.isContentEditable || active.matches('textarea,select,input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"])'));
  }
  function pauseRefresh(root) {
    return document.querySelector('dialog[open]') || editing(root) || [...root.querySelectorAll('video')].some(video => !video.paused);
  }
  const poll = () => load({ background: true });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && timer != null) void poll(); });
  return {
    mount(id = '') {
      if (id) Object.assign(records, initialRecords(), { locate: id });
      else records.locate = '';
      timer ??= setInterval(poll, 5000);
      return load();
    },
    unmount() {
      ++loadVersion;
      loading = authorized = false;
      if (timer != null) clearInterval(timer);
      timer = undefined;
    },
    render: () => `<div class="page-head"><div><p class="eyebrow">DAILY PRODUCTION</p><h1>每日自动生产</h1><p>一次设置，查看每天的内容采集、成片和发布结果。</p></div><button class="button button-light" data-daily="refresh" ${busy || loading ? 'disabled' : ''}>刷新</button></div><div id="daily-production-root">${markup()}</div>` };
}
