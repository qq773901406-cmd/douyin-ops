import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { createAutopilot, publishCopy } from '../public/autopilot.js';
import { growthView } from '../server/growth.mjs';

test('copy combines title and caption while adding only missing topic labels',()=>{
  const copy=publishCopy({title:'落日海岸',caption:'下一站去哪里？\n#赛车游戏 #AI做游戏',
    tags:['赛车游戏','＃ai做游戏','#雨夜','雨夜','赛车']});
  assert.equal(copy,'落日海岸\n\n下一站去哪里？\n#赛车游戏 #AI做游戏\n\n#雨夜 #赛车');
  assert.equal(publishCopy({title:'首行',caption:'首行\n正文',tags:[]}),'首行\n正文');
});

function harness(t){
  const prev=globalThis.document;
  const section={innerHTML:''},calls=[],pending=[];
  const root={
    isConnected:true,innerHTML:'',querySelectorAll:()=>[],
    querySelector(selector){
      if(selector==='.ap-refresh')return {setAttribute(){}};
      if(selector==='.ap-readiness')return section;
      return null;
    }
  };
  const data={
    account:'测试',revision:'v1',events:[],scheduler:{reason:'已暂停'},config:{enabled:false,time:'09:00'},
    counts:{accepted:0,review:2},strategy:{candidates:[],insights:[],sampleSize:0},
    runs:['another','first','second'].map(id=>({id,status:'review',accountChanged:id==='another',
      content:{title:id,caption:'正文',tags:[]},startedAt:'2026-12-01T00:00:00Z'}))
  };
  data.growth=growthView({runs:[]},{account:data.account},[],Date.now());
  globalThis.document={getElementById:()=>root,querySelector:()=>null};
  t.mock.method(globalThis,'fetch',async(url,{signal})=>{
    calls.push(url);
    if(url==='/api/autopilot/readiness'){
      return new Promise(resolve=>pending.push({signal,resolve}));
    }
    assert.equal(url,'/api/autopilot');
    return Response.json(data);
  });
  const desk=createAutopilot({notify:assert.fail});
  t.after(()=>{
    desk.unmount();
    if(prev===undefined)delete globalThis.document;
    else globalThis.document=prev;
  });
  return {root,section,calls,pending,desk,data};
}

test('growth skips readiness, the review renders before checks, late responses update only its rail',async t=>{
  const {root,section,calls,pending,desk}=harness(t);
  desk.mount('growth');
  await flush();
  assert.match(root.innerHTML,/连载与投票/);
  assert.doesNotMatch(root.innerHTML,/data-ap="gf-count"/);
  assert.deepEqual(calls,['/api/autopilot']);
  desk.mount('growth','account');
  await flush();
  assert.match(root.innerHTML,/data-ap="gf-count"/);
  assert.match(root.innerHTML,/data-key="account" aria-pressed="true"/);
  assert.doesNotMatch(root.innerHTML,/data-ap="gf-create"/);
  assert.deepEqual(calls,['/api/autopilot','/api/autopilot']);
  desk.mount('autopilot','second');
  await flush();
  assert.match(root.innerHTML,/<h3>second<\/h3>/);
  assert.doesNotMatch(root.innerHTML,/another/);
  assert.equal(pending.length,1);
  const html=root.innerHTML;
  pending[0].resolve(Response.json({brain:{ready:true,models:['本机']},renderer:{poster:true,video:true}}));
  await flush();
  assert.equal(root.innerHTML,html);
  assert.match(section.innerHTML,/本机模型可用/);
});

test('invalid and foreign deep links cannot silently select any draft, old environment checks are dropped',async t=>{
  const {root,section,pending,desk}=harness(t);
  for(const id of ['another','missing']){
    desk.mount('autopilot',id);
    await flush();
    assert.match(root.innerHTML,/ap-missing/);
    assert.doesNotMatch(root.innerHTML,/data-ap="accept"|ap-current/);
  }
  assert(pending[0].signal.aborted);
  pending[0].resolve(Response.json({}));
  await flush();
  assert.equal(section.innerHTML,'');
});

test('a blocked episode points to its current action, never to a duplicate run',async t=>{
  const {data,root,desk}=harness(t);
  for(const [stage,label] of [['review','审阅本集'],['bind','绑定已发布作品'],['voting','查看投票']]){
    data.growth.coast={selected:true,stage,runId:'second'};
    desk.mount('autopilot');
    await flush();
    assert.match(root.innerHTML,new RegExp(label));
    assert.doesNotMatch(root.innerHTML,/data-ap="run"/);
  }
});

test('a blocked handoff explains the issue instead of offering a broken queue submission',async t=>{
  const {data,root,desk}=harness(t);
  Object.assign(data.runs[1],{draftId:'draft',status:'accepted',handoffBlocked:'请设置视频目录'});
  desk.mount('autopilot','first');
  await flush();
  assert.match(root.innerHTML,/请设置视频目录/);
  assert.match(root.innerHTML,/disabled aria-describedby="ap-queue-issue"/);
  assert.doesNotMatch(root.innerHTML,/data-ap="queue"/);
  assert.match(root.innerHTML,/data-ap="package"/);
});
