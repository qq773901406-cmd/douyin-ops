import { esc, localDay, dateTime, csv, download } from './workspace-ui.js';
import { shopPlatforms, productDraftImages, productDraftWarning, withoutDraftImage } from '../workbuddy/connector/lib/shop-products.mjs';
import { productCopyWarning } from '../workbuddy/connector/lib/shop-copy.mjs';
import { draftIdentityLock, isDouyinVideoDraft, localVideoHash, publicationEvidence, publicationRecorded, workspaceVideoIndex } from '../shared/publish-target.mjs';
import { fileIssue, uploadLocalVideo, videoTitle } from './local-video.js';
import { pickCovers, coverPanel, previewCovers, exportCovers } from './video-covers.js';
import { canExportMaterials } from '../shared/draft-materials.mjs';
import { showDraftMaterials } from './planner-materials.js';
import { pictureInterval, videoAttachment, videoLabel } from '../shared/local-video.mjs';
import { draftPublishCopy, matchingLocalVideo } from '../shared/automation-model.mjs';

import { studioVersions } from '../shared/studio-versions.mjs';
import { revisionCopy, versionPanel } from './studio-versions.js';
import { filmButton, filmComparison, previousFilm } from './film-comparison.js';
import { pendingFilmReviews } from './film-notes.js';
import { suggestVideoCopy, untouchedCopy } from './planner-suggestions.js';
import { blank, declarationInfo, changedChecks, copyNeedsNewVideo, editDraft, indexDraftQueue, plannerRows, saveDraft, statuses } from './planner-model.js';
import { oldPlannerKey, plannerKey, plannerCache, readPlannerCache } from './planner-cache.js';

export function createPublishPlanner({ getState, save, render, notify, go, remove, track, openStudio, studioEdits, savedRevision, active = () => true }) {
  let selected = null, values = blank(), baseline = null, dirty = false;
  let upload = null, coverRequest, coverPreview, materials, pendingTiming;
  let suggested, filmViewer, inherited = '';
  let month = new Date(new Date().getFullYear(), new Date().getMonth(), 1), mode = 'list', query = '', status = '', day = '';
  let editorAccount, recovery = null, restored = false, storageFailed = false, legacyLoaded = false;
  const account = () => getState().account || '';
  function persist() {
    if (editorAccount !== account() || recovery?.source === plannerKey(editorAccount)) return false;
    try {
      sessionStorage.setItem(plannerKey(editorAccount), plannerCache(editorAccount, selected, baseline, values));
      if (legacyLoaded) { sessionStorage.removeItem(oldPlannerKey); legacyLoaded = false; }
      storageFailed = false;
      return true;
    } catch {
      if (!storageFailed) notify('浏览器暂存失败，离开页面前请保存草稿。');
      storageFailed = true;
      return false;
    }
  }
  function clear() {
    try {
      if (!recovery || recovery.source !== plannerKey(editorAccount)) sessionStorage.removeItem(plannerKey(editorAccount));
      if (legacyLoaded) sessionStorage.removeItem(oldPlannerKey);
    } catch { notify('无法清除暂存，请核对浏览器存储权限。'); }
    legacyLoaded = restored = storageFailed = false;
  }
  function reset({ keepCache = false } = {}) {
    coverPreview?.abort();
    coverRequest?.abort(); coverRequest = null;
    if (upload) { upload.controller.abort(); upload = null; }
    selected = null; values = blank(); baseline = null; dirty = false; previewOpen = false;
    suggested = pendingTiming = undefined;
    inherited = '';
    if (!keepCache) clear();
  }
  function syncAccount() {
    if (editorAccount === account()) return;
    reset({ keepCache:true });
    editorAccount = account();
    recovery = null; legacyLoaded = restored = storageFailed = false;
    query = day = status = ''; listLimit = 40;
    let entry;
    try { entry = readPlannerCache(getState(), sessionStorage); } catch { return; }
    if (!entry) return;
    if (entry.problem) { recovery = entry; return; }
    selected = entry.id; baseline = entry.baseline; values = entry.values;
    legacyLoaded = entry.source === oldPlannerKey;
    dirty = restored = true;
  }
  function editorMessage() {
    if (recovery) return `<div class="plan-receipt" role="status">${esc(recovery.problem)}
      <div class="row-actions"><button type="button" class="text-link" data-plan="backup-cache">导出暂存</button>
      <button type="button" class="text-link" data-plan="forget-cache">清除这份暂存</button></div></div>`;
    if (!dirty) return '';
    const current = selected && getState().drafts.find(draft => draft.id === selected);
    const stale = selected && baseline !== JSON.stringify(current);
    if (!stale && !restored) return '';
    return `<div class="plan-receipt" role="status">${stale
      ? '原草稿已更新或被移除。为避免覆盖，请另存新草稿或重新载入。'
      : '已恢复本标签页中未保存的编辑。'}
      <button type="button" class="text-link" data-plan="discard-cache">${current ? '放弃编辑并载入当前稿件' : '放弃这份编辑'}</button></div>`;
  }
  const dirtyLabel = () => !dirty ? (selected ? '已保存' : '本机保存')
    : storageFailed || recovery?.source === plannerKey(editorAccount) ? '仅在当前页' : '编辑已暂存';
  let queue = new Map(), queueAccount = '', queueError = '', reading = null, seenAt = 0, official = false;
  let listLimit = 40;
  const sending = new Set();
  const currentQueue = () => queueAccount === getState().account ? queue : new Map();
  const filtered = () => plannerRows(getState(), { status, query, day, queue: currentQueue(), platforms: shopPlatforms });
  // Only rebuild the index on render / queue refresh, never per keystroke.
  // Recheck against live data on the two actions that use ancestry.
  let versionIndex=new Map(),reviewIndex=new Map();
  const refreshVersions=()=>{
    versionIndex=studioVersions(getState(),currentQueue());
    reviewIndex=pendingFilmReviews(getState(),studioEdits?.());
  };
  function reviewNotice(id,links) {
    const review=reviewIndex.get(id);
    if (!review) return '';
    const action=(key,label)=>'<button type="button" class="text-link" data-plan="'+key+'" data-id="'+esc(id)+'">'+label+'</button>';
    return '<div class="plan-review-pending" role="status"><span>'+esc(review.notice)+'</span>'+
      (links && review.count ? action('resume-review','继续核对标记'):'')+
      (review.shotId && openStudio ? action('resume-rework','回到返工分镜'):'')+'</div>';
  }
  const inQueue = () => selected && currentQueue().has(selected);
  function identityLock() {
    const state=getState();
    return draftIdentityLock(selected && state.drafts.find(row=>row.id===selected),state.metrics,inQueue());
  }
  function lockNotice(lock) {
    const text={
      receipt:'已关联投稿记录，原片和平台已锁定。',
      queue:'已进入送审队列，原片和平台已锁定。',
      managed:'原任务管理这份草稿的素材和平台。',
      archive:'这份草稿对应已归档的制作任务，仍可为原片选封面。'
    }[lock];
    return text ? text+' 如需换片，请另存新草稿。' : '';
  }
  function syncLock() {
    const form=document.querySelector('#planner-form'), lock=identityLock();
    if (!form || form.dataset.lock===lock) return;
    form.dataset.lock=lock;
    form.elements.platform.disabled=!!lock;
    form.elements.format.disabled=!!lock;
    form.querySelector('[data-plan-lock]').textContent=lockNotice(lock);
    if (lock && upload) { upload.controller.abort(); upload=null; notify('已核对原稿关联，换片已停止。'); }
    refreshMedia();
  }
  function unmount() {
    filmViewer?.close(); filmViewer=null;
    materials?.close(); materials=null;
    coverPreview?.abort();
    coverRequest?.abort(); coverRequest = null;
    reading?.abort();
    reading = null;
  }
  async function mount() {
    const state = getState(), account = state.account;
    unmount();
    if (active()) loadCoverPreview();
    if (queueAccount !== account) {
      queueAccount = account; queueError = ''; seenAt = 0; queue = new Map(); official = false;
    }
    if (!active() || !account) return;
    const request = new AbortController();
    reading = request;
    const el = document.querySelector('#plan-results');
    const valid = () => reading === request && active() && el?.isConnected && getState().account === account;
    try {
      const response = await fetch('/api/automation/draft-status', { cache: 'no-store',
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(10000)]) });
      if (!valid()) return;
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (!valid()) return;
      queue = indexDraftQueue(data, account);
      official = data.official === true;
      seenAt = Date.now(); queueError = '';
    } catch (error) {
      if (!valid()) return;
      queueError = error.message?.startsWith('请切回') ? error.message : '暂时无法更新队列状态，送审前会再次核对。';
      if (queueError.startsWith('请切回')) { queue = new Map(); seenAt = 0; official = false; }
    } finally {
      if (valid()) {
        reading = null;
        refreshVersions();
        updateResults();
        refreshCopy();
        const info = document.querySelector('#plan-linked');
        if (info) info.innerHTML = linkedNotice();
        const version=document.querySelector('#plan-version');
        if (version) version.innerHTML=versionPanel(versionIndex.get(selected));
        syncLock();
      }
    }
  }
  function linkedNotice() {
    if (!inQueue()) return '';
    const receipt = queue.get(selected);
    return `<div class="plan-receipt">队列 · ${esc(receipt.label)}
      <small>修改草稿不会同步到已送审的副本。另存时需重新选择视频。</small>
      <button type="button" class="text-link" data-plan="locate" data-id="${esc(selected)}">查看队列记录</button>
    </div>`;
  }
  async function queueSnapshot() {
    const res = await fetch('/api/automation', { cache: 'no-store', signal: AbortSignal.timeout(15000) });
    const data = await res.json();
    if (!res.ok || !data.ok || !data.revision || !Array.isArray(data.items))
      throw new Error(data.message || '无法读取自动发布状态。');
    if (data.workspaceMismatch) throw new Error('请切回发布队列绑定的工作区后再送审。');
    return data;
  }
  async function enqueue(id, button) {
    if (sending.has(id)) return;
    const state = getState(), draft = state.drafts.find(d => d.id === id);
    if (!draft) { notify('草稿已不存在'); return; }
    if (!isDouyinVideoDraft(draft)) { notify('自动发布队列只支持抖音视频。'); return; }
    if (draft.sourceProductionId) { notify('此成片由每日自动生产管理，请在那里查看发布结果。'); go('production'); return; }
    if (selected === id && dirty) { notify('当前草稿有未保存的修改，请先保存再送审。'); return; }
    if (publicationRecorded(draft, state.metrics)) { notify('已有提交、发布或作品关联记录，请先核对，未重复入队。'); return; }
    const index = workspaceVideoIndex(state);
    if (index.linkedHashes.has(localVideoHash(draft)) || index.recorded.has(id)) {
      notify('相同视频已有抖音投稿记录，请查看原稿或回收站。'); return;
    }
    if (!draft.asset) { notify('该草稿还没有素材路径，无法加入自动发布。'); return; }
    const request = { draftId: id, workspaceAccount: state.account, updatedAt: draft.updatedAt || '' };
    const version = JSON.stringify(draft);
    const unchanged = () => active() && !(selected === id && dirty) && request.workspaceAccount === getState().account &&
      version === JSON.stringify(getState().drafts.find(d => d.id === id)) && !publicationRecorded(draft, getState().metrics);
    const locate = entry => {
      if (!unchanged() || dirty) return;
      go(/^[a-f0-9-]{36}$/.test(entry?.id) ? 'automation?record=' + entry.id : 'automation');
    };
    const matching = snapshot => snapshot.items.filter(item => item.sourceDraftId === id);
    const label = button.textContent;
    sending.add(id);
    button.disabled = true;
    button.textContent = '正在核对草稿…';
    let posted = false;
    try {
      if (savedRevision) request.workspaceRevision = await savedRevision();
      if (!unchanged()) throw new Error('当前草稿、页面或账号已变化，未送审。');
      const snap = await queueSnapshot();
      const existing = matching(snap);
      if (existing.length) {
        notify('草稿已在自动发布队列中，请查看原记录。');
        locate(existing.length === 1 ? existing[0] : null); return;
      }
      const duplicate = matchingLocalVideo(snap.items,localVideoHash(draft),snap.config?.accountId);
      if (duplicate) {
        notify('相同成片已有队列记录。未更改原稿文案或声明，未重复送审。');
        locate(duplicate); return;
      }
      if (!unchanged()) throw new Error('当前草稿、页面或账号已变化，未送审。');
      const known=new Map(snap.items.filter(item=>item.sourceDraftId).map(item=>[item.sourceDraftId,item]));
      const versionInfo=studioVersions(getState(),known).get(id);
      const review=pendingFilmReviews(getState(),studioEdits?.()).get(id);
      const warning=[review?.notice,versionInfo?.notice].filter(Boolean).join('\n');
      if (warning && !confirm(warning+'\n当前选择《'+(versionInfo?.title || draft.pubTitle || draft.title)+'》。仍要将这一版送至本机待审批队列吗？')) return;
      button.textContent = '正在送审…';
      posted = true;
      const res = await fetch('/api/automation/import-draft', { method: 'POST', signal: AbortSignal.timeout(15 * 60000),
        headers: { 'Content-Type': 'application/json', 'If-Match': snap.revision }, body: JSON.stringify(request) });
      const data = await res.json();
      if (!res.ok) throw Object.assign(new Error(data.message || '加入自动发布失败。'), { status: res.status });
      const rows = matching(data);
      if (!data.ok || rows.length !== 1 || data.result?.id !== rows[0].id || !data.result?.added ||
          rows[0].status !== 'pending' || rows[0].approval || rows[0].queueArchivedAt) throw new Error('待审批回执需要核对。');
      notify('已送至待审批队列，尚未投稿。请预览并确认排期。');
      locate(rows[0]);
    } catch (error) {
      if (!posted || error.status >= 400 && error.status < 500) { notify(error.message); return; }
      button.textContent = '正在核对送审结果…';
      try {
        const rows = matching(await queueSnapshot());
        if (rows.length === 1) {
          notify('已找到这份草稿的队列记录，请查看当前状态。未重复送审。');
          locate(rows[0]); return;
        }
      } catch { /* Only query existing rows. Do not send the draft again. */ }
      notify('尚未核实送审结果。请在「每日自动发布」查找原记录，未自动重试。');
    } finally {
      sending.delete(id);
      button.disabled = false;
      button.textContent = label;
      if (active() && !button.isConnected && document.querySelector?.('#plan-results')) updateResults();
    }
  }
  function open(id) {
    syncAccount();
    if (id && !getState().drafts.some(draft => draft.id === id)) { notify('草稿已不存在'); return false; }
    if (upload && !confirm('正在复制视频，停止复制并切换草稿？')) return false;
    if (dirty && !confirm('放弃尚未保存的发布草稿编辑？')) return false;
    reset();
    if (id) {
      const draft = getState().drafts.find(d => d.id === id);
      selected = id; baseline = JSON.stringify(draft); values = editDraft(draft);
    }
    go('publish'); return true;
  }
  function list(items) {
    if (!items.length) {
      if (getState().drafts.length) return '<div class="empty"><b>没有找到匹配的草稿</b><button class="text-link" data-plan="clear-filter">清空筛选</button></div>';
      return '<div class="empty"><b>保存后的草稿会显示在这里</b><p>也可以从视频制作台转入成片。</p><button class="button button-light" type="button" data-go="video">打开视频制作台</button></div>';
    }
    const shown = items.slice(0, listLimit).map(({ draft:d, stamp, late, evidence, receipt, platform, duplicate, requiredDeclaration }) => {
      const id = esc(d.id), version=versionIndex.get(d.id);
      const label = { platform:'已关联平台作品', submission:'已有提交记录', manual:'本机发布记录' }[evidence];
      const canSend = d.asset && isDouyinVideoDraft(d) && !evidence && !duplicate;
      const copy = canSend && !receipt && !d.sourceProductionId && draftPublishCopy(d);
      const tooLong = copy && copy.captionLength > 1000;
      const sendingNow = sending.has(d.id);
      const timeKind = d.platformPublishedAt ? '平台发布时间' : d.publishedAt ? '本机记录时间' : '计划时间';
      return `<article class="publish-item" data-plan-row="${id}">
        <div><div class="chip-list">
          <span class="pill blue">${esc(platform)}</span>
          <span class="pill ${late ? 'orange' : ''}">${esc(d.status || '待人工准备')}</span>
          ${version ? '<span class="pill '+(version.notice?'orange':'green')+'">'+esc(version.label)+'</span>' : ''}
          ${late ? '<span class="pill orange">计划已逾期</span>' : ''}
          ${label ? '<span class="pill">' + label + '</span>' : ''}
          ${canSend && requiredDeclaration ? '<span class="pill">' + (requiredDeclaration === 'ai-generated' ? 'AI 生成' : '站外来源') + '</span>' : ''}
        </div><h3>${esc(d.pubTitle || d.title)}</h3>
        ${version?.notice ? '<p class="plan-queue-label attention">'+esc(version.notice)+'</p>' : ''}
        ${reviewNotice(d.id,true)}
        ${receipt ? `<p class="plan-queue-label${receipt.attention ? ' attention' : ''}">队列 · ${esc(receipt.label)}</p>` : ''}
        ${duplicate ? '<p class="plan-queue-label attention">相同视频已有抖音投稿记录。' + (duplicate.id ? '请核对原稿。' : '请核对回收站。') + '</p>' : ''}
        ${tooLong ? '<p class="plan-queue-label attention">文案和话题超出 ' + (copy.captionLength - 1000) + ' 字，请编辑后送审。</p>'
          : copy?.shortened ? '<p class="plan-queue-label">送审标题 · ' + esc(copy.title) + '</p>' : ''}
        <p>${timeKind} · ${esc(dateTime(stamp))}</p>
        <small title="${esc(d.asset)}">${esc(videoLabel(d) || d.asset || '素材待补充')}</small></div>
        <div class="row-actions">
          ${d.sourceProductionId ? '<button type="button" class="button button-light" data-go="production">查看每日生产</button>'
          : receipt ? `<button type="button" class="button button-light" data-plan="locate" data-id="${id}">查看队列记录</button>`
          : duplicate?.id ? `<button type="button" class="button button-light" data-plan="edit" data-id="${esc(duplicate.id)}">查看原稿</button>`
          : canSend && !tooLong ? `<button type="button" class="button button-green" data-plan="enqueue" data-id="${id}" ${sendingNow ? 'disabled' : ''}>${sendingNow ? '核对送审中…' : '送至待审批'}</button>` : ''}
          ${canExportMaterials(d) ? `<button type="button" class="button button-light" data-plan="materials" data-id="${id}">导出投稿资料</button>` : ''}
          <button type="button" class="button button-light" data-plan="edit" data-id="${id}">编辑</button>
          ${d.status === '已发布' ? `<button type="button" class="button button-light" data-plan="track" data-id="${id}">记录效果</button>` : ''}
          <button type="button" class="text-link" data-plan="delete" data-id="${id}">移入回收站</button>
        </div></article>`;
    }).join('');
    return shown + (listLimit < items.length
      ? `<button type="button" class="button button-light plan-more" data-plan="more">再显示 ${Math.min(items.length-listLimit,40)} 条 · 还剩 ${items.length-listLimit} 条</button>` : '');
  }
  function calendar(items) {
    const first = new Date(month.getFullYear(), month.getMonth(), 1); first.setDate(first.getDate() - (first.getDay() + 6) % 7);
    const groups = new Map();
    for (const row of items) {
      if (!groups.has(row.key)) groups.set(row.key, []);
      groups.get(row.key).push(row.draft);
    }
    return `<div class="calendar-scroll"><div class="calendar-grid">${['一', '二', '三', '四', '五', '六', '日'].map(d => `<div class="calendar-weekday">周${d}</div>`).join('')}${Array.from({ length: 42 }, (_, index) => {
      const date = new Date(first); date.setDate(first.getDate() + index); const key = localDay(date);
      const drafts = groups.get(key) || [];
      return `<button type="button" class="calendar-day ${date.getMonth() !== month.getMonth() ? 'outside' : ''} ${key === localDay() ? 'today' : ''}" data-plan="day" data-day="${key}" aria-label="${key}，${drafts.length} 条内容"><b>${date.getDate()}</b>${drafts.slice(0, 3).map(d => `<span class="calendar-entry ${d.status === '已发布' ? 'done' : ''}">${esc(d.pubTitle || d.title)}</span>`).join('')}${drafts.length > 3 ? `<small>另有 ${drafts.length - 3} 条</small>` : ''}</button>`;
    }).join('')}</div></div><p class="form-hint">未排期的 ${groups.get('')?.length || 0} 条草稿可在列表查看。日历显示本机时区，仅作计划记录。</p>`;
  }
  function results() {
    const items = filtered();
    const refresh = getState().account && getState().drafts.some(d => isDouyinVideoDraft(d) && !d.sourceProductionId);
    return `<div class="list-meta">
      <span>${items.length} 条内容${day ? ' · ' + esc(day) : ''}</span>
      ${day ? '<button class="text-link" data-plan="clear-day">清除日期筛选</button>' : ''}
      ${refresh ? `<button class="text-link" data-plan="refresh" title="仅查询当前队列，不会提交或审批">
        ${seenAt && queueAccount === getState().account ? esc(new Date(seenAt).toLocaleTimeString('zh-CN',{ hour12:false })) + ' · ' : ''}刷新队列状态</button>` : ''}
    </div>
    ${refresh && queueError && queueAccount === getState().account ? '<p class="form-hint" role="status">' + esc(queueError) + '</p>' : ''}
    ${mode === 'calendar' ? calendar(items) : list(items)}`;
  }
  function updateResults() {
    const el = document.querySelector('#plan-results');
    if (!el) return;
    const focused = el.contains(document.activeElement) && document.activeElement?.dataset;
    // A late queue response often changes only the time in the header.
    // Keep unchanged cards mounted between pointerdown and click, including
    // when the user starts reviewing as soon as the draft list appears.
    const template=document.createElement('template');
    template.innerHTML=results();
    const before=[...el.children],after=[...template.content.children];
    if (before.length!==after.length) el.replaceChildren(template.content);
    else for (const [index,next] of after.entries()) {
      if (!before[index].isEqualNode(next)) before[index].replaceWith(next);
    }
    if (focused?.plan) {
      const match = [...el.querySelectorAll('[data-plan]')].find(button =>
        button.dataset.plan === focused.plan && button.dataset.id === focused.id && button.dataset.day === focused.day);
      match?.focus({ preventScroll:true });
    }
  }
  function refilter() { listLimit = 40; updateResults(); }
  function planDeclaration() {
    inherited = localVideoHash(values) && workspaceVideoIndex(getState()).declarations.get(localVideoHash(values)) || '';
    const { source, effective, conflict } = declarationInfo(values,inherited);
    if (conflict) return '<p class="form-hint danger-text">相同视频的内容声明存在冲突，请核对原稿。</p>';
    if (source) {
      const label = source === 'ai-generated' ? '<span data-ai-label>AI 生成</span>' : '转载信息（站外来源）';
      return '<p class="form-hint">' + label + (inherited ? ' · 本机相同视频已声明' : ' · 草稿已声明') + '，送审时保留。</p>';
    }
    if (upload || !localVideoHash(values) || !canAttach()) return '';
    return `<div class="plan-source">
      <label for="plan-declaration">内容声明</label>
      <select id="plan-declaration">
        <option value="">未标注</option>
        <option value="ai-generated" ${effective==='ai-generated'?'selected':''}>AI 生成</option>
        <option value="external-source" ${effective==='external-source'?'selected':''}>转载信息（站外来源）</option>
      </select>
      <small>如适用请标注，保存后同一视频沿用声明。</small>
    </div>`;
  }
  function allowSuggestions() {
    return !upload && canAttach() && editorAccount === account();
  }
  function previousCopy(recheck=false) {
    if (!selected) return {};
    if (recheck) refreshVersions();
    const info=versionIndex.get(selected);
    if (!info?.original) return {};
    return revisionCopy(values,info,getState().drafts.find(row=>row.id===info.original));
  }
  function suggestionsMarkup() {
    if (!allowSuggestions()) return '';
    const undo = untouchedCopy(values, suggested);
    if (Object.keys(undo).length) return `<span>${suggested.revision?'已带入上一版文字，请核对':'已补齐空白项，请核对'}</span>
      ${!suggested.revision && 'caption' in undo ? '<button type="button" class="text-link" data-plan="next-copy">换一句</button>' : ''}
      <button type="button" class="text-link" data-plan="undo-copy">撤销补齐</button>`;
    const fields = { pubTitle:'标题', caption:'文案', hashtags:'话题' };
    const copy=previousCopy();
    if (Object.keys(copy).length) return '<button type="button" class="text-link" data-plan="revision-copy">沿用上一版'+
      Object.keys(copy).map(key=>fields[key]).join('和')+'</button><span>仅带入文字，请重新核对</span>';
    const patch = suggestVideoCopy(values);
    if (!Object.keys(patch).length) return '';
    const label = Object.keys(patch).map(key=>fields[key]).join('和');
    return '<button type="button" class="text-link" data-plan="suggest-copy">补齐' + label + '</button><span>本地建议 · 只填空白项</span>';
  }
  function applySuggestion(form,action) {
    if (!form || !allowSuggestions()) return;
    const before = untouchedCopy(values,suggested);
    let patch;
    if (action === 'undo-copy') {
      patch = before; suggested = undefined;
    } else if (action === 'next-copy') {
      if (!('caption' in before)) return;
      const next = suggestVideoCopy({...values,caption:''},suggested.variant + 1);
      if (!next.caption) { notify('当前内容没有其他建议。'); return; }
      patch = {caption:next.caption};
      suggested.applied.caption = next.caption; suggested.variant++;
    } else {
      const revision=action==='revision-copy';
      patch = revision?previousCopy(true):suggestVideoCopy(values);
      suggested = {revision,variant:0, applied:patch, before:Object.fromEntries(Object.keys(patch).map(key=>[key,values[key]]))};
    }
    if (!Object.keys(patch).length) return;
    for (const [key, value] of Object.entries(patch)) form.elements[key].value = value;
    capture(form);
    const next=action==='undo-copy' ? '[data-plan=suggest-copy], [data-plan=revision-copy]' :
      action==='next-copy' ? '[data-plan=next-copy]' : '[data-plan=undo-copy]';
    form.querySelector(next)?.focus({preventScroll:true});
  }
  function copyMarkup() {
    const hint = values.sourceProductId || values.sourceProductIds?.length ? productCopyWarning(values.caption) : '';
    const note = hint ? `<p class="form-hint danger-text" role="status" data-product-copy-warning>${esc(hint)}</p>` : '';
    return note + douyinCopyMarkup();
  }
  function douyinCopyMarkup() {
    if (!isDouyinVideoDraft(values) || inQueue() || values.sourceProductionId ||
        publicationRecorded(values,getState().metrics)) return '';
    const copy = draftPublishCopy(values);
    const officialMode = queueAccount === account() && official && !queueError;
    const combined = copy.captionLength + [...copy.title].length + Number(!!copy.title && !!copy.caption);
    const overflow = copy.captionLength - 1000;
    const warning = overflow > 0 ? '文案和话题需再减少 ' + overflow + ' 字才能送审。'
      : officialMode && declarationInfo(values,inherited).effective
        ? '当前官方通道无法核实内容声明。可保留草稿或送审，暂时无法批准排期。'
      : officialMode && combined > 1000 ? '官方通道合计超出 ' + (combined - 1000) + ' 字，请在排期前精简。' : '';
    return `<div class="plan-copy${warning ? ' warning' : ''}">
      <span>抖音送审 · 标题 ${copy.titleLength}/30 · ${officialMode ? '含标题和换行 ' + combined : '文案和话题 ' + copy.captionLength}/1000</span>
      ${copy.shortened ? '<span>草稿保留原题，送审标题最多 30 字并保留完整表情</span><strong>' + esc(copy.title) + '</strong>' : ''}
      ${warning ? '<span role="status">' + warning + '</span>' : ''}
      ${copy.caption ? '<details' + (previewOpen ? ' open' : '') + '><summary>查看送审文案</summary><div>' + esc(copy.caption) + '</div></details>' : ''}
    </div>`;
  }
  let previewOpen = false;
  function refreshCopy() {
    const panel = document.querySelector('#plan-copy');
    if (!panel) return;
    previewOpen = !!panel.querySelector('details')?.open;
    panel.innerHTML = copyMarkup();
    const tools = document.querySelector('#plan-suggestions');
    const markup = suggestionsMarkup();
    if (tools && tools.innerHTML !== markup) tools.innerHTML = markup;
  }
  const input = (label, name, type = 'text', full = false) => `<div class="field ${full ? 'full' : ''}"><label for="plan-${name}">${label}</label>${type === 'textarea' ? `<textarea name="${name}" id="plan-${name}" maxlength="5000">${esc(values[name])}</textarea>` : `<input name="${name}" id="plan-${name}" type="${type}" value="${esc(values[name])}" ${name === 'pubTitle' ? 'required maxlength="120"' : 'maxlength="5000"'}>`}</div>`;
  function canEditImages() {
    if (identityLock()) return false;
    const state = getState();
    const original = selected && state.drafts.find(d => d.id === selected);
    return !publicationRecorded(values, state.metrics) && (!selected || (original && !publicationRecorded(original, state.metrics)));
  }
  function imageReview() {
    if (values.format !== '图文') return '';
    const products = getState().products;
    const warning = productDraftWarning(values, products);
    if (!warning && !values.sourceProductId && !values.sourceProductIds?.length) return '';
    const entries = productDraftImages(values, products);
    const editable = canEditImages();
    const alert = warning ? `<p class="form-hint" role="status" data-product-asset-warning>${esc(warning)}</p>` : '';
    if (!entries.length) return alert;
    return alert + `<section class="shop-draft-images" aria-label="商品草稿图片">
      <p>已关联 ${entries.length} 张图片。修改主图路径不会自动替换下方列表。</p>
      ${entries.map(row => `<div><span>${row.primary ? '主图' : '图片 ' + (row.index + 1)}${row.internal ? ' · 内部卡片' : ''}</span>
        <span title="${esc(row.path)}">${esc(String(row.path).split(/[\\/]/).at(-1) || '路径待核对')}</span>
        ${editable ? `<button type="button" class="text-link" data-plan="remove-product-image" data-index="${row.index}">从草稿移除</button>` : ''}
      </div>`).join('')}
    </section>`;
  }
  function canAttach() {
    if (!['','archive'].includes(identityLock()) || values.format !== '视频' || values.sourceProductionId || values.sourceEditionId ||
        publicationRecorded(values, getState().metrics)) return false;
    const saved = selected && getState().drafts.find(draft => draft.id === selected);
    return !selected || saved && !publicationRecorded(saved, getState().metrics);
  }
  function loadCoverPreview() {
    coverPreview?.abort();
    if (!values.localCovers || upload) return;
    const panel=document.querySelector('#plan-covers');
    if (!panel) return;
    coverPreview=new AbortController();
    void previewCovers(panel,values,coverPreview.signal);
  }
  function refreshCovers() {
    const panel = document.querySelector('#plan-covers');
    if (panel) panel.innerHTML = upload ? '' : coverPanel(values,canAttach());
    loadCoverPreview();
  }
  function updateCovers(form,group) {
    if (group) values.localCovers = group;
    else delete values.localCovers;
    for (const key of ['ck1','ck2']) {
      values[key] = false;
      form.elements[key].checked = false;
    }
    if (values.status === '可发布') values.status = form.elements.status.value = '待检查';
    dirty = true;
    persist(); syncChecks(form); refreshCovers();
    document.querySelector('#plan-dirty').textContent = dirtyLabel();
    notify(group ? '三张封面已保存到本机，请保存草稿以保留关联。' : '已取消封面关联，原文件保留。请保存草稿。');
  }
  function selectCovers(form,position,viewer) {
    if (!canAttach() || upload || !form?.isConnected || editorAccount!==account()) return;
    const original = values, accountAtStart=account(), id=selected;
    const valid=()=>!upload && active() && form.isConnected && original===values && canAttach() &&
      (!viewer || viewer.open && viewer===filmViewer) &&
      accountAtStart===account() && id===selected &&
      (!id || JSON.stringify(getState().drafts.find(d=>d.id===id))===baseline);
    if (!valid()) throw new Error('草稿已更新，请重新打开后再选择封面。');
    coverRequest?.abort();
    coverRequest = new AbortController();
    form.querySelector('#plan-media video')?.pause();
    const modal = pickCovers(values,{signal:coverRequest.signal,current:valid,position,apply:group=>{
      if (!valid()) throw new Error('草稿已更新，未更改封面。');
      updateCovers(form,group);
    }});
    const request=coverRequest;
    modal.addEventListener('close',()=>{
      if (coverRequest===request) coverRequest=null;
      if (viewer?.open) viewer.querySelector('[data-film-cover]')?.focus({preventScroll:true});
      else if (form.isConnected) form.querySelector(position?'[data-plan=cover-now]':'[data-plan=pick-cover]')?.focus({preventScroll:true});
    });
  }
  async function downloadCovers(button) {
    if (upload || !button.isConnected || editorAccount!==account()) return;
    coverRequest?.abort();
    coverRequest = new AbortController();
    const request = coverRequest;
    button.disabled = true; button.textContent = '正在核对封面…';
    try {
      await exportCovers(values,AbortSignal.any([request.signal,AbortSignal.timeout(120000)]));
      notify('封面压缩包已准备，请查看浏览器下载。');
    } catch (error) {
      if (!request.signal.aborted) notify(error.message);
    } finally {
      if (request===coverRequest) coverRequest = null;
      if (button.isConnected) { button.disabled=false; button.textContent='下载三张封面'; }
    }
  }
  function mediaMarkup() {
    if (values.format !== '视频') return '';
    const asset = String(values.asset || '').trim();
    const preview = asset && /^(?:[a-z]:[\\/]|\/(?!\/))/i.test(asset) && /\.(mp4|webm|mov)$/i.test(asset);
    return `<div class="plan-video">
      ${!identityLock() && canAttach() ? `<div><button class="button button-light" type="button" data-plan="choose-video" ${upload ? 'disabled' : ''}>${asset?'更换视频':'选择本机视频'}</button>
        <input type="file" id="plan-video-file" accept=".mp4,.webm,.mov" hidden>
        <small>复制到本机 · MP4、MOV 或 WebM · 最多 4 GB</small></div>` : ''}
      ${upload ? `<div data-plan-progress><progress value="${upload.percent}" max="100" aria-label="视频复制进度"></progress>
        <span role="status">${esc(upload.message)}</span><button type="button" class="text-link" data-plan="abort-video">取消复制</button></div>` : ''}
      ${preview ? `<video controls playsinline preload="metadata" src="/api/media?path=${esc(encodeURIComponent(asset))}" aria-label="成片预览"></video>
        <small role="status" data-plan-info>读取视频信息…</small>` : ''}
      ${upload?'':filmButton(getState(),values)}
      <div data-film-pending>${upload?'':reviewNotice(selected,false)}</div>
    </div>`;
  }
  function refreshMedia() {
    const form = document.querySelector('#planner-form');
    if (!form) return;
    form.querySelector('#plan-source').innerHTML = planDeclaration();
    refreshCopy();
    form.querySelector('#plan-media').innerHTML = mediaMarkup();
    refreshCovers();
    form.elements.asset.readOnly = !!upload || !!identityLock();
    if (values.format !== '视频' || !canAttach()) form.querySelector('.plan-path').open = true;
    syncChecks(form);
    form.querySelectorAll('[type=submit],[data-plan="save-new"]').forEach(control => { control.disabled = !!upload; });
  }
  async function attachVideo(file, form) {
    if (!file || upload || identityLock() || !canAttach()) return;
    const issue = fileIssue(file);
    if (issue) { notify(issue); return; }
    if (values.asset?.trim() && !confirm('用所选视频更新这份草稿？原文件会保留，发布前检查需重新确认。')) return;
    const attachment = {
      controller: new AbortController(), percent: 0, message: '正在复制 ' + file.name,
      selected, account: getState().account, asset: values.asset
    };
    coverRequest?.abort();
    upload = attachment;
    refreshMedia();
    form.querySelector('.form-error').textContent = '';
    try {
      const result = await uploadLocalVideo(file, attachment.controller.signal, loaded => {
        if (upload !== attachment) return;
        const progress = document.querySelector('[data-plan-progress]');
        upload.percent = Math.min(100, Math.floor(loaded / file.size * 100));
        upload.message = upload.percent === 100 ? '正在核对本机副本…' : '已复制 ' + upload.percent + '%';
        if (!progress) return;
        progress.querySelector('progress').value = upload.percent;
        progress.querySelector('[role=status]').textContent = upload.message;
      }, {finishedVideo:true});
      if (upload !== attachment) return;
      if (selected !== attachment.selected || values.asset !== attachment.asset ||
          getState().account !== attachment.account || identityLock() || !canAttach())
        throw new Error('草稿、账号或制作阶段已变化，原素材未更改。');
      if (values.localCovers?.videoSha256 !== result.sha256) delete values.localCovers;
      if (localVideoHash(values) !== result.sha256) delete values.proposedDeclaration;
      pendingTiming = result.timing && {path:result.path, sha256:result.sha256, timing:result.timing};
      suggested = undefined;
      values.asset = result.path;
      values.localVideo = videoAttachment(values.asset,result);
      if (!values.pubTitle?.trim()) values.pubTitle = videoTitle(file.name);
      values.ck1 = values.ck2 = values.ck3 = false;
      if (values.status === '可发布') values.status = '待检查';
      dirty = true;
      persist();
      const editor = document.querySelector('#planner-form');
      if (editor) {
        for (const key of ['asset','pubTitle','status']) editor.elements[key].value = values[key];
        for (const key of ['ck1','ck2','ck3']) editor.elements[key].checked = false;
        document.querySelector('#plan-dirty').textContent = dirtyLabel();
      }
      notify(result.warning || (result.reused ? '已复用本机同一视频，请预览后保存草稿。' : '视频已复制到本机，请预览后保存草稿。'));
    } catch (error) {
      if (upload !== attachment) return;
      const target = document.querySelector('#planner-form .form-error');
      if (target) target.textContent = error.message;
      notify(error.message);
    } finally {
      if (upload === attachment) { upload = null; refreshMedia(); }
    }
  }
  function editor() {
    const checks = [['ck1', '素材和音乐使用权限已确认'], ['ck2', '标题、字幕和事实已检查'], ['ck3', '账号与发布计划已确认']];
    const linkRequired = values.status === '已发布' || !!values.publishedUrl;
    const hasChecks = checks.some(([key]) => values[key]);
    const checkedStatus = ['可发布','已发布'].includes(values.status);
    const original = selected && getState().drafts.find(draft => draft.id === selected);
    const evidence = publicationEvidence(original, getState().metrics);
    const notice = {
      platform: '已关联平台作品。修改制作阶段不会更改平台审核结果。',
      submission: '已有提交记录。修改制作阶段后仍保留此记录，不会重复送审。',
      manual: '已有发布记录。修改制作阶段或清空链接后仍会保留原记录，防止重复送审。'
    }[evidence];
    const fresh = selected && copyNeedsNewVideo(original, values, getState().metrics, inQueue());
    const lock=identityLock();
    const media = values.format === '视频';
    return `<section class="card plan-editor">
      <div class="card-title"><h3>${selected ? '编辑发布草稿' : '新建发布草稿'}</h3>
        <span class="pill" id="plan-dirty" role="status">${dirtyLabel()}</span>
      </div>
      <form id="planner-form" data-lock="${lock}">
        ${editorMessage()}
        <div id="plan-linked">${linkedNotice()}</div>
        <div id="plan-version">${selected?versionPanel(versionIndex.get(selected)):''}</div>
        <p class="form-hint" data-plan-lock>${lockNotice(lock)}</p>
        ${notice ? `<div class="plan-receipt" role="status">${notice}
          ${original.previousSubmission?.status ? '<small>原提交状态 · ' + esc(original.previousSubmission.status) + '</small>' : ''}
          ${original.publishedAt ? '<small>原发布记录 · ' + esc(dateTime(original.publishedAt)) + '</small>' : ''}
          ${original.priorPublishedUrl ? '<small>上次链接 · ' + esc(original.priorPublishedUrl) + '</small>' : ''}
        </div>` : ''}
        ${!lock && original?.sourceVideoId ? '<p class="form-hint">更换原片并保存会解除草稿与原制作项目的关联，保留项目和文件。</p>' : ''}
        ${imageReview()}
        <div class="form-grid">
          <div class="field">
            <label for="plan-platform">发布平台</label>
            <select id="plan-platform" name="platform" ${lock?'disabled':''}>${Object.entries(shopPlatforms).map(([key, label]) =>
              `<option value="${key}" ${values.platform === key ? 'selected' : ''}>${esc(label)}</option>`).join('')}</select>
          </div>
          <div class="field">
            <label for="plan-format">内容形式</label>
            <select id="plan-format" name="format" ${lock?'disabled':''}>${['视频','图文'].map(label =>
              `<option ${values.format === label ? 'selected' : ''}>${label}</option>`).join('')}</select>
          </div>
          <div class="field full">
            <div id="plan-media">${mediaMarkup()}</div>
            <div id="plan-source">${planDeclaration()}</div>
            <div id="plan-covers">${upload ? '' : coverPanel(values,canAttach())}</div>
            <details class="plan-path" ${!media || !canAttach() || values.asset && !/\.(mp4|webm|mov)$/i.test(values.asset) ? 'open' : ''}>
              <summary>素材路径或备注</summary>
              <label class="plan-path-label" for="plan-asset">本机路径、链接或备注</label>
              <input id="plan-asset" name="asset" maxlength="5000" value="${esc(values.asset)}" ${upload || lock?'readonly':''}>
            </details>
          </div>
          ${input('内容标题', 'pubTitle', 'text', true)}
          <div id="plan-suggestions" class="full" aria-live="polite">${suggestionsMarkup()}</div>
          ${input('发布文案', 'caption', 'textarea', true)}
          ${input('话题标签', 'hashtags', 'text', true)}
          <div id="plan-copy" class="full">${copyMarkup()}</div>
          <div class="field full">
            <label for="plan-status">制作阶段</label>
            <select name="status" id="plan-status">${statuses.map(label =>
              `<option ${values.status === label ? 'selected' : ''}>${label}</option>`).join('')}</select>
          </div>
        </div>
        <details class="plan-options" id="plan-extra" ${linkRequired || values.cover || values.scheduledAt ? 'open' : ''}>
          <summary>时间、封面和作品链接</summary>
          <div class="form-grid">
            ${input('计划发布时间（本机时间）', 'scheduledAt', 'datetime-local', true)}
            ${input('封面说明', 'cover', 'text', true)}
            ${input('已发布作品链接（可选）', 'publishedUrl', 'url', true)}
          </div>
          <p class="form-hint">这里的时间仅供月历查看，自动发布的日期和时间在审批时单独确认。</p>
        </details>
        <details class="plan-options" id="plan-checks" ${checkedStatus || hasChecks ? 'open' : ''}>
          <summary>发布前检查 <small data-check-count>${checks.filter(([key]) => values[key]).length} / 3</small></summary>
          ${checks.map(([key, text]) => `<label class="check-row"><input type="checkbox" name="${key}" ${values[key] ? 'checked' : ''}><span>${text}</span></label>`).join('')}
          <p class="form-hint" data-check-hint>标记为「可发布」或「已发布」前请补充素材和三项检查。已发布状态由你手动确认。</p>
        </details>
        ${fresh ? '<p class="form-hint">另存新草稿时将保留文案，请为新稿重新选择视频和封面。</p>' : ''}
        <p class="form-error" role="alert"></p>
        <div class="form-actions">
          <button type="submit" class="button button-green" ${upload?'disabled':''}>保存草稿</button>
          ${selected ? `<button type="button" class="button button-light" data-plan="save-new" ${upload?'disabled':''}>另存新草稿</button>` : ''}
        </div>
      </form>
    </section>`;
  }
  function view() {
    syncAccount();
    refreshVersions();
    return `<div class="page-head"><div><p class="eyebrow">PUBLISH PLANNER</p><h1>发布计划</h1>
      <p>在本机准备素材和文案。保存草稿不会自动投稿。</p></div>
      <div class="page-actions"><button class="button button-light" data-plan="export">导出排期 CSV</button>
        <button class="button button-green" data-plan="new">＋ 新建草稿</button>
      </div></div>
      <div class="planner-layout">${editor()}
      <section><div class="planner-toolbar"><div class="segmented"><button data-plan="list" class="${mode === 'list' ? 'active' : ''}">列表</button><button data-plan="calendar" class="${mode === 'calendar' ? 'active' : ''}">月历</button></div>${mode === 'calendar' ? `<div class="month-picker"><button class="icon-button" data-plan="previous" aria-label="上个月">←</button><b>${month.getFullYear()} 年 ${month.getMonth() + 1} 月</b><button class="icon-button" data-plan="next" aria-label="下个月">→</button><button class="text-link" data-plan="today">本月</button></div>` : ''}</div><div class="library-toolbar"><div class="field grow"><label for="plan-query">搜索草稿</label><input id="plan-query" type="search" value="${esc(query)}" placeholder="标题、话题、文件名或队列状态"></div><div class="field"><label for="plan-filter">状态</label><select id="plan-filter"><option value="">全部状态</option>${statuses.map(s => `<option ${status === s ? 'selected' : ''}>${s}</option>`).join('')}</select></div></div><div id="plan-results">${results()}</div></section></div>`;
  }
  function syncChecks(form) {
    const count = form.querySelector('[data-check-count]');
    if (count) count.textContent = ['ck1','ck2','ck3'].filter(key => values[key]).length + ' / 3';
  }
  function capture(form) {
    const data = Object.fromEntries(new FormData(form));
    for (const key of ['platform','format']) if (form.elements[key].disabled) data[key]=form.elements[key].value;
    const declaration = form.querySelector('#plan-declaration');
    if (declaration || values.proposedDeclaration)
      data.proposedDeclaration = declaration ? declaration.value : values.proposedDeclaration;
    const checks = changedChecks(values, data);
    if (values.asset !== data.asset || values.format !== data.format) {
      coverRequest?.abort();
      delete values.localCovers;
      delete values.localVideo;
      delete values.proposedDeclaration; delete data.proposedDeclaration;
      suggested = pendingTiming = undefined;
      inherited = '';
      form.querySelector('#plan-source').innerHTML = '';
    }
    if (checks.length) {
      const recheck = checks.some(key => values[key]);
      for (const key of checks) { form.elements[key].checked = false; delete data[key]; }
      if (data.status === '可发布') data.status = form.elements.status.value = '待检查';
      if (recheck) {
        form.querySelector('#plan-checks').open = true;
        const notice = form.querySelector('[data-check-hint]');
        if (notice) notice.textContent = '已保留其他检查项，请复核本次改动涉及的内容。';
      }
    }
    values = { ...values, ...data, ck1: !!data.ck1, ck2: !!data.ck2, ck3: !!data.ck3 };
    dirty = true; persist(); syncChecks(form); refreshCopy();
    const badge = document.querySelector('#plan-dirty');
    if (badge) badge.textContent = dirtyLabel();
  }
  function commit(asNew = false) {
    if (editorAccount !== account()) throw new Error('工作区已变化，请重新打开本页。');
    if (upload) throw new Error('正在复制视频，请等复制完成或先取消。');
    const current = selected ? getState().drafts.find(d => d.id === selected) : null;
    if (!asNew && selected && JSON.stringify(current) !== baseline) throw new Error('草稿已有更新或被删除，请重新打开或另存新草稿。');
    if (!values.pubTitle.trim()) throw new Error('请填写内容标题。');
    if (!statuses.includes(values.status)) throw new Error('发布状态无效。');
    if (!Object.hasOwn(shopPlatforms, values.platform)) throw new Error('请选择发布平台。');
    if (!asNew && ['可发布', '已发布'].includes(values.status) && (!values.asset.trim() || !values.ck1 || !values.ck2 || !values.ck3)) throw new Error('请补充素材并完成三项发布前检查。');
    if (!asNew && values.status==='可发布' && values.localCovers &&
      !document.querySelector('#plan-covers .cover-saved[aria-busy=false] + [data-cover-check][role=status]'))
      throw new Error('本机封面尚未核对通过，请先检查封面或保存为待检查。');
    if (values.scheduledAt && !Number.isFinite(Date.parse(values.scheduledAt))) throw new Error('计划时间无效。');
    if (values.publishedUrl && !/^https?:\/\//i.test(values.publishedUrl)) throw new Error('作品链接需要使用 HTTP 或 HTTPS。');
    const now = new Date().toISOString();
    const fresh = asNew && copyNeedsNewVideo(current, values, getState().metrics, inQueue());
    const declarations = localVideoHash(values) ? workspaceVideoIndex(getState()).declarations : undefined;
    const draft = saveDraft({ current, values, declarations, metrics: getState().metrics, asNew, now, queued: inQueue(),
      id: asNew || !selected ? crypto.randomUUID() : selected });
    suggested = pendingTiming = undefined;
    values = editDraft(draft);
    if (current && !asNew) getState().drafts[getState().drafts.indexOf(current)] = draft;
    else getState().drafts.push(draft);
    selected = draft.id; baseline = JSON.stringify(draft); dirty = false; clear(); save(); render();
    notify(fresh ? '已另存文案，原稿和回执保留。请选择新视频。' : '发布草稿已保存到本页，正在同步');
  }
  document.addEventListener('invalid', event => {
    const details = event.target.closest?.('#planner-form details');
    if (details) details.open = true;
  }, true);
  function handleSubmit(event) {
    if (event.target.id !== 'planner-form') return false;
    event.preventDefault(); capture(event.target);
    try { commit(); }
    catch (error) {
      if (['可发布','已发布'].includes(values.status)) event.target.querySelector('#plan-checks').open = true;
      event.target.querySelector('.form-error').textContent = error.message;
    }
    return true;
  }
  document.addEventListener('input', event => { const form = event.target.closest('#planner-form'); if (form && event.target.id !== 'plan-video-file') capture(form); if (event.target.id === 'plan-query' && !event.isComposing) { query = event.target.value; refilter(); } });
  document.addEventListener('compositionend', event => { if (event.target.id === 'plan-query') { query = event.target.value; refilter(); } });
  function videoStatus(event) {
    const video = event.target;
    if (!video.matches?.('#plan-media video')) return;
    const info = video.parentElement.querySelector('[data-plan-info]');
    if (!info) return;
    const readable = event.type !== 'error' && video.videoWidth && video.videoHeight && Number.isFinite(video.duration) && video.duration > 0;
    if (readable && dirty && video.isConnected && values.localVideo?.path === values.asset &&
        video.getAttribute('src') === '/api/media?path=' + encodeURIComponent(values.asset)) {
      const timing = pendingTiming?.path === values.asset && pendingTiming.sha256 === values.localVideo.sha256
        ? pendingTiming.timing : values.localVideo;
      Object.assign(values.localVideo, { width:video.videoWidth, height:video.videoHeight, duration:video.duration },
        pictureInterval(video.duration,timing));
      pendingTiming = undefined;
      persist();
    }
    info.textContent = !readable
      ? '此视频无法预览，请选择已复制到工作台的文件并核对编码。'
      : video.videoWidth + ' × ' + video.videoHeight + ' · ' + Number(video.duration.toFixed(3)) + ' 秒 · ' + videoLabel(values);
  }
  document.addEventListener('loadedmetadata', videoStatus, true);
  document.addEventListener('error', videoStatus, true);
  document.addEventListener('change', event => {
    const form = event.target.closest('#planner-form');
    if (form && event.target.id === 'plan-video-file') {
      const file = event.target.files?.[0];
      event.target.value = '';
      void attachVideo(file, form);
      return;
    }
    if (form) {
      capture(form);
      if (event.target.name === 'status' && ['可发布', '已发布'].includes(values.status)) {
        form.querySelector('#plan-checks').open = true;
        if (values.status === '已发布') form.querySelector('#plan-extra').open = true;
      }
      if (event.target.name==='platform') refreshCovers();
      if (['asset', 'format', 'status', 'publishedUrl'].includes(event.target.name)) {
        if (upload && !canAttach()) { upload.controller.abort(); upload = null; notify('已停止复制，原素材未更改。'); }
        refreshMedia();
      }
    }
    if (event.target.id === 'plan-filter') { status = event.target.value; refilter(); }
  });
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-plan]'); if (!button) return;
    const action = button.dataset.plan; const id = button.dataset.id;
    try {
      if (action==='resume-review' || action==='resume-rework') {
        const live=pendingFilmReviews(getState(),studioEdits?.()).get(id);
        if (!button.isConnected || !live || !(action==='resume-review' ? live.count : live.shotId))
          throw new Error('这份返工记录已变化，重新打开草稿后再核对。');
        if (action==='resume-rework') { openStudio(live.projectId,live.shotId); return; }
        if (selected!==id && !open(id)) return;
        const compare=document.querySelector('#planner-form [data-plan="compare-film"]');
        if (!compare || upload || selected!==id) throw new Error('草稿中的视频已变化，请先核对。');
        compare.click();
        return;
      }
      if (action === 'compare-film') {
        const draft=values, state=getState();
        const ready=()=>button.isConnected && editorAccount===account() && values===draft && state===getState() && !upload;
        if (!ready() || filmViewer?.open) return;
        button.disabled=true;
        import('./video-compare.js').then(({openVideoComparison})=>{
          if (!ready()) return;
          const film=filmComparison(state,draft);
          if (!film || film.issue) throw new Error(film?.issue || '草稿已变化，请重新打开核对。');
          document.querySelector('#plan-media video')?.pause();
          const openCover=canAttach() ? seconds=>{
            if (!ready() || !canAttach()) throw new Error('草稿已更新，请返回原稿核对。');
            selectCovers(button.closest('form'),{seconds,rate:film.rate,comparison:true},filmViewer);
          } : undefined;
          filmViewer=openVideoComparison({film,previous:previousFilm(state,draft,film),openCover,openShot: openStudio && ((row,notes)=>{
            const latest=ready() && filmComparison(getState(),values);
            if (!latest || latest.issue || latest.projectId!==film.projectId ||
                latest.file.sha256!==film.file.sha256 || !row?.shotId ||
                latest.segments[row.index]?.shotId!==row.shotId) {
              throw new Error('成片或分镜已变化，请重新打开对照。');
            }
            if (film.account!==latest.account || JSON.stringify(film.segments)!==JSON.stringify(latest.segments))
              throw new Error('对照依据已更新，请重新打开草稿。');
            return openStudio(film.projectId,row.shotId,{film,notes});
          })});
          filmViewer.addEventListener('close',()=>{
            if (!ready()) return;
            reviewIndex=pendingFilmReviews(getState(),studioEdits?.());
            const status=document.querySelector('#planner-form [data-film-pending]');
            if (status) status.innerHTML=reviewNotice(selected,false);
            updateResults();
            button.focus({preventScroll:true});
          },{once:true});
        }).catch(error=>notify(error.message)).finally(()=>{ button.disabled=false; });
        return;
      }
      if (['revision-copy','suggest-copy','next-copy','undo-copy'].includes(action)) { applySuggestion(button.closest('form'),action); return; }
      if (action === 'materials') {
        const draft = getState().drafts.find(d=>d.id===id), owner=account(), snapshot=JSON.stringify(draft);
        if (!canExportMaterials(draft)) { notify('请刷新后核对已保存的视频。'); return; }
        if (selected===id && (dirty || upload || coverRequest && !coverRequest.signal.aborted)) { notify('请先保存草稿，再导出投稿资料。'); return; }
        const current=()=>active() && owner===account() && !(selected===id && (dirty || upload || coverRequest && !coverRequest.signal.aborted)) &&
          snapshot===JSON.stringify(getState().drafts.find(d=>d.id===id));
        materials?.close();
        materials=showDraftMaterials({draft,savedRevision,current});
        return;
      }
      if (action==='cover-now') {
        const form=button.closest('form'),video=form.querySelector('#plan-media video');
        if (!video || video.readyState<2 || video.seeking || video.error ||
            video.getAttribute('src')!=='/api/media?path='+encodeURIComponent(values.asset))
          throw new Error('请先播放或定位到想用的画面，再选择封面。');
        video.pause();
        const plan=filmComparison(getState(),values);
        selectCovers(form,{seconds:video.currentTime,rate:plan?.rate}); return;
      }
      if (action === 'pick-cover') { selectCovers(button.closest('form')); return; }
      if (action === 'export-covers') { void downloadCovers(button); return; }
      if (action === 'detach-covers' && canAttach()) {
        coverRequest?.abort(); updateCovers(button.closest('form'),null); return;
      }
      if (action === 'choose-video') { document.querySelector('#plan-video-file')?.click(); return; }
      if (action === 'abort-video' && upload) {
        upload.controller.abort(); upload = null; refreshMedia(); notify('已停止复制，原素材未更改。'); return;
      }
      if (action === 'remove-product-image') {
        const form = button.closest('#planner-form');
        if (!form) return;
        capture(form);
        if (!canEditImages()) { notify('已有提交或发布记录，请先核实原稿。'); return; }
        values = withoutDraftImage(values, Number(button.dataset.index));
        persist(); render();
        notify('已从本次编辑移除。保存草稿后生效，原文件保留。');
        return;
      }
      if (action === 'backup-cache' && recovery) {
        const raw = sessionStorage.getItem(recovery.source);
        if (raw !== null) download(raw, 'doufeng-editor-' + localDay() + '.json');
        return;
      }
      if (action === 'forget-cache' && recovery) {
        if (confirm('清除这份暂存？工作区已保存的草稿不会改变。')) {
          sessionStorage.removeItem(recovery.source); recovery = null;
          if (dirty) persist();
          render();
        }
        return;
      }
      if (action === 'discard-cache') { open(getState().drafts.some(d => d.id === selected) ? selected : null); return; }
      if (action === 'new') open();
      if (action === 'edit') open(id);
      if (action === 'more') { listLimit += 40; updateResults(); return; }
      if (action === 'clear-filter') { status = query = day = ''; listLimit = 40; render(); return; }
      if (action === 'refresh') { button.disabled = true; button.textContent = '正在核对…'; void mount(); return; }
      if (action === 'locate') {
        const receipt = currentQueue().get(id);
        if (receipt) go(receipt.page);
        else notify('草稿记录已变化，请刷新后核对。');
        return;
      }
      if (action === 'enqueue') { void enqueue(id, button); return; }
      if (action === 'delete' && remove('drafts', id)) { if (selected === id) reset(); render(); }
      if (action === 'track') track(id);
      if (action === 'save-new') { capture(document.querySelector('#planner-form')); commit(true); }
      if (['list', 'calendar'].includes(action)) { mode = action; day = ''; render(); }
      if (['previous', 'next', 'today'].includes(action)) { month = action === 'today' ? new Date(new Date().getFullYear(), new Date().getMonth(), 1) : new Date(month.getFullYear(), month.getMonth() + (action === 'previous' ? -1 : 1), 1); day = ''; render(); }
      if (action === 'day') { day = button.dataset.day; mode = 'list'; listLimit = 40; render(); }
      if (action === 'clear-day') { day = ''; refilter(); }
      if (action === 'export') csv([['标题', '平台', '状态', '计划发布时间', '本机发布记录', '素材', '文案', '队列状态', '平台发布时间'], ...filtered().map(({draft:d, platform, receipt}) => [d.pubTitle || d.title, platform, d.status, dateTime(d.scheduledAt), d.publishedAt ? dateTime(d.publishedAt) : '', d.asset, d.caption, receipt?.label || '', d.platformPublishedAt ? dateTime(d.platformPublishedAt) : ''])], `doufeng-schedule-${localDay()}.csv`);
    } catch (error) { notify(error.message); }
  });
  window.addEventListener('beforeunload', event => { if (dirty || upload) { if (dirty) persist(); event.preventDefault(); event.returnValue = ''; } });
  return { render: view, mount, unmount, open, handleSubmit, reset({ preserveEditor = false } = {}) {
    if (!preserveEditor && editorAccount === account()) reset();
    syncAccount();
  } };
}
