import { constants } from 'node:fs';
import { lstat, realpath, open, readdir, mkdir, unlink } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = value => createHash('sha256').update(value).digest('hex');
const KEY = /^[A-Za-z0-9_-]{1,100}$/;
const TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const MAX_IMAGE = 20 * 1024 * 1024;
const MAX_JSON = 4 * 1024 * 1024;
const initial = () => ({ version: 1, drafts: [], overrides: {} });
const within = (root, path) => { const part = relative(root, path); return part !== '' && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part); };
const display = (value, length = 1000) => typeof value === 'string' ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, length) : '';
const dateStamp = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const [year, month, day, hour, minute] = value.match(/\d+/g).map(Number);
  if (year < 1000 || month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate() || hour > 23 || minute > 59) return null;
  const time = Date.parse(value); return Number.isFinite(time) ? time : null;
};

function textFields(input) {
  if (typeof input.title !== 'string' || typeof input.caption !== 'string') throw fail('请填写标题和正文。');
  const title = input.title.trim(), caption = input.caption.trim();
  if (!title || [...title].length > 20 || /[\u0000-\u001f\u007f]/.test(title)) throw fail('标题需为 1–20 字，且不能包含换行或控制字符。');
  if (!caption || [...caption].length > 1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(caption)) throw fail('正文需为 1–1000 字，且不能包含控制字符。');
  return { title, caption };
}
function proposedTime(value, previous, now) {
  if (value === '') return '';
  const time = dateStamp(value);
  if (time === null) throw fail('发布时间需留空，或填写带时区的有效 ISO 日期时间。');
  if (time <= now && value !== previous) throw fail('新的发布时间必须晚于当前时间。');
  return value;
}
function validateState(state) {
  if (!object(state) || state.version !== 1 || !Array.isArray(state.drafts) || state.drafts.length > 2000 || !object(state.overrides) || Object.keys(state.overrides).length > 4000) throw fail('本地图文草稿数据无法读取，已停止保存。', 503);
  const keys = new Set();
  for (const draft of state.drafts) {
    if (!object(draft) || !/^local_[a-f0-9-]{36}$/.test(draft.key || '') || keys.has(draft.key) || !/^[a-f0-9-]{36}\.(?:png|jpe?g|webp)$/.test(draft.assetName || '') || !/^[a-f0-9]{64}$/.test(draft.sha256 || '') || typeof draft.account !== 'string' || draft.account.length > 100 || typeof draft.aiGenerated !== 'boolean' || typeof draft.proposedAt !== 'string' || draft.proposedAt && dateStamp(draft.proposedAt) === null || dateStamp(draft.createdAt) === null) throw fail('本地图文草稿数据无法读取，已停止保存。', 503);
    textFields(draft); keys.add(draft.key);
  }
  for (const [key, edit] of Object.entries(state.overrides)) {
    if (!KEY.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key) || !object(edit) || !/^[a-f0-9]{64}$/.test(edit.sourceDigest || '') || typeof edit.proposedAt !== 'string' || edit.proposedAt && dateStamp(edit.proposedAt) === null) throw fail('本地图文修改记录无法读取，已停止保存。', 503);
    textFields(edit);
  }
  return state;
}

// Check every component, including the runtime root itself. realpath containment
// alone permits a link within the root; this service accepts no such indirection.
async function safePath(path, directory = false) {
  const absolute = resolve(path);
  for (let part = absolute; ; part = dirname(part)) {
    const info = await lstat(part);
    if (info.isSymbolicLink() || part === absolute && (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) || part !== absolute && !info.isDirectory()) throw fail('文件或目录不是可安全读取的普通资源。', 404);
    if (part === dirname(part)) break;
  }
  const actual = await realpath(absolute);
  if (relative(absolute, actual) !== '') throw fail('文件或目录包含不受支持的链接。', 404);
  return absolute;
}
async function safeBytes(path, max) {
  const absolute = await safePath(path), before = await lstat(absolute);
  if (before.size < 1 || before.size > max) throw fail('文件为空或超过读取上限。', 413);
  const file = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.ino !== before.ino || info.dev !== before.dev || info.size !== before.size) throw fail('文件在读取期间发生变化。', 409);
    const bytes = Buffer.alloc(info.size); let offset = 0;
    while (offset < bytes.length) { const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset); if (!bytesRead) throw fail('文件读取未完成。', 409); offset += bytesRead; }
    const after = await file.stat(); await safePath(absolute); const current = await lstat(absolute);
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || current.ino !== info.ino || current.dev !== info.dev || current.size !== info.size || current.mtimeMs !== info.mtimeMs) throw fail('文件在读取期间发生变化。', 409);
    return bytes;
  } finally { await file.close(); }
}
async function imageBytes(path, expectedHash) {
  const type = TYPES[extname(path).toLowerCase()]; if (!type) throw fail('不支持的封面图片类型。', 404);
  const bytes = await safeBytes(path, MAX_IMAGE);
  const valid = type === 'image/png' ? bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : type === 'image/jpeg' ? bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
      : bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!valid || expectedHash && digest(bytes) !== expectedHash) throw fail('图片内容无效或已变化。', 404);
  return { bytes, contentType: type };
}
function submissionProtected(post) {
  const status = String(post.status || '').toLowerCase();
  return post.submitted === true || post.externalSubmissionAttempted === true || !!post.submissionIntentAt || !!post.submitStartedAt
    || object(post.receipt) && Object.keys(post.receipt).length > 0 || /^(?:publishing|submitting|submitted|scheduled|published|uncertain|running|已提交|已发布|待审核|定时发布)/.test(status);
}
const wasSubmitted = post => post.submitted === true || post.receipt?.publiclyPublished === true || /^(?:submitted|scheduled|published|已提交|已发布|待审核|定时发布)/.test(String(post.status || '').toLowerCase());
const editableStatus = status => ['prepared', 'draft', 'pending', 'ready', 'upload-blocked', 'blocked', 'failed', 'missed', 'cancelled', 'awaiting_approval', '待审批', '待准备'].includes(status);
function metricsOf(post) {
  const source = post.receipt?.metrics || post.metrics;
  if (!object(source)) return null;
  const out = {}; let valid = false;
  for (const key of ['views', 'likes', 'comments', 'shares', 'favorites']) {
    const value = source[key];
    out[key] = Number.isSafeInteger(value) && value >= 0 ? value : typeof value === 'string' && /^(0|[1-9]\d{0,19})$/.test(value) ? value : null;
    if (out[key] !== null) valid = true;
  }
  return valid ? out : null;
}
function coverPath(batch, post) {
  if (!Array.isArray(post.images) || !post.images.length) return null;
  const index = post.coverIndex ?? 0, path = Number.isInteger(index) && index >= 0 ? post.images[index] : null;
  if (typeof path !== 'string' || path.length > 4096 || /\0|^[/\\]{2}/.test(path) || path.split(/[\\/]/).some(part => part === '..' || part === '.')) return null;
  const assets = join(batch, 'assets'), candidate = isAbsolute(path) ? resolve(path) : resolve(batch, path);
  return within(assets, candidate) && TYPES[extname(candidate).toLowerCase()] ? candidate : null;
}

export function createOriginalPosts({ runtimeDir, now = () => Date.now() } = {}) {
  if (typeof runtimeDir !== 'string' || !runtimeDir) throw fail('缺少本地运行目录。', 500);
  const runtime = resolve(runtimeDir), sourceRoot = join(runtime, 'douyin-daily-original');
  const localRoot = join(runtime, 'original-posts'), localAssets = join(localRoot, 'assets'), statePath = join(localRoot, 'drafts.json');
  const store = new JsonStore(statePath, initial(), validateState);
  // Cache validation metadata only. Cover requests always validate and read the actual file.
  const verified = new Map();
  async function coverAvailable(record) {
    const path = record.cover;
    if (!path) return false;
    try {
      const stat = await lstat(await safePath(path), { bigint: true });
      const stamp = [stat.dev,stat.ino,stat.ctimeNs,stat.mtimeNs,stat.size,record.expectedHash].join(':');
      if (verified.get(path) !== stamp) {
        await imageBytes(path, record.expectedHash);
        if (verified.size >= 4096) verified.delete(verified.keys().next().value);
        verified.set(path, stamp);
      }
      return true;
    } catch { verified.delete(path); return false; }
  }

  async function sources() {
    const records = [], warnings = [], versions = [];
    let entries;
    try { await safePath(sourceRoot, true); entries = await readdir(sourceRoot, { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT') { warnings.push('既有图文批次目录无法安全读取。'); versions.push(['source-unavailable']); } return { records, warnings, versions }; }
    for (const entry of entries.sort((a, b) => b.name.localeCompare(a.name))) {
      if (!/^\d{8}$/.test(entry.name)) continue;
      const batch = join(sourceRoot, entry.name), file = join(batch, 'publication-manifest.json'); let bytes;
      try {
        await safePath(batch, true); bytes = await safeBytes(file, MAX_JSON); versions.push([entry.name, digest(bytes)]);
        const manifest = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
        if (!object(manifest) || !Array.isArray(manifest.posts) || manifest.posts.length > 2000) throw fail('批次结构无效。');
        const ids = new Map(); for (const post of manifest.posts) if (object(post) && typeof post.id === 'string') ids.set(post.id, (ids.get(post.id) || 0) + 1);
        for (const post of manifest.posts) {
          if (!object(post) || typeof post.id !== 'string' || !post.id || post.id.length > 200 || ids.get(post.id) !== 1 || typeof post.title !== 'string' || typeof post.caption !== 'string' || typeof post.status !== 'string') { warnings.push(`批次 ${entry.name} 中有无法识别或编号重复的稿件，已跳过。`); continue; }
          const key = `batch_${entry.name}_${digest(post.id).slice(0, 24)}`;
          const base = { title: display(post.title, 10000), caption: display(post.caption, 20000), proposedAt: display(post.proposedAt, 100) };
          records.push({ key, base, sourceDigest: digest(JSON.stringify(post)), cover: coverPath(batch, post),
            status: display(post.status, 100), account: display(typeof post.account === 'string' ? post.account : post.account?.nickname || manifest.account?.nickname, 100),
            displayId: display(post.displayId || post.account?.displayId || manifest.account?.displayId, 100),
            platformWorkId: display(post.platformWorkId || post.receipt?.platformWorkId, 100),
            submitted: wasSubmitted(post), editable: !submissionProtected(post) && post.approved !== true && editableStatus(post.status),
            metrics: metricsOf(post), verifiedAt: display(post.receipt?.verifiedAt || post.verifiedAt, 100),
            aiGenerated: post.aiGenerated === true || post.contentDeclaration === 'ai-generated' });
        }
      } catch { if (!bytes) versions.push([entry.name, 'unreadable']); warnings.push(`批次 ${entry.name} 的清单无法读取，已保留原文件并跳过。`); }
    }
    return { records, warnings, versions };
  }
  async function localState() {
    try { const bytes = await safeBytes(statePath, MAX_JSON); return { state: validateState(JSON.parse(bytes.toString('utf8'))) }; }
    catch (error) {
      if (error.code === 'ENOENT') {
        // A missing leaf is normal; a linked/unsafe parent is not a new store.
        try { await safePath(localRoot, true); } catch (parent) { if (parent.code !== 'ENOENT') return { state: initial(), broken: true }; }
        return { state: initial() };
      }
      return { state: initial(), broken: true };
    }
  }
  async function collect(local) {
    const source = await sources(), state = local?.state || (await localState()).state;
    const broken = local?.broken === true;
    if (broken) source.warnings.push('本地修改记录无法安全读取，编辑已暂停；请保留原文件检查。');
    for (const draft of state.drafts) source.records.push({ key: draft.key, createdAt: draft.createdAt, base: { title: draft.title, caption: draft.caption, proposedAt: draft.proposedAt }, sourceDigest: digest(JSON.stringify(draft)), cover: join(localAssets, draft.assetName), expectedHash: draft.sha256, status: 'draft', account: draft.account, displayId: '', submitted: false, editable: true, metrics: null, verifiedAt: '', aiGenerated: draft.aiGenerated });
    const posts = [];
    for (const record of source.records) {
      const edit = state.overrides[record.key];
      const usable = edit && record.editable && edit.sourceDigest === record.sourceDigest;
      if (edit && !usable) source.warnings.push(`稿件 ${record.key} 的原始状态已变化，本地修改未覆盖原始回执。`);
      const imageAvailable = await coverAvailable(record);
      const value = usable ? edit : record.base;
      const overdue = dateStamp(value.proposedAt);
      posts.push({ key: record.key, createdAt: record.createdAt, updatedAt: usable ? edit.updatedAt : undefined, title: value.title, caption: value.caption, proposedAt: value.proposedAt, status: record.status, account: record.account, displayId: record.displayId, coverUrl: `/api/original-posts/${record.key}/cover`, imageAvailable,
        platformWorkId: record.platformWorkId || '', metrics: record.metrics, verifiedAt: record.verifiedAt, aiGenerated: record.aiGenerated, submitted: record.submitted,
        editable: record.editable && !broken, modified: !!usable, reschedulingRequired: record.editable && overdue !== null && overdue <= now() });
    }
    return { snapshot: { revision: digest(JSON.stringify([source.versions, state, broken])), posts, warnings: [...new Set(source.warnings)] }, records: source.records, state, broken };
  }
  async function snapshot() { return (await collect(await localState())).snapshot; }
  async function image(key) {
    if (typeof key !== 'string' || !KEY.test(key)) throw fail('图文稿件不存在。', 404);
    const local = await localState(), source = await sources();
    const found = source.records.find(item => item.key === key), draft = local.state.drafts.find(item => item.key === key);
    const path = found?.cover || (draft ? join(localAssets, draft.assetName) : null);
    if (!path) throw fail('这条稿件没有可预览的安全图片。', 404);
    try { return await imageBytes(path, draft?.sha256); } catch { throw fail('图片不存在、无效或无法安全读取。', 404); }
  }
  async function safeDirectory(path) {
    if (path !== runtime && !within(runtime, path)) throw fail('本地草稿目录无效。', 503);
    try { await safePath(path, true); }
    catch (error) {
      if (error.code !== 'ENOENT') throw fail('本地草稿目录无法安全访问。', 503);
      if (path === dirname(path)) throw fail('本地草稿目录不存在。', 503);
      if (path === runtime) { try { await safePath(dirname(path), true); } catch { throw fail('本地运行目录的上级目录不可用。', 503); } }
      else await safeDirectory(dirname(path));
      try { await mkdir(path).catch(error => { if (error.code !== 'EEXIST') throw error; }); await safePath(path, true); }
      catch { throw fail('无法安全建立本地草稿目录。', 503); }
    }
  }
  async function change(revision, callback) {
    if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) throw fail('请先刷新图文工作台再保存。', 428);
    const local = await localState(); if (local.broken) throw fail('本地修改记录无法读取，已停止保存；请保留原文件检查。', 503);
    await safeDirectory(localRoot);
    for (const file of [statePath, `${statePath}.bak`, `${statePath}.lock`]) { try { await safePath(file); } catch (error) { if (error.code !== 'ENOENT') throw fail('本地修改记录无法安全写入。', 503); } }
    try {
      await store.update(async state => {
        const current = await collect({ state });
        if (current.snapshot.revision !== revision) throw fail('图文内容已更新，请刷新后再保存。', 409);
        await callback(state, current);
        if (Buffer.byteLength(JSON.stringify(state,null,2)) > MAX_JSON) throw fail('本地图文存储已满，未写入此次更改。', 413);
      });
    } catch (error) { if ([400, 403, 404, 409, 413, 428, 503].includes(error.status)) throw error; throw fail('本地草稿未能安全保存，请刷新核对后再试。', 503); }
    return snapshot();
  }
  async function save(input, revision) {
    if (!object(input) || Object.keys(input).some(key => !['key', 'title', 'caption', 'proposedAt', 'reset'].includes(key)) || !KEY.test(input.key || '')) throw fail('图文保存参数无效。');
    if (Object.hasOwn(input, 'reset') && (input.reset !== true || Object.keys(input).some(key => !['key', 'reset'].includes(key)))) throw fail('还原操作不能同时修改正文或排期。');
    return change(revision, async (state, current) => {
      const record = current.records.find(item => item.key === input.key), post = current.snapshot.posts.find(item => item.key === input.key);
      if (!record) throw fail('图文稿件不存在。', 404);
      if (!record.editable) throw fail('稿件已批准、进入提交或有发布回执，不能在本地修改。', 409);
      if (input.reset) { delete state.overrides[input.key]; return; }
      const content = textFields(input), proposedAt = proposedTime(input.proposedAt, post.proposedAt, now());
      if (content.title === record.base.title && content.caption === record.base.caption && proposedAt === record.base.proposedAt) delete state.overrides[input.key];
      else state.overrides[input.key] = { ...content, proposedAt, updatedAt: new Date(now()).toISOString(), sourceDigest: record.sourceDigest };
    });
  }
  async function create(input, revision, edition = null) {
    if (!object(input) || Object.keys(input).some(key => !['title', 'caption', 'proposedAt', 'aiGenerated', 'account', 'assetName'].includes(key))) throw fail('新建图文参数无效。');
    const content = textFields(input), proposedAt = proposedTime(input.proposedAt ?? '', undefined, now());
    if (typeof input.aiGenerated !== 'boolean' || input.account !== undefined && (typeof input.account !== 'string' || [...input.account].length > 100 || /[\u0000-\u001f\u007f]/.test(input.account))) throw fail('请填写有效昵称，并明确是否包含 AI 生成内容。');
    if (typeof input.assetName !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}-[A-Za-z0-9\u4e00-\u9fa5_-]{1,80}\.(?:png|jpe?g|webp)$/i.test(input.assetName) || basename(input.assetName) !== input.assetName) throw fail('请选择通过工作台上传的单张图片文件名，不接受路径。');
    const key = `local_${edition?.id || randomUUID()}`, assetName = `${randomUUID()}${extname(input.assetName).toLowerCase()}`, asset = join(localAssets, assetName);
    let created = false;
    try {
      const result = await change(revision, async state => {
        if (state.drafts.length >= 2000) throw fail('本地图文草稿数量已达上限。', 409);
        if (state.drafts.some(d => d.key === key)) throw fail('该批次已有图文。', 409);
        let image = edition;
        if (!image) try { image = await imageBytes(join(runtime, 'uploads', input.assetName)); } catch { throw fail('上传图片不存在、无效或无法安全读取。'); }
        await safeDirectory(localAssets);
        const file = await open(asset, 'wx', 0o600); created = true;
        try { await file.writeFile(image.bytes); await file.sync(); } finally { await file.close(); }
        state.drafts.push({ key, assetName, sha256: digest(image.bytes), ...content, proposedAt, account: input.account?.trim() || '', aiGenerated: input.aiGenerated, createdAt: new Date(now()).toISOString() });
      });
      return { ...result, createdKey: key };
    } catch (error) {
      // A committed state followed by lock-cleanup failure must keep its image.
      if (created) { const local = await localState(); if (!local.broken && !local.state.drafts.some(item => item.key === key)) await unlink(asset).catch(() => {}); }
      throw error;
    }
  }
  // Only the local review service can supply verified bytes. The public create request cannot set IDs.
  async function importEdition({id,bytes,title,caption,account},revision) {
    if(!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) || !Buffer.isBuffer(bytes) || bytes.length>MAX_IMAGE || !bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw fail('批次图片无效。');
    return create({title,caption,account,aiGenerated:true,assetName:id+'-edition.png'},revision,{id,bytes});
  }
  return { snapshot, image, save, create:(input,revision)=>create(input,revision), importEdition };
}
