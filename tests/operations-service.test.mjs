import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OperationsService } from '../server/operations-service.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';

const items = [{ id: 'source-1', title: '实际来源标题', url: 'https://www.ithome.com/0/1.htm', publishedAt: '2026-10-23T07:00:00Z', sourceName: 'IT之家', sourceUrl: 'https://www.ithome.com/rss/' }];
const draft = { id: 'draft-1', platform: 'douyin', format: '视频', asset: 'D:\\fixtures\\verified.mp4', title: '成片', caption: '来源摘要', hashtags: '#资讯' };
async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'operations-service-'));
  const calls = [], workspace = { read: async () => ({ value: { drafts: [draft], products: [] } }), update: async () => {} };
  const content = { validate: (_, input) => input, sources: async () => ({ sources: [], warnings: [] }), handlers: () => ({ capture: { readOnly: true, validate: input => input, execute: async input => ({ status: 'completed', output: input }) } }),
    run: async (kind, input) => { calls.push({ stage: kind, input }); return kind === 'research' ? { status: 'completed', output: { ids: ['research-1'], articles: items } } : { status: 'completed', output: { ids: ['idea-1'] } }; } };
  const media = { handlers: () => Object.fromEntries(['news', 'product'].map(kind => [`media.${kind}`, { readOnly: true, validate: input => input, execute: async input => { calls.push({ stage: 'media', input }); return { status: 'completed', output: { draftId: draft.id, artifact: draft.asset } }; } }])) };
  const automation = { publisher: {}, snapshot: async () => ({ revision: 'queue-revision' }), importDraft: async (input, revision) => { calls.push({ stage: 'queue', input, revision }); return { added: true, id: 'queue-1', status: 'pending' }; } };
  const dailyProduction = { store: { read: async () => ({ value: { config: { browserId: 'current-browser', accountId: '138528608' } } }) } };
  const bilibili = { handlers: () => ({}), snapshot: async () => ({ items: [] }) };
  const service = new OperationsService(directory, { workspace, content, media, automation, dailyProduction, bilibili, ...overrides });
  t.after(async () => { await service.stop(); await rm(directory, { recursive: true, force: true }); });
  return { service, calls, content, media, workspace, automation };
}

test('已接管的旧回采计划在调用浏览器前再核对一次，不依赖上一轮同步结果', async t => {
  for (const variant of ['valid', 'deleted', 'disabled', 'other-task', 'source', 'time', 'account', 'browser', 'unreadable']) await t.test(variant, async sub => {
    const dir = await mkdtemp(join(tmpdir(), 'operation-preflight-'));
    sub.after(() => rm(dir, { recursive: true, force: true }));
    const store = new JsonStore(join(dir, 'jobs.json'), []);
    const { service } = await fixture(sub, { jobsStore: store });
    const spec = { id: 'one', label: '旧回采计划', url: 'https://www.douyin.com/video/12345',
      repeat: 'once', extractor: 'currentVideo', nextRunAt: new Date(Date.now() - 1000).toISOString(), enabled: true };
    await store.update(rows => rows.push(spec));
    await service.runner.initialize();
    await service.legacy.sync();
    const handler = service.runner.handlers.get('content.capture');
    const execute = handler.execute;
    let reached = false;
    handler.execute = async (...args) => {
      const result = await execute(...args);
      reached = true;
      return result;
    };
    await store.update(rows => {
      if (variant === 'deleted') rows.length = 0;
      if (variant === 'disabled') rows[0].enabled = false;
      if (variant === 'other-task') rows[0].taskId = 'a-different-task';
      if (variant === 'time') rows[0].nextRunAt = new Date(Date.now() + 60000).toISOString();
      if (variant === 'source') rows[0].url = 'https://www.douyin.com/video/54321';
    });
    if (variant === 'account' || variant === 'browser') {
      const binding = await service.binding();
      binding[variant + 'Id'] = 'other';
      service.binding = async () => binding;
    }
    if (variant === 'unreadable') store.read = async () => { throw new Error('offline'); };
    const run = await service.runner.tick();
    assert.equal(reached, variant === 'valid');
    assert.equal(run.status, variant === 'valid' ? 'completed' : 'requires_action');
    if (variant !== 'valid') assert.match(run.error, /未打开浏览器/);
    assert.equal(await service.runner.tick(), null);
  });
});

test('同时启动共享一次设置读取，停止后旧读取不能重新启动执行器', async t => {
  const { service } = await fixture(t);
  let reads = 0, starts = 0, release;
  const waitForSettings = new Promise(done => { release = done; });
  service.settings.read = () => { reads++; return waitForSettings; };
  service.runner.start = async () => { starts++; };
  const first = service.start(), second = service.start();
  await service.stop();
  release({ value: { wanDepsDir: 'outdated' } });
  await Promise.all([first, second]);
  assert.equal(reads, 1);
  assert.equal(starts, 0);
  assert.notEqual(service.media.depsDir, 'outdated');
  assert.equal(service.runner.timer, null);
});

test('旧任务桥接停止出错时仍释放执行器，重复停止只收尾一次', async t => {
  const { service } = await fixture(t);
  let stops = 0;
  const stop = service.runner.stop.bind(service.runner);
  service.runner.stop = async () => { stops++; return stop(); };
  service.legacy = { stop: async () => { throw new Error('模拟桥接失败'); } };
  try {
    await Promise.all([assert.rejects(service.stop(), /模拟桥接失败/), assert.rejects(service.stop(), /模拟桥接失败/)]);
    assert.equal(stops, 1);
  } finally { service.legacy = null; }
});

test('资讯生产按真实来源→选题→制作→待审批顺序执行，绝不声明已发布', async t => {
  const { service, calls } = await fixture(t), handler = service.workflowHandler('news');
  const input = handler.validate({ feedUrl: 'https://www.ithome.com/rss/', enqueue: true });
  const result = await handler.execute(input, {});
  assert.deepEqual(calls.map(call => call.stage), ['research', 'ideas', 'media', 'queue']);
  assert.deepEqual(calls[2].input.items, items); assert.equal(calls[3].revision, 'queue-revision');
  assert.equal(calls[3].input.asset, draft.asset); assert.equal(result.output.publicationSubmitted, false);
  assert.deepEqual(result.output.researchIds, ['research-1']); assert.equal(result.output.queue.status, 'pending');
});

test('自动流程沿用本地素材校验、文件名和声明，送审前检查草稿、工作区、取消和投稿状态',async t=>{
  const {service,workspace,automation,media}=await fixture(t);
  const hash='a'.repeat(64),account='工作区';
  const original={...draft,hashtags:'',topics:'#不应恢复',sourceVideoId:'media',sourceMediaTaskId:'task',
    localVideo:{path:draft.asset,fileName:'本地原文件.mp4',sha256:hash},aiGenerated:true,contentDeclaration:'ai-generated'};
  const generated={status:'completed',output:{asset:draft.asset,draftId:draft.id,videoId:'media',media:{sha256:hash,decoded:true}}};
  let state, mutate, controller, queued=0;
  workspace.read=async()=>({value:structuredClone(state)});
  media.handlers=()=>({'media.product':{execute:async (_input,context)=>{
    assert.equal(context.workspaceAccount,account);
    return generated;
  }}});
  automation.importDraft=async (input,revision,verify)=>{
    assert.equal(input.expectedDraftSha256,hash);
    assert.equal(input.originalFileName,original.localVideo.fileName);
    assert.equal(input.aiGenerated,true);
    assert.equal(input.contentDeclaration,'ai-generated');
    assert.equal(input.tags,'');
    assert.equal(revision,'queue-revision');
    mutate?.();
    await verify();
    queued++;
    return {status:'pending'};
  };
  const handler=service.workflowHandler('product');
  const run=()=>{
    controller=new AbortController();
    return handler.execute(handler.validate({productId:'one',enqueue:true}),{task:{id:'task'},signal:controller.signal});
  };
  const fresh=()=>({account,drafts:[structuredClone(original)],metrics:[]});
  for (mutate of [
    ()=>{state.account='另一个工作区';},
    ()=>{state.drafts[0].title='不同标题';},
    ()=>{state.drafts[0].status='已发布';},
    ()=>{state.drafts.push(structuredClone(original));},
    ()=>{state.metrics.push({draftId:draft.id,platformWorkId:'已关联'});},
    ()=>controller.abort()
  ]) {
    state=fresh();
    await assert.rejects(run(),/变化|取消/);
  }
  mutate=null;
  for (const changed of [{sourceMediaTaskId:'other'},{asset:'other.mp4'},{status:'uncertain'},
    {sourceProductionId:'x'},{localVideo:{...original.localVideo,sha256:'b'.repeat(64)}}]) {
    state=fresh(); Object.assign(state.drafts[0],changed);
    await assert.rejects(run(),{status:409});
  }
  assert.equal(queued,0);
  state=fresh();
  const result=await run();
  assert.equal(result.output.publicationSubmitted,false);
  assert.equal(queued,1);
});

test('来源失败或没有文章时停止，不继续制作或入队', async t => {
  const { service, calls, content } = await fixture(t);
  content.run = async () => ({ status: 'requires_action', output: { reason: 'RSS 不可用' } });
  const handler = service.workflowHandler('news'); let result = await handler.execute(handler.validate({ enqueue: true }), {});
  assert.equal(result.status, 'requires_action'); assert.equal(calls.length, 0);
  content.run = async () => ({ status: 'completed', output: { ids: [], articles: [] } });
  result = await handler.execute(handler.validate({ enqueue: true }), {}); assert.equal(result.status, 'requires_action'); assert.equal(calls.length, 0);
});

test('制作 requires_action 不入队；生成错误平台草稿也不能进入抖音队列', async t => {
  const { service, calls, media, workspace } = await fixture(t);
  const handler = service.workflowHandler('news'), input = handler.validate({ enqueue: true });
  media.handlers = () => ({ 'media.news': { execute: async () => ({ status: 'requires_action', output: { reason: '编码器未配置' } }) } });
  assert.equal((await handler.execute(input, {})).status, 'requires_action'); assert.ok(!calls.some(call => call.stage === 'queue'));
  media.handlers = () => ({ 'media.news': { execute: async () => ({ status: 'completed', output: { draftId: draft.id } }) } });
  workspace.read = async () => ({ value: { drafts: [{ ...draft, platform: 'bilibili' }], products: [] } });
  await assert.rejects(handler.execute(input, {}), /只支持抖音视频/); assert.ok(!calls.some(call => call.stage === 'queue'));
});

test('B站只生成对应草稿，入队参数直接拒绝；商品流程不冒充采集新闻', async t => {
  const { service, calls } = await fixture(t), news = service.workflowHandler('news'), product = service.workflowHandler('product');
  assert.throws(() => news.validate({ platform: 'bilibili', enqueue: true }), /B站草稿不能加入/);
  const result = await product.execute(product.validate({ productId: 'product-1', platform: 'bilibili' }), {});
  assert.deepEqual(calls.map(call => call.stage), ['media']); assert.equal(calls[0].input.platform, 'bilibili'); assert.equal(result.output.publicationSubmitted, false);
});

test('取消发生在成片后不再入队；content.capture 自动注入当前账号绑定', async t => {
  const { service, calls } = await fixture(t), handler = service.workflowHandler('news'), controller = new AbortController(); controller.abort();
  await assert.rejects(handler.execute(handler.validate({ enqueue: true }), { signal: controller.signal }), /已取消/); assert.ok(!calls.some(call => call.stage === 'queue'));
  const capture = service.runner.handler('content.capture'); const result = await capture.execute({ url: 'https://www.douyin.com/video/123' }, {});
  assert.equal(result.output.browserId, 'current-browser'); assert.equal(result.output.accountId, '138528608');
});
