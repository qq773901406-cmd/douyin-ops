import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { defaultAutomation } from '../shared/automation-model.mjs';
import { DailyProduction } from '../server/daily-production.mjs';
import { Readable } from 'node:stream';
import { receiveMedia } from '../server/media-service.mjs';
import { samplePng } from './cover.fixture.mjs';

const project = resolve(fileURLToPath(new URL('../', import.meta.url)));
const scratch = join(project, '.codex_tmp');
async function freePort() {
  const server = createServer();
  await new Promise((resolveReady, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveReady); });
  const port = server.address().port; await new Promise(done => server.close(done)); return port;
}
async function fixture(t) {
  await mkdir(scratch, { recursive: true });
  const runtime = await mkdtemp(join(scratch, 'operations-http-')), port = await freePort(), address = `http://127.0.0.1:${port}`;
  const uploadDirectory = join(runtime, 'uploads'), generatedDirectory = join(runtime, 'media-automation/jobs/fixture'), dailyDirectory = join(runtime, 'daily-production/videos/fixture');
  await Promise.all([uploadDirectory, generatedDirectory, dailyDirectory, join(runtime, 'automation')].map(path => mkdir(path, { recursive: true })));
  const bytes = Buffer.from(Array.from({ length: 64 }, (_, i) => i));
  const upload = join(uploadDirectory, 'original.mp4'), generated = join(generatedDirectory, 'video.mp4'), daily = join(dailyDirectory, 'video.mp4');
  await Promise.all([upload, generated, daily].map(path => writeFile(path, bytes)));
  const workspace = normalizeState({ drafts: [{ id: 'bili-draft', platform: 'bilibili', format: '视频', pubTitle: 'B站草稿', asset: upload }, { id: 'image-draft', platform: 'douyin', format: '图文', pubTitle: '图文草稿', asset: upload }, { id: 'ai-draft', platform: 'douyin', format: '视频', pubTitle: 'AI萌宠', asset: upload, aiGenerated: true, contentDeclaration: 'ai-generated' }, { id: 'ai-without-declaration', platform: 'douyin', format: '视频', pubTitle: '旧AI草稿', asset: upload, aiGenerated: true }, { id: 'ai-empty-declaration', platform: 'douyin', format: '视频', pubTitle: 'AI声明被清空', asset: upload, aiGenerated: true, contentDeclaration: '' }] });
  await writeFile(join(runtime, 'workbench.json'), JSON.stringify(workspace));
  const queue = defaultAutomation(); queue.config.folder = uploadDirectory;
  await writeFile(join(runtime, 'automation/queue.json'), JSON.stringify(queue));
  await writeFile(join(runtime, 'media-automation/state.json'), JSON.stringify({ version: 1, jobs: [{ id: 'fixture', status: 'completed', directory: generatedDirectory, asset: generated, media: { sha256: createHash('sha256').update(bytes).digest('hex') } }] }));
  await new DailyProduction(runtime, null, null).store.update(state => state.runs.push({ id: 'old-preview', previewOnly: true, status: 'preview', asset: daily }));
  const child = spawn(process.execPath, ['server/server.mjs'], { cwd: project, shell: false, windowsHide: true, env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DOUFENG_DATA_DIR: runtime, BSK_AUTO_START: '0', BSK_BIN: join(runtime, 'not-a-real-browser-client') }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = ''; child.stdout.on('data', data => { logs = (logs + data).slice(-10000); }); child.stderr.on('data', data => { logs = (logs + data).slice(-10000); });
  const exited = new Promise(done => { child.once('exit', done); child.once('error', done); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.race([exited, delay(5000, undefined, { ref: false }).then(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); })]);
    await exited;
    // The generated test directory is verified under the explicit scratch root.
    const actual = resolve(runtime); assert.ok(actual.startsWith(resolve(scratch) + sep));
    await rm(actual, { recursive: true, force: true });
  });
  async function request(path, { method = 'GET', body, revision, headers = {} } = {}) {
    const response = await fetch(address + path, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(revision === undefined ? {} : { 'If-Match': revision }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000) });
    return { status: response.status, body: await response.json() };
  }
  let ready;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`Isolated server exited: ${logs}`);
    try { const response = await request('/api/operations'); if (response.status === 200 && response.body.scheduler.running) { ready = response.body; break; } } catch {}
    await delay(100);
  }
  assert.ok(ready, `Isolated operations server did not start: ${logs}`);
  assert.equal((await request('/api/system')).body.dataDir, runtime);
  return { request, address, runtime, ready, bytes, upload, generated, daily, child };
}

test('历史非 UUID 编号只能精确读取自己的完整回执，编码异常和写操作不放行', async t => {
  const f = await fixture(t);
  const id = '原任务/第一批 #1', task = { id, kind: 'content.capture', status: 'completed', enabled: false,
    input: {}, schedule: { type: 'once' }, name: '历史任务', lastRunId: 'original' };
  const saved = { version: 1, tasks: [task, { ...task, id: 'other', lastRunId: 'foreign' }], runs: [
    { id: 'original', taskId: id, status: 'completed' }, { id: 'foreign', taskId: 'other', status: 'completed' }
  ] };
  await mkdir(join(f.runtime, 'tasks'), { recursive: true });
  await writeFile(join(f.runtime, 'tasks', 'state.json'), JSON.stringify(saved));
  const path = '/api/operations/tasks/' + encodeURIComponent(id);
  const result = await f.request(path);
  assert.equal(result.status, 200);
  assert.equal(result.body.task.id, id);
  assert.deepEqual(result.body.runs.map(run => run.id), ['original']);
  assert.equal((await f.request(path + '0')).status, 404);
  assert.equal((await f.request('/api/operations/tasks/%ZZ')).status, 400);
  assert.equal((await f.request(path + '/run', { method: 'POST', revision: result.body.revision, body: {} })).status, 404);
  assert.deepEqual(JSON.parse(await readFile(join(f.runtime, 'tasks', 'state.json'), 'utf8')), saved);
});

test('B 站回采摘要和本地补写按任务与版本核实，不创建新任务或修改原始投稿', async t => {
  const f = await fixture(t);
  const id = randomUUID(), bvid = 'BV1234567890', url = 'https://www.bilibili.com/video/' + bvid + '/';
  const target = { jobId: id, bvid, url, account: { name: '测试作者', uid: '1234' }, title: '模拟投稿', assetSha256: 'a'.repeat(64) };
  const job = { id, account: target.account, title: target.title, platform: 'bilibili', status: 'submitted',
    receipt: { url, bvid, note: 'private-note' }, history: [], video: { sha256: target.assetSha256 }, browserId: 'private-browser' };
  const record = { target, sequence: 1, projectedSequence: 0, observation: { bvid, url, observedAt: '2026-10-24T07:00:00Z',
    reviewState: 'published', metrics: { plays: 0 }, rawMetrics: { plays: '0' },
    evidence: { kind: 'visible-dom', pageURL: url, title: target.title, videoVisible: true,
      author: { uid: '1234', name: '测试作者' } } } };
  const jobs = join(f.runtime, 'bilibili-publish/jobs.json'), tracking = join(f.runtime, 'bilibili-tracking/state.json');
  await mkdir(join(f.runtime, 'bilibili-publish'), { recursive: true });
  await mkdir(join(f.runtime, 'bilibili-tracking'), { recursive: true });
  const original = JSON.stringify({ version: 1, jobs: [job] });
  await writeFile(jobs, original);
  await writeFile(tracking, JSON.stringify({ version: 1, records: [record] }));
  const path = '/api/bilibili-tracking';
  const sync = (revision, body) => f.request(path + '/sync-saved', { method: 'POST', revision, body });
  const initial = (await f.request(path)).body;
  assert.equal(initial.entries.length, 1);
  assert.equal(initial.entries[0].pending, true);
  assert.equal(initial.entries[0].submission, 'submitted');
  assert.equal(initial.entries[0].reviewState, 'published');
  assert.doesNotMatch(JSON.stringify(initial), /private-|evidence|assetSha256|rawMetrics/);
  for (const file of ['/bilibili-tracking.js', '/bilibili-tracking.css', '/douyin-tracking.css', '/operations-list.js', '/operations.css']) {
    const response = await fetch(f.address + file);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), file.endsWith('css') ? /css/ : /javascript/);
    await response.text();
  }
  assert.equal((await sync(undefined, { jobId: id })).status, 428);
  for (const input of [{}, { jobId: '' }, { jobId: id, publish: true }, { jobId: 'unknown' }])
    assert.equal((await sync(initial.revision, input)).status, 400);
  assert.equal((await sync('stale', { jobId: id })).status, 409);
  const saved = await sync(initial.revision, { jobId: id });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.entries[0].pending, false);
  assert.equal((await sync(initial.revision, { jobId: id })).status, 409);
  const wb = JSON.parse(await readFile(join(f.runtime, 'workbench.json'), 'utf8'));
  assert.equal(wb.metrics.filter(item => item.sourceTarget === id).length, 1);
  assert.equal(await readFile(jobs, 'utf8'), original);
  assert.equal((await f.request('/api/operations')).body.tasks.length, f.ready.tasks.length);
  await writeFile(tracking, '{');
  const blocked = await f.request(path);
  assert.equal(blocked.status, 500);
  const operations = await f.request('/api/operations');
  assert.equal(operations.status, 200);
  assert.match(operations.body.bilibili.error, /无法核实/);
  assert.equal(await readFile(tracking, 'utf8'), '{');
});

test('本机选择视频需要同源与队列版本，浏览器预览可分段读取并保持未审批', async t => {
  const f = await fixture(t);
  const base = f.address + '/api/automation';
  const before = (await f.request('/api/automation')).body;
  const bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisomTEST-BYTES')]);
  const requestId = randomUUID();
  const send = (patch = {}) => fetch(base + '/import-video?name=' + encodeURIComponent('本机短片.mp4'), {
    method: 'POST', body: bytes, headers: { 'Content-Type': 'application/octet-stream', 'If-Match': before.revision,
      Origin: f.address, 'Sec-Fetch-Site': 'same-origin', 'X-Doufeng-Import-Id': requestId, ...patch }
  });
  assert.equal((await send({ Origin: 'https://other.invalid' })).status, 403);
  assert.equal((await send({ 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await send({ 'Content-Type': 'text/plain' })).status, 400);
  assert.equal((await send({ 'If-Match': 'stale' })).status, 409);
  const accepted = await send();
  assert.equal(accepted.status, 200);
  const result = await accepted.json();
  assert.deepEqual(result.config, before.config);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].status, 'pending');
  assert.equal(result.items[0].title, '本机短片');
  assert.equal(result.items[0].localImport.requestId, requestId);
  assert.equal((await send()).status, 409);
  const preview = await fetch(base + '/media?id=' + result.result.id, { headers: { range: 'bytes=4-7' } });
  assert.equal(preview.status, 206);
  assert.equal(await preview.text(), 'ftyp');
  const existing = await send({ 'If-Match': result.revision, 'X-Doufeng-Import-Id': randomUUID(),
    'X-Doufeng-Import-Receipt': '1' });
  assert.equal(existing.status, 200);
  const receipt = await existing.json();
  assert.equal(receipt.result.id, result.result.id);
  assert.equal(receipt.result.added, false);
  assert.equal(receipt.revision, result.revision);
  assert.equal(receipt.items, undefined);
  assert.equal(receipt.item, undefined);
  assert.equal(receipt.events, undefined);
  assert.equal(receipt.config, undefined);
});

test('磁盘不支持硬链接时，成片仍以可预览的正式扩展名保存，不冲掉原文件', async t => {
  const f = await fixture(t), dir = join(f.runtime,'uploads');
  const data = Buffer.from('0000ftypisomLOCAL');
  const req = Readable.from([data]);
  req.headers = { 'content-length':String(data.length) };
  const result = await receiveMedia(req,dir,'test.MOV',{
    inspectVideo:true, finishedVideo:true,
    linkFile:async () => { throw Object.assign(new Error('unsupported'),{ code:'EOPNOTSUPP' }); }
  });
  assert.match(result.path,/\.mov$/);
  assert.match(result.warning,/独立副本/);
  assert.deepEqual(await readFile(result.path),data);
  assert.equal((await readdir(dir)).some(name=>name.endsWith('.part')),false);
  assert.equal(result.sha256,createHash('sha256').update(data).digest('hex'));
});

test('封面只允许工作台按规格保存，拦截不完整图片，重复保存复用原图，损坏不覆盖', async t => {
  const f=await fixture(t), data=samplePng('4:3');
  const headers={Origin:f.address,'Sec-Fetch-Site':'same-origin','X-Doufeng-Cover':'4:3','Content-Type':'application/octet-stream'};
  const upload=(body=data,patch={},ext='png')=>fetch(f.address+'/api/uploads?name=cover.'+ext,
    {method:'POST',body,headers:{...headers,...patch}});
  const uploads=join(f.runtime,'uploads'), before=await readdir(uploads);
  assert.equal((await upload(data,{'Sec-Fetch-Site':'cross-site'})).status,403);
  assert.equal((await upload(data,{Origin:'null'})).status,403);
  assert.equal((await upload(data,{'X-Doufeng-Video':'1'})).status,400);
  assert.equal((await upload(data,{'X-Doufeng-Cover':'3:4'})).status,400);
  assert.equal((await upload(data,{},'jpg')).status,400);
  assert.equal((await upload(data.subarray(0,-12))).status,400);
  assert.deepEqual(await readdir(uploads),before);
  const [a,b]=await Promise.all([upload(),upload()].map(async p=>(await p).json()));
  const sha=createHash('sha256').update(data).digest('hex');
  assert.equal(a.path,join(uploads,'cover-'+sha+'.png'));
  assert.equal(a.sha256,sha); assert.equal(a.width,1200);assert.equal(a.height,900);
  assert.equal(b.path,a.path); assert.notEqual(a.reused,b.reused);
  assert.deepEqual(await readFile(a.path),data);
  const changed=Buffer.alloc(data.length,2);
  await writeFile(a.path,changed);
  assert.equal((await upload()).status,409);
  assert.deepEqual(await readFile(a.path),changed);
  assert.equal((await readdir(uploads)).length,before.length+1);
  assert.deepEqual((await f.request('/api/automation')).body.items,[]);
});

test('制作台同内容并发导入只保存一个副本，文件被更改后拒绝覆盖，不触发新投稿', async t => {
  const f=await fixture(t), data=Buffer.concat([Buffer.from([0,0,0,24]),Buffer.from('ftypisomVIDEO')]);
  const headers={Origin:f.address, 'Sec-Fetch-Site':'same-origin','X-Doufeng-Video':'1',
    'X-Doufeng-Finished':'1','Content-Type':'application/octet-stream'};
  const upload = (name,patch={}) => fetch(f.address+'/api/uploads?name='+name+'.mp4',{
    method:'POST',body:data,headers:{...headers,...patch}
  });
  assert.equal((await upload('blocked',{'Sec-Fetch-Site':'cross-site'})).status,403);
  assert.equal((await upload('invalid',{'X-Doufeng-Video':'0'})).status,400);
  const responses = await Promise.all([upload('one'),upload('two'),upload('three')]);
  const files = await Promise.all(responses.map(r=>r.json()));
  assert.ok(files.every(row=>row.ok && row.path===files[0].path), JSON.stringify(files));
  assert.equal(files.filter(row=>!row.reused).length,1);
  const original=files[0].path;
  assert.deepEqual(await readFile(original),data);
  await writeFile(original,Buffer.alloc(data.length,0));
  assert.equal((await upload('changed')).status,409);
  assert.deepEqual(await readFile(original),Buffer.alloc(data.length,0));
  assert.equal((await readdir(join(f.runtime,'uploads'))).filter(name=>name!=='original.mp4').length,1);
  assert.equal((await f.request('/api/automation')).body.items.length,0);
});

test('工作台轮询复用同版本的两千条视频，排期检查独立刷新，版本变化后返回完整记录', async t => {
  const f = await fixture(t);
  const state = defaultAutomation();
  state.items = Array.from({ length: 2000 }, (_, i) => ({
    id: randomUUID(), createdAt: '2025-12-13T11:00:00Z', sourcePath: f.upload, fileName: i + '.mp4',
    title: '模拟视频 ' + i, caption: '仅供本地测试的短片，'.repeat(8), sourceSize: 64,
    sourceMtime: 1, status: 'pending'
  }));
  state.events = [{ id: randomUUID(), message: '刚刚扫描', at: '2026-01-01T12:00:00Z' }];
  const queuePath = join(f.runtime, 'automation/queue.json');
  await writeFile(queuePath, JSON.stringify(state));
  const get = async revision => {
    const r = await f.request('/api/automation', { headers: revision ? { 'X-Doufeng-Queue-Revision': revision } : {} });
    assert.equal(r.status, 200);
    return r.body;
  };
  const initial = await get();
  assert.equal(initial.items.length, 2000);
  const current = await get(initial.revision);
  assert.equal(current.reuseQueueRows, true);
  assert.equal(current.items, undefined);
  assert.equal(current.events, undefined);
  assert.equal(current.revision, initial.revision);
  assert.equal(current.dailyConflict, false);
  const size = value => Buffer.byteLength(JSON.stringify(value));
  t.diagnostic('2000 条模拟记录，完整响应 ' + size(initial) + ' 字节，同版本轮询 ' + size(current) + ' 字节');
  assert.ok(size(current) < size(initial) / 100);
  await writeFile(join(f.runtime, 'daily-production/state.json'), '{');
  const held = await get(initial.revision);
  assert.equal(held.reuseQueueRows, true);
  assert.equal(held.dailyConflict, true);
  assert.match(held.scheduleProblem, /无法读取/);
  state.items.at(-1).title = '另一个窗口已更新';
  await writeFile(queuePath, JSON.stringify(state));
  const latest = await get(initial.revision);
  assert.notEqual(latest.revision, initial.revision);
  assert.equal(latest.reuseQueueRows, undefined);
  assert.equal(latest.items.at(-1).title, '另一个窗口已更新');
  assert.deepEqual(latest.events, state.events);
});

test('an unreadable production ledger still allows queue history and pause, but blocks new work', async t => {
  const f = await fixture(t);
  const url = '/api/automation', initial = (await f.request(url)).body;
  const imported = await f.request(url + '/import-draft', { method: 'POST', revision: initial.revision, body: { draftId: 'ai-draft' } });
  assert.equal(imported.status, 200);
  const id = imported.body.items[0].id;
  const ledger = join(f.runtime, 'daily-production/state.json');
  const original = await readFile(ledger);
  await writeFile(ledger, '{"version":1,"runs":[');
  const broken = await f.request(url);
  assert.equal(broken.status, 200);
  assert.equal(broken.body.items[0].id, id);
  assert.equal(broken.body.suggestedAt, '');
  assert.equal(broken.body.readySuggestedAt, '');
  assert.equal(broken.body.dailyConflict, true);
  assert.match(broken.body.scheduleProblem, /每日生产记录无法读取/);
  assert.equal(broken.body.scheduleProblem.includes(f.runtime), false);
  const pause = await f.request(url + '/toggle', { method: 'POST', revision: broken.body.revision, body: { enabled: false } });
  assert.equal(pause.status, 200);
  assert.equal(pause.body.config.enabled, false);
  assert.ok(pause.body.scheduleProblem);
  const revision = pause.body.revision;
  const activation = await f.request(url + '/toggle', { method: 'POST', revision, body: { enabled: true } });
  assert.equal(activation.status, 409);
  assert.equal((await f.request(url + '/items/' + id + '/review-asset', {
    revision, headers: { 'Sec-Fetch-Site': 'same-origin' }
  })).status, 409);
  assert.equal(await readFile(ledger, 'utf8'), '{"version":1,"runs":[');
  await writeFile(ledger, original);
  const recovered = (await f.request(url)).body;
  assert.equal(recovered.dailyConflict, false);
  assert.equal(recovered.scheduleProblem, undefined);
  assert.ok(Number.isFinite(Date.parse(recovered.suggestedAt)));
  assert.equal(recovered.revision, revision);
  assert.equal(recovered.config.enabled, false);
});

test('isolated operations HTTP routes preserve publishing and preview boundaries', async t => {
  const f = await fixture(t);
  const schedule = { type: 'once', at: new Date(Date.now() + 86400000).toISOString() };
  const current = async () => (await f.request('/api/operations')).body;
  const definition = (overrides = {}) => ({ name: 'HTTP local diagnosis', kind: 'content.diagnosis', input: {}, schedule, enabled: false, ...overrides });

  await t.test('operations form recovery helper is available as a JavaScript module', async () => {
    const response = await fetch(`${f.address}/operations-form.js`);
    assert.equal(response.status, 200); assert.match(response.headers.get('content-type'), /javascript/);
    assert.match(await response.text(), /export function restorePendingForm/);
  });

  await t.test('daily Douyin tracking settings use revision guards and never trigger a browser check', async () => {
    const before = (await f.request('/api/douyin-tracking')).body;
    const panel = (await f.request('/api/douyin-tracking', { headers: { 'X-Doufeng-Tracking-View': 'panel' } })).body;
    assert.equal(panel.view, 'panel');
    assert.equal(before.view, undefined);
    assert.equal(panel.revision, before.revision);
    assert.deepEqual(panel.config, before.config);
    assert.equal(before.config.dailyTime, '06:30');
    assert.equal(before.scheduler.mode, 'daily');
    assert.equal(before.scheduler.busy, false);
    assert.deepEqual(before.automaticRuns, []);
    const input = { enabled: false, dailyTime: '07:15' };
    assert.equal((await f.request('/api/douyin-tracking/settings', { method: 'POST', body: input })).status, 428);
    assert.equal((await f.request('/api/douyin-tracking/settings', { method: 'POST', revision: before.revision, body: { ...input, publish: true } })).status, 400);
    assert.equal((await f.request('/api/douyin-tracking/settings', { method: 'POST', revision: 'stale-revision', body: input })).status, 409);
    const saved = await f.request('/api/douyin-tracking/settings', { method: 'POST', revision: before.revision, body: input });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.config.enabled, false);
    assert.equal(saved.body.config.dailyTime, '07:15');
    assert.equal(saved.body.scheduler.nextRunAt, '');
    assert.deepEqual(saved.body.automaticRuns, []);
    const after = (await f.request('/api/douyin-tracking')).body;
    assert.equal(after.revision, saved.body.revision);
    assert.deepEqual(after.records, before.records);
    assert.equal(after.scheduler.busy, false);
    const sync = (revision, body = {}) => f.request('/api/douyin-tracking/sync-saved', { method: 'POST', revision, body });
    assert.equal((await sync(undefined)).status, 428);
    assert.equal((await sync('stale-revision')).status, 409);
    assert.equal((await sync(after.revision, { publish: true })).status, 400);
    const local = await sync(after.revision);
    assert.equal(local.status, 200);
    assert.deepEqual(local.body.result.projections, []);
    assert.equal(local.body.revision, after.revision);
    assert.deepEqual(local.body.automaticRuns, []);
    assert.equal(local.body.config.enabled, false);
    const setReview = (revision, settings) => f.request('/api/douyin-tracking/settings', { method: 'POST', revision, body: { ...input, ...settings } });
    assert.equal((await setReview(after.revision, { enabled: true, allowReviewWindows: 'yes' })).status, 400);
    assert.equal((await setReview(after.revision, { allowReviewWindows: true })).status, 400);
    const review = await setReview(after.revision, { enabled: true, allowReviewWindows: true });
    assert.equal(review.status, 200);
    assert.equal(review.body.config.allowReviewWindows, true);
    assert.deepEqual(review.body.automaticRuns, []);
    const paused = await setReview(review.body.revision);
    assert.equal(paused.status, 200);
    assert.ok(!paused.body.config.allowReviewWindows);
    assert.deepEqual(paused.body.automaticRuns, []);
  });

  await t.test('AI pet production settings persist while missing generation requirements block enabling', async () => {
    const before = (await f.request('/api/daily-production')).body;
    const input = { productionMode: 'ai-pet', petSettings: { model: '', referenceUrls: [], firstFrames: [], duration: 20, audioMode: 'original-music' } };
    assert.equal((await f.request('/api/daily-production/production-settings', { method: 'POST', body: input })).status, 428);
    assert.equal((await f.request('/api/daily-production/production-settings', { method: 'POST', revision: 'stale-revision', body: input })).status, 409);
    const saved = await f.request('/api/daily-production/production-settings', { method: 'POST', revision: before.revision, body: input });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.config.productionMode, 'ai-pet');
    assert.equal(saved.body.config.enabled, false);
    assert.deepEqual(saved.body.runs, before.runs);
    assert.equal(saved.body.readiness.canEnable, false);
    const enabled = await f.request('/api/daily-production/toggle', { method: 'POST', revision: saved.body.revision, body: { enabled: true, authorized: true } });
    assert.equal(enabled.status, 409);
    const after = (await f.request('/api/daily-production')).body;
    assert.equal(after.config.enabled, false);
    assert.equal(after.config.productionMode, 'ai-pet');
    assert.deepEqual(after.runs, before.runs);
  });

  await t.test('catalog is executable, same-origin guard and revision/input validation reject invalid requests', async () => {
    const state = await current();
    for (const kind of ['content.diagnosis', 'media.news', 'media.product', 'media.wan', 'media.edit', 'bilibili.track', 'workflow.news', 'distribution.prepare']) assert.ok(state.catalog.some(row => row.kind === kind), kind);
    assert.equal(state.catalog.find(row => row.kind === 'media.wan').recurring, false);
    assert.equal((await f.request('/api/operations', { headers: { Origin: 'https://untrusted.invalid' } })).status, 403);
    assert.equal((await f.request('/api/operations/tasks', { method: 'POST', body: definition() })).status, 428);
    assert.equal((await f.request('/api/operations/tasks', { method: 'POST', revision: state.revision, body: definition({ kind: 'not.configured' }) })).status, 400);
    for (const idempotencyKey of ['legacy-job:foreign', 'a'.repeat(201), 123, {}, '  '])
      assert.equal((await f.request('/api/operations/tasks', { method: 'POST', revision: state.revision, body: definition({ idempotencyKey }) })).status, 400);
    assert.equal((await f.request('/api/operations/tasks', { method: 'POST', revision: state.revision, body: definition({ input: { arbitraryCommand: 'do-not-run' } }) })).status, 400);
    for (const kind of ['media.wan', 'bilibili.track']) assert.equal((await f.request('/api/operations/tasks', { method: 'POST', revision: state.revision, body: definition({ kind, input: { arbitraryCommand: 'do-not-run' } }) })).status, 400);
    assert.equal((await f.request('/api/operations/tasks', { method: 'POST', revision: 'stale-revision', body: definition() })).status, 409);
    assert.equal((await current()).tasks.length, 0);
  });

  await t.test('运营页轮询只返回改变的视图，详情下载限定为本条任务，默认接口保留原始参数', async () => {
    const headers = { 'X-Doufeng-Operations-View': 'panel' };
    const view = async revision => (await f.request('/api/operations', { headers: { ...headers,
      ...(revision ? { 'X-Doufeng-Operations-Revision': revision } : {}) } })).body;
    const first = await view();
    assert.match(first.panelRevision, /^[0-9a-f]{64}$/);
    assert.deepEqual(await view(first.panelRevision), { ok: true, unchanged: true, panelRevision: first.panelRevision });
    assert.equal((await current()).panelRevision, undefined);
    for (const draft of first.drafts) assert.equal('asset' in draft, false);
    const saved = await f.request('/api/operations/tasks', { method: 'POST', headers, revision: first.revision,
      body: definition({ idempotencyKey: 'panel-test' }) });
    assert.equal(saved.status, 201);
    const task = saved.body.tasks.find(item => item.idempotencyKey === 'panel-test');
    assert.ok(task && !('input' in task) && !task.attempted);
    const changed = await view(first.panelRevision);
    assert.equal(changed.panelRevision, saved.body.panelRevision);
    assert.notEqual(changed.panelRevision, first.panelRevision);
    const path = '/api/operations/tasks/' + task.id;
    const details = await f.request(path);
    assert.equal(details.status, 200);
    assert.deepEqual(details.body.task, (await current()).tasks.find(row => row.id === task.id));
    assert.deepEqual(details.body.runs, []);
    assert.equal((await f.request('/api/operations/tasks/' + randomUUID())).status, 404);
    assert.equal((await f.request(path, { headers: { origin: 'https://other.invalid' } })).status, 403);

    const result = await f.request(path + '/run', { method: 'POST', headers, revision: changed.revision, body: {} });
    assert.equal(result.status, 202);
    assert.equal(result.body.run.taskId, task.id);
    assert.equal('input' in result.body.run, false);
    assert.ok(result.body.tasks.find(row => row.id === task.id).attempted);
    let final;
    for (let n = 0; n < 50; n++) {
      final = (await f.request(path)).body;
      if (final.runs.some(run => run.status !== 'running')) break;
      await delay(100);
    }
    assert.equal(final.runs.length, 1);
    assert.equal(final.runs[0].status, 'requires_action');
    assert.deepEqual(final.runs[0].input, final.task.input);
    const latest = await view(changed.panelRevision);
    assert.deepEqual(latest.runs.map(row => row.id), [final.runs[0].id]);
    assert.ok(!('input' in latest.runs[0]));
    assert.equal(latest.runs[0].output.summary, final.runs[0].output.summary);
  });

  await t.test('paused local task runs once, produces an honest requires-action receipt on empty metrics', async () => {
    let state = await current();
    const saved = await f.request('/api/operations/tasks', { method: 'POST', revision: state.revision, body: definition({ idempotencyKey: 'http-diagnosis-once' }) });
    assert.equal(saved.status, 201); const task = saved.body.tasks.find(item => item.idempotencyKey === 'http-diagnosis-once');
    assert.equal(task.status, 'paused'); assert.equal(task.enabled, false);
    const recovered = await f.request('/api/operations/tasks', { method: 'POST', revision: saved.body.revision, body: definition({ idempotencyKey: 'http-diagnosis-once' }) });
    assert.equal(recovered.status, 201); assert.equal(recovered.body.tasks.filter(item => item.idempotencyKey === 'http-diagnosis-once').length, 1);
    assert.equal(recovered.body.tasks.find(item => item.idempotencyKey === 'http-diagnosis-once').id, task.id);
    const accepted = await f.request(`/api/operations/tasks/${task.id}/run`, { method: 'POST', revision: saved.body.revision, body: {} });
    assert.equal(accepted.status, 202); assert.equal(accepted.body.run.taskId, task.id);
    for (let i = 0; i < 50; i++) { state = await current(); if (state.runs.find(run => run.taskId === task.id && run.status !== 'running')) break; await delay(100); }
    const runs = state.runs.filter(run => run.taskId === task.id);
    assert.equal(runs.length, 1); assert.equal(runs[0].status, 'requires_action'); assert.equal(runs[0].trigger, 'manual');
    assert.match(runs[0].output.summary, /真实回采指标/); assert.equal(state.tasks.find(item => item.id === task.id).enabled, false);
    assert.equal((await f.request(`/api/operations/tasks/${task.id}/run`, { method: 'POST', revision: state.revision, body: {} })).status, 409);
    assert.equal((await current()).runs.filter(run => run.taskId === task.id).length, 1);
    assert.equal((await current()).scheduler.error, '', '拒绝手动重复提交不应被报告为调度器故障');
  });

  await t.test('future legacy jobs map into one local task and deletion cancels without running browser actions', async () => {
    const body = { requestId: randomUUID(), label: 'Future read only check', url: 'https://www.douyin.com/video/123456', extractor: 'currentVideo', repeat: 'once', nextRunAt: schedule.at };
    for (const patch of [{ requestId: 'invalid' }, { repeat: 'invalid' }, { nextRunAt: null }, { nextRunAt: '2026-02-30T08:00:00+08:00' },
      { url: 'https://www.douyin.com:8443/video/123' }, { url: 'https://name@www.douyin.com/video/123' }]) {
      const rejected = await f.request('/api/jobs', { method: 'POST', body: { ...body, ...patch } });
      assert.equal(rejected.status, 400);
    }
    assert.equal((await f.request('/api/jobs')).body.jobs.length, 0);
    const results = await Promise.all(Array.from({ length: 4 }, () => f.request('/api/jobs', { method: 'POST', body })));
    const created = results.find(response => response.status === 201);
    assert.deepEqual(results.map(response => response.status).sort(), [200, 200, 200, 201]);
    assert.equal(new Set(results.map(response => response.body.job.taskId)).size, 1);
    assert.equal((await f.request('/api/jobs')).body.jobs.length, 1);
    assert.equal(created.body.schedulerRunning, true);
    assert.equal((await f.request('/api/jobs', { method: 'POST', body: { ...body, repeat: 'weekly' } })).status, 409);
    assert.equal(created.status, 201); assert.equal(created.body.job.runner, 'local'); assert.ok(created.body.job.taskId);
    let state = await current(), mapped = state.tasks.filter(task => task.idempotencyKey === `legacy-job:${created.body.job.id}`);
    assert.equal(mapped.length, 1); assert.equal(mapped[0].kind, 'content.capture'); assert.equal(mapped[0].enabled, true); assert.equal(mapped[0].status, 'scheduled');
    assert.equal(state.runs.filter(run => run.taskId === mapped[0].id).length, 0);
    const change = (action, revision) => f.request('/api/operations/tasks/' + mapped[0].id + '/' + action, { method: 'POST', revision, body: {} });
    const patchTask = (patch, revision) => f.request('/api/operations/tasks/' + mapped[0].id, { method: 'PATCH', revision, body: patch });
    for (const patch of [{ enabled: false }, { schedule: { ...schedule, at: '2028-01-01T10:00:00Z' } },
      { input: { url: 'https://www.douyin.com/video/222222', extractor: 'currentVideo' } }]) {
      assert.equal((await patchTask(patch, state.revision)).status, 409);
    }
    assert.equal((await current()).revision, state.revision);
    const paused = await change('cancel', state.revision);
    assert.equal(paused.status, 200);
    assert.equal((await change('run', paused.body.revision)).status, 409);
    assert.equal((await patchTask({ enabled: true }, paused.body.revision)).status, 409);
    assert.equal((await current()).revision, paused.body.revision);
    assert.equal((await f.request('/api/jobs')).body.jobs[0].enabled, false);
    const restored = await change('resume', paused.body.revision);
    assert.equal(restored.status, 200);
    assert.equal((await f.request('/api/jobs')).body.jobs[0].enabled, true);
    assert.equal((await f.request('/api/jobs')).body.jobs[0].nextRunAt, mapped[0].nextRunAt);
    assert.equal((await change('resume', paused.body.revision)).status, 409);
    assert.equal((await f.request(`/api/jobs/${created.body.job.id}`, { method: 'DELETE' })).status, 200);
    state = await current(); assert.equal(state.tasks.find(task => task.id === mapped[0].id).enabled, false);
    assert.equal((await change('resume', state.revision)).status, 409);
    assert.equal((await f.request('/api/jobs')).body.jobs.length, 0);
    assert.equal(state.runs.filter(run => run.taskId === mapped[0].id).length, 0);
  });

  await t.test('B站视频 and Douyin image drafts cannot enter the Douyin publication queue', async () => {
    const before = (await f.request('/api/automation')).body;
    for (const draftId of ['bili-draft', 'image-draft']) {
      const rejected = await f.request('/api/automation/import-draft', { method: 'POST', revision: before.revision, body: { draftId } });
      assert.equal(rejected.status, 400); assert.match(rejected.body.message, /只支持抖音视频/);
    }
    const after = (await f.request('/api/automation')).body;
    assert.deepEqual(after.items, before.items); assert.equal(after.revision, before.revision);
  });

  await t.test('AI draft imports preserve declarations, infer legacy AI flags, and reject explicit removal through HTTP', async () => {
    const before = (await f.request('/api/automation')).body;
    assert.deepEqual(before.capabilities, { contentDeclaration: true, whenReadySchedule: true, expectedAssetHash: true, creatorPackage: true, packageNotes: true, phonePickup: true, reviewAsset: true, organizeQueue: true, importVideo: true });
    assert.ok(Number.isFinite(Date.parse(before.readySuggestedAt)));
    const conflict = await f.request('/api/automation/import-draft', { method: 'POST', revision: before.revision,
      body: { draftId:'ai-draft', workspaceRevision:'stale' } });
    assert.equal(conflict.status,409);
    assert.match(conflict.body.message,/工作区发生变化/);
    const rejected = await f.request('/api/automation/import-draft', { method: 'POST', revision: before.revision, body: { draftId: 'ai-empty-declaration' } });
    assert.equal(rejected.status, 400); assert.match(rejected.body.message, /AI 视频必须保留/);
    const legacy = await f.request('/api/automation/import-draft', { method: 'POST', revision: before.revision, body: { draftId: 'ai-without-declaration' } });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.body.items.find(row => row.sourceDraftId === 'ai-without-declaration').contentDeclaration, 'ai-generated');
    assert.equal(legacy.body.items.find(row => row.sourceDraftId === 'ai-without-declaration').aiGenerated, true);
    const imported = await f.request('/api/automation/import-draft', { method: 'POST', revision: legacy.body.revision, body: { draftId: 'ai-draft' } });
    assert.equal(imported.status, 200);
    const item = imported.body.items.find(row => row.sourceDraftId === 'ai-draft');
    assert.equal(item.contentDeclaration, 'ai-generated'); assert.equal(item.aiGenerated, true);
    const links = await f.request('/api/automation/draft-status');
    assert.equal(links.status, 200);
    assert.equal(links.body.revision, imported.body.revision);
    assert.equal(links.body.enabled, false);
    assert.equal(links.body.account, '我的账号');
    assert.deepEqual(links.body.items.find(row => row.id === item.id),
      { id:item.id, sourceDraftId:'ai-draft', status:'pending' });
    assert.ok(!JSON.stringify(links.body).includes(f.runtime));
    for (const key of ['events','config','openApi','capabilities','scheduler']) assert.ok(!(key in links.body));
    assert.equal((await f.request('/api/automation/draft-status?draft=all')).status,404);
    const endpoint = `/api/automation/items/${item.id}/review-asset`;
    // A declaration alone does not give an imported draft a production run.
    // Both downloads must leave the pending draft and queue version intact.
    const materialHeaders = { 'Sec-Fetch-Site': 'same-origin', 'X-Doufeng-Package': '1' };
    for (const kind of ['package-notes', 'package']) {
      const path = `/api/automation/items/${item.id}/${kind}`;
      assert.equal((await f.request(path, { headers: materialHeaders })).status, 428);
      const noRun = await f.request(path, { headers: materialHeaders, revision: imported.body.revision });
      assert.equal(noRun.status, 409);
      assert.match(noRun.body.message, /本机送审稿/);
      assert.equal(noRun.body.caption, undefined);
    }
    const afterLookup = (await f.request('/api/automation')).body;
    assert.equal(afterLookup.revision, imported.body.revision);
    assert.equal(afterLookup.items.find(row => row.id === item.id).contentDeclaration, 'ai-generated');
    assert.equal((await f.request(endpoint, { revision: imported.body.revision })).status, 403);
    const headers = { 'Sec-Fetch-Site': 'same-origin' };
    const preview = await f.request(endpoint, { revision: imported.body.revision, headers });
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.body, { ok: true, sha256: createHash('sha256').update(f.bytes).digest('hex'), duplicate: false });
    assert.equal((await f.request('/api/automation')).body.revision, imported.body.revision);
    assert.equal((await f.request(`/api/automation/items/${item.id}/approve`, { method: 'POST',
      headers: { ...headers, Origin: f.address }, revision: imported.body.revision, body: { approvalSource: 'workbench', reviewed: true }
    })).status, 409);
    const edited = await f.request(`/api/automation/items/${item.id}/edit`, { method: 'POST', revision: imported.body.revision, body: { title: 'AI萌宠续集', caption: '原创AI故事' } });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.items.find(row => row.id === item.id).contentDeclaration, 'ai-generated');
    assert.equal((await f.request(endpoint, { revision: imported.body.revision, headers })).status, 409);
  });

  await t.test('new checked-media preview coexists with uploads/daily previews and rejects other runtime files', async () => {
    for (const path of [f.generated, f.upload, f.daily]) {
      const response = await fetch(`${f.address}/api/media?path=${encodeURIComponent(path)}`);
      assert.equal(response.status, 200, path); assert.equal(response.headers.get('content-type'), 'video/mp4');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), f.bytes);
    }
    const archive = f.address + '/api/media?path=' + encodeURIComponent(f.generated);
    const partial = await fetch(archive, { headers: { Range:'bytes=-9' } });
    assert.equal(partial.status,206);
    assert.equal(partial.headers.get('x-doufeng-video-verified'),null);
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()),f.bytes.subarray(-9));
    const proof = { Origin:f.address,'Sec-Fetch-Site':'same-origin','X-Doufeng-Video-Size':'64',
      'X-Doufeng-Video-Sha256':createHash('sha256').update(f.bytes).digest('hex') };
    const verified = await fetch(archive,{method:'HEAD',headers:proof});
    assert.equal(verified.status,200);
    assert.equal(verified.headers.get('x-doufeng-video-verified'),'1');
    const mismatch=await fetch(archive,{method:'HEAD',headers:{...proof,'X-Doufeng-Video-Sha256':'a'.repeat(64)}});
    assert.equal(mismatch.status,409);
    const range = await fetch(`${f.address}/api/media?path=${encodeURIComponent(f.upload)}`, { headers: { Range: 'bytes=2-5' } });
    assert.equal(range.status, 206); assert.deepEqual(Buffer.from(await range.arrayBuffer()), f.bytes.subarray(2, 6));
    const hidden = await fetch(`${f.address}/api/media?path=${encodeURIComponent(join(f.runtime, 'workbench.json'))}`); assert.equal(hidden.status, 403);
    await writeFile(f.generated, Buffer.alloc(64, 255));
    assert.equal((await fetch(archive,{headers:{Range:'bytes=5-8'}})).status,409);
    assert.equal((await fetch(archive,{method:'HEAD',headers:proof})).status,409);
    const corrupt = await fetch(`${f.address}/api/media?path=${encodeURIComponent(f.generated)}`); assert.notEqual(corrupt.status, 200);
    const unchanged = await fetch(`${f.address}/api/media?path=${encodeURIComponent(f.upload)}`); assert.equal(unchanged.status, 200);
    const ledger = join(f.runtime,'media-automation','state.json'), saved=await readFile(ledger);
    try {
      await writeFile(ledger,'{"jobs":[');
      for (const path of [f.upload,f.daily]) {
        const unaffected = await fetch(f.address + '/api/media?path=' + encodeURIComponent(path));
        assert.equal(unaffected.status,200);
        assert.deepEqual(Buffer.from(await unaffected.arrayBuffer()),f.bytes);
      }
    } finally { await writeFile(ledger,saved); }
  });
});
