import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm, access } from 'node:fs/promises';
import { join, resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { inspectJimengWorkflow } from '../lib/jimeng-workflow-status.mjs';
import { jimengProgress } from '../public/daily-production.js';
import { handoff, readJson, verifyArtifacts } from '../lib/jimeng-publish-handoff.mjs';
import { hashFile } from '../lib/fs-utils.mjs';
import { mediaEncoder } from '../lib/media-encoder.mjs';
import { resolveMediaPython } from '../lib/python-runtime.mjs';
import { AutomationService } from '../server/automation-service.mjs';
import { start, stop } from './workbench-http.fixture.mjs';
import { indexWorkflow } from './fixtures/jimeng-index.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const clone = value => structuredClone(value);
const timing = checkedFrames => ({ checkedFrames, passed: true, maxDriftMs: 0, firstSeconds: 0 });
const motion = () => ({ checked: true, passed: true, sampleCount: 80, loopPeriodFrames: null, longestStillSeconds: 0, reasons: [] });
const measured = () => ({ video: { decoded: true, frames: 320, seconds: 20, width: 468, height: 832, fps: 16, timing: timing(320) },
  audio: { decoded: true, nonSilent: true, passed: true, seconds: 20, rmsDb: -20, peakDb: -5,
    rmsDbBySecond: Array(20).fill(-20), clippedFraction: 0, silentSeconds: [] },
  edit: { checked: true, passed: true, comparedFrames: 320,
    shots: Array.from({ length: 4 }, (_, i) => ({ shot: i + 1, startFrame: i * 80, matchesSource: true, nearestSourceShot: i + 1,
      meanError: .14, maxError: .3, motion: motion() })) },
  sources: Array.from({ length: 4 }, () => ({ video: { decoded: true, frames: 80, seconds: 5, width: 480, height: 832, fps: 16, timing: timing(80) }, motion: motion() })) });

async function fixture(t) {
  const temporaryRoot = resolve(project, '.codex_tmp'); await mkdir(temporaryRoot, { recursive: true });
  const dir = await mkdtemp(join(temporaryRoot, 'jimeng-handoff-test-'));
  t.after(async () => { assert.equal(dirname(resolve(dir)), temporaryRoot); assert.ok(basename(dir).startsWith('jimeng-handoff-test-')); await rm(dir, { recursive: true, force: true }); });
  const sources = [];
  for (let index = 1; index <= 4; index++) {
    const path = join(dir, `shot-${index}.mp4`); await writeFile(path, `ISOLATED TEST source ${index}, not a real video`);
    sources.push({ shot: index, path, sha256: await hashFile(path) });
  }
  const asset = join(dir, 'final.mp4'); await writeFile(asset, 'ISOLATED TEST assembled media, not a real video');
  const assetSha256 = await hashFile(asset), assemblyPath = join(dir, 'assembly.json'), qualityPath = join(dir, 'quality.json');
  await writeFile(assemblyPath, JSON.stringify({ status: 'completed', asset, sha256: assetSha256, fit: 'contain', sourceHashes: sources.map(source => source.sha256), video: measured().video, audioVerification: measured().audio, motionVerification: { passed: true, distinctSourceCount: 4 } }));
  await writeFile(qualityPath, JSON.stringify({ version: 1, assetSha256, reviewedAt: new Date().toISOString(), visualPassed: true, watermarksPreserved: true, continuityPassed: true, notes: ['隔离测试审查记录；不是实片验收。'] }));
  const manifest = { version: 1, id: `test-${randomUUID()}`, originalRunId: randomUUID(), runtimeDir: dir,
    asset, assetSha256, sources, accountId: 'TEST-ACCOUNT', title: '测试萌宠', caption: 'AI 生成画面', tags: '#测试', visibility: 'public', contentDeclaration: 'ai-generated',
    authorization: { scope: 'publish-completed-video-once', targetAccountId: 'TEST-ACCOUNT', confirmed: true, authorizedAt: new Date().toISOString(), userInstruction: '隔离测试：授权本条测试视频完成后进入测试队列。' },
    verification: { assemblyReport: { path: assemblyPath, sha256: await hashFile(assemblyPath) }, qualityReview: { path: qualityPath, sha256: await hashFile(qualityPath) } },
    tools: { python: process.execPath, ffmpeg: process.execPath }, publicationState: join(dir, 'publication-state.json') };
  let revision = 1, workspaceRevision = 1;
  const queue = { ok: true, revision: 'q1', capabilities: { contentDeclaration: true, whenReadySchedule: true, expectedAssetHash: true }, config: { accountId: manifest.accountId, verifiedAt: new Date().toISOString(), browserId: 'TEST-BROWSER', enabled: false }, items: [], scheduler: { running: true, busy: false }, readySuggestedAt: new Date(Date.now() + 150_000).toISOString() };
  queue.config.folder = dir;
  let workspace = { account: '隔离工作区', drafts: [] };
  const calls = [], failure = { kind: '', beforeCommit: false }, controls = { browsers: true, toggleLimit: false, approveConflictOnce: false };
  const response = (value, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => clone(value) });
  const snapshot = () => { queue.revision = `q${revision}`; return clone(queue); };
  const fetchImpl = async (url, options) => {
    const path = new URL(url).pathname, method = options.method;
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ path, method, body });
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Origin, 'http://127.0.0.1:4174');
    if (method === 'GET') {
      if (path === '/api/health') return response({ ok: true, dataDir: dir });
      if (path === '/api/automation') {
        controls.beforeQueueRead?.(queue, calls.filter(call => call.path === path).length);
        return response(snapshot());
      }
      if (path === '/api/automation/browsers') return response({ ok: true, browsers: controls.browsers ? [{ id: 'TEST-BROWSER' }] : [] });
      if (path === '/api/state') return response({ ok: true, state: workspace, revision: `w${workspaceRevision}` });
      assert.fail(`Unexpected GET ${path}`);
    }
    const kind = path === '/api/state' ? 'create-draft' : path.endsWith('/import-draft') ? 'import-draft' : path.endsWith('/approve') ? 'approve' : path.endsWith('/cancel') ? 'cancel-expired-schedule' : 'enable';
    if (failure.kind === kind && failure.beforeCommit) throw new Error('SIMULATED connection lost before response');
    if (path === '/api/state') {
      assert.equal(method, 'PUT');
      if (options.headers['If-Match'] !== `w${workspaceRevision}`) return response({ ok: false, message: '工作区版本已变化。' }, 409);
      workspace = body; workspaceRevision++;
      if (controls.changeAfterWrite) controls.changeAfterWrite(workspace);
      return response({ ok: true, revision: `w${workspaceRevision}` });
    }
    assert.equal(method, 'POST');
    if (options.headers['If-Match'] !== `q${revision}`) return response({ ok: false, message: '队列版本已变化。' }, 409);
    if (path === '/api/automation/import-draft') {
      const draft = workspace.drafts.find(row => row.id === body.draftId); assert.ok(draft);
      assert.equal(body.workspaceAccount, workspace.account);
      assert.equal(body.updatedAt, draft.updatedAt);
      assert.equal(queue.items.filter(row => row.sourceDraftId === body.draftId).length, 0);
      queue.items.push({ id: randomUUID(), sourceDraftId: draft.id, title: draft.pubTitle, caption: `${draft.caption}\n\n${draft.hashtags}`, contentDeclaration: draft.contentDeclaration, sourcePath: draft.asset, status: 'pending', scheduledAt: '', approval: null });
      revision++;
    } else if (path.endsWith('/approve')) {
      if (controls.approveConflictOnce) { controls.approveConflictOnce = false; revision++; queue.readySuggestedAt = new Date(Date.now() + 180_000).toISOString(); return response({ ok: false, message: '账号或建议排期已变化' }, 409); }
      const item = queue.items.find(row => path.includes(row.id)); assert.ok(item);
      assert.equal(body.scheduleMode, 'when-ready'); assert.equal(body.scheduledAt, queue.readySuggestedAt); assert.equal(body.contentDeclaration, 'ai-generated');
      assert.equal(body.expectedSha256, manifest.assetSha256);
      item.status = 'approved'; item.scheduledAt = body.scheduledAt; item.scheduleMode = body.scheduleMode;
      item.approval = { sha256: manifest.assetSha256, asset: manifest.asset, accountId: body.accountId, browserId: queue.config.browserId, title: body.title, caption: body.caption, contentDeclaration: body.contentDeclaration, scheduledAt: body.scheduledAt, scheduleMode: body.scheduleMode }; revision++;
    } else if (path.endsWith('/cancel')) {
      const item = queue.items.find(row => path.includes(row.id)); assert.ok(item);
      item.status = 'pending'; item.approval = null; item.scheduledAt = ''; revision++;
    } else if (path === '/api/automation/toggle') {
      if (controls.toggleLimit) return response({ ok: false, message: '每日生产正在启用、结果待核实，或今天已提交视频，请先查看。' }, 409);
      queue.config.enabled = true; revision++;
    } else assert.fail(`Unexpected mutation ${path}`);
    if (controls.invalidReply === kind) return response({ ok: true, items: [] });
    if (failure.kind === kind) throw new Error('SIMULATED response lost after server commit');
    return response(snapshot());
  };
  const execute = (command = 'enqueue', options = {}) => handoff(manifest, { command, fetchImpl, probe: async () => measured(), ...options });
  return { dir, manifest, queue, calls, failure, controls, execute, fetchImpl, workspace: () => workspace };
}

test('交接命令拒绝重复选项、相对或共享路径、错误清单和不完整记录', async t => {
  const f=await fixture(t),{index}=await indexWorkflow(f);
  const alternate=join(f.dir,'other.json');
  await writeFile(alternate,JSON.stringify(f.manifest));
  await assert.rejects(f.execute('enqueue',{manifestPath:alternate}),/路径与本机即梦索引/);
  assert.deepEqual(f.calls,[]);
  const run = args=>promisify(execFile)(process.execPath,[join(project,'scripts/jimeng-publish-handoff.mjs'),...args],
    {cwd:f.dir,windowsHide:true,timeout:12000});
  const base=['enqueue','--manifest',index.publicationManifest];
  for (const [args,expected] of [
    [[...base,'--manifest',alternate],/重复/],
    [[...base,'--base-url='],/为空/],
    [[...base,'--base-url','http:\/\/localhost:4027','--base-url','http:\/\/localhost:4028'],/重复/],
    [[...base,'inspect'],/指定/],
    [['--manifest','other.json'],/完整本地路径/],
    [['--manifest','//server/share/manifest.json'],/完整本地路径/],
    [['--manifest',alternate],/路径与本机即梦索引/],
  ]) {
    await assert.rejects(run(args),e=>e.code===2 && expected.test(e.stderr),JSON.stringify(args));
  }
  await writeFile(alternate,'\ufeff{"alpha":true}');
  assert.deepEqual(await readJson(alternate),{alpha:true});
  await writeFile(alternate,'{');
  await assert.rejects(readJson(alternate),/不完整/);
  await writeFile(alternate,Buffer.alloc(8*1024*1024+1));
  await assert.rejects(readJson(alternate),/8 MB/);
  await assert.rejects(access(f.manifest.publicationState),{code:'ENOENT'});
});

test('已索引运行中，记录不明、原片冲突、错误账号和替代清单在媒体验证及联网前被拦截', async t => {
  const f = await fixture(t), { index, state, policy, recipe, assembly, save } = await indexWorkflow(f);
  const result = state.shot3.lastContinuationResult, receipt = await readJson(result);
  const probes = [];
  for (const [path, source, change, reason] of [
    [index.state,state,copy=>{ copy.shot4.status = 'queued'; },/取回记录/],
    [index.state,state,copy=>{ copy.shot3.pendingIntent = 'still-pending'; },/取回记录/],
    [result,receipt,copy=>{ copy.status = 'uncertain'; },/取回记录/],
    [result,receipt,copy=>{ copy.outputSha256 = 'a'.repeat(64); },/取回记录/],
    [index.policy,policy,copy=>{ copy.publication.accountId = 'other'; },/单次发布授权/],
    [index.policy,policy,copy=>{ copy.publication.maxPerDay = 2; },/单次发布授权/],
    [index.policy,policy,copy=>{ copy.publicationAuthorizedByThisChange = false; },/单次发布授权/],
    [index.policy,policy,copy=>{ copy.publication.neverResubmitStatuses = ['submitted']; },/单次发布授权/],
    [index.policy,policy,copy=>{ copy.idempotency.downloadOrAssemblyFailureDoesNotRegenerate = false; },/下载失败/],
    [index.publicationManifest,f.manifest,copy=>{ copy.title += '新文本'; },/交接清单/],
    [recipe.assemblyInput,assembly,copy=>{ copy.clips.reverse(); },/合成输入/],
    [recipe.assemblyInput,assembly,copy=>{ copy.fit='cover'; },/合成输入/]
  ]) {
    const changed = clone(source);
    change(changed); await save(path,changed);
    for (const command of ['inspect','enqueue']) {
      await assert.rejects(f.execute(command, { probe:async()=>{ probes.push(true); return measured(); } }), reason);
    }
    await save(path,source);
  }
  assert.deepEqual(probes,[]);
  assert.deepEqual(f.calls,[]);
  await assert.rejects(access(f.manifest.publicationState),{code:'ENOENT'});
  assert.equal((await f.execute('inspect')).status,'ready');
});

test('降帧副本分别绑定原下载、转换报告和 80 帧复核，缺少任一证据不能提交', async t => {
  const f = await fixture(t);
  const source = f.manifest.sources[2];
  const path = join(f.dir,'download.mp4'), reportPath = join(f.dir,'shot-3.conversion.json');
  await writeFile(path, 'Synthetic 24 fps download');
  source.download = {path,sha256:await hashFile(path)};
  const original = { decoded:true,fps:24,seconds:5,frames:120,width:480,height:832,timing:timing(120) };
  const indices = Array.from({length:80},(_,i)=>Math.floor(i*1.5));
  const comparison = {meanError:.25,maxError:.85};
  const report = { version:1,source:path,sourceSha256:source.download.sha256,asset:source.path,sha256:source.sha256,
    original,video:{...measured().sources[0].video,hasAudio:false},audioIncluded:false,
    filter:'setpts=PTS-STARTPTS,fps=16:round=up,trim=end_frame=80',sourceFrameIndices:indices,
    sourceFrameSeconds:indices.map(n=>Number((n/24).toFixed(7))),motion:motion(),comparison };
  const setReport = async data => {
    await writeFile(reportPath,JSON.stringify(data));
    source.conversionReport = {path:reportPath,sha256:await hashFile(reportPath)};
  };
  await setReport(report);
  await assert.rejects(f.execute(),/本机即梦索引/);
  const {index,save} = await indexWorkflow(f);
  for (const change of [
    row=>{row.sourceFrameIndices[3]=2;},row=>{row.sourceFrameSeconds[5]=0;},row=>{row.original.width+=2;},
    row=>{row.audioIncluded=true;},row=>{row.original.fps=15;},row=>{row.filter='scale=480:832';},
    row=>{row.comparison.maxError=19;},row=>{row.sourceSha256=source.sha256;},row=>{row.source=source.path;}
  ]) {
    const changed = clone(report); change(changed); await setReport(changed);
    await save(index.publicationManifest,f.manifest);
    await assert.rejects(f.execute(),/取回记录/);
  }
  await setReport(report);
  await save(index.publicationManifest,f.manifest);
  await assert.rejects(f.execute(),/80 帧对照/);
  const valid = {...measured(),conversions:[{...comparison,shot:3,comparedFrames:80,passed:true,
    sourceSha256:source.download.sha256,sha256:source.sha256}]};
  for (const patch of [{shot:4},{passed:false},{sourceSha256:source.sha256},{comparedFrames:79},{maxError:50}]) {
    await assert.rejects(f.execute('enqueue',{probe:async()=>({...valid,conversions:[{...valid.conversions[0],...patch}]})}),/80 帧对照/);
  }
  await assert.rejects(f.execute('enqueue',{probe:async()=>{ await writeFile(path,'Replaced during decode'); return valid; }}),/核对期间/);
  assert.deepEqual(f.calls,[]);
  await writeFile(path,'Synthetic 24 fps download');
  assert.equal((await f.execute('inspect',{probe:async()=>valid})).status,'ready');
});

test('检查之后改动来源或新建不同索引，禁止写入或继续下一步', async t => {
  const f=await fixture(t), { state, save }=await indexWorkflow(f);
  await assert.rejects(f.execute('enqueue', { probe:async()=>{
    await save(state.shot3.lastContinuationResult,{status:'uncertain'});
    return measured();
  }}), /进度有变化/);
  assert.deepEqual(f.calls,[]);
  const g=await fixture(t);
  await assert.rejects(g.execute('enqueue',{ probe:async()=>{
    await indexWorkflow(g);
    return measured();
  }}),/索引已变化/);
  assert.deepEqual(g.calls,[]);
  const h=await fixture(t), job=await indexWorkflow(h);
  await assert.rejects(h.execute('enqueue',{ fetchImpl:async(url,options)=>{
    const response=await h.fetchImpl(url,options);
    if(url.pathname==='/api/automation/import-draft') await job.save(job.index.state,{...job.state,updatedAt:Date.now()});
    return response;
  }}), /进度有变化/);
  assert.equal(h.queue.items.length,1);
  assert.equal(h.queue.items[0].status,'pending');
  assert.equal(h.queue.config.enabled,false);
  assert.equal(h.calls.filter(call=>call.path.endsWith('/approve')).length,0);
  const resumed=await h.execute();
  assert.equal(resumed.queueItemId,h.queue.items[0].id);
  assert.equal(h.calls.filter(call=>call.path.endsWith('/import-draft')).length,1);
  assert.equal(h.calls.filter(call=>call.path.endsWith('/approve')).length,1);
});

test('缺少成片哈希时 inspect/enqueue 都在所有 HTTP 请求前阻止', async t => {
  const f = await fixture(t); f.manifest.assetSha256 = null;
  for (const command of ['inspect', 'enqueue']) await assert.rejects(f.execute(command), /尚未记录真实 SHA256/);
  assert.deepEqual(f.calls, []);
  await assert.rejects(access(f.manifest.publicationState), { code: 'ENOENT' });
});

test('真实源片、成片哈希和质量报告都必须绑定同一内容', async t => {
  const f = await fixture(t);
  await writeFile(f.manifest.sources[2].path, 'changed after verification');
  await assert.rejects(f.execute(), /SHA256 不符/); assert.deepEqual(f.calls, []);
  const g = await fixture(t), report = await readJson(g.manifest.verification.qualityReview.path);
  report.watermarksPreserved = false; await writeFile(g.manifest.verification.qualityReview.path, JSON.stringify(report));
  g.manifest.verification.qualityReview.sha256 = await hashFile(g.manifest.verification.qualityReview.path);
  await assert.rejects(g.execute(), /水印审查/); assert.deepEqual(g.calls, []);
});

test('不能用重复镜头或假声轨通过报告门槛', async t => {
  const f = await fixture(t); f.manifest.sources[3].sha256 = f.manifest.sources[0].sha256;
  await assert.rejects(f.execute(), /重复使用相同片段/);
  const g = await fixture(t);
  await assert.rejects(g.execute('enqueue', { probe: async () => ({ ...measured(), audio: { ...measured().audio, rmsDb: -60 } }) }), /实际音轨/);
  assert.deepEqual(g.calls, []);
});

test('逐帧实测缺片、错序、静止或断音时，旧合成回执不能单独放行', async t => {
  const f = await fixture(t);
  for (const change of [
    value => { delete value.edit; },
    value => { value.edit.comparedFrames--; },
    value => { value.edit.shots.reverse(); },
    value => { value.edit.shots[1].matchesSource = false; },
    value => { value.edit.shots[3].motion.passed = false; },
    value => { value.edit.shots[1].nearestSourceShot = 4; },
    value => { value.audio.silentSeconds = [4]; },
    value => { value.audio.rmsDbBySecond.length--; },
    value => { value.video.timing.passed = false; },
    value => { value.sources[3].video.timing.checkedFrames = 50; },
    value => { value.sources[2].motion.sampleCount = 79; },
    value => { value.audio.passed = false; }
  ]) {
    const result = measured(); change(result);
    await assert.rejects(f.execute('enqueue', { probe: async () => result }), /逐帧对照|实际音轨|实际解码|实际源片/);
  }
  assert.deepEqual(f.calls, []);
});

test('解码期间换掉质量审查报告也会阻止交接', async t => {
  const f = await fixture(t);
  await assert.rejects(f.execute('enqueue', { probe: async m => {
    await writeFile(m.verification.qualityReview.path, '{}');
    return measured();
  } }), /SHA256 不符/);
  assert.deepEqual(f.calls, []);
});

test('inspect 默认只读，即使素材完整也不创建草稿或状态', async t => {
  const f = await fixture(t), result = await f.execute('inspect');
  assert.equal(result.status, 'ready'); assert.equal(result.writesPerformed, false);
  assert.ok(f.calls.every(call => call.method === 'GET')); assert.equal(f.workspace().drafts.length, 0);
  await assert.rejects(access(f.manifest.publicationState), { code: 'ENOENT' });
});

test('独立 HTTP 工作台用正式草稿、队列、审批和启用接口交接一次，重复运行只查询', async t => {
  const f = await fixture(t);
  await indexWorkflow(f);
  const inbox = join(f.dir, 'inbox'); await mkdir(inbox);
  const service = new AutomationService(f.dir);
  await service.store.update(state => {
    Object.assign(state.config, { folder: inbox, browserId: 'fixture-browser', accountId: f.manifest.accountId, verifiedAt: new Date().toISOString() });
  });
  const { child, base } = await start('127.0.0.1', f.dir);
  try {
    const writes = [];
    const options = { baseURL: base, fetchImpl: async (url, init) => {
      assert.equal(url.origin, base);
      if (url.pathname === '/api/automation/browsers') {
        assert.equal(init.method, 'GET');
        return Response.json({ browsers: [{ id: 'fixture-browser' }] });
      }
      if (init.method !== 'GET') writes.push(url.pathname);
      return fetch(url, init);
    } };
    await assert.rejects(f.execute('inspect', options), /工作区数据尚未准备好/);
    assert.deepEqual(writes, []);
    const initialized = await fetch(new URL('/api/state', base), {
      method: 'PUT', headers: { Origin: base, 'If-Match': 'missing', 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: 'HTTP 隔离账号', drafts: [] }),
    });
    assert.equal(initialized.status, 200);
    assert.equal((await f.execute('inspect', options)).status, 'ready');
    assert.deepEqual(writes, []);
    const first = await f.execute('enqueue', options);
    assert.equal(first.status, 'approved');
    assert.equal(first.publicationSubmittedByCommand, false);
    const receiptBefore = await readJson(f.manifest.publicationState);
    const second = await f.execute('enqueue', options);
    assert.equal(second.writesPerformed, false);
    assert.deepEqual(await readJson(f.manifest.publicationState), receiptBefore);
    assert.equal(second.queueItemId, first.queueItemId);
    assert.deepEqual(writes, ['/api/state', '/api/automation/import-draft',
      `/api/automation/items/${first.queueItemId}/approve`, '/api/automation/toggle']);
    const queue = (await service.store.read()).value;
    assert.equal(queue.config.enabled, true);
    assert.equal(queue.items.length, 1);
    const [item] = queue.items;
    assert.equal(item.sourceDraftId, first.draftId);
    assert.equal(item.status, 'approved');
    assert.equal(item.approval.scheduleMode, 'when-ready');
    assert.equal(item.approval.contentDeclaration, 'ai-generated');
    assert.equal(item.approval.sha256, f.manifest.assetSha256);
    assert.equal(await hashFile(item.approval.asset), f.manifest.assetSha256);
    assert.ok(!item.submitStartedAt);
    const state = await readJson(f.manifest.publicationState);
    assert.equal(state.pendingOperation, null);
    assert.equal(state.queueItemId, first.queueItemId);
  } finally { await stop(child); }
});

test('旧服务、非公开授权或离线绑定浏览器均禁止交接', async t => {
  const f = await fixture(t); f.queue.capabilities.contentDeclaration = false;
  await assert.rejects(f.execute(), /尚未加载 AI 声明/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
  const g = await fixture(t); g.manifest.visibility = 'private';
  await assert.rejects(g.execute(), /公开发布/); assert.deepEqual(g.calls, []);
  const h = await fixture(t); h.controls.browsers = false;
  await assert.rejects(h.execute(), /浏览器当前未连接/); assert.ok(h.calls.every(call => call.method === 'GET'));
});

test('成片仅一次导入批准，保留 AI 声明并由正式调度接手', async t => {
  const f = await fixture(t), result = await f.execute();
  assert.equal(result.status, 'approved'); assert.equal(result.schedulerEnabled, true);
  assert.equal(result.publicationSubmittedByCommand, false); assert.equal(f.workspace().drafts[0].sourceProductionId, undefined);
  assert.equal(f.workspace().drafts[0].contentDeclaration, 'ai-generated');
  const firstWrites = f.calls.filter(call => call.method !== 'GET').length;
  assert.equal(firstWrites, 4);
  await f.execute();
  assert.equal(f.calls.filter(call => call.method !== 'GET').length, firstWrites);
  assert.equal(f.queue.items.length, 1);
  const state = await readJson(f.manifest.publicationState);
  assert.equal(state.pendingOperation, null); assert.equal(state.queueItemId, result.queueItemId);
});

test('导入响应丢失后先读服务器证据恢复，不再导入同一草稿', async t => {
  const f = await fixture(t); f.failure.kind = 'import-draft';
  await assert.rejects(f.execute(), problem => problem.uncertain === true);
  assert.equal((await readJson(f.manifest.publicationState)).pendingOperation.kind, 'import-draft');
  f.failure.kind = '';
  await f.execute();
  assert.equal(f.calls.filter(call => call.path.endsWith('/import-draft')).length, 1);
  assert.equal(f.queue.items.length, 1); assert.equal(f.queue.config.enabled, true);
});

test('同一 manifest 并发交接不会重复创建队列或批准', async t => {
  const f = await fixture(t);
  const results = await Promise.allSettled([f.execute(), f.execute()]);
  assert.ok(results.some(result => result.status === 'fulfilled'));
  assert.equal(f.workspace().drafts.length, 1); assert.equal(f.queue.items.length, 1);
  assert.equal(f.calls.filter(call => call.path.endsWith('/import-draft')).length, 1);
  assert.equal(f.calls.filter(call => call.path.endsWith('/approve')).length, 1);
  assert.equal((await readJson(f.manifest.publicationState)).pendingOperation, null);
});

test('没有视频目录时 inspect 和 enqueue 都在产生草稿前阻止', async t => {
  const f = await fixture(t); f.queue.config.folder = '';
  for (const command of ['inspect', 'enqueue']) await assert.rejects(f.execute(command), /视频文件夹/);
  assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('交接期间发布从启用变为暂停时，保留人工决定并停止后续写入',async t=>{
  for(const kind of ['refresh','conflict']){
    const f=await fixture(t); f.queue.config.enabled=true;
    const at=kind==='refresh'?2:3;
    f.controls.approveConflictOnce=kind==='conflict';
    f.controls.beforeQueueRead=(queue,n)=>{ if(n===at) queue.config.enabled=false; };
    await assert.rejects(f.execute(),/暂停/);
    assert.equal(f.queue.config.enabled,false);
    assert.equal(f.calls.filter(c=>c.path.endsWith('/approve')).length,kind==='refresh'?0:1);
    assert.equal(f.calls.filter(c=>c.path.endsWith('/toggle')).length,0);
    const count=f.calls.length;
    await assert.rejects(f.execute(),/暂停/);
    assert.ok(f.calls.slice(count).every(c=>c.method==='GET'));
  }
});

test('无索引的交接也在首次写入前复核实际清单、源片与报告',async t=>{
  for(const target of ['manifest','source','report']){
    const f=await fixture(t);
    const manifestPath=join(f.dir,'manifest.json');
    await writeFile(manifestPath,JSON.stringify(f.manifest));
    const path={manifest:manifestPath,source:f.manifest.sources[1].path,report:f.manifest.verification.qualityReview.path}[target];
    const fetchImpl=async (url,init)=>{
      const response=await f.fetchImpl(url,init);
      if(url.pathname.endsWith('/browsers')) await writeFile(path,'changed after service inspection');
      return response;
    };
    await assert.rejects(f.execute('enqueue',{fetchImpl,manifestPath}),/变化|核对|SHA256/);
    assert.ok(f.calls.every(c=>c.method==='GET'));
    assert.equal(f.queue.items.length,0);
  }
});

test('其他条目状态与回执矛盾时不能借本次交接启用队列',async t=>{
  const f=await fixture(t);
  f.queue.items.push({id:'other',status:'pending',evidence:{id:'earlier'}});
  await assert.rejects(f.execute(),/其他|结果不明/);
  assert.ok(f.calls.every(c=>c.method==='GET'));
});

test('交接中途更换浏览器不会沿用旧浏览器的连接检查', async t => {
  const f = await fixture(t);
  f.controls.beforeQueueRead = (queue, n) => { if (n === 2) queue.config.browserId = 'another-browser'; };
  await assert.rejects(f.execute(), /更换浏览器/);
  assert.equal(f.calls.filter(call => call.method === 'POST').length, 0);
  assert.equal(f.queue.config.enabled, false);
});

test('工作区或草稿在创建完成时被替换，交接保留原意图，不能发起导入', async t => {
  for (const change of [
    wb => { wb.account = '别的工作区'; },
    wb => { wb.drafts[0].caption = '被替换的文案'; },
    wb => { wb.drafts = []; },
  ]) {
    const f = await fixture(t);
    f.controls.changeAfterWrite = change;
    await assert.rejects(f.execute(), { uncertain: true });
    assert.equal((await readJson(f.manifest.publicationState)).pendingOperation.kind, 'create-draft');
    assert.ok(!f.calls.some(call => call.path.endsWith('/import-draft')));
    await assert.rejects(f.execute());
    assert.equal(f.calls.filter(call => call.method === 'PUT').length, 1);
  }
});

for (const kind of ['import-draft', 'approve', 'enable']) {
  test(`${kind} 的成功响应没有提交证明时先保留意图，再只读核实原条目`, async t => {
    const f = await fixture(t); f.controls.invalidReply = kind;
    await assert.rejects(f.execute(), { uncertain: true });
    const before = await readJson(f.manifest.publicationState);
    assert.equal(before.pendingOperation.kind, kind);
    f.controls.invalidReply = '';
    const count = f.calls.length;
    const inspect = await f.execute('inspect');
    assert.equal(inspect.pendingOperation.id, before.pendingOperation.id);
    assert.ok(f.calls.slice(count).every(call => call.method === 'GET'));
    assert.deepEqual(await readJson(f.manifest.publicationState), before);
    const resumed = await f.execute();
    assert.equal(resumed.queueItemId, f.queue.items[0].id);
    assert.equal(f.queue.items.length, 1);
    for (const path of ['/import-draft', '/approve', '/toggle']) {
      assert.equal(f.calls.filter(call => call.path.endsWith(path)).length, 1);
    }
  });
}

test('审批或启用响应丢失后队列已执行，只读展示同一条提交，保留未确认的交接请求',async t=>{
  for(const kind of ['approve','enable']) await t.test(kind,async sub=>{
    const f=await fixture(sub); await indexWorkflow(f);
    f.failure.kind=kind;
    if(kind==='approve') f.queue.config.enabled=true;
    await assert.rejects(f.execute(),{uncertain:true});
    const receipt=await readJson(f.manifest.publicationState);
    const item=f.queue.items[0],at=item.scheduledAt,qty=f.calls.length;
    Object.assign(item,{status:'submitted',startedAt:at,submitStartedAt:at,finishedAt:at,evidence:{kind:'synthetic'}});
    f.queue.config.enabled=false;
    const dir=join(f.dir,'automation'); await mkdir(dir,{recursive:true});
    const save=()=>writeFile(join(dir,'queue.json'),JSON.stringify(f.queue));
    await save();
    const status=await inspectJimengWorkflow(f.dir);
    assert.equal(status.publication,'submitted',status.issue);
    assert.equal(status.queueVerified,true);
    assert.equal(status.handoffResponseMissing,true);
    assert.match(jimengProgress(status),/交接响应.*未收到/);
    assert.doesNotMatch(JSON.stringify(status),/TEST-BROWSER|隔离工作区|pendingOperation|requestHash/);
    for(const command of ['inspect','enqueue']){
      const result=await f.execute(command);
      assert.equal(result.status,'submitted');
      assert.equal(result.action,'existing-receipt-only');
      assert.equal(result.handoffResponseMissing,true);
    }
    assert.deepEqual(await readJson(f.manifest.publicationState),receipt);
    for(const patch of [{browserId:'another'},{path:'/api/state'},{workspaceAccount:'changed'},{queueItemId:'other'}]){
      await writeFile(f.manifest.publicationState,JSON.stringify({...receipt,pendingOperation:{...receipt.pendingOperation,...patch}}));
      assert.equal((await inspectJimengWorkflow(f.dir)).publication,'uncertain');
      await assert.rejects(f.execute(),{uncertain:true});
    }
    await writeFile(f.manifest.publicationState,JSON.stringify(receipt));
    item.approval.scheduledAt=item.scheduledAt=new Date(Date.parse(at)+1000).toISOString();
    await save();
    assert.equal((await inspectJimengWorkflow(f.dir)).publication,'uncertain');
    await assert.rejects(f.execute(),{uncertain:true});
    assert.ok(f.calls.slice(qty).every(c=>c.method==='GET' && !c.path.endsWith('browsers')));
  });
});

test('导入请求结果不明且无服务器证据时不能重试', async t => {
  const f = await fixture(t); f.failure.kind = 'import-draft'; f.failure.beforeCommit = true;
  await assert.rejects(f.execute(), problem => problem.uncertain === true); f.failure.kind = '';
  await assert.rejects(f.execute(), /上次交接请求结果不明/);
  assert.equal(f.calls.filter(call => call.path.endsWith('/import-draft')).length, 1);
  assert.equal(f.queue.items.length, 0);
});

test('inspect 不会把未能证实的交接请求当作已经就绪，也不会修改未完成意图', async t => {
  const f = await fixture(t);
  f.failure.kind = 'import-draft'; f.failure.beforeCommit = true;
  await assert.rejects(f.execute(), { uncertain: true });
  const previous = await readJson(f.manifest.publicationState), count = f.calls.length;
  f.failure.kind = '';
  await assert.rejects(f.execute('inspect'), { uncertain: true });
  assert.ok(f.calls.slice(count).every(call => call.method === 'GET'));
  assert.deepEqual(await readJson(f.manifest.publicationState), previous);
});

for (const [kind, change, reason] of [
  ['队列丢失', f => { f.queue.items = []; }, /队列条目丢失/],
  ['队列编号被替换', f => { f.queue.items[0].id = randomUUID(); }, /编号变化/],
  ['手动暂停', f => { f.queue.config.enabled = false; }, /调度已暂停/],
  ['已创建的原草稿消失', f => { f.workspace().drafts.length = 0; }, /草稿缺失/],
  ['同一清单多条草稿', f => { f.workspace().drafts.push({ ...clone(f.workspace().drafts[0]), id: randomUUID() }); }, /多条草稿/],
  ['已批准的浏览器发生变化', f => { f.queue.items[0].approval.browserId = 'NEW'; }, /浏览器或排期/],
  ['工作台要求手动审批', f => { f.queue.config.reviewSince = '2026-10-29'; }, /手动审批/],
]) test(`${kind} 时 inspect 和 enqueue 均不改动队列和回执`, async t => {
  const f = await fixture(t); await f.execute();
  const previous = await readJson(f.manifest.publicationState), count = f.calls.length;
  change(f);
  for (const command of ['inspect', 'enqueue']) await assert.rejects(f.execute(command), reason);
  assert.ok(f.calls.slice(count).every(call => call.method === 'GET'));
  assert.deepEqual(await readJson(f.manifest.publicationState), previous);
});

test('人工撤销审批或停用后错过排期，显式交接也不能自动恢复', async t => {
  for (const trial of ['cancel-enabled','cancel-before-toggle','pause-after-missed']) {
    const f = await fixture(t);
    f.controls.toggleLimit = trial === 'cancel-before-toggle';
    await f.execute();
    const item=f.queue.items[0], before=await readJson(f.manifest.publicationState), count=f.calls.length;
    if (trial==='pause-after-missed') {
      item.status='missed'; f.queue.config.enabled=false;
    } else Object.assign(item,{status:'pending',approval:null,scheduledAt:''});
    for (const command of ['inspect','enqueue']) {
      await assert.rejects(f.execute(command),/已撤销|已暂停/);
    }
    assert.ok(f.calls.slice(count).every(call=>call.method==='GET'));
    assert.deepEqual(await readJson(f.manifest.publicationState),before);
  }
});

test('同条交接的审批响应丢失后，原意图必须与记录的请求、账号和实际排期一致', async t => {
  const f=await fixture(t);
  f.failure.kind='approve';
  await assert.rejects(f.execute(),problem=>problem.uncertain===true);
  const receipt=await readJson(f.manifest.publicationState);
  const item=f.queue.items[0], scheduledAt=item.scheduledAt, count=f.calls.length;
  for (const patch of [{requestHash:'0'.repeat(64)},{browserId:'different-browser'},{workspaceAccount:'another-workspace'},
      {queueItemId:null},{id:randomUUID()},{kind:'enable'},{path:'/api/automation/toggle'},{at:'bad'}]) {
    const current={...receipt,pendingOperation:{...receipt.pendingOperation,...patch}};
    await writeFile(f.manifest.publicationState,JSON.stringify(current));
    await assert.rejects(f.execute(),problem=>problem.uncertain===true);
    assert.deepEqual(await readJson(f.manifest.publicationState),current);
  }
  await writeFile(f.manifest.publicationState,JSON.stringify(receipt));
  item.scheduledAt=item.approval.scheduledAt=new Date(Date.parse(scheduledAt)+60000).toISOString();
  await assert.rejects(f.execute(),problem=>problem.uncertain===true);
  assert.ok(f.calls.slice(count).every(call=>call.method==='GET'));
  item.scheduledAt=item.approval.scheduledAt=scheduledAt;
  f.failure.kind='';
  assert.equal((await f.execute()).queueItemId,item.id);
  assert.equal(f.calls.filter(call=>call.path.endsWith('/approve')).length,1);
});

test('调度、工作区、视频和账号有异常时，仅检查现有记录', async t => {
  const f=await fixture(t);
  for(const field of ['dailyConflict','scheduleProblem','workspaceMismatch']){
    f.queue[field]=true;
    await assert.rejects(f.execute(),/冲突/);
    delete f.queue[field];
  }
  for(const field of ['verifiedAt','enabled']) {
    const before=f.queue.config[field]; f.queue.config[field]='invalid';
    await assert.rejects(f.execute(),/绑定记录/);
    f.queue.config[field]=before;
  }
  assert.ok(f.calls.every(call=>call.method==='GET'));
  for(const browser of [{online:false},{connected:false},{status:'offline'}]){
    await assert.rejects(f.execute('enqueue',{fetchImpl:(url,options)=>url.pathname==='/api/automation/browsers'
      ? Response.json({browsers:[{id:f.queue.config.browserId,...browser}]}) : f.fetchImpl(url,options)}),/未连接/);
  }
  const result=await f.execute();
  const count=f.calls.length, previous=await readJson(f.manifest.publicationState);
  await writeFile(f.manifest.publicationState,JSON.stringify({...previous,verifiedAssetSha256:'0'.repeat(64)}));
  await assert.rejects(f.execute(),/验收哈希/);
  await writeFile(f.manifest.publicationState,JSON.stringify(previous));
  for(const value of [{platformTrackingRef:'queue:'+result.queueItemId},{platformReview:{state:'pending'}},
      {openApiAttempts:[{startedAt:new Date().toISOString()}]},{submitted:true},{submittedAt:new Date().toISOString()},
      {uploadedAt:'not-verified'},{openApiSubmission:{itemId:'other'}},{platformPublishedAt:'unknown'},
      {reconciliationHistory:[{result:'not-published'}]}]){
    Object.assign(f.queue.items[0],value);
    const only=await f.execute();
    assert.equal(only.action,'existing-receipt-only');
    assert.equal(only.needsUser,true);
    for(const key of Object.keys(value)) delete f.queue.items[0][key];
  }
  f.workspace().drafts[0].platformWorkId='1234567';
  await assert.rejects(f.execute(),/草稿已存在/);
  assert.deepEqual(await readJson(f.manifest.publicationState),previous);
  assert.ok(f.calls.slice(count).every(call=>call.method==='GET'));
});

test('终态回执不因正式队列退回早期状态而重新交接', async t => {
  const f = await fixture(t); await f.execute();
  const previous = await readJson(f.manifest.publicationState), count = f.calls.length;
  await writeFile(f.manifest.publicationState, JSON.stringify({ ...previous, status: 'uncertain' }));
  await assert.rejects(f.execute(), /本地已有执行回执/);
  assert.ok(f.calls.slice(count).every(call => call.method === 'GET'));
});

test('只有浏览器上传证据或人工续交意图也不得撤销过期排期', async t => {
  for (const evidence of [{ browserUpload: { startedAt: 'test' } }, { observedSubmission: { intentId: 'test' } }]) {
    const f = await fixture(t); f.controls.toggleLimit = true; await f.execute();
    const item = f.queue.items[0], count = f.calls.length;
    item.scheduledAt = item.approval.scheduledAt = new Date(Date.now() - 4_000_000).toISOString();
    Object.assign(item, evidence);
    const result = await f.execute();
    assert.equal(result.action, 'existing-receipt-only');
    assert.equal(result.needsUser, true);
    assert.ok(f.calls.slice(count).every(call => call.method === 'GET'));
  }
});

test('已提交或结果不明条目只返回回执，不重批、不重新开启', async t => {
  for (const status of ['running', 'submitting', 'submitted', 'published', 'uncertain']) {
    const f = await fixture(t); await f.execute();
    f.queue.items[0].status = status; f.queue.config.enabled = false;
    const count = f.calls.length, result = await f.execute();
    assert.equal(result.status, status); assert.equal(result.resubmitted, false);
    assert.ok(f.calls.slice(count).every(call => call.method === 'GET'));
  }
});

test('存在其他 approved 不会被顺带启用', async t => {
  const f = await fixture(t); f.queue.items.push({ id: randomUUID(), sourceDraftId: 'unrelated', status: 'approved' });
  await assert.rejects(f.execute(), /其他已批准/);
  assert.ok(f.calls.every(call => call.method === 'GET')); assert.equal(f.queue.config.enabled, false);
});

test('审批遇确定的 409 可刷新一次；日限阻挡保留同条批准等待', async t => {
  const f = await fixture(t); f.controls.approveConflictOnce = true; f.controls.toggleLimit = true;
  const result = await f.execute();
  assert.equal(result.status, 'approved-waiting-for-daily-limit'); assert.equal(f.queue.items.length, 1);
  assert.equal(f.calls.filter(call => call.path.endsWith('/approve')).length, 2);
  f.controls.toggleLimit = false; await f.execute();
  assert.equal(f.calls.filter(call => call.path.endsWith('/approve')).length, 2);
  assert.equal(f.calls.filter(call => call.path.endsWith('/import-draft')).length, 1);
});

test('批准后启用前中断一小时，可用同条记录安全重新排期', async t => {
  const f = await fixture(t); f.controls.toggleLimit = true; await f.execute();
  const item = f.queue.items[0], id = item.id;
  item.scheduledAt = new Date(Date.now() - 3_600_000).toISOString(); item.approval.scheduledAt = item.scheduledAt;
  f.controls.toggleLimit = false; await f.execute();
  assert.equal(f.queue.items.length, 1); assert.equal(f.queue.items[0].id, id);
  assert.equal(f.calls.filter(call => call.path.endsWith('/import-draft')).length, 1);
  assert.equal(f.calls.filter(call => call.path.endsWith('/cancel')).length, 1);
  assert.equal(f.calls.filter(call => call.path.endsWith('/approve')).length, 2);
  assert.equal(f.queue.config.enabled, true);
});

test('过期批准只要存在执行证据就不能撤销重排', async t => {
  const f = await fixture(t); f.controls.toggleLimit = true; await f.execute();
  const item = f.queue.items[0]; item.scheduledAt = new Date(Date.now() - 3_600_000).toISOString(); item.approval.scheduledAt = item.scheduledAt;
  item.startedAt = new Date(Date.now() - 3_600_000).toISOString();
  const count = f.calls.length, result = await f.execute();
  assert.equal(result.action, 'existing-receipt-only'); assert.equal(result.needsUser, true);
  assert.ok(f.calls.slice(count).every(call => call.method === 'GET'));
});

test('撤销过期排期响应丢失后只核实 pending，不重复撤销', async t => {
  const f = await fixture(t); f.controls.toggleLimit = true; await f.execute();
  const item = f.queue.items[0]; item.scheduledAt = new Date(Date.now() - 3_600_000).toISOString(); item.approval.scheduledAt = item.scheduledAt;
  f.failure.kind = 'cancel-expired-schedule';
  await assert.rejects(f.execute(), problem => problem.uncertain === true);
  f.failure.kind = ''; f.controls.toggleLimit = false; await f.execute();
  assert.equal(f.calls.filter(call => call.path.endsWith('/cancel')).length, 1); assert.equal(f.queue.items.length, 1);
});

test('报告即使自称通过，实际 FFmpeg 无法解码仍阻止', async t => {
  const f = await fixture(t);
  // A clean checkout can use the configured runtime or PATH. Expand both
  // launchers to absolute paths, as required by the handoff manifest.
  const python = resolveMediaPython({projectRoot:project});
  const ffmpeg = await mediaEncoder();
  const probe = 'import json,shutil,sys;print(json.dumps([sys.executable,shutil.which(sys.argv[1])]))';
  const run = promisify(execFile);
  const options = { windowsHide:true, timeout:15000 };
  try {
    const {stdout} = await run(python,['-X','utf8','-B','-c',probe,ffmpeg],options);
    const [exe,encoder] = JSON.parse(stdout);
    if (!encoder && !process.env.DOUFENG_FFMPEG) return t.skip('本机未安装 FFmpeg');
    assert.ok(encoder,'配置的 FFmpeg 不可用');
    const version = await run(encoder,['-version'],options);
    assert.match(version.stdout,/ffmpeg version/i);
    f.manifest.tools = {python:exe,ffmpeg:encoder};
  } catch (error) {
    if (error.code==='ENOENT' && !process.env.DOUFENG_PYTHON && !process.env.DOUFENG_FFMPEG)
      return t.skip('本机未安装 Python 或 FFmpeg');
    throw error;
  }
  await assert.rejects(verifyArtifacts(f.manifest), error=>{
    assert.equal(error.code,'HANDOFF_BLOCKED');
    assert.match(error.message,/真实媒体解码未通过/);
    assert.match(error.message,/FFmpeg failed|Cannot verify video stream and complete frame decode/);
    return true;
  });
  assert.deepEqual(f.calls, []);
});
