import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { TaskRunner, nextTaskRunAt, validateTaskSchedule } from '../server/task-runner.mjs';

const once = { type: 'once', at: '2026-10-24T06:00:00+08:00' };
const base = { name: '可核对任务', kind: 'collect', input: { source: 'fixture' }, schedule: once, enabled: true };
const handler = execute => ({ readOnly: true, validate: value => value, execute: execute || (async () => ({ status: 'completed', output: { count: 3 } })) });
async function setup(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'task-runner-'));
  const runner = new TaskRunner(directory, { handlers: { collect: handler() }, clock: () => new Date('2026-10-23T22:00:00Z'), ...options });
  t.after(async () => { await runner.stop(); await rm(directory, { recursive: true, force: true }); });
  await runner.initialize(); return { runner, directory };
}

test('空闲定时检查复用下次到期时间，到点必须重新读取且更早的新任务立即生效', async t => {
  let now = '2026-10-23T20:00:00Z';
  const { runner } = await setup(t, { clock: () => new Date(now), pollIntervalMs: 600000 });
  await runner.start();
  const first = (await runner.create(base)).tasks[0];
  const snapshot = t.mock.method(runner, 'snapshot');
  assert.equal(await runner.tick(), null);
  assert.equal(await runner.tick(), null);
  assert.equal(snapshot.mock.callCount(), 1);
  const earlier = (await runner.create({ ...base, schedule: { type: 'once', at: now } })).tasks[1];
  assert.equal((await runner.tick()).taskId, earlier.id);
  assert.equal(await runner.tick(), null);
  now = '2026-10-23T21:59:59Z';
  assert.equal(await runner.tick(), null);
  now = '2026-10-23T22:00:00Z';
  assert.equal((await runner.tick()).taskId, first.id);
  assert.equal(await runner.tick(), null);
  assert.deepEqual((await runner.snapshot()).runs.map(row => row.taskId), [earlier.id, first.id]);
});

test('空闲检查期间篡改账本或丢失租约，拒绝执行并保留原文件', async t => {
  const { runner } = await setup(t, { pollIntervalMs: 600000 });
  await runner.start();
  await runner.tick();
  const raw = await readFile(runner.store.path);
  await writeFile(runner.store.path, '{broken');
  await assert.rejects(runner.tick(), /无法读取/);
  assert.equal(await readFile(runner.store.path, 'utf8'), '{broken');
  await writeFile(runner.store.path, raw); await runner.tick();
  const lease = await readFile(runner.leasePath);
  try {
    await writeFile(runner.leasePath, '{}');
    await assert.rejects(runner.tick(), { status: 409 });
  } finally { await writeFile(runner.leasePath, lease); }
});

test('单次执行先保存意图，实际结果留痕并自动停用，重启不会重放', async t => {
  let calls = 0;
  const { runner, directory } = await setup(t);
  runner.handlers.set('collect', handler(async (_, context) => {
    calls++;
    const state = JSON.parse(await readFile(join(directory, 'tasks', 'state.json'), 'utf8'));
    assert.equal(state.runs[0].status, 'running'); assert.ok(state.runs[0].intentAt);
    assert.equal(state.runs[0].id, context.runId);
    return { status: 'completed', output: { sourceItems: ['a', 'b'] } };
  }));
  const created = await runner.create(base), id = created.tasks[0].id;
  const result = await runner.tick(); assert.equal(result.trigger, 'scheduler'); assert.equal(result.status, 'completed');
  const state = await runner.snapshot(); assert.equal(state.tasks[0].enabled, false); assert.deepEqual(result.output, { sourceItems: ['a', 'b'] });
  await assert.rejects(runner.runNow(id), /单次任务已执行/);
  await assert.rejects(runner.resume(id), /单次任务已经尝试/);
  await runner.stop(); await runner.initialize(); assert.equal(await runner.tick(), null); assert.equal(calls, 1);
});

test('调度按跨时区的真实到期先后执行，同一时刻保持任务登记顺序', async t => {
  const { runner } = await setup(t);
  const add = (name, at) => runner.create({ ...base, name, schedule: { type: 'once', at } });
  await add('较晚', '2026-10-23T21:59:00Z');
  await add('较早', '2026-10-24T05:00:00+08:00');
  const { tasks } = await add('同一时刻', '2026-10-23T21:00:00Z');
  // Older ledgers can retain the original ISO offset instead of UTC.
  await runner.store.update(state => { state.tasks[1].nextRunAt = '2026-10-24T05:00:00+08:00'; });
  for (const index of [1, 2, 0]) assert.equal((await runner.tick()).taskId, tasks[index].id);
  assert.equal(await runner.tick(), null);
});

test('周期任务跳过过期时间槽，每次完成后计算未来时间；支持每周及时区', async t => {
  let now = '2026-10-23T01:00:00Z';
  const { runner } = await setup(t, { clock: () => new Date(now) });
  const created = await runner.create({ ...base, schedule: { type: 'daily', time: '10:00', timezone: 'Asia/Shanghai' } });
  assert.equal(created.tasks[0].nextRunAt, '2026-10-23T02:00:00.000Z');
  now = '2026-10-26T08:00:00Z'; await runner.tick();
  const state = await runner.snapshot(); assert.equal(state.tasks[0].nextRunAt, '2026-10-27T02:00:00.000Z'); assert.equal(state.runs.length, 1);
  assert.equal(nextTaskRunAt(validateTaskSchedule({ type: 'weekly', time: '06:00', daysOfWeek: [1], timezone: 'Asia/Shanghai' }), '2026-10-23T00:00:00Z'), '2026-10-25T22:00:00.000Z');
  assert.throws(() => validateTaskSchedule({ type: 'weekly', time: '06:00', daysOfWeek: [7] }), /daysOfWeek/);
  assert.throws(() => validateTaskSchedule({ type: 'once', at: '2026-10-24T06:00:00' }), /时区/);
});

test('排期拒绝不存在的日期、越界小时、隐式转字符串或丢失时区', () => {
  for (const at of ['2026-02-29T08:00Z', '2026-04-31T23:59:59+08:00', '2026-01-01T24:00:00Z',
    '2026-01-01', '2026-01-01T09:00+24:30', ['2026-06-01T00:00:00Z']]) {
    assert.throws(() => validateTaskSchedule({ type: 'once', at }), { status: 400 });
    assert.throws(() => validateTaskSchedule({ type: 'daily', time: '08:00', startAt: at }), { status: 400 });
  }
  for (const patch of [{ timezone: ['Asia/Shanghai'] }, { time: ['08:00'] }, { timezone: null },
    { timezone: '' }, { timezone: 'Unknown/Place' }, { type: 'weekly', daysOfWeek: Array(1) }]) {
    assert.throws(() => validateTaskSchedule({ type: 'daily', time: '08:00', ...patch }), { status: 400 });
  }
  assert.equal(validateTaskSchedule({ type: 'once', at: '2028-02-29T00:30+08:00' }).at, '2028-02-28T16:30:00.000Z');
});

test('跨时区跳过不存在的时刻，回拨日只用第一次出现的时刻', () => {
  const next = (timezone, time, after, extra) => nextTaskRunAt(validateTaskSchedule({ type: 'daily', timezone, time, ...extra }), after);
  assert.equal(next('America/New_York', '02:30', '2026-03-07T08:00Z'), '2026-03-09T06:30:00.000Z');
  assert.equal(next('America/New_York', '02:30', '2026-03-01T07:30Z', { type: 'weekly', daysOfWeek: [0] }), '2026-03-15T06:30:00.000Z');
  assert.equal(next('Europe/Berlin', '02:30', '2026-10-24T12:00Z'), '2026-10-25T00:30:00.000Z');
  assert.equal(next('Europe/Berlin', '02:30', '2026-10-25T00:30Z'), '2026-10-26T01:30:00.000Z');
  assert.equal(next('America/New_York', '01:30', '2026-11-01T05:45Z'), '2026-11-02T06:30:00.000Z');
  assert.equal(next('Australia/Lord_Howe', '01:45', '2026-04-04T12:00Z'), '2026-04-04T14:45:00.000Z');
  assert.equal(next('Asia/Kathmandu', '00:10', '2026-12-28T17:00Z'), '2026-12-28T18:25:00.000Z');
});

test('busy 互斥和进程 lease 拒绝并行执行者', async t => {
  let release, started;
  const entered = new Promise(resolve => { started = resolve; });
  const { runner, directory } = await setup(t, { handlers: { collect: handler(async () => { started(); await new Promise(resolve => { release = resolve; }); return { status: 'completed', output: 'ok' }; }) } });
  const id = (await runner.create(base)).tasks[0].id;
  const pending = runner.runNow(id); await entered;
  await assert.rejects(runner.runNow(id), /忙碌/);
  assert.equal(await runner.tick(), null);
  const other = new TaskRunner(directory, { handlers: { collect: handler() } });
  await assert.rejects(other.initialize(), /存活进程/);
  release(); await pending;
});

test('死进程留下的 running 只读任务标记 interrupted，外部写任务 unknown，并暂停', async t => {
  const { runner, directory } = await setup(t);
  const created = await runner.create(base); await runner.stop();
  const path = join(directory, 'tasks', 'state.json');
  const state = JSON.parse(await readFile(path, 'utf8'));
  state.tasks[0].status = 'running';
  state.tasks.push({ ...state.tasks[0], id: 'writer', kind: 'publish' });
  state.runs = [{ id: 'r1', taskId: created.tasks[0].id, status: 'running', readOnly: true }, { id: 'r2', taskId: 'writer', status: 'running', readOnly: false }];
  await writeFile(path, JSON.stringify(state)); await writeFile(join(directory, 'tasks', 'runner.lease'), JSON.stringify({ pid: 2147483647, owner: 'dead' }));
  await runner.initialize();
  const recovered = await runner.snapshot(); assert.deepEqual(recovered.runs.map(run => run.status), ['interrupted', 'unknown']);
  assert.ok(recovered.tasks.every(task => !task.enabled && !task.nextRunAt)); assert.equal(await runner.tick(), null);
});

test('申请执行权时断电留下的已退出进程标记可安全清理，新租约每次更换身份', async t => {
  const { runner } = await setup(t, { pidAlive: pid => pid !== 2147483647 });
  const prior = runner.owner;
  await runner.stop();
  const gate = join(runner.leasePath + '.recovery', 'owner');
  await mkdir(gate, { recursive: true });
  await writeFile(join(gate, '2147483647-' + randomUUID()), '');
  await runner.initialize();
  assert.notEqual(runner.owner, prior);
  await assert.rejects(readFile(gate), { code: 'ENOENT' });
  const lease = JSON.parse(await readFile(runner.leasePath, 'utf8'));
  assert.equal(lease.pid, process.pid);
  assert.equal(lease.owner, runner.owner);
  await assert.rejects(runner.acquireLease(), /存活进程/);
  assert.equal(JSON.parse(await readFile(runner.leasePath, 'utf8')).owner, lease.owner);
  await runner.assertLease();
});

test('存活或无法识别的恢复标记不会被抢占，旧版空锁也保留', async t => {
  const { runner } = await setup(t);
  await runner.stop();
  const gate = runner.leasePath + '.recovery';
  await writeFile(gate, '');
  await assert.rejects(runner.initialize(), { status: 409 });
  assert.equal(await readFile(gate, 'utf8'), '');
  await rm(gate);
  await mkdir(join(gate, 'owner'), { recursive: true });
  for (const name of [process.pid + '-' + randomUUID(), 'unknown-marker']) {
    const path = join(gate, 'owner', name);
    await writeFile(path, 'keep');
    await assert.rejects(runner.initialize(), { status: 409 });
    assert.equal(await readFile(path, 'utf8'), 'keep');
    await assert.rejects(readFile(runner.leasePath), { code: 'ENOENT' });
    await rm(path);
  }
  await runner.initialize();
});

test('非法 PID 或无身份的执行锁和写锁保留原文件，不作为退出进程处理', async t => {
  const { runner } = await setup(t, { pidAlive: () => false });
  await runner.stop();
  for (const [path, data] of [[runner.leasePath, { pid: -1, owner: 'bad' }], [runner.leasePath, { pid: 123 }], [runner.store.path + '.lock', { pid: 0 }]]) {
    const raw = JSON.stringify(data);
    await writeFile(path, raw);
    await assert.rejects(runner.initialize(), { status: 409 });
    assert.equal(await readFile(path, 'utf8'), raw);
    await rm(path);
  }
  await runner.initialize();
});

test('五个执行器抢同一份账本时仅一个取得执行权，释放后下一实例可用', async t => {
  const { runner, directory } = await setup(t);
  await runner.stop();
  const contenders = Array.from({ length: 5 }, () => new TaskRunner(directory));
  try {
    const results = await Promise.allSettled(contenders.map(item => item.initialize()));
    const winners = contenders.filter((_, index) => results[index].status === 'fulfilled');
    assert.equal(winners.length, 1);
    for (const result of results) if (result.status === 'rejected') assert.equal(result.reason.status, 409);
    await winners[0].assertLease();
  } finally { await Promise.all(contenders.map(item => item.stop())); }
  await runner.initialize();
  await runner.assertLease();
});

test('独立进程保存写入意图后突退，只保留一份 unknown 回执且禁止重放', async t => {
  const { runner, directory } = await setup(t);
  await runner.stop();
  const child = `
    const { TaskRunner } = await import(process.argv[1]);
    const writer = new TaskRunner(process.argv[2], {
      handlers: { fixture: { readOnly: false, validate: input => input, execute: async () => process.exit(17) } }
    });
    const state = await writer.create({ kind: 'fixture', input: {}, schedule: { type: 'once', at: '2026-10-23T22:00:00Z' } });
    await writer.runNow(state.tasks[0].id);
  `;
  const moduleUrl = new URL('../server/task-runner.mjs', import.meta.url).href;
  await assert.rejects(promisify(execFile)(process.execPath, ['--input-type=module', '-e', child, moduleUrl, directory],
    { windowsHide: true, timeout: 15000 }), { code: 17 });
  const before = await runner.snapshot();
  assert.equal(before.runs[0].status, 'running');
  const recovered = await runner.initialize();
  assert.equal(recovered.runs.length, 1);
  assert.equal(recovered.runs[0].id, before.runs[0].id);
  assert.equal(recovered.runs[0].status, 'unknown');
  assert.equal(recovered.tasks[0].enabled, false);
  assert.equal(await runner.tick(), null);
  await assert.rejects(runner.runNow(recovered.tasks[0].id), { status: 409 });
  assert.equal((await runner.snapshot()).runs.length, 1);
});

test('处理器完成后独立进程在主账本落盘前退出，仅恢复同一条真实回执并清理现场', async t => {
  const { runner, directory } = await setup(t);
  await runner.stop();
  const child = `
    const { TaskRunner } = await import(process.argv[1]);
    const writer = new TaskRunner(process.argv[2], {
      handlers: { fixture: { readOnly: false, validate: input => input, execute: async (_, { runId, reportProgress }) => {
        await reportProgress({ status: 'staged' });
        return { status: 'completed', output: { runId, count: 5 } };
      } } }
    });
    const state = await writer.create({ kind: 'fixture', input: {}, schedule: { type: 'once', at: '2026-10-23T22:00:00Z' } });
    const write = writer.store.atomicWrite.bind(writer.store);
    writer.store.atomicWrite = async (...args) => {
      if (args[0] === writer.store.path && JSON.parse(args[1]).runs[0]?.status === 'completed') process.exit(19);
      return write(...args);
    };
    await writer.runNow(state.tasks[0].id);
  `;
  const moduleUrl = new URL('../server/task-runner.mjs', import.meta.url).href;
  await assert.rejects(promisify(execFile)(process.execPath, ['--input-type=module', '-e', child, moduleUrl, directory],
    { windowsHide: true, timeout: 15000 }), { code: 19 });
  const before = await runner.snapshot(), run = before.runs[0];
  assert.equal(run.status, 'running');
  const path = join(runner.directory, 'result-' + run.id + '.json');
  const staged = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(staged.data.outcome.status, 'completed');
  runner.handlers.set('fixture', { ...handler(assert.fail), readOnly: false });
  const state = await runner.initialize();
  assert.equal(state.runs.length, 1); assert.equal(state.runs[0].status, 'completed');
  assert.equal(state.runs[0].finishedAt, staged.data.outcome.finishedAt);
  assert.deepEqual(state.runs[0].output, { runId: run.id, count: 5 });
  assert.ok(state.runs[0].recoveredAt); assert.equal(state.runs[0].progress.status, 'staged');
  assert.equal(state.tasks[0].enabled, false); assert.equal(await runner.tick(), null);
  await assert.rejects(runner.runNow(run.taskId), { status: 409 });
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  await runner.stop();
  const restarted = await runner.initialize();
  assert.equal(restarted.revision, state.revision);
});

test('主账本替换完成后才报错时核实已提交结果，重启只清理完全匹配的临时回执', async t => {
  const { runner } = await setup(t);
  const id = (await runner.create(base)).tasks[0].id;
  const write = runner.store.atomicWrite.bind(runner.store);
  let raw, path;
  runner.store.atomicWrite = async (...args) => {
    await write(...args);
    if (args[0] !== runner.store.path) return;
    const row = JSON.parse(args[1]).runs.at(-1);
    if (row?.status !== 'completed') return;
    path = join(runner.directory, 'result-' + row.id + '.json');
    raw = await readFile(path, 'utf8');
    throw new Error('SIMULATED late error after commit');
  };
  const result = await runner.runNow(id);
  runner.store.atomicWrite = write;
  assert.equal(result.status, 'completed');
  assert.equal(result.resultSha256, JSON.parse(raw).sha256);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  const state = await runner.snapshot();
  await runner.stop(); await writeFile(path, raw);
  assert.equal((await runner.initialize()).revision, state.revision);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  await runner.stop(); await writeFile(path, 'partial');
  assert.equal((await runner.initialize()).revision, state.revision);
  assert.equal(await readFile(path, 'utf8'), 'partial');
});

async function interruptFinalWrite(runner, id) {
  const write = runner.store.atomicWrite.bind(runner.store);
  runner.store.atomicWrite = async (...args) => {
    if (args[0] === runner.store.path && JSON.parse(args[1]).runs.at(-1)?.status === 'completed')
      throw new Error('SIMULATED final write failure');
    return write(...args);
  };
  try { await assert.rejects(runner.runNow(id), /final write failure/); }
  finally { runner.store.atomicWrite = write; }
  const { runs } = await runner.snapshot();
  assert.equal(runs.at(-1).status, 'running');
  return join(runner.directory, 'result-' + runs.at(-1).id + '.json');
}

test('主回执写入失败后本次轮询只补写结果，周期任务跳过错过的时刻，已取消的不恢复', async t => {
  for (const cancelled of [true, false]) await t.test(cancelled ? '取消排期' : '保留排期', async sub => {
    let now = '2026-10-23T22:00:00Z', calls = 0;
    const { runner } = await setup(sub, { clock: () => new Date(now), handlers: { collect: handler(async () => {
      calls++; return { status: 'completed', output: { count: calls } };
    }) } });
    const id = (await runner.create({ ...base, schedule: { type: 'daily', time: '06:00' } })).tasks[0].id;
    const staged = await interruptFinalWrite(runner, id);
    if (cancelled) await runner.cancel(id);
    now = '2026-10-27T05:05:05Z';
    assert.equal(await runner.tick(), null);
    const state = await runner.snapshot();
    assert.equal(state.runs[0].status, 'completed'); assert.deepEqual(state.runs[0].output, { count: 1 });
    assert.equal(state.tasks[0].enabled, !cancelled);
    assert.equal(state.tasks[0].nextRunAt, cancelled ? '' : '2026-10-27T22:00:00.000Z');
    assert.equal(await runner.tick(), null); assert.equal(calls, 1);
    await assert.rejects(readFile(staged), { code: 'ENOENT' });
  });
});

test('临时结果损坏或任务参数变化时保留证据，外部写入按未知处理且不重放', async t => {
  for (const type of ['partial', 'changed', 'input']) await t.test(type, async sub => {
    let calls = 0;
    const { runner } = await setup(sub, { handlers: { collect: { ...handler(async () => {
      calls++; return { status: 'completed', output: { id: 4 } };
    }), readOnly: false } } });
    const id = (await runner.create(base)).tasks[0].id;
    const staged = await interruptFinalWrite(runner, id);
    if (type === 'partial') await writeFile(staged, '{broken');
    if (type === 'changed') {
      const data = JSON.parse(await readFile(staged, 'utf8'));
      data.data.outcome.output.id = 5;
      await writeFile(staged, JSON.stringify(data));
    }
    if (type === 'input') await runner.store.update(state => { state.tasks[0].input.source = 'edited'; });
    const original = await readFile(staged, 'utf8');
    await runner.stop(); const state = await runner.initialize();
    assert.equal(state.runs[0].status, 'unknown'); assert.equal(state.runs[0].output, null);
    assert.equal(state.tasks[0].enabled, false);
    assert.equal(await readFile(staged, 'utf8'), original);
    assert.equal(await runner.tick(), null); assert.equal(calls, 1);
  });
});

test('处理器输出无法落为 JSON 时保留真实失败状态，避免卡在运行中', async t => {
  const { runner } = await setup(t);
  const circular = {}; circular.self = circular;
  for (const output of [null, undefined, 3n, circular, () => true]) {
    runner.handlers.set('collect', handler(async () => ({ status: 'completed', output })));
    const id = (await runner.create(base)).tasks.at(-1).id;
    const result = await runner.runNow(id);
    assert.equal(result.status, 'failed'); assert.equal(result.output, null);
  }
  assert.ok((await runner.snapshot()).tasks.every(task => task.status === 'failed' && !task.enabled));
});

test('缺配置、未知结果和无 output 不冒充完成，全部暂停', async t => {
  const { runner } = await setup(t);
  for (const [code, expected] of [['requires_action', 'requires_action'], ['uncertain', 'unknown'], ['cancelled', 'cancelled'], ['other', 'failed']]) {
    runner.handlers.set(code, handler(async () => { throw Object.assign(new Error('需要配置账户'), { code }); }));
    const state = await runner.create({ ...base, kind: code });
    const result = await runner.runNow(state.tasks.at(-1).id);
    assert.equal(result.status, expected); assert.match(result.error, /配置账户/);
  }
  runner.handlers.set('empty', handler(async () => ({ status: 'completed' })));
  const state = await runner.create({ ...base, kind: 'empty' }); assert.equal((await runner.runNow(state.tasks.at(-1).id)).status, 'failed');
  assert.ok((await runner.snapshot()).tasks.every(task => !task.enabled));
});

test('非只读任务不能周期排期，异常结果 unknown 不可恢复或再执行', async t => {
  const { runner } = await setup(t);
  runner.handlers.set('write', { ...handler(async () => { throw new Error('connection lost after intent'); }), readOnly: false });
  await assert.rejects(runner.create({ ...base, kind: 'write', schedule: { type: 'daily', time: '06:00' } }), /周期任务仅允许/);
  const state = await runner.create({ ...base, kind: 'write' }), id = state.tasks.at(-1).id;
  assert.equal((await runner.runNow(id)).status, 'unknown'); await assert.rejects(runner.resume(id), /只有确认/); await assert.rejects(runner.runNow(id), /禁止再次执行/);
});

test('幂等 create 不重复创建，CAS 防止用旧页面覆盖任务', async t => {
  const { runner } = await setup(t);
  const initial = await runner.snapshot();
  const state = await runner.create({ ...base, idempotencyKey: 'legacy:1' }, initial.revision);
  const repeated = await runner.create({ ...base, idempotencyKey: 'legacy:1' }); assert.equal(repeated.tasks.length, 1);
  await assert.rejects(runner.create({ ...base, input: { source: 'changed' }, idempotencyKey: 'legacy:1' }), /幂等键/);
  await assert.rejects(runner.update(state.tasks[0].id, { name: 'bad' }, initial.revision), /已更新/);
  await assert.rejects(runner.cancel(state.tasks[0].id, initial.revision), /已被其他页面/);
  await assert.rejects(runner.create({ ...base, kind: 'shell' }), /任务类型未配置/);
});

test('幂等键不截断、不隐式转换，同一组 JSON 参数顺序变化也只创建一次', async t => {
  const { runner } = await setup(t);
  const idempotencyKey = 'x'.repeat(200);
  const spec = { ...base, idempotencyKey, input: { source: 'local', data: { pages: [1, 2], max: 3 } } };
  const first = await runner.create(spec);
  const repeated = await runner.create({ ...spec, input: { data: { max: 3, pages: [1, 2] }, source: 'local' } });
  assert.equal(repeated.revision, first.revision);
  await assert.rejects(runner.create({ ...spec, input: { ...spec.input, data: { max: 3, pages: [2, 1] } } }), { status: 409 });
  for (const key of [idempotencyKey + 'a', 1, {}, ' task', 'task\n', null]) {
    await assert.rejects(runner.create({ ...spec, idempotencyKey: key }), { status: 400 });
  }
  assert.equal((await runner.snapshot()).revision, first.revision);
});

test('账本编号冲突、回执串单或缺失时不接管或覆盖原文件，修复后可再次启动', async t => {
  const { runner, directory } = await setup(t);
  await runner.create({ ...base, idempotencyKey: 'first' });
  await runner.create({ ...base, idempotencyKey: 'second' });
  await runner.tick();
  await runner.stop();
  const path = join(directory, 'tasks', 'state.json');
  const original = await readFile(path, 'utf8');
  for (const mutate of [
    state => { state.tasks[1].id = state.tasks[0].id; },
    state => { state.tasks[1].idempotencyKey = 'first'; },
    state => { state.tasks[1].lastRunId = state.runs[0].id; },
    state => { state.runs[0].taskId = 'missing'; },
    state => { state.runs.push({ ...state.runs[0] }); },
    state => { state.tasks[1].status = 'running'; },
    state => { state.tasks[1].nextRunAt = 'invalid'; },
    state => { state.tasks[1].nextRunAt = '2026-02-30T08:30Z'; },
    state => { state.tasks[1].schedule.at = '2026-10-26T06:00:00Z'; },
    state => { state.tasks[1].schedule = { type: 'daily', time: '25:11' }; },
    state => { state.runs[0].status = 'unknown'; },
  ]) {
    const state = JSON.parse(original);
    mutate(state);
    const raw = JSON.stringify(state);
    await writeFile(path, raw);
    await assert.rejects(runner.initialize(), /任务账本/);
    assert.equal(await readFile(path, 'utf8'), raw);
    await assert.rejects(readFile(runner.leasePath), { code: 'ENOENT' });
  }
  await writeFile(path, original);
  const restored = await runner.initialize();
  assert.equal(restored.tasks.length, 2);
  assert.equal(restored.runs.length, 1);
});

test('取消活动任务传递 abort 并保留回执，停止释放 lease', async t => {
  let entered; const started = new Promise(resolve => { entered = resolve; });
  const { runner, directory } = await setup(t, { handlers: { collect: handler(async (_, { signal }) => { entered(); await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })); }) } });
  const id = (await runner.create(base)).tasks[0].id;
  const running = runner.runNow(id); await started; await runner.cancel(id);
  assert.equal((await running).status, 'interrupted'); assert.equal((await runner.snapshot()).tasks[0].enabled, false);
  await runner.stop(); await assert.rejects(readFile(join(directory, 'tasks', 'runner.lease')), { code: 'ENOENT' });
});

test('停止发生在初始化中途时等待原锁释放，不重开定时器，后继进程可接管', async t => {
  const { runner, directory } = await setup(t);
  await runner.stop();
  let enter, finish;
  const entered = new Promise(resolve => { enter = resolve; });
  const hold = new Promise(resolve => { finish = resolve; });
  const acquire = runner.acquireLease.bind(runner);
  runner.acquireLease = async () => { await acquire(); enter(); await hold; };
  const startup = runner.start();
  await entered;
  const ending = runner.stop(), second = runner.stop();
  finish();
  await Promise.all([startup, ending, second]);
  assert.equal(runner.timer, null);
  assert.equal(runner.initialized, false);
  assert.equal(runner.stopping, true);
  await assert.rejects(readFile(runner.leasePath), { code: 'ENOENT' });
  await assert.rejects(runner.create(base), { status: 409 });
  const replacement = new TaskRunner(directory, { handlers: { collect: handler() } });
  try { await replacement.initialize(); } finally { await replacement.stop(); }
});

test('校验期间取消，任务保留取消回执且处理器从未执行', async t => {
  let enter, finish, calls = 0;
  const entered = new Promise(resolve => { enter = resolve; });
  const hold = new Promise(resolve => { finish = resolve; });
  const collect = handler(async () => { calls++; return { status: 'completed', output: {} }; });
  const { runner } = await setup(t, { handlers: { collect } });
  const id = (await runner.create(base)).tasks[0].id;
  collect.validate = async () => { enter(); await hold; return true; };
  const pending = runner.runNow(id);
  await entered;
  try { await runner.cancel(id); } finally { finish(); }
  assert.equal((await pending).status, 'cancelled');
  assert.equal(calls, 0);
  const state = await runner.snapshot();
  assert.equal(state.runs.length, 1);
  assert.equal(state.tasks[0].enabled, false);
  assert.equal(await runner.tick(), null);
});

test('长时间校验结束时已失去执行权，不调用处理器也不改写新执行器的回执', async t => {
  const { runner } = await setup(t);
  const id = (await runner.create(base)).tasks[0].id;
  const replacement = JSON.stringify({ owner: randomUUID(), pid: process.pid });
  let claimed, calls = 0;
  runner.handlers.set('collect', {
    readOnly: true,
    validate: async () => {
      claimed = await readFile(runner.store.path, 'utf8');
      await writeFile(runner.leasePath, replacement);
      return true;
    },
    execute: async () => { calls++; return { status: 'completed', output: {} }; }
  });
  await assert.rejects(runner.runNow(id), /执行权已变化/);
  assert.equal(calls, 0); assert.equal(runner.busy, false);
  assert.equal(await readFile(runner.store.path, 'utf8'), claimed);
  await runner.stop();
  assert.equal(await readFile(runner.leasePath, 'utf8'), replacement);
});

test('等待账本写锁期间更换执行器，旧的创建操作不能越过租约', async t => {
  const { runner } = await setup(t);
  const before = await readFile(runner.store.path, 'utf8');
  const update = runner.store.update.bind(runner.store);
  runner.store.update = async (...args) => {
    await writeFile(runner.leasePath, JSON.stringify({ owner: randomUUID(), pid: process.pid }));
    return update(...args);
  };
  await assert.rejects(runner.create(base), /执行权已变化/);
  assert.equal(await readFile(runner.store.path, 'utf8'), before);
});

test('校验期间替换处理器或权限，原任务停在执行前等待处理', async t => {
  const { runner } = await setup(t);
  const id = (await runner.create(base)).tasks[0].id;
  let calls = 0;
  const replaced = handler(async () => { calls++; return { status: 'completed', output: {} }; });
  replaced.validate = async () => { replaced.readOnly = false; return true; };
  runner.handlers.set('collect', replaced);
  const run = await runner.runNow(id);
  assert.equal(calls, 0); assert.equal(run.status, 'requires_action');
  assert.match(run.error, /权限已变化/);
});

test('迟到的进度不会写入已停止的执行器或覆盖完成回执', async t => {
  let notify;
  const { runner } = await setup(t, { handlers: { collect: handler(async (_input, { reportProgress }) => {
    notify = reportProgress; await notify({ message: '实际执行中' });
    return { status: 'completed', output: { count: 1 } };
  }) } });
  const id = (await runner.create(base)).tasks[0].id;
  const finished = await runner.runNow(id);
  assert.equal(finished.progress.message, '实际执行中');
  await runner.stop();
  const before = await readFile(runner.store.path, 'utf8');
  runner.store.update = async () => assert.fail('不应写入已停止的账本');
  await notify({ message: '延迟进度' });
  assert.equal(await readFile(runner.store.path, 'utf8'), before);
});

test('旧处理器结束前已有恢复回执，保留恢复记录不登记第二种结果', async t => {
  const { runner } = await setup(t);
  const id = (await runner.create(base)).tasks[0].id;
  runner.handlers.set('collect', handler(async () => {
    await runner.store.update(state => {
      Object.assign(state.tasks[0], { status: 'interrupted', enabled: false, nextRunAt: '' });
      Object.assign(state.runs[0], { status: 'interrupted', error: '模拟进程接管' });
    });
    return { status: 'completed', output: { count: 1 } };
  }));
  await assert.rejects(runner.runNow(id), /执行回执已变化/);
  const saved = await runner.snapshot();
  assert.equal(saved.runs.length, 1); assert.equal(saved.runs[0].error, '模拟进程接管');
  assert.equal(saved.tasks[0].status, 'interrupted'); assert.equal(saved.runs[0].output, null);
});

test('旧执行器校验中的创建请求不能在重启后写入新账本', async t => {
  let enter, finish;
  const entered = new Promise(resolve => { enter = resolve; });
  const hold = new Promise(resolve => { finish = resolve; });
  const collect = { ...handler(), validate: async input => { enter(); await hold; return input; } };
  const { runner } = await setup(t, { handlers: { collect } });
  const creating = runner.create(base);
  await entered;
  try { await runner.stop(); await runner.initialize(); } finally { finish(); }
  await assert.rejects(creating, { status: 409 });
  assert.deepEqual((await runner.snapshot()).tasks, []);
});

test('暂停任务不调度，恢复周期只读任务后正常运行', async t => {
  const { runner } = await setup(t);
  const state = await runner.create({ ...base, enabled: false, schedule: { type: 'daily', time: '07:00' } }), id = state.tasks[0].id;
  assert.equal(await runner.tick(), null); const resumed = await runner.resume(id); assert.equal(resumed.tasks[0].enabled, true);
  await runner.cancel(id); assert.equal((await runner.snapshot()).tasks[0].status, 'cancelled');
});

test('enqueue 只有认领落盘才返回，后台结果可轮询，旧 revision 不会偷偷排队', async t => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const { runner, directory } = await setup(t, { handlers: { collect: handler(async () => { await gate; return { status: 'completed', output: { finished: true } }; }) } });
  const before = await runner.snapshot(), state = await runner.create(base), id = state.tasks[0].id;
  await assert.rejects(runner.enqueue(id, before.revision), /已被其他页面/);
  assert.equal((await runner.snapshot()).runs.length, 0);
  const claim = await runner.enqueue(id, state.revision); assert.equal(claim.status, 'running');
  const disk = JSON.parse(await readFile(join(directory, 'tasks', 'state.json'), 'utf8')); assert.equal(disk.runs[0].id, claim.id); assert.equal(disk.runs[0].status, 'running');
  const finished = runner.inFlight; release(); await finished;
  assert.equal((await runner.snapshot()).runs[0].status, 'completed');
});

test('取消结果未知的周期只读任务不会清除 unknown 防重试保护', async t => {
  const { runner } = await setup(t, { handlers: { collect: handler(async () => { throw Object.assign(new Error('不可确定'), { code: 'uncertain' }); }) } });
  const state = await runner.create({ ...base, schedule: { type: 'daily', time: '07:00' } }), id = state.tasks[0].id;
  await runner.runNow(id); await runner.cancel(id);
  assert.equal((await runner.snapshot()).tasks[0].status, 'unknown');
  await assert.rejects(runner.resume(id), /只有确认/); await assert.rejects(runner.runNow(id), /禁止再次执行/);
});

test('已保存周期任务的 handler 权限改变或缺失时暂停，不执行新外部写处理器', async t => {
  const { runner } = await setup(t); let called = false;
  const first = await runner.create({ ...base, schedule: { type: 'daily', time: '07:00' } }), firstId = first.tasks[0].id;
  runner.handlers.set('collect', { ...handler(async () => { called = true; return { status: 'completed', output: {} }; }), readOnly: false });
  assert.equal((await runner.runNow(firstId)).status, 'requires_action'); assert.equal(called, false);
  runner.handlers.set('collect', handler()); const second = await runner.create(base), secondId = second.tasks.at(-1).id; runner.handlers.delete('collect');
  const receipt = await runner.runNow(secondId); assert.equal(receipt.status, 'requires_action'); assert.match(receipt.error, /未配置/);
  assert.ok((await runner.snapshot()).tasks.every(task => !task.enabled));
});

test('非只读 handler 在 execute 之前校验失败记为需处理，执行后未知仍保持 unknown', async t => {
  const { runner } = await setup(t); let valid = true, calls = 0;
  runner.handlers.set('local-work', { readOnly: false, validate: input => { if (!valid) throw new Error('运行环境尚未配置'); return input; }, execute: async () => { calls++; throw new Error('lost after start'); } });
  const state = await runner.create({ ...base, kind: 'local-work' }); valid = false;
  const first = await runner.runNow(state.tasks.at(-1).id); assert.equal(first.status, 'requires_action'); assert.equal(calls, 0);
  valid = true; const second = await runner.create({ ...base, kind: 'local-work' }); assert.equal((await runner.runNow(second.tasks.at(-1).id)).status, 'unknown'); assert.equal(calls, 1);
});
