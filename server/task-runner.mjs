import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { startScheduler, stopScheduler } from './scheduler-lifecycle.mjs';
import { PollCheckpoint } from './poll-checkpoint.mjs';
import { acquireTaskLease, releaseTaskLease, verifyTaskLease } from './task-lease.mjs';
import { buildTaskResult, clearCommittedResults, clearTaskResult, commitTaskResult, matchesCommittedResult, readTaskResult, stageTaskResult } from './task-result.mjs';
import { nextTaskRunAt, taskInstant, validateTaskSchedule } from '../shared/task-schedule.mjs';

export { nextTaskRunAt, validateTaskSchedule };

const fault = (message, status = 400) => Object.assign(new Error(message), { status });
const clone = value => structuredClone(value);
const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
const identifier = value => typeof value === 'string' && value.length > 0 && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
const runStatuses = new Set(['running', 'completed', 'failed', 'cancelled', 'interrupted', 'unknown', 'requires_action']);
const taskStatuses = new Set([...runStatuses, 'scheduled', 'paused']);
const livePid = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };

function stateShape(state) {
  if (!state || state.version !== 1 || !Array.isArray(state.tasks) || !Array.isArray(state.runs)) throw fault('任务账本格式无效，原文件保持不变。', 500);
  return state;
}

function validateExecutionState(state) {
  const invalid = reason => { throw fault('任务账本中' + reason + '，原文件保持不变。', 500); };
  // The runner joins receipts by ID. Fail before recovery or cancellation can
  // update the wrong row, even when the outer JSON document is well formed.
  const tasks = new Map(), keys = new Set(), runs = new Map(), active = new Set();
  for (const task of state.tasks) {
    if (!identifier(task?.id) || tasks.has(task.id)) invalid('任务编号缺失或重复');
    if (!identifier(task.kind) || !record(task.input) || !taskStatuses.has(task.status) || typeof task.enabled !== 'boolean' ||
        !['once', 'daily', 'weekly'].includes(task.schedule?.type)) invalid('任务字段无效');
    if (task.status === 'scheduled') {
      try {
        const schedule = validateTaskSchedule(task.schedule), next = taskInstant(task.nextRunAt);
        if (!task.enabled || (schedule.type === 'once' && schedule.at !== next)) invalid('排期时间或启用状态无效');
      } catch { invalid('排期时间或启用状态无效'); }
    }
    if (task.idempotencyKey !== undefined && task.idempotencyKey !== '') {
      if (!identifier(task.idempotencyKey) || task.idempotencyKey.length > 200 || keys.has(task.idempotencyKey)) invalid('幂等键无效或重复');
      keys.add(task.idempotencyKey);
    }
    tasks.set(task.id, task);
  }
  for (const run of state.runs) {
    if (!identifier(run?.id) || runs.has(run.id)) invalid('回执编号缺失或重复');
    const task = tasks.get(run.taskId);
    if (!task || (run.kind !== undefined && run.kind !== task.kind) || !runStatuses.has(run.status)) invalid('回执与原任务不匹配');
    if (run.status === 'running') {
      if (active.has(task.id) || task.status !== 'running' || (task.lastRunId && task.lastRunId !== run.id)) invalid('执行中回执与原任务不一致');
      active.add(task.id);
    }
    if (run.status === 'unknown' && task.status !== 'unknown') invalid('存在尚未核实的执行结果');
    runs.set(run.id, run);
  }
  for (const task of state.tasks) {
    if (task.lastRunId && runs.get(task.lastRunId)?.taskId !== task.id) invalid('最后一次回执指向其他任务或不存在');
    if (task.status === 'running' && !active.has(task.id)) invalid('执行中的任务缺少对应回执');
  }
  return state;
}

export class TaskRunner {
  constructor(runtimeDir, { handlers = {}, clock = () => new Date(), pollIntervalMs = 15000, pidAlive = livePid } = {}) {
    this.directory = join(resolve(runtimeDir), 'tasks');
    this.store = new JsonStore(join(this.directory, 'state.json'), { version: 1, tasks: [], runs: [], updatedAt: '' }, stateShape);
    this.leasePath = join(this.directory, 'runner.lease');
    this.handlers = new Map(Object.entries(handlers));
    this.clock = clock; this.pollIntervalMs = pollIntervalMs; this.pidAlive = pidAlive;
    this.owner = randomUUID(); this.timer = null; this.busy = false; this.initialized = false; this.stopping = false; this.lastError = ''; this.active = null;
    this.generation = 0; this.closing = null;
    this.idleSchedule = new PollCheckpoint();
  }
  now() { return new Date(typeof this.clock === 'function' ? this.clock() : this.clock.now()).toISOString(); }
  // The recovery guard also reads the raw store, including older status-only
  // records. It checks for activity but never interprets them as runnable jobs.
  async readState() {
    const state = await this.store.read();
    validateExecutionState(state.value);
    return state;
  }
  changeState(change, revision) {
    const owner = this.owner;
    return this.store.update(async state => {
      // A waiter can outlive the process lease it started with. Even while
      // stopping, only the holder of this lease may write a final receipt.
      await verifyTaskLease(this.leasePath, owner);
      validateExecutionState(state);
      const result = await change(state);
      await verifyTaskLease(this.leasePath, owner);
      validateExecutionState(state);
      return result;
    }, revision);
  }
  handler(kind) {
    const handler = this.handlers.get(kind);
    if (!handler || typeof handler.execute !== 'function' || typeof handler.validate !== 'function') throw fault(`任务类型未配置或不可执行：${kind}`);
    return handler;
  }
  async validate(input) {
    const kind = String(input.kind || '');
    const handler = this.handler(kind);
    if (!input.input || typeof input.input !== 'object' || Array.isArray(input.input)) throw fault('任务 input 必须为对象。');
    let value;
    try { value = JSON.parse(JSON.stringify(input.input)); } catch { throw fault('任务 input 必须能保存为 JSON。'); }
    if (JSON.stringify(value).length > 262144) throw fault('任务输入过大。');
    const checked = await handler.validate(clone(value));
    if (checked === false) throw fault('任务参数未通过校验。');
    if (checked && typeof checked === 'object') {
      try { value = JSON.parse(JSON.stringify(checked)); } catch { throw fault('校验后的任务输入必须能保存为 JSON。'); }
    }
    if (!record(value) || JSON.stringify(value).length > 262144) throw fault('校验后的任务输入无效或过大。');
    const schedule = validateTaskSchedule(input.schedule);
    if (schedule.type !== 'once' && handler.readOnly !== true) throw fault('周期任务仅允许没有外部写入副作用的处理器。');
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw fault('enabled 必须为布尔值。');
    const name = String(input.name || kind).trim().slice(0, 160);
    if (!name) throw fault('任务名称不能为空。');
    return { name, kind, input: value, schedule, enabled: input.enabled === true, readOnly: handler.readOnly === true };
  }
  async acquireLease() {
    await mkdir(this.directory, { recursive: true });
    const owner = randomUUID();
    await acquireTaskLease({ path: this.leasePath, storePath: this.store.path, owner, pidAlive: this.pidAlive, acquiredAt: this.now() });
    this.owner = owner;
  }
  async releaseLease() {
    await releaseTaskLease(this.leasePath, this.owner);
  }
  async assertLease() {
    const generation = this.generation;
    const check = () => {
      if (this.stopping || this.closing || generation !== this.generation) throw fault('任务执行器已停止或正在收尾。', 409);
    };
    check();
    if (!this.initialized) await this.initialize();
    check();
    await verifyTaskLease(this.leasePath, this.owner);
    check();
    return check;
  }
  async recoverReceipts() {
    const generation = this.generation;
    const active = () => generation === this.generation && !this.stopping && !this.busy;
    const completed = [];
    await this.changeState(async state => {
      if (!active()) return;
      const tasks = new Map(state.tasks.map(task => [task.id, task]));
      for (const run of state.runs.filter(item => item.status === 'running')) {
        const task = tasks.get(run.taskId);
        let receipt, invalid = false;
        try { receipt = await readTaskResult(this.directory, task, run); }
        catch (error) {
          if (error.status !== 409 && !(error instanceof SyntaxError)) throw error;
          invalid = true;
        }
        if (!active()) return;
        if (receipt) {
          commitTaskResult(task, run, receipt, { now: this.now(), recovered: true,
            canRepeat: this.handlers.get(task.kind)?.readOnly === true });
          completed.push(receipt);
        } else {
          run.status = run.readOnly === true && task.readOnly !== false ? 'interrupted' : 'unknown';
          run.finishedAt = this.now();
          run.error = invalid ? '完成回执不完整或归属已变化，保留证据等待核实。' : '执行进程中断，原执行结果未确认；未自动重试。';
          Object.assign(task, { status: run.status, lastRunId: run.id, enabled: false, nextRunAt: '', updatedAt: run.finishedAt });
        }
        state.updatedAt = this.now();
      }
      if (!state.updatedAt) state.updatedAt = this.now();
    });
    for (const receipt of completed) await this.discardCommittedResult(receipt);
    return completed.length;
  }
  async discardCommittedResult(receipt) {
    try { await clearTaskResult(this.directory, receipt); }
    catch (error) { this.lastError = '主回执已保存，临时回执待清理。' + error.message; }
  }
  async initialize() {
    if (this.closing) throw fault('任务执行器正在收尾，请稍后再启动。', 409);
    if (this.initializing) return this.initializing;
    if (this.initialized) return this.snapshot();
    this.stopping = false;
    this.initializing = (async () => {
      await this.acquireLease();
      try {
        if (!this.stopping) await this.recoverReceipts();
        const snapshot = await this.snapshot();
        if (!this.stopping) {
          try { await clearCommittedResults(this.directory, snapshot); }
          catch (error) { this.lastError = '主回执已保存，临时回执待清理。' + error.message; }
        }
        this.initialized = true;
        return snapshot;
      } catch (error) { await this.releaseLease(); throw error; }
    })();
    try { return await this.initializing; } finally { this.initializing = null; }
  }
  schedulerStatus() {
    return { running: !!this.timer, busy: this.busy, error: this.lastError, checkSeconds: this.pollIntervalMs / 1000 };
  }
  async snapshot() {
    const state = await this.readState();
    return { ...state.value, revision: state.revision, kinds: [...this.handlers].map(([kind, handler]) => ({ kind, readOnly: handler.readOnly === true })), scheduler: this.schedulerStatus() };
  }
  async create(input, revision) {
    if (!record(input)) throw fault('任务必须是对象。');
    const idempotencyKey = input.idempotencyKey === undefined ? '' : input.idempotencyKey;
    if (idempotencyKey !== '' && (!identifier(idempotencyKey) || idempotencyKey.length > 200)) throw fault('幂等键须为不超过 200 字的有效字符串。');
    const check = await this.assertLease();
    const spec = await this.validate(input), now = this.now();
    check();
    await this.changeState(state => {
      check();
      const prior = idempotencyKey && state.tasks.find(task => task.idempotencyKey === idempotencyKey);
      if (prior) {
        if (prior.kind !== spec.kind || prior.readOnly !== spec.readOnly || !isDeepStrictEqual(prior.input, spec.input) || !isDeepStrictEqual(prior.schedule, spec.schedule)) throw fault('幂等键已用于不同的任务参数。', 409);
        return;
      }
      if (state.tasks.length >= 500) throw fault('任务数量已达到 500 个。');
      state.tasks.push({ id: randomUUID(), ...spec, idempotencyKey, status: spec.enabled ? 'scheduled' : 'paused', nextRunAt: spec.enabled ? (spec.schedule.startAt || nextTaskRunAt(spec.schedule, now)) : '', createdAt: now, updatedAt: now, lastRunId: '' }); state.updatedAt = now;
    }, revision);
    return this.snapshot();
  }
  async update(id, patch, revision) {
    const check = await this.assertLease();
    const current = await this.readState(), task = current.value.tasks.find(item => item.id === id);
    if (revision !== undefined && revision !== current.revision) throw fault('任务已更新，请刷新后重试。', 409);
    if (!task) throw fault('任务不存在。', 404);
    if (task.status === 'running') throw fault('执行中的任务不能修改，请先取消并等待结束。', 409);
    if (['unknown', 'interrupted'].includes(task.status)) throw fault('中断或结果未知的任务不能修改；请保留原记录并新建任务。', 409);
    if (current.value.runs.some(run => run.taskId === id) && task.schedule.type === 'once') throw fault('单次任务已经尝试执行，请保留原记录并新建任务。', 409);
    if (patch.kind !== undefined && patch.kind !== task.kind) throw fault('已保存任务不能更换处理器。');
    const spec = await this.validate({ ...task, ...patch, kind: task.kind });
    check();
    await this.changeState(state => {
      check();
      const target = state.tasks.find(item => item.id === id);
      Object.assign(target, spec, { status: spec.enabled ? 'scheduled' : 'paused', nextRunAt: spec.enabled ? nextTaskRunAt(spec.schedule, this.now()) : '', updatedAt: this.now() }); state.updatedAt = this.now();
    }, current.revision);
    return this.snapshot();
  }
  async cancel(id, revision) {
    const check = await this.assertLease();
    await this.changeState(state => {
      check();
      const task = state.tasks.find(item => item.id === id); if (!task) throw fault('任务不存在。', 404);
      task.enabled = false; task.nextRunAt = ''; task.cancelRequestedAt = this.now(); task.updatedAt = this.now();
      if (['scheduled', 'paused'].includes(task.status)) task.status = 'cancelled'; state.updatedAt = this.now();
    }, revision);
    if (this.active?.taskId === id) this.active.controller.abort(new Error('用户取消任务。'));
    return this.snapshot();
  }
  async resume(id, revision) {
    const state = await this.snapshot(), task = state.tasks.find(item => item.id === id);
    if (revision !== undefined && revision !== state.revision) throw fault('任务已更新，请刷新后重试。', 409);
    if (!task) throw fault('任务不存在。', 404);
    if (this.handler(task.kind).readOnly !== true || task.status === 'unknown') throw fault('只有确认没有外部写入的任务可以恢复。', 409);
    if (task.schedule.type === 'once' && state.runs.some(run => run.taskId === id)) throw fault('单次任务已经尝试执行，请新建任务，避免隐式重试。', 409);
    let currentRevision = state.revision;
    if (task.status === 'interrupted') {
      const check = await this.assertLease();
      const changed = await this.changeState(value => { check(); const target = value.tasks.find(item => item.id === id); target.status = 'paused'; target.updatedAt = this.now(); }, currentRevision);
      currentRevision = changed.revision;
    }
    return this.update(id, { enabled: true }, currentRevision);
  }
  async runNow(id) { return this.execute(id, 'manual'); }
  async enqueue(id, revision) { return this.execute(id, 'manual', { wait: false, revision }); }
  async execute(id, trigger, { wait = true, revision } = {}) {
    const check = await this.assertLease();
    check();
    if (this.busy || this.stopping) throw fault('任务执行器忙碌或正在停止。', 409);
    this.busy = true;
    const controller = new AbortController(), runId = randomUUID();
    this.active = { taskId: id, controller, runId };
    let task, receipt;
    let claimSucceeded, claimFailed, acknowledged = false;
    const claimed = new Promise((resolve, reject) => { claimSucceeded = resolve; claimFailed = reject; });
    // runNow waits on the final result; enqueue waits on the durable claim.
    // Install a rejection observer for the unused side of either mode.
    claimed.catch(() => {});
    const work = (async () => {
      await this.changeState(state => {
        check();
        task = state.tasks.find(item => item.id === id); if (!task) throw fault('任务不存在。', 404);
        if (trigger === 'scheduler' && (task.status !== 'scheduled' || !task.enabled || !task.nextRunAt || Date.parse(task.nextRunAt) > Date.parse(this.now()))) throw fault('任务尚未到期或已暂停。', 409);
        if (['running', 'unknown', 'interrupted', 'cancelled'].includes(task.status)) throw fault('当前任务状态禁止再次执行。', 409);
        if (task.schedule.type === 'once' && state.runs.some(run => run.taskId === id)) throw fault('单次任务已执行过，禁止重复提交。', 409);
        const handler = this.handlers.get(task.kind);
        // Durable intent precedes execute. A crash after this point is never
        // interpreted as success and never causes an automatic repeat.
        receipt = { id: runId, taskId: id, kind: task.kind, trigger, readOnly: handler?.readOnly === true, status: 'running', intentAt: this.now(), startedAt: this.now(), scheduledFor: task.nextRunAt || '', input: clone(task.input), output: null, error: '', progress: null };
        state.runs.push(receipt); task.status = 'running'; task.lastRunId = runId; task.updatedAt = this.now(); state.updatedAt = this.now(); task = clone(task);
      }, revision);
      acknowledged = true;
      claimSucceeded(clone(receipt));
      const currentClaim = state => {
        const target = state.tasks.find(item => item.id === id), run = state.runs.find(item => item.id === runId);
        if (target?.status !== 'running' || target.lastRunId !== runId || run?.status !== 'running' ||
            run.taskId !== id || run.kind !== task.kind || run.intentAt !== receipt.intentAt)
          throw fault('执行回执已变化，已停止更新原任务。', 409);
        return { target, run };
      };
      let result, status, problem = '', beganExecution = false, acceptingProgress = false;
      try {
        const handler = this.handler(task.kind);
        const execute = handler.execute;
        if (this.stopping || controller.signal.aborted) throw Object.assign(new Error('任务已取消或执行器正在停止。'), { code: 'cancelled' });
        if ((handler.readOnly === true) !== task.readOnly || task.schedule.type !== 'once' && handler.readOnly !== true) throw Object.assign(new Error('任务处理器的执行权限已变化，请重新检查并新建任务。'), { code: 'requires_action' });
        if (await handler.validate(clone(task.input)) === false) throw new Error('任务参数未通过校验。');
        // Validation may wait for a device or network service. Recheck the
        // persisted claim and lease before any handler can perform side effects.
        const { target, run } = currentClaim((await this.readState()).value);
        if (!isDeepStrictEqual(run.input, task.input) || !isDeepStrictEqual(target.input, task.input) ||
            target.readOnly !== task.readOnly || run.readOnly !== receipt.readOnly)
          throw fault('任务参数或执行权限已变化，未调用处理器。', 409);
        await verifyTaskLease(this.leasePath, this.owner);
        if (this.stopping || controller.signal.aborted) throw Object.assign(new Error('任务在校验期间已取消，未调用处理器。'), { code: 'cancelled' });
        if (handler !== this.handlers.get(task.kind) || execute !== handler.execute || (handler.readOnly === true) !== task.readOnly)
          throw fault('任务处理器的执行权限已变化，请重新检查并新建任务。', 409);
        beganExecution = true; acceptingProgress = true;
        result = await handler.execute(clone(task.input), { task: clone(task), runId, signal: controller.signal, reportProgress: async progress => {
          if (!acceptingProgress || this.active?.runId !== runId) return;
          await this.changeState(state => {
            if (!acceptingProgress || this.active?.runId !== runId) return;
            if (controller.signal.aborted) throw controller.signal.reason;
            const { run } = currentClaim(state);
            run.progress = clone(progress); state.updatedAt = this.now();
          });
        } });
        if (!record(result) || !['completed', 'requires_action', 'failed'].includes(result.status)) throw new Error('处理器未返回真实的完成状态和结果。');
        // Detach the exact JSON the ledger can preserve. Invalid return values
        // cannot leave a completed claim with a null or unserializable result.
        result = JSON.parse(JSON.stringify({ status: result.status, output: result.output,
          error: result.error, message: result.message, requiresAction: result.requiresAction }));
        if (result.status === 'completed' && result.output == null) throw new Error('处理器未返回可核对的 output。');
        status = result.status; problem = String(result.error || result.message || '');
      } catch (error) {
        result = null;
        if (error?.code === 'requires_action' || error?.actionable === true) status = 'requires_action';
        else if (['uncertain', 'unknown'].includes(error?.code)) status = 'unknown';
        else if (!beganExecution) status = controller.signal.aborted || error?.code === 'cancelled' ? 'cancelled' : 'requires_action';
        else if (error?.code === 'cancelled') status = receipt.readOnly ? 'cancelled' : 'unknown';
        else status = receipt.readOnly ? (controller.signal.aborted ? 'interrupted' : 'failed') : 'unknown';
        problem = String(error?.message || error);
      } finally { acceptingProgress = false; }
      await verifyTaskLease(this.leasePath, this.owner);
      const completion = buildTaskResult(task, receipt, { status, finishedAt: this.now(), output: result?.output ?? null,
        error: problem, requiresAction: result?.requiresAction ?? (status === 'requires_action' ? problem : null),
        repeat: status === 'completed' && task.enabled && task.schedule.type !== 'once' && !controller.signal.aborted });
      let staged = false;
      try { await stageTaskResult(this.directory, completion); staged = true; }
      catch (error) {
        // If only the extra local file is unwritable, still try the primary
        // ledger. Never replace a conflicting receipt or run the handler again.
        if (error.code === 'EEXIST') throw fault('此任务已有待核实的完成回执，未覆盖原文件。', 409);
      }
      try {
        await this.changeState(state => {
          const { target, run } = currentClaim(state);
          commitTaskResult(target, run, completion, { now: this.now(),
            canRepeat: !controller.signal.aborted && this.handlers.get(target.kind)?.readOnly === true });
          state.updatedAt = target.updatedAt; receipt = clone(run);
        });
      } catch (error) {
        // A failure can also occur after the rename, during lock cleanup.
        // Only accept a byte-bound result for this exact run.
        await verifyTaskLease(this.leasePath, this.owner);
        const stored = (await this.readState()).value.runs.find(row => row.id === runId);
        if (!matchesCommittedResult(stored, completion)) throw error;
        receipt = stored;
      }
      if (staged) await this.discardCommittedResult(completion);
      return receipt;
    })();
    this.inFlight = work.catch(error => { claimFailed(error); throw error; }).finally(() => { this.inFlight = null; this.active = null; this.busy = false; });
    if (!wait) {
      // A rejected manual request is delivered to its HTTP caller. Only a
      // failure after durable acknowledgement needs an asynchronous alert.
      this.inFlight.catch(error => { if (acknowledged) this.lastError = String(error.message || error); });
      return claimed;
    }
    return this.inFlight;
  }
  async tick() {
    if (this.busy || this.stopping) return null;
    const generation = this.generation;
    await this.assertLease();
    const check = this.timer && !this.lastError ? await this.idleSchedule.check([this.store.path]) : null;
    if (check && Date.parse(this.now()) < check.value) return null;
    const state = await this.snapshot();
    if (this.busy || this.stopping || this.generation !== generation) return null;
    // A write can fail after the handler has returned. Resolve the old intent
    // without dispatching another task in the same poll.
    if (state.runs.some(run => run.status === 'running')) {
      if (await this.recoverReceipts()) this.lastError = '';
      return null;
    }
    const now = Date.parse(this.now());
    let due, earliest = Infinity;
    for (const task of state.tasks) {
      if (!task.enabled || task.status !== 'scheduled') continue;
      const at = Date.parse(task.nextRunAt);
      if (at < earliest) { due = task; earliest = at; }
    }
    if (!due || earliest > now) {
      if (check) await check.remember(earliest);
      return null;
    }
    try { const result = await this.execute(due.id, 'scheduler'); this.lastError = ''; return result; }
    catch (error) { this.lastError = String(error.message || error); throw error; }
  }
  async start() {
    if (this.closing) throw fault('任务执行器正在收尾，请稍后再启动。', 409);
    await startScheduler(this, { intervalMs: this.pollIntervalMs, initialize: () => this.initialize(),
      tick: () => this.tick(), onError: error => { this.lastError = String(error.message || error); } });
    return this.snapshot();
  }
  async stop() {
    if (this.closing) return this.closing;
    this.idleSchedule.clear();
    stopScheduler(this);
    this.generation++;
    this.active?.controller.abort(new Error('任务执行器停止。'));
    this.closing = (async () => {
      if (this.initializing) await this.initializing.catch(() => {});
      if (this.inFlight) await this.inFlight.catch(() => {});
      if (this.initialized) await this.releaseLease();
      this.initialized = false;
    })();
    try { await this.closing; } finally { this.closing = null; }
  }
}
