import { lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { receiveMedia } from './media-service.mjs';
import { activeQueueCount, activeQueueLimit, queueTitle, canEditPublication, inReviewWindow, matchingLocalVideo, reservesPublication } from '../shared/automation-model.mjs';
import { hashFile } from '../lib/fs-utils.mjs';
import { videoExtensions, maxVideoBytes } from './automation-scan.mjs';

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

async function localFolder(path, create, message) {
  let entry;
  try {
    entry = await lstat(path);
  } catch (error) {
    if (!create || error.code !== 'ENOENT') throw fail(message, 409);
    try { await mkdir(path, { recursive: true }); }
    catch { throw fail(message, 409); }
    entry = await lstat(path).catch(() => null);
  }
  if (!entry?.isDirectory() || entry.isSymbolicLink()) throw fail(message, 409);
  const actual = await realpath(path).catch(() => null);
  if (!actual || relative(path, actual) !== '') throw fail(message, 409);
  return actual;
}

// Browser-selected videos are private copies, independent of the optional
// scan folder. No user-supplied path is used as a destination.
export async function localVideoDirectory(directory, create = false) {
  if (directory.startsWith('\\\\')) throw fail('请选择本机磁盘保存导入视频。', 409);
  const root = await localFolder(directory, create, '本机发布目录不可用，请检查数据目录。');
  return localFolder(join(root, 'inbox'), create, '无法核对豆蜂本机视频目录，请检查磁盘和目录。');
}

export async function importedVideo(directory, row) {
  const folder = await localVideoDirectory(directory);
  if (relative(folder, dirname(row.sourcePath)) !== '' || !videoExtensions.has(extname(row.sourcePath).toLowerCase()))
    throw fail('导入视频的位置与记录不符，请检查本机目录。', 409);
  const info = await lstat(row.sourcePath).catch(() => null);
  if (!info?.isFile() || info.nlink !== 1 || info.size !== row.sourceSize || info.mtimeMs !== row.sourceMtime ||
      relative(row.sourcePath, await realpath(row.sourcePath)) !== '')
    throw fail('本机视频副本已变化或缺失。待审批视频可重新选择同一原文件恢复。', 409);
  return row.sourcePath;
}

function inputVideo(name, req, requestId) {
  const extension = typeof name === 'string' ? extname(name).toLowerCase() : '';
  if (!videoExtensions.has(extension) || name.length > 255 || /[\\/:\u0000-\u001f\u007f]/.test(name) ||
      !basename(name, extname(name)).trim()) throw fail('请选择本机的 MP4、MOV 或 WebM 视频文件。');
  if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(requestId))
    throw fail('导入编号无效，请重新选择视频。');
  const length = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(length) || length <= 0 || length > maxVideoBytes)
    throw fail('视频为空或超过 4 GB。', 413);
}

// Reattach identical bytes to the same editable record. Never overwrite an
// existing file, change declarations or rewrite a previous submission.
async function repairCandidate(service, state, copy) {
  const item = state.items.find(r => r.localImport?.sha256 === copy.sha256);
  if (!item || !canEditPublication(item) || !inReviewWindow(item, state.config) ||
      item.sourceSize !== copy.size || item.approval || item.scheduledAt || reservesPublication(item)) return '';
  // Hashing a large file must never hold the queue lock. The transaction
  // below requires the exact same revision as this read.
  try {
    const original = await importedVideo(service.directory, item);
    if (await hashFile(original) === copy.sha256) return '';
  } catch { /* Only the verified new file is referenced after repair. */ }
  return item.id;
}

// Import is a local queue edit. It never approves content, changes scheduling
// settings, calls a publisher or touches the user's original.
export async function importLocalVideo(service, req, { name, requestId, revision, receiptOnly = false }, appendLog) {
  inputVideo(name, req, requestId);
  if (!revision) throw fail('请刷新队列后重新选择。', 428);
  const initial = await service.store.read();
  if (initial.revision !== revision) throw fail('队列已变化，请刷新后核对导入结果。', 409);
  await service.requireEditingWorkspace(initial.value.config);
  const sameId = id => id?.toLowerCase() === requestId.toLowerCase();
  if (initial.value.items.some(item => sameId(item.localImport?.requestId) ||
      item.localImport?.repairs?.some(repair => sameId(repair.requestId))))
    throw fail('本次导入已有记录，请刷新核对。', 409);
  if (activeQueueCount(initial.value.items) >= activeQueueLimit)
    throw fail('队列已满，请先归档部分记录。', 409);
  const folder = await localVideoDirectory(service.directory, true);
  const copy = await receiveMedia(req, folder, name, { inspectVideo: true });
  let committed = false;
  try {
    const info = await lstat(copy.path);
    const row = {
      id: randomUUID(), sourcePath: copy.path, fileName: name, sourceSize: copy.size,
      sourceMtime: info.mtimeMs, title: queueTitle(basename(name, extname(name))),
      caption: '', status: 'pending', scheduledAt: '', approval: null, createdAt: new Date().toISOString(),
      localImport: { requestId, sha256: copy.sha256 }, message: '视频已复制到本机，等待预览和审批。'
    };
    const repairId = await repairCandidate(service, initial.value, copy);
    const saved = await service.update(revision, async state => {
      await service.requireEditingWorkspace(state.config);
      await importedVideo(service.directory, row);
      const match = matchingLocalVideo(state.items, copy.sha256, state.config.accountId);
      if (match && match.id === repairId) {
        match.sourcePath = row.sourcePath;
        match.sourceMtime = row.sourceMtime;
        (match.localImport.repairs ??= []).push({ requestId, fileName: name, at: row.createdAt });
        appendLog(state, match.id, '已用相同视频恢复「' + match.title + '」的本机副本，原文案和审批状态不变。');
        return { added: false, repaired: true, id: match.id };
      }
      if (match) return { added: false, id: match.id, archived: !!match.queueArchivedAt };
      state.items.push(row);
      appendLog(state, row.id, '已导入「' + row.title + '」，仅保存在本机，尚未批准排期。');
      return { added: true, id: row.id };
    });
    committed = saved.result.added || saved.result.repaired;
    // Hand the next file the revision we actually committed, never one read
    // after another tab has already changed the account or queue.
    if (receiptOnly) return {
      receiptOnly: true, revision: saved.revision, result: saved.result,
      ...(committed ? { item: saved.value.items.find(item => item.id === saved.result.id) } : {})
    };
    return saved.result;
  } finally {
    // Lock cleanup can report failure after the atomic write committed.
    // If the ledger cannot be read, preserve the copy for recovery.
    if (!committed) {
      const saved = await service.store.read().catch(() => null);
      if (saved && !saved.value.items.some(row => row.sourcePath === copy.path) &&
          await localVideoDirectory(service.directory).catch(() => null) === folder)
        await unlink(copy.path).catch(() => console.warn('未能清理本次导入的临时副本。'));
    }
  }
}
