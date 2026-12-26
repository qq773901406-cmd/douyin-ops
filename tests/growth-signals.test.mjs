import test from 'node:test';
import assert from 'node:assert/strict';
import { growthSignals, updateWindows } from '../server/growth-signals.mjs';
import { buildChoices, makeDecision } from '../server/growth-decisions.mjs';

const HOUR = 3600000, epoch = Date.parse('2026-12-01T08:30:00+08:00');
const ms = hours => epoch + hours * HOUR;
const at = hours => new Date(ms(hours)).toISOString();
const sample = (age, patch = {}) => ({
  workId: '9988776655443322110', title: '平行弯道', series: '街区赛车',
  publishedAt: '2026-12-01T08:30:00+08:00', observedAt: at(age),
  plays: 1000, followers: 3, likes: 10, comments: 5, shares: 2, ...patch,
});
const manual = (window, patch = {}) => ({
  workId: sample(0).workId, manual: true, window, plays: 1000, followers: 3, ...patch,
});
const initial = () => updateWindows([], [sample(1, {plays: 10, followers: 0})], ms(1));

test('a play count is captured at or after each due instant, never before or outside tolerance', () => {
  for (const target of [24, 72]) {
    const field = 'h' + target, status = 'status' + target;
    const pre = growthSignals(initial(), ms(target) - 1);
    assert.equal(pre.nextDue, at(target));
    assert.equal(pre.reviews[0][status], 'pending');
    for (const t of [ms(target), ms(target + 2) - 1]) {
      const pending = growthSignals(initial(), t);
      assert.deepEqual(pending.dueIds, [sample(1).workId]);
      assert.equal(pending.reviews[0][status], 'due');
      assert.equal(pending.nextDue, at(target));
      const when = new Date(t).toISOString();
      const works = updateWindows(initial(), [sample(target, {observedAt: when})], t);
      const result = growthSignals(works, t);
      assert.equal(works[0][field].observedAt, when);
      assert.equal(result.reviews[0][status], 'captured');
      assert.equal(result.summary['paired' + target], 1);
      assert.equal(result.nextDue, target === 24 ? at(72) : null);
      assert.deepEqual(result.dueIds, []);
    }
    const late = updateWindows(initial(), [sample(target + 2)], ms(target + 2));
    assert.equal(late[0][field], null);
    assert.equal(growthSignals(late, ms(target + 2)).reviews[0][status], 'missed');
  }
});

test('a late discovery registers the real latest snapshot and never backdates it to historical windows', () => {
  const works = updateWindows([], [sample(90)], ms(90));
  const result = growthSignals(works, ms(90));
  assert.equal(result.reviews[0].latest.observedAt, at(90));
  assert.equal(result.reviews[0].publishedAt, at(0));
  assert.equal(result.nextDue, null);
  assert.deepEqual(result.summary, {works: 1, captured24: 0, captured72: 0, paired24: 0, paired72: 0,
    due: 0, pending: 0, missed: 2});
  assert.deepEqual(result.reviews[0].delta, {plays: null, followers: null, perK: null, intervalPerK: null});
});

test('deduplicates decimal work IDs without title matching, preserves empty intervals and accounts for out-of-order data', () => {
  const observations = [
    sample(73, {plays: 2500, followers: 12}), sample(24.5), sample(24.5),
    sample(25, {plays: 1100, followers: 5}), sample(24, {workId: '9988776655443322111'}),
    sample(140, {plays: 3000, followers: 15}),
  ];
  const before = structuredClone(observations);
  const works = updateWindows([], observations, ms(140));
  assert.equal(works.length, 2);
  assert.equal(works[0].workId, '9988776655443322110');
  assert.equal(works[0].h24.observedAt, at(24.5));
  assert.equal(works[0].h72.observedAt, at(73));
  assert.equal(works[0].latest.plays, 3000);
  assert.deepEqual(growthSignals(works, ms(140)).reviews[0].delta,
    {plays: 1500, followers: 9, perK: 1.8, intervalPerK: 6});
  assert.deepEqual(updateWindows(works, observations, ms(140)), works);
  assert.deepEqual(observations, before);
  const previous = structuredClone(works);
  assert.deepEqual(updateWindows(works, [], ms(10)), previous);
  const old = growthSignals(works, ms(60));
  assert.equal(old.reviews[0].h72, null);
  assert.equal(old.reviews[0].latest.observedAt, at(24.5));
  assert.deepEqual(works, previous);
});

test('never joins counters across polls, and does not equate missing follows with zero', () => {
  let works = updateWindows([], [sample(24, {followers: null}), sample(24.2, {plays: null, followers: 22})], ms(25));
  assert.equal(works[0].h24.followers, null);
  assert.equal(works[0].h24.perK, null);
  assert.equal(works[0].latest.followers, null);
  assert.equal(growthSignals(works, ms(25)).summary.paired24, 0);
  works = updateWindows(works, [sample(25, {plays: 1400, followers: 0}), sample(25.1, {plays: 1800, followers: 8}),
    sample(72, {plays: 2800, followers: null})], ms(72));
  assert.equal(works[0].h24.plays, 1400);
  assert.equal(works[0].h24.perK, 0);
  assert.equal(works[0].latest.followers, null);
  assert.equal(works[0].h72.followers, null);
  const {summary, reviews} = growthSignals(works, ms(73));
  assert.equal(summary.paired24, 1);
  assert.equal(summary.paired72, 0);
  assert.deepEqual(reviews[0].delta, {plays: 1400, followers: null, perK: null, intervalPerK: null});
  const zero = updateWindows([], [sample(24, {plays: 0, followers: 0})], ms(24));
  assert.equal(zero[0].h24.perK, null);
});

test('rejects rollback and conflicting ID history while permitting delayed data for a genuinely earlier window', () => {
  const prior = updateWindows([], [sample(72, {plays: 1500, followers: 8})], ms(73));
  const next = updateWindows(prior, [
    sample(73, {plays: 1500, followers: 7}), sample(73, {plays: 1300, followers: 8}),
    sample(24, {plays: 1550, followers: 4}), sample(24, {followers: 9}),
    sample(24, {publishedAt: at(1)}), sample(72, {plays: 1550, followers: 9}),
  ], ms(90));
  assert.deepEqual(next, prior);
  const final = updateWindows(prior, [sample(24)], ms(90));
  assert.equal(final[0].h24.followers, 3);
  assert.equal(final[0].latest.observedAt, at(72));
});

test('timestamps, ownership metadata and count input are validated before recommending', () => {
  const invalid = [{workId: 'abc'}, {workId: 9988776655443322111}, {workId: '0'}, {workId: '000123'},
    {publishedAt: '2026-02-30T00:00:00Z'}, {observedAt: '2026-12-02T00:30'},
    {platform: 'bilibili'}, {visibility: 'restricted'}, {observedAt: at(30)}, {observedAt: at(-1)}];
  assert.deepEqual(updateWindows([], invalid.map(p => sample(24, p)), ms(24)), []);
  for (const bad of [null, '', -1, 3000, '1.5', '2e3', false, Number.MAX_SAFE_INTEGER + 1]) {
    const works = updateWindows([], [sample(24, {followers: bad, accountFollowers: 13, net: 3})], ms(24));
    assert.equal(works[0].h24.followers, null);
  }
  const unknown = updateWindows([], [sample(24, {plays: null, followers: 9})], ms(25));
  assert.equal(unknown[0].visibility, 'unknown');
  assert.equal(unknown[0].h24, null);
  assert.equal(growthSignals(unknown, ms(25)).summary.due, 1);
  const valid = updateWindows([], [sample(24, {series: '', visibility: 'public', plays: '1000', followers: '10', commentBody: 'private'})], ms(24));
  assert.equal(valid[0].h24.perK, 10);
  assert.equal(valid[0].visibility, 'public');
  assert.equal(updateWindows(valid, [sample(25, {followers: 15})], ms(25))[0].series, '街区赛车');
  assert.doesNotMatch(JSON.stringify(valid), /private/);
  assert.throws(() => growthSignals([], NaN), {status: 400});
});

test('manual reports retain collection time and distinguish an explicitly nominated interval from a timestamp', () => {
  const works = updateWindows([], [sample(90, {plays: 1500, followers: 5})], ms(90));
  const supplemented = updateWindows(works, [manual(24), manual(72, {observedAt: at(73), plays: 1500, followers: 5})], ms(100));
  assert.equal(supplemented[0].latest.observedAt, at(90));
  assert.equal(supplemented[0].h24.manual, true);
  assert.equal(supplemented[0].h24.nominal, true);
  assert.equal(supplemented[0].h24.recordedAt, at(100));
  assert.equal(supplemented[0].h72.nominal, false);
  assert.equal(supplemented[0].h72.observedAt, at(73));
  assert.equal(growthSignals(supplemented, ms(99)).reviews[0].h24, null);
  assert.deepEqual(updateWindows(supplemented, [manual(24)], ms(110)), supplemented);
  assert.deepEqual(updateWindows(supplemented, [sample(25, {plays: 1100, followers: 5})], ms(110)), supplemented);
  assert.throws(() => updateWindows(supplemented, [manual(24, {plays: 999})], ms(110)), {status: 409});
});

test('manual backfills cannot replace complete automatic pairs or synthesize an early or late reading', () => {
  const auto = updateWindows([], [sample(24)], ms(100));
  assert.throws(() => updateWindows(auto, [manual(24, {plays: 1024})], ms(100)), {status: 409});
  const partial = updateWindows([], [sample(24, {followers: null})], ms(100));
  assert.equal(updateWindows(partial, [manual(24)], ms(100))[0].h24.followers, 3);
  for (const patch of [{window: 25}, {window: 72}, {observedAt: at(28)}, {followers: 1234}, {plays: -1}, {followers: null}]) {
    assert.throws(() => updateWindows(initial(), [manual(24, patch)], ms(35)), {status: 400});
  }
  assert.throws(() => updateWindows(initial(), [manual(24)], ms(23)), {status: 400});
  assert.throws(() => updateWindows(initial(), [manual(24, {plays: 0, followers: 0})], ms(30)), {status: 409});
  assert.throws(() => updateWindows(initial(), [manual(24, {publishedAt: at(-1)})], ms(30)), {status: 409});
});

const entry = (day, h = 72, patch = {}) => sample(day * 24 + h, {
  workId: String(500000 + day), publishedAt: at(day * 24), series: '沿海路', followers: 4, ...patch,
});
const assess = (input, day = 10) => {
  const works = updateWindows([], input, ms(day * 24));
  return growthSignals(works, ms(day * 24));
};
const controls = [entry(0), entry(1), entry(2)];

test('a plays-only 72 h record preserves a paired early lead, without mixing windows or cherry-picking',()=>{
  const early=[entry(0,24),entry(1,24),entry(2,24)];
  const strong=entry(3,24,{plays:1000,followers:10});
  const late=entry(3,72,{plays:5800,followers:null});
  const data=[...controls,...early,strong,late];
  const {recommendations,breakouts}=assess(data);
  assert.equal(recommendations.length,1);
  const [lead]=recommendations;
  assert.equal(lead.window,24);
  assert.equal(lead.earlyOnly,true);
  assert.equal(lead.plays,1000);
  assert.equal(lead.perK,10);
  assert.equal(lead.baseline,4);
  assert.equal(lead.samples,3);
  assert.match(lead.reason,/72 小时缺单篇吸粉/);
  assert.equal(breakouts[0].window,72);
  assert.equal(breakouts[0].followers,null);
  assert.equal(breakouts[0].conversionGap,undefined);
  assert.deepEqual(assess([...controls,strong,late]).recommendations,[]);
  const filled=assess([...data,{...late,followers:10}]);
  assert.deepEqual(filled.recommendations,[]);
  assert.deepEqual(filled.breakouts[0].conversionGap,{baseline:4,samples:3});
  assert.deepEqual(filled.cooldowns,[]);
  const both=assess([...data,{...late,followers:42}]);
  assert.deepEqual(both.recommendations.map(r=>r.window),[72]);
  assert(!both.breakouts[0].conversionGap);
});

test('deduplicate angles from one work, address a measured conversion gap with a single ending test',async()=>{
  const now=ms(10*24),growth={enabled:false};
  const choicesFor=followers=>{
    const signals=assess([...controls,entry(3,72,{plays:3000,followers})]);
    const work=signals.reviews[0];
    return buildChoices({growth,signals,now,profile:{works:[work]}});
  };
  assert.deepEqual(choicesFor(24).map(r=>r.source),['吸粉表现']);
  const missing=choicesFor(null);
  assert.deepEqual(missing.map(r=>r.source),['播放突增']);
  assert.equal(missing[0].focus,undefined);
  const choices=choicesFor(0);
  assert.equal(choices.length,1);
  assert.equal(choices[0].focus,'ending');
  assert.match(choices[0].reason,/每千播放吸粉 0 人/);
  assert.match(choices[0].reason,/此前 3 条同期吸粉中位数/);
  const decision=await makeDecision({choices,growth,config:{mode:'auto'},now,
    brain:async()=>({index:0,hook:'试三个新开场',test:'改开场，24 小时比较吸粉'})});
  assert.match(decision.hook,/只改结尾/);
  assert.match(decision.test,/只改片尾/);
  for(const controls72 of [
    [entry(0),entry(1),entry(2,72,{followers:null})],
    [entry(0,72,{followers:2}),entry(1,72,{followers:2}),entry(2,72,{followers:2})]
  ]){
    const result=assess([...controls72,entry(3,72,{plays:3000,followers:0})]);
    assert(!result.breakouts[0].conversionGap);
  }
});

test('recommendations and breakouts use distinct older works measured at the same age', () => {
  const strong = entry(3, 72, {plays: 2000, followers: 10, series: '弯道'});
  const {recommendations, breakouts} = assess([...controls, strong, strong]);
  assert.equal(recommendations.length, 1);
  assert.equal(recommendations[0].workId, strong.workId);
  assert.equal(recommendations[0].lift, 1);
  assert.equal(recommendations[0].baseline, 4);
  assert.equal(breakouts[0].multiple, 2);
  assert.equal(breakouts[0].samples, 3);
  assert.equal(breakouts[0].baseline, 1000);
  assert.equal(breakouts[0].window, 72);
  const two = controls.slice(0, 2);
  for (const extra of [two[0], entry(2, 24), entry(2, 33), entry(4), entry(3, 72, {workId: '123'})]) {
    const result = assess([...two, strong, extra]);
    assert.deepEqual(result.recommendations, []);
    assert.deepEqual(result.breakouts, []);
  }
  assert.deepEqual(assess([...controls, strong], 34).breakouts, []);
  const repeated = assess([...controls, entry(3, 24, {plays: 2000, followers: 10}), strong,
    entry(0, 24), entry(1, 24), entry(2, 24)]);
  assert.deepEqual(repeated.breakouts.map(row => row.window), [72]);
});

test('a reach breakout alone does not establish follower efficiency, and low play outliers stay exploratory', () => {
  const twentyFour = [entry(0, 24), entry(1, 24), entry(2, 24)];
  const reach = assess([...twentyFour, entry(3, 24, {plays: 4500, followers: null})]);
  assert.equal(reach.breakouts[0].multiple, 4.5);
  assert.equal(reach.breakouts[0].perK, null);
  assert.match(reach.breakouts[0].reason, /尚无单篇吸粉/);
  assert.deepEqual(reach.recommendations, []);
  for (const pair of [{plays: 499, followers: 10}, {plays: 2000, followers: 9}, {plays: 500, followers: 2}]) {
    assert.deepEqual(assess([...controls, entry(3, 72, pair)]).recommendations, []);
  }
  const perKOnly = assess([...controls, entry(4, 72, {plays: 800, followers: 9})]);
  assert.equal(perKOnly.recommendations[0].perK, 11.25);
  assert.deepEqual(perKOnly.breakouts, []);
});

const weak = (day, patch) => entry(day, 72, {series: '隧道', followers: 1, ...patch});
const low = [weak(3), weak(4), weak(5)];
test('a supported low-efficiency streak lowers frequency until a rebound or a fixed seven-day retest', () => {
  const input = [...controls, ...low, low[0]];
  const {cooldowns, summary} = assess(input);
  assert.equal(summary.works, 6);
  assert.equal(cooldowns.length, 1);
  assert.equal(cooldowns[0].series, '隧道');
  assert.equal(cooldowns[0].scale, .5);
  assert.equal(cooldowns[0].until, at(15 * 24));
  assert.equal(cooldowns[0].baseline, 4);
  assert.equal(assess(input, 14).cooldowns.length, 1);
  assert.deepEqual(assess(input, 15).cooldowns, []);
  assert.deepEqual(assess([...input, weak(6, {followers: 2})]).cooldowns, []);
  assert.deepEqual(assess([...input, weak(6, {followers: 15})]).cooldowns, []);
  const popular = assess([...controls, ...low.slice(0, 2), weak(5, {plays: 2500})]);
  assert.equal(popular.breakouts[0].cooling, true);
  assert.deepEqual(popular.recommendations, []);
});

test('an unknown recent work, unlabelled series or weak comparison group prevents downranking', () => {
  for (const update of [{followers: null}, {plays: 499}, {followers: 2}, {observedAt: at(5 * 24 + 80)}]) {
    const changed = [...controls, ...low.slice(0, 2), weak(5, update)];
    assert.deepEqual(assess(changed).cooldowns, []);
  }
  for (const peers of [
    controls.slice(1), controls.map(v => ({...v, series: ''})), controls.map(v => ({...v, series: '隧道'})),
    controls.map(v => ({...v, followers: 3})), [entry(0, 24), entry(1, 24), entry(2, 24)],
    [entry(0, 72, {plays: 5000}), entry(1, 72, {plays: 5000}), entry(2)],
  ]) assert.deepEqual(assess([...peers, ...low]).cooldowns, []);
  assert.deepEqual(assess([...controls, ...low, weak(6, {followers: null})]).cooldowns, []);
  const mixed = [...controls, ...low.slice(0, 2), weak(5, {series: '其他'})];
  assert.deepEqual(assess(mixed).cooldowns, []);
});

test('the earliest outstanding capture is independent of display order', () => {
  const data = [entry(0, 4), entry(1, 3), entry(2, 0)];
  const works = updateWindows([], data, ms(73));
  const result = growthSignals(works, ms(73));
  assert.deepEqual(result.reviews.map(r => r.workId), ['500002', '500001', '500000']);
  assert.equal(result.nextDue, at(72));
  assert.equal(result.summary.due, 2);
  assert.equal(result.summary.pending, 2);
  assert.equal(result.summary.missed, 2);
  assert.deepEqual(result.dueIds.sort(), ['500000', '500002']);
  const captured = updateWindows(works, [entry(0), entry(2, 24)], ms(73));
  assert.equal(growthSignals(captured, ms(73)).nextDue, at(96));
});
