import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, rm, rename, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JsonStore, renameWithRetry } from '../workbuddy/connector/lib/json-store.mjs';
import { acquireStoreLock, storeLockAvailable } from '../workbuddy/connector/lib/store-lock.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { BackupStore } from '../workbuddy/connector/lib/backup-store.mjs';

const temporaryRoot = fileURLToPath(new URL('../.codex_tmp/', import.meta.url));
async function fixture(t) {
  await mkdir(temporaryRoot, { recursive: true });
  const dir = await mkdtemp(join(temporaryRoot, 'storage-test-'));
  t.after(async () => {
    assert.ok(resolve(dir).startsWith(resolve(temporaryRoot) + sep));
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, file: join(dir, 'workbench.json'), store: new JsonStore(join(dir, 'workbench.json'), normalizeState(), normalizeState, { snapshots: true }) };
}
test('保存冲突返回 409 并保留较新数据', async t => {
  const { store } = await fixture(t);
  const first = await store.replace(normalizeState({ account: '第一次' }), 'missing');
  const newer = await store.update(state => { state.account = '最新'; }, first.revision);
  await assert.rejects(store.replace(normalizeState({ account: '过期' }), first.revision), { status: 409 });
  assert.equal((await store.read()).revision, newer.revision);
});
test('并发写入串行化且不丢失记录', async t => {
  const { store } = await fixture(t);
  await Promise.all(Array.from({ length: 8 }, (_, i) => store.update(state => { state.records.push({ id: String(i), title: `记录 ${i}` }); })));
  assert.equal((await store.read()).value.records.length, 8);
});

const storeChild = (path, code, id = '0') => promisify(execFile)(process.execPath, ['--input-type=module', '-e',
  "import { JsonStore } from '" + new URL('../workbuddy/connector/lib/json-store.mjs', import.meta.url).href + "'; " +
  'const store = new JsonStore(process.argv[1], []); ' + code, path, id], { windowsHide: true, timeout: 15000 });

test('真实子进程写入时退出，多个进程并发恢复，回调不重复且备份连续', { timeout: 30000 }, async t => {
  const { file, dir } = await fixture(t);
  const store = new JsonStore(file, []);
  await store.replace(['before']);
  await assert.rejects(storeChild(file, "await store.update(rows => { rows.push('incomplete'); process.exit(37); });"), { code: 37 });
  const dead = JSON.parse(await readFile(file + '.lock', 'utf8'));
  assert.ok(dead.pid > 0 && dead.pid !== process.pid && dead.owner);
  assert.deepEqual((await store.read()).value, ['before']);
  const writes = await Promise.all(Array.from({ length: 5 }, (_, i) => storeChild(file,
    "await store.update(async rows => { rows.push(process.argv[2]); console.log('called'); await new Promise(done => setTimeout(done, 15)); });", String(i))));
  assert.ok(writes.every(write => write.stdout.trim() === 'called'));
  const result = (await store.read()).value;
  assert.equal(result[0], 'before');
  assert.deepEqual(result.slice(1).sort(), ['0', '1', '2', '3', '4']);
  assert.deepEqual(JSON.parse(await readFile(file + '.bak', 'utf8')), result.slice(0, -1));
  assert.deepEqual((await readdir(dir)).sort(), ['workbench.json', 'workbench.json.bak']);
});

test('锁身份不明、跨主机、进程存活或无法确认退出时保留原写锁', async t => {
  const { file } = await fixture(t), path = file + '.lock';
  const release = await acquireStoreLock(path, performance.now() + 1000);
  const own = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(await storeLockAvailable(path, () => false), false);
  await release(); await release();
  const dead = { ...own, pid: 2147483647 };
  for (const lock of ['', '{broken', { pid: dead.pid, createdAt: dead.createdAt }, { ...dead, host: own.host + '-other' },
    { ...dead, owner: '' }, { ...dead, createdAt: 'NaN' }, { ...dead, pid: 0 }, { ...dead, pid: -1 }]) {
    const raw = typeof lock === 'string' ? lock : JSON.stringify(lock);
    await writeFile(path, raw);
    assert.equal(await storeLockAvailable(path, () => false), false);
    assert.equal(await readFile(path, 'utf8'), raw);
  }
  await writeFile(path, JSON.stringify(dead));
  for (const result of [true, undefined, null]) assert.equal(await storeLockAvailable(path, () => result), false);
  let checks = 0;
  assert.equal(await storeLockAvailable(path, () => ++checks > 1), false);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), dead);
  assert.equal(await storeLockAvailable(path, () => false), true);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
});

test('回调或备份期间写锁变化，旧写入者停止提交并保留新锁', async t => {
  const { file } = await fixture(t), path = file + '.lock';
  const store = new JsonStore(file, []), write = store.atomicWrite.bind(store);
  await store.replace(['saved']);
  const replacement = JSON.stringify({ pid: process.pid, owner: 'other-owner' });
  for (const stage of ['callback', 'backup']) {
    store.atomicWrite = async (...args) => {
      await write(...args);
      if (stage === 'backup' && args[0] === file + '.bak') await writeFile(path, replacement);
    };
    await assert.rejects(store.update(async rows => {
      if (stage === 'callback') await writeFile(path, replacement);
      rows.push('stale');
    }), { status: 409 });
    assert.equal(await readFile(path, 'utf8'), replacement);
    assert.deepEqual((await store.read()).value, ['saved']);
    await rm(path);
  }
});

test('短列表和空列表精确替换旧列表，不写入尾部空项，备份仍是上一个版本', async t => {
  const { file } = await fixture(t);
  const store = new JsonStore(file, []);
  const before = Array.from({ length: 32 }, (_, id) => ({ id }));
  const first = await store.replace(before);
  const smaller = await store.replace([{ id: 99 }], first.revision);
  assert.deepEqual(smaller.value, [{ id: 99 }]);
  assert.deepEqual((await store.read()).value, smaller.value);
  assert.deepEqual(JSON.parse(await readFile(file + '.bak', 'utf8')), before);
  await store.replace([], smaller.revision);
  assert.equal(await readFile(file, 'utf8'), '[]');
  assert.deepEqual(JSON.parse(await readFile(file + '.bak', 'utf8')), smaller.value);
});

test('跨实例按调用次序写入，个别回调失败不阻塞排队任务', async t => {
  const { file } = await fixture(t);
  const stores = [new JsonStore(file, []), new JsonStore(file, [])];
  const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => stores[i % 2].update(list => {
    list.push(i);
    if (i === 4) throw new Error('isolated rejection');
    return i;
  })));
  assert.equal(results.filter(row => row.status === 'rejected').length, 1);
  assert.match(results[4].reason.message, /isolated rejection/);
  const expected = Array.from({ length: 20 }, (_, i) => i).filter(i => i !== 4);
  assert.deepEqual((await stores[0].read()).value, expected);
  assert.deepEqual(results.filter(row => row.status === 'fulfilled').map(row => row.value.result), expected);
});

test('等待时替换输入保持调用时的内容，旧版本写入仍被拒绝', async t => {
  const { file } = await fixture(t);
  const store = new JsonStore(file, []);
  const initial = await store.replace([{ id: 1 }]);
  const next = [{ id: 9 }];
  const write = store.update(list => { list.push({ id: 2 }); });
  const stale = store.replace([], initial.revision);
  const save = store.replace(next);
  next[0].id = 10;
  const conflict = assert.rejects(stale, { status: 409 });
  await Promise.all([write, conflict, save]);
  assert.deepEqual((await store.read()).value, [{ id: 9 }]);
});

test('同文件递归更新及时失败，不影响原记录读取或另一文件更新', { timeout: 3000 }, async t => {
  const { dir, file } = await fixture(t);
  const a = new JsonStore(file, []), b = new JsonStore(join(dir, 'different.json'), []);
  await a.update(async rows => {
    await assert.rejects(new JsonStore(file, []).replace(['nested']), { status: 409 });
    await b.update(async other => {
      await assert.rejects(a.update(() => {}), { status: 409 });
      other.push(2);
    });
    assert.deepEqual((await a.read()).value, []);
    rows.push(1);
  });
  assert.deepEqual((await a.read()).value, [1]);
  assert.deepEqual((await b.read()).value, [2]);
});
test('损坏的原文件不会被新保存覆盖', async t => {
  const { store, file } = await fixture(t);
  await writeFile(file, '{broken');
  await assert.rejects(store.replace(normalizeState()), /原数据未覆盖/);
  assert.equal(await readFile(file, 'utf8'), '{broken');
});
test('自动快照、手动备份和 .bak 可以读取', async t => {
  const { store, dir, file } = await fixture(t);
  await store.replace(normalizeState({ account: '备份前' }));
  await store.update(state => { state.account = '备份后'; });
  assert.equal(JSON.parse(await readFile(file + '.bak', 'utf8')).account, '备份前');
  const backups = new BackupStore(join(dir, 'backups'));
  const list = await backups.list(); assert.equal(list.length, 1);
  assert.equal((await backups.read(list[0].id)).state.account, '备份前');
  const manual = await backups.create((await store.read()).value, 'manual', '验证');
  assert.equal((await backups.read(manual.id)).state.account, '备份后');
});
test('历史工作区只接受完整内容的版本号，读取前一版与较早快照不影响现有文件',async t=>{
  const {store,file}=await fixture(t);
  assert.equal(await store.previousSnapshot('missing'),null);
  await writeFile(file,JSON.stringify(normalizeState({account:'旧版本'})));
  const first=await store.read();
  const second=await store.replace(normalizeState({account:'第二版'}),first.revision);
  assert.deepEqual(await store.previousSnapshot(first.revision),first.value);
  await store.update(s=>{s.account='第三版';});
  await store.update(s=>{s.account='第四版';});
  const current=await store.read();
  assert.deepEqual(await store.previousSnapshot(second.revision),second.value);
  assert.equal(await store.previousSnapshot('0'.repeat(64)),null);
  assert.equal(await store.previousSnapshot('not-an-id'),null);
  assert.deepEqual(await store.read(),current);
  const entries=await store.backups.list();
  const match=await Promise.all(entries.map(e=>store.backups.read(e.id)));
  const old=entries[match.findIndex(b=>b.state.account==='第二版')];
  await store.backups.create(second.value,'manual','无关手动备份');
  await writeFile(store.backups.path(old.id),'{');
  assert.equal(await store.previousSnapshot(second.revision),null);
  assert.equal((await store.read()).revision,current.revision);
});

test('备份编号不能越过目录', async t => {
  const { dir } = await fixture(t);
  await assert.rejects(new BackupStore(join(dir, 'backups')).read('../workbench.json'), { status: 400 });
});

test('Windows 短暂占用只退避重命名同一个完整临时文件，原内容保持到成功替换', async t => {
  const { dir, file } = await fixture(t);
  const temporary = join(dir, 'prepared.tmp');
  await writeFile(file, 'old receipt'); await writeFile(temporary, 'new receipt');
  const attempts = [], waits = [], transient = ['EPERM', 'EBUSY', 'EACCES'];
  await renameWithRetry(temporary, file, {
    platform: 'win32', wait: async milliseconds => { waits.push(milliseconds); },
    renameFile: async (source, destination) => {
      attempts.push([source, destination]);
      assert.equal(await readFile(source, 'utf8'), 'new receipt');
      assert.equal(await readFile(destination, 'utf8'), 'old receipt');
      if (attempts.length <= transient.length) throw Object.assign(new Error('simulated sharing lock'), { code: transient[attempts.length - 1] });
      await rename(source, destination);
    }
  });
  assert.deepEqual(waits, [10, 20, 40]);
  assert.deepEqual(attempts, Array.from({ length: 4 }, () => [temporary, file]));
  assert.equal(await readFile(file, 'utf8'), 'new receipt');
  await assert.rejects(readFile(temporary), { code: 'ENOENT' });
});

test('Windows 等待重命名期间丢失写锁，停止本次落盘并保留旧文件', async t => {
  const { dir, file } = await fixture(t);
  const temporary = join(dir, 'prepared.tmp');
  await writeFile(file, 'before'); await writeFile(temporary, 'new');
  let owner = true, attempts = 0;
  await assert.rejects(renameWithRetry(temporary, file, {
    platform: 'win32',
    wait: async () => { owner = false; },
    beforeRename: async () => { if (!owner) throw Object.assign(new Error('owner changed'), { status: 409 }); },
    renameFile: async () => { attempts++; throw Object.assign(new Error('sharing lock'), { code: 'EPERM' }); }
  }), { status: 409 });
  assert.equal(attempts, 1); assert.equal(await readFile(file, 'utf8'), 'before');
});

test('Windows 持续拒绝重命名会有界失败，保留原错误与原目标文件', async t => {
  const { dir, file } = await fixture(t);
  const temporary = join(dir, 'prepared.tmp');
  await writeFile(file, 'old receipt'); await writeFile(temporary, 'new receipt');
  const failure = Object.assign(new Error('persistent access denied'), { code: 'EACCES' });
  let attempts = 0; const waits = [];
  await assert.rejects(renameWithRetry(temporary, file, { platform: 'win32', wait: async milliseconds => { waits.push(milliseconds); }, renameFile: async () => { attempts++; throw failure; } }), error => error === failure);
  assert.equal(attempts, 8); assert.deepEqual(waits, [10, 20, 40, 80, 160, 160, 160]);
  assert.equal(await readFile(file, 'utf8'), 'old receipt');
  assert.equal(await readFile(temporary, 'utf8'), 'new receipt');
});

test('其他平台的权限问题和 Windows 非占用错误不重试', async () => {
  for (const [platform, code] of [['linux', 'EPERM'], ['win32', 'EIO'], ['win32', 'ENOENT']]) {
    let attempts = 0;
    const failure = Object.assign(new Error('not retryable'), { code });
    await assert.rejects(renameWithRetry('prepared.tmp', 'receipt.json', { platform, wait: async () => assert.fail('不应退避'), renameFile: async () => { attempts++; throw failure; } }), error => error === failure);
    assert.equal(attempts, 1);
  }
});

test('Windows 同一路径的轮询读取等待替换结束，其他路径仍可以读取', { skip: process.platform !== 'win32', timeout: 5000 }, async t => {
  const { dir, file } = await fixture(t);
  const temporary = join(dir, 'prepared.tmp');
  await writeFile(file, '{"version":1}');
  await writeFile(temporary, '{"version":2}');
  let resume, attempts = 0;
  const hold = new Promise(resolve => { resume = resolve; });
  const publishing = renameWithRetry(temporary, file, {
    wait: () => hold,
    renameFile: async (source, destination) => {
      if (++attempts === 1) throw Object.assign(new Error('sharing lock'), { code: 'EPERM' });
      await rename(source, destination);
    }
  });
  const reads = [file, join(dir, 'WORKBENCH.json')].map(path => new JsonStore(path, {}).read());
  try {
    assert.equal((await new JsonStore(temporary, {}).read()).value.version, 2);
  } finally { resume(); }
  await publishing;
  for (const row of await Promise.all(reads)) assert.equal(row.value.version, 2);
  assert.equal(attempts, 2);
});

test('替换失败后等待的操作继续运行，写入回调可读取原记录且只执行一次', { timeout: 5000 }, async t => {
  const { file } = await fixture(t);
  const store = new JsonStore(file, { version: 0 });
  await store.replace({ version: 1 });
  const failure = Object.assign(new Error('disk error'), { code: 'EIO' });
  const replace = renameWithRetry('prepared.tmp', file, { renameFile: async () => { throw failure; } });
  const read = store.read();
  await assert.rejects(replace, error => error === failure);
  assert.equal((await read).value.version, 1);
  let calls = 0;
  await store.update(async state => {
    calls++;
    state.version = (await new JsonStore(file, {}).read()).value.version + 1;
  });
  assert.equal(calls, 1);
  assert.equal((await store.read()).value.version, 2);
});
