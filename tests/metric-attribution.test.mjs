import test from 'node:test';
import assert from 'node:assert/strict';
import { workSeries } from '../public/editorial-model.js';
import { buildStrategy } from '../server/autopilot-brain.mjs';
import { growthMetrics } from '../server/growth-metrics.mjs';

const collectedAt = '2026-12-01T10:10:00Z';
const now = Date.parse('2026-12-20T12:00Z');
const post = { key: 'one', platformWorkId: '123', displayId: 'owner', title: '抖音原作', status: 'published', verifiedAt: collectedAt, metrics: {views:14} };

test('抖音历史与策略排除仅在草稿或来源里标为其他平台的样本', () => {
  const drafts = [{id:'b', platform:'bilibili'}, {id:'x', platform:'xiaohongshu'}];
  const metrics = [
    {id:'1',source:'bilibili-tracking',plays:400}, {id:'2',draftId:'b',platform:'douyin',plays:501},
    {id:'3',draftId:'x',plays:300}, {id:'4',plays:false,likes:'0x1'}, {id:'5',plays:'0'},
  ];
  const posts = [post,{...post,key:'b',displayId:'other',platform:'bilibili'}];
  const before = structuredClone({drafts,metrics,posts});
  const result = workSeries(metrics,posts,drafts);
  assert.deepEqual(result.map(row=>row.views),[14,0]);
  assert.equal(buildStrategy({state:{drafts,metrics},posts,now}).sampleSize,2);
  assert.deepEqual({drafts,metrics,posts},before);
});

test('工作区编号、任务编号和平台作品编号即使相同也彼此独立', () => {
  const metrics = [
    {id:'123',plays:11}, {id:'draft',draftId:'123',plays:12},
    {id:'task',sourceTarget:'123',plays:13}, {id:'copy',platformWorkId:'123',plays:14}
  ].map(row => ({...row,collectedAt,accountId:'owner'}));
  assert.deepEqual(workSeries(metrics,[post]).map(row=>row.views),[14,13,12,11]);
  assert.equal(buildStrategy({state:{metrics},posts:[post],now}).sampleSize,4);
  assert.equal(workSeries([{accountId:'a|b',platformWorkId:'c',plays:1},{accountId:'a',platformWorkId:'b|c',plays:2}],[]).length,2);
});

test('明确账号和平台来源不会借用另一账号发布的同编号作品', () => {
  const metric = {id:'f',source:'douyin-tracking',platformWorkId:'123',accountId:'other',plays:500};
  assert.equal(buildStrategy({state:{metrics:[metric]},posts:[post],now}).sampleSize,2);
  assert.equal(buildStrategy({state:{metrics:[metric],douyinAccountId:'owner'},posts:[post],now}).sampleSize,1);
  const second = {...post,key:'two',displayId:'second'};
  const unowned = {id:'x',platformWorkId:'123',plays:100};
  for (const posts of [[post,second],[second,post]]) {
    assert.equal(buildStrategy({state:{metrics:[unowned]},posts,now}).sampleSize,3);
  }
});

test('不同平台不会触发账号混用，指标时间无效时不自动进位', () => {
  const real = {accountId:'first',source:'douyin-tracking',platformWorkId:'123',plays:11,followers:1,collectedAt};
  const extra = {...real,accountId:'other',platformWorkId:'456'};
  const metrics = [real,{...extra,source:'bilibili-tracking'}, { ...extra,source:'',draftId:'b' },
    { ...real, platformWorkId:'789',collectedAt:'2026-11-31T10:10:00Z'}];
  const result = growthMetrics({state:{metrics,drafts:[{id:'b',platform:'bilibili'}]},now});
  assert.deepEqual([result.paired,result.plays,result.followers],[1,11,1]);
  assert.doesNotMatch(result.reason,/多个账号/);
});

test('同一时刻的手动补录和平台回采不可拼接，冲突值不会覆盖旧的完整读数', () => {
  const sample = {source:'douyin-tracking',platformWorkId:'123',accountId:'owner',plays:10,collectedAt};
  const manual = {...sample,plays:null,followers:2,source:'manual'};
  const read = metrics => growthMetrics({state:{metrics},now});
  assert.equal(read([sample,manual]).paired,0);
  const old = {...sample,collectedAt:'2026-11-29T08:00Z',plays:100,followers:3};
  const paired = {...sample,followers:9};
  const conflict = {...sample,plays:15};
  for (const metrics of [[paired,conflict,old],[old,conflict,paired],[old,conflict,paired,conflict]]) {
    const result = read(metrics);
    assert.deepEqual([result.plays,result.followers,result.paired],[100,3,1]);
  }
});
