import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {coastSeries, listCoastCandidates} from '../server/coast-series.mjs';
import {growthClick,coastWorkId} from '../public/growth.js';

const runId='first-installment', account='测试空间', revision='ledger-1';
const title='落日海岸①雨夜山城还是沙漠拉力', workId='9223372036854775807';
const createdAt='1797300000';
const owner=createHash('sha256').update(JSON.stringify('demo')).digest('hex').slice(0,24);
const video=(id=workId,text=title)=>({id,title:text,createdAt,coverUrl:'hidden',metrics:{},url:'hidden'});

function fixture(){
  const calls=[];
  const profile={account,series:coastSeries,enabled:true,coast:{selected:true,owner,history:[]}};
  const run={id:runId,account,status:'accepted',draftId:'draft-1',episode:{episode:1,coast:{season:1}}};
  const state={revision,value:{growth:[profile],runs:[run]}};
  const workspace={revision:'wb-1',value:{account,metrics:[]}};
  const service={
    store:{read:async()=>structuredClone(state)},workspace:{read:async()=>structuredClone(workspace)},
    douyinOpen:{
      status:async()=>{calls.push('auth');return {auth:{loggedIn:true,openId:'demo'}};},
      videos:async input=>{calls.push(input);return {videos:[video()],hasMore:false};},
      comments:()=>assert.fail('作品查找不可访问评论')
    }
  };
  return {run,profile,state,workspace,calls,service,cli:service.douyinOpen,query:(body={runId},version=revision)=>listCoastCandidates(service,body,version)};
}

test('first episode lookup respects the review owner before and after reading work pages',async()=>{
  const f=fixture();
  f.service.advisor={boundOwner:async()=> 'different'};
  await assert.rejects(f.query(),/复盘与连载/);
  assert.deepEqual(f.calls,[]);
  delete f.profile.coast.owner;
  await assert.rejects(f.query(),/绑定账号/);
  assert.deepEqual(f.calls,['auth']);
  let reads=0;
  f.service.advisor.boundOwner=async name=>{
    assert.equal(name,account);
    return ++reads===1?owner:'changed';
  };
  await assert.rejects(f.query(),/查找期间/);
});
test('restricted, deleted and earlier same-name posts cannot be offered as the current episode',async()=>{
  const f=fixture();
  f.run.finishedAt=new Date(Number(createdAt)*1000+122).toISOString();
  f.cli.videos=async()=>({videos:[
    {...video('123456'),visibility:'restricted'},
    {...video('234567'),visibility:'deleted'},
    {...video('345678'),createdAt:String(Number(createdAt)-1)},
    video('345679','落日海岸番外 · 雨夜山城还是沙漠拉力'),
    video('345680','落日海岸番 外 · 雨夜山城还是沙漠拉力'),
    {...video('456789'),createdAt:String(Number(createdAt)*1000-1000)},
    {...video(),visibility:'public'}
  ],hasMore:false});
  assert.deepEqual((await f.query()).candidates.map(v=>v.workId),[workId]);
});

test('candidate lookup is serial, bounded, scoped to the episode and returns only display fields',async()=>{
  const f=fixture(),calls=[];
  f.state.value.growth.push({account:'另一个工作区',coast:{history:[{workId:'222222'}],poll:{workId:'333333'}}});
  f.profile.observations=[{runId:'another',workId:'444444'}];
  f.workspace.value.metrics=[{draftId:'another',platformWorkId:'555555'}];
  const before=structuredClone(f.state);
  const pages=[
    [video('111111','落日海岸 雨夜山城'),video('121212','雨夜山城 沙漠拉力'),video('999999','落日海岸 雪白拉力车 紫电超跑')],
    [video('222222'),video('333333'),video('444444'),video('555555'),video('0'),video('9223372036854775808'),video(123456)],
    [video(),video()]
  ];
  f.cli.videos=async args=>{
    calls.push(args);
    return {videos:pages[calls.length-1],cursor:String(calls.length),hasMore:true};
  };
  assert.deepEqual(await f.query(),{candidates:[{workId,title,createdAt}],hasMore:true});
  assert.deepEqual(calls,[{count:30},{count:30,maxTime:'1'},{count:30,maxTime:'2'}]);
  assert.deepEqual(f.calls,['auth','auth']);
  assert.deepEqual(f.state,before);
});

test('a previously recorded effect restricts suggestions to that work; no posts gives no suggestions',async()=>{
  const f=fixture();
  f.profile.observations=[{runId,workId}];
  f.cli.videos=async()=>({videos:[video('125678'),video()],hasMore:false});
  assert.deepEqual((await f.query()).candidates.map(v=>v.workId),[workId]);
  f.cli.videos=async()=>({videos:[],hasMore:false});
  assert.deepEqual(await f.query(),{candidates:[],hasMore:false});
});

test('invalid requests and stale, unaccepted, bound or unrelated episodes do not invoke CLI',async()=>{
  const f=fixture();
  await assert.rejects(f.query({runId},''),{status:428});
  await assert.rejects(f.query({runId},'old'),{status:409});
  for(const body of [null,{}, {runId,extra:1}, {runId:123},{runId:''}])await assert.rejects(f.query(body),{status:400});
  await assert.rejects(f.query({runId:'another'}),{status:409});
  assert.deepEqual(f.calls,[]);
  for(const mutate of [
    x=>x.profile.coast.selected=false,x=>x.profile.coast.poll={runId,workId},
    x=>x.run.status='review',x=>x.run.status='rejected',x=>x.run.episode.episode=2,
    x=>x.workspace.value.account='other',x=>x.run.account='other'
  ]){
    const x=fixture();mutate(x);
    await assert.rejects(x.query(),{status:409});assert.deepEqual(x.calls,[]);
  }
});

test('owner, workspace, pagination and revision changes discard results',async()=>{
  const f=fixture();
  f.profile.coast.owner='unrelated';
  await assert.rejects(f.query(),{status:409});assert.deepEqual(f.calls,['auth']);
  for(const change of [
    x=>x.state.revision='changed',x=>x.workspace.value.account='other',x=>x.workspace.revision='changed',
    x=>x.cli.status=async()=>({auth:{loggedIn:true,openId:'new'}})
  ]){
    const x=fixture();
    x.cli.videos=async()=>{change(x);return {videos:[video()],hasMore:false};};
    await assert.rejects(x.query(),{status:409});
  }
  f.profile.coast.owner=owner;
  f.cli.videos=async()=>({videos:[video()],hasMore:true,cursor:'200'});
  await assert.rejects(f.query(),{status:502});
});

function modal(action){
  const form={
    workId:Object.assign(new EventTarget(),{value:''}),runId:{},plays:{},followers:{},
    '[data-find-works]':{},'[data-work-hint]':{},
    '[data-work-list]':{querySelectorAll:()=>[],replaceChildren(){this.innerHTML='';}}
  };
  const dlg=Object.assign(new EventTarget(),{open:true,querySelector:key=>form[key.replace(/^\[name="(\w+)"\]$/,'$1')]});
  const submits=[];
  const runs=[runId,'previous','another','unknown','conflicting','foreign'].map(id=>({
    id,status:'accepted',content:{title},accountChanged:id==='foreign'
  }));
  const s={account,revision,runs,growth:{upcoming:[{}],coast:{selected:true,stage:'bind',runId,episode:1,
    options:['雨夜山城','沙漠拉力'],history:[{runId:'previous',workId:'1234567'}]},
    tracked:[{runId:'another',workId:'334455'},{runId:'foreign',workId:'999999'},{runId:'conflicting',workId:'654321'}],
    metrics:{works:[{runId:'conflicting',workId:'112233'}]}}};
  if(action==='gf-result')s.growth.coast.workId=workId;
  growthClick({action,s,submit:(...args)=>submits.push(args),formDialog:(_title,body,_label,save)=>{
    form.body=body;form.save=()=>save(new Map([['workId',form.workId.value]]),dlg);return dlg;
  }});
  return {dlg,form,submits,search:form['[data-find-works]'],list:form['[data-work-list]'],hint:form['[data-work-hint]']};
}

test('opening, searching and choosing never bind without explicit confirmation',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    calls.push([url,opts.method,opts.headers['If-Match'],JSON.parse(opts.body)]);
    return Response.json({candidates:[{workId,title:title+'<svg>',createdAt}]});
  });
  const {form,submits,search,list}=modal('gf-coast-bind');
  assert.deepEqual(calls,[]);
  await search.onclick();
  assert.deepEqual(calls,[['/api/autopilot/coast-candidates','POST',revision,{runId}]]);
  assert.match(list.innerHTML,/&lt;svg&gt;/);
  assert.match(list.innerHTML,/2026-12/);
  assert.equal(form.workId.value,'');
  list.onclick({target:{closest:()=>({dataset:{work:workId}})}});
  assert.equal(form.workId.value,workId);
  assert.deepEqual(submits,[]);
  form.save();
  assert.deepEqual(submits[0].slice(0,2),['growth',{action:'coast-bind',runId,workId}]);
});

test('manual ID entry survives a failed lookup, including the explicit confirmation path',async t=>{
  t.mock.method(globalThis,'fetch',async()=>Response.json({message:'登录不可用'},{status:503}));
  const {form,submits,search,hint}=modal('gf-coast-bind');
  form.workId.value=workId;
  await search.onclick();
  assert.match(hint.textContent,/可手动填写/);
  assert.equal(form.workId.value,workId);
  assert.deepEqual(submits,[]);
  form.save();
  assert.equal(submits[0][1].workId,workId);
});

test('a complete Douyin link is parsed locally and only the precise decimal ID is submitted',t=>{
  const {form,submits}=modal('gf-coast-bind');
  t.mock.method(globalThis,'fetch',()=>assert.fail('No URL resolution'));
  for(const value of [
    '12345','9223372036854775808','0000001',Number(workId),'https://v.douyin.com/opaque/',
    'https://douyin.com.invalid/video/'+workId,'https://www.douyin.com@invalid.test/video/'+workId,
    'http://douyin.com/video/'+workId,'https://douyin.com/live/'+workId,'https://www.douyin.com/video/'+workId+'/a'
  ]) {
    assert.equal(coastWorkId(value),'');
    form.workId.value=value;form.save();
  }
  assert.deepEqual(submits,[]);
  form.workId.value=' https://www.douyin.com/video/'+workId+'/?share_token=never-send#id ';
  form.workId.dispatchEvent(new Event('input'));
  assert.deepEqual(submits,[]);
  form.save();
  assert.deepEqual(submits[0].slice(0,2),['growth',{action:'coast-bind',runId,workId}]);
});

test('effect recording suggests only a unique ID for the selected accepted run, never carrying prior counts',()=>{
  const {form}=modal('gf-result');
  assert.match(form.body,/数据缺失时暂不补录，不能用 0 代替未知/);
  for(const [id,expected] of [[runId,workId],['previous','1234567'],['another','334455'],['conflicting',''],['unknown',''],['foreign','']]){
    form.runId.value=id;form.plays.value='abc';form.followers.value='1';
    form.runId.onchange();
    assert.equal(form.workId.value,expected);
    assert.equal(form.plays.value,'');assert.equal(form.followers.value,'');
  }
});
