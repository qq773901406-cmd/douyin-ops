import { runDouyinCliProcess } from './douyin-cli-process.mjs';
import { access, lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

const MAX_STDOUT = 2 * 1024 * 1024;
const MAX_QR = 512 * 1024;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const fault = (message, code = 'DOUYIN_CLI_ERROR', status = 502) => Object.assign(new Error(message), { code, status });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 300) => typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max) : '';
const id = value => typeof value === 'string' && value.length <= 256 ? value : Number.isSafeInteger(value) ? String(value) : '';
const pick = (value, keys) => keys.map(key => value?.[key]).find(item => item !== undefined && item !== null);
const list = value => Array.isArray(value) ? value.filter(item => typeof item === 'string' && /^[a-z0-9._:-]{1,120}$/i.test(item)).slice(0, 150) : [];
const instant = value => {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) return '';
  return new Date(value).toISOString();
};

export function resolveDouyinOpenCliBinary({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  if (env.DOUYIN_OPEN_CLI_BIN) {
    if (!isAbsolute(env.DOUYIN_OPEN_CLI_BIN)) throw fault('DOUYIN_OPEN_CLI_BIN 必须为可信 CLI 的绝对路径。', 'CLI_PATH_INVALID', 503);
    return resolve(env.DOUYIN_OPEN_CLI_BIN);
  }
  return platform === 'win32'
    ? join(home, 'AppData', 'Local', 'douyin-open-cli', 'bin', 'douyin-open-cli.exe')
    : join(home, '.local', 'bin', 'douyin-open-cli');
}

// Preserve large JSON integer literals before JSON.parse can round an ID/cursor.
// JSON strings are matched first so digits inside titles and URLs stay intact.
export function parseDouyinCliJson(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > MAX_STDOUT) throw fault('抖音 CLI 响应过大。', 'CLI_OUTPUT_LIMIT');
  let value;
  try {
    const exact = raw.trim().replace(/"(?:\\.|[^"\\])*"|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g, (token, number) => {
      if (number === undefined || /[.eE]/.test(number)) return token;
      if (number.length > 100) throw new Error('Integer too long');
      const integer = BigInt(number);
      return integer > BigInt(Number.MAX_SAFE_INTEGER) || integer < BigInt(Number.MIN_SAFE_INTEGER) ? JSON.stringify(number) : number;
    });
    value = JSON.parse(exact);
  } catch { throw fault('抖音 CLI 返回了无法识别的 JSON。', 'CLI_INVALID_JSON'); }
  if (!object(value)) throw fault('抖音 CLI 响应格式不正确。', 'CLI_INVALID_JSON');
  return value;
}

const followerCountArgs = Object.freeze(['user', 'follower-count', '--output', 'json']);
const isFollowerCount = args => Array.isArray(args) && args.length === followerCountArgs.length && followerCountArgs.every((part, i) => args[i] === part);
const positiveI64 = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
const commentArgs = (videoId, token) => ['comment', 'list', '--video-id', videoId, '--page-size', '50', '--page-token', token, '--output', 'json'];
const searchArgs = keyword => ['search', 'video', '--keyword', keyword, '--count', '5', '--publish-time', '7', '--sort-type', '1', '--output', 'json'];
const detailArgs = videoId => ['video', 'get', '--video-id', videoId, '--output', 'json'];
function assertCommand(args) {
  if (isFollowerCount(args)) return;
  if (Array.isArray(args) && typeof args[3] === 'string') {
    const exact = expected => args.length === expected.length && expected.every((arg,i) => arg === args[i]);
    if (positiveI64(args[3]) && exact(detailArgs(args[3]))) return;
    if (/^[\p{L}\p{N}#][\p{L}\p{N} #·+_-]{0,39}$/u.test(args[3]) && !args[3].includes('--') && exact(searchArgs(args[3]))) return;
  }
  if (Array.isArray(args) && args[0] === 'comment' && positiveI64(args[3]) && (args[7] === '0' || positiveI64(args[7]))) {
    const expected = commentArgs(args[3], args[7]);
    if (args.length === expected.length && expected.every((part, i) => part === args[i])) return;
  }
  const command = args.join(' ');
  if (['--version', 'auth status --output json', 'auth login --begin --output json', 'auth login --complete --output json', 'user profile --output json'].includes(command)) return;
  if (/^video list --count (?:[1-9]|[12]\d|30)(?: --max-time \d{1,19})? --output json$/.test(command)) return;
  throw fault('此接入只支持账号授权、资料、粉丝数、作品、视频搜索与一级评论查询。', 'CLI_COMMAND_DENIED', 400);
}

// The application never passes a shell, arbitrary command, data body, URL or
// credential flag. Stderr may contain a large terminal QR and is never logged.
export function runDouyinOpenCli(binary, args, options = {}) {
  assertCommand(args);
  return runDouyinCliProcess(binary, args, options);
}

const errorMessages = {
  AUTH_REQUIRED: '请先扫码授权当前抖音账号。',
  AUTH_REFRESH_FAILED: '抖音授权续期未完成，请稍后检查授权状态。',
  AUTH_DEVICE_UNAVAILABLE: '抖音 CLI 暂时无法取得设备信息，请稍后重试。',
  AUTH_SCOPE_INSUFFICIENT: '当前授权不包含此项查询权限，请重新授权。',
  SCOPE_INSUFFICIENT: '当前授权不包含此项查询权限，请重新授权。',
  REQUEST_TIMEOUT: '抖音请求超时，暂时无法取得结果。',
  REQUEST_CANCELED: '抖音请求已取消，暂时无法取得结果。',
};
function validateEnvelope(envelope, exitCode) {
  if (envelope.ok !== true || exitCode !== 0) {
    const code = Object.hasOwn(errorMessages, envelope.error?.code) ? envelope.error.code : 'CLI_REQUEST_FAILED';
    throw fault(errorMessages[code] || '抖音 CLI 请求未成功，请检查授权或稍后重试。', code, code === 'AUTH_REQUIRED' ? 401 : 502);
  }
  const data = envelope.data;
  if (!object(data)) throw fault('抖音 CLI 未返回可读取的业务数据。', 'CLI_SCHEMA_CHANGED');
  // A successful CLI invocation/HTTP 200 is not a successful business result.
  const checks = [data, data.data, data.extra, data.BaseResp, data.base_resp, data.ResponseMetadata];
  for (const item of checks.filter(object)) {
    if (Object.hasOwn(item, 'err_no') && item.err_no !== 0) throw fault('抖音接口未接受本次查询，请检查账号权限或稍后重试。', 'CLI_BUSINESS_ERROR');
    for (const key of ['error_code', 'status_code', 'StatusCode', 'ErrorCode']) {
      if (Object.hasOwn(item, key) && item[key] !== 0 && item[key] !== '0') throw fault('抖音接口未接受本次查询，请检查账号权限或稍后重试。', 'CLI_BUSINESS_ERROR');
    }
    if (item.Error || item.error) throw fault('抖音接口未接受本次查询，请检查账号权限或稍后重试。', 'CLI_BUSINESS_ERROR');
  }
  if (Object.hasOwn(data, 'err_no')) {
    if (!object(data.data)) throw fault('抖音接口未返回可读取的业务对象。', 'CLI_SCHEMA_CHANGED');
    return data.data;
  }
  return data;
}

function safeUrl(value, { image = false } = {}) {
  if (typeof value !== 'string' || value.length > 4096) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return '';
    if (image) {
      if (!['douyinpic.com', 'douyincdn.com', 'byteimg.com', 'ibytedtos.com'].some(host => url.hostname === host || url.hostname.endsWith('.' + host))) return '';
    } else if (!['www.douyin.com', 'douyin.com', 'v.douyin.com', 'www.iesdouyin.com'].includes(url.hostname)) return '';
    return url.href;
  } catch { return ''; }
}
function imageUrl(value) {
  if (typeof value === 'string') return safeUrl(value, { image: true });
  return safeUrl(pick(value, ['Url', 'url']) || pick(value, ['UrlList', 'url_list'])?.[0], { image: true });
}
function metric(value) { return (typeof value === 'string' && /^\d{1,20}$/.test(value)) || (Number.isSafeInteger(value) && value >= 0) ? String(value) : null; }
// Do not infer visibility from a share URL or a successful list response.
export function videoVisibility(info) {
  let visible = false;
  for (const field of [info, info?.BaseInfo, info?.StatusInfo, info?.status, info?.ItemInfo, info?.ItemInfo?.BaseInfo, info?.ItemInfo?.StatusInfo]) {
    if (!object(field)) continue;
    const privacy = pick(field, ['PrivateStatus','private_status']);
    const isPublic = pick(field, ['IsPublic','is_public']);
    if (privacy != null && ![0,'0'].includes(privacy)) return 'restricted';
    if (isPublic != null && ![1,'1',true].includes(isPublic)) return 'restricted';
    if (['IsPrivate','is_private','IsDelete','is_delete','IsDraft','is_draft','IsInReview','is_in_review'].some(key => [1,'1',true].includes(field[key]))) return 'restricted';
    if (privacy != null || isPublic != null) visible = true;
  }
  return visible ? 'public' : 'unknown';
}
const invalidComments = () => fault('一级评论数据结构或作品 ID 无法核对，未确认投票结果。', 'CLI_SCHEMA_CHANGED');
function commentView(row, videoId) {
  const info = row?.CommentInfo ?? row?.Comment ?? row?.comment ?? row;
  const base = info?.BaseInfo ?? info;
  if (!object(row) || !object(info) || !object(base)) throw invalidComments();
  const sources = [base, info, row];
  const read = keys => sources.map(source => pick(source, keys)).find(v => v != null);
  const work = read(['ItemId', 'AwemeId', 'VideoId', 'item_id', 'aweme_id', 'video_id']);
  const cid = id(read(['CommentId', 'CommentIdStr', 'Cid', 'Id', 'comment_id', 'comment_id_str', 'cid', 'id']));
  const body = read(['Text', 'text', 'Content', 'content']);
  if (work != null && id(work) !== videoId || !positiveI64(cid) || typeof body !== 'string') throw invalidComments();
  // Only stable account identifiers count. Display names and avatars are never used.
  const user = read(['UserInfo', 'User', 'user_info', 'user']);
  let author = '';
  for (const aliases of [['Uid', 'UID', 'UserId', 'uid', 'user_id', 'uid_str', 'user_id_str'], ['OpenUid', 'OpenId', 'OpenID', 'open_uid', 'open_id'], ['SecUid', 'sec_uid']]) {
    const key = id(pick(user, aliases) ?? read(aliases));
    if (/^[\w.:-]+$/.test(key) && !/^(?:0+|-\d+|null|undefined|anonymous|unknown)$/i.test(key)) { author = key; break; }
  }
  const replyKeys = ['ReplyId', 'ReplyToReplyId', 'ParentId', 'ParentCommentId', 'reply_id', 'reply_to_reply_id', 'parent_id', 'parent_comment_id', 'IsReply', 'is_reply'];
  const reply = sources.some(source => replyKeys.some(key => ![undefined, null, '', '0', 0, false].includes(source[key])));
  const openKeys = ['OpenUid','OpenId','OpenID','open_uid','open_id'];
  const authorOpenId = id(pick(user,openKeys) ?? read(openKeys));
  const creator = [true,1,'1'].includes(read(['IsAuthor','is_author','IsAwemeAuthor','is_aweme_author']));
  return { id: cid, author, text: body, reply, authorOpenId, creator };
}
function profileView(value) {
  const profile = pick(value, ['UserInfo', 'user_info']);
  if (!object(profile)) throw fault('抖音资料返回结构尚未识别，未猜测账号身份。', 'CLI_SCHEMA_CHANGED');
  return {
    id: id(pick(profile, ['Uid', 'UID', 'UserId', 'user_id', 'uid'])),
    openId: id(pick(profile, ['OpenUid', 'OpenId', 'OpenID', 'open_id'])),
    displayId: text(profile.UniqueId || profile.ShortId, 100),
    nickname: text(pick(profile, ['Nickname', 'NickName', 'nickname', 'nick_name']), 100),
    signature: text(pick(profile, ['Signature', 'signature']), 1000),
    avatarUrl: imageUrl(pick(profile, ['AvatarThumb', 'avatar_thumb', 'Avatar', 'avatar'])),
  };
}

export class DouyinOpenCli {
  constructor({ run = runDouyinOpenCli, binary, env = process.env, now = () => Date.now(), available = path => access(path).then(() => true, () => false) } = {}) {
    this.binary = binary || resolveDouyinOpenCliBinary({ env });
    if (!isAbsolute(this.binary)) throw fault('CLI 路径必须是绝对路径。', 'CLI_PATH_INVALID', 503);
    this.env = { ...env }; this.run = run; this.now = now; this.available = available;
    this.busy = false; this.pending = null; this.version = '';
  }
  async invoke(args, timeoutMs = 30000) {
    assertCommand(args);
    let result;
    try { result = await this.run(this.binary, args, { timeoutMs, env: this.env }); }
    catch (error) {
      if (['CLI_NOT_INSTALLED', 'CLI_START_FAILED', 'CLI_TIMEOUT', 'CLI_OUTPUT_LIMIT', 'CLI_TERMINATION_UNCONFIRMED'].includes(error.code)) throw error;
      throw fault('抖音 CLI 调用失败，请检查本机接入状态。', 'CLI_REQUEST_FAILED');
    }
    if (!result || typeof result.stdout !== 'string') throw fault('抖音 CLI 未返回可读取的结果。', 'CLI_SCHEMA_CHANGED');
    const envelope = parseDouyinCliJson(result.stdout);
    // The API can report retirement even when the CLI exits with API_ERROR.
    if (isFollowerCount(args) && envelope.data?.err_no === 28001056) {
      throw fault('抖音当前粉丝数接口已下线，请从创作者中心核对并手动记录粉丝数。', 'CLI_FOLLOWER_OFFLINE', 503);
    }
    return validateEnvelope(envelope, result.exitCode);
  }
  loginView() {
    if (!this.pending) return { status: 'idle', expiresAt: '', qrAvailable: false, retryAfterSeconds: 0 };
    if (this.pending.expiresAt && Date.parse(this.pending.expiresAt) <= this.now()) this.pending = { status: 'expired', expiresAt: this.pending.expiresAt };
    return { status: this.pending.status, expiresAt: this.pending.expiresAt || '', qrAvailable: !!this.pending.qr, retryAfterSeconds: Math.max(0, Math.ceil(((this.pending.nextPollAt || 0) - this.now()) / 1000)) };
  }
  async status() {
    if (!await this.available(this.binary)) return { installed: false, version: '', auth: null, login: this.loginView(), busy: this.busy };
    if (!this.version) {
      let result;
      try { result = await this.run(this.binary, ['--version'], { timeoutMs: 8000, env: this.env }); } catch { throw fault('无法检查抖音 CLI 版本。', 'CLI_START_FAILED', 503); }
      if (result.exitCode !== 0 || !/^douyin-open-cli(?: version)? v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?\s*$/i.test(result.stdout.trim())) throw fault('抖音 CLI 版本输出无法识别。', 'CLI_SCHEMA_CHANGED');
      this.version = result.stdout.trim().match(/\d+\.\d+\.\d+(?:[-+][\w.-]+)?/)[0];
    }
    const data = await this.invoke(['auth', 'status', '--output', 'json'], 8000);
    if (typeof data.logged_in !== 'boolean') throw fault('抖音授权状态无法识别。', 'CLI_SCHEMA_CHANGED');
    return { installed: true, version: this.version, busy: this.busy, login: this.loginView(), auth: {
      loggedIn: data.logged_in, credentialStatus: text(data.credential_status, 80), openId: id(data.open_id), expiresAt: instant(data.expires_at),
      tokenExpired: data.token_expired === true, reauthorizationRequired: data.reauthorization_required === true,
      reauthorizationReason: text(data.reauthorization_reason, 80), missingScopes: list(data.missing_scopes),
    } };
  }
  async authAction(complete) {
    if (this.busy) throw fault('已有授权操作正在处理，请等待完成。', 'AUTH_BUSY', 409);
    if (complete) {
      const view = this.loginView();
      if (view.status !== 'pending') throw fault('请先发起并展示当前二维码，再确认扫码结果。', 'AUTH_NOT_PENDING', 409);
      if (view.retryAfterSeconds > 0) throw Object.assign(fault(`请在 ${view.retryAfterSeconds} 秒后再检查扫码结果。`, 'AUTH_POLL_EARLY', 429), { retryAfterSeconds: view.retryAfterSeconds });
    }
    this.busy = true;
    let releaseBusy = true;
    try {
      const data = await this.invoke(['auth', 'login', complete ? '--complete' : '--begin', '--output', 'json'], 90000);
      if (data.status === 'success') { this.pending = { status: 'success' }; return this.loginView(); }
      if (data.status !== 'pending') throw fault('抖音授权结果尚未确认，请检查当前授权状态。', 'AUTH_RESULT_UNKNOWN');
      const expiresAt = instant(data.expires_at) || (complete ? this.pending?.expiresAt : '');
      if (!expiresAt) throw fault('抖音授权没有返回有效到期时间。', 'CLI_SCHEMA_CHANGED');
      let qr = complete ? this.pending?.qr : null;
      if (typeof data.qr_image_path === 'string') {
        qr = null;
        const path = data.qr_image_path;
        if (isAbsolute(path) && /\.png$/i.test(path)) {
          let handle;
          try {
            const stat = await lstat(path);
            if (stat.isFile() && !stat.isSymbolicLink() && stat.size >= PNG.length && stat.size <= MAX_QR) {
              handle = await open(path, 'r'); const buffer = Buffer.alloc(MAX_QR + 1);
              const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
              if (bytesRead <= MAX_QR && buffer.subarray(0, PNG.length).equals(PNG)) qr = buffer.subarray(0, bytesRead);
            }
          } catch { /* A pending login remains pending if QR rendering is unavailable. */ }
          finally { await handle?.close(); }
        }
      }
      const interval = data.retry_after_seconds ?? data.interval_seconds;
      const seconds = Number.isSafeInteger(interval) && interval >= 0 && interval <= 300 ? interval : 1;
      this.pending = { status: 'pending', expiresAt, qr, nextPollAt: this.now() + seconds * 1000 };
      return this.loginView();
    } catch (error) {
      if (error.code === 'CLI_TERMINATION_UNCONFIRMED') {
        releaseBusy = false;
        // Keep the auth gate held even after the bounded HTTP request ends.
        // A delayed close unlocks it; no assumed exit or automatic retry.
        error.terminationConfirmed?.then(() => { this.busy = false; });
      }
      throw error;
    } finally { if (releaseBusy) this.busy = false; }
  }
  async loginBegin() { return this.authAction(false); }
  async loginComplete() { return this.authAction(true); }
  async loginQr() {
    if (this.loginView().status !== 'pending' || !this.pending.qr) throw fault('当前没有可展示的有效登录二维码。', 'AUTH_QR_UNAVAILABLE', 404);
    return { bytes: Buffer.from(this.pending.qr), contentType: 'image/png' };
  }
  async profile() {
    const data = await this.invoke(['user', 'profile', '--output', 'json']);
    return { profile: profileView(data), checkedAt: new Date(this.now()).toISOString() };
  }
  async followerCount() {
    if (arguments.length) throw fault('粉丝数仅可查询当前授权账号的实时计数。', 'INVALID_INPUT', 400);
    const data = await this.invoke([...followerCountArgs]);
    // Do not coerce missing, string or out-of-range counts into a baseline.
    const count = data.follower_count;
    if (!Number.isSafeInteger(count) || count < 0) throw fault('抖音未返回有效的当前粉丝数，未记录。', 'CLI_SCHEMA_CHANGED');
    return { count, checkedAt: new Date(this.now()).toISOString() };
  }
  // Internal calls only. Project the permitted fields in growth-source before saving.
  async growthSearch(keyword) { return this.invoke(searchArgs(keyword), 12000); }
  async growthVideo(videoId) { return this.invoke(detailArgs(videoId), 10000); }
  // Internal, ephemeral rows for the poll reader. No HTTP endpoint or storage of raw comments.
  async comments(input) {
    if (!object(input) || Object.keys(input).some(key => !['videoId','pageToken'].includes(key)) ||
      !positiveI64(input.videoId) || !(input.pageToken === undefined || input.pageToken === '0' || positiveI64(input.pageToken))) {
      throw fault('请核对作品 ID 与评论游标。', 'INVALID_INPUT', 400);
    }
    const data = await this.invoke(commentArgs(input.videoId, input.pageToken ?? '0'));
    const rows = pick(data, ['Comments', 'CommentList', 'comments', 'comment_list']);
    const next = pick(data, ['HasMore', 'has_more']);
    const cursor = id(pick(data, ['Cursor', 'NextCursor', 'cursor', 'next_cursor']));
    const total = pick(data, ['Total', 'TotalCount', 'total', 'total_count']);
    const work = pick(data, ['ItemId', 'item_id', 'AwemeId', 'aweme_id']);
    if (!Array.isArray(rows) || rows.length > 50 || ![true,false,0,1].includes(next) || next && !positiveI64(cursor) ||
      total != null && (metric(total) == null || !Number.isSafeInteger(Number(total))) ||
      work != null && id(work) !== input.videoId) throw invalidComments();
    const comments = rows.map(row => commentView(row, input.videoId));
    const filtered = pick(data, ['FilterReason', 'filter_reason']);
    const expected = pick(data, ['CommentIds', 'comment_ids']);
    if (filtered != null && !object(filtered) || expected != null && !Array.isArray(expected)) throw invalidComments();
    const withheld = Object.keys(filtered || {}).length > 0 || (expected || []).some(key => !comments.some(c => c.id === id(key)));
    return { comments, hasMore: !!next, cursor, withheld,
      total: total == null ? null : Number(total), checkedAt: new Date(this.now()).toISOString() };
  }
  async videos(input = {}) {
    if (!object(input) || Object.keys(input).some(key => !['count', 'maxTime'].includes(key))) throw fault('作品查询参数无效。', 'INVALID_INPUT', 400);
    const count = input.count ?? 10;
    if (!Number.isInteger(count) || count < 1 || count > 30) throw fault('每页作品数必须为 1–30 的整数。', 'INVALID_INPUT', 400);
    const args = ['video', 'list', '--count', String(count)];
    if (input.maxTime !== undefined && input.maxTime !== '') {
      const cursor = typeof input.maxTime === 'string' ? input.maxTime : Number.isSafeInteger(input.maxTime) ? String(input.maxTime) : '';
      if (!/^\d{1,19}$/.test(cursor) || BigInt(cursor) > 9223372036854775807n) throw fault('作品分页游标无效，请使用上一页返回的游标。', 'INVALID_INPUT', 400);
      args.push('--max-time', cursor);
    }
    args.push('--output', 'json');
    const data = await this.invoke(args);
    const packed = Object.hasOwn(data, 'AwemeList');
    const rows = packed ? data.AwemeList : pick(data, ['Videos', 'VideoList', 'videos', 'video_list', 'list']);
    if (!Array.isArray(rows) || rows.length > 100) throw fault('抖音作品列表返回结构尚未识别。', 'CLI_SCHEMA_CHANGED');
    const hasMore = pick(data, ['HasMore', 'has_more']);
    const cursor = id(pick(data, ['Cursor', 'cursor']));
    if (typeof hasMore !== 'boolean' || (hasMore && !/^\d{1,19}$/.test(cursor))) throw fault('抖音作品分页状态尚未确认。', 'CLI_SCHEMA_CHANGED');
    const videos = rows.map(row => {
      if (!object(row)) throw fault('抖音作品记录结构不正确。', 'CLI_SCHEMA_CHANGED');
      const info = packed ? row.ItemInfo : row;
      const base = packed ? info?.BaseInfo : row;
      if (!object(info) || !object(base)) throw fault('抖音作品记录缺少基础信息。', 'CLI_SCHEMA_CHANGED');
      const videoId = id(packed ? base.Id : pick(row, ['VideoId', 'AwemeId', 'video_id', 'aweme_id', 'item_id', 'id']));
      if (!/^\d{1,20}$/.test(videoId)) throw fault('抖音作品缺少可核对的准确 ID。', 'CLI_SCHEMA_CHANGED');
      const statistics = (packed ? info.StatisticsInfo : pick(row, ['Statistics', 'statistics'])) || {};
      const title = packed ? base.ItemTitle || base.Desc || base.Caption : pick(row, ['Title', 'Desc', 'title', 'desc']);
      return { id: videoId, title: text(title, 1000), visibility: videoVisibility(row),
        createdAt: id(packed ? base.CreateTime : pick(row, ['CreateTime', 'create_time', 'created_at'])),
        url: safeUrl(packed ? info.ShareInfo?.Url : pick(row, ['ShareUrl', 'ShareURL', 'share_url', 'url'])),
        coverUrl: imageUrl(packed ? info.VideoInfo?.Cover || info.Images?.[0] : pick(row, ['Cover', 'cover'])),
        metrics: { views: metric(pick(statistics, ['PlayCountI64', 'PlayCount', 'play_count'])), likes: metric(pick(statistics, ['DiggCountI64', 'DiggCount', 'digg_count', 'LikeCount', 'like_count'])), comments: metric(pick(statistics, ['CommentCountI64', 'CommentCount', 'comment_count'])), shares: metric(pick(statistics, ['ShareCountI64', 'ShareCount', 'share_count'])) },
      };
    });
    if (data.FilterReason !== undefined && !object(data.FilterReason)) throw fault('抖音作品过滤结果无法识别。', 'CLI_SCHEMA_CHANGED');
    const filteredCount = Object.keys(data.FilterReason || {}).length;
    // ItemIds may include works withheld by the service. Only complete records
    // in AwemeList become videos; do not invent records for the filtered IDs.
    if (videos.some(video => Object.hasOwn(data.FilterReason || {}, video.id))) throw fault('抖音作品和过滤结果互相冲突，请稍后重试查询。', 'CLI_SCHEMA_CHANGED');
    return { videos, hasMore, cursor, filteredCount, checkedAt: new Date(this.now()).toISOString() };
  }
}
