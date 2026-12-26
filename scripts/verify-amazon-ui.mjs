// Optional browser check. Every request goes to a fixture, never a running app.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, mkdtemp, access } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve, join } from 'node:path';
import { chromium } from 'playwright-core';
import { parseAssessment } from '../shared/amazon-assessment.mjs';
import { assessmentMarkdown } from '../shared/amazon-markdown.mjs';
import { compareAssessments, portfolioMarkdown } from '../shared/amazon-portfolio.mjs';
import { offerHeader, recheckTable } from '../shared/amazon-offer-table.mjs';
import { verifyShopMaterials } from './verify-shop-materials.mjs';
import { verifyShopImageImport } from './verify-shop-import.mjs';
import { verifyDemand } from './verify-amazon-demand.mjs';
import { verifyCatalog } from './verify-amazon-catalog.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = join(root, '.codex_tmp');
await mkdir(temp, { recursive: true });
const output = await mkdtemp(join(temp, 'amazon-qa-'));
const browsers = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'
].filter(Boolean);
const exists = await Promise.all(browsers.map(async path => { try { await access(path); return path; } catch { return null; } }));
const executablePath = exists.find(Boolean);
if (!executablePath) throw new Error('请用 CHROME_PATH 指定本机 Chrome 或 Edge 可执行文件。');
const origin = 'http://127.0.0.1:4174';
const links = (await readFile(join(root, 'public/index.html'), 'utf8')).match(/<link rel="stylesheet"[^>]+>/g).join('\n');
const fixture = `<!doctype html><html lang="zh"><head><meta charset="utf-8">${links}</head>
<body><main id="view" style="padding:24px"></main><script type="module">
import {createShopWorkspace} from './shop-workspace.js';
import {createPublishPlanner} from './publish-planner.js';
import {newProduct} from './workbuddy/connector/lib/shop-products.mjs';
const state = {metrics: [], drafts: [], products: ['CNY','USD'].map(currency=>({...newProduct(),id:currency,title:'试算样品 '+currency,currency,price:'199',cost:'55'}))};
let active = 'shop';
const render = () => { document.querySelector('#view').innerHTML=(active === 'publish' ? planner : shop).render(); };
const go = page => {active=page;render()};
const services = {getState:()=>state,save:()=>{},render,go,notify:msg=>{window.lastNotice=msg}};
const planner = createPublishPlanner(services);
const shop = createShopWorkspace({...services,openDraft:id=>planner.open(id)});
document.addEventListener('submit',event=>planner.handleSubmit(event));
window.testShop = () => go('shop');
window.testDraft = id => planner.open(id);
render();
window.testState=state;
</script></body></html>`;
const browser = await chromium.launch({ executablePath, headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 }, locale: 'zh-CN', serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', err => { errors.push(err.message); console.error(err.message); });
  page.setDefaultTimeout(7000);
  const standalone = process.argv[2] && pathToFileURL(resolve(process.argv[2])).href;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (standalone && url.href === standalone) return route.continue();
    if (url.origin !== origin || standalone) { errors.push('unexpected browser request ' + url.origin); return route.abort(); }
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html;charset=UTF-8', body: fixture });
    if (!/^\/(?:(?:shared|workbuddy\/connector\/lib)\/)?[a-z0-9-]+\.(?:css|m?js)$/.test(url.pathname)) {
      return route.fulfill({ status: 404, body: '' });
    }
    const path = url.pathname.slice(1);
    const file = join(root, path.includes('/') ? '' : 'public', path);
    return route.fulfill({ path: file, contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript' });
  });
  await page.goto(standalone || origin);
  assert.deepEqual(errors, []);
  const click = key => page.locator('[data-us-action="' + key + '"]').click();
  const field = key => page.locator('[data-us-key="' + key + '"]').first();
  const close = () => page.locator('.us-dialog [data-dialog-close]').click();
  const portfolio = page.locator('.us-comparison-dialog');
  const multiple = portfolio.locator('[data-compare-save]');
  const compareError = portfolio.locator('[data-compare-error]');
  const compareCount = portfolio.locator('[data-compare-count]');
  const loadMany = (kind, ...values) => portfolio.locator('[data-compare-file="' + kind + '"]')
    .setInputFiles(values.map((buffer, i) => ({ name: '测算-' + i + '.json', mimeType: 'application/json', buffer })));
  async function saveComparison(name) {
    const event = page.waitForEvent('download');
    await multiple.click();
    const file = await event;
    const path = join(output, name + '.md');
    await file.saveAs(path);
    return readFile(path, 'utf8');
  }
  async function closeComparison() {
    await portfolio.locator('[data-dialog-close]').click();
    await portfolio.waitFor({ state: 'detached' });
  }
  const open = async key => page.locator('[data-shop="amazon"]' + (key ? '[data-id="' + key + '"]' : ':not([data-id])')).click();
  async function capture(name, width, height) {
    await page.setViewportSize({ width, height });
    await page.locator('.us-dialog').evaluate(el => { el.scrollTop = 0; });
    await page.screenshot({ path: join(output, name + '.png') });
    const layout = await page.locator('.us-dialog').evaluate(el => ({
      width: el.getBoundingClientRect().width, scroll: el.scrollWidth - el.clientWidth,
      overflow: [...el.querySelectorAll('input:not([type=hidden]):not([type=file]), select, button')].filter(node =>
        node.getClientRects().length && node.getBoundingClientRect().right > el.getBoundingClientRect().right + 1
      ).map(node => node.getAttribute('data-us-key') || node.textContent)
    }));
    assert.ok(layout.width <= width && layout.scroll <= 1 && !layout.overflow.length, JSON.stringify(layout));
  }
  async function save(format, snapshot) {
    const event = page.waitForEvent('download');
    await click(format);
    const file = await event;
    const bytes = await readFile(await file.path());
    await file.saveAs(join(output, snapshot + (format === 'json' ? '.json' : ['template', 'recheck-tsv'].includes(format) ? '.tsv' : '.md')));
    return bytes;
  }
  async function inspectNarrowTable(panel, snapshot) {
    const region = panel.locator('.us-responsive, .us-pairs').first();
    await region.evaluate(el => { el.scrollTop = 0; el.scrollIntoView({ block: 'center' }); });
    const bounds = await region.evaluate(el => ({
      overflow: el.scrollWidth - el.clientWidth,
      labels: el.classList.contains('us-pairs')
        ? el.querySelectorAll('thead th').length === 2 && [...el.querySelectorAll('thead th, tbody td')].every(node =>
            node.textContent.trim() && node.getBoundingClientRect().width > 10 && node.getBoundingClientRect().height > 10)
        : el.querySelector('.us-cell-label') != null && [...el.querySelectorAll('.us-cell-label')].every(node => node.getClientRects().length > 0),
      wrapped: [...el.querySelectorAll('td span:last-child')].filter(node =>
        /^(?:B[A-Z0-9]{9}|[−-]?\$[\d.]+)$/.test(node.textContent) &&
        node.getBoundingClientRect().height > parseFloat(getComputedStyle(node).lineHeight) * 1.5).length
    }));
    assert.ok(bounds.overflow <= 1 && bounds.labels && !bounds.wrapped, JSON.stringify(bounds));
    await page.screenshot({ path: join(output, snapshot + '.png') });
  }
  if (!standalone) {
    await verifyShopImageImport(page, output);
    await page.locator('#shop-folder').evaluate(input => {
      const transfer = new DataTransfer();
      for (const [path, content] of [
        ['甲/2025-12-26/AAA', '| 售价 | $149 |'], ['乙/2025-12-26/ａａａ', '| 售价 | $199 |'],
        ['丙/2025-02-29/错日', '| 售价 | $79 |'], ['丁/2025-12-26/样品泵', '| 售价 | $129 |\n| 进货价 | 15 元 |'],
        ['戊/2025-12-26/坏编码', new Uint8Array([0x31, 0xc0, 0xaf])], ['己/2025-12-26/空报告', '\ufeff  ']
      ]) {
        const file = new File([content], '03_价格单.md', { type: 'text/markdown' });
        Object.defineProperty(file, 'webkitRelativePath', { value: path + '/' + file.name });
        transfer.items.add(file);
      }
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.locator('[data-confirm-import]').waitFor();
    assert.equal(await page.locator('[data-import-index]:checked').count(), 1);
    assert.equal(await page.locator('[data-import-index]:disabled').count(), 3);
    assert.match(await page.locator('.shop-import-list').innerText(), /UTF-8/);
    assert.match(await page.locator('.shop-import-list').innerText(), /报告为空/);
    const quotes = page.locator('.shop-import-quote');
    assert.deepEqual(await quotes.allTextContents(), [
      '售价 USD 149 采购成本 待核', '售价 USD 199 采购成本 待核', '售价 USD 129 采购成本 待核'
    ]);
    assert.match(await page.locator('.shop-import-list').innerText(), /币种不同/);
    await page.setViewportSize({ width: 320, height: 640 });
    await page.screenshot({ path: join(output, 'shop-import-costs.png') });
    assert.ok(await page.locator('.shop-import-list').evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    const confirm = page.locator('[data-confirm-import]');
    assert.ok(await confirm.evaluate(node => node.getBoundingClientRect().bottom <= innerHeight));
    assert.match(await confirm.innerText(), /（1）/);
    await page.locator('[data-import-index="3"]').uncheck();
    assert.ok(await confirm.isDisabled());
    await page.locator('[data-import-index="3"]').check();
    await page.setViewportSize({ width: 1100, height: 800 });
    for (const index of [0, 1]) await page.locator('[data-import-index="' + index + '"]').check();
    assert.match(await confirm.innerText(), /（3）/);
    await page.locator('[data-confirm-import]').click();
    await page.getByText(/只能选一个目录/).waitFor();
    await page.locator('[data-import-index="1"]').uncheck();
    assert.equal(await page.locator('.shop-import-dialog .form-error').innerText(), '');
    assert.match(await confirm.innerText(), /（2）/);
    await page.locator('[data-confirm-import]').click();
    await page.locator('[data-confirm-import]').waitFor({ state: 'detached' });
    const products = await page.evaluate(() => window.testState.products);
    assert.equal(products.length, 4);
    assert.equal(products.find(p => p.title === '样品泵').cost, '');
    assert.equal(products.find(p => p.title === 'AAA').price, '149');
    await open('CNY'); assert.equal(await field('price').inputValue(), ''); await close();
    await open('USD'); assert.equal(await field('price').inputValue(), '199'); assert.equal(await field('landed').inputValue(), ''); await close();
    await open();
  } else {
    await page.screenshot({ path: join(output, 'library.png'), fullPage: true });
    const tiles = page.locator('.tiles .tile');
    for (const tile of await tiles.all()) {
      const label = await tile.locator('strong').innerText();
      await tile.click();
      assert.equal((await field('title').inputValue()) || '未命名商品', label);
      assert.equal(await page.locator('[data-us-error]').innerText(), '');
      await close();
      await page.locator('.us-dialog').waitFor({ state: 'detached' });
    }
    console.log('离线预设已逐一打开。', await tiles.count());
    await page.locator('[data-compare-all]').click();
    const total = await tiles.count();
    if (total >= 2) {
      assert.ok((await compareCount.innerText()).includes(total + ' 份'));
      const preview = portfolio.locator('.us-compare-panel').first();
      assert.equal(await preview.locator('tbody tr').count(), total);
      await page.screenshot({ path: join(output, 'portfolio-presets.png') });
      const presetMd = await saveComparison('portfolio-presets');
      const src = await readFile(process.argv[2], 'utf8');
      const presets = JSON.parse(src.match(/^const scenarios = (.*);$/m)[1]);
      assert.equal(presetMd, portfolioMarkdown(compareAssessments(presets)));
      for (const [i, item] of compareAssessments(presets).entries.entries()) {
        const caption = await tiles.nth(i).locator('small').innerText();
        if (item.comparison.split) assert.match(caption, /分别核价/);
        else assert.ok(caption.includes(item.comparison.count + ' 条'));
      }
    }
    await closeComparison();
    const homeFile = buffer => page.locator('#json').setInputFiles({ name: '试算.json', mimeType: 'application/json', buffer });
    await homeFile(Buffer.from([0x80]));
    await page.locator('#warning').filter({ hasText: 'UTF-8' }).waitFor();
    await homeFile(Buffer.from('{"title":"x","title":"y"}'));
    await page.locator('#warning').filter({ hasText: '重复字段' }).waitFor();
    assert.equal(await page.locator('.us-dialog').count(), 0);
    assert.equal(await page.locator('#offline').evaluate(node => node.inert), false);
    await page.locator('[data-start-blank]').click();
  }
  await field('title').fill('试算样品');
  await field('variant').fill('PP + PTFE · 1/2 英寸 · 单件');
  await click('example');
  assert.match(await page.locator('[data-us-output]').innerText(), /\$113\.52/);
  await field('landed').fill('100');
  assert.match(await page.locator('[data-us-output]').innerText(), /\$270\.84/);
  await page.locator('.us-stress:not(.us-parcel) summary').click();
  assert.equal(await page.locator('.us-table tbody tr').count(), 5);
  await page.locator('.us-parcel summary').click();
  for (const [key, value] of Object.entries({ length: '54', width: '50', height: '38', weight: '12' })) await field(key).fill(value);
  assert.match(await page.locator('[data-us-rates]').innerText(), /\$26\.59/);
  assert.match(await page.locator('[data-us-fee-warning]').innerText(), /包装费/);
  const post = page.locator('[data-us-postage-output]');
  const postBadge = page.locator('[data-us-postage-badge]');
  await page.locator('.us-postage > summary').click();
  assert.match(await postBadge.innerText(), /48 lb/);
  assert.match(await post.innerText(), /体积附加费 \$21\.00/);
  assert.match(await post.innerText(), /\$174\.15/);
  assert.equal(await post.locator('tbody tr').count(), 9);
  assert.equal(await post.locator('thead th').count(), 5);
  assert.ok(await post.locator('a').evaluateAll(links => links.length === 7 && links.every(a =>
    a.hostname.endsWith('.usps.com') && a.relList.contains('noopener') && a.referrerPolicy === 'no-referrer')));
  for (const [key,value] of Object.entries({ length:'28', width:'26', height:'26', weight:'5.5' })) await field(key).fill(value);
  assert.match(await postBadge.innerText(), /13 lb .*0\.70 ft³/);
  assert.match(await post.innerText(), /\$22\.62/);
  assert.match(await post.innerText(), /−\$1\.86/);
  assert.equal(await post.locator('thead th').count(), 7);
  await field('fulfillment').fill('25');
  assert.match(await post.innerText(), /−\$6\.86/);
  await field('fulfillment').fill('30');
  await field('height').fill('-1');
  assert.equal(await post.innerText(), '');
  assert.equal(await postBadge.innerText(), '');
  await field('height').fill('26');
  await page.setViewportSize({ width: 320, height: 690 });
  await inspectNarrowTable(post, 'postage');
  for (const width of [390,820,1366]) {
    await page.setViewportSize({ width, height: 910 });
    await post.evaluate(el => el.scrollIntoView({ block: 'start' }));
    assert.ok(await post.evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
      [...el.querySelectorAll('.us-responsive')].every(t => t.scrollWidth <= t.clientWidth + 1)), '邮费表溢出 ' + width);
    await page.screenshot({ path: join(output, 'postage-' + width + '.png') });
  }
  for (const [key,value] of Object.entries({ length:'54', width:'50', height:'38', weight:'12' })) await field(key).fill(value);
  assert.equal(await field('fulfillment').inputValue(), '30');
  await page.locator('.us-postage > summary').click();
  await field('width').fill('59');
  assert.match(await page.locator('[data-us-fee-warning]').innerText(), /重新核价/);
  await field('width').fill('50');
  await page.locator('.us-parcel summary').click();
  await click('add');
  const offer = page.locator('.us-offer');
  const col = k => offer.locator('[data-us-key="' + k + '"]');
  await col('name').fill('样例 <试用> | 1/2');
  await col('asin').fill('https://www.amazon.com/dp/B000000001?tag=demo');
  await col('observed').fill(await field('asOf').inputValue());
  await col('relation').selectOption('direct');
  await col('price').fill('199');
  await col('evidence').fill('确认同规格，1 件装');
  assert.match(await offer.locator('[data-us-reason]').innerText(), /购买条件/);
  await col('availability').selectOption('regular');
  await col('zip').fill('02108');
  await col('round').fill('AM');
  assert.match(await page.locator('[data-us-comparison]').innerText(), /1 条可比/);
  await capture('desktop', 1366, 900);
  await capture('mobile', 390, 844);
  await capture('compact', 320, 640);
  await page.setViewportSize({ width: 1100, height: 800 });
  const json = await save('json', 'manual');
  const data = parseAssessment(json.toString('utf8'));
  assert.equal(data.parcel.width, '50');
  assert.equal(data.parcel.basis, 'estimate');
  assert.equal(data.offers[0].asin, 'B000000001');
  const markdown = (await save('markdown', 'manual')).toString('utf8');
  assert.equal(markdown, assessmentMarkdown(data));
  assert.match(markdown, /USPS Ground Advantage/);
  assert.match(markdown, /\$174\.15/);
  assert.match(markdown, /成本上限/); assert.doesNotMatch(markdown, /tag=demo|<试用>/);
  await field('landed').fill('-1');
  assert.match(await page.locator('[data-us-error]').innerText(), /非负数/);
  assert.equal(await page.locator('[data-us-output]').innerText(), '');
  const loadFile = buffer => page.locator('[data-us-file]').setInputFiles({ name: '输入.json', mimeType: 'application/json', buffer });
  await loadFile(Buffer.from('{}'));
  await page.getByText(/导入失败/).waitFor();
  assert.equal(await field('landed').inputValue(), '-1');
  await loadFile(Buffer.from(json.toString('utf8').replace('"price":', '"price": 999, "price":')));
  await page.locator('[data-us-error]').filter({ hasText: '重复字段' }).waitFor();
  assert.equal(await field('landed').inputValue(), '-1');
  await loadFile(Buffer.from([0xc3, 0x28]));
  await page.locator('[data-us-error]').filter({ hasText: 'UTF-8' }).waitFor();
  assert.equal(await field('landed').inputValue(), '-1');
  page.once('dialog', d => d.accept());
  await loadFile(json);
  await page.getByText('已读取本地 JSON').waitFor();
  assert.equal(await field('landed').inputValue(), '100');
  assert.equal((await save('markdown', 'manual-reopened')).toString('utf8'), markdown);
  const useField = k => page.locator('[data-us-buyer] [data-us-key="' + k + '"]');
  const buyerCosts = page.locator('[data-us-buyer-output]');
  await page.locator('.us-buyer > summary').click();
  await field('price').fill('199');
  await field('landed').fill('60');
  await useField('basis').selectOption('scenario');
  for(const [k,v] of Object.entries({peerPrice:'138.90',taskVolume:'55',ourFlow:'7.1',peerFlow:'6',
    uses:'100',ourAir:'8',peerAir:'8',laborHour:'30',laborShare:'50'})) await useField(k).fill(v);
  assert.match(await buyerCosts.innerText(),/请填两款耗气/);
  await useField('airPrice').fill('0.30');
  assert.match(await buyerCosts.innerText(),/第 168 次收回.*84\.16%/);
  assert.match(await buyerCosts.innerText(),/买家等成本价 \$174\.74.*降低至少 \$6\.13/);
  assert.equal(await buyerCosts.locator('.us-table').count(),3);
  await useField('ourFlow').fill('0');
  assert.equal(await buyerCosts.innerText(),'');
  assert.equal(await useField('ourFlow').getAttribute('aria-invalid'),'true');
  assert.match(await page.locator('[data-us-output]').innerText(),/\$187\.50/);
  await useField('ourFlow').fill('7.1');
  await useField('laborShare').fill('75');
  assert.match(await buyerCosts.innerText(),/\$187\.50 至 \$192\.49/);
  await useField('laborShare').fill('50');
  await field('landed').fill('');
  assert.match(await buyerCosts.innerText(),/未填到仓成本/);
  await field('landed').fill('60');
  await page.setViewportSize({width:320,height:720});
  for (const [i,title] of ['buyer-package','buyer-savings','buyer-prices'].entries()) {
    const area=buyerCosts.locator('.us-table').nth(i);
    await area.evaluate(el=>el.scrollIntoView({block:'center'}));
    assert.ok(await area.evaluate(el=>el.scrollWidth<=el.clientWidth+1 && [...el.querySelectorAll('.us-cell-label')].every(n=>n.offsetHeight>0)));
    await page.screenshot({path:join(output,title+'.png')});
  }
  for (const width of [390,820,1366]) {
    await page.setViewportSize({width,height:880});
    await buyerCosts.evaluate(el=>el.scrollIntoView({block:'start'}));
    assert.ok(await buyerCosts.evaluate(el=>el.scrollWidth<=el.clientWidth+1 &&
      [...el.querySelectorAll('.us-table')].every(n=>n.scrollWidth<=n.clientWidth+1)), '买家使用成本表溢出 '+width);
    await page.screenshot({path:join(output,'buyer-'+width+'.png')});
  }
  const buyerJson=await save('json','buyer');
  const buyerMd=(await save('markdown','buyer')).toString('utf8');
  assert.equal(buyerMd,assessmentMarkdown(parseAssessment(buyerJson.toString('utf8'))));
  await loadFile(buyerJson);
  await page.getByText('已读取本地 JSON').waitFor();
  assert.equal(await useField('ourFlow').inputValue(),'7.1');
  assert.equal(await useField('ourFlow').isVisible(),true);
  assert.equal((await save('markdown','buyer-reopened')).toString('utf8'), buyerMd);
  await loadFile(json);
  await page.getByText('已读取本地 JSON').waitFor();
  assert.equal(await useField('ourFlow').inputValue(),'');
  await page.setViewportSize({width:1100,height:800});
  const deliveryField = key => page.locator('[data-us-delivery] [data-us-key="' + key + '"]');
  const byZone = page.locator('[data-us-delivery-output]');
  await page.locator('.us-parcel summary').click();
  for (const [key, val] of Object.entries({ length:'28', width:'26', height:'26', weight:'5.5', price:'199' })) await field(key).fill(val);
  await page.locator('.us-parcel summary').click();
  await page.locator('.us-postage > summary').click();
  await page.locator('.us-delivery summary').click();
  await deliveryField('postalMethod').selectOption('commercial');
  await deliveryField('zone2').fill('6');
  await deliveryField('zone8').fill('4');
  assert.match(await byZone.innerText(), /整批邮费 \$220\.62.*其他固定费用未填/);
  await deliveryField('handling').fill('5');
  assert.match(await byZone.innerText(), /未填到自发货仓成本/);
  await deliveryField('shipCost').fill('60');
  assert.match(await byZone.innerText(), /成本余量 \$8\.45.*第 8 区/);
  assert.match(await byZone.innerText(), /\$38\.46 \/ 19\.33%/);
  assert.equal(await deliveryField('quote2').isVisible(), false);
  await deliveryField('zone8').fill('4.1');
  assert.equal(await byZone.innerText(), '');
  assert.equal(await deliveryField('zone8').getAttribute('aria-invalid'), 'true');
  assert.match(await post.innerText(), /\$22\.62/);
  await deliveryField('zone8').fill('4');
  await deliveryField('postalMethod').selectOption('cubic');
  assert.match(await byZone.innerText(), /成本余量 \$15\.08/);
  await deliveryField('postalMethod').selectOption('retail');
  assert.match(await byZone.innerText(), /成本余量 −\$2\.83/);
  await deliveryField('postalMethod').selectOption('quoted');
  await deliveryField('quote2').fill('12.40');
  assert.match(await byZone.innerText(), /缺少第 8 区面单价/);
  await deliveryField('quote8').fill('25.40');
  assert.match(await byZone.innerText(), /平均到仓上限 \$72\.92/);
  await page.setViewportSize({ width: 320, height: 720 });
  await inspectNarrowTable(byZone, 'delivery-quoted');
  for (const width of [320,390,820,1366]) {
    await page.setViewportSize({ width, height: 900 });
    const panel = page.locator('.us-delivery');
    await panel.evaluate(el => el.scrollIntoView({ block: 'start' }));
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), '自发货输入溢出 ' + width);
    await page.screenshot({ path: join(output, 'delivery-' + width + '.png') });
  }
  await deliveryField('postalMethod').selectOption('commercial');
  assert.match(await byZone.innerText(), /未使用第 2、8 区手填面单价/);
  await deliveryField('quote2').fill('');
  await deliveryField('quote8').fill('');
  assert.equal(await field('landed').inputValue(), '100');
  assert.equal(await field('fulfillment').inputValue(), '30');
  const zoneJson = await save('json','delivery');
  const zoneMd = (await save('markdown','delivery')).toString('utf8');
  assert.equal(zoneMd, assessmentMarkdown(parseAssessment(zoneJson.toString('utf8'))));
  assert.match(zoneMd, /−\$1\.34 \| \$38\.46 \/ 19\.33%/);
  await loadFile(zoneJson);
  await page.getByText('已读取本地 JSON').waitFor();
  assert.equal(await deliveryField('zone8').inputValue(), '4');
  assert.equal(await deliveryField('zone8').isVisible(), true);
  assert.equal((await save('markdown','delivery-reopened')).toString('utf8'), zoneMd);
  await loadFile(json);
  await page.getByText('已读取本地 JSON').waitFor();
  assert.equal(await deliveryField('zone8').inputValue(), '');
  assert.equal(await field('price').inputValue(), '299');
  await page.setViewportSize({ width: 1100, height: 800 });
  const storageField = key => page.locator('[data-us-storage] [data-us-key="' + key + '"]');
  const stockCosts = page.locator('[data-us-storage-output]');
  await page.locator('.us-storage summary').click();
  assert.match(await stockCosts.innerText(), /\$9\.28/);
  for (const [key, value] of Object.entries({ start: '2027-02-01', age: '0', units: '10', days: '210' })) {
    await storageField(key).fill(value);
  }
  assert.match(await stockCosts.innerText(), /\$208\.51/);
  assert.match(await stockCosts.innerText(), /\$50\.84.*\$20\.84/);
  assert.equal(await field('fulfillment').inputValue(), '30');
  await storageField('days').fill('0');
  assert.equal(await storageField('days').getAttribute('aria-invalid'), 'true');
  assert.equal(await stockCosts.innerText(), '');
  assert.match(await page.locator('[data-us-output]').innerText(), /\$270\.84/);
  await storageField('days').fill('210');
  await page.locator('.us-parcel summary').click();
  await field('height').fill('');
  assert.doesNotMatch(await stockCosts.innerText(), /208\.51/);
  assert.match(await stockCosts.innerText(), /补齐包装/);
  assert.equal(await storageField('days').inputValue(), '210');
  await field('height').fill('38');
  assert.match(await stockCosts.innerText(), /208\.51/);
  await page.locator('.us-parcel summary').click();
  await page.setViewportSize({ width: 320, height: 640 });
  await inspectNarrowTable(stockCosts, 'storage-months');
  await page.setViewportSize({ width: 1100, height: 800 });
  const stockJson = await save('json', 'storage');
  const stockMd = (await save('markdown', 'storage')).toString('utf8');
  assert.equal(stockMd, assessmentMarkdown(parseAssessment(stockJson.toString('utf8'))));
  await loadFile(stockJson);
  await page.getByText('已读取本地 JSON').waitFor();
  assert.equal(await storageField('days').inputValue(), '210');
  assert.equal((await save('markdown', 'storage-reopened')).toString('utf8'), stockMd);
  const inboundField = key => page.locator('[data-us-placement] [data-us-key="' + key + '"]');
  const inboundCosts = page.locator('[data-us-placement-output]');
  await page.locator('.us-placement summary').click();
  assert.match(await inboundCosts.innerText(), /\$4\.80 至 \$5\.95/);
  for (const [key, value] of Object.entries({ count: '10', perBox: '2', minimalFreight: '100', partialFreight: '120', optimizedFreight: '150' })) {
    await inboundField(key).fill(value);
  }
  assert.match(await inboundCosts.innerText(), /52\.91 lb.*50 lb/);
  assert.doesNotMatch(await inboundCosts.innerText(), /150\.00/);
  await inboundField('perBox').fill('1');
  assert.match(await inboundCosts.innerText(), /−\$2\.00 至 \$9\.50/);
  await inboundField('minimalFee').fill('52.00');
  assert.match(await inboundCosts.innerText(), /已填 \$52\.00/);
  await inboundField('partialFee').fill('-1');
  assert.equal(await inboundField('partialFee').getAttribute('aria-invalid'), 'true');
  assert.equal(await inboundCosts.innerText(), '');
  assert.match(await stockCosts.innerText(), /208\.51/);
  await inboundField('partialFee').fill('20');
  assert.equal(await field('fulfillment').inputValue(), '30');
  assert.equal(await field('landed').inputValue(), '100');
  await page.setViewportSize({ width: 320, height: 640 });
  await inspectNarrowTable(inboundCosts, 'placement');
  await page.setViewportSize({ width: 1100, height: 800 });
  const shipmentJson = await save('json', 'placement');
  const shipmentMd = (await save('markdown', 'placement')).toString('utf8');
  assert.equal(shipmentMd, assessmentMarkdown(parseAssessment(shipmentJson.toString('utf8'))));
  await loadFile(shipmentJson);
  await page.getByText('已读取本地 JSON').waitFor();
  assert.equal(await inboundField('perBox').inputValue(), '1');
  assert.equal((await save('markdown', 'placement-reopened')).toString('utf8'), shipmentMd);
  await loadFile(json);
  await page.locator('.us-storage:not([open])').waitFor();
  assert.equal(await inboundField('minimalFee').inputValue(), '');
  assert.doesNotMatch(await inboundCosts.textContent(), /152\.00/);
  assert.equal(await storageField('days').inputValue(), '');
  assert.doesNotMatch(await stockCosts.textContent(), /208\.51/);
  await verifyDemand(page, output, data);
  await verifyCatalog(page, output);
  assert.equal((await save('markdown', 'after-demand')).toString('utf8'), markdown);
  await page.locator('.us-sourcing summary').click();
  await field('price').fill('199');
  for (const [key, n] of Object.entries({ fx: '7', units: '10', freight: '100', customs: '0', inbound: '0', other: '0' })) {
    await field(key).fill(n);
  }
  const preview = page.locator('[data-us-procurement]');
  assert.match(await preview.innerText(), /¥388\.64/);
  assert.match(await preview.innerText(), /¥224\.07/);
  assert.match(await page.locator('[data-us-output]').innerText(), /\$270\.84/);
  await field('mode').selectOption('batch');
  assert.equal(await field('landed').isDisabled(), true);
  assert.doesNotMatch(await page.locator('[data-us-output]').innerText(), /\$270\.84/);
  await field('factoryCny').fill('350');
  assert.match(await page.locator('[data-us-output]').innerText(), /\$187\.50/);
  await field('customs').fill('');
  assert.doesNotMatch(await page.locator('[data-us-output]').innerText(), /\$187\.50|\$270\.84/);
  await field('customs').fill('0');
  await field('units').fill('0');
  assert.equal(await field('units').getAttribute('aria-invalid'), 'true');
  await page.locator('.us-sourcing summary').click();
  await click('markdown');
  assert.equal(await field('units').evaluate(node => document.activeElement === node), true);
  await field('units').fill('10');
  assert.equal(await field('units').getAttribute('aria-invalid'), null);
  await offer.locator(':scope > summary').click();
  await col('asin').fill('bad');
  assert.equal(await col('asin').getAttribute('aria-invalid'), 'true');
  assert.match(await page.locator('[data-us-output]').innerText(), /\$187\.50/);
  assert.doesNotMatch(await page.locator('[data-us-comparison]').innerText(), /1 条可比/);
  await offer.locator(':scope > summary').click();
  await click('json');
  assert.equal(await col('asin').evaluate(node => document.activeElement === node), true);
  await col('asin').fill('B000000001');
  assert.match(await page.locator('[data-us-comparison]').innerText(), /1 条可比/);
  await capture('batch', 1366, 900);
  await capture('batch-mobile', 390, 844);
  await capture('batch-compact', 320, 640);
  await page.setViewportSize({ width: 1100, height: 800 });
  const computed = await save('json', 'batch');
  const result = parseAssessment(computed.toString('utf8'));
  assert.equal(result.inputs.landed, '100');
  assert.equal(result.sourcing.mode, 'batch');
  const batchMarkdown = (await save('markdown', 'batch')).toString('utf8');
  assert.equal(batchMarkdown, assessmentMarkdown(result));
  assert.match(batchMarkdown, /¥388\.64/);
  assert.match(batchMarkdown, /\$187\.50/);
  await loadFile(computed);
  await page.getByText('已读取本地 JSON').waitFor();
  assert.equal(await field('landed').isDisabled(), true);
  assert.equal((await save('markdown', 'batch-reopened')).toString('utf8'), batchMarkdown);
  await field('mode').selectOption('manual');
  assert.equal(await field('landed').isEnabled(), true);
  assert.match(await page.locator('[data-us-output]').innerText(), /\$270\.84/);
  await page.locator('.us-import-table summary').click();
  const input = page.locator('[data-us-sheet]');
  const previewPanel = page.locator('[data-us-preview]');
  const append = page.locator('[data-us-action="append"]');
  const sheetError = page.locator('[data-us-sheet-error]');
  const header = (await save('template', 'header')).toString('utf8').trim();
  assert.equal(header, offerHeader);
  const sample = ['A | <b>test</b>', 'B000000002', '', '站内', '同规格', data.asOf, '179.99', '可购',
    '02108', 'AM', '1/2" air pump', '1', '2', '广告', 'Test', '31', '', '含运费，单台'];
  const good = [header, sample.join('\t'), sample.map((v, i) => i === 10 ? 'pump 1/2' : v).join('\t')].join('\n');
  await input.fill(good.replace('179.99', '199~299'));
  await click('preview');
  assert.match(await sheetError.innerText(), /第 2 行/);
  assert.match(await input.evaluate(el => el.value.substring(el.selectionStart, el.selectionEnd)), /199~299/);
  assert.equal(await offer.count(), 1);
  // Resolve a family linked only by a coupon row. Keep the original editor
  // intact and tell the buyer if a new ordinary price invalidates old rows.
  const coupon = [...sample], sibling = [...sample];
  coupon[1] = data.offers[0].asin;
  coupon[2] = sibling[2] = 'B0000000AA';
  coupon[7] = '有条件';
  sibling[6] = '199';
  sibling[12] = '3';
  await input.fill([header, coupon.join('\t'), sibling.join('\t')].join('\n'));
  await click('preview');
  assert.match(await previewPanel.innerText(), /同父体重复/);
  assert.match(await previewPanel.innerText(), /有条件的优惠价/);
  assert.match(await previewPanel.innerText(), /仅 1 条可比报价/);
  coupon[7] = '可购';
  await input.fill([header, coupon.join('\t'), sibling.join('\t')].join('\n'));
  await click('preview');
  assert.match(await previewPanel.innerText(), /原记录 1/);
  assert.match(await previewPanel.innerText(), /同 ASIN 普通价格冲突/);
  assert.match(await previewPanel.innerText(), /同父体内有子 ASIN 价格冲突/);
  assert.match(await previewPanel.innerText(), /没有符合条件/);
  assert.equal(await offer.count(), 1);
  assert.match(await page.locator('[data-us-comparison]').innerText(), /仅 1 条可比报价/);
  await input.fill(good);
  await click('preview');
  assert.equal(await sheetError.innerText(), '');
  assert.match(await previewPanel.innerText(), /将添加 2 条/);
  assert.match(await previewPanel.innerText(), /2 条可比/);
  assert.equal(await previewPanel.locator('td b').count(), 0);
  assert.equal(await offer.count(), 1);
  await click('json');
  assert.match(await page.locator('[data-us-status]').innerText(), /未添加/);
  await field('price').fill('195');
  assert.equal(await append.isVisible(), false);
  assert.match(await sheetError.innerText(), /重新预览/);
  await field('price').fill('199');
  await click('preview');
  await input.evaluate(el => { el.value = el.value.replace('179.99', '175.99'); });
  await click('append');
  assert.match(await sheetError.innerText(), /重新预览/);
  assert.equal(await offer.count(), 1);
  page.once('dialog', d => d.accept());
  await click('discard');
  assert.equal(await input.inputValue(), '');
  const tableInput = page.locator('[data-us-sheet-file]');
  await tableInput.setInputFiles({ name: '竞品.tsv', mimeType: 'text/tab-separated-values', buffer: Buffer.from('\uFEFF' + good) });
  await append.waitFor();
  await capture('preview-compact', 320, 640);
  await inspectNarrowTable(previewPanel, 'preview-visible');
  await page.setViewportSize({ width: 1100, height: 820 });
  await click('append');
  assert.equal(await offer.count(), 3);
  assert.match(await page.locator('[data-us-comparison]').innerText(), /2 条可比/);
  assert.equal(await page.locator('[data-us-searches] tbody tr').count(), 2);
  const added = offer.nth(1);
  await added.locator(':scope > summary').click();
  const position = added.locator('[data-us-key="position"]');
  await position.fill('0');
  await added.locator('.us-position summary').click();
  await added.locator(':scope > summary').click();
  await click('markdown');
  assert.equal(await position.evaluate(el => el === document.activeElement), true);
  await position.fill('2');
  await capture('samples-mobile', 390, 844);
  await inspectNarrowTable(page.locator('[data-us-searches]'), 'samples-visible');
  await page.setViewportSize({ width: 1100, height: 820 });
  const observed = await save('json', 'observations');
  const ready = parseAssessment(observed.toString('utf8'));
  assert.equal(ready.offers[1].zip, '02108');
  assert.equal(ready.offers[2].keyword, 'pump 1/2');
  const observedMd = (await save('markdown', 'observations')).toString('utf8');
  assert.doesNotMatch(observedMd, /<b>test/);
  assert.equal(observedMd, assessmentMarkdown(ready));
  await loadFile(observed);
  await page.getByText('已读取本地 JSON').waitFor();
  assert.equal((await save('markdown', 'observations-reopened')).toString('utf8'), observedMd);
  await page.locator('.us-sourcing summary').click();
  await field('mode').selectOption('batch');
  await page.locator('.us-ads summary').click();
  const adPlan = page.locator('[data-us-plan]'), adReview = page.locator('[data-us-ad-review]');
  for (const [key, value] of Object.entries({ conversionRate: '5', paidShare: '70', expectedCpc: '1.50', spendLimit: '150',
    clicks: '100', promotedOrders: '5', spend: '150', promotedSales: '995', haloSales: '500', totalSales: '1393'
  })) await field(key).fill(value);
  assert.match(await adPlan.innerText(), /\$1\.49/);
  assert.match(await adPlan.innerText(), /\$0\.89/);
  assert.match(await adReview.innerText(), /15\.08%/);
  assert.match(await adReview.innerText(), /\$5\.37/);
  await field('factoryCny').fill('');
  assert.doesNotMatch(await adPlan.innerText(), /\$1\.76/);
  assert.doesNotMatch(await adReview.innerText(), /\$5\.37/);
  await field('factoryCny').fill('350');
  await field('paidShare').fill('101');
  assert.equal(await field('paidShare').getAttribute('aria-invalid'), 'true');
  assert.match(await page.locator('[data-us-output]').innerText(), /\$187\.50/);
  await page.locator('.us-ads summary').click();
  await click('json');
  assert.equal(await field('paidShare').evaluate(node => node === document.activeElement), true);
  await field('paidShare').fill('70');
  await field('promotedOrders').fill('0');
  assert.match(await adReview.innerText(), /不一致/);
  await field('promotedSales').fill('0');
  const trial = page.locator('[data-us-ad-trial]');
  assert.match(await trial.innerText(), /已达到/);
  assert.match(await trial.innerText(), /0\.59%/);
  await field('promotedSales').fill('995');
  await field('promotedOrders').fill('5');
  assert.doesNotMatch(await trial.innerText(), /仍为零单/);
  await capture('ads-compact', 320, 660);
  await inspectNarrowTable(adPlan, 'ads-visible');
  await page.setViewportSize({ width: 1366, height: 920 });
  await adPlan.evaluate(el => el.scrollIntoView({ block: 'center' }));
  await page.screenshot({ path: join(output, 'ads-desktop.png') });
  const adJson = await save('json', 'ads');
  const adMd = (await save('markdown', 'ads')).toString('utf8');
  assert.equal(adMd, assessmentMarkdown(parseAssessment(adJson.toString('utf8'))));
  await loadFile(adJson);
  await page.getByText('已读取本地 JSON').waitFor();
  assert.equal(await adReview.isVisible(), true);
  assert.equal(await field('promotedSales').inputValue(), '995');
  assert.equal(await field('paidShare').inputValue(), '70');
  assert.match(await adReview.innerText(), /\$5\.37/);
  assert.equal((await save('markdown', 'ads-reopened')).toString('utf8'), adMd);
  const launch = page.locator('[data-us-launch-output]');
  await page.locator('.us-ads summary').click();
  await page.locator('.us-launch summary').click();
  assert.ok(await field('quantity').isDisabled());
  await click('go-to-budget');
  assert.ok(await field('spendLimit').evaluate(el => el === document.activeElement));
  for (const [key, value] of Object.entries({ minimumUnits: '10', cashLimit: '1500', lossLimit: '1000',
    setup: '300', exitFee: '0', recovery: '0'
  })) await field(key).fill(value);
  const verifyLaunch = async () => {
    const outputText = await launch.innerText();
    for (const term of ['$1050.00', '15.16%', '$50.37', '¥282.59', '没有交集', '8 件', '不可达', '至少 13 件', '$96.30']) {
      assert.ok(outputText.includes(term), term + ' missing from ' + outputText);
    }
  };
  await verifyLaunch();
  await field('mode').selectOption('manual');
  assert.ok(await field('quantity').isEnabled());
  await field('quantity').fill('9');
  assert.match(await launch.innerText(), /低于起订量/);
  await field('mode').selectOption('batch');
  assert.equal(await field('quantity').inputValue(), '9');
  await verifyLaunch();
  await field('units').fill('');
  assert.doesNotMatch(await launch.innerText(), /\$1050\.00|¥282\.59/);
  await field('units').fill('10');
  await field('factoryCny').fill('');
  assert.match(await launch.innerText(), /¥282\.59/);
  assert.doesNotMatch(await launch.innerText(), /15\.16%/);
  await field('factoryCny').fill('350');
  await field('spendLimit').fill('');
  assert.match(await launch.innerText(), /本轮广告总支出上限/);
  assert.doesNotMatch(await launch.innerText(), /¥282\.59/);
  await field('spendLimit').fill('150');
  await field('recovery').fill('-1');
  assert.equal(await field('recovery').getAttribute('aria-invalid'), 'true');
  assert.match(await adPlan.innerText(), /\$1\.49/);
  await page.locator('.us-launch summary').click();
  await click('json');
  assert.ok(await field('recovery').evaluate(node => node === document.activeElement));
  await field('recovery').fill('0');
  await verifyLaunch();
  await capture('launch-compact', 320, 660);
  await inspectNarrowTable(launch, 'launch-visible');
  await page.setViewportSize({ width: 1366, height: 930 });
  await page.locator('.us-launch').evaluate(el => el.scrollIntoView({ block: 'center' }));
  await page.screenshot({ path: join(output, 'launch-desktop.png') });
  const launchJson = await save('json', 'launch');
  const launchMd = (await save('markdown', 'launch')).toString('utf8');
  assert.equal(launchMd, assessmentMarkdown(parseAssessment(launchJson.toString('utf8'))));
  await loadFile(launchJson);
  await page.getByText('已读取本地 JSON').waitFor();
  assert.equal(await field('quantity').inputValue(), '9');
  assert.ok(await field('quantity').isDisabled());
  await verifyLaunch();
  assert.equal((await save('markdown', 'launch-reopened')).toString('utf8'), launchMd);
  await click('compare');
  assert.ok(await multiple.isDisabled());
  const appendPortfolio = (...args) => loadMany('append', ...args);
  await appendPortfolio(observed, json);
  await compareCount.filter({ hasText: '3 份' }).waitFor();
  const panel = portfolio.locator('.us-compare-panel').first();
  assert.equal(await panel.locator('tbody tr').count(), 3);
  assert.match(await panel.innerText(), /\$42\.01/);
  assert.equal(await portfolio.locator('script, img').count(), 0);
  const portfolioExpected = portfolioMarkdown(compareAssessments([launchJson, observed, json].map(x => parseAssessment(x.toString('utf8')))));
  await appendPortfolio(observed, Buffer.from('{"title":"x","title":"y"}'));
  await compareError.filter({ hasText: '重复字段' }).waitFor();
  assert.match(await compareCount.innerText(), /3 份/);
  assert.equal(await saveComparison('portfolio'), portfolioExpected);
  await loadMany('replace', adJson, Buffer.from([0xc3]));
  await compareError.filter({ hasText: 'UTF-8' }).waitFor();
  assert.match(await compareCount.innerText(), /3 份/);
  await loadMany('replace', launchJson, observed, json, adJson);
  await compareCount.filter({ hasText: '4 份' }).waitFor();
  assert.equal(await compareError.innerText(), '');
  await portfolio.locator('.us-compare-entries summary').click();
  await portfolio.locator('[data-compare-remove="3"]').click();
  assert.match(await compareCount.innerText(), /3 份/);
  assert.equal(await saveComparison('portfolio-after-remove'), portfolioExpected);
  await portfolio.locator('.us-compare-entries summary').click();
  for (const [width, height] of [[1366, 900], [820, 900], [390, 844], [320, 660]]) {
    await page.setViewportSize({ width, height });
    await portfolio.evaluate(el => { el.scrollTop = 0; });
    await page.screenshot({ path: join(output, 'compare-' + width + '.png') });
    const fit = await portfolio.evaluate(el => {
      const panels = [...el.querySelectorAll('.us-compare-panel')];
      const before = panels.map(node => node.open);
      panels.forEach(node => { node.open = true; });
      const measurements = [el, ...el.querySelectorAll('.us-responsive')].map(n => n.scrollWidth - n.clientWidth);
      panels.forEach((node, i) => { node.open = before[i]; });
      return measurements;
    });
    assert.ok(fit.every(n => n <= 1), '对照表横向溢出 ' + width + ' ' + JSON.stringify(fit));
  }
  await inspectNarrowTable(panel, 'compare-visible');
  const createRound = (asOf, price) => ({
    ...data, asOf, title: 'Pumps', variant: 'PP with PTFE, single unit',
    offers: Array.from({ length: 25 }, (_, i) => ({
      ...data.offers[0], asin: 'B' + String(i + 1).padStart(9, '0'), observed: asOf,
      name: 'Sample ' + i, evidence: 'Single item, includes shipping', price: String(price + i)
    }))
  });
  const rounds = [createRound('2025-01-08', 135), createRound('2025-01-01', 150)];
  const inputs = rounds.map(r => Buffer.from(JSON.stringify(r)));
  for (const [i, content] of inputs.entries()) await writeFile(join(output, 'history-' + i + '.json'), content, { flag: 'wx' });
  await loadMany('replace', ...inputs);
  const prices = portfolio.locator('.us-compare-panel').filter({ hasText: '逐个子 ASIN 的价格变化' });
  await prices.locator('summary').click();
  assert.equal(await prices.locator('tbody tr').count(), 24);
  assert.match(await prices.innerText(), /−\$15\.00 \/ −10\.00%/);
  await inspectNarrowTable(prices, 'paired-prices');
  await prices.locator('[data-compare-step="1"]').click();
  assert.equal(await prices.locator('tbody tr').count(), 1);
  assert.match(await prices.innerText(), /B000000025/);
  assert.ok(await prices.locator('[data-compare-step="1"]').isDisabled());
  assert.equal(await saveComparison('portfolio-history'), portfolioMarkdown(compareAssessments(rounds)));
  await prices.locator('[data-compare-step="-1"]').click();
  assert.equal(await prices.locator('tbody tr').count(), 24);
  await page.setViewportSize({ width: 1366, height: 900 });
  await closeComparison();
  await verifyLaunch();
  const service = page.locator('[data-us-service-output]');
  const serviceBadge = page.locator('[data-us-service-badge]');
  const serviceField = key => page.locator('[data-us-aftersales] [data-us-key="' + key + '"]');
  assert.match(await serviceBadge.innerText(), /\$9\.95.*\$15\.47/);
  await page.locator('.us-aftersales summary').click();
  await serviceField('basis').selectOption('pending');
  for (const [key, value] of Object.entries({ month: '2024-03', orders: '10', affected: '1', gross: '1990', refunds: '199',
    returnCosts: '12', replacements: '0', feeCredits: '19.10', reimbursements: '0', recovery: '60'
  })) await serviceField(key).fill(value);
  assert.match(await service.innerText(), /观察未完成/);
  assert.doesNotMatch(await service.innerText(), /\$62\.27/);
  await serviceField('basis').selectOption('scenario');
  const checkService = async () => {
    const visible = await service.innerText();
    for (const term of ['10.00%', '$131.90', '6.63%', '$13.19', '$32.40', '$62.27', '$2.27']) {
      assert.ok(visible.includes(term), term + ' missing from ' + visible);
    }
    assert.equal(await field('lossRate').inputValue(), '5');
    assert.equal(await page.locator('[data-us-launch] [data-us-key="recovery"]').inputValue(), '0');
    await verifyLaunch();
  };
  await checkService();
  await serviceField('recovery').fill('');
  assert.match(await service.innerText(), /待补充退回库存/);
  assert.doesNotMatch(await service.innerText(), /\$62\.27/);
  await serviceField('recovery').fill('0');
  assert.match(await service.innerText(), /9\.65%.*\$56\.26/);
  await serviceField('affected').fill('11');
  assert.equal(await serviceField('affected').getAttribute('aria-invalid'), 'true');
  assert.equal(await service.innerText(), '');
  await verifyLaunch();
  await click('markdown');
  assert.ok(await serviceField('affected').evaluate(el => el === document.activeElement));
  await serviceField('affected').fill('1');
  await serviceField('recovery').fill('60');
  await checkService();
  await capture('service-compact', 320, 660);
  await inspectNarrowTable(service, 'service-visible');
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.locator('.us-aftersales').evaluate(el => el.scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: join(output, 'service-desktop.png') });
  const serviceJson = await save('json', 'service');
  const serviceMd = (await save('markdown', 'service')).toString('utf8');
  assert.equal(serviceMd, assessmentMarkdown(parseAssessment(serviceJson.toString('utf8'))));
  await loadFile(serviceJson);
  await page.getByText('已读取本地 JSON').waitFor();
  await checkService();
  assert.equal((await save('markdown', 'service-reopened')).toString('utf8'), serviceMd);
  await click('compare');
  await appendPortfolio(launchJson);
  await compareCount.filter({ hasText: '2 份' }).waitFor();
  const servicePair = portfolioMarkdown(compareAssessments([serviceJson, launchJson].map(x => parseAssessment(x.toString('utf8')))));
  assert.match(servicePair, /假设演算 · 2024-03.*\$62\.27/);
  assert.equal(await saveComparison('portfolio-service'), servicePair);
  await closeComparison();
  await checkService();
  const historical = {
    ...data.offers[0], source: 'tracker', url: 'https://example.com/private?x=abc', brand: 'Internal',
    name: '试验品 <img src=invalid> 1/2" 管路', parent: 'B090909090', ratings: '7',
    keyword: '参考词', page: '1', position: '1', placement: 'ad'
  };
  const candidates = { ...data, offers: [historical, { ...historical, price: '179' },
    { ...historical, asin: '0000078901', name: '=1+1' }] };
  await loadFile(Buffer.from(JSON.stringify(candidates)));
  const list = page.locator('.us-recheck');
  const count = list.locator('[data-us-check-count]');
  await count.filter({ hasText: '0 / 2 个' }).waitFor();
  await list.locator('summary').click();
  const first = list.locator('li').first();
  const firstLink = first.locator('a');
  const nextCheck = first.locator('[data-us-action="recheck"]');
  const lastCard = page.locator('.us-offer').last();
  const lastInput = key => lastCard.locator('[data-us-key="' + key + '"]');
  const back = () => lastCard.locator('[data-us-action="back-to-list"]').click();
  assert.equal(await list.locator('img').count(), 0);
  assert.equal(await firstLink.getAttribute('href'), 'https://www.amazon.com/dp/B000000001');
  assert.equal(await firstLink.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await list.locator('a').last().getAttribute('href'), 'https://www.amazon.com/dp/0000078901');
  const external = [];
  await page.context().route('https://www.amazon.com/**', async route => {
    external.push([route.request().url(), route.request().headers().referer]);
    await route.fulfill({ contentType: 'text/html', body: '<title>Fixture</title>' });
  });
  for (const [width, height] of [[1366, 850], [820, 790], [390, 820], [320, 650]]) {
    await page.setViewportSize({ width, height });
    await list.evaluate(el => el.scrollIntoView({ block: 'start' }));
    assert.ok(await list.evaluate(el => [el, el.closest('dialog'), ...el.querySelectorAll('li')].filter(Boolean)
      .every(item => item.scrollWidth <= item.clientWidth + 1)));
    await page.screenshot({ path: join(output, 'recheck-' + width + '.png') });
  }
  assert.deepEqual(external, []);
  const [newTab] = await Promise.all([page.context().waitForEvent('page'), firstLink.click()]);
  await newTab.waitForURL('https://www.amazon.com/dp/B000000001', { waitUntil: 'domcontentloaded', timeout: 7000 });
  assert.equal(await newTab.title(), 'Fixture');
  assert.deepEqual(external, [['https://www.amazon.com/dp/B000000001', undefined]]);
  assert.equal(await newTab.evaluate(() => window.opener), null);
  await newTab.close();
  const tsv = await save('recheck-tsv', 'recheck');
  assert.equal(tsv.toString('utf8'), '\uFEFF' + recheckTable(candidates));
  await first.locator('[data-us-action="original"]').click();
  assert.equal(await page.locator('.us-offer').first().locator('[data-us-key="price"]').inputValue(), '199');
  await page.locator('.us-offer').first().locator('[data-us-action="back-to-list"]').click();
  assert.ok(await firstLink.evaluate(el => el === document.activeElement));
  await nextCheck.click();
  assert.equal(await page.locator('.us-offer').count(), 4);
  assert.ok(await lastInput('price').evaluate(el => el === document.activeElement));
  const untouched = parseAssessment((await save('json', 'recheck')).toString('utf8'));
  assert.deepEqual(untouched.offers.slice(0, 3), candidates.offers);
  assert.deepEqual(untouched.offers.at(-1), {
    name: historical.name, asin: 'B000000001', parent: '', source: 'amazon', relation: 'adjacent',
    observed: '', price: '', url: '', evidence: ''
  });
  await back();
  assert.equal(await nextCheck.innerText(), '继续填写');
  await nextCheck.click();
  assert.equal(await page.locator('.us-offer').count(), 4);
  await lastInput('observed').fill(data.asOf);
  await lastInput('zip').fill('02108');
  await lastInput('round').fill('AM');
  await lastInput('availability').selectOption('unavailable');
  await lastInput('evidence').fill('已核对当前选择的变体，缺货。');
  await back();
  assert.match(await count.innerText(), /1 \/ 2 个/);
  assert.match(await nextCheck.innerText(), /再核一次/);
  assert.doesNotMatch(await page.locator('[data-us-comparison]').innerText(), /1 条可比/);
  const capacity = { ...candidates, offers: Array(80).fill(historical) };
  page.once('dialog', d => d.accept());
  await loadFile(Buffer.from(JSON.stringify(capacity)));
  await count.filter({ hasText: '0 / 1 个' }).waitFor();
  await list.locator('summary').click();
  assert.ok(await nextCheck.isDisabled());
  assert.ok(await list.locator('[data-us-action="recheck-tsv"]').isEnabled());
  assert.deepEqual(errors, []);
  await page.setViewportSize({ width: 1366, height: 900 });
  await loadFile(serviceJson);
  await page.getByText('已读取本地 JSON').waitFor();
  await checkService();
  await field('title').fill('未另存');
  await save('markdown', 'pending-changes');
  page.once('dialog', d => d.dismiss());
  await page.keyboard.press('Escape');
  assert.ok(await page.locator('.us-dialog').isVisible());
  page.once('dialog', d => d.accept()); await close();
  await page.locator('.us-dialog').waitFor({ state: 'detached' });
  if (!standalone) {
    assert.equal(await page.evaluate(() => window.testState.products[0].price), '199');
    await verifyShopMaterials(page, origin, output);
  }
  assert.deepEqual(errors, []);
  console.log('核价、批量预览、分摊、压力、广告、试单风险、售后复盘、错误定位、导出再导入、小屏布局和放弃保护均已验证。', output);
} finally { await browser.close(); }
