import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, unlink, lstat, realpath } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import * as catalog from '../shared/douyin-cli-catalog.mjs';
import { buildDouyinCliCommand } from './douyin-cli-commands.mjs';
import { parseDouyinCliJson } from './douyin-open-cli.mjs';
import { runDouyinCliProcess } from './douyin-cli-process.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';

const fault = (message, code = 'CLI_CONSOLE_ERROR', status = 400) => Object.assign(new Error(message), { code, status });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const clean = value => String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
const keyName = key => key.toLowerCase().replace(/[^a-z0-9]/g, '');
const privateKey = key => !['pagetoken', 'nextpagetoken'].includes(keyName(key)) && (/token|secret|password|credential|privatekey|device|debug|authorization|cookie|sessionkey|requestheaders|requestbody|rawrequest|stacktrace|voiceid|voiceids|voicetype|openid|openuid|avataruid|douyinuserid|logid|traceid/.test(keyName(key)) || ['uid', 'secuid', 'base', 'headers', 'private', 'httpresponses', 'rawresponse', 'stderr'].includes(keyName(key)));
const secretText = value => /-----BEGIN .*PRIVATE KEY|\bBearer\s+\S+|(?:access_token|refresh_token|client_secret)\s*[:=]/i.test(value);
const safeHttps = value => {
  if (typeof value !== 'string' || value.length > 4096) return '';
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.port && ![...url.searchParams.keys()].some(key => /access.?token|refresh.?token|password|secret/i.test(key)) ? url.href : ''; } catch { return ''; }
};
// Messages from the CLI may contain paths, submitted content, device details or
// credentials. Preserve only audited codes and explain them with local text.
const officialErrors = Object.freeze({
  INVALID_ARGUMENT: '官方工具拒绝了参数。请检查必填项、数量范围、时间先后和文件格式，再重新准备。',
  INVALID_RESPONSE: '平台没有返回可核对的完整结果。请稍后查询状态；不能据此判断账号失效或重新提交写操作。',
  API_ERROR: '平台返回了接口错误。请核对当前操作的权限和参数，并查询实际状态。',
  AGREEMENT_REQUIRED: '创建需要先阅读并明确同意平台返回的协议。',
  AUTH_REQUIRED: '当前账号需要授权。请到账号页扫码，并核对登录账号后继续。',
  AUTH_SCOPE_INSUFFICIENT: '当前授权不包含此操作所需权限。请到账号页补齐所需权限。',
  SCOPE_INSUFFICIENT: '当前授权不包含此操作所需权限。请到账号页补齐所需权限。',
  AUTH_REFRESH_FAILED: '本次授权续期未完成。请先检查账号授权状态；临时故障恢复后再查询。',
  AUTH_DEVICE_UNAVAILABLE: '官方工具暂时无法取得所需设备信息。请检查当前系统和设备组件，恢复后再查询状态。',
  REQUEST_TIMEOUT: '平台请求超时，暂时无法取得结果。请稍后查询状态。',
  REQUEST_CANCELED: '平台请求已取消，暂时无法取得结果。请稍后查询状态。',
  WRITE_OUTCOME_UNKNOWN: '平台尚未确认本次写入结果。请先查询实际状态。',
});
const localErrors = Object.freeze({
  CLI_NOT_INSTALLED: '尚未找到抖音官方 CLI。请先完成官方安装并检查接入路径。',
  CLI_START_FAILED: '无法启动官方工具。请检查本机安装和访问权限。',
  CLI_TIMEOUT: '官方工具等待超时。请先查询平台状态。',
  CLI_TERMINATION_UNCONFIRMED: '官方工具进程尚未确认停止，新的操作已锁定。请等待退出并核对平台状态。',
  CLI_OUTPUT_LIMIT: '官方工具返回内容超过读取上限。请缩小查询范围，或查询本次操作状态。',
  CLI_INVALID_JSON: '官方工具返回格式无法读取。请检查工具版本并查询本次操作状态。',
  CLI_SCHEMA_CHANGED: '官方工具返回结构尚未识别。请检查工具版本并查询本次操作状态。',
  CLI_BUSINESS_ERROR: '平台未接受本次操作。请核对账号权限、目标和参数。',
  VOICE_NOT_READY: '分身音色尚未就绪。请先查询音色生成状态，再按需试听。',
  CLI_REQUEST_FAILED: '本次操作未完成。请核对账号、参数和平台状态。',
});
const definiteErrors = new Set(['INVALID_ARGUMENT', 'CLI_NOT_INSTALLED', 'CLI_START_FAILED', 'CLI_BUSINESS_ERROR', 'AGREEMENT_REQUIRED', 'AUTH_REQUIRED', 'AUTH_SCOPE_INSUFFICIENT', 'SCOPE_INSUFFICIENT']);
function errorHint(code, action) {
  if (code === 'INVALID_ARGUMENT' && action === 'video.list') return '作品查询参数被官方工具拒绝。每页需为 1–30 条；填写时间时须满足 0 ≤ 开始时间 < 结束时间，不筛选时间请留空。';
  if (code === 'INVALID_RESPONSE' && action === 'high-code-avatar.publish.status') return '这次没有取得完整的代码部署状态。请稍后再查询，不要重新上传或重新发起发布。';
  return officialErrors[code] || localErrors[code] || localErrors.CLI_REQUEST_FAILED;
}

// Raw CLI diagnostics and authentication material never enter the durable
// ledger. Business IDs remain decimal strings through the lossless parser.
export function redactDouyinCliData(value) {
  let remaining = 2000;
  const visit = (item, depth, key = '') => {
    if (--remaining < 0 || depth > 10 || privateKey(key)) return undefined;
    if (typeof item === 'string') {
      if (secretText(item)) return '[已隐藏敏感内容]';
      if (/url$/i.test(key) || /^https?:\/\/\S+$/i.test(item)) return safeHttps(item) || '[已隐藏不安全链接]';
      return clean(item).slice(0, 30000);
    }
    if (item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))) return item;
    if (Array.isArray(item)) return item.slice(0, 100).map(entry => visit(entry, depth + 1)).filter(entry => entry !== undefined);
    if (!object(item)) return undefined;
    const out = {};
    for (const [name, entry] of Object.entries(item).slice(0, 100)) {
      if (['__proto__', 'constructor', 'prototype'].includes(name)) continue;
      const result = visit(entry, depth + 1, name);
      if (result !== undefined) out[name] = result;
    }
    return out;
  };
  return visit(value, 0) ?? {};
}

function responseData(result) {
  if (!result || typeof result.stdout !== 'string') throw fault('官方工具没有返回可核对的结果。', 'CLI_SCHEMA_CHANGED', 502);
  const envelope = parseDouyinCliJson(result.stdout);
  if (envelope.ok !== true || result.exitCode !== 0) {
    const code = Object.hasOwn(officialErrors, envelope.error?.code) ? envelope.error.code : 'CLI_REQUEST_FAILED';
    const error = fault(errorHint(code), code, code === 'INVALID_ARGUMENT' ? 400 : 502);
    // Error details are only inspected locally for an explicit no-write outcome
    // or a readable legal URL. They are never serialized as arbitrary JSON.
    error.outcome = envelope.error?.details?.outcome;
    if (code === 'AGREEMENT_REQUIRED') error.agreementUrls = agreementUrls(envelope.error?.details);
    throw error;
  }
  const data = envelope.data;
  if (!object(data)) throw fault('官方工具响应结构尚未确认。', 'CLI_SCHEMA_CHANGED', 502);
  const inspect = (item, depth = 0) => {
    if (!object(item) || depth > 8) return;
    for (const key of ['err_no', 'error_code', 'status_code', 'StatusCode', 'ErrorCode']) {
      if (Object.hasOwn(item, key) && item[key] !== 0 && (key === 'err_no' || item[key] !== '0')) throw fault('抖音平台未接受本次操作。', 'CLI_BUSINESS_ERROR', 502);
    }
    // high-code-avatar explicitly allows an absent/empty Error object. No
    // success code is defined for a nonempty Error, including the string "0".
    const hasError = value => object(value) ? Object.keys(value).length > 0 : Boolean(value);
    if (hasError(item.Error) || hasError(item.error) || item.success === false || item.Success === false || item.accepted === false) throw fault('抖音平台未接受本次操作。', 'CLI_BUSINESS_ERROR', 502);
    for (const key of ['data', 'extra', 'BaseResp', 'base_resp', 'ResponseMetadata', 'avatar']) inspect(item[key], depth + 1);
  };
  inspect(data);
  if (Object.hasOwn(data, 'err_no')) {
    if (!object(data.data)) throw fault('平台未返回可核对的业务结果。', 'CLI_SCHEMA_CHANGED', 502);
    return data.data;
  }
  return data;
}

function agreementUrls(value) {
  const found = [];
  const walk = (item, depth, legal = false) => {
    if (depth > 5) return;
    if (typeof item === 'string' && legal) { const url = safeHttps(item); if (url) found.push(url); }
    else if (Array.isArray(item)) item.slice(0, 20).forEach(entry => walk(entry, depth + 1, legal));
    else if (object(item)) for (const [key, entry] of Object.entries(item)) walk(entry, depth + 1, legal || /agreement|legal|protocol|terms/i.test(key));
  };
  walk(value, 0);
  return [...new Set(found)].slice(0, 10);
}

function assertPublicationResult(action, data) {
  const rows = [];
  const visit = (value, depth = 0) => {
    if (!object(value) || depth > 4) return;
    rows.push(value); visit(value.data, depth + 1);
    // A combined video upload/publish result may retain separate stage data.
    // Upload success and its video_id do not prove that publication happened.
    if (action === 'video.publish') visit(value.publish, depth + 1);
  };
  visit(data);
  const zero = value => value === 0 || value === '0';
  const statuses = value => {
    const values = [];
    for (const key of ['status_code', 'error_code']) if (Object.hasOwn(value, key)) values.push(value[key]);
    if (object(value.BaseResp) && Object.hasOwn(value.BaseResp, 'StatusCode')) values.push(value.BaseResp.StatusCode);
    if (object(value.base_resp) && Object.hasOwn(value.base_resp, 'status_code')) values.push(value.base_resp.status_code);
    return values;
  };
  if (rows.some(value => statuses(value).some(status => !zero(status)))) throw fault('平台未接受本次提交，请核对实际状态。', 'CLI_BUSINESS_ERROR', 502);
  const validId = value => typeof value === 'string' ? value.trim().length > 0 && value !== '0' && value.length <= 4096 && !/[\u0000-\u0020\u007f]/.test(value) : Number.isSafeInteger(value) && value > 0;
  const hasResult = rows.some(value => action === 'video.publish'
    ? [value.item_id, value.aweme_id, value.ItemId, value.AwemeId, value.video?.item_id].some(validId)
    : [value.comment_id, value.CommentId, value.comment?.cid, value.Comment?.CommentId].some(validId));
  if (!hasResult && !rows.some(value => statuses(value).length > 0)) throw fault('平台尚未返回可确认本次提交成功的业务结果，请先查询实际状态。', 'WRITE_OUTCOME_UNKNOWN', 502);
}

const extensions = { video: ['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi', '.mpeg', '.mpg', '.ts'], image: ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.heic', '.heif', '.avif', '.tif', '.tiff'], audio: ['.m4a', '.mp3', '.wav'], zip: ['.zip'] };
const fileLimits = { video: 1024 * 1024 * 1024, image: 300 * 1024 * 1024, audio: 8 * 1024 * 1024, zip: 20 * 1024 * 1024 };
const forbiddenPath = /(?:^|[\\/])(?:\.git|\.ssh|\.aws|\.azure|\.codex|\.agents|\.gnupg|\.kube|appdata|windows|programdata|system32|credentials?|secrets?|cookies?|browser(?:[-_].*)?|profiles?|user data|douyin-open-cli|douyin-cli-console)(?:[\\/]|$)/i;

async function inspectFile(input, destination) {
  try { return await inspectFileBytes(input, destination); }
  catch (error) { if (error.code?.startsWith('FILE_')) throw error; throw fault('无法安全读取所选本地文件，请检查文件是否存在及其访问权限。', 'FILE_UNAVAILABLE'); }
}

async function inspectFileBytes(input, destination) {
  const path = input.path;
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || forbiddenPath.test(path) || /(?:^|[\\/])\.[^\\/]+/.test(path) && !path.includes(`${sep}.codex_tmp${sep}`)) throw fault('请选择明确的本地媒体或代码包文件；凭据、浏览器和系统目录不能上传。', 'FILE_PATH_DENIED');
  const absolute = resolve(path), suffix = extname(absolute).toLowerCase();
  if (!extensions[input.kind]?.includes(suffix)) throw fault('所选文件类型不适用于此操作。', 'FILE_TYPE_DENIED');
  if ((await realpath(absolute)).toLowerCase() !== absolute.toLowerCase()) throw fault('不能上传经符号链接或目录联接访问的文件。', 'FILE_LINK_DENIED');
  for (let parent = absolute; parent !== dirname(parent); parent = dirname(parent)) {
    const stat = await lstat(parent);
    if (stat.isSymbolicLink()) throw fault('不能上传符号链接或目录联接。', 'FILE_LINK_DENIED');
  }
  const file = await open(absolute, 'r');
  let output;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > Math.min(fileLimits[input.kind], input.maxBytes || Infinity)) throw fault('上传文件不是普通文件、为空或超过大小上限。', 'FILE_SIZE_INVALID');
    const prefix = Buffer.alloc(16); await file.read(prefix, 0, prefix.length, 0);
    const magic = input.kind === 'zip' ? prefix.subarray(0, 4).equals(Buffer.from([80, 75, 3, 4]))
      : ['.webm', '.mkv'].includes(suffix) ? prefix.readUInt32BE(0) === 0x1a45dfa3
      : suffix === '.avi' ? prefix.toString('ascii', 0, 4) === 'RIFF' && prefix.toString('ascii', 8, 12) === 'AVI '
      : ['.mpeg', '.mpg'].includes(suffix) ? prefix[0] === 0 && prefix[1] === 0 && prefix[2] === 1 && [0xba, 0xb3].includes(prefix[3])
      : suffix === '.ts' ? prefix[0] === 0x47
      : input.kind === 'video' || ['.m4a', '.heic', '.heif', '.avif'].includes(suffix) ? prefix.toString('ascii', 4, 8) === 'ftyp'
      : suffix === '.wav' ? prefix.toString('ascii', 0, 4) === 'RIFF' && prefix.toString('ascii', 8, 12) === 'WAVE'
      : suffix === '.mp3' ? prefix.toString('ascii', 0, 3) === 'ID3' || prefix[0] === 0xff && (prefix[1] & 0xe0) === 0xe0
      : suffix === '.png' ? prefix.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : suffix === '.webp' ? prefix.toString('ascii', 0, 4) === 'RIFF' && prefix.toString('ascii', 8, 12) === 'WEBP'
      : suffix === '.gif' ? ['GIF87a', 'GIF89a'].includes(prefix.toString('ascii', 0, 6))
      : suffix === '.bmp' ? prefix.toString('ascii', 0, 2) === 'BM'
      : ['.tif', '.tiff'].includes(suffix) ? [0x49492a00, 0x4d4d002a].includes(prefix.readUInt32BE(0))
      : prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff;
    if (!magic) throw fault('文件内容与媒体或代码包类型不符。', 'FILE_TYPE_DENIED');
    if (input.kind === 'zip') await inspectZip(file, info.size);
    if (destination) output = await open(destination, 'wx', 0o600);
    const digest = createHash('sha256'), buffer = Buffer.alloc(256 * 1024); let position = 0;
    while (true) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, position); if (!bytesRead) break;
      position += bytesRead;
      if (position > info.size) throw fault('文件在核对期间发生变化，请重新准备操作。', 'FILE_CHANGED', 409);
      digest.update(buffer.subarray(0, bytesRead));
      if (output) {
        let written = 0;
        while (written < bytesRead) {
          const result = await output.write(buffer, written, bytesRead - written);
          if (!result.bytesWritten) throw fault('无法完整保存已核对的上传素材。', 'FILE_UNAVAILABLE');
          written += result.bytesWritten;
        }
      }
    }
    const after = await file.stat();
    if (position !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs) throw fault('文件在核对期间发生变化，请重新准备操作。', 'FILE_CHANGED', 409);
    if (output) await output.sync();
    return { name: input.name, path: absolute, filename: basename(absolute), kind: input.kind, size: info.size, sha256: digest.digest('hex') };
  } finally { await output?.close(); await file.close(); }
}

async function inspectZip(file, size) {
  const bytes = Buffer.alloc(size); let read = 0;
  while (read < size) {
    const result = await file.read(bytes, read, size - read, read);
    if (!result.bytesRead) throw fault('无法完整读取所选代码包。', 'FILE_UNAVAILABLE');
    read += result.bytesRead;
  }
  let end = -1;
  for (let offset = size - 22; offset >= Math.max(0, size - 65557); offset--) {
    if (bytes.readUInt32LE(offset) === 0x06054b50 && offset + 22 + bytes.readUInt16LE(offset + 20) === size) { end = offset; break; }
  }
  if (end < 0) throw fault('代码包 ZIP 结构不完整。', 'FILE_ZIP_INVALID');
  const count = bytes.readUInt16LE(end + 10), centralSize = bytes.readUInt32LE(end + 12), centralOffset = bytes.readUInt32LE(end + 16);
  if (!count || count > 2000 || bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6) || centralOffset + centralSize !== end) throw fault('代码包 ZIP 结构或文件数量不受支持。', 'FILE_ZIP_INVALID');
  let offset = centralOffset, expanded = 0;
  for (let entry = 0; entry < count; entry++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) throw fault('代码包 ZIP 目录无法核验。', 'FILE_ZIP_INVALID');
    const nameLength = bytes.readUInt16LE(offset + 28), extraLength = bytes.readUInt16LE(offset + 30), commentLength = bytes.readUInt16LE(offset + 32);
    const next = offset + 46 + nameLength + extraLength + commentLength;
    if (next > end) throw fault('代码包 ZIP 目录越界。', 'FILE_ZIP_INVALID');
    const name = bytes.toString('utf8', offset + 46, offset + 46 + nameLength), mode = bytes.readUInt32LE(offset + 38) >>> 16;
    expanded += bytes.readUInt32LE(offset + 24);
    if (!name || name.includes('\0') || /^[\\/]|^[a-z]:/i.test(name) || name.split(/[\\/]/).includes('..') || forbiddenPath.test(name) || /(?:^|[\\/])(?:node_modules|\.env[^\\/]*|\.npmrc|\.pypirc|id_rsa|id_ed25519|.*\.pem|.*\.key|.*\.local\.(?:json|yaml|yml)|auth\.json|cookies?\.json)(?:[\\/]|$)/i.test(name) || (mode & 0xf000) === 0xa000 || bytes.readUInt16LE(offset + 8) & 1 || expanded > 200 * 1024 * 1024) throw fault('代码包包含不允许上传的凭据、私有配置、链接或异常目录，请重新打包。', 'FILE_ZIP_DENIED');
    offset = next;
  }
  if (offset !== end) throw fault('代码包 ZIP 目录无法完整核验。', 'FILE_ZIP_INVALID');
}

const publicReceipt = receipt => {
  const { fingerprint, accountHash, ownerPid, ownerInstance, ...visible } = receipt;
  return structuredClone(visible);
};
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };
const emptyState = { version: 1, receipts: [], artifacts: [], agreements: [] };
const repeatableSettings = new Set(['auth.logout', 'self.update', 'avatar.biz.activate', 'avatar.biz.close', 'avatar.biz.runtime.update', 'avatar.profile.update']);

export class DouyinCliConsole {
  constructor({ runtimeDir, cli, run = runDouyinCliProcess, now = () => Date.now(), platform = process.platform } = {}) {
    if (!runtimeDir || !cli?.binary || typeof cli.status !== 'function') throw fault('官方工具服务配置不完整。', 'CONSOLE_CONFIG_INVALID', 500);
    this.directory = join(resolve(runtimeDir), 'douyin-cli-console');
    this.cli = cli; this.process = run; this.now = now; this.platform = platform; this.instance = randomUUID();
    this.store = new JsonStore(join(this.directory, 'receipts.json'), emptyState, state => {
      if (state.version !== 1 || !Array.isArray(state.receipts) || !Array.isArray(state.artifacts) || !Array.isArray(state.agreements)) throw new Error('操作记录格式无效，已停止执行。');
      return state;
    });
    this.plans = new Map(); this.tail = Promise.resolve(); this.background = new Set();
  }
  async catalog() {
    const actions = catalog.DOUYIN_CLI_ACTIONS || catalog.douyinCliActions || catalog.actions || [];
    return { actions: structuredClone(actions), categories: structuredClone(catalog.DOUYIN_CLI_CATEGORIES || catalog.categories || []), capabilities: { platform: this.platform, confirmationMinutes: 5, asynchronousWrites: true } };
  }
  async history() {
    // An interrupted write cannot be retried from a new instance. Keep its
    // fingerprint and report uncertainty even if no CLI response was persisted.
    const current = (await this.store.read()).value;
    if (current.receipts.some(receipt => receipt.status === 'pending' && !alive(receipt.ownerPid))) {
      await this.store.update(state => { for (const receipt of state.receipts) if (receipt.status === 'pending' && !alive(receipt.ownerPid)) Object.assign(receipt, { status: 'uncertain', summary: '服务曾中断，操作结果尚未确认；请查询平台状态，不要重复提交。', finishedAt: new Date(this.now()).toISOString() }); });
    }
    return { receipts: (await this.store.read()).value.receipts.slice(-100).reverse().map(publicReceipt) };
  }
  serial(task) {
    const promise = this.tail.then(task, task); this.tail = promise.catch(() => {}); return promise;
  }
  async withLock(task) {
    await mkdir(this.directory, { recursive: true });
    const path = join(this.directory, 'execution.lock'); let lock;
    try { lock = await open(path, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      throw fault('另一项官方工具操作正在执行，或上次进程尚待核实；请先检查操作记录。', 'CLI_BUSY', 409);
    }
    let release = true, ownsBusy = false;
    try {
      await lock.writeFile(JSON.stringify({ pid: process.pid, instance: this.instance, createdAt: new Date(this.now()).toISOString() })); await lock.sync();
      if (this.cli.busy) throw fault('当前账号授权操作仍在进行，请完成后再试。', 'AUTH_BUSY', 409);
      this.cli.busy = true; ownsBusy = true;
      try { return await task(); }
      catch (error) {
        if (error.code === 'CLI_TERMINATION_UNCONFIRMED') {
          release = false;
          error.terminationConfirmed?.then(async () => { this.cli.busy = false; await lock.close(); await unlink(path); }).catch(() => {});
        }
        throw error;
      }
    } finally { if (release) { if (ownsBusy) this.cli.busy = false; await lock.close(); await unlink(path); } }
  }
  async account({ profile = false, required = true } = {}) {
    const status = await this.cli.status();
    const openId = status.auth?.openId;
    if (required && (!status.installed || typeof openId !== 'string' || !openId)) throw fault('请先在账号页授权，并核对当前抖音账号。', 'AUTH_REQUIRED', 401);
    let label = '当前已登录账号（昵称暂未取得）';
    if (profile && openId && typeof this.cli.profile === 'function') {
      try { const result = (await this.cli.profile()).profile; if (result.openId && result.openId !== openId) throw fault('账号在核对期间已切换，请重新准备操作。', 'ACCOUNT_CHANGED', 409); label = result.nickname || result.displayId || label; }
      catch (error) { if (error.code === 'ACCOUNT_CHANGED') throw error; }
    }
    return { openId: openId || '', accountHash: hash(openId || 'no-account'), label: clean(label).slice(0, 100) };
  }
  async invoke(args, { timeoutMs = 90000, plain = false } = {}) {
    const result = await this.process(this.cli.binary, args, { timeoutMs, env: this.cli.env });
    if (plain) {
      if (result.exitCode !== 0 || typeof result.stdout !== 'string') throw fault('官方工具未完成本地查询。', 'CLI_REQUEST_FAILED', 502);
      return { text: clean(result.stdout).slice(0, 30000) };
    }
    return responseData(result);
  }
  async query(action, input = {}) { const compiled = buildDouyinCliCommand(action, input); return this.invoke(compiled.args); }
  async prerequisites(compiled, account) {
    const id = compiled.action.id;
    if (compiled.requiresDeployment) {
      const data = await this.query('high-code-avatar.publish.status');
      if (data.Publish?.Status !== 'DEPLOYED') throw fault('自建代码还未确认部署完成，不能切换场景运行方式。', 'DEPLOYMENT_NOT_READY', 409);
    }
    if (id === 'avatar.create' || id === 'high-code-avatar.code.upload') {
      const biz = await this.query('avatar.biz.list'), profile = await this.query('avatar.profile.get');
      if (!Array.isArray(biz.BizIdList) || !Object.hasOwn(profile, 'OnlineConfigKey') || !Object.hasOwn(profile, 'OnlineProfile')) throw fault('基础分身状态尚未核实，请先查询分身场景和人设。', 'AVATAR_STATUS_UNKNOWN', 409);
      const exists = biz.BizIdList.length > 0 || Boolean(profile.OnlineConfigKey) || Boolean(profile.OnlineProfile);
      if (id === 'avatar.create' && exists) throw fault('当前账号已有分身，请直接复用并修改配置。', 'AVATAR_ALREADY_EXISTS', 409);
      if (id === 'high-code-avatar.code.upload' && !exists) throw fault('当前账号尚未确认已有基础分身，请先创建分身。', 'AVATAR_REQUIRED', 409);
    }
    if (id === 'avatar.voice.preview') {
      const data = await this.query('avatar.voice.query');
      if (data.generate_status !== 2 || data.has_avatar_voice !== true) throw fault('分身音色尚未就绪，请先查询生成状态。', 'VOICE_NOT_READY', 409);
    }
    if (id === 'avatar.voice.create') {
      const data = await this.query('avatar.voice.query');
      if (![0, 1, 2, 3, 4].includes(data.generate_status) || typeof data.has_avatar_voice !== 'boolean') throw fault('音色状态尚未核实，请先查询生成状态。', 'VOICE_STATUS_UNKNOWN', 409);
      if ([1, 4].includes(data.generate_status)) throw fault('已有音色仍在生成，不能重复提交录音。', 'VOICE_GENERATING', 409);
    }
    if (id === 'high-code-avatar.publish.start') {
      const url = compiled.normalized.codeArtifactUrl;
      const current = (await this.store.read()).value;
      const data = await this.query('high-code-avatar.get');
      if (typeof url !== 'string' || (!current.artifacts.some(item => item.accountHash === account.accountHash && item.hash === hash(url)) && data.CodeArtifactURL !== url)) throw fault('请使用当前账号刚上传或查询返回的代码包地址。', 'ARTIFACT_NOT_VERIFIED', 409);
      await this.saveEvidence(account, data);
      if (data.Publish?.Status === 'DEPLOYING') throw fault('现有代码仍在部署，请先等本次部署完成。', 'DEPLOYMENT_IN_PROGRESS', 409);
      if (current.receipts.some(item => item.accountHash === account.accountHash && item.action === id && ['success', 'uncertain'].includes(item.status))) {
        const status = await this.query('high-code-avatar.publish.status');
        if (status.Publish?.Status === 'DEPLOYING') throw fault('现有代码仍在部署，请先等本次部署完成。', 'DEPLOYMENT_IN_PROGRESS', 409);
        if (!['DEPLOYED', 'FAILED'].includes(status.Publish?.Status)) throw fault('上次代码发布的最终状态尚未核实，请先查询部署状态。', 'DEPLOYMENT_STATUS_UNKNOWN', 409);
      }
    }
    if (compiled.agreement) {
      const url = compiled.normalized.agreementUrl;
      const current = (await this.store.read()).value;
      if (compiled.normalized.agreementRead !== true || !safeHttps(url) || !current.agreements.some(item => item.accountHash === account.accountHash && item.url === url)) throw fault('请先取得平台返回的具体协议链接，阅读后单独确认同意。', 'AGREEMENT_NOT_REVIEWED', 409);
    }
  }
  async assertNoDuplicate(compiled, account, fingerprint, state) {
    const matches = state.receipts.filter(item => item.fingerprint === fingerprint);
    let blocked = matches.some(item => ['pending', 'uncertain'].includes(item.status));
    const successful = matches.filter(item => item.status === 'success');
    if (!blocked && successful.length && !repeatableSettings.has(compiled.action.id)) {
      blocked = true;
      if (compiled.action.id === 'avatar.voice.create') {
        const current = await this.query('avatar.voice.query');
        blocked = !(current.generate_status === 3 || current.generate_status === 2 && current.has_avatar_voice === true && typeof current.resource_path === 'string' && current.resource_path && successful.every(item => item.data?.tos_object_key && item.data.tos_object_key !== current.resource_path));
      }
      if (compiled.action.id === 'high-code-avatar.publish.start') {
        const current = await this.query('high-code-avatar.publish.status');
        const version = value => value?.Publish?.Version || value?.Version || value?.Publish?.ReleaseID || value?.ReleaseID;
        const activeVersion = version(current);
        blocked = !(current.Publish?.Status === 'FAILED' || current.Publish?.Status === 'DEPLOYED' && activeVersion && successful.every(item => version(item.data) && version(item.data) !== activeVersion));
      }
    }
    if (blocked) throw fault('相同操作已有待核验或已完成记录，请先核实结果，不能直接重复提交。', 'DUPLICATE_OPERATION', 409);
  }
  async saveEvidence(account, data, error) {
    const artifact = safeHttps(data?.CodeArtifactURL), agreements = error?.agreementUrls || [];
    if (!artifact && !agreements.length) return;
    await this.store.update(state => {
      if (artifact && !state.artifacts.some(item => item.accountHash === account.accountHash && item.hash === hash(artifact))) state.artifacts.push({ accountHash: account.accountHash, hash: hash(artifact) });
      for (const url of agreements) if (!state.agreements.some(item => item.accountHash === account.accountHash && item.url === url)) state.agreements.push({ accountHash: account.accountHash, url });
    });
  }
  newReceipt(compiled, account, fingerprint) {
    return { id: randomUUID(), action: compiled.action.id, label: compiled.action.label, status: 'pending', summary: '操作已确认，正在执行；请勿重复提交。', createdAt: new Date(this.now()).toISOString(), ownerPid: process.pid, ownerInstance: this.instance, accountHash: account.accountHash, fingerprint };
  }
  async record(receipt) { await this.store.update(state => { state.receipts.push(receipt); }); }
  async finish(receipt, patch) { Object.assign(receipt, patch, { finishedAt: new Date(this.now()).toISOString() }); await this.store.update(state => { const item = state.receipts.find(item => item.id === receipt.id); if (!item) throw fault('操作记录丢失，已停止执行。', 'RECEIPT_MISSING', 500); Object.assign(item, receipt); }); return { receipt: publicReceipt(receipt) }; }
  async outcome(compiled, data, account) {
    const id = compiled.action.id;
    if (['avatar.create', 'avatar.biz.activate', 'avatar.biz.close', 'avatar.biz.runtime.update', 'avatar.profile.update'].includes(id)) {
      const base = data.BaseResp || data.avatar?.BaseResp || data.data?.BaseResp || data.avatar?.data?.BaseResp;
      const input = compiled.normalized, sameScene = data.BizId === input.bizId;
      const matchesRuntime = input.runtime === 'external' ? data.IsDouyinCLIExternalBizId === true : data.IsDouyinCLIExternalBizId === false;
      // Official CLI may confirm a write through its own readback and return
      // these documented compact objects without BaseResp. Match the exact
      // requested scene/profile; generic ok/accepted cannot prove the effect.
      const readback = id === 'avatar.biz.activate' && sameScene && data.Active === true && !input.disableAvatarEntry && (matchesRuntime || input.runtime === 'internal' && data.IsDouyinCLIExternalBizId === undefined)
        || id === 'avatar.biz.close' && sameScene && data.Active === false
        || id === 'avatar.biz.runtime.update' && sameScene && matchesRuntime && typeof data.Changed === 'boolean'
        || id === 'avatar.profile.update' && data.OnlineProfile === input.profile;
      if ((!object(base) || base.StatusCode !== 0) && !readback) throw fault('平台尚未返回可确认成功的分身操作结果，请先查询状态。', 'WRITE_OUTCOME_UNKNOWN', 502);
    }
    if (compiled.agreement && data.agreed !== true) throw fault('平台尚未确认协议同意结果。', 'WRITE_OUTCOME_UNKNOWN', 502);
    if (id === 'avatar.voice.create') {
      if (data.accepted !== true || typeof data.tos_object_key !== 'string' || !data.tos_object_key) throw fault('音色提交结果尚未核实，请先查询生成状态。', 'WRITE_OUTCOME_UNKNOWN', 502);
      return { status: 'success', remotePending: true, summary: '录音已提交，音色仍在生成；请稍后手动查询状态。' };
    }
    if (id === 'high-code-avatar.publish.start') {
      if (data.Publish?.Status === 'FAILED') return { status: 'failed', summary: '本次代码部署失败，请检查发布结果。' };
      if (!data.Version && !data.ReleaseID && !['DEPLOYING', 'DEPLOYED'].includes(data.Publish?.Status)) throw fault('代码发布是否受理尚未确认，请查询部署状态。', 'WRITE_OUTCOME_UNKNOWN', 502);
      return { status: 'success', remotePending: data.Publish?.Status !== 'DEPLOYED', summary: data.Publish?.Status === 'DEPLOYED' ? '本次代码部署已完成。' : '代码发布已受理，部署尚待查询确认。' };
    }
    if (id === 'avatar.create') return { status: 'success', remotePending: true, summary: '创建请求已完成，分身是否就绪仍需查询人设与场景。' };
    if (['video.publish', 'comment.create', 'comment.reply'].includes(id)) {
      assertPublicationResult(id, data);
      const label = id === 'video.publish' ? '投稿' : id === 'comment.reply' ? '回复' : '评论';
      return { status: 'success', summary: `${label}已提交；审核结果及是否公开可见仍需查询确认。` };
    }
    if (id === 'video.upload') {
      const videoId = data.video_id ?? data.video?.video_id ?? data.data?.video_id ?? data.data?.video?.video_id;
      if (typeof videoId !== 'string' || !videoId) throw fault('视频上传结果缺少可核对的媒体标识，请先核实上传状态。', 'WRITE_OUTCOME_UNKNOWN', 502);
      return { status: 'success', summary: '视频素材已上传；尚未提交投稿。' };
    }
    if (id === 'video.upload-image') {
      const imageId = data.image_id ?? data.image?.image_id ?? data.data?.image?.image_id;
      if (typeof imageId !== 'string' || !imageId) throw fault('封面上传结果缺少可核对的图片标识，请先核实上传状态。', 'WRITE_OUTCOME_UNKNOWN', 502);
      return { status: 'success', summary: '封面图片已上传；尚未提交视频投稿。' };
    }
    if (id === 'high-code-avatar.code.upload') {
      if (!safeHttps(data.CodeArtifactURL)) throw fault('代码包上传结果尚未确认，请先查询现有代码。', 'WRITE_OUTCOME_UNKNOWN', 502);
      return { status: 'success', summary: '代码包已上传；尚未发起部署。' };
    }
    if (id === 'high-code-avatar.publish.status') return { status: 'success', remotePending: data.Publish?.Status === 'DEPLOYING', summary: ({ DEPLOYED: '自建代码已部署完成。', DEPLOYING: '自建代码仍在部署，请稍后手动查询。', FAILED: '自建代码部署失败，请检查发布结果。' })[data.Publish?.Status] || '尚未取得明确的代码部署状态。' };
    if (id === 'avatar.voice.query') {
      const prior = (await this.store.read()).value.receipts.filter(item => item.accountHash === account?.accountHash && item.action === 'avatar.voice.create' && item.status === 'success').at(-1);
      const currentReady = data.generate_status === 2 && data.has_avatar_voice === true;
      const matches = !prior?.data?.tos_object_key || data.resource_path === prior.data.tos_object_key;
      return { status: 'success', remotePending: !currentReady || !matches, summary: currentReady && matches ? '分身音色已就绪；可按需选择试听。' : '本次音色尚未确认生成完成，请稍后手动查询。' };
    }
    if (id === 'avatar.biz.list' && Array.isArray(data.BizIdList)) {
      const names = { comment: '作品评论区', format: 'AI 聊天', im_doppe_single_chat: '私聊' };
      return { status: 'success', summary: data.BizIdList.length ? `已开通：${data.BizIdList.map(id => names[id] || '其他场景').join('、')}。` : '当前没有已开通的分身场景。' };
    }
    if (id === 'video.list' && Array.isArray(data.AwemeList)) return { status: 'success', summary: `本页取得 ${data.AwemeList.length} 条作品详情${object(data.FilterReason) && Object.keys(data.FilterReason).length ? `，另有 ${Object.keys(data.FilterReason).length} 条未返回详情` : ''}；不代表账号全部作品。` };
    return { status: 'success', summary: `${compiled.action.label}已完成。` };
  }
  async failure(receipt, error, attempted) {
    const code = Object.hasOwn(officialErrors, error.code) || Object.hasOwn(localErrors, error.code) ? error.code : 'CLI_REQUEST_FAILED';
    const notWritten = ['not_sent', 'not_written'].includes(error.outcome);
    // An explicit uncertain outcome overrides a normally definite rejection.
    // Authentication/API/response failures in a multistep command can follow an
    // earlier write, so new unmapped codes never become safe-to-repeat writes.
    const reportedUncertain = typeof error.outcome === 'string' && error.outcome.length > 0 && !notWritten;
    const uncertain = attempted && (reportedUncertain || !notWritten && !definiteErrors.has(code));
    const summary = errorHint(code, receipt.action) + (uncertain ? ' 本次操作的最终结果尚未确认，不能直接重复提交。' : '');
    return this.finish(receipt, { status: uncertain ? 'uncertain' : 'failed', code, summary, ...(error.agreementUrls?.length ? { data: { agreementUrls: error.agreementUrls } } : {}) });
  }
  async run({ action, input = {} } = {}) {
    const compiled = buildDouyinCliCommand(action, input);
    if (compiled.action.write || compiled.action.transmitsFile || compiled.fileInputs.length) throw fault('此操作需要先核对具体内容，再单独确认。', 'CONFIRMATION_REQUIRED', 409);
    return this.serial(() => this.withLock(async () => {
      const account = compiled.action.requiresAuth === false ? { accountHash: hash('no-account'), label: '本机官方工具' } : await this.account({ required: false });
      const receipt = this.newReceipt(compiled, account, null); await this.record(receipt);
      try {
        await this.prerequisites(compiled, account);
        const data = await this.invoke(compiled.args, { plain: ['help', 'version'].includes(action) });
        await this.saveEvidence(account, data);
        return await this.finish(receipt, { ...await this.outcome(compiled, data, account), data: redactDouyinCliData(data) });
      } catch (error) { const result = await this.failure(receipt, error, false); if (error.code === 'CLI_TERMINATION_UNCONFIRMED') throw error; return result; }
    }));
  }
  async prepare({ action, input = {} } = {}) {
    const compiled = buildDouyinCliCommand(action, input);
    if (compiled.action.unsupportedOn?.includes(this.platform)) throw fault(compiled.action.unsupportedReason || '当前系统暂不支持此操作。', 'PLATFORM_UNSUPPORTED', 409);
    if (!compiled.action.write && !compiled.action.transmitsFile && !compiled.fileInputs.length) throw fault('此操作为查询，请直接查询结果。', 'READ_ONLY_ACTION');
    return this.serial(() => this.withLock(async () => {
      const account = await this.account({ profile: true, required: compiled.action.requiresAuth !== false });
      await this.prerequisites(compiled, account);
      const files = []; for (const input of compiled.fileInputs) files.push(await inspectFile(input));
      const normalized = { ...compiled.normalized }; for (const input of compiled.fileInputs) delete normalized[input.name];
      const fingerprint = hash(JSON.stringify({ action, normalized, files: files.map(({ name, sha256, size }) => ({ name, sha256, size })), accountHash: account.accountHash }));
      await this.assertNoDuplicate(compiled, account, fingerprint, (await this.store.read()).value);
      const confirmationId = randomUUID(), expiresAt = new Date(this.now() + 5 * 60 * 1000).toISOString();
      const fields = Object.entries(compiled.normalized).filter(([name]) => !privateKey(name) && !compiled.fileInputs.some(item => item.name === name)).map(([name, value]) => {
        const field = compiled.action.fields?.find(field => field.name === name);
        if (typeof value === 'string' && secretText(value)) throw fault('待提交正文包含敏感凭据内容，无法生成可核对的确认方案，请先移除。', 'SENSITIVE_INPUT');
        const preview = field?.type === 'textarea' ? value : redactDouyinCliData({ [name]: value })[name];
        if (typeof preview === 'string' && preview.startsWith('[已隐藏')) throw fault('待提交内容无法安全展示，请检查参数后重新准备。', 'SENSITIVE_INPUT');
        return { name, label: field?.label || name, value: field?.options?.find(option => option.value === value)?.label ?? preview };
      });
      if (action === 'video.publish') {
        if (!Object.hasOwn(compiled.normalized, 'privateStatus')) fields.push({ name: 'privateStatus', label: '可见范围', value: '由官方接口默认处理，尚未核验' });
        if (!Object.hasOwn(compiled.normalized, 'coverImageId') && !Object.hasOwn(compiled.normalized, 'coverTime')) fields.push({ name: 'cover', label: '封面', value: '由官方接口默认处理，尚未核验' });
      }
      const review = { title: compiled.action.label, account: account.label, fields, files: files.map(({ name, filename, kind, size, sha256 }) => ({ name: filename, field: name, kind, size, sha256 })), warning: action === 'video.publish' ? '请核对完整文案、可见范围和封面。本地未核验媒体时长与画面内容。' : compiled.agreement ? '仅在已阅读所列具体协议并同意后确认。' : '确认后将执行此项操作；结果未知时不会自动重试。' };
      for (const [id, plan] of this.plans) if (Date.parse(plan.expiresAt) <= this.now()) this.plans.delete(id);
      if (this.plans.size >= 100) throw fault('待确认操作过多，请稍后再准备。', 'TOO_MANY_PLANS', 429);
      this.plans.set(confirmationId, { compiled: structuredClone(compiled), account, fingerprint, files, expiresAt });
      return { confirmationId, expiresAt, review };
    }));
  }
  async confirm({ confirmationId, confirmed } = {}) {
    if (confirmed !== true || typeof confirmationId !== 'string') throw fault('请先核对并明确确认本次操作。', 'CONFIRMATION_REQUIRED', 409);
    // Consume synchronously before awaiting anything: a double click cannot
    // queue a second write, even while the first is waiting for the OS lock.
    const plan = this.plans.get(confirmationId); this.plans.delete(confirmationId);
    if (!plan || Date.parse(plan.expiresAt) <= this.now()) throw fault('本次确认已过期或已使用，请重新核对操作记录。', 'CONFIRMATION_EXPIRED', 409);
    let publish;
    const accepted = new Promise((done, reject) => { publish = { done, reject }; });
    const job = this.serial(() => this.withLock(async () => {
      const account = await this.account({ required: plan.compiled.action.requiresAuth !== false });
      if (account.accountHash !== plan.account.accountHash) throw fault('账号已切换，本次操作未执行，请重新准备。', 'ACCOUNT_CHANGED', 409);
      const current = (await this.store.read()).value;
      await this.assertNoDuplicate(plan.compiled, account, plan.fingerprint, current);
      await this.prerequisites(plan.compiled, account);
      const paths = [], args = [...plan.compiled.args];
      let receipt, attempted = false, delayedCleanup;
      try {
        for (const expected of plan.files) {
          const input = plan.compiled.fileInputs.find(item => item.name === expected.name);
          const snapshot = join(this.directory, `${confirmationId}-${expected.name}${extname(expected.path)}`); paths.push(snapshot);
          const actual = await inspectFile(input, snapshot);
          if (actual.sha256 !== expected.sha256 || actual.size !== expected.size) throw fault('文件在确认前已变化，本次操作未执行。', 'FILE_CHANGED', 409);
          for (let index = 0; index < args.length; index++) {
            if (args[index] === input.path) args[index] = snapshot;
            else if (args[index] === '@' + input.path) args[index] = '@' + snapshot;
          }
        }
        if (plan.compiled.action.confirmationFlag) args.push(plan.compiled.action.confirmationFlag);
        receipt = this.newReceipt(plan.compiled, account, plan.fingerprint); await this.record(receipt);
        publish.done({ receipt: publicReceipt(receipt) });
        attempted = true;
        const data = await this.invoke(args, { timeoutMs: 180000 });
        await this.saveEvidence(account, data);
        await this.finish(receipt, { ...await this.outcome(plan.compiled, data, account), data: redactDouyinCliData(data) });
        if (plan.compiled.action.id === 'auth.logout') this.cli.pending = null;
        if (plan.compiled.action.id === 'self.update') this.cli.version = '';
      } catch (error) {
        if (!receipt) throw error;
        await this.saveEvidence(account, null, error);
        await this.failure(receipt, error, attempted);
        if (error.code === 'CLI_TERMINATION_UNCONFIRMED') { delayedCleanup = error.terminationConfirmed || new Promise(() => {}); throw error; }
      } finally {
        const cleanup = async () => { for (const path of paths) await unlink(path).catch(() => {}); };
        if (delayedCleanup) delayedCleanup.then(cleanup).catch(() => {}); else await cleanup();
      }
    }));
    this.background.add(job);
    job.catch(error => publish.reject(error)).finally(() => this.background.delete(job));
    return accepted;
  }
  async waitForIdle() { await this.tail; await Promise.allSettled([...this.background]); }
}
