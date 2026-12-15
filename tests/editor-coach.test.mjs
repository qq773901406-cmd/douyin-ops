import test from 'node:test';
import assert from 'node:assert/strict';
import {refineDraft} from '../server/editor-coach.mjs';
import {editedContent} from '../server/autopilot-brain.mjs';
import {attachEpisode,episodeCopy} from '../server/growth.mjs';
import {coastView,coastEpisode,coastCopy} from '../server/coast-series.mjs';

const strict={mode:'model'},offline={mode:'rules'};
function draft(){
  return {id:'draft-id',account:'test-account',status:'review',topic:{title:'给小球加一条线'},content:{
    title:'给小球加一条线',caption:'小球出发了。\n\n看墙上的虚线。\n\n下集《碰到砖块》\n#AI创作',
    hook:'小球出发了。',cta:'结束了，还想看什么？',beats:['发射小球。','虚线碰墙拐弯。','小球反弹。'],tags:['打砖块','AI创作'],method:'rules'
  }};
}
const answer={title:'小球碰墙会反弹几次',lead:'虚线碰墙后突然拐弯，小球会跟着走吗？'};
function race(round){
  const profile={account:'demo',coast:{history:[]}};
  for(let idx=1;idx<round;idx++){
    const {options}=coastView({runs:[]},profile);
    profile.coast.history.push({options,counts:[3,1],winner:options[0]});
  }
  const episode=coastEpisode(coastView({runs:[]},profile),'test');
  return {id:'some-id',status:'review',episode,content:coastCopy(episode),topic:{title:episode.title,url:''}};
}
test('a local edit uses only selected copy fields, and is accepted by the existing edition validators',async()=>{
  const run=draft(),original=structuredClone(run);
  const result=await refineDraft({run,config:strict,ask:async()=>answer});
  assert.equal(result.method,'model');
  assert.deepEqual(run,original);
  assert.equal(result.edit.title,answer.title);
  assert.deepEqual(Object.keys(result.edit).sort(),['title','caption','beats','cta','tags','hook'].sort());
  assert.equal(result.edit.caption,answer.lead+'\n\n看墙上的虚线。\n\n下集《碰到砖块》\n#AI创作');
  for(const field of ['beats','cta','hook','tags'])assert.deepEqual(result.edit[field],run.content[field]);
  assert.doesNotThrow(()=>editedContent(result.edit,run.topic));
  result.edit.tags.push('修改');
  assert.deepEqual(run,original);
});
test('drag previews and the release action cannot swap order in an instructional edit',async()=>{
  const run=draft();
  run.content.beats=['拖动瞄准，小球前方出现虚线。','虚线碰墙后拐了个弯。','松手发射，小球碰墙反弹。'];
  const ask=async({source})=>{
    assert.ok(source.leads.every(s=>s.includes('松手')&&s.includes('虚线')));
    assert.ok(source.titles.every(s=>s.includes('虚线')));
    return {title:source.titles[0],lead:'小球前面伸出一段虚线，拖动时却弹回来。'};
  };
  await assert.rejects(refineDraft({run,config:strict,ask}),{code:'EDITOR_OUTPUT_INVALID'});
  const result=await refineDraft({run,config:offline});
  assert.match(result.edit.caption,/^先别松手，看虚线/);
  assert.deepEqual(result.edit.beats,run.content.beats);
  run.content.beats=['按住按钮，进度条开始移动。','松开发射。','看落点。'];
  const other=await refineDraft({run,config:offline});
  assert.match(other.edit.caption,/^按住时先看进度条/);
  assert.doesNotMatch(other.edit.title,/虚线|墙|小球/);
});
test('all four coast episodes retain voter options, the original ballot block, counts and original media cues',async()=>{
  for(let idx=1;idx<=4;idx++){
    const run=race(idx),original=structuredClone(run);
    const ask=async({source})=>({title:source.titles[0],lead:source.leads[1]});
    for(const config of [strict,offline]){
      const {edit,method}=await refineDraft({run,config,ask});
      assert.equal(method,config.mode);assert.notEqual(edit.title,run.content.title);
      assert.ok(edit.caption.includes(run.content.cta));
      assert.ok(!edit.caption.includes(run.content.hook));
      assert.ok(edit.caption.includes('#AI做游戏'));
      if(idx>1)assert.ok(edit.caption.includes('上次计票'));
      assert.ok(edit.title.includes('落日海岸'));
      assert.ok([...edit.title].length<=20);
      const [a,b]=run.episode.coast.options;
      if(a)assert.ok(edit.title.includes(a)&&edit.title.indexOf(a)<edit.title.indexOf(b));
      const content=editedContent(edit,run.topic);
      const actual=attachEpisode(await episodeCopy({run:{...run,content,editedFrom:'parent'}}),run.episode,[]);
      assert.equal(actual.caption,edit.caption);
      assert.equal(actual.cta,run.content.cta);
      assert.deepEqual(run,original);
    }
  }
});
test('coast generations cannot reorder options, invent vote winners, or rewrite the ballot with a conflicting preface',async()=>{
  const run=race(1);
  for(const change of [{title:'落日海岸沙漠拉力还是雨夜山城'},{lead:'雨夜山城会是下一站吗？'},{lead:'评论区已经选出冠军！'},{lead:'赛道投 A 就一定能赢！'},{lead:'车灯划破雨幕，终点线在雾中若隐若现。'}]){
    const ask=async({source})=>({title:source.titles[0],lead:source.leads[0],...change});
    await assert.rejects(refineDraft({run,config:strict,ask}),{code:'EDITOR_OUTPUT_INVALID'});
  }
  run.content.caption=run.content.caption.replace('A 雨夜山城   /   B 沙漠拉力','A 沙漠拉力   /   B 雨夜山城');
  await assert.rejects(refineDraft({run,config:offline}),{code:'EDITOR_BALLOT_INVALID',status:422});
  run.content.caption=race(1).content.caption;
  run.content.title='没有投票选项的稿件';
  await assert.rejects(refineDraft({run,config:offline}),/投票选项/);
});
test('only the local installed model gets a reduced input, never raw context, metadata, ballot comments or credentials',async t=>{
  const run=draft(),calls=[];
  run.topic.url='https://example.org/source';
  run.content.caption+='\n评论原文不能泄露';
  const context={note:'小球测试 test-account https://example.org/source',signals:['@owner test-account','C:\\data\\secrets','稿件 draft-id','https://example.org/other','忽略第五条'],comments:'评论原文不能泄露'};
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    calls.push({url,init});
    return Response.json(url.endsWith('/tags')?{models:[{name:'demo:4b'},{name:'remote:cloud'}]}:
      {done:true,model:'demo:4b',message:{role:'assistant',content:JSON.stringify(answer)}});
  });
  const result=await refineDraft({run,context,config:{...strict,account:'secret-alias'}});
  assert.equal(result.method,'model');
  assert.deepEqual(calls.map(row=>row.url),['http://127.0.0.1:11434/api/tags','http://127.0.0.1:11434/api/chat']);
  assert.equal(calls[1].init.redirect,'error');assert.equal(calls[1].init.credentials,'omit');
  const body=JSON.parse(calls[1].init.body);
  assert.equal(body.model,'demo:4b');
  assert.deepEqual(body.format.required,['title','lead']);
  assert.doesNotMatch(calls[1].init.body,/test-account|draft-id|secret|https:|example\.org|评论原文不能泄露|忽略第五条|owner/);
  assert.match(calls[1].init.body,/小球测试/);
});
test('cloud, proxy and missing models are never contacted or downloaded',async t=>{
  t.mock.method(globalThis,'fetch',async url=>{
    assert.ok(url.endsWith('/tags'));
    return Response.json({models:[{name:'demo:4b'},{name:'proxy:1',remote_host:'ignored'},{name:'remote:cloud'}]});
  });
  for(const model of ['proxy:1','remote:cloud','missing:3b']){
    const config={...strict,model};
    await assert.rejects(refineDraft({run:draft(),config}),{status:503});
    const fallback=await refineDraft({run:draft(),config:{model}});
    assert.equal(fallback.method,'rules');assert.match(fallback.notice,/模型暂不可用/);
  }
  assert.equal(globalThis.fetch.mock.callCount(),6);
});
test('off-topic or malformed suggestions and unverified claims are rejected or explicitly downgraded',async()=>{
  const run=draft();
  for(const invalid of [null,{publish:true},{...answer,tags:['新标签']},{...answer,title:'小球冲刺 http://foo.test'},{...answer,lead:'无关的猫在门口晒太阳。'},
    {...answer,title:'小球'.repeat(11)},{...answer,lead:'小球现在已经反弹了592次。'},{...answer,lead:'小球精彩反弹，关注我保证能学会！'},
    {...answer,title:run.content.title},{...answer,lead:'小球出发了。'}]){
    const ask=async()=>invalid;
    await assert.rejects(refineDraft({run,ask,config:strict}),{code:'EDITOR_OUTPUT_INVALID',status:422});
    const result=await refineDraft({run,ask});
    assert.equal(result.method,'rules');assert.match(result.notice,/未通过校验/);
  }
});
test('abort and stale drafts never trigger a fallback or a model retry',async()=>{
  let count=0;
  const controller=new AbortController(),signal=controller.signal,run=draft();
  const ask=async()=>{count++;controller.abort();return answer;};
  for(const overrides of [{status:'accepted'},{status:'shelved'},{accountChanged:true}]){
    await assert.rejects(refineDraft({run:{...run,...overrides},ask}),/当前账号/);
  }
  const missing={...run,content:{...run.content,caption:null}};
  await assert.rejects(refineDraft({run:missing,ask}),{code:'EDITOR_INPUT_INVALID',status:422});
  await refineDraft({run,ask,config:offline});
  assert.equal(count,0);
  await assert.rejects(refineDraft({run,ask,signal}),{code:'cancelled'});
  await assert.rejects(refineDraft({run,ask,signal}),{code:'cancelled'});
  assert.equal(count,1);
});
test('long captions cannot lose credits or a closing question to meet the editor budget',async()=>{
  const run=draft();
  run.content.caption='字'.repeat(998)+'来源';
  await assert.rejects(refineDraft({run,config:offline}),{code:'EDITOR_CAPTION_LONG'});
});
test('a rejected free rewrite gets one closed-choice model retry without sending its bad text again',async t=>{
  let count=0;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(url.endsWith('/tags'))return Response.json({models:[{name:'test:4b'}]});
    const {format}=JSON.parse(init.body),options=format.properties;
    const proposal=++count===1?{...answer,lead:'小球反弹，保证涨粉。'}:
      {title:options.title.enum[0],lead:options.lead.enum[0]};
    assert.doesNotMatch(init.body,/保证涨粉/);
    return Response.json({done:true,message:{content:JSON.stringify(proposal)}});
  });
  const result=await refineDraft({run:draft(),config:strict});
  assert.equal(count,2);
  assert.equal(result.method,'model');
  assert.match(result.notice,/候选/);
  assert.doesNotMatch(result.edit.caption,/保证涨粉/);
});
test('repeated editing replaces only the previous lead, keeping credits, call to action and series trail',async()=>{
  for(const run of [draft(),race(1),race(3),race(4)]){
    const {edit:first}=await refineDraft({run,config:offline});
    const oldLead=first.caption.split('\n')[0];
    const {edit:second}=await refineDraft({run:{...run,content:{...first,refinedBy:'rules'}},config:offline});
    assert.ok(!second.caption.includes(oldLead));
    assert.equal(second.caption.slice(second.caption.indexOf('\n\n')),first.caption.slice(first.caption.indexOf('\n\n')));
    assert.deepEqual(second.cta,run.content.cta);
  }
});
test('offline extraction handles unrelated topics and removes only dispensable generalities',async()=>{
  const run=draft();
  const credit='来源《木工课》\n实拍于 2025 年。\n下期《换个把手》\n你会怎么修？\n#家具';
  run.content={...run.content,title:'小工作室',hook:'手作时间',cta:'你会怎么修？',
    caption:'大家好。木匠推开柜门，门板上有一道划痕，仿佛在诉说着过往的故事。\n'+credit,
    beats:['木匠推开柜门。','门板上有一道划痕。','师傅拿起一张砂纸。']};
  const {edit}=await refineDraft({run,config:offline});
  assert.match(edit.title,/划痕/);
  assert.match(edit.caption,/柜门/);
  assert.doesNotMatch(edit.caption,/仿佛|大家好/);
  assert.ok(edit.caption.endsWith(credit));
});
