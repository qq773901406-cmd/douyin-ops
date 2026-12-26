import test from 'node:test';
import {strict as assert} from 'node:assert';
import {createServer} from 'node:http';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createPhoneReview,phoneNetworks} from '../server/phone-review.mjs';
import {phoneQr} from '../server/phone-qr.mjs';

test('phone only offers local RFC 1918 interfaces with valid masks',()=>{
  const nic=(address,netmask='255.255.255.0')=>({address,netmask,family:'IPv4',internal:false});
  const addresses=phoneNetworks({wifi:[nic('192.168.3.12'),nic('10.22.8.9'),nic('172.31.0.2'),
    nic('172.32.15.8'),nic('127.0.0.1'),nic('100.64.0.1'),nic('0.0.0.0'),nic('10.0.0.1','0.0.0.0'),
    nic('10.11.12.14','255.0.255.0'),{...nic('10.22.55.22'),internal:true}]});
  assert.deepEqual(addresses.map(r=>r.address),['192.168.3.12','10.22.8.9','172.31.0.2']);
});

test('phone QR matches a known byte-mode version 3-L mask 0 test vector',()=>{
  const cells=phoneQr('http://192.168.101.123:61878/#zdnfd83fb_pABC99DoEz-6');
  assert.equal(cells.length,29);
  assert.equal(createHash('sha256').update(JSON.stringify(cells)).digest('hex'),'4e1f6dc7eb02871389f097cf53e7ba6a3e7f8429dde5a322560df68582022a24');
  assert.throws(()=>phoneQr('a'.repeat(54)));
});

async function fixture(t,{preview}={}){
  const run=(account,status)=>({id:randomUUID(),account,status,owner:734,content:{title:'title '+account+status,caption:'稿件正文',model:'secret'},
    checksums:{poster:'poster-digest',video:'video-digest'}});
  const f={now:Date.now(),account:'本机演示',revision:'internal-revision',decisions:[],reads:[],advisorAccount:'本机演示',
    runs:[run('本机演示','review'),run('外部账号','review'),run('本机演示','accepted'),run('本机演示','shelved')]};
  const workspace={read:async()=>({value:{account:f.account}})};
  const advisor={snapshot:async()=>({account:f.advisorAccount,decision:{title:'复测上一个选题',reason:'上周数据',secret:'secret'},plans:[{private:'private'}],
    works:[{title:'复盘样例',workId:'private',status24:'captured',h24:{plays:300,followers:null,perK:null},status72:'pending'}]})};
  const autopilot={
    store:{read:async()=>({value:{runs:structuredClone(f.runs),config:{key:'secret'},growth:[{account:'本机演示',weeks:[{end:'2026-12-11',plays:9,visits:3,net:-1}]}]},revision:f.revision})},
    reviewSince:async()=>f.since||'',
    file:async(id,kind,checksum)=>{f.reads.push({id,kind,checksum});return {bytes:f.bytes||Buffer.from('ok'),path:'private'};},
    review:async(input,revision)=>{
      f.decisions.push({input,revision});
      f.runs[0].status=f.uncertain?'uncertain':input.decision==='accept'?'accepted':'rejected';
      f.revision=randomUUID();
    }
  };
  const svc=createPhoneReview({workspace,advisor,autopilot,preview,now:()=>f.now,networks:()=>[{name:'Loopback',address:'127.0.0.1'}]});
  const local=createServer((req,res)=>svc.local(req,res,new URL(req.url,'http://localhost')));
  local.listen(0,'127.0.0.1');await once(local,'listening');
  t.after(()=>{svc.close();local.close();local.closeAllConnections();});
  const origin='http://127.0.0.1:'+local.address().port;
  f.local=async(route='',input,extra={})=>{
    const res=await fetch(origin+'/api/phone-review'+route,{headers:{Origin:origin,'X-Doufeng-Phone':'1','Content-Type':'application/json',...extra},
      ...(input?{method:'POST',body:JSON.stringify(input)}:{})});
    return {...await res.json(),status:res.status};
  };
  f.setup={account:f.account,address:'127.0.0.1',consent:true};
  f.open=async()=>{
    f.state=await f.local('/open',f.setup);
    assert.equal(f.state.status,200);
    assert.equal(f.state.active,true);
    assert.equal(f.state.paired,false);
    assert.match(f.state.pin,/^\d{8}$/);
    f.origin=new URL(f.state.url).origin;
  };
  f.post=(path,input={},headers={})=>fetch(f.origin+'/'+path,{method:'POST',
    headers:{Origin:f.origin,'Content-Type':'application/json',...(f.token?{Authorization:'Bearer '+f.token}:{}),...headers},
    body:JSON.stringify(input)});
  f.pair=async()=>{
    const response=await f.post('pair',{code:f.state.pin});
    assert.equal(response.status,200);
    const login=await response.json();
    assert.equal(login.ttl,900000);
    f.token=login.token;
    return (await f.post('inbox')).json();
  };
  return f;
}

test('phone listener needs explicit local consent with a trusted address and rejects cross-origin access',async t=>{
  const f=await fixture(t);
  assert.equal((await f.local()).active,false);
  assert.equal((await f.local('/open',f.setup,{'X-Doufeng-Phone':'0'})).status,403);
  assert.equal((await f.local('/open',f.setup,{Origin:'http://outside.example'})).status,403);
  assert.equal((await f.local('/open',{...f.setup,address:'0.0.0.0'})).status,400);
  assert.equal((await f.local('/open',{...f.setup,consent:false})).status,400);
  assert.equal((await f.local('/open',{...f.setup,account:'another'})).status,400);
  await f.open();
  assert.equal((await f.local('/open',f.setup)).status,409);
  const page=await fetch(f.state.url);
  assert.equal(page.status,200);
  assert.match(page.headers.get('Content-Security-Policy'),/frame-ancestors 'none'/);
  assert.doesNotMatch(await page.text(),/稿件正文|本机演示|secret/);
  for(const path of ['/api/state','/api/autopilot','/phone-pair.js','/api/phone-review','/inbox','/media','/phone.js?a=1','/runtime/ledger.json']){
    assert.equal((await fetch(f.origin+path)).status,404);
  }
  assert.equal((await f.post('inbox')).status,403);
  assert.equal((await f.post('pair',{code:f.state.pin},{Origin:'http://outside.example'})).status,403);
  assert.equal((await f.post('pair',{code:'bad'})).status,401);
  assert.equal((await f.post('pair',{code:f.state.pin},{'X-Forwarded-For':'10.0.0.2'})).status,403);
});

test('one phone can only preview the current account review list and view aggregated metrics',async t=>{
  const f=await fixture(t);await f.open();
  const inbox=await f.pair(),id=f.runs[0].id;
  assert.deepEqual(inbox.runs.map(r=>r.id),[id]);
  assert.equal(inbox.advice.title,'复测上一个选题');
  assert.equal(inbox.week.net,-1);
  assert.deepEqual(inbox.works[0].windows,[{hour:24,status:'captured',plays:300,followers:null,perK:null},
    {hour:72,status:'pending',plays:null,followers:null,perK:null}]);
  assert.doesNotMatch(JSON.stringify(inbox),/secret|external|owner|internal-revision|外部账号|private|poster-digest/);
  const status=await f.local();
  assert.equal(status.paired,true);
  assert(!status.pin&&!status.token&&!status.qr);
  assert.equal((await f.post('pair',{code:f.state.pin})).status,403);
  assert.equal((await f.post('inbox',{},{Authorization:'Bearer invalid'})).status,403);
  assert.equal((await f.post('handoff')).status,404);
  assert.equal((await f.post('review',{id,decision:'shelve',note:'',revision:inbox.revision})).status,400);
  for(const row of f.runs.slice(1)){
    assert.equal((await f.post('media',{id:row.id,kind:'video',revision:inbox.revision})).status,409);
    assert.equal((await f.post('review',{id:row.id,decision:'accept',note:'',revision:inbox.revision})).status,409);
  }
  assert.equal((await f.post('media',{id,kind:'asset',revision:inbox.revision})).status,409);
  const video=await f.post('media',{id,kind:'video',revision:inbox.revision});
  assert.equal(video.headers.get('Content-Type'),'video/mp4');
  assert.equal(await video.text(),'ok');
  assert.deepEqual(f.reads,[{id,kind:'video',checksum:'video-digest'}]);
  assert.equal(f.decisions.length,0);
  f.advisorAccount='另一账号';
  assert.equal((await (await f.post('inbox')).json()).advice,null);
});
for(const decision of ['accept','reject']){
  test('phone '+decision+' is revision guarded and cannot repeat a stale decision',async t=>{
    const f=await fixture(t);await f.open();
    const {revision}=await f.pair(),id=f.runs[0].id;
    const input={id,decision,revision,note:'调整剪辑'};
    assert.equal((await f.post('review',{...input,publish:true})).status,400);
    assert.equal((await f.post('review',{...input,revision:'old'})).status,409);
    assert.equal((await f.post('review',input,{Origin:'http://elsewhere.test'})).status,403);
    const response=await f.post('review',input);
    assert.deepEqual((await response.json()).runs,[]);
    assert.equal((await f.post('review',input)).status,409);
    assert.deepEqual(f.decisions,[{input:{id,decision,note:input.note},revision:'internal-revision'}]);
    await f.local('/close',{});
    assert.equal((await f.local()).active,false);
    await assert.rejects(f.post('inbox'));
  });
}

test('phone never claims a successful delivery when the review ledger is uncertain',async t=>{
  const f=await fixture(t);await f.open();f.uncertain=true;
  const {revision}=await f.pair();
  assert.equal((await f.post('review',{id:f.runs[0].id,decision:'accept',revision,note:''})).status,422);
});

test('review cutoff and pairing are included in the revision even if the edition ledger did not change',async t=>{
  const f=await fixture(t);f.since='2026-12-12';
  f.runs[0].day='2026-12-12';
  f.runs.push({...f.runs[0],day:'2026-12-10',id:randomUUID()});
  await f.open();
  const {revision,runs}=await f.pair();
  assert.deepEqual(runs.map(r=>r.id),[f.runs[0].id]);
  const id=runs[0].id;
  f.since='2026-12-11';
  assert.equal((await f.post('media',{revision,id,kind:'video'})).status,409);
  assert.equal((await f.post('review',{revision,id,decision:'accept',note:''})).status,409);
  assert.equal(f.decisions.length,0);
  f.since='2026-12-13';
  assert.deepEqual((await (await f.post('inbox')).json()).runs,[]);
  f.runs[0].finishedAt='2026-12-12T16:30:00Z';
  assert.deepEqual((await (await f.post('inbox')).json()).runs.map(r=>r.id),[id]);
});

test('phone preview cache is scoped to the pairing and digest, never replacing original video or image',async t=>{
  let calls=0;
  const f=await fixture(t,{preview:async bytes=>{calls++;return bytes.subarray(0,40);}});
  await f.open();
  const {revision,runs:[{id}]}=await f.pair();
  const hint={'X-Doufeng-Preview':'compact'};
  const get=(kind='video',headers=hint)=>f.post('media',{revision,id,kind},headers);
  assert.equal(await (await get()).text(),'ok');
  assert.equal(calls,0);
  f.bytes=Buffer.alloc(8*1024*1024,31);
  for(let i=0;i<2;i++){
    const res=await get();
    assert.equal(res.headers.get('x-doufeng-preview'),'compact');
    assert.equal(Number(res.headers.get('x-doufeng-original-size')),f.bytes.length);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()),f.bytes.subarray(0,40));
  }
  assert.equal(calls,1);
  assert.equal(f.reads.length,3);
  f.runs[0].checksums.video='new-digest';
  assert.equal((await (await get()).arrayBuffer()).byteLength,40);
  assert.equal(calls,2);
  const full=await get('video',{});
  assert.equal(full.headers.get('x-doufeng-preview'),'original');
  assert.deepEqual(Buffer.from(await full.arrayBuffer()),f.bytes);
  f.bytes=Buffer.from('poster');
  assert.equal(await (await get('poster')).text(),'poster');
  assert.equal(f.decisions.length,0);
});

test('a slow preview cannot return old media after an edition revision or account change',async t=>{
  const started=Promise.withResolvers(),ready=Promise.withResolvers();
  const f=await fixture(t,{preview:async()=>{started.resolve();return ready.promise;}});
  f.bytes=Buffer.alloc(8*1024*1024);await f.open();
  const {revision,runs:[{id}]}=await f.pair();
  const first=f.post('media',{revision,id,kind:'video'},{'X-Doufeng-Preview':'compact'});
  await started.promise;
  f.revision='after replacement';
  ready.resolve(Buffer.from('stale preview'));
  const res=await first;
  assert.equal(res.status,409);
  assert.doesNotMatch(await res.text(),/stale preview/);
  assert.equal(f.decisions.length,0);
});

test('a failed encoder falls back to a verified original without exposing diagnostics',async t=>{
  const f=await fixture(t,{preview:async()=>{throw Error('private media path');}});
  f.bytes=Buffer.alloc(8*1024*1024,17);await f.open();
  const {revision,runs:[{id}]}=await f.pair();
  const res=await f.post('media',{revision,id,kind:'video'},{'X-Doufeng-Preview':'compact'});
  assert.equal(res.headers.get('x-doufeng-preview'),'original');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()),f.bytes);
  assert.equal(f.decisions.length,0);
});

test('phone access expires and is revoked after account changes and on disconnect',async t=>{
  const f=await fixture(t);await f.open();f.now+=120001;
  assert.equal((await f.local()).active,false);
  await f.open();await f.pair();f.now+=900001;
  assert.equal((await f.local()).active,false);
  await f.open();await f.pair();f.account='已切换';
  await f.post('inbox').catch(()=>null);
  assert.equal((await f.local()).active,false);
  f.account=f.setup.account;
  await f.open();await f.pair();
  await f.post('leave');
  assert.equal((await f.local()).active,false);
});
test('phone pairing is disabled after five wrong attempts',async t=>{
  const f=await fixture(t);await f.open();
  for(let i=0;i<5;i++)assert.equal((await f.post('pair',{code:'invalid'})).status,401);
  assert.equal((await f.local()).active,false);
});
