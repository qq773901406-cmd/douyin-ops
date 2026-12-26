import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { BskWindowGuard } from '../lib/bsk-window-guard.mjs';
import { BskWindowJournal } from '../lib/bsk-window-journal.mjs';
import { createBrowserSkillAdapter } from '../server/browser-skill-adapter.mjs';
import { DouyinPublisher } from '../server/douyin-publisher.mjs';
import { acquireRecoveryGuard } from '../lib/background-recovery-guard.mjs';

const browserId = 'private-test-browser', sessionId = 'private-test-session';
const row = { browser_instance_id: browserId, session_id: sessionId };
const ok = payload => ({ ok: true, stdout: JSON.stringify(payload) });
const clear = () => ({ pid: 2048, browsers: [{ instance_id: browserId }], sessions: [] });
const pending = { code: 'BROWSER_CLEANUP_PENDING' };
const busy = { code: 'BROWSER_WINDOW_BUSY' };

async function fixture(t) {
  const runtimeDir = await mkdtemp(join(tmpdir(), 'bsk-window-test-'));
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  const f = { runtimeDir, calls: [], now: 100, probes: 0, status: clear() };
  f.journal = () => new BskWindowJournal(runtimeDir, async () => { f.probes++; return f.status; }, { now: () => f.now });
  f.guard = () => new BskWindowGuard(f.journal());
  f.run = async args => {
    f.calls.push(args);
    if (args[0] === '--version') return { ok: true, stdout: 'bsk fixture' };
    if (args[0] === 'status') return ok(f.status);
    if (args[0] === 'browsers') return ok(f.status.browsers);
    if (args[1] === 'list') return ok(f.status.sessions);
    if (args.includes('--prepare')) return ok({ state: 'prepared' });
    if (args[1] === 'start') { f.status.sessions = [row]; return ok(row); }
    if (args.includes('--claim')) return ok({ state: 'active', session: row });
    if (args[1] === 'stop') {
      if (f.lostStop) throw new Error('stop lost');
      f.status.sessions = [];
      return ok({ stopped: [sessionId] });
    }
    assert.fail('unexpected command');
  };
  f.publisher = () => new DouyinPublisher({ runtimeDir, run: f.run });
  return f;
}

test('同一工作台的新任务只能在原预览启动过期且回查为空后取得窗口', async t => {
  const f = await fixture(t), windows = f.guard();
  let starts = 0;
  const adapter = createBrowserSkillAdapter({ windows, now: () => f.now, invoke: async args => {
    if (args[1] === 'start') { starts++; return { ok: false }; }
    if (args.includes('--cancel')) return { ok: false };
    return f.run(args);
  } });
  assert.equal((await adapter.execute({ action: 'start', browserId })).code, 'SESSION_CLEANUP_PENDING');
  const expires = Date.parse((await adapter.status()).startCheckAt);
  f.now = expires - 1;
  await assert.rejects(windows.acquire(), busy);
  f.now++;
  f.status.sessions = [row];
  await assert.rejects(windows.acquire(), busy);
  f.status = clear();
  const release = await windows.acquire();
  assert.equal((await adapter.status()).cleanupPending, false);
  assert.equal(starts, 1);
  assert.ok(!f.calls.some(args => args[1] === 'stop'));
  await release();
  assert.deepEqual(await f.guard().passive(), { busy: false, cleanupPending: false });
});

test('预览状态跨服务读取占用，核对原窗口只用一次只读状态，不发送开关窗命令', async t => {
  const f = await fixture(t);
  const slot = await f.guard().claim();
  await slot.track({ browserId, sessionId, expiresAt: 1000 });
  const journal = f.journal();
  const preview = createBrowserSkillAdapter({ windows: f.guard(), invoke: f.run });
  const busyView = await preview.status();
  assert.equal(busyView.busy, true);
  assert.equal(busyView.windowCheckRequired, false);
  assert.equal((await preview.execute({ action: 'verify' })).code, busy.code);
  await slot(async () => false);
  const before = (await journal.store.read()).raw;
  f.status.sessions = [row];
  const pendingView = await preview.status();
  assert.equal(pendingView.busy, false);
  assert.equal(pendingView.windowCheckRequired, true);
  assert.equal(pendingView.sessionId, null);
  assert.equal(JSON.stringify(pendingView).includes(sessionId), false);
  assert.equal(f.probes, 0);
  assert.equal((await preview.execute({ action: 'verify' })).code, pending.code);
  assert.equal(f.probes, 1);
  assert.equal((await journal.store.read()).raw, before);
  f.status.sessions = [];
  assert.equal((await preview.status()).windowCheckRequired, true, 'passive status cannot clear the journal');
  assert.equal((await preview.execute({ action: 'verify' })).ok, true);
  assert.equal(f.probes, 2);
  assert.equal((await journal.store.read()).value.window, null);
  assert.equal((await preview.status()).windowCheckRequired, false);
  assert.ok(f.calls.every(args => ['status', '--version'].includes(args[0])));
});

test('手动核对无法释放后来取得的会话，后台清理完成后被动状态可恢复', async t => {
  const f = await fixture(t), journal = f.journal(), windows = new BskWindowGuard(journal);
  const old = await f.guard().claim();
  await old.track({ browserId, sessionId, expiresAt: 200 });
  await old(async () => false);
  let started, complete;
  const observed = new Promise(resolve => { started = resolve; });
  const waiting = new Promise(resolve => { complete = resolve; });
  journal.probe = () => { started(); return waiting; };
  const request = windows.verifyClosed();
  await observed;
  const next = await f.guard().claim();
  await next.track({ browserId, sessionId: 'next', expiresAt: 300 });
  complete(clear());
  await assert.rejects(request, pending);
  assert.deepEqual(await windows.passive(), { busy: true, cleanupPending: false });
  await next(async () => false);
  assert.deepEqual(await windows.passive(), { busy: false, cleanupPending: true });
  assert.equal((await (await journal.beforeProbe())(clear())), true);
  assert.deepEqual(await windows.passive(), { busy: false, cleanupPending: false });
  assert.equal(windows.status().cleanupPending, false);
});

test('被动读取期间本地已接手并释放窗口，迟到的忙碌结果被丢弃', async t => {
  const f = await fixture(t), journal = f.journal(), windows = new BskWindowGuard(journal);
  let resolve;
  journal.passive = () => new Promise(done => { resolve = done; });
  const pendingView = windows.passive();
  await (await windows.acquire())();
  resolve({ busy: true, cleanupPending: false });
  assert.deepEqual(await pendingView, { busy: false, cleanupPending: false });
  assert.equal(f.probes, 0);
});

test('预览归属无法确认时不借用其他实例，手动关窗后只读核实并释放占用', async t => {
  const f = await fixture(t);
  const preview = createBrowserSkillAdapter({ windows: f.guard(), invoke: f.run });
  assert.equal((await preview.execute({ action: 'start', browserId })).ok, true);
  const known = await preview.status();
  assert.equal(known.activeBrowserId, browserId);
  assert.equal(known.sessionId, sessionId);
  f.calls = [];
  f.status.sessions = [{ ...row, browser_instance_id: 'foreign' }];
  const changed = await preview.status();
  assert.equal(changed.sessionId, null);
  assert.equal(changed.activeBrowserId, null);
  assert.equal(changed.previewCheckRequired, true);
  assert.equal((await preview.execute({ action: 'verify' })).code, 'SESSION_CHECK_FAILED');
  await assert.rejects(f.guard().acquire(), busy);
  f.status.sessions = [row];
  assert.match((await preview.execute({ action: 'verify' })).message, /仍在/);
  await assert.rejects(f.guard().acquire(), busy);
  f.status.sessions = [];
  assert.equal((await preview.execute({ action: 'verify' })).ok, true);
  assert.equal((await f.journal().store.read()).value.window, null);
  assert.equal((await preview.status()).previewCheckRequired, false);
  assert.ok(f.calls.every(args => args[1] === 'list' || ['--version', 'status'].includes(args[0])));
});

test('调度先确认跨服务预约，入口竞争败方不创建任务或窗口',async t=>{
  const f=await fixture(t), a=f.publisher(), b=f.publisher();
  const early=await a.windows.acquire();
  const reservation=await b.windows.acquire(undefined,{reserve:true});
  const before=await f.journal().store.read();
  assert.equal(before.value.window.reserved,true);
  assert.ok(!before.raw.includes(browserId) && !before.raw.includes(sessionId));
  await assert.rejects(a.session(browserId,()=>assert.fail(),early),busy);
  await assert.rejects(f.guard().acquire(undefined,{reserve:true}),busy);
  assert.deepEqual((await f.guard().passive()),{busy:true,cleanupPending:false});
  assert.deepEqual(f.calls,[]); assert.equal(f.probes,0);
  assert.equal(await b.session(browserId,async ()=>{
    assert.equal((await f.journal().store.read()).value.window.reserved,undefined);
    await assert.rejects(f.guard().acquire(),busy);
    return 'finished';
  },reservation),'finished');
  assert.equal((await f.journal().store.read()).value.window,null);
  assert.equal(f.calls.filter(args=>args[1]==='start').length,1);
  assert.equal(f.calls.filter(args=>args[1]==='stop').length,1);
});

test('同时预约只有一家能开工，未启动的预约释放后旧凭据不能复用',async t=>{
  const f=await fixture(t), all=Array.from({length:5},()=>f.guard());
  const attempts=await Promise.allSettled(all.map(guard=>guard.acquire(undefined,{reserve:true})));
  const won=attempts.filter(row=>row.status==='fulfilled');
  assert.equal(won.length,1);
  assert.equal(attempts.filter(row=>row.reason?.code==='BROWSER_WINDOW_BUSY').length,4);
  const [ticket]=won.map(row=>row.value);
  await ticket.verify(); await ticket();
  await assert.rejects(ticket.verify(),busy);
  assert.equal((await f.journal().store.read()).value.window,null);
  assert.deepEqual(f.calls,[]); assert.equal(f.probes,0);
});

test('开窗之前进程退出可以只读识别，无需等待不存在的启动请求',async t=>{
  const f=await fixture(t), previous=await f.guard().acquire(undefined,{reserve:true});
  await f.journal().store.update(state=>{state.window.pid=13001;});
  const fresh=new BskWindowGuard(new BskWindowJournal(f.runtimeDir,async()=>assert.fail(),{pidAlive:()=>false}));
  const ticket=await fresh.acquire(undefined,{reserve:true});
  await assert.rejects(previous.verify(),busy);
  await previous();
  await ticket.verify();
  await ticket();
  assert.equal((await f.journal().store.read()).value.window,null);
  assert.deepEqual(f.calls,[]);
});

test('独立进程预约期间阻止维护和开窗，进程在启动前退出后可安全接手', async t => {
  const f = await fixture(t), journal = f.journal();
  const maintenance = () => acquireRecoveryGuard({ dataDir: f.runtimeDir, service: 'browser' });
  const script = `
    import { BskWindowJournal } from '${new URL('../lib/bsk-window-journal.mjs', import.meta.url).href}';
    import { BskWindowGuard } from '${new URL('../lib/bsk-window-guard.mjs', import.meta.url).href}';
    const windows = new BskWindowGuard(new BskWindowJournal(process.argv[1]));
    const ticket = await windows.acquire(undefined, { reserve: true });
    await ticket.verify();
    process.stdin.once('data', async () => { await ticket.verify(); process.exit(0); });
    process.stdout.write('reserved');
  `;
  const done = promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, f.runtimeDir],
    { windowsHide: true, timeout: 30000 });
  try {
    await Promise.race([new Promise(resolve => done.child.stdout.once('data', resolve)),
      done.then(() => assert.fail('owner stopped before acquiring a reservation'))]);
    const before = await journal.store.read();
    assert.equal(before.value.window.pid, done.child.pid);
    assert.match((await maintenance()).reason, /窗口仍在使用/);
    await assert.rejects(f.guard().acquire(undefined, { reserve: true }), busy);
    assert.equal((await journal.store.read()).revision, before.revision);
  } finally {
    if (done.child.stdin.writable) done.child.stdin.end('stop');
    await done;
  }
  const after = await journal.store.read(), guard = await maintenance();
  try {
    assert.equal(guard.ok, true, guard.reason);
    assert.equal((await journal.store.read()).revision, after.revision);
  } finally { await guard.release?.(); }
  assert.deepEqual(await journal.passive(), { busy: false, cleanupPending: false });
  const next = await f.guard().acquire(undefined, { reserve: true });
  await next.verify();
  await next();
  assert.equal((await journal.store.read()).value.window, null);
  assert.equal(f.probes, 0);
  assert.deepEqual(f.calls, []);
});

test('写入后确认和回读均中断，未发出的启动只由原服务复核，已存在的预览仍需查询', async t => {
  for (const phase of ['reserve', 'activate', 'begin', 'existing']) await t.test(phase, async sub => {
    const f = await fixture(sub), journal = f.journal(), windows = new BskWindowGuard(journal);
    const ticket = phase === 'activate' ? await windows.acquire(undefined, { reserve: true }) : undefined;
    const replace = journal.store.replace.bind(journal.store), read = journal.store.read.bind(journal.store);
    journal.store.replace = async (...args) => {
      await replace(...args);
      journal.store.replace = replace;
      journal.store.read = async () => { journal.store.read = read; throw new Error('lost read'); };
      throw new Error('lost write response');
    };
    if (phase === 'reserve') await assert.rejects(windows.acquire(undefined, { reserve: true }), pending);
    else {
      const release = await windows.claim(ticket);
      await assert.rejects(release.track({ browserId, expiresAt: 300, ...(phase === 'existing' ? { sessionId } : {}) }), pending);
      await release();
    }
    await assert.rejects(f.guard().acquire(), busy);
    assert.deepEqual(await windows.passive(), { busy: false, cleanupPending: true });
    if (phase === 'existing') {
      f.status.sessions = [row];
      await assert.rejects(windows.acquire(), pending);
      f.status.sessions = [];
    }
    const next = await windows.acquire(undefined, { reserve: true });
    await next.verify();
    await next();
    assert.equal((await journal.store.read()).value.window, null);
    assert.equal(f.probes, phase === 'existing' ? 2 : 0);
    assert.deepEqual(f.calls, []);
  });
});

test('重复释放同一预约均等待原清理完成，旧调用不能等待或干扰后来者', async t => {
  const f = await fixture(t), windows = f.guard();
  const release = await windows.acquire(undefined, { reserve: true });
  const settled = release();
  assert.equal(release(), settled);
  await settled;
  const next = await windows.acquire(undefined, { reserve: true });
  assert.equal(release(), settled);
  await next.verify();
  await next();
  assert.deepEqual(windows.status(), { busy: false, cleanupPending: false });
});

test('预约或启动意图已写入但确认丢失时，核实原记录后只开一次窗口',async t=>{
  const f=await fixture(t), journal=f.journal(), windows=new BskWindowGuard(journal);
  const service=new DouyinPublisher({windows,run:f.run});
  const replace=journal.store.replace.bind(journal.store);
  journal.store.replace=async(...args)=>{await replace(...args); throw new Error('lost response');};
  const ticket=await windows.acquire(undefined,{reserve:true});
  await ticket.verify();
  assert.equal(await service.session(browserId,async()=>42,ticket),42);
  assert.equal((await f.journal().store.read()).value.window,null);
  assert.equal(f.calls.filter(args=>args[1]==='start').length,1);
});

test('两个工作台同时读到空闲时，只有拿到持久占用的一方能发送 prepare', async t => {
  const f = await fixture(t), a = f.publisher(), b = f.publisher();
  const [first, other] = await Promise.all([a.windows.acquire(), b.windows.acquire()]);
  assert.equal((await f.journal().store.read()).revision, 'missing');
  const result = await a.session(browserId, async () => {
    const old = f.calls.length;
    await assert.rejects(b.session(browserId, () => assert.fail(), other), busy);
    await assert.rejects(f.publisher().session(browserId, () => assert.fail()), busy);
    assert.equal(f.calls.length, old, 'a failed reservation cannot cancel or probe the active one');
    return 'done';
  }, first);
  assert.equal(result, 'done');
  assert.equal(f.calls.filter(args => args.includes('--prepare')).length, 1);
  assert.equal((await f.journal().store.read()).value.window, null);
  const backup = await readFile(f.journal().store.path + '.bak', 'utf8');
  assert.ok(!backup.includes(browserId) && !backup.includes(sessionId));
  assert.ok(!backup.includes(f.calls.find(args => args.includes('--prepare')).at(-1)));
});

test('浏览器重连后的空回执必须在请求过期之后才开始查询', async t => {
  const f = await fixture(t), journal = f.journal();
  const owner = await journal.begin((await journal.inspect()).revision, { browserId, sessionId, expiresAt: 200 });
  await owner.finish(false);
  const replaced = { ...clear(), browsers: [{ instance_id: 'new' }] };
  const finish = await journal.beforeProbe();
  journal.probe = async () => { f.now = 201; return replaced; };
  assert.equal((await journal.inspect()).pending, true);
  assert.equal(await finish(replaced), false);
  assert.equal(await (await journal.beforeProbe())(replaced), true);
  assert.equal((await journal.store.read()).value.window, null);
});

test('同机重启复用 PID 仍需核对旧会话，旧版本无进程标记时保留占用', async t => {
  const f = await fixture(t), journal = f.journal();
  await journal.begin((await journal.inspect()).revision, { browserId, sessionId, expiresAt: 200 });
  assert.equal((await f.guard().passive()).busy, true);
  await journal.store.update(state => { delete state.window.processTag; });
  await assert.rejects(f.guard().acquire(), busy);
  assert.equal(f.probes, 0);
  await journal.store.update(state => { state.window.processTag = '0'.repeat(64); });
  f.status.sessions = [row];
  await assert.rejects(f.guard().acquire(), pending);
  assert.equal(f.probes, 1);
  f.status = clear();
  await f.guard().verifyClosed();
  assert.equal((await journal.store.read()).value.window, null);
});

test('原进程异常退出后只读核对旧会话，无法确认时不调用启动、关闭或取消', async t => {
  const f = await fixture(t);
  const script = `
    import { BskWindowJournal } from '${new URL('../lib/bsk-window-journal.mjs', import.meta.url).href}';
    const journal = new BskWindowJournal(process.argv[1]);
    const entry = await journal.begin((await journal.inspect()).revision, {
      browserId: process.argv[2], expiresAt: Date.now() + 120000 });
    await entry.identify(process.argv[3]);
    process.exit(0);
  `;
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, f.runtimeDir, browserId, sessionId],
    { windowsHide: true, timeout: 30000 });
  const original = (await f.journal().store.read()).raw;
  assert.ok(!original.includes(browserId) && !original.includes(sessionId));
  const publisher = f.publisher();
  for (const overrides of [
    { sessions: [row] }, { sessions: [null] }, { sessions: undefined }, { browsers: [] }, { pid: null },
    { browsers: [{ instance_id: browserId, unresponsive: true }] }, { version_skew_browsers: [browserId] },
    { browsers: [{ instance_id: browserId }, { instance_id: browserId }] },
    { sessions: [{ session_id: 'dup' }, { session_id: 'dup' }] },
    { success: false }, { error: 'offline' }, { browsers: [{ instance_id: 'different' }] },
  ]) {
    f.status = { ...clear(), ...overrides };
    await assert.rejects(publisher.session(browserId, () => assert.fail()), pending);
    assert.equal((await f.journal().store.read()).raw, original);
    assert.equal(publisher.windows.status().cleanupPending, true);
  }
  assert.ok(f.calls.every(args => args.length === 1 && args[0] === 'status'));
  f.status = { ...clear(), sessions: [{ session_id: 'untouched' }] };
  assert.equal(await publisher.session(browserId, () => 'ok'), 'ok');
  assert.deepEqual(f.calls.filter(args => args[1] === 'stop'), [['session', 'stop', sessionId]]);
  assert.deepEqual(publisher.windows.status(), { busy: false, cleanupPending: false });
});

test('启动回执未知必须等原请求过期并确认全部会话为空，旧清理也不能覆盖新占用', async t => {
  const f = await fixture(t), journal = f.journal();
  const earlier = await journal.begin((await journal.inspect()).revision, { browserId, expiresAt: 150 });
  await earlier.finish(false);
  await assert.rejects(f.guard().acquire(), pending);
  assert.equal(f.probes, 0);
  f.now = 150;
  f.status.sessions = [row];
  await assert.rejects(f.guard().acquire(), pending);
  f.status = { ...clear(), browsers: [{ instance_id: 'other', unresponsive: true }] };
  await assert.rejects(f.guard().acquire(), pending);
  f.status = { ...clear(), browsers: [{ instance_id: 'other' }] };
  const later = await f.guard().claim();
  await later.track({ browserId: 'other', expiresAt: 200 });
  await earlier.finish(true);
  await assert.rejects(f.guard().acquire(), busy);
  await later();
  assert.equal((await journal.store.read()).value.window, null);
});

test('同一运行目录中的预览与发布跨服务互斥，关闭回执丢失不会改写提交结果', async t => {
  const f = await fixture(t);
  const preview = createBrowserSkillAdapter({ windows: f.publisher().windows, invoke: f.run });
  assert.equal((await preview.execute({ action: 'start', browserId })).ok, true);
  await assert.rejects(f.publisher().session(browserId, () => assert.fail()), busy);
  assert.equal((await preview.execute({ action: 'stop' })).ok, true);
  f.lostStop = true;
  assert.equal(await f.publisher().session(browserId, () => 'submitted'), 'submitted');
  assert.equal((await preview.execute({ action: 'start', browserId })).code, pending.code);
  assert.equal(f.calls.filter(args => args[1] === 'start').length, 2);
  f.status = clear();
  f.lostStop = false;
  assert.equal((await preview.execute({ action: 'start', browserId })).ok, true);
  assert.equal((await preview.execute({ action: 'stop' })).ok, true);
  assert.equal((await f.journal().store.read()).value.window, null);
});

test('仅从当前列表核实已有预览的归属，手动关窗后可释放跨进程占用', async t => {
  const f = await fixture(t), windows = f.publisher().windows;
  const preview = createBrowserSkillAdapter({ windows, invoke: f.run, initialSession: sessionId });
  f.status.sessions = [{ session_id: sessionId }];
  assert.equal((await preview.execute({ action: 'start' })).code, 'SESSION_CHECK_FAILED');
  assert.equal((await f.journal().store.read()).revision, 'missing');
  f.status.sessions = [row];
  assert.equal((await preview.execute({ action: 'start', browserId })).ok, true);
  await assert.rejects(f.guard().acquire(), busy);
  f.status.sessions = [];
  await (await windows.acquire())();
  assert.equal((await f.journal().store.read()).value.window, null);
  assert.ok(f.calls.every(args => args[1] === 'list'));
});

test('后台恢复不能绕开预览占用，延迟到达的状态不能解除新的占用', async t => {
  const f = await fixture(t), journal = f.journal();
  const guard = () => acquireRecoveryGuard({ dataDir: f.runtimeDir, service: 'browser' });
  const slot = await f.guard().claim();
  await slot.track({ browserId, sessionId, expiresAt: 200 });
  assert.equal(await journal.beforeProbe(), null);
  assert.match((await guard()).reason, /窗口仍在使用/);
  await slot(async () => false);
  assert.match((await guard()).reason, /尚未确认关闭/);
  const later = await journal.beforeProbe();
  const next = await f.guard().claim();
  await next.track({ browserId, sessionId: 'other', expiresAt: 250 });
  await next(async () => false);
  assert.equal(await later(clear()), false);
  const other = { ...row, session_id: 'other' };
  assert.equal(await (await journal.beforeProbe())({ ...clear(), sessions: [other] }), false);
  assert.match((await guard()).reason, /尚未确认关闭/);
  assert.equal(await (await journal.beforeProbe())(clear()), true);
  const allowed = await guard();
  assert.equal(allowed.ok, true);
  await allowed.release();
  assert.equal((await journal.store.read()).value.window, null);
});

test('独占记录写入后确认丢失可核实自身占用，写入前中断不会发送任何浏览器指令', async t => {
  const f = await fixture(t), journal = f.journal();
  const replace = journal.store.replace.bind(journal.store);
  const publisher = new DouyinPublisher({ windows: new BskWindowGuard(journal), run: f.run });
  journal.store.replace = async () => { throw new Error('interrupted'); };
  await assert.rejects(publisher.session(browserId, () => assert.fail()), pending);
  assert.deepEqual(f.calls, []);
  journal.store.replace = async (...args) => { await replace(...args); throw new Error('lost acknowledgement'); };
  assert.equal(await publisher.session(browserId, () => 'confirmed'), 'confirmed');
  assert.equal((await journal.store.read()).value.window, null);
  assert.equal(f.calls.filter(args => args[1] === 'start').length, 1);
});

test('关窗记录写回失败只补记一次，不重放已成功的页面操作', async t => {
  const f = await fixture(t), journal = f.journal(), windows = new BskWindowGuard(journal);
  const publisher = new DouyinPublisher({ windows, run: f.run });
  const update = journal.store.update.bind(journal.store);
  let changes = 0;
  journal.store.update = async (...args) => {
    if (++changes === 2) throw new Error('disk busy');
    return update(...args);
  };
  assert.equal(await publisher.session(browserId, () => 'submitted'), 'submitted');
  assert.equal(windows.status().cleanupPending, true);
  await assert.rejects(f.guard().acquire(), busy);
  await (await windows.acquire())();
  assert.equal((await journal.store.read()).value.window, null);
  assert.equal(changes, 3);
  assert.equal(f.calls.filter(args => args[1] === 'stop').length, 1);
  assert.equal(f.calls.filter(args => args[1] === 'start').length, 1);
});

test('破损或异机窗口记录原样保留，无需访问浏览器', async t => {
  const f = await fixture(t), journal = f.journal();
  const entry = await journal.begin('missing', { browserId, sessionId, expiresAt: 500 });
  await entry.finish(false);
  const stored = (await journal.store.read()).value;
  const wrongMachine = { ...stored, window: { ...stored.window, machine: '0'.repeat(64) } };
  for (const record of ['{invalid', JSON.stringify(wrongMachine), JSON.stringify({ version: 1, window: {} })]) {
    await writeFile(journal.store.path, record);
    assert.deepEqual(await f.guard().passive(), { busy: false, cleanupPending: true });
    await assert.rejects(f.publisher().session(browserId, () => assert.fail()), pending);
    assert.equal(await readFile(journal.store.path, 'utf8'), record);
    assert.deepEqual(f.calls, []);
  }
});
