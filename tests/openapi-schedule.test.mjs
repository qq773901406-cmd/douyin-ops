import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { AutomationService } from '../server/automation-service.mjs';
import { DouyinOpenApiPublisher } from '../server/douyin-openapi-publisher.mjs';
import { DouyinOpenApiClient } from '../server/douyin-openapi-client.mjs';
import { shanghaiDay } from '../shared/automation-model.mjs';

const accountKey = 'd'.repeat(64), accountId = 'operator', workspaceAccount = '测试工作区';
const accessToken = 'act.mockSecret', openId = 'appSpecificUser';
const reply = data => Response.json({data:{error_code:0,...data},extra:{error_code:0,logid:'local-test'}});
async function setup(t, options = {}) {
  const temp = await realpath(tmpdir());
  const dir = await mkdtemp(join(temp,'df-apischedule-'));
  const service = new AutomationService(dir);
  t.after(async () => {
    service.stop();
    const path = await realpath(dir);
    assert.equal(dirname(path),temp);
    assert.ok(basename(path).startsWith('df-apischedule-'));
    await rm(path,{recursive:true,force:true});
  });
  const calls = [];
  const identity = { accountKey, accountId, accessToken, openId, ready: true };
  const auth = { status: async () => identity, credentials: async () => identity };
  const client = new DouyinOpenApiClient({fetchImpl:async (url, init)=>{
    const method = new URL(url).pathname.split('/').at(-2);
    calls.push(method);
    assert.equal(new URL(url).origin,'https://open.douyin.com');
    if(method==='upload_video'){
      assert.equal(await init.body.get('video').text(),'approved bytes');
      if(options.disconnect==='upload') throw new Error(accessToken);
      if(options.pause) await service.toggle(false,(await service.snapshot()).revision);
      if(options.switch) identity.accountKey = 'c'.repeat(64);
      if(options.changeFile) await writeFile((await service.snapshot()).items[0].approval.asset,'modified');
      return reply({video:{video_id:'@upload-media-only'}});
    }
    assert.equal(method,'create_video');
    assert.deepEqual(JSON.parse(init.body),{video_id:'@upload-media-only',text:'短标题\n请核对正文 #话题',private_status:0});
    assert.ok((await service.snapshot()).items[0].submitStartedAt);
    if(options.disconnect==='create') throw new Error(openId);
    return reply(options.incomplete?{video_id:'@upload-media-only'}:{item_id:'@item-proof',video_id:'7234567890123456789'});
  }});
  service.workspace={read:async()=>({value:{account:workspaceAccount}})};
  service.openApi=new DouyinOpenApiPublisher({auth,client});
  service.publisher={publish:()=>{calls.push('browser');throw new Error('No browser fallback');}};
  const folder=join(dir,'video');await mkdir(folder);
  const asset=join(dir,'source.mp4');await writeFile(asset,'approved bytes');
  await service.store.update(({config})=>Object.assign(config,{
    folder,accountId,browserId:'old-browser',verifiedAt:new Date().toISOString(),
    reviewSince:shanghaiDay(Date.now()-86400000),reviewWorkspace:workspaceAccount
  }));
  await service.start();
  const read=()=>service.snapshot(),revision=async()=>(await read()).revision;
  await service.toggle(true,await revision());
  await service.importDraft({draftId:'test',title:'短标题',caption:'请核对正文 #话题',asset,contentDeclaration:options.declaration},await revision());
  await service.bindOpenApi({pending:true,workspaceAccount,confirmed:true},await revision());
  const bind=async(data={})=>service.bindOpenApi({confirmed:true,accountKey,accountId,...data},await revision());
  const approve=async (data={},manual=true)=>{
    const snapshot=await read(),item=snapshot.items[0];
    return service.approve(item.id,{title:item.title,caption:item.caption,accountId,reviewed:true,
      scheduledAt:snapshot.suggestedAt,publishChannel:'openapi',accountKey,...data},snapshot.revision,manual);
  };
  const run=async()=>{
    const at=Date.parse((await read()).items[0].scheduledAt);
    t.mock.method(Date,'now',()=>at);
    await Promise.all([service.tick(),service.tick()]);
    await service.tick();
    const after=await read();
    assert.ok(!JSON.stringify(after).includes(accessToken)&&!JSON.stringify(after).includes(openId));
    return after;
  };
  return {service,read,bind,approve,run,calls,identity};
}

test('pending OpenAPI setup keeps the queue idle and cannot inherit browser approval',async t=>{
  const f=await setup(t);
  const {config,items}=await f.read();
  assert.equal(config.enabled,true); assert.equal(config.browserId,''); assert.equal(config.verifiedAt,'');
  assert.equal(items[0].status,'pending');
  await assert.rejects(f.approve(),/绑定/);
  await assert.rejects(f.bind({confirmed:false}),/核对/);
  await assert.rejects(f.bind({accountKey:'a'.repeat(64)}),/授权/);
  await assert.rejects(f.service.connect((await f.read()).revision),/官方通道/);
  await f.bind();
  await assert.rejects(f.approve({},false),/工作台/);
  await assert.rejects(f.approve({publishChannel:undefined}),/绑定/);
  await assert.rejects(f.approve({caption:'a'.repeat(1000)}),/1000/);
  await f.approve();
  await assert.rejects(f.bind(),/已审批/);
  assert.deepEqual(f.calls,[]);
  assert.ok(!JSON.stringify(await f.service.openApi.status()).includes(accessToken));
});

test('official dispatch binds a single immutable post, recognizes submission only, and never uses a browser',async t=>{
  const f=await setup(t);await f.bind();await f.approve();
  const {items:[item]}=await f.run();
  assert.deepEqual(f.calls,['upload_video','create_video']);
  assert.equal(item.status,'submitted');
  assert.equal(item.platformWorkId,'7234567890123456789');
  assert.equal(item.evidence.itemId,'@item-proof');
  assert.equal(item.openApiAttempts[0].videoId,'@upload-media-only');
  assert.equal(item.openApiAttempts.length,1);
  assert.equal(item.publishedUrl,undefined);
});

test('an approved slot cannot upload across Beijing midnight even inside the ten-minute grace period',async t=>{
  const f=await setup(t);
  const tomorrow=shanghaiDay(Date.now()+86400000);
  const at=tomorrow+'T23:59:00+08:00';
  await f.bind();await f.approve();
  await f.service.store.update(({items:[item]})=>{
    item.scheduledAt=item.approval.scheduledAt=at;
  });
  t.mock.method(Date,'now',()=>Date.parse(at)+60000);
  await f.service.tick();
  const {items:[missed]}=await f.read();
  assert.equal(missed.status,'missed');
  assert.match(missed.message,/跨日/);
  assert.deepEqual(f.calls,[]);
  assert.equal(missed.openApiAttempts,undefined);
});

test('a late tick skips an expired slot without uploading or scheduling another copy',async t=>{
  const f=await setup(t);
  await f.bind();await f.approve();
  const at=Date.parse((await f.read()).items[0].scheduledAt);
  t.mock.method(Date,'now',()=>at+600001);
  await f.service.tick();await f.service.tick();
  const {items}=await f.read();
  assert.deepEqual(items.map(row=>row.status),['missed']);
  assert.deepEqual(f.calls,[]);
});

for(const declaration of ['external-source','ai-generated'])test('required declaration cannot be dropped: '+declaration,async t=>{
  const f=await setup(t,{declaration});await f.bind();
  await assert.rejects(f.approve(),/声明/);
  await assert.rejects(f.approve({contentDeclaration:''}),/声明/);
  const q=await f.read();
  await assert.rejects(f.service.edit(q.items[0].id,{title:'测试',caption:'示例',contentDeclaration:''},q.revision),/声明/);
  assert.deepEqual(f.calls,[]);
});

for(const [name,options,num] of [
  ['pause during upload',{pause:true},1],['identity changed',{switch:true},1],
  ['asset changed',{changeFile:true},1],['upload interrupted',{disconnect:'upload'},1],
  ['submission interrupted',{disconnect:'create'},2],['media ID without submission receipt',{incomplete:true},2]
])test(name+' holds the job without replay',async t=>{
  const f=await setup(t,options);await f.bind();await f.approve();
  const q=await f.run(),item=q.items[0];
  assert.equal(item.status,'uncertain');
  assert.equal(q.config.enabled,false);
  assert.equal(!!item.submitStartedAt,num===2);
  assert.deepEqual(f.calls,['upload_video','create_video'].slice(0,num));
  await assert.rejects(f.service.toggle(true,q.revision));
  await assert.rejects(f.approve());
});

test('prior approval cannot transfer to another OAuth account',async t=>{
  const f=await setup(t);await f.bind();await f.approve();
  f.identity.accountKey='9'.repeat(64);
  const q=await f.run();
  assert.deepEqual(f.calls,[]);assert.equal(q.config.enabled,false);
  assert.equal(q.items[0].status,'failed');
});
