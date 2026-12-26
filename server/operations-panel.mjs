import { createHash } from 'node:crypto';
import { recoveredWanSource } from '../shared/desk-activity.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const summary = (value, limit) => typeof value !== 'string' ? '' :
  value.length <= limit ? value : value.slice(0, limit) + '…（完整内容见回执）';

// No inputs, raw observations, intermediate approvals or full provider responses
// on the polling path. A claim returned alongside a mutation uses the same shape.
export function operationRunSummary(run) {
  const { id, taskId, status, startedAt, finishedAt, output, error, progress } = run;
  return { id, taskId, status, startedAt, finishedAt,
    error: summary(error, 160),
    progress: progress?.message ? { message: summary(progress.message, 240) } : null,
    output: output ? { summary: summary(output.summary, 320),
      ...(typeof output.asset === 'string' && output.asset ? { asset: output.asset } : {}) } : null };
}

export function operationsPanel(snapshot, previous) {
  const { revision, scheduler, catalog, products, settingsRevision, bilibili } = snapshot;
  const choices = {
    ...(snapshot.legacy?.error ? { legacy: { error: summary(snapshot.legacy.error, 240) } } : {}),
    catalog, products, settingsRevision, settings: { wanDepsDir: snapshot.settings.wanDepsDir },
    drafts: snapshot.drafts.map(({ id, title, platform }) => ({ id, title, platform })),
    bilibili: { targets: (bilibili.targets || []).map(({ jobId, bvid, title }) => ({ jobId, bvid, title })),
      ...(bilibili.error ? { error: bilibili.error } : {}) }
  };
  // The runner revision covers the complete ledger. A changed draft, damaged
  // Bilibili receipt or a scheduler stop must invalidate an otherwise idle view.
  const panelRevision = digest([1, revision, scheduler, choices]);
  if (previous === panelRevision) return { unchanged: true, panelRevision };

  const attempted = new Set(), recovered = new Set(), completed = [], byId = new Map();
  for (const run of snapshot.runs) {
    attempted.add(run.taskId);
    byId.set(run.id, run);
    if (run.status !== 'completed') continue;
    completed.push(run.id);
    const original = recoveredWanSource(run);
    if (original) recovered.add(original);
  }
  const runs = [];
  const tasks = snapshot.tasks.map(task => {
    const { id, name, kind, enabled, readOnly, status, nextRunAt, idempotencyKey, lastRunId } = task;
    const run = byId.get(lastRunId);
    if (run) runs.push(operationRunSummary(run));
    return { id, name, kind, enabled, readOnly, status, nextRunAt, idempotencyKey, lastRunId,
      schedule: { type: task.schedule.type }, attempted: attempted.has(id),
      ...(kind === 'media.wanRecover' ? { input: { taskId: task.input.taskId } } : {}),
      recovered: kind === 'media.wan' ? recovered.has(id) : kind === 'media.wanRecover' && recovered.has(task.input.taskId) };
  });
  return { ...choices, revision, scheduler, tasks, runs, panelRevision, completionVersion: digest(completed) };
}

export function operationReceipt(snapshot, id) {
  const task = snapshot.tasks.find(item => item.id === id);
  if (!task) throw Object.assign(new Error('没有找到对应的任务，请刷新列表。'), { status: 404 });
  return { revision: snapshot.revision, task, runs: snapshot.runs.filter(run => run.taskId === id) };
}
