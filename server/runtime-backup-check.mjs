import { realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { decodeBytes, snapshotBytes } from '../workbuddy/connector/lib/snapshot-file.mjs';
import { changes, checkDirectory, inventory, localPath, readAndHash, sameFile, validEntry } from './runtime-backup-files.mjs';

const sha = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const validId = new RegExp('^\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z-' + uuid + '$');
const validRun = new RegExp('^' + uuid + '$');
const fault = (message, status = 409) => Object.assign(new Error(message), { status, backupCheck: true });
const count = number => Number.isSafeInteger(number) && number >= 0;

async function openBackup(run, expected) {
  const { input, output } = run;
  if (run.kind !== 'backup.full' || !run.readOnly || !['completed','requires_action'].includes(run.status)
      || !localPath(input?.backupDir) || !validId.test(output?.backupId) || !localPath(output?.directory)
      || !localPath(output.manifestPath) || !count(output.fileCount) || !count(output.totalBytes)) {
    throw fault('没有可供核对的完整备份回执。');
  }
  if (!sha(output.manifestSha256)) throw fault('旧版回执没有清单摘要，无法确认副本是否对应原备份。');
  if (expected !== output.manifestSha256) throw fault('回执摘要已变化，请重新打开任务详情。', 412);
  const parent = await realpath(input.backupDir);
  const directory = join(parent, output.backupId);
  const path = join(directory, 'manifest.json');
  if (!localPath(parent) || relative(directory, output.directory) || relative(path, output.manifestPath)) {
    throw fault('备份目录和原回执不一致，请检查存放位置。');
  }
  await checkDirectory(directory);
  const readManifest = async () => {
    await checkDirectory(directory);
    const snapshot = await snapshotBytes(path, 128 * 1024 * 1024);
    if (snapshot.revision !== output.manifestSha256) throw fault('备份清单与原回执不一致，已停止读取副本。');
    return snapshot;
  };
  const initial = await readManifest();
  const manifest = JSON.parse(decodeBytes(initial.raw));
  if (manifest.version !== 1 || manifest.id !== output.backupId || manifest.directory !== output.directory
      || !['completed','interrupted','requires_action'].includes(manifest.status)
      || !Array.isArray(manifest.files) || !Array.isArray(manifest.issues) || !Array.isArray(manifest.observedChanges)
      || manifest.fileCount !== manifest.files.length || manifest.fileCount !== output.fileCount
      || manifest.totalBytes !== output.totalBytes) throw fault('备份清单结构或数量与原回执不一致。');
  const unique = new Set();
  let total = 0;
  for (const file of manifest.files) {
    const key = process.platform === 'win32' ? file?.path?.toLowerCase() : file?.path;
    if (!validEntry(file?.path) || unique.has(key) || !sha(file.sha256) || !sha(file.sourceSha256) || !count(file.size))
      throw fault('清单包含异常路径、重复项或无效摘要。');
    unique.add(key);
    total += file.size;
  }
  if (total !== manifest.totalBytes) throw fault('清单的文件大小合计与回执不一致。');
  const originalStable = run.status === 'completed' && output.stable === true && manifest.status === 'completed'
    && !manifest.issues.length && !manifest.observedChanges.length
    && manifest.files.every(row => row.stable === true && row.sha256 === row.sourceSha256);
  return { manifest, originalStable, data: join(directory, 'data'), confirm: async () => {
    if ((await readManifest()).info.stamp !== initial.info.stamp || relative(parent, await realpath(input.backupDir)))
      throw fault('核对期间备份目录或清单有变化，请重新核对。');
  } };
}

// Never accept a file path from HTTP. Walk the real tree first, then match
// manifest names to its ordinary files. Do not consult current workspace data.
export async function verifyRuntimeBackup(run, expected, { signal, progress } = {}) {
  signal?.throwIfAborted();
  try {
    const { manifest, originalStable, data, confirm } = await openBackup(run, expected);
    const { fileCount, totalBytes } = manifest;
    const issues = [], added = new Set();
    let checkedFiles = 0, verifiedFiles = 0, bytesRead = 0, issueCount = 0;
    const issue = (path, code, message) => {
      const key = code + '\0' + path;
      if (added.has(key)) return;
      added.add(key); issueCount++;
      if (issues.length < 200) issues.push({ path, code, message });
    };
    const update = stage => progress?.({ stage, checkedFiles, fileCount, bytesRead, totalBytes });
    await update('listing');
    const first = await inventory(data, signal);
    const actual = new Map(first.files.map(row => [row.path, row]));
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    const onChunk = bytes => { bytesRead += bytes; return update('reading'); };
    for (const row of first.issues) issue(row.path, 'unsafe', row.message);
    for (const row of manifest.files) {
      signal?.throwIfAborted();
      const found = actual.get(row.path);
      actual.delete(row.path);
      if (!found) issue(row.path, 'missing', '缺失或无法按常规文件读取');
      else if (found.size !== row.size) issue(row.path, 'size', '文件大小与备份时不符');
      else {
        let result;
        try {
          result = await readAndHash(join(data, found.path), buffer, signal, { singleLink: true, onChunk });
        } catch (error) {
          signal?.throwIfAborted();
          issue(row.path, 'unreadable', '读取失败或正在被修改');
        }
        if (result) {
          if (!sameFile(found, result.info)) issue(row.path, 'changed', '核对期间被替换');
          else if (result.digest !== row.sha256) issue(row.path, 'digest', '文件内容与备份时不符');
          else verifiedFiles++;
        }
      }
      checkedFiles++;
      await update('reading');
    }
    for (const row of actual.values()) issue(row.path, 'extra', '副本目录中多出的文件');
    await update('finishing');
    const last = await inventory(data, signal);
    for (const row of last.issues) issue(row.path, 'unsafe', row.message);
    for (const row of changes(first.files, last.files)) issue(row.path, 'changed', '核对期间发生变化');
    await confirm();
    signal?.throwIfAborted();
    return {
      runId: run.id, backupId: manifest.id, manifestSha256: expected, checkedAt: new Date().toISOString(),
      status: originalStable && !issueCount && verifiedFiles === fileCount ? 'verified' : 'requires_action',
      originalStable, fileCount, totalBytes, checkedFiles, verifiedFiles, bytesRead, issueCount, issues,
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (error.backupCheck) throw error;
    if (error.status === 413) throw fault('备份清单过大，无法在工作台内核对。');
    throw fault('无法打开原备份目录或清单，请检查磁盘是否连接、文件是否被移动。');
  }
}

export function createBackupCheckHandler(operations, sendJson) {
  let active = false;
  return async function backupCheck(req, res, url) {
    if (req.method !== 'GET' || req.headers['sec-fetch-site'] !== 'same-origin' || req.headers['x-doufeng-backup-check'] !== '1')
      return sendJson(res, 403, { ok: false, message: '请从本机任务详情核对备份。' });
    const id = url.searchParams.get('run'), expected = req.headers['if-match'];
    if (url.searchParams.size !== 1 || !validRun.test(id) || !sha(expected))
      return sendJson(res, 400, { ok: false, message: '请选择带有清单摘要的备份回执。' });
    if (active) return sendJson(res, 409, { ok: false, message: '已有备份正在核对，请稍后再试。' });
    active = true;
    const controller = new AbortController();
    const stop = () => controller.abort();
    res.once('close', stop);
    let last = -Infinity, stage;
    const write = value => {
      if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.write(JSON.stringify(value) + '\n');
    };
    try {
      const { runs } = await operations.runner.snapshot();
      const matches = runs.filter(row => row.id === id && row.kind === 'backup.full');
      if (matches.length !== 1) throw fault('未找到唯一对应的备份回执。', 404);
      const result = await verifyRuntimeBackup(matches[0], expected, { signal: controller.signal, progress(p) {
        controller.signal.throwIfAborted();
        const now = performance.now();
        if (p.stage === stage && now - last < 250) return;
        last = now; stage = p.stage;
        write({ type: 'progress', ...p });
      } });
      write({ type: 'result', result });
      res.end();
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error.backupCheck ? error.message : '暂时无法核对，请重新打开任务详情。';
      if (res.headersSent) { write({ type: 'error', message }); res.end(); }
      else sendJson(res, error.backupCheck ? error.status : 500, { ok: false, message });
    } finally {
      active = false;
      res.off('close', stop);
    }
  };
}
