import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { AutopilotService } from '../server/autopilot-service.mjs';
import { GrowthAdvisor } from '../server/growth-advisor.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';

const DAY = 86400000, DUE = Date.parse('2026-12-15T09:00:00+08:00');
const account = '试验工作区';
const series = { name: '周末手账', audience: '手账新手', promise: '用一支笔画出每天的生活', topics: ['花市', '草坪', '咖啡店'] };
const planSeries = { action: 'plan', series, enabled: true };
const defaultText = '帮我安排明天的内容', choice = '明天安排一期公园日落';
const png = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), Buffer.alloc(48, 1)]);
const video = Buffer.concat([Buffer.from([0,0,0,24]), Buffer.from('ftypisom'), Buffer.alloc(48, 2)]);

// Only JSON stores and the claim / plan logic are real. No timers, remote
// calls, model server, encoder, browser, credentials or live queue are used.
async function fixture(t) {
  const temp = await realpath(tmpdir()), root = await mkdtemp(join(temp, 'doufeng-decision-'));
  let clock = DUE - DAY;
  const now = () => clock, calls = {render: [], brain: [], forbidden: []};
  const workspace = new JsonStore(join(root, 'workspace.json'), {account, drafts: [], trash: [], metrics: []});
  const forbidden = async () => { calls.forbidden.push(true); assert.fail('unexpected external action'); };
  const render = async args => {
    calls.render.push(args.runId);
    const dir = join(root, 'autopilot', 'media', args.runId);
    await mkdir(dir, {recursive: true});
    await writeFile(join(dir, 'poster.png'), png);
    if (args.format === 'both') await writeFile(join(dir, 'video.mp4'), video);
  };
  const options = {
    now, workspace, originals: {snapshot: async () => ({posts: []}), importEdition: forbidden},
    automation: {store: {read: async () => ({value: {config: {}, items: []}})}, importDraft: forbidden, publisher: {publish: forbidden}},
    plan: () => ({candidates: [{id: 'base', title: '原先的题目', reason: '本机选题'}], insights: []}),
    brain: async ({topic}) => {
      calls.brain.push(topic.title);
      return {title: '纸上的风景', hook: '把一片叶子放在纸上。', beats: ['铺纸','描边','上色'],
        caption: '纸上的第' + calls.brain.length + '幅画，今天试着画' + topic.title, cta: '你会选什么颜色？', method: 'model'};
    },
    render, renderRace: args => render({...args, format: 'both'}), feed: forbidden, readVotes: forbidden,
  };
  const services = [];
  function pair() {
    const ap = new AutopilotService(root, options);
    const advisor = new GrowthAdvisor(root, {autopilot: ap, now, collect: forbidden, brain: forbidden});
    ap.advisor = advisor;
    services.push({ap, advisor});
    return {ap, advisor};
  }
  const {ap, advisor} = pair();
  t.after(async () => {
    for (const service of services) { service.advisor.stop(); await service.ap.stop(); }
    const path = await realpath(root);
    assert.equal(dirname(path), temp);
    assert.match(basename(path), /^doufeng-decision-/);
    await rm(path, {recursive: true, force: true});
    assert.deepEqual(calls.forbidden, []);
  });
  const configured = await ap.configure({mode: 'rules', time: '09:00', format: 'post'}, (await ap.snapshot()).revision);
  await ap.enable(configured.revision);
  const act = async input => advisor.act({account, ...input}, (await advisor.store.read()).revision);
  const growth = async input => ap.growth(input, (await ap.snapshot()).revision);
  async function plan(text = defaultText, approve = true) {
    const {plans: [row]} = await act({action: 'plan', text});
    assert.equal(row.status, 'review');
    assert.equal(row.date, '2026-12-15');
    if (approve) await act({action: 'approve', id: row.id});
    return row;
  }
  async function tick(at = DUE, service = ap) {
    clock = at;
    await service.tick();
    await service.inFlight?.done;
    return service.snapshot();
  }
  return {ap, advisor, workspace, calls, act, growth, plan, pair, tick};
}

test('an approved topic creates exactly one local review at the ordinary Beijing slot, across a service restart', async t => {
  const f = await fixture(t);
  const row = await f.plan(choice);
  assert.equal(row.title, '公园日落');
  assert.equal((await f.tick(DUE - 1)).runs.length, 0);
  const first = await f.tick();
  assert.equal(first.runs.length, 1, first.scheduler.error);
  const [run] = first.runs;
  assert.equal(run.status, 'review', run.error);
  assert.equal(run.trigger, 'daily');
  assert.equal(run.advisorPlanId, row.id);
  assert.equal(run.topic.title, row.title);
  assert.equal(run.feedback, row.hook);
  assert.equal(first.scheduler.nextAt, '2026-12-16T09:00:00+08:00');
  await f.tick(DUE + 60000);
  await f.ap.stop();
  const {ap, advisor} = f.pair();
  assert.equal((await f.tick(DUE + 120000, ap)).runs.length, 1);
  assert.deepEqual(f.calls.brain, [row.title]);
  assert.deepEqual(f.calls.render, [run.id]);
  const {plans: [projected]} = await advisor.snapshot();
  assert.equal(projected.status, 'produced');
  assert.equal(projected.runId, run.id);
  assert.equal(projected.runStatus, 'review');
  await assert.rejects(f.act({action: 'discard', id: row.id}), {status: 409});
  assert.deepEqual((await f.workspace.read()).value.drafts, []);
});

test('a pending plan never replaces the current strategy or acquires a production ID', async t => {
  const f = await fixture(t);
  const row = await f.plan(choice, false);
  const result = await f.tick();
  assert.equal(result.runs.length, 1, result.scheduler.error);
  assert.equal(result.runs[0].topic.title, '原先的题目');
  assert.equal(result.runs[0].status, 'review', result.runs[0].error);
  assert.ok(!result.runs[0].advisorPlanId);
  assert.equal((await f.advisor.snapshot()).plans.find(r => r.id === row.id).status, 'review');
});

test('approval does not bypass a paused scheduler, change account or consume another workspace’s slot', async t => {
  const f = await fixture(t), row = await f.plan(choice);
  const paused = await f.ap.pause((await f.ap.snapshot()).revision);
  assert.equal((await f.tick()).runs.length, 0);
  await f.ap.enable(paused.revision);
  await f.workspace.update(w => { w.account = '其他账号'; });
  assert.equal((await f.tick()).runs.length, 0);
  assert.deepEqual((await f.advisor.snapshot()).plans, []);
  await assert.rejects(f.act({action: 'discard', id: row.id}), {status: 409});
  await f.workspace.update(w => { w.account = account; });
  assert.equal((await f.tick()).runs[0].advisorPlanId, row.id);
});

test('discard between selection and claim invalidates the old revision before rendering', async t => {
  const f = await fixture(t), row = await f.plan(choice);
  const original = f.advisor.dailySlot.bind(f.advisor);
  f.advisor.dailySlot = async (...args) => {
    const slot = await original(...args);
    await f.act({action: 'discard', id: row.id});
    return slot;
  };
  const result = await f.tick();
  assert.equal(result.runs.length, 0);
  assert.deepEqual(f.calls.render, []);
  assert.equal(result.scheduler.due, true);
  f.advisor.dailySlot = original;
  assert.equal((await f.tick()).runs[0].topic.title, '原先的题目');
});

test('a changed series index invalidates the approved episode instead of silently producing a different instalment', async t => {
  const f = await fixture(t);
  const s = await f.growth(planSeries);
  const row = await f.plan();
  assert.equal(row.kind, 'series');
  await f.ap.run({series: true}, s.revision);
  await f.ap.inFlight?.done;
  const manual = await f.ap.snapshot();
  assert.equal(manual.runs[0].status, 'review', manual.runs[0].error);
  assert.equal(manual.growth.upcoming[0].episode, 2);
  const daily = await f.tick();
  assert.equal(daily.runs.length, 1);
  assert.equal(daily.runs[0].trigger, 'manual');
  assert.ok(!daily.runs[0].advisorPlanId);
});

test('a voted series keeps its exact episode and waits for review rather than skipping to the next one', async t => {
  const f = await fixture(t);
  await f.growth({action: 'coast-start'});
  const row = await f.plan();
  assert.equal(row.kind, 'series');
  const started = await f.tick();
  assert.equal(started.runs.length, 1, started.scheduler.error);
  const [run] = started.runs;
  assert.equal(run.status, 'review', run.error);
  assert.equal(run.advisorPlanId, row.id);
  assert.equal(run.episode.episode, 1);
  assert.equal(started.growth.coast.stage, 'review');
  assert.equal(run.format, 'both');
  await assert.rejects(f.act({action: 'plan', text: '帮我安排今天的内容'}), {status: 409});
  const {plans: [task]} = await f.act({action: 'plan', text: defaultText});
  assert.equal(task.kind, 'task');
  assert.equal(task.runId, run.id);
  await f.act({action: 'approve', id: task.id});
  assert.equal((await f.tick(DUE + DAY)).runs.length, 1);
  assert.equal(f.calls.render.length, 1);
});

test('a separate approved topic never bypasses the active audience-vote series', async t => {
  const f = await fixture(t);
  await f.growth({action: 'coast-start'});
  const row = await f.plan(choice);
  assert.equal(row.kind, 'topic');
  const result = await f.tick();
  assert.equal(result.runs.length, 0);
  assert.equal(result.growth.coast.episode, 1);
  assert.equal(result.growth.coast.stage, 'ready');
  assert.deepEqual(f.calls.render, []);
});

async function declining(t, autoReduce = true) {
  const f = await fixture(t);
  await f.growth(planSeries);
  const works = Array.from({length: 6}, (_, index) => {
    const observed = DUE - (7 - index) * DAY;
    return {workId: String(900000 + index), title: '练习 ' + index,
      publishedAt: new Date(observed - 3 * DAY).toISOString(), observedAt: new Date(observed).toISOString(),
      plays: 1000, followers: index < 3 ? 4 : 1};
  });
  f.advisor.collect = async () => ({owner: 'a'.repeat(24), works});
  await f.act({action: 'configure', enabled: true, link: true, keyword: '', autoReduce});
  for (const [i, work] of works.entries()) {
    await f.act({action: 'label', workId: work.workId, series: i < 3 ? '对照栏目' : series.name});
  }
  const {signals} = await f.advisor.snapshot();
  assert.equal(signals.cooldowns[0].series, series.name);
  assert.equal(Date.parse(signals.cooldowns[0].until), DUE + 5 * DAY);
  return f;
}

test('the selected cooldown consumes only its rest day, resumes the following day and never opens the queue', async t => {
  const f = await declining(t);
  const result = await f.tick();
  assert.equal(result.runs.length, 0);
  assert.equal(result.scheduler.due, false);
  assert.equal(result.config.enabled, true);
  assert.equal(result.config.time, '09:00');
  assert.match(JSON.stringify(result.events), /降频/);
  assert.equal((await f.tick(DUE + 1000)).runs.length, 0);
  assert.deepEqual(f.calls.render, []);
  const resumed = await f.tick(DUE + DAY);
  assert.equal(resumed.runs.length, 1);
  assert.equal(resumed.runs[0].status, 'review', resumed.runs[0].error);
  assert.equal(resumed.runs[0].episode.episode, 1);
});

test('cooldown of a different workspace cannot consume the scheduled day', async t => {
  const f = await declining(t);
  await f.workspace.update(w => { w.account = '其他账号'; });
  const before = await f.ap.store.read();
  const result = await f.tick();
  assert.equal(result.runs.length, 0);
  assert.equal((await f.ap.store.read()).value.lastScheduledDay, before.value.lastScheduledDay);
  await f.workspace.update(w => { w.account = account; });
  assert.equal((await f.ap.snapshot()).scheduler.due, true);
});

test('disabling automatic downranking preserves the original daily series on a low-performance day', async t => {
  const f = await declining(t, false);
  const result = await f.tick();
  assert.equal(result.runs.length, 1);
  assert.equal(result.runs[0].episode.episode, 1);
  assert.equal(result.runs[0].episode.seriesName, series.name);
  assert.equal(result.runs[0].status, 'review', result.runs[0].error);
});
