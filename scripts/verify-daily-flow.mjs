// End-to-end scheduler exercise with isolated files, fake AI/media and fake
// platform events. No production data directory, credentials or browser. In
// every scenario only the services' own timers may drive production and review.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, readFile, appendFile, readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { DailyProduction } from '../server/daily-production.mjs';
import { AutomationService } from '../server/automation-service.mjs';
import { DouyinTracking } from '../server/douyin-tracking.mjs';
import { startPublishingSchedulers } from '../server/scheduler-lifecycle.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { shanghaiDay } from '../shared/automation-model.mjs';
import { BskWindowGuard } from '../lib/bsk-window-guard.mjs';
import { BskWindowJournal } from '../lib/bsk-window-journal.mjs';
import { withBskSession } from '../lib/bsk-session.mjs';

// The normal fixture injects faults and pauses on the fourth submission.
// Healthy controls exercise an uninterrupted schedule and growing batches.
const flags = new Set(process.argv.slice(2));
if ([...flags].some(flag => !['--soak', '--steady', '--month'].includes(flag)) ||
    (flags.has('--month') && flags.has('--soak'))) {
  throw new Error('Usage: node scripts/verify-daily-flow.mjs [--steady] [--soak] | --month');
}
const soak = flags.has('--soak');
const steady = flags.has('--steady') || flags.has('--month');
const days = flags.has('--month') ? 30 : 5;
const lastSubmitDay = steady ? days : 4;
const lastKnownDay = steady ? days : 3;
const base = resolve(fileURLToPath(new URL('../.codex_tmp/', import.meta.url)));
await mkdir(base, { recursive: true });
const root = await mkdtemp(join(base, 'daily-flow-'));
assert.equal(dirname(root), base);
assert.match(basename(root), /^daily-flow-[a-zA-Z0-9]{6}$/);
console.log('Isolated daily flow:', root);
globalThis.fetch = () => { throw new Error('Unexpected network request during offline fixture'); };
const hash = value => createHash('sha256').update(value).digest('hex');
const store = new JsonStore(join(root, 'workbench.json'), normalizeState({ account: '离线测试空间' }), normalizeState);
const start = Date.now(), speed = soak ? 10 : 0;
const tickMs = soak ? 30000 : 1000;
const polling = { production:0, collection:0, queue:0 };
const decoding = { production:0, collection:0, queue:0 };
function instrument(name, service, key) {
  const run = service[key].bind(service), read = service.store.read.bind(service.store);
  service[key] = async (...args) => { ++polling[name]; return run(...args); };
  service.store.read = async (...args) => { ++decoding[name]; return read(...args); };
}
const epoch = Date.parse('2026-10-01T00:00:00+08:00'), dayMs = 86400000;
const point = (day, hour, minute) => epoch + (day - 1) * dayMs + (hour * 60 + minute) * 60000;
let clock = point(1, 5, 50);
const now = () => clock + (Date.now() - start) * speed;
const iso = () => new Date(now()).toISOString();
const ordinal = (time = now()) => Math.floor((time - epoch) / dayMs) + 1;
const files = { log: join(root, 'events.jsonl'), report: join(root, 'verified.json') };
const counts = { collection:0, render:0, upload:0, submit:0, batches:0, proposals:0, reads:0, opened:0, closed:0, ackLoss:0, restarts:0 };
const log = async (event, fields = {}) => {
  await appendFile(files.log, JSON.stringify({ at:new Date().toISOString(), simulatedAt:iso(), event, ...fields }) + '\n');
};
const account = { accountId:'fixture-only', browserId:'simulated' };
const reference = 'https://www.douyin.com/video/12345';
const published = new Map();
let inWindow = false, daily, tracking, automation, windows, journal, activeSession;
const occupied = () => windows?.status().busy;
const history = { heldAfterDisconnect:0, lostCloseReplies:0, blockedBeforeCollection:0, statusReads:0 };
function resetGuard() {
  journal = new BskWindowJournal(root,async()=>{
    ++history.statusReads;
    return {pid:process.pid,browsers:[{instance_id:account.browserId}],sessions:activeSession ? [activeSession] : []};
  },{now});
  windows = new BskWindowGuard(journal);
}
async function finishWindow(kind) {
  assert.ok(activeSession && inWindow);
  inWindow=false;
  activeSession=undefined;
  ++counts.closed;
  await log('close',{kind});
}

// Only the protocol adapter is simulated. Use the actual reservation,
// prepare/claim sequence and durable window journal across service restarts.
async function simulatedWindow(kind, reservation, action) {
  assert.equal(inWindow,false,'overlapping simulated windows');
  if(kind!=='publish') assert.equal(typeof reservation,'function');
  let token;
  const command=async args=>{
    assert.equal(args[0],'session');
    if(args[1]==='request' && args[2]==='--prepare') {
      assert.ok(!token && !activeSession);
      token=args[3];
      return {};
    }
    if(args[1]==='start') {
      assert.ok(token && args.includes('--no-focus') && args.includes(token) && args.includes(account.browserId));
      assert.ok(!activeSession);
      inWindow=true;
      ++counts.opened;
      activeSession={browser_instance_id:account.browserId,session_id:'simulated-'+counts.opened};
      await log('open',{kind});
      return activeSession;
    }
    if(args[1]==='request' && args[2]===token && args[3]==='--claim')
      return {state:'active',session:activeSession};
    if(args[1]==='list') return activeSession?[activeSession]:[];
    assert.fail('unexpected simulated command');
  };
  const cooperation={
    async open(id){assert.equal(id,activeSession.session_id);},
    async close(){},
    async stop(id){
      assert.equal(id,activeSession.session_id);
      if(!steady && kind==='tracking' && ordinal()===1 && !history.lostCloseReplies) {
        ++history.lostCloseReplies;
        await log('simulated-close-interrupted',{kind});
        throw new Error('Simulated missing close response');
      }
      await finishWindow(kind);
    }
  };
  return withBskSession({windows,browserId:account.browserId,command,cooperation,name:'offline-'+kind,reservation,now},action);
}

const petPipeline = {
  async check() { return { ok:true, message:'Simulated environment' }; },
  async collect(settings, {guard,windowReservation}) {
    return simulatedWindow('collection',windowReservation,async()=>{
      await guard();
      assert.deepEqual(settings.referenceUrls, [reference]);
      ++counts.collection;
      await log('collect');
      return { at:iso(), sources:[{url:reference, title:'离线萌宠素材 ' + ordinal(), observedAt:iso(), summary:'用于验证调度的模拟题材 ' + ordinal()}] };
    });
  },
  async render(sources, output, { runId, settings, guard, onProgress }) {
    await guard();
    assert.ok(!inWindow && !occupied(),'browser held during render');
    await onProgress?.({message:'Offline fixture, no model call'});
    ++counts.render;
    assert.equal(sources.length, 1);
    const dir = join(output, runId);
    await mkdir(dir, { recursive:true });
    const asset = join(dir, 'video.mp4'), path = join(dir, 'generation.json');
    const bytes = Buffer.from('Synthetic scheduler fixture, not a video: ' + runId);
    const receipt = { status:'completed', path, runId, model:settings.model, inputHash:hash(runId),
      sourceHash:hash(JSON.stringify(sources)), storyHash:hash('story-'+runId), assetSha256:hash(bytes),
      shots:Array.from({length:4}, (_, i) => ({taskId:runId+'-'+i, sha256:hash('fixture-'+runId+'-'+i)})) };
    await writeFile(asset, bytes, {flag:'wx'});
    await writeFile(path, JSON.stringify(receipt), {flag:'wx'});
    await log('render', {runId, sha256:receipt.assetSha256});
    return { asset, title:'离线测试第 ' + ordinal() + ' 天', caption:'仅供模拟验收 ' + ordinal(), seconds:20, aiGenerated:true,
      contentDeclaration:'ai-generated', generationReceipt:receipt, audioVerification:{decoded:true,nonSilent:true,rmsDb:-18},
      motionVerification:{checked:true,passed:true} };
  }
};

const publisher = { get windows() {return windows;}, publish: ({approval}, hooks) => simulatedWindow('publish', hooks.windowReservation, async () => {
  const day = ordinal();
  assert.ok(day >= 1 && day <= lastSubmitDay);
  assert.equal(published.has(day), false, 'duplicate submission');
  assert.equal(approval.aiGenerated, true);
  assert.equal(approval.contentDeclaration, 'ai-generated');
  assert.equal(approval.accountId, account.accountId);
  assert.equal(approval.browserId, account.browserId);
  assert.equal(hash(await readFile(approval.asset)), approval.sha256);
  await hooks.guard(); await hooks.beforeUpload(); ++counts.upload;
  await hooks.uploaded(); await hooks.beforeSubmit();
  ++counts.submit;
  const latest = (await daily.store.read()).value.runs.at(-1);
  assert.ok(latest.submitStartedAt && latest.browserUpload.uploadedAt);
  assert.equal(latest.trigger, 'scheduler');
  const workId = String(7000000000000000000n + BigInt(day));
  published.set(day, {workId, id:latest.id});
  const responseLost = !steady && day === 4;
  await log('submit', {day, id:latest.id, responseLost});
  if (responseLost) throw new Error('Simulated connection loss after submit intent');
  return {message:'Simulated submission, review unknown', evidence:{simulation:true}};
}) };

const collectBatch = (targets,reservation) => simulatedWindow('tracking', reservation, async () => {
  assert.equal(occupied(), true);
  const day = ordinal();
  ++counts.batches;
  assert.equal(targets.length, Math.min(day, lastKnownDay));
  assert.equal(new Set(targets.map(row => row.ref)).size, targets.length);
  await log('batch', {day, targetCount:targets.length});
  return targets.map(target => {
    const submittedDay = ordinal(Date.parse(target.submitStartedAt));
    const {workId, id} = published.get(submittedDay);
    assert.equal(target.ref, 'daily:' + id);
    assert.equal(target.accountId, account.accountId);
    assert.ok(submittedDay <= lastKnownDay, 'uncertain submission must stay excluded');
    const url = 'https://www.douyin.com/video/' + workId;
    const observation = { accountId:account.accountId, workId, url, observedAt:iso(), reviewState:day === 1 ? 'pending' : 'published',
      metrics:day === 1 ? {} : {plays:day === 2 && submittedDay === 2 ? 0 : 100 * day + submittedDay, likes:0},
      evidence: {url, text:'Simulated read for '+workId} };
    if (target.boundWorkId) {
      ++counts.reads;
      assert.equal(target.boundWorkId, workId);
      return {ref:target.ref, observation};
    }
    ++counts.proposals;
    const caption = target.title + ' ' + target.caption;
    const bindingProof = { kind:'douyin-rendered-dom-v1', targetRef:target.ref, browserId:target.browserId,
      assetSha256:target.sha256, submittedAt:target.submitStartedAt, accountId:target.accountId, workId,
      cardTitle:caption, cardTime:target.submitStartedAt, previewTitle:caption, previewUrl:url,
      profileUrl:'https://www.douyin.com/user/self?modal_id=' + workId, cardMatches:1, profileMatches:1, stableSamples:3 };
    return { ref:target.ref, proposal:{ requiresExplicitBinding:true, bindingProof,
      candidate:{...observation, evidence:{url,text:JSON.stringify({bindingProof})}} } };
  });
});

// Drop an acknowledgement only after the workspace's atomic replacement.
// The next read must recognize the same observations without duplicating them.
const update = store.update.bind(store);
store.update = async (...args) => {
  const result = await update(...args);
  if (!steady && ordinal() === 3 && !counts.ackLoss && result.value.metrics.length >= 5) {
    ++counts.ackLoss;
    await log('dropped-workspace-ack');
    throw new Error('Simulated workspace acknowledgement lost');
  }
  return result;
};
async function boot(first = false) {
  resetGuard();
  automation = new AutomationService(root);
  automation.publisher = publisher;
  automation.workspace = store;
  daily = new DailyProduction(root, store, automation, {now, intervalMs:tickMs, petPipeline,
    renderNews:async () => { throw new Error('Unexpected news fallback'); }});
  tracking = new DouyinTracking(root, {workspace:store, automation, dailyProduction:daily, collectBatch, now, intervalMs:tickMs});
  if (first) {
    await automation.store.update(state => Object.assign(state.config, account, {verifiedAt:iso()}));
    await daily.store.update(state => Object.assign(state.config, account));
    await daily.productionSettings({productionMode:'ai-pet',petSettings:{
      model:'fixture',referenceUrls:[reference],firstFrames:[join(root,'fake.png')],duration:20,audioMode:'original-music'
    }}, (await daily.store.read()).revision);
  }
  instrument('production',daily,'run');
  instrument('collection',tracking,'tick');
  instrument('queue',automation,'tick');
  const failures = [];
  await startPublishingSchedulers({automation,dailyProduction:daily,douyinTracking:tracking}, () => false, msg => failures.push(msg));
  assert.deepEqual(failures, []);
  if (first) await daily.toggle({enabled:true,authorized:true},(await daily.store.read()).revision);
  await log('boot', {first, tickMs});
}
async function stop() {
  await Promise.all([automation?.stop(),daily?.stop(),tracking?.stop()]);
  assert.ok(!occupied() && !daily?.busy && !tracking?.busy);
  if (inWindow) assert.ok((await journal.passive()).cleanupPending);
}
async function restart() {
  await stop();
  await boot();
  ++counts.restarts;
}
async function advance(time) {
  if (!soak) { clock = time; return; }
  while (time > now()) {
    const ms = Math.max(1, Math.min(60000, Math.ceil((time - now()) / speed)));
    const report = { simulated:true, clock:'10x', start:new Date(start).toISOString(),
      at:new Date().toISOString(), simulatedAt:iso(), until:new Date(time).toISOString(), counts, polling, decoding,
      cpu:process.cpuUsage(), residentBytes:process.memoryUsage().rss, inWindow, reserved:occupied(), history };
    await writeFile(join(root,'progress.json'),JSON.stringify(report,null,2));
    await wait(ms);
  }
}
async function expect(predicate, reason) {
  const timeout = Date.now() + (soak ? 180000 : 20000);
  do {
    if (await predicate()) return;
    await wait(soak ? 1500 : 75);
  } while (Date.now() < timeout);
  const last = (await daily.store.read()).value.runs.at(-1);
  const recent = (await tracking.store.read()).value.automaticRuns?.at(-1);
  throw new Error([reason, last?.message, daily.error, tracking.error, recent?.message].filter(Boolean).join(' / '));
}
async function proveDay(day) {
  const [a, b, w] = await Promise.all([daily.store.read(),tracking.store.read(),store.read()]);
  const {runs, config} = a.value, {records, automaticRuns} = b.value;
  const count = Math.min(day, lastSubmitDay), identifiable = Math.min(day, lastKnownDay);
  assert.equal(runs.length, count);
  assert.equal(config.enabled, steady || day < lastSubmitDay);
  assert.equal(w.value.drafts.length, count);
  assert.equal(w.value.videos.length, count);
  assert.equal(new Set(runs.map(row => row.id)).size, count);
  assert.equal(new Set(runs.map(row => row.sha256)).size, count);
  for (const [i, run] of runs.entries()) {
    assert.equal(run.day, shanghaiDay(point(i+1, 6, 0)));
    assert.equal(run.trigger, 'scheduler');
    assert.equal(run.previewOnly, false);
    assert.equal(run.status, i >= identifiable ? 'uncertain' : 'submitted', run.message);
    assert.ok(run.browserUpload.uploadedAt && run.submitStartedAt);
    assert.equal(run.browserUpload.sha256, run.sha256);
    assert.equal(run.productionMode, 'ai-pet');
    assert.equal(run.contentDeclaration, 'ai-generated');
    assert.equal(run.sourceReferences.length,1);
    assert.equal(run.generationReceipt.shots.length,4);
    const draft = w.value.drafts.find(row => row.id === run.draftId);
    assert.equal(draft.sourceVideoId,run.videoId);
    const review = day === 1 ? 'pending' : 'published';
    if (i >= identifiable) {
      assert.ok(!run.platformWorkId && !draft.platformWorkId);
      continue;
    }
    assert.equal(run.platformWorkId, published.get(i+1).workId);
    assert.equal(run.platformReview.state, review);
    assert.equal(draft.platformWorkId,run.platformWorkId);
    assert.equal(draft.platformReview.state,review);
  }
  assert.equal(automaticRuns.length, day);
  assert.ok(automaticRuns.every(row => row.trigger === 'scheduler' && row.status === 'completed'), JSON.stringify(automaticRuns));
  assert.equal(records.length,identifiable);
  assert.equal(counts.batches,day);
  assert.equal(counts.proposals,identifiable);
  for (const row of records) {
    assert.equal(row.binding.source, 'automatic');
    assert.equal(row.projectedSequence, row.sequence);
    assert.ok(!row.projectionError);
  }
  // The first batch is still pending review. Later batches cover each known work.
  let expectedMetrics = 0;
  for (let d = 2; d <= day; ++d) expectedMetrics += Math.min(d, lastKnownDay);
  const pairs = new Set();
  const workDays = new Map([...published].map(([n, row]) => [row.workId, n]));
  for (const metric of w.value.metrics) {
    const postDay = workDays.get(metric.platformWorkId);
    const captureDay = ordinal(Date.parse(metric.collectedAt));
    assert.ok(postDay >= 1 && postDay <= identifiable && postDay <= captureDay);
    assert.ok(captureDay >= 2 && captureDay <= day);
    assert.equal(metric.draftId, runs[postDay - 1].draftId);
    assert.equal(metric.sourceTarget, 'daily:' + runs[postDay - 1].id);
    assert.equal(metric.date, shanghaiDay(Date.parse(metric.collectedAt)));
    assert.equal(metric.plays, captureDay === 2 && postDay === 2 ? 0 : 100 * captureDay + postDay);
    assert.equal(metric.likes, 0);
    pairs.add(postDay + ':' + captureDay);
  }
  assert.equal(pairs.size, expectedMetrics);
  assert.equal(w.value.metrics.length, expectedMetrics);
  assert.equal(new Set(w.value.metrics.map(row => row.id)).size, expectedMetrics);
  if (day >= 2) assert.ok(w.value.metrics.some(row => row.plays === 0 && row.likes === 0));
  assert.equal(counts.ackLoss, !steady && day >= 3 ? 1 : 0);
  for (const name of ['collection','render','upload','submit']) assert.equal(counts[name], count);
  assert.equal(counts.opened, 2*count + day);
  const pendingClose = !steady && day === 1;
  assert.equal(counts.closed, counts.opened - Number(pendingClose));
  assert.equal(inWindow, pendingClose);
  assert.equal((await journal.passive()).cleanupPending, pendingClose);
  assert.ok(!occupied());
  await log('verified-day', {day, statuses:runs.map(row => row.status), reviews:runs.map(row => row.platformReview?.state), metrics:expectedMetrics, counts});
  console.log('PASS simulated day', day, 'metrics', expectedMetrics, 'batches', counts.batches, 'submissions', counts.submit);
}
try {
  await boot(true);
  for (let day = 1; day <= days; day++) {
    if (!steady && (day === 2 || day === 5)) {
      await advance(point(day,5,30));
      await restart();
    }
    let releaseTestWindow;
    if (!steady && day === 3) releaseTestWindow=await windows.acquire();
    await advance(point(day,6,0));
    if (!steady && (day === 2 || day === 3)) {
      await expect(()=>!daily.busy && (day===2 ? /尚未确认关闭/ : /使用窗口/).test(daily.executionWait),
        'production did not wait for occupied window');
      assert.equal((await daily.store.read()).value.runs.length,day-1);
      assert.equal(counts.collection,day-1);
      assert.equal(counts.submit,day-1);
      ++history.blockedBeforeCollection;
      await log('production-blocked-before-claim',{day,reason:daily.executionWait});
      if(day===2) {
        assert.equal(inWindow,true);
        assert.ok(history.statusReads>=1);
        ++history.heldAfterDisconnect;
        await finishWindow('tracking');
      } else await releaseTestWindow();
    }
    if (day <= lastSubmitDay) await expect(async () => {
      const rows = (await daily.store.read()).value.runs;
      return rows.length === day && !daily.busy && !['rendering','publishing','selecting'].includes(rows.at(-1).status);
    }, 'production timed out');
    if (!steady && (day === 3 || day === 4)) {
      await advance(point(day,6,15));
      await restart();
    }
    await advance(point(day,6,30));
    await expect(async () => (await tracking.store.read()).value.automaticRuns?.length === day && !tracking.busy, 'tracking timed out');
    await proveDay(day);
  }
  await advance(point(days,6,40));
  await wait(tickMs + 100);
  assert.equal(counts.batches, days);
  assert.equal(counts.submit, lastSubmitDay);
  await stop();
  assert.equal(counts.restarts, steady ? 0 : 4);
  assert.equal(history.blockedBeforeCollection, steady ? 0 : 2);
  assert.equal(history.heldAfterDisconnect, steady ? 0 : 1);
  assert.equal(history.lostCloseReplies, steady ? 0 : 1);
  if (!steady) assert.ok(history.statusReads >= 2);
  assert.ok(!activeSession);
  for (const name of ['automation','daily-production','douyin-tracking','background-services']) {
    const left = (await readdir(join(root,name))).filter(path => path.endsWith('.lock'));
    assert.deepEqual(left,[]);
  }
  const report = { simulated:true, realPlatformCalls:0, clock:soak ? '10x' : 'step', tickMs, start:new Date(start).toISOString(),
    end:new Date().toISOString(), counts, history, polling, decoding, days, steady,
    results:steady ? Array.from({length:days}, (_, i) => i ? 'published' : 'pending') : ['pending','published','lost-ack-reconciled','uncertain','paused-with-daily-tracking'] };
  if (soak) {
    for (const key of Object.keys(polling)) {
      assert.ok(polling[key] > 1000, 'expected production-length timer history for ' + key);
      assert.ok(decoding[key] < polling[key], 'expected fewer ledger decodes than idle polls for ' + key);
    }
  }
  await writeFile(files.report, JSON.stringify(report,null,2), {flag:'wx'});
  console.log('PASS', JSON.stringify(report));
} catch (error) {
  await log('failure', {message:error.message, stack:error.stack, counts});
  throw error;
} finally { await stop(); }
