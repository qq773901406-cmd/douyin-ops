import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createOwnerFile } from '../workbuddy/connector/lib/owner-file.mjs';
import { nextTaskRunAt } from '../shared/task-schedule.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const statuses = new Set(['completed', 'failed', 'requires_action', 'unknown', 'cancelled', 'interrupted']);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const pathFor = (directory, id) => join(directory, 'result-' + id + '.json');
const mismatch = () => Object.assign(new Error('完成回执与执行意图不匹配，已保留原记录。'), { status: 409 });

// Exclude mutable progress and cancellation flags. A cancellation can stop
// the next period, but must never erase an already returned external result.
function claim(task, run) {
  return hash([task.id, task.kind, task.input, task.schedule, task.readOnly, task.lastRunId,
    run.id, run.taskId, run.kind, run.trigger, run.intentAt, run.startedAt, run.scheduledFor, run.readOnly, run.input]);
}

export function buildTaskResult(task, run, outcome) {
  const data = { version: 1, runId: run.id, taskId: task.id, claim: claim(task, run), outcome };
  return { data, sha256: hash(data) };
}

function validate(receipt, task, run) {
  const { data, sha256 } = receipt || {};
  const result = data?.outcome;
  if (!uuid.test(run.id) || data?.version !== 1 || data.runId !== run.id || data.taskId !== task.id ||
      data.claim !== claim(task, run) || sha256 !== hash(data) || !statuses.has(result?.status) ||
      typeof result.finishedAt !== 'string' || !Number.isFinite(Date.parse(result.finishedAt)) ||
      typeof result.error !== 'string' || typeof result.repeat !== 'boolean' ||
      !Object.hasOwn(result, 'output') || !Object.hasOwn(result, 'requiresAction') ||
      result.status === 'completed' && result.output == null) throw mismatch();
  return result;
}

// Write a complete, exclusive result before rewriting the potentially much
// larger task ledger. This file never describes a command to execute.
export async function stageTaskResult(directory, receipt) {
  if (!uuid.test(receipt.data.runId)) throw mismatch();
  await createOwnerFile(pathFor(directory, receipt.data.runId), receipt, { allowExclusiveWrite: true });
}

export async function readTaskResult(directory, task, run) {
  if (!uuid.test(run.id)) return null;
  const path = pathFor(directory, run.id);
  try {
    if (!(await lstat(path)).isFile()) throw mismatch();
    const receipt = JSON.parse(await readFile(path, 'utf8'));
    validate(receipt, task, run);
    return receipt;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function clearTaskResult(directory, receipt) {
  if (!uuid.test(receipt.data.runId)) throw mismatch();
  const path = pathFor(directory, receipt.data.runId);
  try {
    if (!(await lstat(path)).isFile() || await readFile(path, 'utf8') !== JSON.stringify(receipt)) throw mismatch();
    await unlink(path);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export function matchesCommittedResult(run, receipt) {
  return run?.id === receipt.data.runId && run.taskId === receipt.data.taskId && run.resultSha256 === receipt.sha256 &&
    ['status', 'finishedAt', 'output', 'error', 'requiresAction'].every(key => isDeepStrictEqual(run[key], receipt.data.outcome[key]));
}

// A crash after replacing the ledger but before unlinking the result needs
// cleanup only. Leave mismatches and unrecognized files for inspection.
export async function clearCommittedResults(directory, state) {
  const paths = new Set((await readdir(directory)).filter(name => /^result-[a-f0-9-]{36}\.json$/.test(name)));
  if (!paths.size) return;
  const tasks = new Map(state.tasks.map(task => [task.id, task]));
  for (const run of state.runs) {
    if (!run.resultSha256 || !paths.has('result-' + run.id + '.json')) continue;
    const task = tasks.get(run.taskId);
    if (task?.lastRunId !== run.id) continue;
    try {
      const receipt = await readTaskResult(directory, task, run);
      if (receipt && matchesCommittedResult(run, receipt)) await clearTaskResult(directory, receipt);
    } catch (error) {
      if (error.status !== 409 && !(error instanceof SyntaxError)) throw error;
    }
  }
}

export function commitTaskResult(task, run, receipt, { now, canRepeat, recovered = false }) {
  const result = validate(receipt, task, run);
  if (task.lastRunId !== run.id || task.status !== 'running' || run.status !== 'running') throw mismatch();
  const { status, finishedAt, output, error, requiresAction } = result;
  const repeat = canRepeat && result.repeat && status === 'completed' && task.enabled &&
    task.schedule.type !== 'once' && task.readOnly === true && run.readOnly === true;
  const nextRunAt = repeat ? nextTaskRunAt(task.schedule, Math.max(Date.parse(now), Date.parse(finishedAt))) : '';
  Object.assign(run, { status, finishedAt, output, error, requiresAction, resultSha256: receipt.sha256, ...(recovered ? { recoveredAt: now } : {}) });
  Object.assign(task, { status: repeat ? 'scheduled' : status, enabled: repeat, nextRunAt, updatedAt: now });
}
