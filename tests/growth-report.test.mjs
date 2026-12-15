import test from 'node:test';
import assert from 'node:assert/strict';
import {growthReport} from '../public/growth-report.js';
import {growthSignals,updateWindows} from '../server/growth-signals.mjs';

const day = '2026-01-03';
const work = (workId,extra = {}) => ({
  workId, title:'本周拍摄', publishedAt:'2025-12-28T00:00:00+08:00',
  status24:'captured', status72:'captured', ...extra
});
const point = (plays,followers) => ({plays,followers});

test('按北京时间的发布日跨年筛选，用服务端状态区别未到期、到期待采和已错过', () => {
  const now = Date.parse(day + 'T16:00:00+08:00');
  const works = updateWindows([],[
    work('1',{publishedAt:'2025-12-27T15:59:59.999Z',title:'上周发布'}),
    work('2',{publishedAt:'2025-12-27T16:00:00.000Z',title:'本期首条'}),
    work('3',{publishedAt:'2026-01-02T08:00:00Z',title:'刚好到期'}),
    work('4',{publishedAt:'2026-01-03T08:00:00Z',title:'刚刚发布'})
  ].map(w => ({...w,observedAt:w.publishedAt,plays:50,followers:20})),now);
  const {reviews} = growthSignals(works,now);
  const html = growthReport({day,works:[...reviews,...reviews,work('5',{publishedAt:'2026-01-03T16:00:00Z',title:'下期首条'})]});
  assert.match(html,/2025-12-28 至 2026-01-03/);
  assert.match(html,/本期已同步 3 条/);
  assert.match(html,/本期首条/);
  assert.match(html,/刚好到期/);
  assert.match(html,/刚刚发布/);
  assert.doesNotMatch(html,/上周发布|下期首条|400\.00/);
  assert.match(html,/可比 0 \/ 2　缺数 2/);
  assert.match(html,/可比 0 \/ 1　缺数 1/);
  assert.match(html,/有 3 个已到期窗口缺数/);
  assert.equal(html.match(/>未到期</g).length,3);
  assert.equal(html.match(/>待采集</g).length,1);
  assert.equal(html.match(/>错过采集</g).length,2);
});

test('按同窗合计加权，单篇缺数和零播放不参与，零吸粉仍可比，账号净增保留原始截止日', () => {
  const works = [
    work('1',{h24:point(100,1),h72:point(1000,1)}),
    work('2',{h24:{...point(900,0),manual:true}, h72:point(2000,null),latest:point(3000,90)}),
    work('3',{h24:point(10000,null),h72:point(12000,null)}),
    work('4',{h24:point(0,0),h72:point(0,0)})
  ];
  const html = growthReport({day,works,weekly:{end:'2025-12-19',plays:80000,visits:850,net:-12,shares:0}});
  assert.equal(html.match(/<strong>1\.00<\/strong>/g).length,2);
  assert.match(html,/可比 2 \/ 4　缺数 1　零播放 1　含人工补录/);
  assert.match(html,/可比 1 \/ 4　缺数 2　零播放 1/);
  assert.match(html,/2,000 播 · 缺吸粉/);
  assert.match(html,/>0\.00<\/b> · 补录/);
  assert.match(html,/原始截止日 <b>2025-12-19<\/b>，统计周期可能/);
  assert.match(html,/净增粉丝<b>-12/);
  assert.doesNotMatch(html,/3,000 播|吸粉 90/);
});

test('独立离线文档只输出经过转义的运营文案，账号、链接、内部编号与异常详情均不导出', () => {
  const attack = '<img src=x onerror="alert(1)">';
  const html = growthReport({day,account:'内部测试账号',revision:'PrivateRevision',error:'异常详情',
    decision:{title:attack,source:'PrivateSource',hook:'内部测试账号',reason:'https://example.invalid/abc',test:'</style><script>oops()</script>'},
    plans:[{id:'LocalPlan',status:'review',date:day,title:'执行 LocalPlan'}],
    works:[work('LocalWork',{title:'展示 LocalWork'}),work('2',{title:'@用户昵称'}),work('3',{title:'作品 1234567890123456789'})],
    weekly:{end:'"><img src=x>'},experiments:[{topic:'PrivateRevision',status:'active',reason:'邮箱 user@example.invalid'}]
  });
  assert.match(html,/^<!doctype html>/);
  assert.match(html,/charset="utf-8"/);
  assert.match(html,/default-src 'none'/);
  assert.match(html,/@media print/);
  assert.match(html,/@media screen/);
  assert.match(html,/&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.doesNotMatch(html,/<(?:script|img|iframe|a|link)\b|https?:|example\.invalid|url\(/i);
  assert.doesNotMatch(html,/内部测试账号|用户昵称|1234567890123456789|LocalPlan|LocalWork|Private|异常详情/i);
  assert.match(html,/最近一次同步未完成/);
});

test('只采纳有 72 小时数据支持的进行中实验，冲突、缺数、归档不推广开场', () => {
  const sample = {status:'active',topic:'冲线镜头',winner:'B',winningHook:'用冲线作开场',reason:'两组样本齐全',
    h72:{A:{perK:0,complete:3},B:{perK:6.5,complete:4}}};
  const html = growthReport({day,experiments:[sample,
    {...sample,winningHook:'错误开场一',h24:{winner:'A'}},
    {...sample,winningHook:'错误开场二',winner:''},
    {...sample,winningHook:'错误开场三',h72:null},
    {...sample,winningHook:'错误开场四',status:'archived'},
    {...sample,winningHook:'错误开场五',winner:'A'}]});
  assert.match(html,/A　0\.00（3 条）/);
  assert.match(html,/B　6\.50（4 条）/);
  assert.match(html,/用冲线作开场/);
  assert.match(html,/两组样本齐全/);
  assert.match(html,/已归档/);
  assert.equal(html.match(/优先复测 B 组/g).length,1);
  assert.doesNotMatch(html,/错误开场|优先复测 A 组/);
});

test('结合当前决策、近期评论及最近有效计划，排除过期计划和跨周的作品推荐', () => {
  const snapshot = {day,works:[work('1')],decision:{kind:'task',stage:'review',title:'审阅成片',hook:'选哪辆车？',test:'改片尾'},
    demands:[{topic:'增加赛道',count:7},{topic:'增加天气',count:9}],commentsAt:'2026-01-02T23:00:00Z',
    signals:{recommendations:[{workId:'2',title:'旧片推荐'},{workId:'1',title:'本期复测'}]},
    plans:[{status:'review',date:'2025-12-29',title:'旧计划'},{status:'discarded',date:day,title:'已弃用'},
      {status:'review',date:'2026-01-04',title:'明日计划'},{status:'approved',date:day,title:'今日计划'}]};
  const html = growthReport(snapshot);
  assert.match(html,/保留成片片尾/);
  assert.match(html,/增加天气/);
  assert.match(html,/本期复测/);
  assert.match(html,/已采纳计划/);
  assert.match(html,/今日计划/);
  assert.doesNotMatch(html,/旧片推荐|改片尾|旧计划|明日计划|已弃用/);
  assert.doesNotMatch(growthReport({...snapshot,commentsAt:'2025-11-01T00:00:00Z'}),/增加天气/);
});

test('空快照、非法日期和异常读数不会制造结果，超大合计不丢整数精度', () => {
  for (const s of [null,{}, {day:'2026-02-30',works:[work('7')]}, {day,works:[null,{publishedAt:'2026-02-30T00:00:00Z'}]}]) {
    const html = growthReport(s);
    assert.match(html,/本期还没有可核对的作品记录/);
    assert.doesNotMatch(html,/NaN|undefined|Infinity|Invalid Date/);
  }
  const html = growthReport({day,works:[
    work('a',{h24:point(Number.MAX_SAFE_INTEGER,2),h72:point(-4,1)}),
    work('b',{h24:point(2,2),h72:point(10,11)})]});
  assert.match(html,/9,007,199,254,740,993 播/);
  assert.match(html,/可比 0 \/ 2　缺数 2/);
});

test('每千播放吸粉恰好为 1.005 时单篇和汇总保持相同精度', () => {
  const html = growthReport({day,works:[work('a',{h24:point(200000,201),status72:'pending'})]});
  assert.equal(html.match(/>1\.01</g).length,2);
});
