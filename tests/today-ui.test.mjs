import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {dashboard} from '../public/dashboard.js';
import {todayPanel,decideToday} from '../public/today-desk.js';

function input(){
  const choices=['赛道','玩法','猫咪'].map((title,i)=>({
    id:randomUUID(),title,caption:'一段文案\n\n请选 A 或 B。',reason:'连载建议 '+i,video:i!==2,canQueue:i!==2,
    canRevise:true,flags:[],signals:[]
  }));
  const ap={account:'本地账号',revision:'r1',runs:[],advice:{},week:{net:0,end:'2026-12-14'}};
  const today={...ap,stage:'review',daily:true,time:'09:00',day:'2026-12-15',review:true,choices,queueRevision:'q1'};
  return {choices,ap,today};
}
test('counts only same-window paired data as usable for follower performance, even after a partial refresh',()=>{
  const {ap,today}=input();
  const render=()=>todayPanel(ap,today,'','自动发布已关闭');
  today.summary={at24:4,at72:2,paired24:1,paired72:0};
  assert.match(render(),/24 小时有 1 \/ 4 条、72 小时有 0 \/ 2 条记录可计算吸粉效率/);
  today.summary.paired24=0;
  assert.match(render(),/暂时只参考播放和互动/);
  today.summary={at24:2,at72:1};
  assert.match(render(),/已采到 2 条 24 小时记录/);
  today.summary.at24='<img src=bad>';
  assert.doesNotMatch(render(),/<img src=bad>/);
});

test('home shows one selected decision, switches media and keeps historic tasks folded but actionable',()=>{
  const {ap,today,choices}=input();
  const html=dashboard({autopilot:ap,today,pulse:{attention:[{kind:'uncertain',severity:'critical'}]}});
  assert.equal(html.match(/data-today="pick"/g).length,3);
  assert.equal(html.match(/data-today="queue"/g).length,1);
  assert.match(html,/data-today="alerts"/);
  assert.match(html,/data-day-inbox/);
  assert.match(html,/data-day-plan/);
  assert.doesNotMatch(html,/class="pulse-focus"/);
  const post=todayPanel(ap,today,choices[2].id,'自动发布已关闭');
  assert.match(post,/放大图文/);
  assert.match(post,/满意，收至本地/);
  assert.doesNotMatch(post,/data-today="queue"/);
  assert.match(post,/审批|未加入发布队列/);
  assert.equal(todayPanel(ap,{...today,account:'另一账号'}),'');
  assert.equal(todayPanel(ap,{...today,revision:'changed'}),'');
});
test('review content, old versions and server reasons are escaped and no stale actions survive acceptance',()=>{
  const {ap,today,choices}=input();
  const html='<img src=x onerror=alert(0)>';
  Object.assign(choices[0],{title:html,caption:html.repeat(7),reason:html,caution:html,
    preflight:{note:html,original:{title:html,caption:html}}});
  const markup=todayPanel(ap,today,'','自动发布已关闭');
  assert.doesNotMatch(markup,/<img src=x/);
  assert.match(markup,/展开完整文案/);
  const done=todayPanel(ap,{...today,stage:'done',done:{id:choices[0].id,status:'pending',entryId:'a"b',title:html}},'','自动发布已关闭');
  assert.match(done,/今天已选定/);
  assert.match(done,/等待发布审批/);
  assert.match(done,/data-record="a&quot;b"/);
  assert.doesNotMatch(done,/data-today="(?:revise|queue|draft)"|已发布|<img src=x/);
});
test('only the viewed identity, date, revision and explicit queue intent are sent, never model copy or approval',async t=>{
  const {today,choices}=input();
  const calls=[];
  t.mock.method(globalThis,'fetch',async (path,opts)=>{
    calls.push({path,headers:opts.headers,method:opts.method,body:JSON.parse(opts.body)});
    return Response.json({ok:true});
  });
  for(const action of ['revise','queue','draft']){
    const r=choices[0];
    await decideToday(today,r,action,new AbortController().signal);
    const {path,method,body,headers}=calls.at(-1);
    assert.equal(path,'/api/autopilot/today');
    assert.equal(method,'POST');
    assert.equal(headers['If-Match'],'r1');
    assert.deepEqual(body,{id:r.id,action,account:today.account,day:today.day,...(action==='queue'?{queueRevision:'q1'}:{})});
  }
  assert.equal(calls.length,3);
});
