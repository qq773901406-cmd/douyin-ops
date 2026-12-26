import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rmdir, stat } from 'node:fs/promises';
import { basename, extname, join, relative } from 'node:path';
import { isInside } from '../lib/fs-utils.mjs';
import { activeQueueCount, activeQueueLimit, queueTitle } from '../shared/automation-model.mjs';

export const videoExtensions = new Set(['.mp4', '.mov', '.webm']);
export const maxVideoBytes = 4 * 1024 ** 3;
const order = new Intl.Collator('zh-CN', { numeric: true });
const invalid = message => Object.assign(new Error(message), { status: 400 });
const draftDirectory = '.doufeng-drafts';

export function checkInbox(folder, queueDir) {
  if (isInside(queueDir, folder) || folder.startsWith('\\\\') || basename(folder).toLowerCase() === draftDirectory)
    throw invalid('请选择本机原始视频文件夹，不能扫描发布队列或工作台草稿的副本。');
}

// Drafts carry a declaration and source record. Keep their copies below the
// one-level scanner, even while copying or recovering from an interrupted import.
export async function draftInbox(path, queueDir) {
  const folder = await realpath(path);
  checkInbox(folder, queueDir);
  const target = join(folder, draftDirectory);
  let created = false;
  try { await mkdir(target); created = true; } catch (problem) {
    if (problem.code !== 'EEXIST') throw invalid('无法创建工作台草稿目录，请检查文件夹权限。');
  }
  const directory = await lstat(target);
  if (!directory.isDirectory() || relative(target, await realpath(target)) !== '')
    throw invalid('草稿目录不是本机原始目录，请检查文件夹。');
  return {
    folder: target,
    async removeIfUnused() {
      if (!created) return;
      // Never remove an existing or replaced directory. rmdir is deliberately
      // non-recursive so that another in-flight draft cannot be deleted.
      try {
        const current = await lstat(target);
        if (current.isDirectory() && current.dev === directory.dev && current.ino === directory.ino &&
            relative(target, await realpath(target)) === '') await rmdir(target);
      } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code))
          console.warn('未能清理新建的空草稿目录。', error.code);
      }
    }
  };
}

async function inspectFile(folder, fileName) {
  const skip = reason => ({ skipped: { fileName, reason } });
  try {
    const sourcePath = await realpath(join(folder, fileName));
    if (!isInside(folder, sourcePath)) return skip('文件已移出所选目录');
    const info = await stat(sourcePath);
    if (!info.isFile()) return skip('文件类型已变化');
    if (!info.size) return skip('空文件，请等复制或导出完成');
    if (info.size > maxVideoBytes) return skip('超过 4 GB，请压缩或拆分');
    return { file: { sourcePath, fileName, sourceSize: info.size, sourceMtime: info.mtimeMs } };
  } catch (error) {
    if (error.code === 'ENOENT') return skip('扫描时文件已移动');
    if (['EACCES', 'EPERM', 'EBUSY'].includes(error.code)) return skip('文件被占用或没有读取权限');
    throw error;
  }
}

// Only read directory entries and metadata here. A large video is hashed
// when opened for review, never as a side effect of listing the folder.
export async function scanVideoFolder(path, queueDir) {
  let entries, folder;
  try {
    folder = await realpath(path);
    checkInbox(folder, queueDir);
    entries = await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (error.status) throw error;
    throw invalid('视频文件夹无法读取，请核对路径、磁盘连接和访问权限。');
  }
  const names = entries.filter(e => e.isFile() && videoExtensions.has(extname(e.name).toLowerCase()))
    .map(e => e.name).sort(order.compare);
  if (names.length > 500) throw invalid('文件夹视频超过 500 个，请分成较小的目录。');
  const files = [], skipped = [];
  for (let i = 0; i < names.length; i += 12) {
    const batch = await Promise.all(names.slice(i, i + 12).map(name => inspectFile(folder, name)));
    for (const entry of batch) {
      if (entry.skipped) skipped.push(entry.skipped);
      else files.push(entry.file);
    }
  }
  return { files, found: names.length, skipped };
}

const version = item => JSON.stringify([item.sourcePath, item.sourceSize, item.sourceMtime]);

export function addScannedVideos(state, { files, found, skipped: unreadable }) {
  const known = new Set(state.items.map(version)), newIds = [];
  const archived = new Set(state.items.filter(item => item.queueArchivedAt).map(version));
  let alreadyArchived = 0;
  // Legacy imports may still sit directly in the selected folder. Replacing
  // their bytes must not produce a new entry with its declaration stripped.
  const managed = new Set(state.items.filter(item => Object.hasOwn(item, 'sourceDraftId') ||
    item.contentDeclaration || item.aiGenerated).map(item => item.sourcePath));
  const added = [], skipped = [...unreadable];
  for (const file of files) {
    const key = version(file);
    if (known.has(key)) { if (archived.has(key)) alreadyArchived++; continue; }
    if (managed.has(file.sourcePath)) {
      skipped.push({ fileName: file.fileName, reason: '带声明或关联草稿的副本已变化，请先核对原稿' });
      continue;
    }
    known.add(key);
    const title = queueTitle(basename(file.fileName, extname(file.fileName)));
    const id = randomUUID();
    newIds.push(id);
    added.push({ id, ...file, title, caption: '', status: 'pending', scheduledAt: '', approval: null,
      createdAt: new Date().toISOString(), message: '' });
  }
  const available = Math.max(0, activeQueueLimit - activeQueueCount(state.items));
  if (added.length > available)
    throw invalid(`队列将超过 ${activeQueueLimit} 条，还能放入 ${available} 条。请先归档至少 ${added.length - available} 条或减少本次扫描的文件。未写入任何新视频。`);
  state.items.push(...added);
  return { found, added: added.length, newIds, existing: found - added.length - skipped.length,
    ...(alreadyArchived ? { alreadyArchived } : {}), skipped };
}
