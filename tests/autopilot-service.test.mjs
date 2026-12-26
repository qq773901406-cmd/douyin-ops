import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, link, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { AutopilotService, agenda, validatePlan } from '../server/autopilot-service.mjs';
import { createOriginalPosts } from '../server/original-posts.mjs';
import { AutomationService } from '../server/automation-service.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';

const NOW = Date.parse('2026-12-15T01:00:00Z'); // 09:00 Beijing
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(40, 1)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(40, 2)]);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const strategy = () => ({ candidates: [{ id: 'topic-one', title: '猫咪的周末', reason: '本地样本', score: 70 }], insights: [{ title: '观察', detail: '偏好轻松生活' }], sampleSize: 2 });
const content = n => ({ title: `猫咪日常${n}`, caption: `原创生活正文第${n}篇。`, hook: '一个悠闲的开始', beats: ['晒太阳', '伸懒腰', '慢慢散步'], cta: '留一点空闲', method: 'rules' });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function fixture(t) {
  // Windows TEMP can be an 8.3 alias. Exercise the same canonical path contract as the live data directory.
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'doufeng-autopilot-test-')), runtime = join(root, 'runtime'); await mkdir(runtime);
  let clock = NOW;
  const calls = { brain: [], render: [], feed: [], plan: [], publish: [] };
  const workspace = new JsonStore(join(runtime, 'workspace.json'), { account: '测试账号', persona: '萌宠生活', audience: '养猫人群', drafts: [], trash: [], metrics: [] });
  const originals = createOriginalPosts({ runtimeDir: runtime, now: () => clock });
  const automation = new AutomationService(runtime);
  automation.publisher = { async publish() { calls.publish.push(true); assert.fail('测试禁止实发'); } };
  const queueFolder = join(runtime, 'test-queue-assets'); await mkdir(queueFolder);
  await automation.store.update(state => { state.config.folder = queueFolder; });
  const dependencies = {
    workspace, originals, automation, now: () => clock,
    plan(args) { calls.plan.push(args); return strategy(); },
    async brain(args) { calls.brain.push(args); return content(calls.brain.length); },
    async render(args) {
      calls.render.push(args);
      const directory = join(runtime, 'autopilot', 'media', args.runId); await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'poster.png'), PNG);
      if (args.format === 'both') await writeFile(join(directory, 'video.mp4'), MP4);
    },
    async feed(...args) { calls.feed.push(args); return { items: [] }; },
    async inspect() { return { ready: true, models: ['test-local'] }; },
    async renderer() { return { ready: true }; },
    interval: 60000,
  };
  const service = new AutopilotService(runtime, dependencies);
  const services = [service];
  t.after(async () => {
    for (const item of services) await item.stop(); automation.stop();
    assert.deepEqual(calls.publish, []);
    const part = relative(temp, await realpath(root)); assert.ok(part && !part.startsWith('..') && !isAbsolute(part));
    await rm(root, { recursive: true, force: true });
  });
  async function finish() { await service.inFlight?.done; return service.snapshot(); }
  async function produce(input = {}) { const before = await service.snapshot(); await service.run(input, before.revision); return finish(); }
  return { root, runtime, service, workspace, originals, automation, calls, queueFolder, finish, produce,
    setTime(value) { clock = value; },
    restart() { const item = new AutopilotService(runtime, dependencies); services.push(item); return item; },
  };
}

test('a fixed workspace review period survives restart without erasing history or suppressing uncertain jobs', async t => {
  const f = await fixture(t);
  const account = '测试账号', since = '2026-12-15';
  await f.automation.store.update(({config}) => Object.assign(config, { reviewSince: since, reviewWorkspace: account }));
  await f.workspace.update(w => {
    w.ideas = [{date:'2026/12/14'}, {date:'2026/12/15'}];
    w.metrics = [{collectedAt:'2026-12-14T15:59:59Z'}, {collectedAt:'2026-12-14T16:00:00Z'}];
  });
  await f.service.store.update(s => {
    Object.assign(s.config, {account, enabled:true});
    for (let n = 0; n < 3; n++) s.runs.push({id:randomUUID(),account,day:'2026-12-14',status:'review',startedAt:'2026-12-14T12:00:00Z'});
  });
  const ap = f.restart();
  assert.equal(await ap.reviewSince('其他账号'), '');
  const initial=await ap.home();
  assert.equal(initial.reviewSince, since);
  assert.equal(initial.queueRevision,(await f.automation.store.read()).revision);
  assert.equal(initial.workspaceRevision,(await f.workspace.read()).revision);
  const view = await ap.snapshot();
  assert.equal(view.reviewSince, since);
  assert.equal(view.counts.review, 0);
  assert.equal(view.scheduler.due, true);
  assert.deepEqual(f.calls.plan.at(-1).state.ideas, [{date:'2026/12/15'}]);
  assert.deepEqual(f.calls.plan.at(-1).state.metrics, [{collectedAt:'2026-12-14T16:00:00Z'}]);
  assert.equal((await f.workspace.read()).value.metrics.length, 2);
  assert.equal((await ap.store.read()).value.runs.length, 3);
  await ap.store.update(s => { s.runs[0].status = 'uncertain'; });
  const blocked = await ap.snapshot();
  assert.equal(blocked.scheduler.due, false);
  assert.equal(blocked.runs[0].status, 'uncertain');
});

test('configuration validates allowed fields, local model names, dates, public feeds and normalized topics', () => {
  const defaults = validatePlan({}); assert.equal(defaults.enabled, false); assert.equal(defaults.format, 'both'); assert.equal(defaults.time, '09:00');
  const plan = validatePlan({ brief: ' 猫咪 ', topics: ['睡觉', '', '睡觉', ' 散步 '], time: '23:59', format: 'post', mode: 'model', model: 'qwen3:8b', audience: '养猫人群' });
  assert.deepEqual(plan.topics, ['睡觉', '散步']); assert.equal(plan.brief, '猫咪');
  for (const patch of [{ enabled: true }, { account: 'forged' }, { token: 'never' }, { time: '24:00' }, { time: '9:00' }, { format: 'video' }, { mode: 'remote' }, { model: 'cloud-model' }, { model: 'name with space' }, { refreshNews: 'true' }, { refreshNews: true }, { feedUrl: 'http://example.com/rss' }, { feedUrl: 'https://127.0.0.1/rss' }, { feedUrl: 'https://example.com/rss?token=secret' }, { feedUrl: 'https://example.com/rss#private' }, { topics: Array(31).fill('猫') }, { topics: [null] }, { brief: '\0bad' }]) assert.throws(() => validatePlan(patch), { status: 400 });
});

test('snapshot is read-only, returns no fabricated runs and exposes mocked capability checks only', async t => {
  const f = await fixture(t); const first = await f.service.snapshot(), again = await f.service.snapshot();
  assert.equal(first.revision, 'missing'); assert.deepEqual(first.runs, []); assert.equal(first.config.enabled, false); assert.equal(first.scheduler.running, false);
  assert.deepEqual(first, again); assert.equal(f.calls.brain.length, 0); assert.equal(f.calls.render.length, 0);
  assert.deepEqual(await f.service.readiness(), { brain: { ready: true, models: ['test-local'] }, renderer: { ready: true } });
  await assert.rejects(readFile(join(f.runtime, 'autopilot', 'ledger.json')), { code: 'ENOENT' });
});

test('configuration and enable/pause reject stale revisions and preserve the bound account', async t => {
  const f = await fixture(t), first = await f.service.snapshot();
  await assert.rejects(f.service.configure({}, undefined), { status: 428 });
  const edited = await f.service.configure({ brief: '猫咪生活', topics: ['午睡'], format: 'post' }, first.revision);
  await assert.rejects(f.service.enable(first.revision), { status: 409 });
  const enabled = await f.service.enable(edited.revision); assert.equal(enabled.config.account, '测试账号'); assert.equal(enabled.config.enabled, true);
  const paused = await f.service.pause(enabled.revision); assert.equal(paused.config.enabled, false); assert.equal(paused.config.account, '测试账号');
  await f.workspace.update(state => { state.account = ''; });
  await assert.rejects(f.service.enable(paused.revision), { status: 400 });
});

test('daily agenda uses Beijing boundaries, account binding, review backlog and uncertain state gates', () => {
  const base = { config: { enabled: true, time: '09:00', account: 'account' }, lastScheduledDay: '', runs: [] };
  assert.equal(agenda(base, NOW - 1, 'account').due, false); assert.equal(agenda(base, NOW, 'account').due, true);
  assert.equal(agenda(base, NOW, 'other').due, false);
  assert.equal(agenda(base, NOW, 'other').nextAt, '');
  assert.equal(agenda(base, NOW, 'other').hold, 'account');
  assert.equal(agenda(base, NOW - 1, 'account').hold,'clock');
  assert.equal(agenda(base, NOW, 'account').hold,'');
  assert.equal(agenda({ ...base, runs: Array(3).fill({status:'review',account:'other'}) }, NOW, 'account').due, true);
  assert.equal(agenda({ ...base, runs: [{status:'uncertain',account:'other'}] }, NOW, 'account').hold, 'uncertain');
  assert.equal(agenda({ ...base, runs: Array(3).fill({status:'review'}) }, NOW, 'account').nextAt, '');
  for (const status of ['running', 'delivering', 'uncertain']) assert.equal(agenda({ ...base, runs: [{ status }] }, NOW, 'account').due, false);
  assert.equal(agenda({ ...base, runs: Array(3).fill({ status: 'review' }) }, NOW, 'account').due, false);
  assert.equal(agenda({ ...base, lastScheduledDay: '2026-12-15' }, NOW, 'account').nextAt, '2026-12-16T09:00:00+08:00');
  assert.equal(agenda({ ...base, lastScheduledDay: '2026-12-31' }, Date.parse('2026-12-31T12:00:00Z'), 'account').nextAt, '2027-01-01T09:00:00+08:00');
});

test('daily tick runs once per Beijing day across restart and pause does not disable the publishing queue', async t => {
  const f = await fixture(t); let snapshot = await f.service.snapshot();
  snapshot = await f.service.enable(snapshot.revision);
  const queueBefore = await f.automation.store.read();
  f.setTime(NOW - 1); await f.service.tick(); assert.equal(f.calls.brain.length, 0);
  f.setTime(NOW); await f.service.tick(); snapshot = await f.finish();
  assert.equal(snapshot.runs.length, 1); assert.equal(snapshot.runs[0].trigger, 'daily'); assert.equal(snapshot.runs[0].status, 'review',snapshot.runs[0].error);
  await f.service.tick(); assert.equal(f.calls.brain.length, 1);
  const restarted = f.restart(); await restarted.tick(); assert.equal(f.calls.brain.length, 1);
  f.setTime(NOW + 86400000); await restarted.tick(); await restarted.inFlight?.done;
  snapshot = await restarted.snapshot(); assert.equal(snapshot.runs.length, 2); assert.equal(f.calls.brain.length, 2);
  await restarted.pause(snapshot.revision); f.setTime(NOW + 2 * 86400000); await restarted.tick(); assert.equal(f.calls.brain.length, 2);
  assert.deepEqual(await f.automation.store.read(), queueBefore);
});

test('manual concurrent creation claims one run and configuration conflicts while a run is active', async t => {
  const f = await fixture(t), hold = deferred(), entered = deferred();
  f.service.brain = async () => { entered.resolve(); await hold.promise; return content(1); };
  const before = await f.service.snapshot();
  const first = f.service.run({}, before.revision); await entered.promise;
  const second = await Promise.allSettled([f.service.run({}, before.revision)]);
  assert.equal(second[0].status, 'rejected'); assert.equal(second[0].reason.status, 409);
  const current = await f.service.snapshot();
  await assert.rejects(f.service.configure({ brief: '不应变更' }, current.revision), { status: 409 });
  hold.resolve(); await first; const finished = await f.finish(); assert.equal(finished.runs.length, 1); assert.equal(finished.runs[0].status, 'review');
});

test('explicit cancellation prevents late rendering and restarting only recovers records whose owner is gone', async t => {
  const f = await fixture(t), hold = deferred(), entered = deferred();
  f.service.brain = async () => { entered.resolve(); await hold.promise; return content(1); };
  const running = f.service.run({}, (await f.service.snapshot()).revision); await entered.promise;
  const current = await f.service.snapshot(), id = current.runs[0].id;
  await f.service.cancel({ id }, current.revision); hold.resolve(); await running; await f.finish();
  assert.equal((await f.service.snapshot()).runs[0].status, 'cancelled'); assert.equal(f.calls.render.length, 0);
  await f.service.store.update(state => {
    state.runs = ['running', 'delivering', 'running'].map((status, i) => ({ id: randomUUID(), status, owner: i === 2 ? process.pid : 0, account: '测试账号' }));
  });
  const restarted = f.restart(); await restarted.recover();
  assert.deepEqual((await restarted.snapshot()).runs.map(row => row.status), ['interrupted', 'uncertain', 'running']);
  assert.equal(f.calls.render.length, 0);
});

test('service stop aborts active generation and persists interrupted without late review or automatic retry', async t => {
  const f = await fixture(t), entered = deferred();
  f.service.brain = async ({ signal }) => {
    entered.resolve();
    return new Promise((_, reject) => {
      const abort = () => reject(signal.reason);
      if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
    });
  };
  const running = f.service.run({}, (await f.service.snapshot()).revision); await entered.promise;
  await f.service.stop(); await running;
  const result = await f.service.snapshot(); assert.equal(result.runs[0].status, 'interrupted'); assert.equal(f.calls.render.length, 0);
  const restarted = f.restart(); await restarted.recover(); assert.equal((await restarted.snapshot()).runs[0].status, 'interrupted');
});

test('invalid model content fails before rendering and subscription failure stays local with an explicit fallback note', async t => {
  const f = await fixture(t);
  for (const patch of [{ title: '猫'.repeat(21) }, { caption: '' }, { beats: ['only-one'] }, { method: 'remote' }]) {
    f.service.brain = async () => ({ ...content(1), ...patch });
    assert.equal((await f.produce()).runs[0].status, 'failed');
  }
  assert.equal(f.calls.render.length, 0);
  f.service.brain = async () => content(2);
  f.service.feed = async () => { throw new Error('simulated feed unavailable'); };
  await f.service.configure({ refreshNews: true, feedUrl: 'https://www.ithome.com/rss/' }, (await f.service.snapshot()).revision);
  const result = await f.produce();
  assert.equal(result.runs[0].status, 'review'); assert.match(result.runs[0].feedNotice, /订阅读取失败/);
  assert.doesNotMatch(JSON.stringify(result), /simulated feed unavailable/);
});

test('successful production records exact hashes, hides ownership internals and media rejects tampering or hard links', async t => {
  const f = await fixture(t), result = await f.produce(), run = result.runs[0];
  assert.equal(run.status, 'review'); assert.equal(run.posterUrl, `/api/autopilot/media/${run.id}/poster`); assert.equal(run.videoUrl, `/api/autopilot/media/${run.id}/video`);
  assert.equal('checksums' in run, false); assert.equal('owner' in run, false); assert.equal('account' in run, false);
  const stored = (await f.service.store.read()).value.runs[0]; assert.equal(stored.checksums.poster, digest(PNG)); assert.equal(stored.checksums.video, digest(MP4));
  assert.deepEqual((await f.service.media(run.id, 'poster')).bytes, PNG);
  const posterPath = join(f.runtime, 'autopilot', 'media', run.id, 'poster.png');
  await writeFile(posterPath, Buffer.concat([PNG, Buffer.from('changed')]));
  await assert.rejects(f.service.media(run.id, 'poster'), { status: 409 });
  await writeFile(posterPath, PNG); await link(posterPath, join(f.root, 'poster-hardlink.png'));
  await assert.rejects(f.service.media(run.id, 'poster'), { status: 404 });
  await assert.rejects(f.service.file('../escape', 'poster'), { status: 404 });
});

test('invalid rendering and duplicate captions stop before review without importing or queuing assets', async t => {
  const f = await fixture(t);
  f.service.render = async ({ runId }) => { const dir = join(f.runtime, 'autopilot', 'media', runId); await mkdir(dir, { recursive: true }); await writeFile(join(dir, 'poster.png'), Buffer.alloc(30)); };
  const invalid = await f.produce(); assert.equal(invalid.runs[0].status, 'failed');
  assert.equal((await f.originals.snapshot()).posts.length, 0); assert.equal((await f.automation.store.read()).value.items.length, 0);
  const rejected = await f.service.store.update(state => { state.runs.push({ id: randomUUID(), status: 'review', content: content(2), account: '测试账号' }); });
  await f.service.run({}, rejected.revision); const duplicate = await f.finish();
  assert.equal(duplicate.runs[0].status, 'failed'); assert.match(duplicate.runs[0].error, /重复/);
});

test('acceptance writes verified originals and a pending-check video draft locally, without importing the publishing queue', async t => {
  const f = await fixture(t), prepared = await f.produce(), run = prepared.runs[0];
  const accepted = await f.service.review({ id: run.id, decision: 'accept', note: '本机收稿' }, prepared.revision);
  const row = accepted.runs[0]; assert.equal(row.status, 'accepted'); assert.equal(row.postKey, 'local_' + run.id); assert.equal(row.draftId, 'ai-video-' + run.id);
  const originals = await f.originals.snapshot(); assert.equal(originals.posts.length, 1); assert.equal(originals.posts[0].account, '测试账号'); assert.equal(originals.posts[0].aiGenerated, true); assert.equal(originals.posts[0].submitted, false);
  assert.deepEqual((await f.originals.image(row.postKey)).bytes, PNG);
  const draft = (await f.workspace.read()).value.drafts[0]; assert.equal(draft.status, '待检查'); assert.equal(draft.sourceEditionId, run.id); assert.equal(draft.aiGenerated, true); assert.equal(draft.contentDeclaration, 'ai-generated');
  assert.deepEqual(await readFile(draft.asset), MP4); assert.equal((await f.automation.store.read()).value.items.length, 0);
  await assert.rejects(f.service.review({ id: run.id, decision: 'accept' }, accepted.revision), { status: 409 });
});

test('post-only acceptance creates no video draft; rejected feedback can guide explicit local regeneration', async t => {
  const f = await fixture(t); await f.service.configure({ format: 'post' }, (await f.service.snapshot()).revision);
  let snapshot = await f.produce(), original = snapshot.runs[0];
  snapshot = await f.service.review({ id: original.id, decision: 'reject', note: '减少口号，增加细节' }, snapshot.revision);
  assert.equal(snapshot.runs[0].status, 'rejected'); assert.equal((await f.originals.snapshot()).posts.length, 0);
  snapshot = await f.produce({ retryId: original.id }); assert.equal(snapshot.runs[0].retryId, original.id);
  assert.match(f.calls.brain.at(-1).config.brief, /减少口号，增加细节/);
  assert.equal(f.calls.brain.at(-1).config.rewriteIndex,1);
  assert.equal(f.calls.brain.at(-1).config.previousDraft.caption,original.content.caption);
  assert.match(snapshot.runs[0].flags.join(' '),/离线规则/);
  snapshot = await f.service.review({ id: snapshot.runs[0].id, decision: 'accept' }, snapshot.revision);
  assert.equal(snapshot.runs[0].status, 'accepted'); assert.equal(snapshot.runs[0].draftId, '');
  assert.equal((await f.workspace.read()).value.drafts.length, 0); assert.equal((await f.originals.snapshot()).posts.length, 1);
});

test('regenerating a rejected caption verbatim stops before a second render', async t => {
  const f = await fixture(t), prepared = await f.produce(), original = prepared.runs[0];
  await f.service.review({id:original.id,decision:'reject',note:'请更换措辞'},prepared.revision);
  f.service.brain = async () => original.content;
  const next = await f.produce({retryId:original.id});
  assert.equal(next.runs[0].status,'failed');
  assert.match(next.runs[0].error,/重复/);
  assert.equal(f.calls.render.length,1);
  const retried = await f.produce({retryId:next.runs[0].id});
  assert.equal(retried.runs[0].feedback, '请更换措辞');
});

const revisionCopy = {title:'窗台上的橘猫',caption:'橘猫走上窗台晒太阳。',hook:'阳光照进屋里。',beats:['走上窗台','伸伸懒腰','晒晒太阳'],cta:'你家的猫在做什么？',tags:['猫咪日常']};
test('direct revisions keep previous media, rerender without inference and leave one review', async t => {
  const f=await fixture(t), first=(await f.produce()).runs[0];
  const second=await f.produce({editId:first.id,edit:revisionCopy});
  assert.equal(second.runs[0].status,'review');
  assert.equal(second.runs[0].content.method,'edited');
  assert.equal(second.runs[1].supersededBy,second.runs[0].id);
  assert.equal(second.counts.review,1);
  assert.deepEqual((await f.service.media(first.id,'poster')).bytes,PNG);
  const third=await f.produce({editId:second.runs[0].id,edit:{...revisionCopy,title:'橘猫的午后'}});
  assert.equal(third.runs[0].status,'review');assert.equal(third.counts.review,1);
  assert.equal(f.calls.brain.length,1);assert.equal(f.calls.render.length,3);
  assert.equal((await f.originals.snapshot()).posts.length,0);
  await assert.rejects(f.produce({editId:first.id,edit:revisionCopy}),{status:409});
});

test('editing validates sources and account, render failure keeps original under review', async t => {
  const f=await fixture(t), editId=(await f.produce()).runs[0].id;
  for(const patch of [{title:''},{beats:[]},{caption:'http://example.com/new-link'},{method:'model'},{tags:['a b']}]){
    await assert.rejects(f.produce({editId,edit:{...revisionCopy,...patch}}),{status:400});
  }
  f.service.render=async()=>{throw new Error('编码失败');};
  const failed=await f.produce({editId,edit:revisionCopy});
  assert.equal(failed.runs[0].status,'failed');assert.equal(failed.runs[1].status,'review');
  await f.workspace.update(state=>{state.account='另一个账号';});
  await assert.rejects(f.produce({editId,edit:revisionCopy}),{status:409});
});

test('cross-account review and handoff are rejected before touching originals or queue', async t => {
  const f = await fixture(t), prepared = await f.produce();
  await f.workspace.update(state => { state.account = '其他账号'; });
  await assert.rejects(f.service.review({ id: prepared.runs[0].id, decision: 'accept' }, prepared.revision), { status: 409 });
  assert.equal((await f.originals.snapshot()).posts.length, 0);
  assert.equal((await f.service.snapshot()).runs[0].accountChanged, true);
  await f.workspace.update(state => { state.account = '测试账号'; });
  const accepted = await f.service.review({ id: prepared.runs[0].id, decision: 'accept' }, prepared.revision);
  await f.workspace.update(state => { state.account = '其他账号'; });
  await assert.rejects(f.service.handoff({ id: accepted.runs[0].id, action: 'queue' }, accepted.revision), { status: 409 });
  assert.equal((await f.automation.store.read()).value.items.length, 0);
});

test('post-only acceptance rechecks an account changed during local delivery instead of marking it accepted', async t => {
  const f = await fixture(t); await f.service.configure({ format: 'post' }, (await f.service.snapshot()).revision);
  const prepared = await f.produce(), id = prepared.runs[0].id;
  const readOriginals = f.originals.snapshot.bind(f.originals);
  let changed = false;
  f.originals.snapshot = async () => {
    if (!changed) { changed = true; await f.workspace.update(state => { state.account = '切换后的账号'; }); }
    return readOriginals();
  };
  const result = await f.service.review({ id, decision: 'accept' }, prepared.revision);
  assert.equal(result.runs[0].status, 'uncertain', 'account changes during acceptance must require reconciliation');
  assert.equal(result.runs[0].accountChanged, true);
});

test('tampered review media becomes uncertain without writing originals and reconcile is explicit and idempotent', async t => {
  const f = await fixture(t), prepared = await f.produce(), id = prepared.runs[0].id;
  const file = join(f.runtime, 'autopilot', 'media', id, 'poster.png'); await writeFile(file, Buffer.concat([PNG, Buffer.from('changed')]));
  let snapshot = await f.service.review({ id, decision: 'accept' }, prepared.revision);
  assert.equal(snapshot.runs[0].status, 'uncertain'); assert.equal((await f.originals.snapshot()).posts.length, 0);
  await writeFile(file, PNG);
  await assert.rejects(f.service.review({ id, decision: 'accept' }, snapshot.revision), { status: 409 });
  snapshot = await f.service.review({ id, decision: 'reconcile' }, snapshot.revision);
  assert.equal(snapshot.runs[0].status, 'accepted'); assert.equal((await f.originals.snapshot()).posts.length, 1);
  // Simulate a crash after both local copies exist but before the final ledger commit.
  const uncertain = await f.service.store.update(state => { state.runs[0].status = 'uncertain'; });
  snapshot = await f.service.review({ id, decision: 'reconcile' }, uncertain.revision);
  assert.equal(snapshot.runs[0].status, 'accepted'); assert.equal((await f.originals.snapshot()).posts.length, 1); assert.equal((await f.workspace.read()).value.drafts.length, 1);
});

test('explicit queue handoff only imports pending without approval; repeated or modified drafts cannot be handed off again', async t => {
  const f = await fixture(t), prepared = await f.produce(), id = prepared.runs[0].id;
  let snapshot = await f.service.review({ id, decision: 'accept' }, prepared.revision);
  snapshot = await f.service.handoff({ id, action: 'queue' }, snapshot.revision);
  const queue = (await f.automation.store.read()).value;
  assert.equal(queue.items.length, 1); assert.equal(queue.items[0].status, 'pending'); assert.equal(queue.items[0].approval, null); assert.equal(queue.items[0].scheduledAt, ''); assert.equal(queue.config.enabled, false);
  assert.equal(queue.items[0].sourceDraftId, 'ai-video-' + id); assert.equal(queue.items[0].aiGenerated, true);
  const filesBefore = (await readdir(f.queueFolder)).sort();
  await assert.rejects(f.service.handoff({ id, action: 'queue' }, snapshot.revision), { status: 409 });
  assert.equal((await f.automation.store.read()).value.items.length, 1); assert.deepEqual((await readdir(f.queueFolder)).sort(), filesBefore);
  await f.workspace.update(state => { state.drafts[0].caption = '人工修改后的文案'; });
  await assert.rejects(f.service.handoff({ id, action: 'queue' }, snapshot.revision), { status: 409 });
});
