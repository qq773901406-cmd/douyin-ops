import { startScheduler, stopScheduler } from './scheduler-lifecycle.mjs';
import { PollCheckpoint } from './poll-checkpoint.mjs';
import { isDeepStrictEqual } from 'node:util';
import { captureRequestHash, captureSource } from '../workbuddy/connector/lib/capture-job.mjs';

const error = message => Object.assign(new Error(message), { status: 400, code: 'requires_action' });
const conflict = message => Object.assign(error(message), { status: 409 });
const prefix = 'legacy-job:';
const specKey = job => JSON.stringify([job.label, job.url, job.extractor, job.repeat, job.nextRunAt,
  job.enabled, job.runner, job.taskId, job.requestHash, job.status, job.syncError, job.lastResult?.runId]);
const needsPatch = (job, patch) => patch && Object.entries(patch).some(([key, value]) => !isDeepStrictEqual(job[key], value));

export function legacyJobSpec(job, binding = {}) {
  const source = captureSource(job);
  if (job.requestHash !== undefined && job.requestHash !== captureRequestHash(job.label, source))
    throw error('原回采请求与来源或首次时间不一致，本次未打开浏览器。');
  const at = new Date(source.nextRunAt);
  const beijing = new Date(at.getTime() + 8 * 3600000), time = beijing.toISOString().slice(11, 16);
  const schedule = job.repeat === 'once' ? { type: 'once', at: at.toISOString() } : { type: job.repeat, time, timezone: 'Asia/Shanghai', startAt: at.toISOString(), ...(job.repeat === 'weekly' ? { daysOfWeek: [beijing.getUTCDay()] } : {}) };
  const input = { url: source.url, extractor: source.extractor };
  for (const key of ['browserId', 'accountId']) if (typeof binding?.[key] === 'string' && binding[key]) input[key] = binding[key];
  return { name: String(job.label || '效果回采'), kind: 'content.capture', input, schedule, enabled: job.enabled === true, idempotencyKey: `${prefix}${job.id}` };
}

function sameDefinition(job, task) {
  // Use the immutable first slot, even after a one-shot has cleared its next
  // run. Older connectors may have saved a non-canonical URL or UTC offset.
  const nextRunAt = task.schedule.type === 'once' ? task.schedule.at : task.schedule.startAt;
  if (!nextRunAt) return false;
  try {
    const spec = legacyJobSpec({ ...job, nextRunAt });
    return spec.kind === task.kind && task.input.url === spec.input.url &&
      task.input.extractor === spec.input.extractor && isDeepStrictEqual(task.schedule, spec.schedule);
  } catch { return false; }
}

function verifySlot(job, task, run) {
  if (!job.enabled || !task.enabled) return;
  const { nextRunAt } = captureSource(job);
  if (task.nextRunAt === nextRunAt) return;
  // A finished run may already have advanced the runner's slot, before the
  // next bridge pass. Only its own unprojected receipt explains that drift.
  if (run && run.taskId === task.id && run.status !== 'running' && run.scheduledFor === nextRunAt &&
      job.lastResult?.runId !== run.id) return;
  throw error('原回采计划的执行时间与任务不一致，已停止同步，请核对原排期。');
}

function checkBinding(task, binding) {
  for (const name of ['accountId', 'browserId']) {
    if (task.input[name] && task.input[name] !== binding?.[name])
      throw conflict('回采计划与当前账号或浏览器绑定不一致，本次未打开浏览器。');
  }
}

// The jobs file can be changed by the connector between timer ticks. The
// runner's cached schedule is not enough to authorize opening a browser.
export async function verifyCapturePlan(store, task, binding) {
  const key = task?.idempotencyKey;
  if (!key?.startsWith(prefix)) return;
  const id = key.slice(prefix.length);
  let matches;
  try {
    const jobs = (await store.read()).value;
    matches = jobs.filter(job => job.id === id);
  } catch {
    throw error('无法读取原回采计划，本次未打开浏览器。请检查回采记录。');
  }
  const [job] = matches;
  if (matches.length !== 1 || !id || job.enabled !== true || job.syncError || !task.enabled || job.taskId && job.taskId !== task.id)
    throw error('原回采计划已移除、停用或归属不明，本次未打开浏览器。');
  if (!sameDefinition(job, task) || captureSource(job).nextRunAt !== task.nextRunAt)
    throw error('原回采计划的来源、频率或执行时间已变化，本次未打开浏览器。');
  checkBinding(task, binding);
}

/** Bridge old saved plans into the same durable runner. The idempotency key is
 * the primary mapping, so a crash before jobs.taskId is saved cannot duplicate
 * a task. Deletion cancels scheduling but preserves task/run evidence.
 */
export class LegacyJobBridge {
  constructor({ jobsStore, runner, getBinding = async () => ({}), pollIntervalMs = 3000 } = {}) {
    if (!jobsStore?.read || !jobsStore?.update || !runner?.snapshot || !runner?.create) throw new Error('旧任务桥接需要 jobsStore 和 TaskRunner。');
    this.jobsStore = jobsStore; this.runner = runner; this.getBinding = getBinding; this.pollIntervalMs = pollIntervalMs;
    this.timer = null; this.syncing = null; this.lastError = ''; this.stopping = false;
    this.idle = new PollCheckpoint();
  }
  async beforeCapture(task, binding) {
    if (!task?.idempotencyKey?.startsWith(prefix)) return;
    // A due timer may observe the changed runner before the plan rename.
    if (this.resuming === task.id) await this.syncing;
    if (this.stopping) throw conflict('回采同步正在停止，未打开浏览器。');
    await verifyCapturePlan(this.jobsStore, task, binding);
  }
  async resume(task, revision) {
    // An explicit resume is the only path that may re-enable an existing
    // paused plan. Serialize it with projection so an older disabled snapshot
    // cannot immediately cancel it. The runner still applies its own revision,
    // read-only, unknown-outcome and one-shot checks.
    while (this.syncing) await this.syncing;
    if (this.stopping || task.kind !== 'content.capture' || !task.idempotencyKey?.startsWith(prefix) ||
        task.enabled || !revision) throw conflict('请先刷新并核对原回采计划。');
    this.resuming = task.id;
    this.syncing = this.resumePlan(task, revision);
    try { return await this.syncing; }
    finally { this.resuming = ''; this.syncing = null; this.idle.clear(); }
  }
  async resumePlan(task, revision) {
    const id = task.idempotencyKey.slice(prefix.length);
    let changed;
    try {
      await this.jobsStore.update(async jobs => {
        const matches = jobs.filter(row => row.id === id);
        const [job] = matches;
        if (matches.length !== 1 || !id || job.taskId !== task.id || job.runner !== 'local' || job.syncError ||
            !sameDefinition(job, task)) throw conflict('原回采计划已删除或归属、来源发生变化，不能恢复。');
        checkBinding(task, await this.getBinding());
        if (this.stopping) throw conflict('同步正在停止，未恢复排期。');
        const state = await this.runner.resume(task.id, revision);
        changed = state.tasks.find(row => row.id === task.id);
        if (!changed?.enabled || !changed.nextRunAt || changed.idempotencyKey !== task.idempotencyKey)
          throw conflict('无法核实原任务的新排期。');
        Object.assign(job, { status: changed.status, enabled: true, nextRunAt: changed.nextRunAt });
      });
    } catch (problem) {
      // The saved plan is also checked at dispatch. When a write fails, pause
      // only our matching schedule; never undo an unrelated newer revision.
      if (changed?.enabled) {
        const current = await this.runner.snapshot();
        if (isDeepStrictEqual(current.tasks.find(row => row.id === task.id), changed))
          await this.runner.cancel(task.id, current.revision);
      }
      throw problem;
    }
  }
  async sync() {
    // A caller after POST/DELETE needs a pass that observes its own write,
    // rather than merely waiting for an older pass with a stale jobs snapshot.
    if (this.stopping) return { jobs: (await this.jobsStore.read()).value, scheduler: { running: false, error: this.lastError } };
    if (this.syncing) {
      // Writes completed during one pass all precede the next snapshot. They
      // can share that next pass without returning the in-flight stale data.
      if (!this.queued) {
        // A failed earlier read (or a rejected resume) says nothing about a
        // subsequent write. The queued caller gets one fresh pass either way.
        const follow = () => { this.queued = null; return this.sync(); };
        this.queued = this.syncing.then(follow, follow);
      }
      return this.queued;
    }
    this.syncing = this.performSync();
    try { return await this.syncing; }
    catch (problem) { this.lastError = String(problem.message || problem); throw problem; }
    finally { this.syncing = null; }
  }
  async performSync() {
    const jobs = (await this.jobsStore.read()).value;
    const stopped = () => ({ jobs, scheduler: { running: false, error: this.lastError } });
    if (this.stopping) return stopped();
    if (!Array.isArray(jobs)) throw error('旧回采任务账本不是数组，未修改原记录。');
    const state = await this.runner.snapshot();
    const activeIds = new Set(jobs.map(job => String(job.id))), patches = new Map();
    if (activeIds.size !== jobs.length) throw error('旧回采任务编号重复，未更改任务或回执。');
    const mapped = new Map(), project = new Map();
    const history = new Map(state.runs.map(run => [run.id, run]));
    for (const task of state.tasks.filter(task => task.idempotencyKey?.startsWith(prefix))) {
      if (this.stopping) return stopped();
      if (mapped.has(task.idempotencyKey)) throw error('旧回采任务对应多个执行记录，未同步。');
      mapped.set(task.idempotencyKey, task);
    }
    for (const task of mapped.values()) {
      if (this.stopping) return stopped();
      if (!activeIds.has(task.idempotencyKey.slice(prefix.length)) && (task.enabled || task.status === 'running')) await this.runner.cancel(task.id);
    }
    // An empty legacy ledger has no results to persist. Still reconcile removed tasks above.
    if (jobs.length === 0) {
      this.lastError = '';
      return { jobs, scheduler: { running: !!this.timer, error: '' } };
    }
    for (const job of jobs) {
      if (this.stopping) return stopped();
      const key = `${prefix}${job.id}`;
      let task = mapped.get(key);
      try {
        if (!job.id || typeof job.id !== 'string' || key.length > 200) throw error('旧回采任务缺少有效编号。');
        if (job.taskId && task?.id !== job.taskId || !task && job.runner === 'local' && job.lastResult?.runId) {
          throw error('原回采任务与执行记录不一致，未创建替代任务。请核对原回执。');
        }
        if (!task && job.enabled === true) {
          const spec = legacyJobSpec(job, await this.getBinding());
          if (this.stopping) return stopped();
          const current = (await this.jobsStore.read()).value.filter(row => row.id === job.id);
          if (this.stopping) return stopped();
          if (current.length !== 1 || specKey(current[0]) !== specKey(job)) continue;
          const created = await this.runner.create(spec);
          task = created.tasks.find(item => item.idempotencyKey === key);
        }
        if (!task) { patches.set(job.id, { runner: 'local', taskId: job.taskId || '', enabled: false }); continue; }
        if (job.enabled !== true && (task.enabled || task.status === 'running')) {
          const cancelled = await this.runner.cancel(task.id);
          task = cancelled.tasks.find(item => item.id === task.id);
        }
        if (job.lastResult?.runId && history.get(job.lastResult.runId)?.taskId !== task.id)
          throw error('原回采计划的回执不属于当前任务，请核对原记录。');
        if (!sameDefinition(job, task))
          throw error('原回采任务来源或排期已变更，原任务已暂停，请新建任务以保留原执行记录。');
        if (job.syncError && !job.enabled && !task.enabled) continue;
        verifySlot(job, task, history.get(task.lastRunId));
        project.set(job, task.id);
      } catch (problem) {
        if (task?.enabled || task?.status === 'running') await this.runner.cancel(task.id);
        const message = String(problem.message || problem).slice(0, 1500);
        patches.set(job.id, { runner: 'local', ...(!job.taskId && task ? { taskId: task.id } : {}), enabled: false,
          status: 'requires_action', syncError: message,
          ...(!job.lastResult?.runId ? { lastResult: { status: 'requires_action', error: message, output: null } } : {}) });
      }
    }
    if (this.stopping) return stopped();
    if (project.size) {
      // A task may have finished during reconciliation. Read one fresh,
      // consistent snapshot for the whole batch, not one per saved job.
      const current = await this.runner.snapshot();
      const tasks = new Map(current.tasks.map(task => [task.id, task]));
      const runs = new Map(current.runs.map(run => [run.id, run]));
      if (tasks.size !== current.tasks.length || runs.size !== current.runs.length) throw error('回采任务或执行记录存在重复编号。');
      for (const [job, id] of project) {
        const task = tasks.get(id);
        if (!task || task.idempotencyKey !== prefix + job.id || !sameDefinition(job, task)) continue;
        const run = runs.get(task.lastRunId);
        if (task.lastRunId && run?.taskId !== task.id) throw error('回采结果与原任务不一致，未写回。');
        const patch = { runner: 'local', taskId: task.id, nextRunAt: task.nextRunAt || '', enabled: task.enabled === true,
          status: task.status, ...(job.syncError ? { syncError: '' } : {}) };
        if (run && run.status !== 'running') patch.lastResult = { runId: run.id, status: run.status, startedAt: run.startedAt, finishedAt: run.finishedAt || '', output: run.output, error: run.error || '', requiresAction: run.requiresAction || null };
        patches.set(job.id, patch);
      }
    }
    if (this.stopping) return stopped();
    if (!jobs.some(job => needsPatch(job, patches.get(job.id)))) {
      this.lastError = '';
      return { jobs, scheduler: { running: !!this.timer, error: '' } };
    }
    const originals = new Map(jobs.map(job => [job.id, specKey(job)]));
    const saved = await this.jobsStore.update(current => {
      for (const job of current) {
        const patch = patches.get(job.id);
        if (!patch || specKey(job) !== originals.get(job.id)) continue;
        Object.assign(job, patch);
      }
    });
    this.lastError = '';
    return { jobs: saved.value, scheduler: { running: !!this.timer, error: this.lastError } };
  }
  async poll() {
    if (this.stopping || this.syncing) return;
    const check = await this.idle.check([this.jobsStore.path, this.runner.store?.path]);
    if (this.stopping || this.syncing || (check.value && !this.lastError)) return;
    await this.sync();
    if (!this.lastError && !this.stopping) await check.remember(true);
  }
  async start() {
    // An unavailable jobs ledger must not silently disable future local sync
    // or prevent unrelated tasks from starting. Dispatch validates it again.
    await startScheduler(this, { intervalMs: this.pollIntervalMs, initialize: async () => {
      try { await this.sync(); }
      catch (problem) { this.lastError = String(problem.message || problem); }
    },
      tick: () => this.poll(), onError: error => { this.lastError = String(error.message || error); } });
    return { running: !!this.timer, error: this.lastError };
  }
  async stop() { this.idle.clear(); stopScheduler(this); if (this.syncing) await this.syncing; }
}
