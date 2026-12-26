// Exercises resumable input on an isolated local server. No external tabs or actual accounts.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { start, stop } from '../tests/workbench-http.fixture.mjs';

const temp = resolve(fileURLToPath(new URL('../.codex_tmp/', import.meta.url)));
await mkdir(temp, { recursive:true });
const dir = await mkdtemp(join(temp, 'workspace-ui-'));
const evidence = process.env.DOUFENG_TEST_EVIDENCE_DIR;
const shopMode = process.argv.includes('--shop');
const syncMode = process.argv.includes('--sync');
const historyMode = process.argv.includes('--history');
const productionMode = process.argv.includes('--production');
const deskMode = process.argv.includes('--desk');
const writes = [], errors = [];
let browser, page, app;
const A = '本地账号 A', B = '本地账号 B';
const work = (account, extra = {}) => normalizeState({ account, audience:account + ' 受众',
  pillars:'萌宠视频', persona:'口语', drafts:[
    { id:'one', pubTitle:account + ' 猫咪一号', publishedAt:'2026-09-15T12:00:00' },
    { id:'two', title:'第二条', scheduledAt:'2026-10-15T00:00:00' },
    { id:'three', title:'第三条' }
  ], ...extra });
async function screenshot(name) {
  if (!evidence) return;
  await mkdir(evidence, {recursive:true});
  await page.screenshot({ path:join(evidence, name + '.png'), animations:'disabled' });
}
async function replaceWorkspace(state) {
  const res = await page.request.get(app.base + '/api/state');
  const { revision } = await res.json();
  const response = await page.request.put(app.base + '/api/state',{ headers:{'If-Match':revision}, data:state });
  assert.equal(response.status(), 200, await response.text());
  await page.reload({ waitUntil:'domcontentloaded' });
  await page.locator(shopMode ? '#view:not([inert]) #shop-results' : '#view:not([inert]) form').first().waitFor({state:'attached'});
}

async function verifyDesk(service) {
  const { TaskRunner } = await import('../server/task-runner.mjs');
  const runner = new TaskRunner(dir);
  const home = page.locator('.pulse-home');
  const fold = home.locator('[data-day-inbox]');
  await fold.waitFor({ state:'attached' });
  assert.equal(await home.locator('.pulse-partial').count(), 0);
  await fold.locator('summary').click();
  const bucket = fold.locator('[data-bucket="blocked"]');
  await bucket.click();
  await bucket.focus();
  const record = 'desk-recovery';
  const receipt = fold.locator('[data-go="operations"][data-record="' + record + '"]');
  const unknown = fold.locator('.pulse-attention[data-go="production"][data-record="desk-preview"]');
  const tick = async () => {
    const next = page.waitForResponse(res => res.url() === app.base + '/api/autopilot/home');
    await page.clock.fastForward(61000);
    const response = await next;
    assert.equal(response.status(), 200);
    const headers = response.request().headers();
    assert.match(headers['x-doufeng-desk-daily'] || '', /^[a-f0-9]{64}$/);
    assert.match(headers['x-doufeng-desk-tasks'] || '', /^[a-f0-9]{64}$/);
    return response.json();
  };
  const initial = await tick();
  assert.equal(initial.schedules, undefined);
  assert.equal(await receipt.count(), 0);
  await runner.store.update(data => {
    data.tasks.push({ id:record, name:'待核实的下载', kind:'media.wan', enabled:false, status:'unknown',
      input:{ path:'private-desk-output' }, schedule:{ type:'once' } });
  });
  const updated = await tick();
  assert.equal(updated.schedules?.operations?.tasks[0].id, record);
  assert.equal(updated.schedules.production, undefined);
  assert.doesNotMatch(JSON.stringify(updated), /private-desk-output/);
  await receipt.waitFor({ state:'visible' });
  assert.equal(await bucket.getAttribute('aria-pressed'), 'true');
  assert.equal(await bucket.evaluate(el => el === document.activeElement), true);
  await service.store.update(data => {
    data.runs.push({ id:'desk-preview', title:'有旧投稿记录的预览', trigger:'preview', status:'preview',
      startedAt:initial.scheduler.today+'T12:00:00+08:00', evidence:{ path:'private-desk-output' } });
  });
  const production = await tick();
  assert.equal(production.schedules?.production?.runs[0].previewDeliveryEvidence, true);
  assert.equal(production.schedules.operations, undefined);
  assert.doesNotMatch(JSON.stringify(production), /private-desk-output/);
  await unknown.waitFor({ state:'visible' });
  assert.match(await unknown.innerText(), /预览与投稿标记冲突/);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height:842 });
    await receipt.scrollIntoViewIfNeeded();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), '首页横向溢出 ' + width);
    await screenshot('desk-' + width);
  }
  const instant = await page.evaluate(()=>new Date().toISOString());
  await service.store.update(data => {
    for (let i=0;i<27;i++) data.runs.push({ id:'unresolved-' + String(i).padStart(2,'0'), title:'待确认 ' + i, trigger:'preview',
      status:'preview', startedAt:instant, evidence:{ path:'private-desk-output' } });
  });
  await tick();
  const expand=fold.locator('[data-expand]');
  await expand.click();
  const reviews=fold.locator('.pulse-attention'), slots=fold.locator('.pulse-agenda-row');
  const jump=section=>fold.locator('[data-pulse-jump="'+section+'"]');
  assert.equal(await reviews.count(),12);
  assert.equal(await slots.count(),12);
  await fold.locator('[data-pulse-page="2"][data-pulse-target="review"]').click();
  assert.equal(await jump('review').inputValue(),'2');
  assert.equal(await jump('agenda').inputValue(),'1');
  await jump('agenda').selectOption('3');
  assert.equal(await slots.count(),4);
  assert.equal(await jump('review').inputValue(),'2');
  assert.equal(await slots.first().evaluate(el=>el===document.activeElement),true);
  await runner.store.update(data=> { data.tasks[0].name='待核实的下载 · 已更新'; });
  await tick();
  assert.equal(await jump('review').inputValue(),'2');
  assert.equal(await jump('agenda').inputValue(),'3');
  await jump('review').selectOption('3');
  assert.ok(await reviews.count()>0 && await reviews.count()<12);
  await page.setViewportSize({ width:360, height:780 });
  for(const target of ['review','agenda']){
    await jump(target).scrollIntoViewIfNeeded();
    assert.ok(await jump(target).evaluate(el=>{
      const rect=el.closest('nav').getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth + 1;
    }));
    await screenshot('desk-pages-'+target);
  }
  await fold.locator('[data-day-index="1"]').click();
  assert.equal(await slots.count(),0);
  await fold.locator('[data-day-index="0"]').click();
  assert.equal(await jump('agenda').inputValue(),'1');
  await expand.click();
  assert.equal(await reviews.count(),4);
  await receipt.waitFor({state:'visible'});
  assert.match(await receipt.innerText(),/已更新/);
  await receipt.click();
  await page.locator('article.df-located').filter({ hasText:'待核实的下载' }).waitFor({ state:'visible' });
  assert.equal(writes.length,0);
  console.log('PASS · 首页自动感知两个独立排期来源，空闲不返回回执，保留筛选与焦点并定位原任务。');
}

async function seedProduction() {
  const service = new (await import('../server/daily-production.mjs')).DailyProduction(dir);
  await service.store.update(state => {
    state.runs = Array.from({ length: 1253 }, (_, n) => {
      const startedAt = new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
      const preview = n % 4 === 0;
      return {
        id: 'local-' + n, startedAt, day: startedAt.slice(0, 10), title: '橘猫故事 ' + String(n).padStart(4, '0'),
        previewOnly: preview, trigger: preview ? 'preview' : 'scheduler', productionMode: n % 3 ? 'cards' : 'ai-pet',
        sourceMode: n % 2 ? 'news' : 'products', binding: { accountId: 'test-account' },
        status: preview ? 'preview' : n === 7 ? 'uncertain' : 'failed', message: n === 0 ? '<img onerror="throw 1">' : '模拟执行记录',
        sha256: 'a'.repeat(64), videoId: 'preview-' + n,
        ...(n === 7 ? { platformTrackingRef: 'daily:local-7' } : {}),
        ...(n === 0 ? { archiveRecoveredAt: startedAt, generationReceipt: { proof: 'only-in-full-export' } } : {})
      };
    });
  });
  return service;
}

async function verifyPreviewControls(service) {
  const root = page.locator('#daily-records');
  const inspect = root.locator('[data-daily="inspect-resume"]');
  const dialog = page.locator('dialog[open]');
  const action = id => page.locator('[data-daily="' + id + '"]');
  const id = 'orphan:preview';
  const { revision } = await service.store.update(data => {
    data.runs.push({ id, title:'模拟未取回的预览', previewOnly:true, trigger:'preview', status:'failed', productionMode:'ai-pet',
      generationState:'uncertain', startedAt:'2026-01-01T00:00:00Z', finishedAt:'2026-01-01T00:01:00Z' });
  });
  await action('refresh').click();
  await action('clear-records').click();
  await inspect.waitFor();
  const resumeKey = 'f'.repeat(64);
  let reads = 0, posts = 0, mode = 'blocked', release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(app.base + '/api/daily-production/preview-resume-state**', async route => {
    const request = route.request();
    ++reads;
    assert.equal(request.method(), 'GET');
    assert.equal(request.headers()['x-doufeng-daily-view'], 'panel');
    assert.equal(new URL(request.url()).searchParams.get('id'), id);
    return route.fulfill({ json: { id, revision:mode === 'stale' ? 'old' : revision, message:'原任务终态不明', completedShots:2, remainingShots:2,
      status:mode, operation:'recover', retryNotBefore:'2026-10-27T01:00:00Z', canResume:mode === 'ready', resumeKey } });
  });
  await page.route(app.base + '/api/daily-production/resume-generation', async route => {
    ++posts;
    const request = route.request();
    assert.deepEqual(request.postDataJSON(), {id,confirmed:true,resumeKey});
    assert.equal(request.headers()['if-match'], revision);
    await gate;
    return route.abort('failed');
  });
  for (const [status, expected] of [['blocked','原任务终态不明'], ['stale','已更新'], ['quota_wait','免费额度尚未恢复'], ['ready','取回第 3 段']]) {
    mode = status;
    await inspect.click();
    await dialog.getByText(expected, {exact:false}).waitFor();
    if (status !== 'ready') assert.equal(await dialog.locator('form').count(),0);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state:'detached' });
    assert.equal(posts, 0);
  }
  await inspect.click();
  const form = dialog.locator('form');
  await form.dispatchEvent('submit');
  assert.equal(posts,0);
  await form.locator('input[name="confirmed"]').check();
  const dispatched = page.waitForRequest(req => req.url() === app.base + '/api/daily-production/resume-generation');
  await form.locator('button').click();
  await dispatched;
  await page.keyboard.press('Escape');
  assert.equal(await dialog.count(),1);
  await form.dispatchEvent('submit');
  release();
  await dialog.getByText(/不要重复提交/).waitFor();
  assert.ok(await form.locator('button').isDisabled());
  await form.dispatchEvent('submit');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state:'detached' });
  assert.equal(reads,5); assert.equal(posts,1);
  assert.equal((await service.store.read()).revision, revision);
  const folder = join(dir, 'jimeng-workflow');
  await mkdir(folder, {recursive:true});
  await writeFile(join(folder,'index.json'),JSON.stringify({version:1,activeRunId:id}));
  await action('refresh').click();
  await action('jump-jimeng').waitFor();
  assert.equal(await inspect.count(),0);
  assert.equal(await root.locator('[data-daily="resolve-generation"]').count(),0);
  await action('jump-jimeng').click();
  assert.equal(await action('jimeng-status').evaluate(el => document.activeElement === el),true);
  assert.equal(posts,1);
  console.log('PASS · 断点检查、额度等待、关闭、过期确认、重复提交和即梦归属。唯一一次模拟提交已在浏览器内拦截，未发往服务。');
}

async function verifyProduction(service) {
  const root = page.locator('#daily-records');
  const search = root.locator('#daily-query');
  const rows = root.locator('article.automation-item');
  const jump = root.locator('#daily-jump');
  const action = id => page.locator('[data-daily="' + id + '"]');
  const first = root.locator('article.df-located');
  await first.getByText('橘猫故事 0000', { exact: true }).waitFor();
  assert.equal(await jump.inputValue(), '105');
  assert.equal(await rows.count(), 5);
  assert.equal(await first.locator('img').count(), 0);
  const receipt = first.locator('[data-daily-detail="receipt-local-0"]');
  await receipt.locator('summary').click();
  assert.match(await receipt.innerText(), /恢复归档/);
  await action('refresh').click();
  await page.waitForFunction(() => !document.querySelector('[data-daily="refresh"]').disabled);
  assert.equal(await receipt.getAttribute('open'), '');
  await action('previous').click();
  assert.equal(await jump.inputValue(), '104');
  await action('next').click();
  assert.equal(await jump.inputValue(), '105');
  await jump.fill('1'); await jump.press('Enter');
  assert.equal(await jump.evaluate(el => el === document.activeElement), true);
  await rows.first().getByText('橘猫故事 1252', { exact: true }).waitFor();
  await search.fill('橘猫故事 0007');
  assert.equal(await rows.count(), 1);
  assert.equal(await search.evaluate(el => document.activeElement === el), true);
  await root.locator('#daily-trigger').selectOption('preview');
  assert.equal(await rows.count(), 0);
  await action('review-records').click();
  assert.equal(await rows.count(), 1);
  assert.match(await rows.first().innerText(), /待核实/);
  await rows.first().locator('[data-daily="reconcile"]').click();
  const reconciliation = page.locator('dialog[open]');
  assert.match(await reconciliation.innerText(), /test-account.*[\s\S]*已关联平台作品/);
  assert.ok(await reconciliation.locator('option[value="not-published"]').isDisabled());
  assert.equal(await reconciliation.locator('option[value="published"]').isDisabled(), false);
  await reconciliation.locator('#daily-result').selectOption('published');
  assert.equal(await reconciliation.locator('#daily-url').isDisabled(), false);
  await reconciliation.locator('[data-dialog-close]').click();
  await action('clear-records').click();
  await root.locator('#daily-trigger').selectOption('scheduler');
  await root.locator('#daily-source-filter').selectOption('pet');
  assert.equal(await rows.count(), 12);
  assert.equal(await rows.filter({ hasText: '定时触发' }).count(), 12);
  assert.equal(await rows.filter({ hasText: '仅预览' }).count(), 0);
  const timeInput = page.locator('#daily-start-time');
  await timeInput.fill('07:45');
  await service.store.update(data => { data.config.startTime = '09:15'; });
  const full = page.waitForResponse(response => response.url() === app.base + '/api/daily-production');
  await action('refresh').click();
  const listing = await (await full).json();
  assert.equal(listing.runs.length, 1253);
  assert.equal(JSON.stringify(listing).includes('only-in-full-export'), false);
  await page.locator('.daily-conflict').waitFor();
  assert.equal(await timeInput.inputValue(), '07:45');
  assert.ok(await action('schedule').isDisabled());
  await page.locator('.daily-conflict summary').click();
  assert.match(await page.locator('.daily-conflict').innerText(), /09:15/);
  const values = page.locator('.daily-change dd');
  assert.deepEqual(await values.allTextContents(), ['09:15', '07:45']);
  await timeInput.fill('07:48');
  assert.equal(await timeInput.evaluate(el => el === document.activeElement), true);
  assert.deepEqual(await values.allTextContents(), ['09:15', '07:48']);
  assert.ok(await page.locator('.daily-conflict details').evaluate(el => el.open));
  await timeInput.fill('07:45');
  for (const width of [1240, 390, 320]) {
    await page.setViewportSize({ width, height: 880 });
    await root.evaluate(el => el.scrollIntoView({ block: 'start' }));
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const overflow = await page.evaluate(() => {
      const view = document.documentElement;
      const elements = [...document.querySelectorAll('#daily-production-root :is(.field,.daily-section,.daily-range,.daily-pages,.daily-conflict,.daily-search,.daily-receipt,.automation-item)')];
      return [view, ...elements].filter(el => el.scrollWidth > el.clientWidth + 2)
        .slice(0, 5).map(el => [el.id || el.className, el.scrollWidth, el.clientWidth]);
    });
    await screenshot('production-' + width);
    await page.locator('.daily-conflict').evaluate(el => el.scrollIntoView({ block: 'center' }));
    await screenshot('production-conflict-' + width);
    assert.deepEqual(overflow, [], '检查宽度 ' + width + ' ' + JSON.stringify(overflow));
  }
  const [file] = await Promise.all([page.waitForEvent('download'), action('export').click()]);
  const report = JSON.parse(await readFile(await file.path(), 'utf8'));
  assert.equal(report.panelRevision, undefined);
  assert.equal(report.revision, listing.revision);
  assert.equal(report.runs.length, 1253);
  assert.equal(report.runs[0].generationReceipt.proof, 'only-in-full-export');
  assert.equal(report.config.startTime, '09:15');
  assert.equal(await timeInput.inputValue(), '07:45');
  await action('keep-draft').click();
  assert.equal(await timeInput.inputValue(), '07:45');
  assert.equal(await action('schedule').isDisabled(), false);
  assert.equal((await service.store.read()).value.config.startTime, '09:15');
  assert.equal(writes.length, 0);
  console.log('PASS · 1253 条生产记录定位、搜索、定时与预览区分、翻页、完整导出、跨窗口冲突和三种宽度均已验证，未调用生产写接口。');
  await timeInput.fill('09:15');
  assert.ok(await action('schedule').isDisabled());
  assert.ok(await page.locator('[data-unsaved-settings]').isHidden());
  await verifyPreviewControls(service);
}

async function verifyHistory() {
  const rows = Array.from({length: 1250}, (_, i) => ({
    id: 'id:' + i, mTitle: '橘猫 ' + i, reflection: i === 1249 ? '<img src="x" onerror="throw 1">' : '',
    collectedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    plays: i, likes: i % 5, mComments: 0, shares: 0, ...(i % 2 ? {
      source: 'bilibili-tracking', coins: 1, platformWorkId: 'BV' + i,
      metricObservedAt: { plays: '2026-01-01T22:00:00+08:00' }
    } : { source: 'manual', platform: 'douyin' })
  }));
  const latest = page.locator('#metric-latest');
  const root = page.locator('#metric-history');
  const title = page.locator('#metrics-form [name=mTitle]');
  const items = root.locator('.mh-item');
  const search = root.locator('[data-history-search]');
  const source = root.locator('[data-history-source]');
  const platform = root.locator('[data-history-platform]');
  const range = root.locator('[data-history-range]');
  await replaceWorkspace(work(A, { metrics: [...rows,
    { id: 'old', mTitle: '补录', plays: 29292, source: 'workbuddy', collectedAt: '2025-12-15T07:00:00Z', createdAt: '2026-01-29T01:00:00Z' }
  ] }));
  await latest.getByText('橘猫 1249',{exact:true}).waitFor();
  assert.equal(await items.count(),12);
  assert.match(await range.textContent(), /1251/);
  await title.fill('未保存的复盘稿');
  await platform.selectOption({label:'B站'});
  assert.match(await range.textContent(), /625/);
  await source.selectOption('manual');
  assert.equal(await items.count(),0);
  assert.equal(await root.locator('[data-history-export]').isDisabled(),true);
  await source.selectOption('bilibili-tracking');
  await search.fill('bv12');
  const count = rows.filter(row => row.platformWorkId?.startsWith('BV12')).length;
  assert.ok((await range.textContent()).includes(String(count)));
  await items.first().locator('summary').click();
  assert.equal(await items.first().locator('img').count(),0);
  assert.match(await items.first().innerText(), /2026-01-01 22:00/);
  for (const width of [1240,390,320]) {
    await page.setViewportSize({width,height:830});
    await root.evaluate(el=>el.scrollIntoView({block:'start'}));
    await screenshot('metrics-' + width);
    const overflow = await root.evaluate(el => [el, ...el.querySelectorAll('.mh-item, .mh-figures, .mh-filters, .mh-reflection, .mh-detail, .mh-pages')]
      .filter(node => node.scrollWidth > node.clientWidth + 1).map(node=>node.className));
    assert.deepEqual(overflow, [], '历史列表在 ' + width + 'px 溢出');
    assert.equal(await root.evaluate(el=>el.getBoundingClientRect().right <= window.innerWidth+1),true);
  }
  await page.setViewportSize({width:1280,height:840});
  // Simulate a new locally archived observation behind the read-only sync
  // button while a form, a filter and an expanded detail are in use.
  const saved = await page.request.get(app.base + '/api/state');
  const { revision, state } = await saved.json();
  state.metrics.push({id:'newer',source:'douyin-tracking',mTitle:'同账号新增',collectedAt:'2026-01-03T01:00:00Z', plays:0});
  const put = await page.request.put(app.base + '/api/state', { headers:{'If-Match':revision}, data:state });
  assert.equal(put.status(), 200);
  let synced = 0;
  await page.route(app.base + '/api/douyin-tracking**', route => {
    const {pathname} = new URL(route.request().url());
    const post = pathname.endsWith('/sync-saved');
    if (post) synced++;
    return route.fulfill({ json: { revision:'ui-only', scheduler: { running:false }, config: {enabled:false,dailyTime:'06:30'},
      targets:[], records:[{target:{ref:'sample'},sequence:1,projectedSequence:post ? 1 : 0}],
      ...(post ? {result:{projections:[{applied:true}]}} : {}) } });
  });
  await page.locator('[data-douyin-tracking="refresh"]').click();
  await page.locator('[data-douyin-tracking="sync-saved"]').click();
  await latest.getByText('同账号新增',{exact:true}).waitFor();
  assert.equal(synced,1);
  assert.equal(await title.inputValue(),'未保存的复盘稿');
  assert.equal(await search.inputValue(),'bv12');
  assert.equal(await root.locator('details[open]').count(),1);
  assert.equal(writes.length,0);
  await page.unroute(app.base + '/api/douyin-tracking**');
  await root.locator('[data-history-next]').click();
  assert.match(await range.textContent(), /第 13/);
  assert.equal(await items.count(),12);
  const downloaded = page.waitForEvent('download');
  await root.locator('[data-history-export]').click();
  const file = await downloaded;
  const csv = await readFile(await file.path(),'utf8');
  assert.ok(csv.startsWith('\ufeff'));
  assert.equal(csv.split('\r\n').length, count + 1);
  assert.ok(csv.includes('橘猫 1249') && !csv.includes('橘猫 1248'));
  await root.locator('[data-history-prev]').click();
  const first = items.first();
  await first.locator('summary').evaluate(el => { el.parentElement.open = true; });
  await first.locator('[data-history-edit]').click();
  const editor = page.locator('#library-editor');
  assert.ok(await editor.locator('[name=plays]').evaluate(el=>el.readOnly));
  await editor.locator('[name=reflection]').fill('复盘更新');
  await editor.getByRole('button',{name:'保存记录'}).click();
  await page.locator('[data-sync-message]').filter({hasText:'已同步到本地服务'}).waitFor({state:'attached'});
  assert.equal(writes.length,1);
  assert.equal(writes[0].metrics[1249].reflection,'复盘更新');
  assert.equal(writes[0].metrics[1249].plays,1249);
  assert.equal(await title.inputValue(),'未保存的复盘稿');
  assert.equal(await search.inputValue(),'bv12');
  assert.equal(await source.inputValue(),'bilibili-tracking');
  await first.locator('summary').evaluate(el => { el.parentElement.open = true; });
  await first.locator('[data-history-delete]').click();
  await page.locator('[data-sync-message]').filter({hasText:'已同步到本地服务'}).waitFor({state:'attached'});
  assert.equal(writes.length,2);
  assert.equal(writes[1].trash.at(-1).item.id,'id:1249');
  assert.equal(writes[1].metrics.length,1251);
  assert.equal(await title.inputValue(),'未保存的复盘稿');
  await replaceWorkspace(work(B));
  assert.equal(await source.inputValue(),'');
  assert.equal(await search.inputValue(),'');
  assert.equal(await title.inputValue(),'');
  assert.equal(await items.count(),0);
  console.log('PASS · 效果历史 1251 条排序、跨页筛选与下载、只读回采、复盘、回收、账号隔离及三种屏宽。');
}

async function verifyShop() {
  const editor = page.locator('#shop-editor');
  const title = editor.locator('#product-title');
  const pause = editor.getByText('暂存并关闭');
  const resume = page.locator('[data-shop=resume]');
  const add = page.locator('.page-actions [data-shop=new]');
  await add.click();
  await title.fill('橘猫饮水杯');
  await editor.locator('#product-price').fill('18.99');
  await editor.locator('#product-supplierUrl').fill('未查完整的链接');
  await pause.click();
  await resume.waitFor();
  assert.equal(writes.length,0);
  await replaceWorkspace(work(B));
  assert.equal(await resume.count(),0);
  await add.click(); await title.fill('另一款杯子'); await pause.click(); await resume.waitFor();
  await replaceWorkspace(work(A));
  await resume.click();
  assert.equal(await title.inputValue(),'橘猫饮水杯');
  assert.equal(await editor.locator('#product-price').inputValue(),'18.99');
  assert.equal(await editor.locator('#product-supplierUrl').inputValue(),'未查完整的链接');
  await editor.locator('#product-supplierUrl').fill('');
  await editor.getByText('保存商品资料').click();
  await page.locator('[data-sync-message]').filter({hasText:'已同步到本地服务'}).waitFor({state:'attached'});
  assert.equal(writes.length,1); assert.equal(writes[0].products.length,1);
  const product = writes[0].products[0];
  assert.equal(product.title,'橘猫饮水杯');
  await page.locator('[data-shop=edit]').first().click();
  await title.fill('本地改名');
  await pause.click(); await resume.waitFor();
  await replaceWorkspace(work(A,{products:[{...product,title:'后台改名'}]}));
  await resume.click();
  await editor.getByText('保存商品资料').click();
  await editor.getByText(/商品已更新或删除/).waitFor();
  assert.equal(writes.length,1);
  await editor.getByRole('button',{name:'另存为新商品'}).click();
  await page.locator('[data-sync-message]').filter({hasText:'已同步到本地服务'}).waitFor({state:'attached'});
  assert.deepEqual(writes[1].products.map(p=>p.title),['后台改名','本地改名']);
  assert.notEqual(writes[1].products[1].id,product.id);
  await replaceWorkspace(work(B));
  await resume.click();
  assert.equal(await title.inputValue(),'另一款杯子');
  await pause.click(); await resume.waitFor();
  await screenshot('shop-drafts');
  console.log('PASS · 暂存未填完的商品、切换账号、刷新、原商品并发更新后另存，不覆盖最新资料。');

  // One isolated instance, without the full app attaching a second set of
  // delegated handlers. Hold the image response until the workspace changes.
  await page.goto(app.base + '/shop-workspace.js');
  const result = await page.evaluate(async () => {
    const { createShopWorkspace } = await import('/shop-workspace.js');
    const { importShopFolder } = await import('/shop-import.js');
    document.body.replaceChildren();
    let state = { account:'原账号', products:[], drafts:[], trash:[] }, saves=0;
    const stateOf = () => state, save = () => { saves++; };
    const shop = createShopWorkspace({getState:stateOf, save, render(){}, notify(){}});
    const canvas = document.createElement('canvas'); canvas.width=canvas.height=6;
    const png = await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
    const file = new File([png],'测试.png',{type:'image/png'});
    let waiting, finish, signal;
    const start = () => new Promise(resolve => {
      waiting = resolve;
      window.fetch = async (url,options) => {
        if (!String(url).startsWith('/api/uploads?')) throw new Error('Unexpected fetch');
        signal=options.signal; waiting();
        return new Promise(done=>{finish=()=>done(Response.json({ path:'local-test.png' }));});
      };
    });
    const late = start();
    shop.edit(); const input = document.querySelector('#product-title');
    input.value = '上传时切换'; input.dispatchEvent(new Event('input',{bubbles:true}));
    const files = new DataTransfer();files.items.add(file);
    const target=document.querySelector('#shop-image');target.files=files.files;
    const upload = target.onchange({target});
    await late;
    state={ account:'新账号', products:[], drafts:[], trash:[] }; shop.reset({preserveEditor:true});
    const singleAborted=signal.aborted;
    finish(); await upload;
    const after = [...document.querySelectorAll('dialog[open]')].length;
    const visibleCache=shop.render().includes('data-shop="resume"');
    state={account:'原账号',products:[],drafts:[],trash:[]}; shop.reset({preserveEditor:true});
    const oldCache = JSON.parse(sessionStorage.getItem('doufeng.shop-editor.v2.' + JSON.stringify('原账号')));
    const prefix='output/2026-10-15/旅行杯/';
    const report = new File(['商品分析'],'01_全链路分析.md',{type:'text/markdown'});
    Object.defineProperty(report,'webkitRelativePath',{value:prefix+report.name});
    Object.defineProperty(file,'webkitRelativePath',{value:prefix+'06_素材/images/'+file.name});
    const uploading = start();
    const stop = new AbortController();
    await importShopFolder([report,file],{ getState:stateOf,save,render(){},notify(){},signal:stop.signal });
    const commit = document.querySelector('[data-confirm-import]').onclick();
    await uploading;
    state={account:'新账号',products:[],drafts:[],trash:[]}; stop.abort();
    const batchAborted=signal.aborted;
    finish(); await commit;
    return {saves,singleAborted,after,visibleCache,batchAborted,cacheName:oldCache.values.title,
      images:oldCache.values.images.length,added:state.products.length,open:document.querySelectorAll('dialog[open]').length};
  });
  assert.deepEqual(result,{ saves:0,singleAborted:true,after:0,visibleCache:false,batchAborted:true,
    cacheName:'上传时切换',images:0,added:0,open:0 });
  console.log('PASS · 单图与整批日报延迟响应，切换账号中止上传，迟到结果未写入，原表单仍可恢复。');
}

async function verifySync() {
  const form=page.locator('#ideas-form');
  const pending='douyinOpsWorkbench.v1.pending';
  const local=()=>page.evaluate(key=>JSON.parse(sessionStorage.getItem(key)),pending);
  const remote=async()=>JSON.parse(await readFile(join(dir,'workbench.json'),'utf8'));
  const status=text=>page.locator('[data-sync-message]').filter({hasText:text}).waitFor({state:'attached'});
  const submit=async text=>{
    await form.locator('[name=pain]').fill(text);
    await form.locator('button.button-green').first().click();
  };
  await status('已载入本地工作区');
  // Drop the response only after the local server has completed its real write.
  const interrupt=mode=>page.evaluate(mode=>{
    const send=window.fetch.bind(window);
    let phase='put';
    window.fetch=async (url,options={})=>{
      if (url==='/api/state' && options.method==='PUT' && phase==='put') {
        phase='check';
        if (mode==='delayed') await new Promise(resolve=>{window.releaseSave=resolve;});
        if (mode==='unwritten') throw new TypeError('fixture failed before PUT');
        const response=await send(url,options);
        if (!response.ok) return response;
        throw new TypeError('fixture lost PUT response');
      }
      if (url==='/api/state' && options.method==='GET' && phase==='check') {
        phase='done';
        if(mode==='offline') throw new TypeError('fixture lost first verification');
      }
      return send(url,options);
    };
  },mode);
  await interrupt('lost');
  await submit('第一条已落盘');
  await status('已回读核对');
  assert.equal(writes.length,1);assert.equal((await remote()).ideas.length,3);assert.equal(await local(),null);

  await interrupt('delayed');
  await submit('先保存的编辑');
  await page.waitForFunction(()=>typeof window.releaseSave==='function');
  await submit('随后新增的编辑');
  await page.evaluate(()=>window.releaseSave());
  await status('已同步到本地服务');
  assert.equal(writes.length,3);assert.equal(writes[1].ideas.length,6);assert.equal(writes[2].ideas.length,9);
  assert.deepEqual((await remote()).ideas,writes[2].ideas);
  assert.equal(await local(),null);

  await interrupt('offline');
  await submit('断网后重新核对');
  const retry=page.locator('[data-sync=retry]');
  await retry.waitFor();
  assert.equal((await local()).state.ideas.length,12);
  await retry.click();
  await status('已回读核对');
  assert.equal(writes.length,4);assert.equal(await local(),null);

  await interrupt('offline');
  await submit('刷新后自动核对');
  await retry.waitFor();
  await page.reload({waitUntil:'domcontentloaded'});
  await status('已回读核对');
  assert.equal(writes.length,5);assert.equal(await local(),null);
  assert.equal((await remote()).ideas.length,15);
  assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(k=>k.startsWith('douyinOpsWorkbench.v1.recovery.')).length),0);
  console.log('PASS · 回执丢失、保存中继续编辑、核对断线和刷新均无重复写入，所有新编辑逐笔保留。');

  await interrupt('unwritten');
  await submit('没有到达服务');
  await retry.waitFor();
  assert.equal((await remote()).ideas.length,15);assert.equal(writes.length,5);
  await retry.click(); await status('已同步到本地服务');
  assert.equal((await remote()).ideas.length,18);assert.equal(writes.length,6);
  const {revision,state}=await (await page.request.get(app.base+'/api/state')).json();
  state.pillars='另一页的真实修改';
  const response=await page.request.put(app.base+'/api/state',{headers:{'If-Match':revision},data:state});
  assert.equal(response.status(),200);
  await submit('冲突后保留的修改');
  await status('本页与最新工作区内容不同');
  assert.equal(await retry.isVisible(),false);
  const retained=await local();assert.equal(retained.state.ideas.length,21);
  assert.equal(writes.length,7); assert.deepEqual(await remote(),state);
  await page.reload({waitUntil:'domcontentloaded'});
  await status('本页与最新工作区内容不同');
  assert.deepEqual((await local()).state,retained.state);
  assert.equal(writes.length,7); assert.deepEqual(await remote(),state);
  await page.setViewportSize({width:360,height:740});
  await screenshot('sync-conflict');
  const [dl]=await Promise.all([page.waitForEvent('download'),page.locator('[data-sync=backup]').click()]);
  assert.deepEqual(JSON.parse(await readFile(await dl.path(),'utf8')),retained.state);
  console.log('PASS · 未落盘的修改保留到用户重试，真实冲突不覆盖另一页，刷新仍可导出本页完整备份。');
  const compare=page.locator('[data-sync=compare]'), modal=page.locator('.sync-diff[open]'),
    apply=modal.locator('[data-diff-apply]');
  await compare.click(); await apply.waitFor();
  assert.equal(await modal.locator('details').count(),4);
  await modal.locator('summary').first().click();
  await modal.getByText('另一页的真实修改',{exact:true}).waitFor();
  assert.equal(await modal.evaluate(n=>n.scrollWidth<=n.clientWidth+1),true);
  await screenshot('sync-compare');
  const changed=await (await page.request.get(app.base+'/api/state')).json();
  changed.state.persona='在核对期间加入的修改';
  const update=await page.request.put(app.base+'/api/state',{headers:{'If-Match':changed.revision},data:changed.state});
  assert.equal(update.status(),200);
  await apply.click();
  await modal.getByText('最新工作区又有修改',{exact:false}).waitFor();
  assert.deepEqual(await remote(),changed.state);
  assert.deepEqual((await local()).state,retained.state);
  await modal.locator('[data-dialog-close]').click();
  await page.setViewportSize({width:1280,height:840});
  await compare.click(); await apply.waitFor();
  assert.equal(await modal.locator('details').count(),5);
  await screenshot('sync-merge');
  await interrupt('lost');
  await apply.click(); await modal.waitFor({state:'hidden'});
  await status('已合并并同步到本地服务');
  assert.equal(await local(),null);assert.equal(writes.length,9);
  const merged=await remote();
  assert.deepEqual(merged,{...changed.state,ideas:retained.state.ideas});
  await page.reload({waitUntil:'domcontentloaded'}); await status('已载入本地工作区');
  assert.equal(await form.locator('[name=tone]').inputValue(),changed.state.persona);
  assert.equal(writes.length,9);
  console.log('PASS · 刷新后按原版本对照，预览过期停止，重新核对合并 3 条选题和两处账号资料。合并回执丢失后未重写。');
  // A copied tab can open with the old session snapshot while the first tab
  // has already written newer local edits under that same recovery key.
  const seed=(await (await page.request.get(app.base+'/api/state')).json());
  const shared='douyinOpsWorkbench.v1.recovery.'+crypto.randomUUID();
  await page.evaluate(({shared,seed,pending})=>{
    const item={state:seed.state,revision:seed.revision,recoveryKey:shared,savedAt:new Date().toISOString()};
    sessionStorage.setItem(pending,JSON.stringify(item));
    item.state.persona='另一个页面未同步的编辑';
    localStorage.setItem(shared,JSON.stringify(item));
  },{shared,seed,pending});
  await page.reload({waitUntil:'domcontentloaded'});
  await status('已回读核对');
  const backups=page.locator('[data-sync=recoveries]'), panel=page.locator('#recovery-dialog');
  const lookup=key=>page.evaluate(k=>localStorage.getItem(k),key);
  assert.equal(JSON.parse(await lookup(shared)).state.persona,'另一个页面未同步的编辑');
  assert.equal(await backups.innerText(),'未同步备份（1）');
  await backups.click();
  await page.evaluate(k=>{ const item=JSON.parse(localStorage.getItem(k)); item.savedAt=new Date(0).toISOString(); localStorage.setItem(k,JSON.stringify(item)); },shared);
  await panel.getByText('移除备份').click();
  await panel.getByText('备份已变化',{exact:false}).waitFor();
  assert.ok(await lookup(shared));
  await panel.getByRole('button',{name:'关闭',exact:true}).click();
  const broken=shared+'-broken';
  await page.evaluate(({broken,shared})=>localStorage.setItem(broken,JSON.stringify({recoveryKey:shared})),{broken,shared});
  await backups.click();
  const bad=panel.locator('section').filter({hasText:'备份不完整'});
  assert.equal(await bad.getByText('载入本页').count(),0);
  const [raw]=await Promise.all([page.waitForEvent('download'),bad.getByRole('button',{name:'导出原文',exact:true}).click()]);
  assert.equal(await readFile(await raw.path(),'utf8'),await lookup(broken));
  await bad.getByText('移除备份').click();
  assert.equal(await lookup(broken),null); assert.ok(await lookup(shared));
  await panel.getByRole('button',{name:'关闭',exact:true}).click();
  assert.equal(writes.length,9);
  console.log('PASS · 复制标签页、列表失效或备份损坏时均保留另一页的新编辑，残缺备份可单独导出。');
}

async function verifyForms() {
  const form = page.locator('#ideas-form');
  const field = name => form.locator('[name=' + name + ']');
  await field('pain').fill('戴帽子后，小猫先做什么？');
  await field('tone').fill('轻松自然');
  await field('duration').selectOption({label:'30–60 秒'});
  await page.evaluate(()=> sessionStorage.setItem('doufeng.form.ideas-form', JSON.stringify({pain:'无账号的旧版内容'})));
  await replaceWorkspace(work(B));
  assert.equal(await field('target').inputValue(), B + ' 受众');
  assert.equal(await field('pain').inputValue(), '');
  assert.equal(await field('tone').inputValue(), '口语');
  await form.getByText(/旧版暂存未标明/).waitFor();
  await field('pain').fill('刚收养的布偶');
  await replaceWorkspace(work(A,{audience:'新受众', persona:'新版语气'}));
  assert.equal(await field('target').inputValue(), '新受众');
  assert.equal(await field('pain').inputValue(), '戴帽子后，小猫先做什么？');
  assert.equal(await field('duration').inputValue(), '30–60 秒');
  assert.equal(await field('tone').inputValue(), '新版语气');
  await form.getByText(/暂存内容为/).waitFor();
  await form.locator('button.button-green').first().click();
  await page.locator('#toast').filter({hasText:/请先选择要保留/}).waitFor();
  assert.equal(writes.length,0);
  await page.setViewportSize({ width:360, height:770 });
  await form.locator('button.button-green').first().click();
  await page.waitForFunction(()=>document.activeElement?.textContent==='用暂存内容');
  await screenshot('form-conflict');
  assert.equal(await form.evaluate(node=>node.scrollWidth<=node.clientWidth+1),true);
  await form.getByText('用暂存内容').click();
  assert.equal(await field('tone').inputValue(),'轻松自然');
  await form.getByText('移除暂存').click();
  await page.reload();
  assert.equal(await field('tone').inputValue(),'轻松自然');
  await form.getByText('还原表单').click();
  assert.equal(await field('pain').inputValue(),'');
  assert.equal(await field('tone').inputValue(),'新版语气');
  await replaceWorkspace(work(B));
  assert.equal(await field('pain').inputValue(),'刚收养的布偶');
  await page.setViewportSize({width:1220, height:830});
  console.log('PASS · 同名表单按账号隔离，旧暂存可核对，默认值跟随新版本，冲突需明确选择，窄屏可还原。');

  await page.goto(app.base + '/#tracking');
  const track = page.locator('#metrics-form');
  const number = track.locator('#plays');
  const select = track.locator('#metric-draft');
  await number.fill('75');
  await track.locator('#mTitle').fill('无关联的作品');
  await select.selectOption('one');
  assert.equal(await track.locator('#mTitle').inputValue(),B + ' 猫咪一号');
  assert.equal(await track.locator('#mPublished').inputValue(),'2026-09-15');
  assert.equal(await number.inputValue(),'');
  await number.fill('128');
  await track.locator('#reflection').fill('第一条评论的建议');
  await select.selectOption('two');
  assert.equal(await track.locator('#mTitle').inputValue(),'第二条');
  assert.equal(await track.locator('#mPublished').inputValue(),'2026-10-15');
  assert.equal(await track.locator('#reflection').inputValue(),'');
  assert.equal(await number.inputValue(),'');
  await number.fill('257');
  await select.selectOption('three');
  assert.equal(await track.locator('#mPublished').inputValue(),'');
  await select.selectOption('one');
  assert.equal(await number.inputValue(),'128');
  await page.reload();
  assert.equal(await select.inputValue(),'one');
  assert.equal(await number.inputValue(),'128');
  assert.equal(await track.locator('#reflection').inputValue(),'第一条评论的建议');
  await replaceWorkspace(work(A));
  assert.equal(await select.inputValue(),'');
  await select.selectOption('one');
  assert.equal(await number.inputValue(),'');
  await replaceWorkspace(work(B));
  assert.equal(await select.inputValue(),'one');
  assert.equal(await number.inputValue(),'128');
  await track.scrollIntoViewIfNeeded(); await screenshot('forms-metrics');
  await track.getByRole('button',{name:'保存效果记录'}).click();
  await page.locator('[data-sync-message]').filter({hasText:'已同步到本地服务'}).waitFor({state:'attached'});
  assert.equal(writes.length,1);
  assert.equal(writes[0].account,B);
  assert.equal(writes[0].metrics.length,1);
  assert.equal(writes[0].metrics[0].draftId,'one');
  assert.equal(writes[0].metrics[0].plays,'128');
  assert.equal(await select.inputValue(),'');
  assert.equal(await number.inputValue(),'75');
  await select.selectOption('one');
  assert.equal(await number.inputValue(),'');
  await select.selectOption('two');
  assert.equal(await number.inputValue(),'257');
  console.log('PASS · 切换作品、刷新、换账号再返回，标题、日期和指标逐条恢复，只提交并清理当前一条。');
}

try {
  await writeFile(join(dir, 'workbench.json'),JSON.stringify(work(A)));
  const production = productionMode ? await seedProduction() :
    deskMode ? new (await import('../server/daily-production.mjs')).DailyProduction(dir) : null;
  app = await start('127.0.0.1',dir);
  browser = await chromium.launch({ headless:true, ...(process.env.CHROME_PATH ?
    {executablePath:process.env.CHROME_PATH} : {channel:process.env.CHROME_CHANNEL || 'chrome'}) });
  const context = await browser.newContext({ serviceWorkers:'block',viewport:{width:1280,height:840} });
  await context.route('**/*',route=>{
    const req=route.request(), {origin,pathname}=new URL(req.url());
    if (origin!==app.base) return route.abort();
    if (!['GET','HEAD'].includes(req.method())) {
      if (req.method()!=='PUT'||pathname!=='/api/state') {
        errors.push('Unexpected write ' + pathname);
        return route.abort();
      }
      writes.push(req.postDataJSON());
    }
    return route.continue();
  });
  page = await context.newPage(); page.setDefaultTimeout(12000);
  page.on('response',response=>{
    const {pathname}=new URL(response.url());
    if (response.status()>=400 && /\.(?:m?js|css)$/.test(pathname)) {
      errors.push('Missing application resource '+response.status()+' '+pathname);
    }
  });
  page.on('pageerror',error=>errors.push(error.message));
  page.on('dialog',dialog=>dialog.accept());
  if (deskMode) {
    const day=new Date(Date.now()+8*3600000).toISOString().slice(0,10);
    await page.clock.install({ time:new Date(day+'T12:00:00+08:00') });
  }
  await page.goto(app.base + (deskMode ? '/#home' : shopMode ? '/#shop' : historyMode ? '/#tracking' : productionMode ? '/#production?record=local-0' : '/#ideas'),{waitUntil:'domcontentloaded'});
  if (deskMode) await verifyDesk(production); else if (shopMode) await verifyShop(); else if (historyMode) await verifyHistory(); else if (productionMode) await verifyProduction(production); else if (syncMode) await verifySync(); else await verifyForms();
  assert.deepEqual(errors,[]);
} catch (error) {
  if (page && !page.isClosed()) {
    await screenshot('workspace-error');
    console.error((await page.locator('body').innerText()).slice(-950));
  }
  console.error(errors); throw error;
} finally {
  await browser?.close();
  if (app) await stop(app.child);
  if (dirname(dir)===temp && /^workspace-ui-[A-Za-z0-9]+$/.test(basename(dir)))
    await rm(dir,{recursive:true, force:true, maxRetries:3});
}
