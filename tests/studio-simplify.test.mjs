import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as flush} from 'node:timers/promises';
import {createAutopilot} from '../public/autopilot.js';

async function openDesk(t) {
  const saved={document:globalThis.document,window:globalThis.window};
  const at='2026-12-01T00:00:00Z';
  const snapshot={
    account:'演示',config:{mode:'model',time:'09:00'},scheduler:{error:'需要核对计划'},
    strategy:{candidates:[{title:'山路选题',id:'t1'}],insights:[],sampleSize:0},
    events:[{id:'alien',at,message:'其他账号日志'},{id:'own',at,message:'当前日志'}],
    runs:['own','alien'].map(id=>({
      id,accountChanged:id==='alien',status:'review',startedAt:at,posterUrl:'/poster',
      content:{title:id,caption:'正文',tags:[]},flags:['请核实细节']
    }))
  };
  const note={},calls=[];
  const root={isConnected:true,querySelectorAll:()=>[],querySelector(selector){
    if(selector==='.ap-refresh')return {setAttribute(){}};
    if(selector==='.ap-readiness')return {};
    if(selector==='[data-readiness-note]')return note;
    return null;
  }};
  globalThis.window={scrollTo(){}};
  globalThis.document={getElementById:()=>root,querySelector:()=>null};
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    calls.push([url,opts.method||'GET']);
    return Response.json(url.endsWith('/readiness')?{brain:{ready:false,models:[]},renderer:{poster:true,video:true}}:snapshot);
  });
  const desk=createAutopilot({notify:assert.fail});
  t.after(()=>{
    desk.unmount();
    for(const [key,value] of Object.entries(saved)){
      if(value===undefined)delete globalThis[key];
      else globalThis[key]=value;
    }
  });
  desk.mount('autopilot');
  await flush();
  const tab=value=>{
    const button={dataset:{ap:'pane',value},closest:()=>null};
    root.onclick({target:{closest:()=>button}});
  };
  return {root,tab,calls,note};
}

test('审稿台保留审批保护和异常提醒，收起环境及指令，选题只在选题池展示',async t=>{
  const {root,note,tab}=await openDesk(t);
  assert.match(root.innerHTML,/创作与审稿/);
  assert.match(root.innerHTML,/ap-count">1</);
  assert.match(root.innerHTML,/需要核对计划/);
  assert.match(root.innerHTML,/请核实细节/);
  assert.match(root.innerHTML,/收稿仅保存到本机/);
  assert.match(root.innerHTML,/<details class="df-card ap-box ap-system"\s*>[\s\S]+?data-ap="ding"/);
  assert.equal(note.textContent,'模型不可用');
  for(const key of ['preview','edit','accept','reject','shelve','copy-post','settings','enable']){
    assert.ok(root.innerHTML.includes('data-ap="'+key+'"'));
  }
  assert.doesNotMatch(root.innerHTML,/ap-stats|ap-topics|data-ap-chat|data-ap="queue"|山路选题|alien/);
  tab('strategy');
  assert.match(root.innerHTML,/山路选题/);
  assert.match(root.innerHTML,/data-ap="custom"/);
  assert.doesNotMatch(root.innerHTML,/ap-current|data-ap="accept"/);
});

test('切换创作记录不请求新操作，不显示其他账号的稿件或批次日志',async t=>{
  const {root,tab,calls}=await openDesk(t);
  tab('history');
  assert.match(root.innerHTML,/当前日志/);
  assert.doesNotMatch(root.innerHTML,/alien|其他账号日志/);
  tab('today');
  assert.match(root.innerHTML,/data-ap="accept"/);
  assert.deepEqual(calls,[['/api/autopilot','GET'],['/api/autopilot/readiness','GET']]);
});
