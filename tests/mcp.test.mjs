import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

test('MCP 商品创建、读取、利润、更新冲突和磁盘保存闭环', async t => {
  const root = fileURLToPath(new URL('../', import.meta.url)), temporaryRoot = join(root, '.codex_tmp');
  await mkdir(temporaryRoot, { recursive: true }); const dir = await mkdtemp(join(temporaryRoot, 'mcp-test-'));
  const child = spawn(process.execPath, ['workbuddy/connector/mcp-server.mjs'], { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, DOUFENG_DATA_DIR: dir } });
  let id = 0; const pending = new Map(); const lines = createInterface({ input: child.stdout });
  lines.on('line', line => { const message = JSON.parse(line); pending.get(message.id)?.(message); pending.delete(message.id); });
  t.after(async () => {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) { const closed = once(child, 'exit'); child.kill(); await closed; }
    assert.ok(resolve(dir).startsWith(resolve(temporaryRoot) + sep)); await rm(dir, { recursive: true, force: true });
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id; const timer = setTimeout(() => { pending.delete(requestId); reject(new Error('MCP 响应超时')); }, 5000);
    pending.set(requestId, result => { clearTimeout(timer); resolve(result); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
  });
  const call = (name, args) => rpc('tools/call', { name, arguments: args });
  const value = response => { assert.equal(response.error, undefined); return JSON.parse(response.result.content[0].text); };
  assert.ok((await rpc('initialize', { protocolVersion: '2024-11-05' })).result.serverInfo);
  assert.ok((await rpc('tools/list')).result.tools.some(tool => tool.name === 'shop_product_save'));
  await t.test('视频项目保留 AI 标识，更新请求不能写入制作回执或移除声明', async () => {
    const created = value(await call('video_project_save',{ project:{
      title:'双猫', asset:'cats.mp4', status:'completed', aiGenerated:true,
      shots:[{ seconds:8, action:'抬爪', startState:'坐下', endState:'举爪' }]
    }}));
    assert.equal(created.generationReceipt,undefined);
    assert.equal(created.contentDeclaration,'ai-generated');
    for (const fields of [{generationReceipt:{}},{motionVerification:{}},{aiGenerated:'false'}])
      assert.ok((await call('video_project_save',{project:{id:created.id,...fields},expectedUpdatedAt:created.updatedAt})).error);
    const edited = value(await call('video_project_save',{ project:{
      id:created.id, title:'双猫击掌', aiGenerated:false, contentDeclaration:''
    },expectedUpdatedAt:created.updatedAt }));
    assert.deepEqual(edited.shots,created.shots);
    const revised = value(await call('video_project_save',{project:{id:created.id,shots:[{
      id:created.shots[0].id, seconds:9, action:'举爪击掌'
    }]},expectedUpdatedAt:edited.updatedAt}));
    assert.equal(revised.shots[0].endState,'举爪');
    assert.equal(revised.shots[0].action,'举爪击掌');
    assert.equal(revised.shots[0].reviewStatus,'pending');
    const draft = value(await call('draft_add',{title:'AI 短片', format:'视频', aiGenerated:true}));
    assert.equal(draft.contentDeclaration,'ai-generated');
    assert.equal(edited.title,'双猫击掌');
    assert.equal(edited.aiGenerated,true);
    assert.equal(edited.motionVerification,undefined);
    assert.equal(edited.contentDeclaration,'ai-generated');
  });
  await t.test('指标只保存实测数值，补录时间按北京时间跨日，无效数据不写入记录', async () => {
    const item = value(await call('metric_add', { title: '补录效果测试', likes: 0, followers: 1, retention: 0.25,
      observedAt: '2026-10-20T17:00:00Z', platform: 'bilibili' }));
    assert.equal(item.likes, 0);
    assert.equal(item.retention, 0.25);
    assert.equal(item.date, '2026-10-21');
    assert.equal(item.source, 'workbuddy');
    assert.equal(item.platform, 'bilibili');
    assert.ok(!Object.hasOwn(item, 'plays'));
    const get = collection => call('workspace_get', { collection }).then(value);
    const summary = (await get('records')).find(row => row.metricId === item.id);
    assert.match(summary.summary, /播放 —，完播率 —，点赞 0，评论 —/);
    for (const patch of [{ title: '  ' }, { plays: -2 }, { likes: 1.5 }, { completion: 101 }, { observedAt: '2026-13-02' },
      { draftId: 'missing' }, { source: 'douyin-tracking' }])
      assert.ok((await call('metric_add', { title: '不应入库', ...patch })).error);
    assert.deepEqual(await get('metrics'), [item]);
  });

  await t.test('回采创建重复请求只保存一个编号，非法日期和账号信息不入库', async () => {
    const job = { requestId: '3d86c9d2-46b0-446b-9110-92384e412015', label: 'MCP 本地回采测试',
      url: 'https://www.douyin.com/video/12345', extractor: 'currentVideo', nextRunAt: '2030-01-01T09:00:00+08:00' };
    const saved = value(await call('job_create', job));
    assert.equal(saved.nextRunAt, '2030-01-01T01:00:00.000Z');
    assert.deepEqual(value(await call('job_create', job)), saved);
    for (const patch of [{ nextRunAt: '2030-02-29T09:00Z' }, { url: 'https://account@www.douyin.com/' }, { repeat: 'weekly' }])
      assert.ok((await call('job_create', { ...job, ...patch })).error);
    assert.deepEqual(value(await call('job_list', {})), [saved]);
  });
  const created = value(await call('shop_product_save', { product: { title: 'MCP 测试杯', price: 100, cost: 30, shipping: 10, feeRate: 5, documents: { analysis: '验证报告' } } }));
  assert.equal(value(await call('workspace_get', { collection: 'products' }))[0].id, created.id);
  assert.equal(value(await call('shop_product_brief', { id: created.id })).estimate.profit, 55);
  const updated = value(await call('shop_product_save', { product: { id: created.id, title: 'MCP 更新杯', cost: 35 }, expectedUpdatedAt: created.updatedAt }));
  assert.equal(updated.documents.analysis, '验证报告');
  assert.ok((await call('shop_product_save', { product: { id: created.id, title: '过期覆盖' }, expectedUpdatedAt: '2000-01-01T00:00:00.000Z' })).error);
  assert.ok((await call('shop_product_save', { product: { title: '非法费用', cost: -1 } })).error);
  const state = JSON.parse(await readFile(join(dir, 'workbench.json'), 'utf8'));
  assert.equal(state.products.length, 1); assert.equal(state.products[0].title, 'MCP 更新杯');
});
