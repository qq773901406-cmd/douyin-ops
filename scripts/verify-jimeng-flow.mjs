// Standalone offline integration test. The four color patterns and their audio
// are decoded for real. Approval, browser, account, and platform responses are
// deliberately synthetic, and can only be used inside this new temporary root.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { mock } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { hashFile } from '../lib/fs-utils.mjs';
import { resolveMediaPython } from '../lib/python-runtime.mjs';
import { mediaEncoder } from '../lib/media-encoder.mjs';
import { handoff, readJson } from '../lib/jimeng-publish-handoff.mjs';
import { inspectJimengWorkflow } from '../lib/jimeng-workflow-status.mjs';
import { AutomationService } from '../server/automation-service.mjs';
import { DailyProduction } from '../server/daily-production.mjs';
import { DouyinTracking } from '../server/douyin-tracking.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { shanghaiDay } from '../shared/automation-model.mjs';
import { start, stop } from '../tests/workbench-http.fixture.mjs';
import { indexWorkflow } from '../tests/fixtures/jimeng-index.mjs';

assert.ok(process.argv.slice(2).every(value => ['--wall','--lost-enable'].includes(value)), 'Use --wall or --lost-enable');
const loseEnable = process.argv.includes('--lost-enable');
const wall = process.argv.includes('--wall');
const projectRoot = resolve(fileURLToPath(new URL('../', import.meta.url)));
const tmp = join(projectRoot, '.codex_tmp');
await mkdir(tmp, { recursive:true });
const dir = await mkdtemp(join(tmp, 'jimeng-flow-'));
assert.equal(dirname(await realpath(dir)), await realpath(tmp));
assert.ok(basename(dir).startsWith('jimeng-flow-'));
const run = (file, args) => execFileSync(file, args, { cwd:dir, windowsHide:true, timeout:180000,
  maxBuffer:4 * 1024 * 1024, encoding:'utf8' });
const python = run(resolveMediaPython({projectRoot}), ['-X','utf8','-B','-c','import sys;print(sys.executable)']).trim();
const encoder = await mediaEncoder();
const ffmpeg = isAbsolute(encoder) ? encoder : run(python, ['-X','utf8','-B','-c',
  "import shutil,sys;print(shutil.which(sys.argv[1]) or '')",encoder]).trim();
assert.ok(isAbsolute(python) && isAbsolute(ffmpeg), 'A local Python and FFmpeg installation is required');
const iso = () => new Date().toISOString();
const report = { simulation:true, loseEnable, productionUsed:false, platformRequests:0, syntheticApproval:true,
  scheduler:wall ? 'real-time-with-test-publisher' : 'stepped-test-clock', startedAt:iso(), stages:[] };
const save = (path, data) => writeFile(path, JSON.stringify(data,null,2)+'\n');
const record = async (stage, data = {}) => {
  report.stages.push({stage, at:iso(), ...data});
  await save(join(dir,'progress.json'), report);
  console.log('PASS fixture', stage);
};
console.log('Offline Jimeng integration test', dir);
const account = { accountId:'FIXTURE-ONLY', browserId:'no-browser-fixture' };
const inbox = join(dir,'inbox');
await mkdir(inbox);
const sources = [];
for (let shot=1;shot<=4;shot++) {
  const path = join(dir,'pattern-'+shot+'.mp4');
  const original = shot<3 ? path : join(dir,'original-'+shot+'.mp4');
  run(ffmpeg, ['-hide_banner','-v','error','-nostdin','-n','-f','lavfi','-i',
    'testsrc2=s=480x832:r='+(shot<3 ? 16 : 24)+':d=5','-vf','hue=h='+75*shot,
    '-an','-c:v','libx264','-preset','veryfast','-pix_fmt','yuv420p',original]);
  if (original!==path) {
    const row = JSON.parse(run(python,['-X','utf8','-B',join(projectRoot,'tools','pet_video','prepare.py'),
      '--source',original,'--sha256',await hashFile(original),'--shot',String(shot),'--out',path,'--ffmpeg',ffmpeg]));
    assert.equal(row.download.sha256,await hashFile(original));
    assert.equal(row.sha256,await hashFile(path));
    sources.push(row);
  } else sources.push({shot,path,sha256:await hashFile(path)});
}
assert.equal(new Set(sources.map(source => source.sha256)).size,4);
const asset = join(dir,'assembled-test.mp4');
const config = join(dir,'render.json');
await save(config,{clips:sources.map(s=>s.path),output:asset,fit:'contain',duration:20});
run(python,['-X','utf8','-B',join(projectRoot,'tools','pet_video','assemble.py'),'--config',config,'--ffmpeg',ffmpeg]);
const assembly = join(dir,'assembly-verification.json');
const receipt = await readJson(assembly);
const assetSha256 = await hashFile(asset);
assert.equal(receipt.sha256,assetSha256);
assert.equal(receipt.audioVerification.passed,true);
assert.deepEqual(receipt.sourceHashes,sources.map(s=>s.sha256));
assert.ok(receipt.editVerification.passed && receipt.editVerification.comparedFrames === 320);
await record('assembled-test-patterns',{assetSha256,frames:receipt.video.frames,seconds:receipt.video.seconds,
  rmsDb:receipt.audioVerification.rmsDb,comparedFrames:receipt.editVerification.comparedFrames});

const quality = join(dir,'fixture-review.json');
await save(quality,{version:1,simulation:true,assetSha256,reviewedAt:iso(),visualPassed:true,
  watermarksPreserved:true,continuityPassed:true,notes:['Synthetic fixture only. No human review or authorization.']});
const manifest = {version:1,id:'fixture-'+randomUUID(),originalRunId:randomUUID(),runtimeDir:dir,asset,assetSha256,sources,
  accountId:account.accountId,title:'隔离测试色卡',caption:'本机模拟流程',tags:'#测试素材',
  visibility:'public',contentDeclaration:'ai-generated',authorization:{scope:'publish-completed-video-once',
    targetAccountId:account.accountId,confirmed:true,authorizedAt:iso(),userInstruction:'TEST FIXTURE ONLY - no real publication authorized'},
  verification:{assemblyReport:{path:assembly,sha256:await hashFile(assembly)},qualityReview:{path:quality,sha256:await hashFile(quality)}},
  tools:{python,ffmpeg},publicationState:join(dir,'publication-state.json')};
const fixture = await indexWorkflow({dir,manifest,renderFrame:(source,target) =>
  run(ffmpeg,['-hide_banner','-v','error','-nostdin','-n','-i',source.download?.path ?? source.path,
    '-frames:v','1','-update','1',target])});
const renderReview = label => {
  const output = join(dir,label);
  run(python,['-X','utf8','-B',join(projectRoot,'tools','pet_video','review.py'),
    '--index',join(dir,'jimeng-workflow','index.json'),'--out',output,'--ffmpeg',ffmpeg]);
  return readJson(join(output,'diagnostics.json'));
};
const offline = await renderReview('review');
assert.ok(offline.technicalReady && !offline.visualReviewPerformed && !offline.remoteChecked);
assert.deepEqual(offline.shots.map(row=>row.conversion?.comparedFrames ?? 0),[0,0,80,80]);
assert.deepEqual(offline.shots.map(row=>row.frameMatch.nearest),[1,2,3,4]);
await record('offline-review',{sourceCount:offline.available,technicalReady:offline.technicalReady});
const status = async expected => {
  const current = await inspectJimengWorkflow(dir);
  assert.equal(current.sourceCount,4,JSON.stringify(current));
  assert.equal(current.publication,expected,JSON.stringify(current));
  assert.equal(current.generationObservationFresh,false);
  return current;
};
await status('no-receipt');
const retry = fixture.state.shot3;
const result = await readJson(retry.lastContinuationResult);
await save(retry.lastContinuationResult,{...result,status:'uncertain'});
let requests = 0;
await assert.rejects(handoff(manifest,{command:'enqueue',fetchImpl:async()=>{requests++;}}));
assert.equal(requests,0);
await save(retry.lastContinuationResult,{...result,downloadSha256:sources[3].download.sha256});
const mismatch = await renderReview('review-mismatch');
assert.equal(mismatch.shots[2].availability,'unverified');
assert.equal(mismatch.technicalReady,false);
assert.equal((await inspectJimengWorkflow(dir)).sourceCount,3);
await assert.rejects(handoff(manifest,{command:'enqueue',fetchImpl:async()=>{requests++;}}));
assert.equal(requests,0);
await save(retry.lastContinuationResult,result);
await record('uncertain-shot-and-mismatched-download-blocked-before-http');

// The loopback server is stopped immediately after handoff. Browser discovery
// never reaches the server, and the server itself has a nonexistent CLI path.
const queue = new AutomationService(dir);
await queue.store.update(state => Object.assign(state.config,{...account,verifiedAt:iso(),folder:inbox}));
const {child,base} = await start('127.0.0.1',dir);
const writes = [];
let dropped = false, entry;
try {
  const init = await fetch(new URL('/api/state',base),{method:'PUT',redirect:'error',
    headers:{Origin:base,'If-Match':'missing','Content-Type':'application/json'},
    body:JSON.stringify({account:'合成验收测试空间',drafts:[]})});
  assert.equal(init.status,200);
  const execute = command => handoff(manifest,{command,baseURL:base,fetchImpl:async (url,options)=>{
    assert.equal(url.origin,base);
    if (url.pathname === '/api/automation/browsers') {
      assert.equal(options.method,'GET');
      return Response.json({browsers:[{id:account.browserId}]});
    }
    if (options.method !== 'GET') writes.push(url.pathname);
    const response = await fetch(url,options);
    if (!dropped && url.pathname === '/api/automation/import-draft' && response.ok) {
      await response.arrayBuffer();
      dropped = true;
      throw new Error('Fixture lost import acknowledgement');
    }
    if (loseEnable && url.pathname === '/api/automation/toggle' && response.ok) {
      await response.arrayBuffer();
      throw new Error('Fixture lost enable acknowledgement');
    }
    return response;
  }});
  const ready = await execute('inspect');
  assert.equal(ready.status,'ready');
  assert.equal(ready.measured.edit.comparedFrames,320);
  assert.equal(ready.measured.audio.passed,true);
  assert.deepEqual(ready.measured.conversions.map(row=>[row.shot,row.sourceFps,row.comparedFrames]),[[3,24,80],[4,24,80]]);
  await record('original-frame-mapping',{conversions:ready.measured.conversions});
  assert.deepEqual(writes,[]);
  await assert.rejects(execute('enqueue'),err=>err.uncertain && /lost import/.test(err.message));
  assert.equal(dropped,true);
  const imported = (await queue.store.read()).value.items;
  assert.equal(imported.length,1);
  assert.equal(imported[0].status,'pending');
  await status('uncertain');
  if (loseEnable) {
    await assert.rejects(execute('enqueue'),err=>err.uncertain && /lost enable/.test(err.message));
    const {config,items} = (await queue.store.read()).value;
    assert.equal(items.length,1);
    assert.equal(config.enabled,true);
    const [row] = items;
    entry = {draftId:row.sourceDraftId, status:row.status, scheduledAt:row.scheduledAt, queueItemId:row.id};
  } else {
    entry = await execute('enqueue');
    assert.equal(entry.publicationSubmittedByCommand,false);
  }
  assert.equal(entry.status,'approved');
  assert.equal(entry.queueItemId, imported[0].id);
  assert.deepEqual(writes,['/api/state','/api/automation/import-draft',
    '/api/automation/items/'+entry.queueItemId+'/approve','/api/automation/toggle']);
  const saved = await readJson(manifest.publicationState);
  assert.ok(saved.events.some(e=>e.kind==='import-draft' && e.state==='recovered-from-server'));
  assert.equal(saved.verifiedAssetSha256,assetSha256);
  if (loseEnable) assert.equal(saved.pendingOperation.kind,'enable');
  else assert.equal(saved.pendingOperation,null);
} finally { await stop(child); }
assert.ok(Date.parse(entry.scheduledAt)>Date.now(),'HTTP test must finish before the simulated submission');
if (loseEnable) await status('uncertain');
else assert.equal((await status('approved')).schedulerEnabled,true);
await record('recovered-identical-import',{writes,itemId:entry.queueItemId,scheduledAt:entry.scheduledAt});

const store = new JsonStore(join(dir,'workbench.json'),normalizeState(),normalizeState);
const counts = {acquired:0,released:0,upload:0,submit:0,batches:0,proposals:0};
let held = false;
const testPublisher = {
  windows:{ async acquire() {
    assert.equal(held,false);
    held=true;
    counts.acquired++;
    return () => { assert.ok(held); held=false; counts.released++; };
  }},
  async publish(row,hooks) {
    assert.ok(held && hooks.windowReservation);
    assert.equal(row.id,entry.queueItemId);
    const approval = row.approval;
    assert.equal(approval.accountId,account.accountId);
    assert.equal(approval.browserId,account.browserId);
    assert.equal(approval.scheduleMode,'when-ready');
    assert.equal(approval.contentDeclaration,'ai-generated');
    assert.equal(approval.sha256,assetSha256);
    assert.equal(await hashFile(approval.asset),assetSha256);
    await hooks.guard();
    await hooks.beforeUpload();
    assert.equal(++counts.upload,1);
    await hooks.uploaded();
    await hooks.beforeSubmit();
    await hooks.guard();
    assert.equal(++counts.submit,1);
    const {items} = (await queue.store.read()).value;
    assert.equal(items.length,1);
    assert.equal(items[0].status,'running');
    assert.ok(items[0].browserUpload?.uploadedAt && items[0].submitStartedAt);
    const elapsed = Date.parse(items[0].submitStartedAt)-Date.parse(entry.scheduledAt);
    assert.ok(elapsed >= 0 && elapsed < 600000);
    return {message:'Simulated platform acknowledgement',evidence:{simulation:true}};
  }
};
const restart = () => {
  const worker = new AutomationService(dir);
  worker.publisher = testPublisher;
  worker.openApi = { publish:async()=>assert.fail('Unexpected OpenAPI request') };
  worker.workspace = store;
  return worker;
};
const due = Date.parse(entry.scheduledAt);
const worker = restart();
if (wall) {
  try {
    await worker.start();
    while (Date.now() < due+45000 && !counts.submit && !worker.lastError) await wait(500);
  } finally { await worker.stop(); }
} else {
  mock.timers.enable({apis:['Date'],now:due-1000});
  await worker.tick();
  assert.equal(counts.acquired,0);
  mock.timers.setTime(due+500);
  await worker.tick();
  mock.timers.reset();
}
assert.equal(worker.lastError || '','');
assert.equal(counts.submit,1);
assert.equal(counts.released,1);
const submitted = await status('submitted');
assert.equal(submitted.review,undefined);
assert.equal(!!submitted.handoffResponseMissing,loseEnable);
const next = restart();
await next.recoverScheduler(()=>true);
await next.tick();
assert.equal(counts.submit,1);
await record('single-simulated-submission',{upload:counts.upload,submit:counts.submit});

const daily = new DailyProduction(dir,store,next);
await daily.store.update(state=>{ assert.equal(state.config.enabled,false); Object.assign(state.config,account); });
const workId = '7000000000000000001';
const url = 'https://www.douyin.com/video/'+workId;
const ref = 'queue:'+entry.queueItemId;
const collectBatch = async targets => {
  assert.equal(held,true);
  assert.equal(targets.length,1);
  const [target] = targets;
  assert.equal(target.ref,ref);
  assert.equal(target.sha256,assetSha256);
  assert.equal(target.accountId,account.accountId);
  const first = ++counts.batches === 1;
  const observation = {accountId:target.accountId,workId,url,observedAt:new Date(clock).toISOString(),
    reviewState:first?'pending':'published',metrics:first?{}:{plays:0,likes:0},
    evidence:{url,text:'Simulated observation for '+workId}};
  if (!first) {
    assert.equal(target.boundWorkId,workId);
    return [{ref,observation}];
  }
  counts.proposals++;
  const text = target.title+' '+target.caption;
  const bindingProof = { kind:'douyin-rendered-dom-v1',targetRef:ref,browserId:target.browserId,assetSha256,
    submittedAt:target.submitStartedAt,accountId:target.accountId,workId,cardTitle:text,cardTime:target.submitStartedAt,
    previewTitle:text,previewUrl:url,profileUrl:'https://www.douyin.com/user/self?modal_id='+workId,
    cardMatches:1,profileMatches:1,stableSamples:3 };
  return [{ref,proposal:{requiresExplicitBinding:true,bindingProof,
    candidate:{...observation,evidence:{url,text:JSON.stringify({bindingProof})}}}}];
};
const actual = (await queue.store.read()).value.items[0];
let clock = Date.parse(actual.submitStartedAt);
const review = () => new DouyinTracking(dir,{workspace:store,automation:next,dailyProduction:daily,collectBatch,now:()=>clock});
const initialized = (await review().initialize()).value.config;
assert.equal(initialized.dailyTime,'06:30');
for (let day=0;day<2;day++) {
  const start = Date.parse(shanghaiDay(clock)+'T06:30:00+08:00');
  clock = start+(start<=clock?86400000:0)+1000;
  const tracking = review();
  await tracking.tick();
  await review().tick(); // simulate a process restart within today's window
  const {automaticRuns,records} = (await tracking.store.read()).value;
  assert.equal(automaticRuns.at(-1)?.status,'completed',JSON.stringify(automaticRuns));
  assert.equal(automaticRuns.length,day+1);
  assert.equal(records.length,1);
  assert.equal(records[0].binding.source,'automatic');
  assert.equal(records[0].sequence,records[0].projectedSequence);
  assert.equal(counts.batches,day+1);
  assert.equal(counts.proposals,1);
  const snapshot = await status('submitted');
  const expected = day===0?'pending':'published';
  assert.equal(snapshot.review.state,expected);
  assert.equal(snapshot.review.url,url);
  const {drafts,metrics} = (await store.read()).value;
  assert.equal(drafts.length,1);
  assert.equal(drafts[0].id,entry.draftId);
  assert.equal(drafts[0].platformWorkId,workId);
  assert.equal(drafts[0].platformReview.state,expected);
  assert.equal(metrics.length,day);
  if (day) {
    assert.equal(metrics[0].plays,0);
    assert.equal(metrics[0].likes,0);
    assert.equal(metrics[0].sourceTarget,ref);
    assert.equal(metrics[0].draftId,entry.draftId);
  }
  await record('simulated-review-'+expected,{metrics:metrics.length,day:shanghaiDay(clock)});
}
const terminalReads = [];
const before = await readFile(manifest.publicationState,'utf8');
const terminal = await handoff(manifest,{command:'enqueue',fetchImpl:async (url,init)=>{
  assert.equal(init.method,'GET');
  terminalReads.push(url.pathname);
  if (url.pathname==='/api/health') return Response.json({dataDir:dir});
  assert.equal(url.pathname,'/api/automation');
  return Response.json(await next.snapshot());
}});
assert.deepEqual(terminalReads,['/api/health','/api/automation']);
assert.equal(terminal.action,'existing-receipt-only');
assert.equal(terminal.queueItemId,entry.queueItemId);
assert.equal(terminal.resubmitted,false);
assert.equal(!!terminal.handoffResponseMissing,loseEnable);
assert.equal(await readFile(manifest.publicationState,'utf8'),before);
assert.deepEqual(counts,{acquired:3,released:3,upload:1,submit:1,batches:2,proposals:1});
assert.equal(held,false);
assert.deepEqual((await daily.store.read()).value.runs,[]);
await record('read-only-replay',{counts});
await save(join(dir,'verified.json'),{...report,finishedAt:iso(),verified:true,counts});
console.log('PASS offline Jimeng pipeline. Synthetic data only.',dir);
