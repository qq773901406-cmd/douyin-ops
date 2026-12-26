import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, mkdir, realpath, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { AutopilotService } from '../server/autopilot-service.mjs';
import { AutomationService } from '../server/automation-service.mjs';
import { publicationRecorded } from '../shared/publish-target.mjs';
import { createPublishPlanner } from '../public/publish-planner.js';

async function fixture(t) {
  const temp = await realpath(tmpdir()), root = await mkdtemp(join(temp, 'doufeng-draftqueue-'));
  t.after(async () => {
    const actual = await realpath(root);
    assert.equal(dirname(actual), temp); assert.ok(basename(actual).startsWith('doufeng-draftqueue-'));
    await rm(actual, { recursive:true, force:true });
  });
  const id = randomUUID(), folder = join(root, 'queue'), bytes = Buffer.from('original');
  const draft = {
    id:'ai-video-'+id, sourceEditionId:id, status:'待检查', platform:'douyin', format:'视频',
    pubTitle:'赛车第一集', caption:'下一张地图由你决定', asset:join(root,'uploads',id+'-edition.mp4'),
    aiGenerated:true, contentDeclaration:'ai-generated'
  };
  await mkdir(join(root,'uploads')); await mkdir(folder); await writeFile(draft.asset,bytes);
  const workspace = new JsonStore(join(root,'workspace.json'), {account:'测试账号',drafts:[draft],metrics:[]});
  const automation = new AutomationService(root);
  automation.publisher = { publish: () => assert.fail('禁止实发') };
  await automation.store.update(s => { s.config.folder = folder; });
  const service = new AutopilotService(root, {
    workspace, automation, originals:{ snapshot:async () => ({posts:[]}) }, plan:() => ({})
  });
  await service.store.update(s => { s.runs.push({
    id, status:'accepted', account:'测试账号', draftId:draft.id, format:'both',
    content:{title:draft.pubTitle,caption:draft.caption},
    checksums:{video:createHash('sha256').update(bytes).digest('hex')}
  }); });
  const planner = async () => {
    const {value:wb} = await workspace.read();
    return service.queueWorkspaceDraft(wb,wb.drafts[0],(await automation.store.read()).revision);
  };
  const direct = async () => service.handoff({id,action:'queue'},(await service.store.read()).revision);
  async function empty() {
    assert.equal((await automation.store.read()).value.items.length,0);
    assert.deepEqual(await readdir(folder),[]);
  }
  return {service, workspace, automation, planner, direct, empty, draft, folder, root, id};
}

test('发布计划保留手动排期和普通指标，已有回执、提交未确认或作品关联不可再次送审', async t => {
  const f = await fixture(t);
  assert.equal(publicationRecorded({id:'local',status:'可发布',scheduledAt:'2026-01-01'},[{draftId:'local',plays:12}]),false);
  assert.equal(publicationRecorded({id:'local'},[{draftId:'local',platform:'bilibili',platformWorkId:'external'}]),false);
  for (const change of [{status:'已发布'}, {status:'submitted'}, {status:'uncertain'}, {status:'unknown'},
    {submitStartedAt:'2026-01-01'}, {publishedAt:'2026-01-01'}, {publishedUrl:'https://example.org/1'},
    {platformWorkId:'1'}, {boundWorkId:'1'}, {platformTrackingRef:'ref'}]) {
    await f.workspace.update(s => { s.drafts[0]={...f.draft,...change}; });
    await assert.rejects(f.planner(),{status:409});
    await assert.rejects(f.direct(),{status:409});
  }
  await f.workspace.update(s => { s.drafts[0]=f.draft; s.metrics.push({draftId:f.draft.id,platform:'douyin',platformWorkId:'2'}); });
  assert.match((await f.service.snapshot()).runs[0].handoffBlocked,/关联/);
  await assert.rejects(f.direct(),{status:409}); await assert.rejects(f.planner(),{status:409});
  await f.empty();
});

test('发布计划与自主运营共同保护涨粉记录、投票中的作品和已结票的作品', async t => {
  const f = await fixture(t), binding = {runId:f.id,workId:'3'};
  for (const profile of [{observations:[binding]},{coast:{poll:binding}},{coast:{history:[binding]}}]) {
    await f.service.store.update(s => { s.growth=[profile]; });
    await assert.rejects(f.planner(),{status:409}); await assert.rejects(f.direct(),{status:409});
  }
  await f.empty();
});

test('发布计划无法跨账号、脱离收稿批次、清除声明或换片送审', async t => {
  const f = await fixture(t);
  await f.workspace.update(s => { s.account='其他账号'; });
  await assert.rejects(f.planner(),{status:409});
  for (const change of [{sourceEditionId:''}, {id:'another-id'}, {contentDeclaration:''}, {aiGenerated:false}, {asset:join(f.root,'other.mp4')}]) {
    await f.workspace.update(s => { s.account='测试账号'; s.drafts[0]={...f.draft,...change}; });
    await assert.rejects(f.planner(),{status:409});
  }
  await f.workspace.update(s => { s.drafts[0]=f.draft; });
  await f.service.store.update(s => { s.runs[0].status='uncertain'; });
  await assert.rejects(f.planner(),{status:409});
  await f.service.store.update(s => { s.runs[0].status='accepted'; });
  await writeFile(f.draft.asset,'modified');
  await assert.rejects(f.planner(),{status:409}); await assert.rejects(f.direct(),{status:409});
  await f.empty();
});

test('送审复制期间的换片和账号变化均中止入队并清理本次复制', async t => {
  const f = await fixture(t), original = f.automation.importDraft.bind(f.automation);
  for (const change of [target => writeFile(target,'modified'), () => f.workspace.update(s => { s.account='其他账号'; })]) {
    f.automation.importDraft = (input,version,verify) => original(input,version,async target => {
      await change(target); await verify(target);
    });
    await assert.rejects(f.planner(),{status:409}); await f.empty();
  }
});

test('人工调整文案须从发布计划送审，一次入队后保持待审批且不改变发布设置', async t => {
  const f = await fixture(t);
  assert.equal((await f.service.snapshot()).runs[0].handoffBlocked,'');
  await f.workspace.update(s => { Object.assign(s.drafts[0],{pubTitle:'人工标题',hashtags:'#赛车',status:'可发布'}); });
  assert.match((await f.service.snapshot()).runs[0].handoffBlocked,/发布计划/);
  await assert.rejects(f.direct(),{status:409});
  await f.planner(); await assert.rejects(f.planner(),{status:409});
  const {value:{items,config}} = await f.automation.store.read();
  assert.equal(items.length,1); assert.equal((await readdir(f.folder)).length,1);
  assert.equal(items[0].status,'pending'); assert.equal(items[0].approval,null); assert.equal(items[0].scheduledAt,'');
  assert.equal(items[0].title,'人工标题'); assert.match(items[0].caption,/#赛车/);
  assert.equal(items[0].contentDeclaration,'ai-generated'); assert.equal(config.enabled,false);
});

test('普通历史视频可送审且不依赖自主运营账本，不接受手动标为已发布的稿件', async t => {
  const f = await fixture(t), asset = join(f.root,'camera.mp4');
  await writeFile(asset,'camera');
  f.service.store.read = () => assert.fail('普通草稿无需读取自主运营账本');
  await f.workspace.update(s => { s.drafts=[{id:'camera',asset,title:'本地视频',status:'已发布'}]; });
  await assert.rejects(f.planner(),{status:409});
  await f.workspace.update(s => { delete s.drafts[0].status; });
  await f.planner(); await assert.rejects(f.planner(),{status:409});
  const {value:{items}} = await f.automation.store.read();
  assert.equal(items.length,1); assert.equal(items[0].sourceDraftId,'camera');
});

test('已导入成片按原摘要核对，扫描文件夹模式和本机模式都拒绝被替换的素材', async t => {
  for (const managed of [true,false]) {
    const f = await fixture(t), asset = join(f.root,'original.mp4');
    if (managed) await f.automation.store.update(s => { s.config.folder = ''; });
    const sha256 = createHash('sha256').update('first').digest('hex');
    await f.workspace.update(s => { s.drafts=[{id:'finished',asset,title:'本地视频',localVideo:{sha256}}]; });
    await writeFile(asset,'other');
    await assert.rejects(f.planner(),/成片内容已变化/);
    await f.empty();
    await writeFile(asset,'first');
    await f.planner();
    const {value:{ items:[item] }} = await f.automation.store.read();
    assert.equal(managed ? item.localDraftSha256 : item.expectedDraftSha256,sha256);
    assert.equal(item.status,'pending');
    assert.equal(item.approval,null);
  }
});

test('改名另存的视频保留旧稿来源，已登记的抖音投稿和回收站关联都阻止入队', async t => {
  const f = await fixture(t), asset = join(f.root,'renamed.mp4');
  const sha256 = createHash('sha256').update('newclip').digest('hex');
  await writeFile(asset,'newclip');
  const current = {id:'new',title:'改名后',asset,localVideo:{sha256}};
  const original = {id:'old',asset:'original.mp4',localVideo:{sha256},aiGenerated:true,status:'已发布'};
  await f.workspace.update(s => { s.drafts = [current,original]; });
  await assert.rejects(f.planner(),/相同视频/);
  await f.empty();
  await f.workspace.update(s => { s.trash = [{id:'deleted',collection:'drafts',item:s.drafts.pop()}]; });
  await assert.rejects(f.planner(),/相同视频/);
  await f.empty();
  await f.workspace.update(s => { s.trash[0].item.platform='bilibili'; });
  await f.planner();
  const {value:{items:[copy]}} = await f.automation.store.read();
  assert.equal(copy.contentDeclaration,'ai-generated');
  assert.equal(copy.aiGenerated,true);
  assert.equal(copy.status,'pending');
  assert.equal(copy.approval,null);
  assert.deepEqual((await f.workspace.read()).value.drafts,[current]);
});

test('发布计划保留记录效果入口，已关联草稿不显示送审，已入队转到原队列且不重复请求', async t => {
  const handlers = {}, requests = [], notices = [], pages = [];
  globalThis.document = { addEventListener(event,handler) { handlers[event]=handler; } };
  globalThis.window = { addEventListener() {} };
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  const state = {
    account:'当前账号',drafts:[
      {id:'posted',status:'已发布',asset:'posted.mp4'},
      {id:'linked',asset:'linked.mp4'},
      {id:'local',asset:'local.mp4',updatedAt:'v1'}
    ],metrics:[{draftId:'linked',platformWorkId:'123'}]
  };
  const queue = {ok:true,revision:'queue-v1',items:[{sourceDraftId:'local',status:'uncertain'}]};
  const id = randomUUID();
  t.mock.method(globalThis,'fetch',async (url,options) => {
    requests.push({url,options});
    if (options?.method === 'POST') return { ok:true, json:async () => ({
      ok:true,revision:'queue-v2',result:{added:true,id},items:[{id,status:'pending',sourceDraftId:'local'}]
    })};
    return {ok:true,json:async () => queue};
  });
  const planner = createPublishPlanner({getState:()=>state,notify:message=>notices.push(message),go:page=>pages.push(page)});
  const html = planner.render();
  assert.match(html,/data-plan="track" data-id="posted"/);
  assert.equal(html.match(/data-plan="enqueue"/g)?.length,1);
  assert.match(html,/data-plan="enqueue" data-id="local"/);
  const click = async id => {
    handlers.click({target:{closest:()=>({dataset:{plan:'enqueue',id}})}});
    await new Promise(resolve=>setImmediate(resolve));
  };
  await click('linked'); assert.equal(requests.length,0);
  await click('local'); assert.deepEqual(pages,['automation']); assert.equal(requests.length,1);
  queue.items=[]; await click('local');
  const sent = requests.at(-1);
  assert.equal(sent.url,'/api/automation/import-draft');
  assert.equal(sent.options.headers['If-Match'],'queue-v1');
  assert.deepEqual(JSON.parse(sent.options.body),{draftId:'local',workspaceAccount:'当前账号',updatedAt:'v1'});
  assert.match(notices.at(-1),/尚未投稿/);
  assert.equal(pages.at(-1),'automation?record='+id);
});

test('保存后立即双击送审只写一次，丢失回执后找到原记录，改稿或换账号中断送审', async t => {
  const handlers = {}, requests = [], notices = [], pages = [];
  globalThis.document = { addEventListener(event, handler) { handlers[event] = handler; } };
  globalThis.window = { addEventListener() {} };
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  const state = { account:'当前账号', drafts:[{id:'local', asset:'sample.mp4', updatedAt:'v2'}], metrics:[] };
  const queue = {ok:true, revision:'queue-v1', items:[]};
  let release;
  const savedRevision = () => new Promise(resolve => { release = resolve; });
  const id = randomUUID();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({url,options});
    if (options?.method === 'POST') {
      queue.items=[{id,sourceDraftId:'local',status:'pending'}];
      throw new Error('lost confirmation');
    }
    return {ok:true,json:async()=>queue};
  });
  createPublishPlanner({ getState:()=>state, notify:msg=>notices.push(msg), go:path=>pages.push(path), savedRevision });
  const button = { dataset:{plan:'enqueue',id:'local'}, textContent:'送至待审批' };
  const click = () => handlers.click({target:{closest:()=>button}});
  const ready = async () => { release('saved'); await new Promise(resolve=>setImmediate(resolve)); };
  click(); click();
  assert.equal(requests.length,0);
  assert.ok(button.disabled);
  await ready();
  assert.deepEqual(requests.map(r=>r.options.method||'GET'),['GET','POST','GET']);
  assert.equal(JSON.parse(requests[1].options.body).workspaceRevision, 'saved');
  assert.equal(button.disabled,false);
  assert.match(notices.at(-1),/未重复送审/);
  assert.deepEqual(pages,['automation?record='+id]);
  queue.items=[];
  click(); state.drafts[0].updatedAt='v3'; await ready();
  click(); state.account='另一账号'; await ready();
  assert.match(notices.at(-1),/未送审/);
  assert.equal(requests.length,3);
});
