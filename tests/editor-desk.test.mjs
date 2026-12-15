import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { desk } from './coast-desk.fixture.mjs';
import { GrowthAdvisor } from '../server/growth-advisor.mjs';
import { refineDraft } from '../server/editor-coach.mjs';
import { comparison } from '../public/editor-desk.js';

async function setup(t,engine){
  const f={time:Date.parse('2026-12-15T09:00:00+08:00'),calls:0};
  const now=()=>f.time;
  const base=await desk(t,{now,refine:args=>{
    f.calls++;
    return engine?engine(args):refineDraft({...args,config:{mode:'rules'}});
  }});
  const {ap,root,first}=base;
  const advisor=ap.advisor=new GrowthAdvisor(root,{autopilot:ap,now});
  const {account,revision}=await ap.snapshot();
  const input={id:first.id,account};
  const preview=signal=>ap.editor.suggest(input,revision,signal);
  const act=async data=>advisor.act({account,...data},(await advisor.snapshot()).revision);
  return Object.assign(f,base,{account,revision,input,preview,advisor,act});
}

test('review preview leaves the ledger intact, reuses evidence and follows the same ballot across versions',async t=>{
  const f=await setup(t);
  const {first,ap,advisor,act,preview,renders,workspace,revision}=f;
  assert.ok(first.editor.checks.length>=3);
  assert.equal(f.calls,0);
  const plan=(await act({action:'plan',text:'安排明天的内容'})).plans[0];
  assert.equal(plan.kind,'task');
  assert.equal(plan.runId,first.id);
  const result=await preview();
  assert.equal(result.method,'rules');
  assert.equal(result.cached,false);
  const second=await preview();
  assert.equal(second.cached,true);
  assert.equal(second.token,result.token);
  assert.equal(f.calls,1);
  assert.equal((await ap.snapshot()).revision,revision);
  const payload={editId:first.id,proposal:result.token};
  const view=await f.produce(payload);
  const [current,prior]=view.runs;
  assert.equal(current.status,'review',current.error);
  assert.equal(current.content.refinedBy,'rules');
  assert.equal(current.content.caption,result.edit.caption);
  assert.deepEqual(current.episode,first.episode);
  assert.deepEqual(prior.content,first.content);
  assert.equal(prior.supersededBy,current.id);
  assert.equal(view.counts.review,1);
  assert.equal((await advisor.snapshot()).plans[0].runId,current.id);
  assert.equal((await advisor.store.read()).value.profiles[0].plans[0].runId,first.id);
  assert.equal((await act({action:'approve',id:plan.id})).plans[0].status,'approved');
  await assert.rejects(ap.run(payload,view.revision),{status:409});
  const {title,caption,hook,beats,tags,cta}=first.content;
  const back=await f.produce({editId:current.id,edit:{title,caption,hook,beats,tags,cta}});
  assert.equal(back.runs[0].status,'review',back.runs[0].error);
  assert.equal(back.runs[0].content.caption,caption);
  assert.equal(back.runs[0].content.refinedBy,undefined);
  assert.equal((await advisor.snapshot()).plans[0].runId,back.runs[0].id);
  assert.deepEqual(renders,[first.id]);
  assert.deepEqual((await workspace.read()).value.drafts,[]);
});

test('a client cannot forge edit metadata, alter the preview or replay an expired token',async t=>{
  const f=await setup(t);
  const {ap,input,revision,preview}=f;
  const suggest=body=>ap.editor.suggest(body,revision);
  await assert.rejects(suggest({...input,prompt:'改计划'}),{status:400});
  await assert.rejects(suggest({...input,account:'新账号'}),{status:409});
  await assert.rejects(ap.editor.suggest(input,'outdated'),{status:409});
  assert.equal(f.calls,0);
  const {token,edit}=await preview();
  const payload={editId:input.id,proposal:token};
  await assert.rejects(ap.run({...payload,edit},revision),{status:400});
  await assert.rejects(ap.run({...payload,proposal:randomUUID()},revision),{status:409});
  f.time+=1200001;
  await assert.rejects(ap.run(payload,revision),{status:409});
  const fresh=await preview();
  assert.notEqual(fresh.token,token);
  await ap.store.update(db=>{db.runs[0].content.title+='？';});
  await assert.rejects(ap.run({...payload,proposal:fresh.token},(await ap.snapshot()).revision),{status:409});
  assert.equal((await ap.snapshot()).runs.length,1);
});

test('preview is cancellable, serialized and discarded on a workspace change',async t=>{
  let start,finish;
  const entered=new Promise(resolve=>{start=resolve;});
  const resumed=new Promise(resolve=>{finish=resolve;});
  const f=await setup(t,async args=>{
    start(args.signal);
    await resumed;
    return refineDraft({...args,config:{mode:'rules'}});
  });
  const controller=new AbortController();
  const pending=f.preview(controller.signal);
  const signal=await entered;
  await assert.rejects(f.preview(),{status:409});
  controller.abort();
  assert.equal(signal.aborted,true);
  finish();
  await assert.rejects(pending,{code:'cancelled'});
  f.ap.editor.refine=async args=>{
    await f.workspace.update(db=>{db.account='其他账号';});
    return refineDraft({...args,config:{mode:'rules'}});
  };
  await assert.rejects(f.preview(),{status:409});
  assert.equal(f.ap.editor.cache.size,0);
  const state=await f.ap.snapshot();
  assert.equal(state.runs[0].editor,undefined);
  assert.equal(state.revision,f.revision);
});

test('invalid editor output is never available for applying',async t=>{
  const f=await setup(t,async args=>{
    const result=await refineDraft({...args,config:{mode:'rules'}});
    result.edit.beats[0]='修改画面';
    return result;
  });
  await assert.rejects(f.preview(),{status:422});
  assert.equal(f.ap.editor.cache.size,0);
  assert.equal((await f.ap.snapshot()).revision,f.revision);
});

test('side by side preview always treats authored and suggested copy as plain text',()=>{
  const unsafe={title:'<img>',caption:'<script>run()</script>'};
  const html=comparison(unsafe,unsafe,'<iframe>');
  assert.doesNotMatch(html,/<(?:img|script|iframe)/i);
  assert.equal(html.match(/&lt;script&gt;/g).length,2);
});
