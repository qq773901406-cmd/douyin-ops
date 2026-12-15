import path from 'node:path';
import { DOUYIN_CLI_ACTIONS, getDouyinCliAction } from '../shared/douyin-cli-catalog.mjs';

export class DouyinCliCommandError extends Error {
  constructor(code, message) { super(message); this.name = 'DouyinCliCommandError'; this.code = code; this.status = 400; }
}
const fail = (message, code = 'INVALID_INPUT') => { throw new DouyinCliCommandError(code, message); };
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const extensions = { video: ['.mp4', '.mov', '.m4v'], image: ['.jpg', '.jpeg', '.png', '.webp'], audio: ['.m4a', '.mp3', '.wav'], zip: ['.zip'] };

function stringValue(value, label, max = 4096) {
  if (typeof value !== 'string' || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value) || [...value].length > max) fail(`${label}必须为有效文本，且不超过 ${max} 个字符。`);
  return value;
}

function decimal(value, field) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) fail(`${field.label}请使用十进制数字字符串，避免精度损失。`);
    value = String(value);
  }
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/u.test(value)) fail(`${field.label}必须是非负十进制整数。`);
  const n = BigInt(value);
  if (n < BigInt(field.min ?? 0) || n > BigInt(field.max ?? '9223372036854775807')) fail(`${field.label}超出允许范围。`);
  return value;
}

// JSON input is limited to this one public schema. No credentials, device IDs,
// arbitrary API objects, file references, or duplicate keys are forwarded.
function visionDevice(value) {
  if (typeof value === 'string') {
    if (value.length > 16000) fail('移动设备信息过长。');
    let parsed;
    try {
      const keys = [...value.matchAll(/"((?:[^"\\]|\\.)*)"\s*:/gu)].map(match => JSON.parse(`"${match[1]}"`));
      if (new Set(keys).size !== keys.length) fail('移动设备信息不能包含重复字段。');
      parsed = JSON.parse(value);
    } catch (error) { if (error instanceof DouyinCliCommandError) throw error; fail('移动设备信息必须为合法 JSON 对象。'); }
    value = parsed;
  }
  if (!plain(value)) fail('移动设备信息必须为 JSON 对象。');
  const required = ['device_brand', 'ac', 'host_abi', 'device_type', 'is_android_fold', 'os_version', 'os_api', 'resolution', 'is_android_pad', 'language', 'os', 'cpu_support64', 'device_platform', 'dpi'];
  const allowed = new Set([...required, 'ts', '_rticket']);
  if (Object.keys(value).some(key => !allowed.has(key))) fail('移动设备信息含不支持的字段。');
  const result = {};
  for (const key of required) {
    const v = stringValue(value[key], `移动设备字段 ${key}`, 200);
    if (!v.trim()) fail(`移动设备信息缺少 ${key}。`);
    result[key] = v;
  }
  for (const key of ['ts', '_rticket']) if (own(value, key)) result[key] = decimal(value[key], { label: key });
  for (const [key, allowedValues] of Object.entries({ ac: ['3g', '4g', '5g', 'wifi'], is_android_fold: ['0', '1'], is_android_pad: ['0', '1'], cpu_support64: ['TRUE', 'FALSE'], os: ['android', 'ios'], device_platform: ['android', 'ios'] })) {
    if (!allowedValues.includes(result[key])) fail(`移动设备字段 ${key}的值不受支持。`);
  }
  if (result.os !== result.device_platform) fail('移动设备操作系统与平台必须一致。');
  if (!/^\d{1,5}\*\d{1,5}$/u.test(result.resolution)) fail('移动设备分辨率应为真实宽*高。');
  for (const key of ['os_api', 'dpi']) if (!/^\d{1,6}$/u.test(result[key])) fail(`移动设备字段 ${key}必须是数字文本。`);
  return result;
}

function normalizeField(value, field) {
  switch (field.type) {
    case 'int64': return decimal(value, field);
    case 'integer': {
      const normalized = decimal(value, { ...field, max: field.max ?? Number.MAX_SAFE_INTEGER });
      return Number(normalized);
    }
    case 'number': {
      if (typeof value === 'string' && !/^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(value)) fail(`${field.label}必须是有效数字。`);
      if (!['string', 'number'].includes(typeof value)) fail(`${field.label}必须是有效数字。`);
      const number = Number(value);
      if (!Number.isFinite(number) || number < (field.min ?? 0) || number > (field.max ?? Number.MAX_SAFE_INTEGER)) fail(`${field.label}超出允许范围。`);
      return number;
    }
    case 'boolean': if (typeof value !== 'boolean') fail(`${field.label}必须为是或否。`); return value;
    case 'select': {
      if (typeof value !== 'string' || !field.options.some(option => option.value === value)) fail(`${field.label}不是有效选项。`);
      return value;
    }
    case 'json': if (field.schema !== 'vision-device') fail('不支持该 JSON 字段。'); return visionDevice(value);
    case 'file': {
      value = stringValue(value, field.label, 4096).trim();
      if (!/^[a-z]:[\\/]/iu.test(value) && !/^\/(?!\/)/u.test(value)) fail(`${field.label}必须使用本机绝对路径。`);
      if (/^[\\/]{2}/u.test(value) || /^[a-z]:[^\\/]/iu.test(value) || /[\r\n]/u.test(value) || /:/u.test(value.replace(/^[a-z]:/iu, '')) || value.split(/[\\/]/u).includes('..')) fail(`${field.label}不是受支持的本机文件路径。`);
      if (!extensions[field.kind]?.includes(path.extname(value).toLowerCase())) fail(`${field.label}的扩展名不受支持。`);
      return value;
    }
    default: {
      value = stringValue(value, field.label, field.maxLength ?? 4096);
      if (field.format === 'https-url') {
        let url;
        try { url = new URL(value); } catch { fail(`${field.label}必须为有效 HTTPS 链接。`); }
        if (url.protocol !== 'https:' || url.username || url.password || !url.hostname || /[\r\n]/u.test(value)) fail(`${field.label}必须为不含登录信息的 HTTPS 链接。`);
      }
      return value;
    }
  }
}

/** Pure local compilation. File identity and account-bound approval belong to the executor. */
export function buildDouyinCliCommand(id, input = {}) {
  const action = getDouyinCliAction(id);
  if (!action) fail('未知的抖音 CLI 功能。', 'UNKNOWN_ACTION');
  if (action.existingPanel) fail('请使用账号面板完成授权或查询登录状态。', 'USE_ACCOUNT_PANEL');
  if (!plain(input)) fail('参数必须为普通对象。');
  const fieldMap = new Map(action.fields.map(field => [field.name, field]));
  if (Object.keys(input).some(key => !fieldMap.has(key))) fail('请求含不支持的参数。');
  const normalized = {};
  for (const field of action.fields) {
    let value = own(input, field.name) ? input[field.name] : field.default;
    if (value === undefined || (typeof value === 'string' && !value.trim() && field.type !== 'select')) {
      if (field.required) fail(`请填写${field.label}。`);
      continue;
    }
    if (value === '' && field.type === 'select' && !field.required && field.default === undefined) continue;
    normalized[field.name] = normalizeField(value, field);
  }
  // Omitted bounds must stay omitted: video list treats an explicit max-time=0
  // differently from its default. Other documented time-page commands accept 0
  // as their current-time sentinel. Only compare two explicit non-sentinel bounds.
  if (own(normalized, 'minTime') && own(normalized, 'maxTime') && normalized.maxTime !== '0' && BigInt(normalized.maxTime) <= BigInt(normalized.minTime)) fail('结束时间必须晚于开始时间。');
  if (own(normalized, 'startTime') && BigInt(normalized.endTime) <= BigInt(normalized.startTime)) fail('结束时间必须晚于开始时间。');
  if (id.startsWith('search.') && normalized.cursor && normalized.cursor !== '0' && !normalized.searchId?.trim()) fail('翻页必须使用第一页返回的搜索会话标识。');
  if (id === 'avatar.agreement.confirm' && (normalized.agreed !== true || normalized.agreementRead !== true)) fail('请先阅读并明确同意本次账号对应的分身法律协议。');
  if (id === 'avatar.biz.activate' && normalized.disableAvatarEntry && normalized.bizId !== 'format') fail('隐藏入口仅支持 AI 聊天场景。');
  if (id === 'avatar.voice.create' && path.extname(normalized.audioFile).slice(1).toLowerCase() !== normalized.audioFormat) fail('录音格式必须与文件扩展名一致。');
  if (id === 'high-code-avatar.publish.start' && !normalized.codeArtifactUrl.trim()) fail('请提供官方返回的真实代码包地址。');

  let args = [...action.command, ...(action.fixedArgs ?? [])];
  const fileInputs = action.fields.filter(field => field.type === 'file' && own(normalized, field.name)).map(field => ({ name: field.name, path: normalized[field.name], kind: field.kind, ...(field.maxBytes ? { maxBytes: field.maxBytes } : {}) }));
  let skipFields = false;
  if (id === 'help') {
    const topic = normalized.topic ? getDouyinCliAction(normalized.topic) : undefined;
    args = topic ? [...topic.command, '--help'] : ['--help'];
    skipFields = true;
  }
  if (id === 'video.publish') {
    if (Boolean(normalized.file) === Boolean(normalized.videoId)) fail('请选择视频文件或已上传的媒体 ID，二选一。');
    if (normalized.coverImageId && (/^[a-z]+:/iu.test(normalized.coverImageId) || /[\\/]/u.test(normalized.coverImageId))) fail('自定义封面请填写上传返回的封面 ID，不是文件路径或图片链接。');
    const custom = ['privateStatus', 'coverImageId', 'coverTime', 'downloadType'].some(key => own(normalized, key));
    if (custom) {
      if (normalized.file) fail('自定义封面或可见范围时，请先上传视频，再使用媒体 ID 投稿。');
      if (own(normalized, 'retries')) fail('已上传媒体的投稿不需要上传重试参数。');
      const data = { video_id: normalized.videoId, text: normalized.title };
      for (const [key, wire] of Object.entries({ privateStatus: 'private_status', coverImageId: 'custom_cover_image_url', coverTime: 'cover_tsp', downloadType: 'download_type' })) if (own(normalized, key)) data[wire] = ['privateStatus', 'downloadType'].includes(key) ? Number(normalized[key]) : normalized[key];
      args.push('--data', JSON.stringify(data));
      skipFields = true;
    }
  }
  if (!skipFields) for (const field of action.fields) {
    if (!field.flag || field.localOnly || !own(normalized, field.name)) continue;
    const value = normalized[field.name];
    if (field.name === 'runtime') args.push(`${field.flag}=${value === 'external'}`);
    else if (field.type === 'boolean') args.push(`${field.flag}=${value}`);
    else if (field.type === 'json') args.push(field.flag, JSON.stringify(value));
    else if (id === 'avatar.voice.create' && field.name === 'audioFile') args.push(field.flag, `@${value}`);
    else args.push(field.flag, String(value));
  }
  if (id === 'avatar.create') args.push(`--async-generate-profile=${!own(normalized, 'profile')}`);
  if (['avatar.biz.list', 'avatar.biz.activate', 'avatar.biz.close'].includes(id)) args.push('--source', '3');
  if (id === 'search.image-text') args.push('--content-type', '2');
  if (action.jsonOutput !== false) args.push('--output', 'json');
  return { action, args, normalized, fileInputs, requiresDeployment: ['avatar.biz.activate', 'avatar.biz.runtime.update'].includes(id) && normalized.runtime === 'external', agreement: action.requiresAgreement === true };
}

export { DOUYIN_CLI_ACTIONS, getDouyinCliAction };
