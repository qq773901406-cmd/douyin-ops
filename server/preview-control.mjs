import { lstat, realpath, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const indexError = '无法确认本机即梦索引对应的原任务，请先检查索引。已保留原预览，未从 Wan 续作。';
const jimengOwner = '这条预览已交给即梦补片。请在即梦进度中核对镜头，保留原 Wan 回执，不从这里重试或放弃。';

// Only the owner ID is needed for this check. Never scan for the most recent
// workflow or hash the original footage on an ordinary dashboard poll.
export async function previewOwner(runtimeDir) {
  const folder = join(runtimeDir, 'jimeng-workflow'), path = join(folder, 'index.json');
  try {
    let entry;
    try { entry = await lstat(path, { bigint: true }); }
    catch (error) {
      if (error.code === 'ENOENT') return () => '';
      throw error;
    }
    const [root, actual] = await Promise.all([realpath(runtimeDir), realpath(path)]);
    if (!entry.isFile() || !entry.size || entry.size > 1048576n ||
        actual !== join(root, 'jimeng-workflow', 'index.json')) throw new Error();
    const raw = await readFile(path, 'utf8'), record = JSON.parse(raw.replace(/^\uFEFF/, ''));
    const [after, target] = await Promise.all([lstat(path, { bigint: true }), realpath(path)]);
    if (target !== actual || !after.isFile() || ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(field => after[field] !== entry[field]) ||
        record.version !== 1 || typeof record.activeRunId !== 'string' || !record.activeRunId.trim() ||
        record.activeRunId !== record.activeRunId.trim() || record.activeRunId.length > 200) throw new Error();
    return id => id === record.activeRunId ? jimengOwner : '';
  } catch {
    return () => indexError;
  }
}

export async function assertWanPreview(runtimeDir, id) {
  const issue = (await previewOwner(runtimeDir))(id);
  if (issue) throw Object.assign(new Error(issue), { status: 409 });
}

// Bind the exact action shown to the operator. A completed archive, a file
// download and a quota retry have different effects even on the same run.
export function previewApproval(result, id, { daily, workspace, queue }) {
  const { checkpoint, operation, completedShots, remainingShots } = result;
  if (result.canResume !== true || result.status !== 'ready' || result.runId !== id ||
      operation === 'quota-retry' && !Number.isFinite(Date.parse(result.retryNotBefore)) ||
      typeof checkpoint !== 'string' || !/^[a-f0-9]{64}$/.test(checkpoint) || !Number.isInteger(completedShots) || completedShots < 0 ||
      completedShots + remainingShots !== 4 || !Number.isInteger(remainingShots) || remainingShots < 0 ||
      (operation === 'project-completed' ? remainingShots !== 0 : !['recover', 'quota-retry'].includes(operation) || !remainingShots)) return undefined;
  return createHash('sha256').update(JSON.stringify([
    1, id, daily.revision, workspace.revision, queue.revision, checkpoint, operation, completedShots,
    remainingShots, result.originalTaskId, result.retryTaskId, result.retryNotBefore
  ])).digest('hex');
}

// The UI does not need raw media paths, session hashes, or provider responses.
export function previewSummary(result) {
  const { id, revision, status, operation, completedShots, remainingShots, retryNotBefore, resumeKey } = result;
  const canResume = !!resumeKey && status === 'ready' && result.canResume === true;
  return { id, revision, status, operation, completedShots, remainingShots, retryNotBefore, resumeKey, canResume,
    ...(!canResume && status !== 'quota_wait' ? { message: result.userMessage || '暂时无法核实原镜头的终态与本地凭据。请保留原记录，暂不续作。' } : {}) };
}

// A decision may wait for the daily ledger lock. Re-check the workspace and
// queue at that point, including deletion into the trash or a new approval.
export async function verifyPreviewDecision(service, original, { queue, workspace, release, generation, confirm }) {
  const [latestQueue, latestWorkspace] = await Promise.all([
    service.automation.store.read(), service.workspace.read(), release.verify(), assertWanPreview(service.runtimeDir, original.id)
  ]);
  if (latestQueue.revision !== queue.revision || latestWorkspace.revision !== workspace.revision)
    throw Object.assign(new Error('核实期间工作区或发布队列已变化，请刷新后重新核实。'), { status: 409 });
  await confirm?.();
  if (service.stopping || service.generation !== generation)
    throw Object.assign(new Error('生产服务已停止或重启，未更改原记录。'), { status: 409 });
}
