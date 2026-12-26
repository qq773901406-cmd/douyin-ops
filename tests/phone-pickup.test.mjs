import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createPhoneReview} from '../server/phone-review.mjs';
import {setup} from './creator-package.fixture.mjs';
import {video} from './coast-desk.fixture.mjs';

async function fixture(t){
  const transport=globalThis.fetch;
  const f=await setup(t);
  const {ap,queue,workspace,state,item}=f;
  const forbidden=()=>assert.fail('no review, analytics, preview or publishing');
  ap.review=forbidden;
  let now=Date.now();
  const service=createPhoneReview({workspace,autopilot:ap,advisor:{snapshot:forbidden},
    now:()=>now,preview:forbidden,networks:()=>[{name:'Local',address:'127.0.0.1'}]});
  const server=createServer((req,res)=>service.local(req,res,new URL(req.url,'http://localhost')));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{service.close();server.close();server.closeAllConnections();});
  const desk='http://127.0.0.1:'+server.address().port;
  const request=(origin,path,data,headers)=>{
    assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
    return transport(origin+path,{headers:{Origin:origin,'Content-Type':'application/json',...headers},
      redirect:'error',...(data?{method:'POST',body:JSON.stringify(data)}:{})});
  };
  const local=async(path='',data,headers)=>request(desk,'/api/phone-review'+path,data,{'X-Doufeng-Phone':'1',...headers});
  const target={account:state.value.config.openApiWorkspace,id:item.id,revision:state.revision,address:'127.0.0.1',consent:true};
  let origin,auth;
  const mobile=(path,data={},headers)=>request(origin,'/'+path,data,{...auth,...headers});
  const pair=async()=>{
    const response=await local('/pickup',target);
    assert.equal(response.status,200);
    const {url,pin,pickupId}=await response.json();
    assert.equal(pickupId,item.id);
    origin=new URL(url).origin;
    assert.equal((await mobile('take',{kind:'video'})).status,403);
    const login=await mobile('pair',{code:pin});
    assert.equal(login.status,200);
    const {token,ttl}=await login.json();
    assert.equal(ttl,300000);
    auth={Authorization:'Bearer '+token};
    assert.equal((await mobile('pair',{code:pin})).status,403);
    assert.equal((await local('/pickup',target)).status,409);
  };
  const versions=()=>Promise.all([queue.store.read(),workspace.read(),ap.store.read()]);
  return {...f,local,target,pair,mobile,versions,advance:ms=>{now+=ms;}};
}

test('pickup cannot be started by the phone, with an old revision or implicitly through a review',async t=>{
  const {local,target}=await fixture(t);
  for(const patch of [{id:randomUUID()},{id:''},{account:'other'},{consent:false},{revision:'stale'},{pin:'client-pin'}]){
    assert.ok([400,409].includes((await local('/pickup',{...target,...patch})).status));
    assert.equal((await (await local()).json()).active,false);
  }
  assert.equal((await local('/pickup',target,{Origin:'http://example.invalid'})).status,403);
  assert.equal((await local('/pickup',target,{'X-Doufeng-Phone':'0'})).status,403);
  assert.equal((await local('/open',target)).status,400);
});

test('a phone receives only one verified original with saved copy, no account, other drafts or review privilege',async t=>{
  const {pair,mobile,target,item,versions,dir,first}=await fixture(t);
  const before=await versions();
  await pair();
  const inbox=await mobile('inbox'),data=await inbox.json();
  assert.deepEqual(Object.keys(data).sort(),['ok','pickup','ttl']);
  const {title,caption,note,videoSize,posterSize,...other}=data.pickup;
  assert.equal(title,item.title);
  assert.equal(caption,item.caption);
  assert.deepEqual(other,{});
  assert.match(note.comment,/A 雨夜山城/);
  for(const text of [target.account,target.revision,target.id,item.sourcePath,item.sourceDraftId,first.id])
    assert.ok(!JSON.stringify(data).includes(text));
  const poster=await readFile(join(dir(first.id),'poster.png'));
  assert.deepEqual([videoSize,posterSize],[video.length,poster.length]);
  for(const path of ['review','media','api/automation','api/phone-review/open'])
    assert.equal((await mobile(path)).status,404);
  for(const bad of [{},{id:target.id,kind:'poster'},{kind:'other'},{kind:'video',path:item.sourcePath}])
    assert.equal((await mobile('take',bad)).status,400);
  for(const [kind,expected] of [['video',video],['poster',poster]]){
    const res=await mobile('take',{kind},{'X-Doufeng-Preview':'compact'});
    assert.equal(res.status,200);
    assert.match(res.headers.get('cache-control'),/no-store/);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()),expected);
  }
  assert.deepEqual(await versions(),before);
});

for(const event of ['change account','edit copy','replace accepted cut','new ballot','expire']){
  test('a previous pickup stops on '+event,async t=>{
    const {ap,pair,mobile,workspace,queue,target,item,advance,local}=await fixture(t);
    await pair();
    assert.equal((await mobile('inbox')).status,200);
    if(event==='change account')await workspace.update(s=>{s.account='other';});
    if(event==='edit copy')await queue.edit(item.id,{title:'改稿',caption:item.caption},target.revision);
    if(event==='replace accepted cut')await writeFile(item.sourcePath,Buffer.alloc(video.length));
    if(event==='new ballot')await ap.store.update(s=>{s.growth[0].coast.selected=false;});
    if(event==='expire')advance(300001);
    const response=await mobile('take',{kind:'video'}).catch(()=>null);
    if(response){
      assert.ok([403,409].includes(response.status));
      assert.match(response.headers.get('content-type'),/json/);
    }
    assert.equal((await (await local()).json()).active,false);
    assert.equal((await queue.store.read()).value.items[0].status,'pending');
  });
}
