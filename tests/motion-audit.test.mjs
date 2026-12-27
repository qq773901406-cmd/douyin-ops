import test from 'node:test';
import assert from 'node:assert/strict';
import {auditRequest,auditTimeline,splitFrames} from '../server/motion-audit.mjs';
import {activityProfile} from '../public/motion-audit.js';

const hash='e'.repeat(64),other='b'.repeat(64);
const request=()=>({file:{sha256:hash},result:{sha256:other},range:{
  sha256:hash,startFrame:1,startUs:50000,endFrame:5,endUs:250000,
  beats:[{frame:2,us:100000},{frame:4,us:200000}]
}});
const source={timesUs:[0,50000,100000,150000,200000,250000,300000],differences:[0,150,0,25,5,160]};
const result={timesUs:[0,25000,50000,120000,150000,185000,200000],differences:[0,0,25,10,5,0]};

test('按各自切点和变帧率时间戳取样，切点外的大幅变化不参与对照',()=>{
  const report=auditTimeline(request(),source,result);
  assert.equal(report.source.from,50000);
  assert.equal(report.result.from,0);
  assert.equal(report.rows.find(r=>r.beat===0).result.frame,2);
  assert.equal(report.rows.find(r=>r.beat===1).result.frame,4);
  assert.deepEqual(report.rows.find(r=>r.offsetUs===100000).result,{frame:2,us:50000});
  assert.equal(report.rows.find(r=>r.reasons.includes('source-peak')).offsetUs,100000);
  assert.equal(report.rows.find(r=>r.reasons.includes('result-peak')).offsetUs,50000);
  assert.ok(report.rows.every(r=>r.source.frame>=1 && r.source.frame<5));
  assert.equal(Math.max(...report.source.activity),25);
  assert.equal(report.source.activity.length,48);
});

test('选段偏短和额外尾巴留空，独立报告实际解码末帧和要求的出点',()=>{
  const input=request();
  input.cut={sha256:other,startFrame:2,endFrame:6,frameRate:20};
  const short=auditTimeline(input,source,{...result,estimatedEnd:true});
  assert.equal(short.result.from,100000);
  assert.equal(short.result.to,200000);
  assert.equal(short.result.estimatedEnd,true);
  assert.equal(short.requestedEndUs,300000);
  assert.equal(short.rows.find(r=>r.beat===1).result,null);
  assert.equal(short.rows.find(r=>r.reasons.includes('extra')).source.frame,4);
  const long=auditTimeline(request(),source,{timesUs:[0,50000,300000],differences:[0,4]});
  assert.equal(long.rows.find(r=>r.reasons.includes('extra')).source,null);
  assert.deepEqual(long.rows.at(-1).result,{us:50000,frame:1});
});

test('30 帧下相减相差 1 微秒时命中正确帧，标记与已有抽帧合并仍保留标记时间',()=>{
  const timesUs=Array.from({length:10},(_,i)=>Math.round(i*1e6/30));
  const scan={timesUs,differences:timesUs.slice(1).map(()=>0)};
  const input=request();
  Object.assign(input.range,{startUs:timesUs[2],startFrame:2,endUs:timesUs[8],endFrame:8,
    beats:[{frame:4,us:timesUs[4]}]});
  const report=auditTimeline(input,scan,scan);
  const row=report.rows.find(r=>r.beat===0);
  assert.equal(row.offsetUs,66666);
  assert.equal(row.result.frame,2);
  assert.equal(row.result.us,66667);
  assert.ok(report.rows.every((r,i)=>!i || r.offsetUs>report.rows[i-1].offsetUs));
});

test('拒绝过期时间、非法帧号、错误文件、重复标记与隐含的额外参数',()=>{
  const input=request();
  for(const patch of [{sha256:other},{endFrame:1},{startUs:NaN},{startFrame:1.1},
    {beats:[{frame:2,us:250000}]},{beats:[...input.range.beats,...input.range.beats]},
    {beats:[{frame:2,us:100000,note:'不发送备注'}]},{path:'other.mp4'}])
    assert.throws(()=>auditRequest({...input,range:{...input.range,...patch}}));
  for(const patch of [{sha256:hash},{frameRate:27},{endFrame:4.5},{extra:1},{startFrame:-1}])
    assert.throws(()=>auditRequest({...input,cut:{sha256:other,startFrame:0,endFrame:2,...patch}}));
  assert.throws(()=>auditRequest({...input,result:input.file}));
  for(const patch of [{startUs:49999},{endUs:250001},{beats:[{frame:2,us:125000}]}])
    assert.throws(()=>auditTimeline({...input,range:{...input.range,...patch}},source,result),{status:409});
});

test('按正确时长绘制变化强度，静止行不虚构起伏，损坏记录隐藏图表',()=>{
  const activity=Array(48).fill(0),track={activity,durationUs:10000};
  assert.deepEqual(activityProfile(track,20000),{coverage:.5,heights:activity});
  activity[3]=9;activity[11]=36;
  const chart=activityProfile(track,20000);
  assert.equal(chart.heights[3],.5);
  assert.equal(chart.heights[11],1);
  assert.equal(activityProfile(track,9900),null);
  activity[0]=NaN;
  assert.equal(activityProfile(track,20000),null);
  assert.equal(activityProfile({...track,activity:[]},20000),null);
});

test('上一版按自己的入点对照，片段过短留空，额外尾帧也可见，错误时间和记录拒绝',()=>{
  const sha256='9'.repeat(64);
  const query={...request(),version:{sha256}};
  const scan={timesUs:Array.from({length:12},(_,i)=>50000*i),differences:Array(11).fill(10)};
  const cut={startFrame:4,endFrame:6,frameRate:20,sha256};
  const prior={scan,cut};
  const report=auditTimeline(query,source,result,prior);
  assert.equal(report.previous.from,200000);
  assert.equal(report.previous.to,300000);
  assert.equal(report.rows[0].previous.frame,4);
  assert.equal(report.rows.find(row=>row.beat===0).previous.frame,5);
  assert.equal(report.rows.find(row=>row.beat===1).previous,null);
  assert.ok(report.rows.every(row=>!row.previous || row.previous.frame<cut.endFrame));
  const flags=['衔接跳变','节奏偏移'];
  const withMarks=auditTimeline(query,source,result,{...prior,marks:[{offsetUs:50000,flags},{offsetUs:53500,flags}]});
  const marked=withMarks.rows.filter(r=>r.review);
  assert.deepEqual(marked.map(r=>r.offsetUs),[50000,53500]);
  assert.equal(marked[0].beat,0);
  assert.deepEqual(marked[0].review,flags);
  assert.equal(marked[1].previous.frame,5);
  const long=auditTimeline(query,source,result,{scan,cut:{...cut,endFrame:11}});
  assert.equal(long.rows.at(-1).previous.frame,9);
  assert.equal(long.rows.at(-1).result,null);
  assert.equal(long.rows.at(-1).source,null);
  for(const change of [{endFrame:12},{startFrame:6},{sha256:other},{frameRate:24}])
    assert.throws(()=>auditTimeline(query,source,result,{scan,cut:{...cut,...change}}));
  assert.throws(()=>auditTimeline(query,source,result,{scan:{...scan,videoStartUs:1000},cut}));
});

test('提取 PNG 按块长拆分，压缩内容中的 IEND 不会截断，损坏或额外数据会被拒绝',()=>{
  function chunk(name,content) {
    const data=Buffer.alloc(content.length+12);
    data.writeUInt32BE(content.length); data.write(name,4); content.copy(data,8);
    return data;
  }
  const header=Buffer.alloc(13);
  header.writeUInt32BE(216);header.writeUInt32BE(384,4);
  const png=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),
    chunk('IDAT',Buffer.from('IEND')),chunk('IEND',Buffer.alloc(0))]);
  const parts=splitFrames(Buffer.concat([png,png]),[3,8]);
  assert.deepEqual(parts,{3:png.toString('base64'),8:png.toString('base64')});
  const wide=Buffer.from(png);wide.writeUInt32BE(385,16);
  for(const invalid of [png.subarray(0,26),png.subarray(0,-1),Buffer.concat([png,png]),wide,Buffer.alloc(0)])
    assert.throws(()=>splitFrames(invalid,[12]),{status:422});
});
