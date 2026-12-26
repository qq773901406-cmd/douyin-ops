import { mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { isInside } from '../lib/fs-utils.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { digestBytes, snapshotBytes } from '../workbuddy/connector/lib/snapshot-file.mjs';
import { changes, checkDirectory, inventory, localPath, prepareParent, readAndHash, sameFile } from './runtime-backup-files.mjs';

const fault = message => Object.assign(new Error(message), { status: 400, code: 'requires_action', actionable: true });
const stamp = clock => new Date(typeof clock === 'function' ? clock() : clock.now()).toISOString();

async function canonicalDestination(path) {
  const tail = []; let ancestor = resolve(path);
  for (;;) {
    try { return resolve(await realpath(ancestor), ...tail.reverse()); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = dirname(ancestor); if (parent === ancestor) throw error;
      tail.push(basename(ancestor)); ancestor = parent;
    }
  }
}

/** Copies all ordinary runtime files, including media and publication ledgers.
 * This is a verified live copy, not a transactional snapshot: each file is
 * checked with SHA-256 and source metadata before/after copying. A final tree
 * scan reports observed concurrent writes. Writers are never frozen here.
 */
export async function createRuntimeBackup(runtimeDir, { backupDir, clock = () => new Date(), signal, reportProgress, beforeCopy } = {}) {
  if (!localPath(backupDir)) throw fault('请明确配置本机完整备份目录 backupDir。');
  const source = await realpath(resolve(runtimeDir));
  if (!(await stat(source)).isDirectory()) throw fault('runtime 来源不是目录。');
  const destinationRoot = await canonicalDestination(backupDir);
  if (!localPath(destinationRoot) || isInside(resolve(runtimeDir), resolve(backupDir)) || isInside(source, destinationRoot)) throw fault('完整备份目录必须位于 runtime 之外，防止递归复制。');
  await mkdir(destinationRoot, { recursive: true });
  const actualRoot = await realpath(destinationRoot);
  if (!localPath(actualRoot) || relative(destinationRoot, actualRoot) || isInside(source, actualRoot)) throw fault('完整备份目录实际指向 runtime 内部。');
  const startedAt = stamp(clock), backupId = `${startedAt.replaceAll(':', '-').replaceAll('.', '-')}-${randomUUID()}`;
  const directory = join(actualRoot, backupId), dataDir = join(directory, 'data');
  await mkdir(directory); await checkDirectory(directory);
  await mkdir(dataDir); await checkDirectory(dataDir);
  const manifest = { version: 1, id: backupId, source, directory, startedAt, finishedAt: '', status: 'running', consistency: '经逐文件哈希核对的在线副本；不是跨文件事务快照。复制期间未锁定生产写入，未包含复制结束后的新变化。', files: [], excluded: [], issues: [], observedChanges: [], fileCount: 0, totalBytes: 0 };
  const manifestPath = join(directory, 'manifest.json');
  // Incomplete backups remain explicitly incomplete after interruption.
  const initialRaw = JSON.stringify(manifest, null, 2);
  await writeFile(manifestPath, initialRaw, { flag: 'wx', flush: true });
  try {
    const initial = await inventory(source, signal, { source: true });
    const copied = [], buffers = [];
    // Keep large files sequential. Short, bounded batches amortize the cost
    // of syncing many tiny ledgers. Hooks retain their ordered semantics.
    const batchSize = beforeCopy || reportProgress ? 1 : 4;
    manifest.excluded = initial.excluded; manifest.issues = initial.issues;
    async function copyFile(entry, index, slot) {
      signal?.throwIfAborted();
      const buffer = buffers[slot] ??= Buffer.allocUnsafe(slot === 0 ? 1024 * 1024 : 512 * 1024);
      const origin = join(source, entry.path), target = join(dataDir, entry.path);
      if (beforeCopy) await beforeCopy({ source: origin, target, index });
      signal?.throwIfAborted();
      await prepareParent(dataDir, target);
      const { digest, info: before } = await readAndHash(origin, buffer, signal, { target });
      const copy = await readAndHash(target, buffer, signal, { singleLink: true });
      const { digest: sourceSha256, info: after } = await readAndHash(origin, buffer, signal);
      const stable = sameFile(before, after) && sameFile(entry, before) && copy.info.size === before.size
        && digest === copy.digest && digest === sourceSha256;
      return {
        target: { path: entry.path, ...copy.info },
        record: { path: entry.path, size: copy.info.size, sha256: copy.digest, sourceSha256, sourceBefore: before, sourceAfter: after, stable },
      };
    }
    for (let index = 0; index < initial.files.length;) {
      signal?.throwIfAborted();
      let end = index + 1;
      if (initial.files[index].size <= 512 * 1024) {
        while (end - index < batchSize && end < initial.files.length && initial.files[end].size <= 512 * 1024) end++;
      }
      const batch = initial.files.slice(index, end);
      const results = await Promise.allSettled(batch.map((file, slot) => copyFile(file, index + slot, slot)));
      let stopped;
      for (const [slot, result] of results.entries()) {
        const path = batch[slot].path;
        if (result.status === 'rejected') {
          const error = result.reason;
          manifest.issues.push({ path, message: `复制或校验失败：${error.message}` });
          if (['ENOSPC', 'EDQUOT'].includes(error.code)) stopped = new Error('备份目录的可用空间不足，已停止复制。');
        } else {
          const { target, record } = result.value;
          copied.push(target); manifest.files.push(record);
          manifest.fileCount++; manifest.totalBytes += record.size;
          if (!record.stable) manifest.issues.push({ path, message: '来源或副本在扫描、复制期间发生变化，已保留副本，请重新备份。' });
        }
      }
      signal?.throwIfAborted();
      if (stopped) throw stopped;
      index = end;
      if (reportProgress) await reportProgress({ stage: 'backup', completedFiles: index, totalFiles: initial.files.length, bytes: manifest.totalBytes });
    }
    const final = await inventory(source, signal, { source: true });
    const destination = await inventory(dataDir, signal);
    manifest.observedChanges = changes(initial.files, final.files);
    for (const change of changes(copied, destination.files)) {
      manifest.issues.push({ path: change.path, message: '备份副本目录在校验期间发生变化。' });
    }
    const known = new Set(manifest.issues.map(issue => JSON.stringify(issue)));
    for (const issue of [...final.issues, ...destination.issues]) {
      if (!known.has(JSON.stringify(issue))) manifest.issues.push(issue);
    }
    signal?.throwIfAborted();
    manifest.status = manifest.issues.length || manifest.observedChanges.length ? 'requires_action' : 'completed';
  } catch (error) { manifest.status = signal?.aborted ? 'interrupted' : 'requires_action'; manifest.issues.push({ path: '', message: String(error.message || error) }); }
  manifest.finishedAt = stamp(clock);
  const raw = JSON.stringify(manifest, null, 2), manifestSha256 = digestBytes(raw);
  await checkDirectory(directory);
  // Replace only this run's placeholder. A failed final write leaves the
  // previous, explicitly unfinished report intact.
  await new JsonStore(manifestPath).atomicWrite(manifestPath, raw, async () => {
    await checkDirectory(directory);
    const pending = await snapshotBytes(manifestPath, Buffer.byteLength(initialRaw));
    if (pending.revision !== digestBytes(initialRaw)) throw fault('备份清单在复制期间被修改，未覆盖。');
  });
  const saved = await snapshotBytes(manifestPath, Buffer.byteLength(raw));
  if (saved.revision !== manifestSha256) throw fault('保存后的备份清单校验失败。');
  const summary = manifest.status === 'completed' ? 'runtime 文件、媒体和账本已复制并校验；一致性边界见 manifest。' : '已保留备份及校验报告，但存在变化或未复制项，请查看 manifest 后重新安排备份。';
  return { status: manifest.status === 'completed' ? 'completed' : 'requires_action', output: { summary, backupId, directory, manifestPath, manifestSha256, fileCount: manifest.fileCount, totalBytes: manifest.totalBytes, consistency: manifest.consistency, stable: manifest.status === 'completed', issues: manifest.issues, observedChanges: manifest.observedChanges }, message: summary };
}

export function runtimeBackupHandler(runtimeDir, options = {}) {
  return {
    readOnly: true,
    validate(input) {
      if (!localPath(input?.backupDir)) throw fault('完整备份需要本机绝对路径 backupDir。');
      if (isInside(resolve(runtimeDir), resolve(input.backupDir))) throw fault('完整备份目录必须位于 runtime 之外。');
      return { backupDir: resolve(input.backupDir) };
    },
    // Durable task progress would mutate the very task ledger being copied.
    // Keep this handler's ledger unchanged until the backup result is saved.
    execute: (input, context) => createRuntimeBackup(runtimeDir, { ...options, ...input, signal: context.signal }),
  };
}
