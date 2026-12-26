// Two independent Node processes per synthetic queue. Real service timers,
// execution leases and filesystem transactions, no network or browser calls.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, appendFile, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { AutomationService } from '../server/automation-service.mjs';
import { DailyProduction } from '../server/daily-production.mjs';
import { BskWindowGuard } from '../lib/bsk-window-guard.mjs';
import { publishGraceMinutes, shanghaiDay } from '../shared/automation-model.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';

const self = fileURLToPath(import.meta.url);
const scratch = join(dirname(dirname(self)), '.codex_tmp');
const cases = ['queue', 'collision', 'existing', 'interruption'];
const receiptCases = ['stale-approval','upload-exit','upload-change','reply-conflict','pause-after-click'];
const checkReceipts = process.argv[2] === '--receipts';
const checkExpiry = process.argv[2] === '--expiry';
const exitsEarly = mode => mode === 'interruption' || mode === 'upload-exit';
const changesWhileRunning = mode => mode === 'upload-change' || mode === 'reply-conflict';
const binding = { accountId: 'fixture', browserId: 'offline', verifiedAt: new Date().toISOString() };
globalThis.fetch = () => { throw new Error('Network access in isolated publication test'); };

function fixture(root) {
  const queue = new AutomationService(root);
  const workspace = new JsonStore(join(root,'workspace.json'), normalizeState(), normalizeState);
  const daily = new DailyProduction(root, workspace, queue, {
    renderNews: async () => assert.fail('No daily video should be rendered')
  });
  queue.publisher = { publish: async () => assert.fail('No live publisher in this test') };
  daily.syncSource = async () => assert.fail('No daily collection in this test');
  return { daily, queue };
}

async function prepare(base, mode) {
  const root = join(base, mode), { daily, queue } = fixture(root);
  const inbox = join(root, 'inbox'), asset = join(root, 'fixture.mp4');
  await mkdir(inbox, { recursive: true });
  await writeFile(asset, 'Not media. Offline queue test ' + mode);
  await queue.store.update(state => Object.assign(state.config, binding, { folder: inbox }));
  const { id } = await queue.importDraft({
    draftId:'offline-' + mode, title:'离线排期测试', asset, caption:'模拟回执', contentDeclaration:'ai-generated', aiGenerated:true
  }, (await queue.store.read()).revision);
  const snapshot = await queue.snapshot();
  const scheduledAt = snapshot.readySuggestedAt;
  await queue.approve(id, { reviewed:true, accountId:binding.accountId, title:'离线排期测试', caption:'模拟回执',
    contentDeclaration:'ai-generated', scheduleMode:'when-ready', scheduledAt }, snapshot.revision);
  await queue.start();
  try { await queue.toggle(true, (await queue.store.read()).revision); }
  finally { await queue.stop(); }
  const day = shanghaiDay(Date.parse(scheduledAt));
  const startTime = new Date(Date.parse(scheduledAt) + 28800000).toISOString().slice(11, 16);
  // Only the isolated fixture can seed contradictory legacy states. The
  // normal enable paths reject them. Both timer callbacks must stay safe.
  if (mode === 'collision') await daily.store.update(state => Object.assign(state.config, binding, {
    enabled:true, startTime, firstDay:day, executionDate:day, executionMode:'once', authorizedAt:new Date().toISOString()
  }));
  if (mode === 'existing') await daily.store.update(state => {
    state.runs.push({ id:randomUUID(), status:'submitted', binding, day, trigger:'scheduler', previewOnly:false,
      startedAt:scheduledAt, submitStartedAt:scheduledAt, message:'SIMULATED prior submission' });
  });
  if (mode === 'stale-approval') await queue.store.update(state => {
    state.items[0].submittedAt = new Date().toISOString();
    state.items[0].receipt = { id:'previous' };
  });
  return { mode, id, scheduledAt };
}

async function runWorker({ base, token, mode, number }) {
  assert.ok(process.send && [...cases,...receiptCases].includes(mode) && [0,1].includes(number));
  assert.equal(dirname(base), scratch);
  assert.match(basename(base), /^publication-race-[a-zA-Z0-9]{6}$/);
  assert.equal(await realpath(base), join(await realpath(scratch), basename(base)));
  assert.equal(await readFile(join(base,'run-id'),'utf8'), token);
  const root = join(base, mode);
  assert.equal(await realpath(root), join(await realpath(base), mode));
  const { queue, daily } = fixture(root), windows = new BskWindowGuard();
  const counts = { queue:0, daily:0, waits:0 };
  const changeFromParent = () => new Promise((resolve,reject) => {
    const timeout = setTimeout(() => reject(new Error('The fixture parent did not acknowledge the change')),15000);
    process.once('message', reply => {
      clearTimeout(timeout);
      if (reply === 'changed') resolve(); else reject(new Error('Unexpected fixture response'));
    });
    process.send('change-record');
  });
  const log = async (event, id) => appendFile(join(root, 'events-' + number + '.jsonl'),
    JSON.stringify({ event, id, at: new Date().toISOString(), pid: process.pid }) + '\n');
  const qTick = queue.tick.bind(queue), dTick = daily.run.bind(daily);
  queue.tick = async (...args) => {
    ++counts.queue;
    await qTick(...args);
    if (queue.executionWait) ++counts.waits;
  };
  daily.run = async (...args) => { ++counts.daily; return dTick(...args); };
  daily.syncSource = async () => { await log('unexpected-collection'); throw new Error('Unexpected daily production'); };
  queue.publisher = { windows, publish: async (item, hooks) => {
    const release = await windows.claim(hooks.windowReservation);
    try {
      assert.equal(item.approval.accountId, binding.accountId);
      assert.equal(item.approval.contentDeclaration, 'ai-generated');
      await log('open',item.id);
      await wait(1200);
      await hooks.beforeUpload();
      await log('upload',item.id);
      if (mode === 'upload-exit') process.exit(77);
      await wait(800);
      await hooks.uploaded();
      if (mode === 'upload-change') await changeFromParent();
      await hooks.beforeSubmit();
      await hooks.guard();
      await log('submit',item.id);
      if (mode === 'reply-conflict' || mode === 'pause-after-click') await changeFromParent();
      if (mode === 'interruption') process.exit(77);
      await wait(600);
      return { message: 'Simulated acknowledgement', evidence: { simulated:true, id:item.id } };
    } finally { release(); await log('close',item.id); }
  } };
  await queue.start();
  await daily.start();
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await Promise.all([queue.stop(), daily.stop()]);
    assert.ok(!queue.busy && !daily.busy && !windows.status().busy);
    await writeFile(join(root, 'polls-' + number + '.json'), JSON.stringify({counts, queueError:queue.lastError,
      executionWait:queue.executionWait, dailyError:daily.error}));
    if (process.connected) process.disconnect();
  };
  process.on('message', message => { if (message === 'stop') void stop(); });
  process.once('disconnect', stop);
  process.send('ready');
}

function spawnWorker(input) {
  const child = fork(self, ['--worker'], { windowsHide:true, execArgv:[] });
  const exit = new Promise(resolve => child.once('exit', code => resolve(code)));
  const ready = new Promise((resolve, reject) => {
    child.once('message', reply => reply === 'ready' ? resolve() : reject(new Error('Unexpected worker message')));
    child.once('error', reject);
    child.once('exit', code => reject(new Error('Worker exited before starting timers: ' + code)));
  });
  const changes = [];
  child.on('message', message => {
    if (message !== 'change-record') return;
    // Exercise a genuinely separate writer while the publisher is awaiting
    // a result. Never access a queue outside this run's private directory.
    const task = (async () => {
      const {queue} = fixture(join(input.base,input.mode));
      const {value,revision} = await queue.store.read();
      assert.equal(value.items.length,1);
      assert.equal(value.items[0].status,'running');
      if (input.mode === 'pause-after-click') await queue.toggle(false,revision);
      else await queue.store.update(state => {
        const [row] = state.items;
        assert.ok(row.browserUpload.uploadedAt);
        if (input.mode === 'upload-change') row.browserUpload.sha256='e'.repeat(64);
        else {
          assert.equal(input.mode,'reply-conflict');
          assert.ok(row.submitStartedAt);
          row.evidence = {id:'parallel'};
        }
      },revision);
      child.send('changed');
    })();
    task.catch(() => { if (child.connected) child.send('change-failed'); });
    changes.push(task);
  });
  child.send(input);
  return { ready, exit, child, mode:input.mode, changes };
}

async function verify(base, { mode, id, scheduledAt }, workers) {
  const root = join(base,mode), { queue, daily } = fixture(root);
  const codes = await Promise.all(workers.filter(worker => worker.mode === mode).map(worker => worker.exit));
  assert.deepEqual(codes.sort(), exitsEarly(mode) ? [0,77] : [0,0]);
  const changes=workers.filter(worker=>worker.mode===mode).flatMap(worker=>worker.changes);
  await Promise.all(changes);
  assert.equal(changes.length,changesWhileRunning(mode) || mode === 'pause-after-click' ? 1 : 0);
  const events = [], timers = [];
  for (const name of await readdir(root)) {
    if (/^events-\d.jsonl$/.test(name))
      events.push(...(await readFile(join(root,name),'utf8')).trim().split('\n').map(line => JSON.parse(line)));
    if (/^polls-\d.json$/.test(name))
      timers.push(JSON.parse(await readFile(join(root,name),'utf8')));
  }
  assert.equal(timers.length, exitsEarly(mode) ? 1 : 2);
  assert.ok(timers.every(t => t.counts.queue >= 2 && t.counts.daily >= 2));
  if (changesWhileRunning(mode)) {
    const problems=timers.map(t=>t.queueError).filter(Boolean);
    assert.equal(problems.length,1);
    assert.match(problems[0],/执行记录.*变化/);
  } else assert.ok(timers.every(t => !t.queueError), JSON.stringify(timers));
  if (mode === 'existing') assert.ok(timers.some(t => t.counts.waits > 0));
  if (mode !== 'existing' || checkExpiry) assert.ok(timers.every(t => !t.executionWait));
  const actions = ['existing','stale-approval'].includes(mode) ? [] : ['open','upload'];
  if (actions.length && !['upload-exit','upload-change'].includes(mode)) actions.push('submit');
  if (actions.length && !exitsEarly(mode)) actions.push('close');
  assert.deepEqual(events.map(row => row.event), actions, mode);
  for (const row of events) {
    assert.equal(row.id, id);
    const elapsed = Date.parse(row.at) - Date.parse(scheduledAt);
    assert.ok(elapsed >= 0 && elapsed < 600000);
  }
  const beforeRestart = (await queue.store.read()).value.items[0].status;
  // The surviving worker must notice a lost owner, even without a restart.
  if (exitsEarly(mode) || changesWhileRunning(mode)) assert.equal(beforeRestart, 'uncertain');
  // A restart must neither reissue the action nor change its recorded outcome.
  await queue.start();
  await queue.stop();
  const after = (await queue.store.read()).value;
  const [item] = after.items;
  assert.equal(after.items.length, 1);
  assert.equal(item.id, id);
  assert.equal(item.status, beforeRestart);
  const heldStatus = checkExpiry ? 'missed' : 'approved';
  if (receiptCases.includes(mode)) assert.equal(after.config.enabled,false);
  if (exitsEarly(mode)) {
    assert.equal(after.config.enabled,false);
    assert.ok(item.browserUpload?.startedAt && !item.evidence);
    assert.equal(!!item.submitStartedAt,mode==='interruption');
  } else if (mode === 'existing') {
    assert.equal(item.status,heldStatus);
    assert.ok(!item.submitStartedAt && !item.browserUpload);
  } else if (mode === 'stale-approval') {
    assert.equal(item.status,'approved');
    assert.deepEqual(item.receipt,{id:'previous'});
    assert.equal(after.events.filter(e=>e.itemId===id && /自动发布已暂停/.test(e.message)).length,1);
  } else if (changesWhileRunning(mode)) {
    assert.equal(item.receiptConflict.expected.browserUpload.sha256,item.approval.sha256);
    if (mode === 'upload-change') {
      assert.equal(item.browserUpload.sha256,'e'.repeat(64));
      assert.ok(!item.submitStartedAt && !item.evidence);
    } else {
      assert.deepEqual(item.evidence,{id:'parallel'});
      assert.deepEqual(item.receiptConflict.observed,{simulated:true,id});
    }
  } else {
    assert.equal(item.status,'submitted');
    assert.deepEqual(item.evidence, { simulated:true, id });
  }
  const production = (await daily.store.read()).value;
  assert.deepEqual(production.runs.map(run => run.status),
    mode === 'existing' ? ['submitted'] : mode === 'collision' ? ['failed'] : []);
  if (mode === 'collision') {
    assert.equal(production.runs[0].trigger, 'scheduler');
    assert.match(production.runs[0].message, /旧队列启用/);
  }
  assert.equal(production.config.enabled, false);
  assert.deepEqual((await readdir(queue.directory)).filter(name => name.endsWith('.lock')), []);
  return { mode, id, scheduledAt, codes, beforeRestart, status:item.status, timers, events };
}

async function main() {
  await mkdir(scratch, {recursive:true});
  const base = await mkdtemp(join(scratch,'publication-race-')), token = randomUUID();
  const started = new Date().toISOString();
  console.log('Offline publication test', base);
  await writeFile(join(base,'run-id'),token,{flag:'wx'});
  // Stagger receipt faults so independent writers never share fixture data
  // and this extended pass needs only two child processes at a time.
  const groups = checkReceipts ? receiptCases.map(mode => [mode]) : [cases];
  const plans = [], results = [];
  for (const group of groups) {
    const current = [], workers = [];
    for (const mode of group) current.push(await prepare(base,mode));
    plans.push(...current);
    await writeFile(join(base,'plans.json'),JSON.stringify(plans,null,2));
    console.log('Scheduled', current.map(row => [row.mode,row.scheduledAt]));
    const extra = checkExpiry ? publishGraceMinutes * 60000 : 0;
    try {
      for (const { mode } of current)
        for (const number of [0,1]) workers.push(spawnWorker({base,token,mode,number}));
      await Promise.all(workers.map(worker => worker.ready));
      const end = Math.max(...current.map(row => Date.parse(row.scheduledAt))) + 80000 + extra;
      assert.ok(end > Date.now() && end < Date.now() + 300000 + extra);
      await wait(end - Date.now());
    } finally {
      for (const {child} of workers) if (child.connected) child.send('stop');
      await Promise.all(workers.map(worker => worker.exit));
    }
    for (const plan of current) results.push(await verify(base,plan,workers));
    await writeFile(join(base,'progress.json'),JSON.stringify({simulated:true,started,results},null,2));
  }
  const report = { started, finished:new Date().toISOString(), simulated:true, platformCalls:0, checkExpiry, checkReceipts, results };
  await writeFile(join(base,'verified.json'),JSON.stringify(report,null,2),{flag:'wx'});
  console.log('PASS', results.map(row => [row.mode,row.beforeRestart,row.status,row.events.length]));
}

if (process.send && process.argv[2] === '--worker') {
  process.once('message', input => runWorker(input).catch(error => { console.error(error); process.exit(1); }));
} else {
  assert.equal(process.argv.length, checkExpiry || checkReceipts ? 3 : 2);
  await main();
}
