import { esc } from './workspace-ui.js';

const API = '/api/douyin-console';
const categoryLabels = { user: '账号', video: '作品发布与分析', search: '搜索', comment: '评论', history: '互动记录', avatar: 'AI 分身 · 官方托管', 'high-code-avatar': 'AI 分身 · 代码定制', system: '客户端' };
const receiptLabels = { pending: '处理中', success: '已完成', failed: '未完成', uncertain: '结果待核实' };
// These 4xx codes are emitted before the backend starts a write or creates its
// receipt. A new preview is safe; the consumed confirmation is never reused.
const rejectedBeforeWrite = new Set([
  'ACCOUNT_CHANGED', 'FILE_CHANGED', 'CONFIRMATION_EXPIRED', 'CONFIRMATION_REQUIRED',
  'FILE_PATH_DENIED', 'FILE_TYPE_DENIED', 'FILE_LINK_DENIED', 'FILE_SIZE_INVALID', 'FILE_UNAVAILABLE', 'FILE_ZIP_INVALID', 'FILE_ZIP_DENIED',
  'DEPLOYMENT_NOT_READY', 'AVATAR_STATUS_UNKNOWN', 'AVATAR_ALREADY_EXISTS', 'AVATAR_REQUIRED', 'VOICE_NOT_READY',
  'ARTIFACT_NOT_VERIFIED', 'AGREEMENT_NOT_REVIEWED', 'AUTH_REQUIRED', 'AUTH_BUSY', 'PLATFORM_UNSUPPORTED',
  'VOICE_GENERATING', 'DEPLOYMENT_IN_PROGRESS', 'VOICE_STATUS_UNKNOWN', 'DEPLOYMENT_STATUS_UNKNOWN',
]);
const technicalKeys = /(?:access.?token|refresh.?token|client.?secret|app.?secret|password|credential|authorization|cookie|voice.?id|qr.?image.?path)/i;
const valueLabels = { id: '编号', title: '标题', name: '名称', nickname: '昵称', description: '说明', summary: '摘要', status: '状态', message: '说明', text: '内容', content: '内容', url: '链接', audio_url: '试听音频', audioUrl: '试听音频', preview_url: '预览', created_at: '创建时间', createdAt: '创建时间', checkedAt: '查询时间', items: '结果条目', list: '结果列表', videos: '作品', comments: '评论', statistics: '统计', data: '返回数据', result: '结果', cursor: '分页位置', has_more: '是否还有下一页', hasMore: '是否还有下一页', filteredCount: '本页受限条数', version: '版本', latest_version: '最新版本', task_id: '任务编号', deploy_id: '部署编号', public_id: '公开编号', error: '错误', code: '状态码' };
const normalizedLabels = { ...Object.fromEntries(Object.entries(valueLabels).map(([key, value]) => [key.replace(/[_-]/g, '').toLowerCase(), value])), userinfo: '账号资料', uniqueid: '抖音号', shortid: '抖音号', signature: '简介', avatar: '头像', avatarurl: '头像地址', videolist: '作品列表', videotitle: '作品标题', videoinfo: '作品详情', videoid: '作品编号', awemeid: '作品编号', createtime: '发布时间', desc: '文案', playcount: '播放', diggcount: '点赞', likecount: '点赞', commentcount: '评论', sharecount: '分享', followercount: '粉丝数量', total: '总数', shareinfo: '分享信息', count: '数量', searchid: '搜索会话标识', commentid: '评论编号', replyid: '回复编号', parentid: '父级编号', bizid: '生效场景', bizlist: '生效场景列表', profile: '分身人设', audio: '音频', input: '输入内容', agreementurls: '平台协议链接', codeartifacturl: '代码包地址', templateurl: '代码模板地址', publish: '部署状态', deploytime: '部署时间', isready: '是否就绪', remotePending: '平台处理尚未完成' };
Object.assign(normalizedLabels, { followercount: '粉丝', followingcount: '关注', awemecount: '作品数', awemelist: '作品列表', iteminfo: '作品', baseinfo: '基础信息', statisticsinfo: '互动数据', diggcounti64: '点赞', commentcounti64: '评论', sharecounti64: '分享', hasmore: '还有下一页', publish: '部署进度', onlineprofile: '人设', recordtext: '录音文案', previewtext: '试听文案' });
const when = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '未提供';
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const requiresConfirmation = item => item?.write === true || item?.transmitsFile === true;
const commonActions = ['video.list', 'video.publish', 'search.image-text', 'comment.list', 'user.profile', 'avatar.status'];
export function filterDouyinConsoleActions(actions, { query = '', category = 'all', mode = 'all' } = {}) {
  const words = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  return actions.filter(item => {
    if (category !== 'all' && item.category !== category) return false;
    if (mode === 'read' && (requiresConfirmation(item) || item.existingPanel)) return false;
    if (mode === 'confirm' && !requiresConfirmation(item)) return false;
    const text = [item.label, item.description, item.id, categoryLabels[item.category], ...(item.fields || []).map(field => field.label)].join(' ').toLocaleLowerCase();
    return words.every(word => text.includes(word));
  });
}
const secretText = value => String(value).replace(/([?&](?:access_token|refresh_token|client_secret|token)=)[^&#\s]+/gi, '$1[已隐藏]');

export function redactDouyinConsoleData(value, depth = 0) {
  if (depth > 14) return '[内容层级过深]';
  if (Array.isArray(value)) return value.map(item => redactDouyinConsoleData(item, depth + 1));
  if (plainObject(value)) return Object.fromEntries(Object.entries(value).filter(([key]) => !technicalKeys.test(key)).map(([key, item]) => [key, redactDouyinConsoleData(item, depth + 1)]));
  return typeof value === 'string' ? secretText(value) : value;
}

export function safeDouyinConsoleUrl(value) {
  if (typeof value !== 'string' || value.length > 8192) return null;
  try {
    const url = new URL(value);
    const domains = ['douyin.com', 'iesdouyin.com', 'douyinpic.com', 'douyincdn.com', 'byteimg.com', 'ibytedtos.com', 'draftstatic.com', 'bytescm.com', 'bytecdn.cn', 'bytedance.net'];
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !domains.some(domain => url.hostname === domain || url.hostname.endsWith('.' + domain))) return null;
    if ([...url.searchParams.keys()].some(key => /^(access_token|refresh_token|client_secret|token)$/i.test(key))) return null;
    return url.href;
  } catch { return null; }
}

function displayValue(value, key = '', depth = 0) {
  if (value === null || value === undefined || value === '') return '<span class="muted">未提供</span>';
  if (depth >= 3 && (plainObject(value) || Array.isArray(value))) return `<details class="dy-console-details"><summary>查看${esc(normalizedLabels[key.replace(/[_-]/g, '').toLowerCase()] || '详细数据')}</summary><pre class="dy-console-technical">${esc(JSON.stringify(value, null, 2))}</pre></details>`;
  if (Array.isArray(value)) return value.length ? `<div class="dy-console-results">${value.slice(0, 30).map((item, index) => `<div class="dy-console-result-item"><h4>条目 ${index + 1}</h4>${displayValue(item, '', depth + 1)}</div>`).join('')}</div>${value.length > 30 ? `<p class="form-hint">此处展示前 30 项；全部 ${value.length} 项见下方脱敏响应。</p>` : ''}` : '<span class="muted">本次没有返回条目</span>';
  if (plainObject(value)) return `<dl class="dy-console-pairs">${Object.entries(value).slice(0, 30).map(([name, item]) => `<dt>${esc(normalizedLabels[name.replace(/[_-]/g, '').toLowerCase()] || name)}</dt><dd>${displayValue(item, name, depth + 1)}</dd>`).join('')}</dl>`;
  if (typeof value === 'boolean') return value ? '是' : '否';
  const url = safeDouyinConsoleUrl(value);
  if (url && /audio|preview.*(?:url|uri)|试听/i.test(key)) return `<audio controls preload="none" src="${esc(url)}"></audio><a class="text-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">打开试听音频 ↗</a>`;
  if (url) return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">打开链接 ↗</a>`;
  return `<span class="dy-console-value">${esc(value)}</span>`;
}

const firstValue = (value, keys) => keys.map(key => value?.[key]).find(item => item !== undefined && item !== null && item !== '');
const countText = value => typeof value === 'string' && /^\d+$/.test(value) ? value : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : '未提供';
const compactMetric = (label, value) => `<div><span>${label}</span><b>${esc(countText(value))}</b></div>`;
const externalLink = (url, label) => `<a class="text-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${label} ↗</a>`;
function copyable(label, value) {
  const text = typeof value === 'string' ? value : typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : '';
  return text ? `<div class="dy-console-copy"><span>${label}</span><code>${esc(text)}</code><button type="button" class="button button-light" data-dyc="copy" data-copy-value="${esc(text)}">复制${label}</button></div>` : '';
}
function profileSummary(data) {
  const profile = data?.UserInfo; if (!plainObject(profile)) return null;
  const avatar = [profile.AvatarThumb, profile.AvatarMedium, profile.AvatarLarger].flatMap(item => item?.UrlList || item?.url_list || []).map(safeDouyinConsoleUrl).find(Boolean);
  return `<article class="dy-console-summary"><h4>${esc(firstValue(profile, ['Nickname', 'NickName', 'nickname']) || '未提供昵称')}</h4><p class="form-hint">抖音号 ${esc(firstValue(profile, ['UniqueId', 'ShortId', 'unique_id']) || '未提供')}</p><p class="dy-console-value">${esc(firstValue(profile, ['Signature', 'signature']) || '未填写简介')}</p><div class="dy-console-compact-metrics">${compactMetric('关注', firstValue(profile, ['FollowingCount', 'following_count']))}${compactMetric('粉丝', firstValue(profile, ['FollowerCount', 'follower_count']))}${compactMetric('作品', firstValue(profile, ['AwemeCount', 'aweme_count']))}${compactMetric('获赞', firstValue(profile, ['TotalFavorited', 'TotalFavoritedI64', 'total_favorited']))}</div>${avatar ? `<p>${externalLink(avatar, '查看账号头像')}</p>` : ''}</article>`;
}
function workWhen(value) {
  const numeric = typeof value === 'number' || typeof value === 'string' && /^\d{1,13}$/.test(value) ? Number(value) : NaN;
  if (Number.isFinite(numeric)) {
    const date = new Date(numeric < 1e12 ? numeric * 1000 : numeric);
    return Number.isFinite(date.valueOf()) ? date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '未提供';
  }
  return when(value);
}
function videoSummary(data) {
  const rows = Array.isArray(data?.AwemeList) ? data.AwemeList : plainObject(data?.ItemInfo) ? [{ ItemInfo: data.ItemInfo }] : null;
  if (!rows) return null;
  const items = rows.filter(row => plainObject(row?.ItemInfo?.BaseInfo));
  const cards = items.slice(0, 30).map(row => {
    const info = row.ItemInfo, base = info.BaseInfo, stats = info.StatisticsInfo || {}, url = safeDouyinConsoleUrl(info.ShareInfo?.Url);
    const title = base.ItemTitle || base.Desc || base.Caption || '未提供作品文案';
    return `<article class="dy-console-result-item dy-console-work"><h4>${esc(title)}</h4>${base.Desc && base.Desc !== title ? `<p class="dy-console-value">${esc(base.Desc)}</p>` : ''}<p class="form-hint">发布于 ${esc(workWhen(base.CreateTime))}（北京时间）</p>${copyable('作品 ID', base.Id)}<div class="dy-console-compact-metrics">${compactMetric('播放', firstValue(stats, ['PlayCount', 'PlayCountI64', 'play_count']))}${compactMetric('点赞', firstValue(stats, ['DiggCountI64', 'DiggCount', 'digg_count']))}${compactMetric('评论', firstValue(stats, ['CommentCountI64', 'CommentCount', 'comment_count']))}${compactMetric('分享', firstValue(stats, ['ShareCountI64', 'ShareCount', 'share_count']))}</div>${url ? `<p>${externalLink(url, '查看抖音作品')}</p>` : ''}</article>`;
  }).join('');
  const filtered = Number.isSafeInteger(data.filteredCount) ? data.filteredCount : Number.isSafeInteger(data.FilteredCount) ? data.FilteredCount : plainObject(data.FilterReason) ? Object.keys(data.FilterReason).length : 0;
  return `<div class="dy-console-results">${cards || '<p class="form-hint">本次没有可展示的作品详情。</p>'}</div>${items.length > 30 ? `<p class="form-hint">此处展示前 30 条；全部返回内容见脱敏响应。</p>` : ''}<p class="form-hint">仅展示本次授权范围内返回的作品。${filtered > 0 ? `本页另有 ${filtered} 条受平台权限或隐私限制，未返回详情。` : ''}</p>${typeof data.HasMore === 'boolean' ? `<p class="form-hint">${data.HasMore ? '还有下一页；将下方真实游标填入查询参数后，手动查询。' : '平台未提供下一页。'}</p>` : ''}${copyable('分页游标', data.Cursor)}`;
}

function primaryResult(receipt, data) {
  if (receipt?.action === 'user.profile') { const summary = profileSummary(data); if (summary !== null) return summary; }
  if (['video.list', 'video.get'].includes(receipt?.action)) { const summary = videoSummary(data); if (summary !== null) return summary; }
  return Object.keys(Object(data)).length ? displayValue(data) : '';
}

export function douyinConsoleResultMarkup(receipt) {
  const data = redactDouyinConsoleData(receipt?.data ?? {}), status = receipt?.status || 'uncertain';
  return `<div class="card-title"><h3>${esc(receipt?.label || '操作结果')}</h3><span class="pill ${status === 'success' && !receipt?.remotePending ? 'green' : 'orange'}">${esc(receipt?.remotePending ? '平台处理中' : receiptLabels[status] || status)}</span></div>
    <p>${esc(secretText(receipt?.summary || (status === 'pending' ? '请求已受理，结果尚未返回。请手动更新本次结果。' : '请核对本次返回结果。')))}</p>
    <p class="form-hint">${esc(when(receipt?.finishedAt || receipt?.createdAt))}${receipt?.id ? ` · 回执 ${esc(receipt.id)}` : ''}</p>
    ${status === 'pending' ? '<p class="notice">当前仍在处理中。部署等耗时操作需要完成后再核对结果。</p>' : ''}
    ${receipt?.remotePending ? '<p class="notice">平台已受理，尚未完成远端处理。请手动使用对应的生成状态或部署进度查询功能核对结果。</p>' : ''}
    ${primaryResult(receipt, data)}<details class="dy-console-details" data-dyc-technical><summary>脱敏技术响应</summary><pre class="dy-console-technical">${esc(JSON.stringify(redactDouyinConsoleData(receipt), null, 2))}</pre></details>`;
}

export function douyinConsoleInput(action, draft = {}) {
  const input = {};
  for (const field of action.fields || []) {
    let value = Object.hasOwn(draft, field.name) ? draft[field.name] : field.default;
    if (field.type === 'boolean') { if (field.required && value !== true) throw new Error(`请明确勾选：${field.label}。`); input[field.name] = value === true; continue; }
    if (value === undefined || value === null || typeof value === 'string' && value.trim() === '') {
      if (field.required) throw new Error(`请填写${field.label || field.name}。`);
      continue;
    }
    if (field.type === 'json') { try { value = typeof value === 'string' ? JSON.parse(value) : value; } catch { throw new Error(`${field.label}需要有效的 JSON。`); } }
    else if (field.type === 'integer' || field.type === 'number') {
      value = Number(value);
      if (!Number.isFinite(value) || field.type === 'integer' && !Number.isSafeInteger(value)) throw new Error(`${field.label}需要有效${field.type === 'integer' ? '整数' : '数字'}。`);
      if (field.min !== undefined && value < field.min || field.max !== undefined && value > field.max) throw new Error(`${field.label}超出允许范围。`);
    } else if (field.type === 'int64') {
      value = String(value).trim(); if (!/^-?\d+$/.test(value)) throw new Error(`${field.label}需要完整的数字编号。`);
      if (field.min !== undefined && BigInt(value) < BigInt(field.min) || field.max !== undefined && BigInt(value) > BigInt(field.max)) throw new Error(`${field.label}超出允许范围。`);
    } else if (field.type === 'select') {
      const choice = field.options?.find(option => String(option.value) === String(value));
      if (!choice) throw new Error(`请选择有效的${field.label}。`); value = choice.value;
    } else value = String(value);
    input[field.name] = value;
  }
  return input;
}

export function createDouyinCliConsole({ notify = () => {}, onAccountChanged = () => {} } = {}) {
  let rootNode, catalog, category = 'all', selected, error = '', loading = false, generation = 0, query = '', mode = 'all';
  const recent = [];
  const drafts = new Map(), results = new Map(), reviews = new Map(), approvals = new Set(), advanced = new Set(), inFlight = new Set(), attempted = new Set(), ambiguous = new Set(), controllers = new Set(), htmlCache = new WeakMap();
  const refreshedAccounts = new Set();
  const current = () => rootNode && document.getElementById('douyin-cli-console-root') === rootNode;
  const actions = () => catalog?.actions || [];
  const action = () => actions().find(item => item.id === selected);
  const categories = () => catalog?.categories?.length ? catalog.categories : [...new Set(actions().map(item => item.category))].map(id => ({ id, label: categoryLabels[id] || id }));
  const platform = () => catalog?.platform || catalog?.capabilities?.platform || 'unknown';
  const supported = item => item.supported !== false && !item.unsupportedOn?.includes(platform());
  const filtered = () => filterDouyinConsoleActions(actions(), { query, category, mode });
  const remember = id => { const index = recent.indexOf(id); if (index >= 0) recent.splice(index, 1); recent.unshift(id); recent.splice(5); };
  const busy = () => loading || inFlight.has(selected);
  const write = (selector, markup) => { const el = rootNode?.querySelector(selector); if (el && htmlCache.get(el) !== markup) { el.innerHTML = markup; htmlCache.set(el, markup); } };
  const button = (op, label, enabled = true, green = false) => `<button type="button" class="button ${green ? 'button-green' : 'button-light'}" data-dyc="${op}" ${enabled ? '' : 'disabled'}>${label}</button>`;
  function draftFor(item) {
    if (!drafts.has(item.id)) drafts.set(item.id, Object.fromEntries((item.fields || []).filter(field => field.default !== undefined).map(field => [field.name, field.type === 'json' && typeof field.default !== 'string' ? JSON.stringify(field.default, null, 2) : field.default])));
    return drafts.get(item.id);
  }
  function capture() {
    const item = action(), form = rootNode?.querySelector('[data-dyc-form]'); if (!item || !form) return;
    const draft = draftFor(item);
    for (const control of form.elements || []) if ((item.fields || []).some(field => field.name === control.name)) draft[control.name] = control.type === 'checkbox' ? control.checked : control.value;
  }
  function fieldMarkup(field, item) {
    const value = draftFor(item)[field.name] ?? '', id = `dyc-${item.id}-${field.name}`;
    const attrs = `id="${esc(id)}" name="${esc(field.name)}" ${field.required ? 'required' : ''} ${busy() ? 'disabled' : ''}`;
    if (field.type === 'boolean') return `<label class="check-row full"><input type="checkbox" ${attrs} ${value === true ? 'checked' : ''}><span>${esc(field.label)}${field.help ? `<small class="form-hint"> · ${esc(field.help)}</small>` : ''}</span></label>`;
    let control;
    if (field.type === 'textarea' || field.type === 'json') control = `<textarea ${attrs} maxlength="${esc(field.maxLength || 200000)}" ${field.type === 'json' ? 'data-json spellcheck="false"' : ''} placeholder="${esc(field.placeholder || '')}">${esc(value)}</textarea>`;
    else if (field.type === 'select') control = `<select ${attrs}>${field.required && field.default === undefined ? '<option value="">请选择</option>' : !field.required ? '<option value="">使用默认值</option>' : ''}${(field.options || []).map(option => `<option value="${esc(option.value)}" ${String(value) === String(option.value) ? 'selected' : ''}>${esc(option.label)}</option>`).join('')}</select>`;
    else control = `<input ${attrs} type="${['integer', 'number'].includes(field.type) ? 'number' : 'text'}" value="${esc(value)}" maxlength="${esc(field.maxLength || 8192)}" ${field.type === 'int64' ? 'inputmode="numeric"' : ''} ${field.min !== undefined ? `min="${esc(field.min)}"` : ''} ${field.max !== undefined ? `max="${esc(field.max)}"` : ''} ${field.type === 'number' ? 'step="any"' : field.type === 'integer' ? 'step="1"' : ''} placeholder="${esc(field.placeholder || (field.type === 'file' ? '粘贴此电脑上素材文件的完整路径' : ''))}">`;
    return `<div class="field ${['textarea', 'json', 'file'].includes(field.type) ? 'full' : ''}"><label for="${esc(id)}">${esc(field.label)}${field.required ? ' *' : ''}</label>${control}${field.help ? `<small class="form-hint">${esc(field.help)}</small>` : ''}${field.type === 'file' ? '<small class="form-hint">使用这台电脑上的绝对路径；可在资源管理器中对文件选择“复制文件地址”。</small>' : ''}</div>`;
  }
  function editorMarkup() {
    const item = action(); if (!item) return `<section class="card dy-console-empty"><span class="dy-console-step">操作工作区</span><h3>${loading ? '正在准备功能目录' : '选择一个功能开始'}</h3><p>${loading ? '目录加载完成后即可查看参数。' : '从左侧选择功能，或搜索作品、评论、分身等关键词。打开功能不会执行操作。'}</p></section>`;
    const fields = item.fields || [], limited = !supported(item);
    return `<section class="card"><p class="dy-console-step">${esc(categoryLabels[item.category] || item.category)}<span> / </span>参数设置</p><div class="card-title"><h3>${esc(item.label)}</h3><span class="pill ${requiresConfirmation(item) ? 'orange' : 'green'}">${requiresConfirmation(item) ? '提交前确认' : item.existingPanel ? '账号管理' : '手动查询'}</span></div><p>${esc(item.description || '')}</p>
      ${item.notes?.length ? `<ul class="form-hint">${item.notes.map(note => `<li>${esc(note)}</li>`).join('')}</ul>` : ''}
      ${limited ? `<p class="notice orange">${esc(item.unsupportedReason || `当前 ${platform() === 'win32' ? 'Windows' : platform()} 平台不支持此操作。请按官方说明安装更新；可以先使用“检查更新”功能。`)}</p>` : ''}
      ${item.existingPanel ? `<p class="notice">请使用页面上方的账号接入区完成此操作。</p>${button('account', '前往账号接入')}` : `<form data-dyc-form><div class="form-grid">${fields.filter(field => !field.advanced).map(field => fieldMarkup(field, item)).join('') || '<p class="form-hint full">此功能无需额外参数。</p>'}</div>${fields.some(field => field.advanced) ? `<details class="dy-console-details" data-dyc-advanced ${advanced.has(item.id) ? 'open' : ''}><summary>更多参数</summary><div class="form-grid">${fields.filter(field => field.advanced).map(field => fieldMarkup(field, item)).join('')}</div></details>` : ''}</form><div class="form-actions">${button(requiresConfirmation(item) ? 'prepare' : 'run', requiresConfirmation(item) ? '检查并预览本次操作' : '查询一次', !limited && !busy() && !ambiguous.has(item.id), true)}</div>`}
      ${!item.existingPanel ? `<div class="form-actions dy-console-history-action">${button('receipt', '查看此功能操作记录', !busy())}<small>记录仅在点击后读取</small></div>` : ''}${ambiguous.has(item.id) ? '<p class="notice orange">上次提交的结果仍待核实，已暂停再次提交。请先核验操作记录。</p>' : ''}</section>`;
  }
  function reviewMarkup() {
    const item = action(), prepared = reviews.get(selected); if (!prepared) return '';
    const review = prepared.review || {}, expired = !Number.isFinite(Date.parse(prepared.expiresAt)) || Date.parse(prepared.expiresAt) <= Date.now();
    return `<section class="card dy-console-review"><div class="card-title"><h3>${esc(review.title || item.label)} · 提交前核对</h3><span class="pill orange">${expired ? '确认已过期' : '等待确认'}</span></div>
      <dl class="dy-console-pairs"><dt>目标账号</dt><dd>${displayValue(redactDouyinConsoleData(review.account || '服务未提供账号，请勿提交'))}</dd>${(review.fields || []).map(field => { const spec = item.fields?.find(row => row.name === field.name), option = spec?.options?.find(row => String(row.value) === String(field.value)); return `<dt>${esc(field.label || field.name)}</dt><dd>${displayValue(redactDouyinConsoleData(option ? option.label : field.value), field.name)}</dd>`; }).join('')}${item.id === 'video.publish' && !review.fields?.some(field => field.name === 'privateStatus') ? '<dt>可见范围</dt><dd>本次未指定，按官方接口默认处理</dd>' : ''}${item.id === 'video.publish' && !review.fields?.some(field => ['coverImageId', 'coverTime'].includes(field.name)) ? '<dt>封面</dt><dd>本次未指定自定义封面</dd>' : ''}</dl>
      ${review.files?.length ? `<h4>本次素材</h4>${review.files.map(file => `<div class="dy-console-result-item"><b>${esc(file.name)}</b><p class="form-hint">${esc(file.kind || '文件')} · ${esc(file.size ?? '未知')} 字节</p>${file.sha256 ? `<details class="dy-console-details"><summary>素材校验值</summary><p class="dy-console-value">${esc(file.sha256)}</p></details>` : ''}</div>`).join('')}` : ''}
      ${review.warning ? `<p class="notice orange">${esc(review.warning)}</p>` : ''}<p class="form-hint">有效期至 ${esc(when(prepared.expiresAt))}。修改输入后需要重新预览。</p>
      <label class="check-row"><input type="checkbox" data-dyc-approve ${approvals.has(selected) ? 'checked' : ''} ${busy() || expired ? 'disabled' : ''}><span>我已核对目标账号、内容和参数，确认执行这一次操作。</span></label><div class="form-actions">${button('confirm', '确认执行这一次', approvals.has(selected) && !expired && !busy() && !attempted.has(prepared.confirmationId), true)}${button('discard', '返回修改', !busy())}</div></section>`;
  }
  function resultMarkup() {
    const result = results.get(selected);
    return result ? `<section class="card dy-console-result">${douyinConsoleResultMarkup(result)}<div class="form-actions">${button('receipt', result.id ? '更新本次结果' : '核验操作记录', !busy())}</div></section>` : ambiguous.has(selected) ? `<section class="card dy-console-result">${button('receipt', '核验操作记录', !busy())}</section>` : action() && !action().existingPanel && !reviews.has(selected) ? `<section class="dy-console-result-empty"><span class="dy-console-step">本次结果</span><p>${inFlight.has(selected) ? '正在等待本次请求返回…' : '尚未执行此功能。结果与回执会显示在这里。'}</p><small>账号数据仅在你主动查询后读取。</small></section>` : '';
  }
  function paint({ editor = true } = {}) {
    if (!current()) return;
    rootNode.querySelector('[data-dyc-error]').textContent = error;
    rootNode.querySelector('[data-dyc-status]').textContent = loading ? '正在读取功能目录…' : inFlight.has(selected) ? '正在处理本次请求…' : '';
    write('[data-dyc-tabs]', [{ id: 'all', label: '全部功能' }, ...categories()].map(group => `<button type="button" aria-pressed="${group.id === category}" class="button button-light" data-dyc="category" data-id="${esc(group.id)}">${esc(group.label || categoryLabels[group.id] || group.id)}<span>${filterDouyinConsoleActions(actions(), { query, category: group.id, mode }).length}</span></button>`).join(''));
    write('[data-dyc-modes]', [['all', '所有操作'], ['read', '只读查询'], ['confirm', '需确认操作']].map(([id, label]) => `<button type="button" data-dyc="mode" data-id="${id}" aria-pressed="${mode === id}">${label}</button>`).join(''));
    const rows = filtered();
    rootNode.querySelector('[data-dyc-count]').textContent = loading ? '正在加载…' : `${rows.length} 项功能${query ? ' · 搜索结果' : ''}`;
    write('[data-dyc-actions]', rows.map(item => `<button type="button" class="dy-console-action" data-dyc="action" data-id="${esc(item.id)}" aria-current="${selected === item.id}"><b>${esc(item.label)}</b><small>${category === 'all' ? `${esc(categoryLabels[item.category] || item.category)} · ` : ''}${!supported(item) ? '当前平台受限' : item.existingPanel ? '账号接入区' : requiresConfirmation(item) ? '核对后执行' : '手动查询'}</small></button>`).join('') || `<div class="dy-console-empty"><h3>${loading ? '正在读取目录' : !catalog ? '目录暂不可用' : '没有匹配的功能'}</h3><p>${loading ? '请稍候。' : !catalog ? '请检查本地服务后重新加载。' : '试试更短的关键词，或清除分类与操作类型筛选。'}</p>${!loading ? button(catalog ? 'clear-filters' : 'catalog', catalog ? '清除筛选' : '重新加载目录') : ''}</div>`);
    const shortcuts = (ids, label) => { const items = ids.map(id => actions().find(item => item.id === id)).filter(Boolean); return items.length ? `<div class="dy-console-shortcuts"><span>${label}</span>${items.map(item => `<button type="button" data-dyc="action" data-id="${esc(item.id)}">${esc(item.label)}</button>`).join('')}</div>` : ''; };
    write('[data-dyc-shortcuts]', shortcuts(recent, '最近打开') + shortcuts(commonActions, '常用入口'));
    write('[data-dyc-recovery]', error ? `<p class="dy-console-recovery">${catalog ? '输入内容已保留。涉及提交时，请先核验操作记录，再决定下一步。' : '未执行任何功能操作。可使用“重新加载目录”恢复。'}</p>` : '');
    if (editor) write('[data-dyc-editor]', editorMarkup());
    write('[data-dyc-review]', reviewMarkup()); write('[data-dyc-result]', resultMarkup());
  }
  async function api(path, body, version) {
    const controller = new AbortController(); controllers.add(controller);
    try {
      const response = await fetch(API + path, { method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(150000)]), ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
      let data; try { data = await response.json(); } catch { throw new Error('无法读取返回结果，请核验操作记录。'); }
      if (version !== generation || !current()) throw Object.assign(new Error('页面已离开'), { name: 'AbortError' });
      if (!response.ok || data.ok === false) throw Object.assign(new Error(secretText(data.message || '本次请求未完成。')), { status: response.status, code: data.code, receipt: data.receipt });
      return data;
    } finally { controllers.delete(controller); }
  }
  async function loadCatalog(version) {
    const next = await api('/catalog', undefined, version);
    if (!Array.isArray(next.actions)) throw new Error('功能目录无法读取，请刷新重试。');
    catalog = next;
    if (category !== 'all' && !categories().some(item => item.id === category)) category = 'all';
    if (selected && !actions().some(item => item.id === selected)) selected = undefined;
  }
  async function refreshAccountFor(receipt) {
    if (receipt?.action !== 'auth.logout' || receipt.status !== 'success' || refreshedAccounts.has(receipt.id)) return;
    refreshedAccounts.add(receipt.id);
    try { await onAccountChanged(); }
    catch { notify('退出授权已完成；账号状态刷新未完成，请在上方手动刷新。'); }
  }
  async function handleClick(event) {
    const control = event.target.closest('[data-dyc]'); if (!control || !current() || !rootNode.contains(control)) return false;
    const op = control.dataset.dyc; if (control.disabled) return true;
    if (op === 'copy') {
      try { await navigator.clipboard.writeText(control.dataset.copyValue || ''); notify('已复制'); }
      catch { notify('无法使用剪贴板，请选中编号或游标手动复制。'); }
      return true;
    }
    if (op === 'account') { const account = document.getElementById('douyin-open-root'); const settings = account?.querySelector('[data-douyin-open-auth-details]'); if (settings) settings.open = true; account?.scrollIntoView({ behavior: 'smooth', block: 'start' }); return true; }
    capture();
    if (op === 'clear-filters') {
      query = ''; mode = 'all'; category = 'all'; rootNode.querySelector('[data-dyc-search]').value = ''; paint({ editor: false }); return true;
    }
    if (op === 'mode') { if (['all', 'read', 'confirm'].includes(control.dataset.id)) mode = control.dataset.id; paint({ editor: false }); return true; }
    if (op === 'category' || op === 'action') {
      if (op === 'category') { if (control.dataset.id === 'all' || categories().some(group => group.id === control.dataset.id)) category = control.dataset.id; }
      else if (actions().some(item => item.id === control.dataset.id)) { selected = control.dataset.id; remember(selected); }
      error = ''; paint(); return true;
    }
    if (op === 'discard') { reviews.delete(selected); approvals.delete(selected); paint(); return true; }
    if (busy()) return true;
    const item = action(), selectedId = selected, version = generation;
    error = ''; inFlight.add(selectedId); if (op === 'catalog') loading = true; paint();
    let submitted = false;
    try {
      if (op === 'catalog') await loadCatalog(version);
      else if (op === 'receipt') {
        const history = await api('/history', undefined, version), previous = results.get(selectedId);
        const receipts = (history.receipts || []).filter(row => previous?.id ? row.id === previous.id : row.action === selectedId);
        if (!receipts.length) throw new Error(previous || ambiguous.has(selectedId) ? '尚未找到可核对的操作记录；结果仍待核实，请勿重复提交。' : '此功能尚无操作记录。');
        if (previous?.id) { results.set(selectedId, receipts[0]); if (['success', 'failed'].includes(receipts[0].status)) ambiguous.delete(selectedId); await refreshAccountFor(receipts[0]); }
        else results.set(selectedId, { action: selectedId, label: '请核对该功能的操作记录', status: 'uncertain', summary: '以下记录用于人工核对，页面不会据此自动重提。', data: { receipts } });
      } else if (op === 'confirm') {
        const prepared = reviews.get(selectedId);
        if (!requiresConfirmation(item) || !prepared || !approvals.has(selectedId) || attempted.has(prepared.confirmationId)) throw new Error('请先预览并勾选本次操作。');
        if (Date.parse(prepared.expiresAt) <= Date.now()) throw new Error('确认已过期，请重新检查并预览。');
        attempted.add(prepared.confirmationId); reviews.delete(selectedId); approvals.delete(selectedId); ambiguous.add(selectedId); submitted = true;
        const result = await api('/confirm', { confirmationId: prepared.confirmationId, confirmed: true }, version);
        if (!result.receipt) throw new Error('未返回可核对的回执，请核验操作记录。');
        results.set(selectedId, result.receipt); if (['success', 'failed'].includes(result.receipt.status)) ambiguous.delete(selectedId);
        await refreshAccountFor(result.receipt);
        notify(result.receipt.status === 'success' && !result.receipt.remotePending ? '操作完成，请核对返回结果' : '已收到操作回执，请查看处理状态');
      } else if (op === 'run' || op === 'prepare') {
        if (!item || item.existingPanel || !supported(item)) throw new Error('当前功能不可通过此入口执行。');
        if (ambiguous.has(selectedId)) throw new Error('请先核验上次操作记录，当前不会重复提交。');
        if (op === 'run' && requiresConfirmation(item) || op === 'prepare' && !requiresConfirmation(item)) throw new Error('操作方式与功能不匹配。');
        const input = douyinConsoleInput(item, draftFor(item));
        const result = await api(op === 'run' ? '/run' : '/prepare', { action: item.id, input }, version);
        if (op === 'prepare') {
          if (typeof result.confirmationId !== 'string' || !result.review || !Number.isFinite(Date.parse(result.expiresAt))) throw new Error('操作预览不完整，尚未提交。');
          reviews.set(selectedId, result); approvals.delete(selectedId);
        } else { if (!result.receipt) throw new Error('查询没有返回可展示的回执。'); results.set(selectedId, result.receipt); }
      }
    } catch (e) {
      if (submitted) {
        const notExecuted = !e.receipt && e.status >= 400 && e.status < 500 && rejectedBeforeWrite.has(e.code);
        if (notExecuted) ambiguous.delete(selectedId);
        results.set(selectedId, { action: selectedId, label: item?.label, status: notExecuted ? 'failed' : 'uncertain', createdAt: new Date().toISOString(), ...(notExecuted ? { code: e.code } : {}), summary: notExecuted ? `本次操作未执行。${e.message} 请重新检查并预览。` : '提交结果尚未确认，请核验操作记录。请勿重复提交。' });
      }
      if (version === generation && e.name !== 'AbortError') error = e.name === 'TimeoutError' ? '请求超时，请先核验操作记录。' : e.message;
    } finally { inFlight.delete(selectedId); if (version === generation) loading = false; paint(); }
    return true;
  }
  function onInput(event) {
    if (event.target.matches?.('[data-dyc-search]')) { capture(); query = event.target.value; category = 'all'; paint({ editor: false }); return; }
    if (!event.target.name || !action()?.fields?.some(field => field.name === event.target.name)) return;
    draftFor(action())[event.target.name] = event.target.type === 'checkbox' ? event.target.checked : event.target.value;
    reviews.delete(selected); approvals.delete(selected); paint({ editor: false });
  }
  function onChange(event) {
    if (event.target.matches('[data-dyc-approve]')) { if (event.target.checked) approvals.add(selected); else approvals.delete(selected); paint({ editor: false }); }
    else onInput(event);
  }
  function onToggle(event) { if (event.target.matches('[data-dyc-advanced]')) { if (event.target.open) advanced.add(selected); else advanced.delete(selected); } }
  function onSubmit(event) { if (event.target.matches('[data-dyc-form]')) event.preventDefault(); }
  function unmount() {
    capture(); generation++;
    for (const controller of controllers) controller.abort(); controllers.clear();
    rootNode?.removeEventListener('input', onInput); rootNode?.removeEventListener('change', onChange); rootNode?.removeEventListener('toggle', onToggle, true); rootNode?.removeEventListener('submit', onSubmit);
    rootNode = undefined; loading = false;
  }
  return {
    render() { return `<section class="dy-console" id="douyin-cli-console-root" aria-label="官方工具目录"><div class="dy-console-heading"><div><h2>功能目录</h2><p>查找功能、填写参数，再查看本次结果。</p></div>${button('catalog', '刷新目录')}</div><div class="dy-console-toolbar"><label class="dy-console-search" for="dyc-search"><span>搜索功能</span><input id="dyc-search" data-dyc-search type="search" value="${esc(query)}" placeholder="搜索作品、评论、分身或参数名称" autocomplete="off" aria-controls="dyc-action-list"></label><div class="dy-console-modes" role="group" aria-label="操作类型" data-dyc-modes></div></div><div data-dyc-shortcuts></div><p class="form-error" role="alert" data-dyc-error></p><div data-dyc-recovery></div><p class="form-hint" role="status" aria-live="polite" data-dyc-status></p><div class="dy-console-tabs" role="group" aria-label="功能分类" data-dyc-tabs></div><div class="dy-console-layout"><aside class="dy-console-navigation"><div class="dy-console-list-heading"><span role="status" aria-live="polite" data-dyc-count></span><button type="button" data-dyc="clear-filters">重置筛选</button></div><nav id="dyc-action-list" class="dy-console-actions" aria-label="功能列表" data-dyc-actions></nav></aside><div class="dy-console-editor"><div data-dyc-editor></div><div data-dyc-review></div><div data-dyc-result></div></div></div><footer class="dy-console-footer"><div><h3>定时任务</h3><p>定时生产与发布由豆蜂调度器管理。此处不会切换发布器或启用排期。</p></div><div class="form-actions"><a class="button button-light" href="#automation">每日自动发布</a><a class="button button-light" href="#production">每日自动生产</a></div></footer></section>`; },
    async mount() {
      unmount(); rootNode = document.getElementById('douyin-cli-console-root'); if (!rootNode) return;
      rootNode.querySelector('[data-dyc-search]').value = query;
      rootNode.addEventListener('input', onInput); rootNode.addEventListener('change', onChange); rootNode.addEventListener('toggle', onToggle, true); rootNode.addEventListener('submit', onSubmit);
      const version = generation; loading = true; paint();
      try { await loadCatalog(version); } catch (e) { if (version === generation && e.name !== 'AbortError') error = e.message; }
      finally { if (version === generation) { loading = false; paint(); } }
    },
    unmount, handleClick,
  };
}
