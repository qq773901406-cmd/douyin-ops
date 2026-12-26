import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { startBrowserSkillSession, executeBrowserSkill, browserSkillStatus, createBrowserSkillAdapter } from '../server/browser-skill-adapter.mjs';
import { BskWindowGuard } from '../lib/bsk-window-guard.mjs';

function fixture({ browsers = [{ instance_id: 'selected' }], claim = true } = {}) {
  const calls = [];
  const invoke = async args => {
    calls.push(args);
    let payload = {};
    if (args[0] === 'browsers') payload = browsers;
    if (args[1] === 'start') payload = { session_id: 'owned', browser_instance_id: 'selected' };
    if (args.includes('--claim')) payload = { state: claim ? 'active' : 'waiting', session: { session_id: 'owned' } };
    return { ok: true, stdout: JSON.stringify(payload) };
  };
  return { calls, invoke };
}
test('应用接入会话遵循 prepare、start、claim 并绑定浏览器', async () => {
  const { calls, invoke } = fixture();
  const result = await startBrowserSkillSession(undefined, invoke);
  assert.equal(result.ok, true); assert.equal(result.sessionId, 'owned');
  assert.equal(calls[0][0], 'browsers'); assert.ok(calls[1].includes('--prepare'));
  assert.equal(calls[2][1], 'start'); assert.equal(calls[2][calls[2].indexOf('--browser') + 1], 'selected');
  assert.ok(calls[3].includes('--claim'));
});
test('指定了无效浏览器标识时不回退为自动选择，也不发送命令', async () => {
  const { calls, invoke } = fixture();
  const adapter = createBrowserSkillAdapter({ invoke });
  for (const browserId of [false, 0, '', null, '--all', 'a\u001bb', 'abc\u007f']) {
    assert.equal((await adapter.execute({ action: 'start', browserId })).code, 'INVALID_BROWSER');
    assert.equal((await startBrowserSkillSession(browserId, invoke)).code, 'INVALID_BROWSER');
  }
  assert.deepEqual(calls, []);
});

test('多个浏览器时不猜测，明确选择后允许启动', async () => {
  const { calls, invoke } = fixture({ browsers: [{ instance_id: 'selected' }, { instance_id: 'other' }] });
  assert.equal((await startBrowserSkillSession(undefined, invoke)).ok, false);
  assert.equal(calls.length, 1);
  assert.equal((await startBrowserSkillSession('selected', invoke)).ok, true);
});
test('应用接入领取失败会清理自己创建的会话', async () => {
  const { calls, invoke } = fixture({ claim: false });
  assert.equal((await startBrowserSkillSession('selected', invoke)).ok, false);
  assert.deepEqual(calls.at(-1), ['session', 'stop', 'owned', '--json']);
});
test('会话启动失败取消自己的 request', async () => {
  const { calls, invoke } = fixture();
  const result = await startBrowserSkillSession('selected', async args => {
    if (args[1] === 'start') { calls.push(args); return { ok: false, message: 'failed' }; }
    return invoke(args);
  });
  assert.equal(result.ok, false); assert.ok(calls.at(-1).includes('--cancel'));
});
test('非法输入和非目标页面在运行命令前被拒绝', async () => {
  await assert.rejects(executeBrowserSkill(null), { status: 400 });
  await assert.rejects(executeBrowserSkill({ action: 'navigate', sessionId: 'unit-test', url: 'invalid' }), { status: 400 });
  await assert.rejects(executeBrowserSkill({ action: 'navigate', sessionId: 'unit-test', url: 'https://example.com/' }), { status: 400 });
});

test('浏览器状态查询只读status，不运行会同步skill的doctor', async () => {
  const calls = [];
  const result = await browserSkillStatus(async args => {
    calls.push(args);
    return { ok: true, stdout: args[0] === '--version' ? 'bsk 0.3.2'
      : JSON.stringify({ pid: 42, browsers: [{ instance_id: 'fresh' }], sessions: [] }) };
  });
  assert.deepEqual(calls, [['--version'], ['status', '--json']]);
  assert.equal(result.connected, true);
  assert.equal(result.responsiveBrowserCount, 1);
});

test('daemon启动、扩展无响应和协议不兼容都不能误报浏览器已连接', async () => {
  for (const payload of [
    { pid: 42, browsers: [], sessions: [] },
    { pid: 42, browsers: [{ instance_id: 'fresh', unresponsive: true }], sessions: [] },
    { pid: 42, browsers: [{ instance_id: 'fresh' }], sessions: [], version_skew_browsers: ['fresh'] },
    { pid: 42 },
  ]) {
    const result = await browserSkillStatus(async args => ({ ok: true,
      stdout: args[0] === '--version' ? 'bsk 0.3.2' : JSON.stringify(payload) }));
    assert.equal(result.installed, true);
    assert.equal(result.connected, false);
    assert.equal(result.sessionId, null);
  }
});

test('daemon探针失败时报告未连接并隐藏凭据', async () => {
  const result = await browserSkillStatus(async args => args[0] === '--version'
    ? { ok: true, stdout: 'bsk 0.3.2' }
    : { ok: false, message: 'IPC timeout token=secret-value' });
  assert.equal(result.connected, false);
  assert.equal(result.state, 'daemon_unavailable');
  assert.equal(result.message.includes('secret-value'), false);
});

test('零浏览器状态不猜测后台是否配置了自动恢复', async () => {
  const result = await browserSkillStatus(async args => ({ ok: true,
    stdout: args[0] === '--version' ? 'bsk 0.3.2' : JSON.stringify({ pid: 42, browsers: [], sessions: [] }) }));
  assert.equal(result.state, 'disconnected');
  assert.equal(result.message.includes('尚未配置'), false);
  assert.equal(result.message.includes('后台恢复状态'), true);
});

const reply = value => ({ ok: true, stdout: JSON.stringify(value) });
const owned = { session_id: 'owned', browser_instance_id: 'selected' };
const start = { action: 'start', browserId: 'selected' };
test('同一批仪表盘状态请求只启动两条只读命令，下一批和执行检查重新取数', async () => {
  const calls = [];
  let round = 0;
  const invoke = async args => {
    calls.push(args);
    if (args[0] === '--version') return { ok: true, stdout: 'test' };
    if (args[1] === 'list') return reply([owned]);
    return reply({ pid: 42, browsers: [{ instance_id: 'selected', label: 'browser-' + ++round }], sessions: [owned] });
  };
  const adapter = createBrowserSkillAdapter({ initialSession: owned.session_id, invoke });
  const rows = await Promise.all(Array.from({ length: 32 }, (_, i) => i % 2 ? adapter.status() : adapter.execute({ action: 'status' })));
  assert.deepEqual(calls.map(args => args[0]), ['--version', 'status']);
  assert.ok(rows.every(row => row.sessionId === 'owned' && row.browsers[0].name === 'browser-1'));
  rows[0].browsers[0].name = 'changed';
  assert.equal(rows[1].browsers[0].name, 'browser-1');
  assert.equal((await adapter.status()).browsers[0].name, 'browser-2');
  assert.equal((await adapter.execute({ action: 'verify' })).ok, true);
  assert.deepEqual(calls.map(args => args[0]), ['--version', 'status', '--version', 'status', 'session']);
  assert.equal(calls.at(-1)[1], 'list');
});

test('并发探针错误只影响本次读取，切换探针和新会话不复用旧的请求', async () => {
  const f = fixture();
  const adapter = createBrowserSkillAdapter({ invoke: f.invoke });
  let count = 0;
  const broken = async () => { count++; throw new Error('offline'); };
  const failed = await Promise.allSettled([adapter.status(broken), adapter.status(broken)]);
  assert.equal(count, 1);
  assert.ok(failed.every(row => row.status === 'rejected'));
  await assert.rejects(adapter.status(broken), /offline/); assert.equal(count, 2);
  let release;
  const slow = new Promise(done => { release = done; });
  let reads = 0;
  const sameProbe = async args => {
    if (args[0] === '--version') return { ok: true, stdout: 'version' };
    if (++reads === 1) await slow;
    return reply({ pid: 42, browsers: [{ instance_id: 'selected' }], sessions: [owned] });
  };
  const first = adapter.status(sameProbe);
  const other = await adapter.status(async () => ({ ok: false, message: '未安装' }));
  assert.equal(other.installed, false);
  assert.equal((await adapter.execute(start)).sessionId, 'owned');
  const current = await adapter.status(sameProbe);
  release();
  assert.equal((await first).sessionId, null);
  assert.equal(current.sessionId, 'owned');
  assert.equal(reads, 2);
});

test('其他实例在线不能让已失去响应或缺少实例信息的原预览变成可用', async () => {
  for (const browsers of [
    [{ instance_id: 'other' }],
    [{ instance_id: 'other' }, { instance_id: 'selected', unresponsive: true }]
  ]) {
    const f = fixture();
    const adapter = createBrowserSkillAdapter({ invoke: async args => {
      if (args[0] === '--version') return { ok: true, stdout: 'test' };
      if (args[0] === 'status') return reply({ pid: 42, browsers, sessions: [owned] });
      if (args[1] === 'list') return reply([{ session_id: 'owned' }]);
      return f.invoke(args);
    } });
    await adapter.execute(start);
    const status = await adapter.status();
    assert.equal(status.connected, true);
    assert.equal(status.sessionId, null);
    assert.equal(status.activeBrowserId, null);
    assert.equal(status.previewCheckRequired, true);
    assert.equal((await adapter.execute(start)).code, 'SESSION_CHECK_FAILED');
    assert.equal(f.calls.filter(args => args[1] === 'start').length, 1);
  }
});

test('预览和采集共用一个窗口名额，直接关闭后只凭完整列表释放', async () => {
  let sessions = [owned];
  const f = fixture(), windows = new BskWindowGuard();
  const adapter = createBrowserSkillAdapter({ windows, invoke: async args =>
    args[1] === 'list' ? reply(sessions) : f.invoke(args) });
  assert.equal((await adapter.execute(start)).ok, true);
  for (const active of [[owned], [owned, owned], [{}], [null], [{ ...owned, browser_instance_id: 'other' }]]) {
    sessions = active;
    await assert.rejects(windows.acquire(), { code: 'BROWSER_WINDOW_BUSY' });
  }
  sessions = [];
  const release = await windows.acquire();
  assert.equal((await adapter.execute(start)).code, 'BROWSER_WINDOW_BUSY');
  assert.equal(f.calls.filter(args => args[1] === 'start').length, 1);
  release();
  assert.equal((await adapter.execute(start)).ok, true);
  assert.equal((await adapter.execute({ action: 'stop' })).ok, true);
  assert.equal(windows.status().busy, false);
  assert.equal(f.calls.filter(args => args[1] === 'stop').length, 1);
});

test('预览不会越过后台关闭失败，核实完成前也不发出会话请求', async () => {
  const f = fixture(), windows = new BskWindowGuard();
  const release = await windows.acquire();
  let closed = false;
  release(async () => closed);
  const adapter = createBrowserSkillAdapter({ windows, invoke: f.invoke });
  assert.equal((await adapter.execute(start)).code, 'BROWSER_CLEANUP_PENDING');
  assert.equal(f.calls.length, 0);
  closed = true;
  assert.equal((await adapter.execute(start)).ok, true);
  assert.equal((await adapter.execute({ action: 'stop' })).ok, true);
  assert.deepEqual(windows.status(), { busy: false, cleanupPending: false });
});

test('同实例并发启动合并为一次，不同实例不能复用正在领取或已领取的会话', async () => {
  const f = fixture();
  const adapter = createBrowserSkillAdapter({ invoke: async args =>
    args[1] === 'list' ? reply([owned]) : f.invoke(args) });
  const first = adapter.execute(start);
  const second = adapter.execute(start);
  const other = { action: 'start', browserId: 'other' };
  assert.equal((await adapter.execute(other)).code, 'SESSION_BROWSER_CONFLICT');
  assert.equal((await adapter.execute({ action: 'stop' })).code, 'SESSION_BUSY');
  assert.equal((await first).sessionId, 'owned');
  assert.equal((await second).sessionId, 'owned');
  assert.equal((await adapter.execute(other)).code, 'SESSION_BROWSER_CONFLICT');
  assert.equal((await adapter.execute(start)).sessionId, 'owned');
  assert.equal(f.calls.filter(args => args[1] === 'start').length, 1);
});

test('延迟到达的空状态不能解除刚领取的会话，只有实时列表确认消失才新开', async () => {
  const f = fixture();
  let sessions = [owned], release;
  const gate = new Promise(resolve => { release = resolve; });
  const adapter = createBrowserSkillAdapter({ invoke: async args =>
    args[1] === 'list' ? reply(sessions) : f.invoke(args) });
  const checking = adapter.status(async args => {
    if (args[0] === '--version') return { ok: true, stdout: 'bsk' };
    await gate;
    return reply({ pid: 1, browsers: [{ instance_id: 'selected' }], sessions: [] });
  });
  await adapter.execute(start);
  release();
  assert.equal((await checking).sessionId, null);
  await adapter.execute(start);
  assert.equal(f.calls.filter(args => args[1] === 'start').length, 1);
  for (const invalid of [null, [{}], [owned, owned], [{ ...owned, browser_instance_id: 'wrong' }]]) {
    sessions = invalid;
    assert.equal((await adapter.execute(start)).code, 'SESSION_CHECK_FAILED');
  }
  assert.equal(f.calls.filter(args => args[1] === 'start').length, 1);
  sessions = [];
  await adapter.execute(start);
  assert.equal(f.calls.filter(args => args[1] === 'start').length, 2);
});

test('控制台不能停止别人的窗口，未确认关闭不能新开窗口', async () => {
  const f = fixture();
  let stop = { stopped: [], failed: ['owned'] }, attempts = 0;
  const adapter = createBrowserSkillAdapter({ invoke: async args => {
    if (args[1] === 'list') return reply([owned]);
    if (args[1] === 'stop') { attempts++; assert.equal(args[2], 'owned'); return reply(stop); }
    return f.invoke(args);
  } });
  await adapter.execute(start);
  for (const sessionId of ['--all', 'foreign', null]) {
    assert.equal((await adapter.execute({ action: 'stop', sessionId })).code, 'SESSION_NOT_OWNED');
    assert.equal((await adapter.execute({ action: 'observe', sessionId })).code, 'SESSION_NOT_OWNED');
  }
  assert.equal(attempts, 0);
  assert.equal((await adapter.execute({ action: 'stop' })).code, 'SESSION_CLEANUP_PENDING');
  assert.equal((await adapter.execute(start)).code, 'SESSION_CLEANUP_PENDING');
  assert.equal((await adapter.execute({ action: 'observe' })).code, 'SESSION_CLEANUP_PENDING');
  stop = { stopped: ['other'] };
  assert.equal((await adapter.execute({ action: 'stop' })).code, 'SESSION_CLEANUP_PENDING');
  stop = { stopped: ['owned'], failed: [], return_failures: [] };
  assert.equal((await adapter.execute({ action: 'stop' })).ok, true);
  assert.equal((await adapter.execute({ action: 'observe' })).code, 'SESSION_REQUIRED');
  assert.equal(f.calls.filter(args => args[1] === 'start').length, 1);
});

test('关闭时断线，后续明确查到已关闭就解除占用，不重复发出关闭指令', async () => {
  const f = fixture();
  let attempts = 0, sessions = null;
  const adapter = createBrowserSkillAdapter({ invoke: async args => {
    if (args[1] === 'list') return reply(sessions);
    if (args[1] === 'stop') { attempts++; return { ok: false }; }
    return f.invoke(args);
  } });
  await adapter.execute(start);
  assert.equal((await adapter.execute({ action: 'stop' })).code, 'SESSION_CLEANUP_PENDING');
  assert.equal((await adapter.execute({ action: 'stop' })).code, 'SESSION_CHECK_FAILED');
  sessions = [{ ...owned, browser_instance_id: 'another' }];
  assert.equal((await adapter.execute({ action: 'stop' })).code, 'SESSION_CHECK_FAILED');
  sessions = [];
  assert.equal((await adapter.execute({ action: 'stop' })).ok, true);
  assert.equal(attempts, 1);
  assert.equal((await adapter.execute({ action: 'observe' })).code, 'SESSION_REQUIRED');
});

test('启动回执丢失且取消请求未确认时保留原请求，禁止重复开窗或公开请求凭据', async () => {
  const f = fixture();
  const cancelled = [];
  const adapter = createBrowserSkillAdapter({ invoke: async args => {
    if (args[1] === 'start') return { ok: false, message: 'timeout' };
    if (args.includes('--cancel')) {
      cancelled.push(args[2]);
      return cancelled.length === 1 ? { ok: false } : reply({ state: 'cancelled' });
    }
    return f.invoke(args);
  } });
  const first = await adapter.execute(start);
  assert.equal(first.code, 'SESSION_CLEANUP_PENDING');
  assert.ok(!JSON.stringify(first).includes(cancelled[0]));
  assert.equal((await adapter.execute(start)).code, 'SESSION_CLEANUP_PENDING');
  assert.equal(f.calls.filter(args => args.includes('--prepare')).length, 1);
  assert.equal((await adapter.execute({ action: 'stop' })).ok, true);
  assert.equal(cancelled.length, 2);
  assert.equal(cancelled[0], cancelled[1]);
});

test('未知启动只在过期后凭完整健康空列表消除，读状态不取消也不另开窗口', async () => {
  const f = fixture(), windows = new BskWindowGuard(), calls = [];
  const empty = { pid: 222, browsers: [{ instance_id: 'selected' }], sessions: [] };
  let now = 1000, current = empty;
  const adapter = createBrowserSkillAdapter({ windows, now: () => now, invoke: async args => {
    calls.push(args);
    if (args[1] === 'start' || args.includes('--cancel')) return { ok: false };
    if (args[0] === 'status') return reply(current);
    if (args[0] === '--version') return { ok: true, stdout: 'bsk fixture' };
    return f.invoke(args);
  } });
  assert.equal((await adapter.execute(start)).code, 'SESSION_CLEANUP_PENDING');
  const view = await adapter.status();
  assert.equal(view.cleanupPending, true);
  assert.equal(JSON.stringify(view).includes(calls.find(args => args.includes('--cancel'))[2]), false);
  const verify = () => adapter.execute({ action: 'verify' });
  const offset = calls.length;
  now = Date.parse(view.startCheckAt) - 1;
  assert.ok(now > 1000);
  assert.equal((await verify()).code, 'SESSION_CLEANUP_PENDING');
  assert.equal(calls.length, offset);
  now++;
  for (const extra of [
    { sessions: [{ session_id: 'unknown' }] }, { browsers: [] },
    { browsers: [...empty.browsers, { instance_id: 'second', unresponsive: true }] },
    { version_skew_browsers: ['selected'] }, { error: 'offline' }, { ok: false },
    { truncated: true }, { incomplete: true }, { complete: false }, { has_more: true },
    { partial: true }, { next_cursor: 'unread' }, { sessions_complete: false },
    { browsers_truncated: true }, { session_count: 1 }, { browsers_total: 2 }
  ]) {
    current = { ...empty, ...extra };
    assert.equal((await verify()).code, 'SESSION_CLEANUP_PENDING', JSON.stringify(extra));
    assert.equal(windows.status().busy, true);
  }
  current = { ...empty, session_count: 0, browsers_total: 1 };
  assert.equal((await verify()).ok, true);
  assert.ok(calls.slice(offset).every(args => args.join(' ') === 'status --json'));
  assert.equal(windows.status().busy, false);
  const verified = await adapter.status();
  assert.equal(verified.cleanupPending, false);
  assert.equal(verified.startCheckAt, undefined);
});

async function preview(t) {
  const root = await mkdtemp(join(tmpdir(), 'doufeng-preview-'));
  const directory = join(root, 'runtime');
  await mkdir(directory);
  const location = { url: 'about:blank' }, commands = [], used = new Set();
  const option = (args, key) => args[args.indexOf(key) + 1];
  let serial = 0;
  const f = fixture();
  const adapter = createBrowserSkillAdapter({ directory, cooperationOptions: { tempRoot: root }, invoke: async args => {
    commands.push([...args]);
    if (args[0] === 'cooperate') {
      const previous = args.includes('--baseline') ? JSON.parse(await readFile(option(args, '--baseline'), 'utf8')) : null;
      const current = { tab_id: 3, context_id: 'shared', observation_id: 'view-' + ++serial,
        observation_origin: { session_id: 'owned' }, state: { mode: 'ready' }, activity: [], changes: [],
        kind: previous ? 'unchanged' : 'baseline', history_complete: !!previous,
        previous_observation_id: previous?.observation_id, previous_context_id: previous?.context_id };
      await writeFile(option(args, '--save-full'), JSON.stringify(current));
      return reply(current);
    }
    if (args[0] === 'session' && args[1] !== 'stop' || args[0] === 'browsers') return f.invoke(args);
    if (args[0] === 'navigate' && !serial) assert.ok(!args.includes('--context'));
    else {
      assert.equal(option(args, '--context'), 'shared');
      const observation = option(args, '--observation');
      assert.equal(observation, 'view-' + serial);
      assert.equal(used.has(observation), false);
      used.add(observation);
      if (args[0] !== 'session') assert.equal(option(args, '--tab-id'), '3');
    }
    if (args[0] === 'navigate') location.url = args[1];
    if (args[0] === 'evaluate') return reply({ value: { url: location.url } });
    if (args[0] === 'observe') return reply({ text: 'visible text' });
    if (args[1] === 'stop') return reply({ stopped: ['owned'] });
    return reply({});
  } });
  await adapter.execute(start);
  t.after(async () => {
    try { assert.equal((await adapter.execute({ action: 'stop' })).ok, true); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  return { directory, root, adapter, commands, location, option };
}

test('连续预览导航和观察使用当前控制和观察编号，页面漂移时拒绝后续命令', async t => {
  const { adapter, commands, location } = await preview(t);
  for (const url of ['https://www.douyin.com/', 'https://creator.douyin.com/creator-micro/home'])
    assert.equal((await adapter.execute({ action: 'navigate', url })).ok, true);
  assert.deepEqual((await adapter.execute({ action: 'observe' })).data, { text: 'visible text' });
  location.url = 'https://other.example/';
  assert.equal((await adapter.execute({ action: 'observe' })).code, 'PAGE_CHANGED');
  assert.equal((await adapter.execute({ action: 'screenshot' })).code, 'PAGE_CHANGED');
  assert.equal((await adapter.execute({ action: 'navigate', url: 'https://www.douyin.com/' })).code, 'PAGE_CHANGED');
  assert.equal(commands.filter(args => args[0] === 'observe').length, 1);
  assert.equal(commands.filter(args => args[0] === 'screenshot').length, 0);
  assert.equal(commands.filter(args => args[0] === 'navigate').length, 2);
  assert.equal(commands.filter(args => args[1] === 'start').length, 1);
});

test('自定义数据目录下的截图只允许写入本目录的图片，不能覆盖状态文件', async t => {
  const { adapter, commands, directory, root, option } = await preview(t);
  assert.equal((await adapter.execute({ action: 'screenshot' })).ok, true);
  assert.equal(option(commands.at(-1), '--out'), join(await realpath(directory), 'browser-screenshot.png'));
  const alternate = join(root, 'other');
  await mkdir(alternate);
  await symlink(alternate, join(directory, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const outside = join(alternate, 'original.png');
  await writeFile(outside, 'untouched');
  await link(outside, join(directory, 'duplicate.png'));
  for (const path of ['runtime/../outside.png', 'runtime/state.json', directory, 'runtime/alias/escape.png', 'runtime/duplicate.png', 'runtime/state.json:alternate.png']) {
    await assert.rejects(adapter.execute({ action: 'screenshot', path }), { status: 400 });
  }
  assert.equal(await readFile(outside, 'utf8'), 'untouched');
  assert.equal(commands.filter(args => args[0] === 'screenshot').length, 1);
});
