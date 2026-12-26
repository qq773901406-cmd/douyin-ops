// Used from verify-amazon-ui.mjs. No real state, uploads, publishing or external calls.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function verifyShopMaterials(page, origin, output) {
  const uploads = new Map();
  const original = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 350" width="500" height="350"><rect width="500" height="350" fill="white"/><path d="M60 155 L240 47 L441 124 L270 245 Z" fill="#c9ddbd"/><path d="M60 155 L270 245 L270 310 L60 220 Z" fill="#6d9677"/><path d="M270 245 L441 124 L441 189 L270 310 Z" fill="#265b48"/></svg>';
  await page.route(origin + '/api/media?**', route => {
    const path = new URL(route.request().url()).searchParams.get('path');
    return uploads.has(path) ? route.fulfill({ contentType: 'image/png', body: uploads.get(path) })
      : route.fulfill({ contentType: 'image/svg+xml', body: original });
  });
  await page.route(origin + '/api/uploads?**', route => {
    const buffer = route.request().postDataBuffer();
    assert.equal(route.request().method(), 'POST');
    assert.equal(buffer.subarray(1, 4).toString(), 'PNG');
    const path = 'fixture/' + (uploads.size + 1) + '-' + new URL(route.request().url()).searchParams.get('name');
    uploads.set(path, buffer);
    return route.fulfill({ json: { path } });
  });
  await page.setViewportSize({ width: 1366, height: 960 });
  await page.evaluate(() => {
    // Record the actual labels written into each canvas, including offscreen text.
    const draw = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      (this.canvas.__labels ??= []).push(String(text));
      return draw.call(this, text, ...args);
    };
    const product = window.testState.products.find(p => p.id === 'USD');
    Object.assign(product, {
      title: '折叠式桌面收纳架', category: '测试内部类目', hook: '内部测算钩子',
      supplier: '保密供应商', notes: '内部备注', audience: '内部用户画像',
      documents: { copy: '## 中文\n展示收纳架。<b>仅文本</b>\n## 内部备注 <!-- 待核 -->\n采购成本 234\n### English\nPrivate note.\n## English\nA folding rack.\n## Supplier\nPrivate quote.' },
      captionZh: '## 中文\n展示收纳架。<b>仅文本</b>\n\n## 内部备注 <!-- 待核 -->\n采购成本 234',
      captionEn: '### English\nPrivate note.\n\n## English\nA folding rack.\n\n## Supplier\nPrivate quote.',
      cost: '234', shipping: '3', feeRate: '12', adCost: '2.1', packaging: '1.5', returnRate: '2',
      cards: [{ name: '旧研究卡.png', path: 'fixture/旧研究卡.png' }],
      images: [{ name: '原图.png', path: 'fixture/原图.png' }]
    });
    window.testShop();
  });
  const action = (key, id = 'USD') => page.locator('[data-shop="' + key + '"]' + (id ? '[data-id="' + id + '"]' : '')).click();
  const close = () => page.locator('.app-dialog [data-dialog-close]').click();
  const mode = kind => page.locator('[data-card-kind="' + kind + '"]').click();
  const store = () => page.locator('[data-card-save]').click();
  const waitClosed = () => page.locator('.app-dialog').waitFor({ state: 'detached' });
  const capture = async name => {
    const canvas = page.locator('[data-card-preview] canvas');
    await canvas.waitFor();
    if (name) await canvas.screenshot({ path: join(output, name + '.png') });
    return canvas.evaluate(el => el.__labels.join(' '));
  };
  const privateText = /保密供应商|内部|234|利润|货源|成本|[0-9]%/;
  async function download(button) {
    const wait = page.waitForEvent('download');
    await button();
    const file = await wait;
    return readFile(await file.path(), 'utf8');
  }
  const task = async () => JSON.parse(await download(() => page.locator('[data-export-shop-task]').click()));
  const csv = await download(() => action('csv', ''));
  assert.ok(csv.startsWith('\ufeff'));
  assert.match(csv, /包装及其他固定成本/); assert.match(csv, /保密供应商/);
  assert.match(csv, /,"-69\.46",/);
  await action('drafts');
  assert.match(await page.locator('[data-shop-media-note]').innerText(), /排除 1 项/);
  const legacy = await task();
  assert.deepEqual(legacy.tasks[0].images, ['fixture/原图.png']);
  assert.equal(legacy.tasks[0].desc, '展示收纳架。<b>仅文本</b>');
  assert.doesNotMatch(JSON.stringify(legacy), privateText);
  const previews = page.locator('.shop-copy-preview');
  await previews.locator('summary').first().click();
  assert.equal(await previews.locator('details div').innerText(), legacy.tasks[0].desc);
  assert.equal(await previews.locator('b').count(), 0);
  await page.locator('[name="platform"][value="instagram"]').check();
  assert.equal(await previews.locator('details[open]').count(), 1);
  await previews.locator('summary').last().click();
  const both = await task();
  assert.equal(both.tasks[1].desc, 'A folding rack.');
  assert.equal(await previews.locator('details div').last().innerText(), both.tasks[1].desc);
  assert.doesNotMatch(JSON.stringify(both), /Private|Supplier|##|采购成本/);
  await page.setViewportSize({ width: 320, height: 690 });
  assert.equal(await previews.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
  await previews.screenshot({ path: join(output, 'copy-preview.png') });
  await page.setViewportSize({ width: 1366, height: 960 });
  await close(); await waitClosed();
  await action('card');
  const cover = await capture('showcase');
  assert.match(cover, /收纳架/); assert.doesNotMatch(cover, privateText);
  await mode('research');
  assert.match(await capture('research'), /保密供应商/);
  await store(); await waitClosed();
  assert.equal(await page.evaluate(() => window.testState.products.find(p => p.id === 'USD').cards.at(-1).usage), 'research');
  await action('card');
  await mode('research'); await mode('showcase');
  assert.doesNotMatch(await capture(), privateText);
  await store(); await waitClosed();
  assert.equal(uploads.size, 2);
  await action('drafts');
  const after = await task();
  assert.doesNotMatch(JSON.stringify(after), privateText);
  assert.equal(after.tasks[0].images.length, 1);
  assert.match(after.tasks[0].images[0], /showcase/);
  await page.locator('[data-create-shop-drafts]').click();
  await page.locator('#planner-form').waitFor();
  const draft = await page.evaluate(() => window.testState.drafts[0]);
  assert.equal(draft.caption, after.tasks[0].desc);
  assert.deepEqual(draft.images, after.tasks[0].images);
  assert.equal(draft.status, '待人工准备');
  assert.equal(await page.locator('[data-product-asset-warning]').count(), 0);
  await page.evaluate(() => {
    const d = window.testState.drafts[0];
    d.images.push('fixture/旧研究卡.png');
    d.caption = '手工稿\n## 内部备注\n采购成本 234';
    d.ck1 = d.ck2 = d.ck3 = true;
    d.status = '可发布';
    window.testShop();
  });
  await action('drafts');
  assert.match(await page.locator('[data-shop-draft-warning]').innerText(), /内部研究卡/);
  assert.match(await page.locator('[data-shop-draft-warning]').innerText(), /文案.*内部/);
  assert.doesNotMatch(JSON.stringify(await task()), /手工稿|234/);
  await page.locator('[data-create-shop-drafts]').click();
  assert.match(await page.locator('#plan-caption').inputValue(), /手工稿/);
  await page.locator('[data-product-copy-warning]').waitFor();
  await page.locator('#plan-caption').fill('手工稿');
  assert.equal(await page.locator('[data-product-copy-warning]').count(), 0);
  assert.match(await page.evaluate(() => window.testState.drafts[0].caption), /内部备注/);
  await page.locator('[data-product-asset-warning]').waitFor();
  assert.equal(await page.evaluate(() => window.testState.drafts.length), 1);
  await page.locator('[data-plan="remove-product-image"][data-index="1"]').click();
  assert.equal(await page.locator('[data-product-asset-warning]').count(), 0);
  assert.equal(await page.locator('#plan-status').inputValue(), '待检查');
  assert.equal(await page.evaluate(() => window.testState.drafts[0].images.length), 2);
  await page.locator('#planner-form').evaluate(form => form.requestSubmit());
  const edited = await page.evaluate(() => window.testState.drafts[0]);
  assert.equal(edited.caption, '手工稿');
  assert.deepEqual(edited.images, draft.images); assert.equal(edited.ck1, false);
  await page.evaluate(() => {
    const d = window.testState.drafts[0];
    d.images.push('fixture/旧研究卡.png'); d.platformWorkId='existing';
    window.testDraft(d.id);
  });
  assert.equal(await page.locator('[data-product-asset-warning]').count(), 1);
  assert.equal(await page.locator('[data-plan="remove-product-image"]').count(), 0);
  await page.evaluate(() => window.testShop());
  await action('card');
  await capture();
  await page.evaluate(() => { window.testState.products.find(p => p.id === 'USD').title = '收纳架新版本'; });
  await store();
  await page.locator('.app-dialog .form-error').filter({ hasText: '已更新' }).waitFor();
  assert.equal(uploads.size, 2);
  await close(); await waitClosed();
  await action('cover', '');
  assert.doesNotMatch(await capture('cover'), privateText);
  await mode('research');
  assert.match(await capture(), /利润率/);
  assert.equal(await page.locator('[data-card-save]').isVisible(), false);
  await mode('showcase'); await store();
  await page.locator('#planner-form').waitFor();
  assert.equal(uploads.size, 3);
  const overview = await page.evaluate(() => window.testState.drafts.at(-1));
  assert.doesNotMatch(JSON.stringify(overview), privateText);
  assert.equal(overview.status, '待人工准备');
  assert.equal(await page.locator('[data-product-asset-warning]').count(), 0);
  console.log('已用模拟素材核对内部费用、公开与内部卡片、导出清单、草稿复用、旧图警告、移除及并发更新。');
}
