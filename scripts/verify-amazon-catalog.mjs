// Run from verify-amazon-ui with fake records. Never contact Amazon or GS1.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { analyzeCatalog, catalogHeader, catalogMarkdown, catalogPlan } from '../shared/amazon-catalog.mjs';

export async function verifyCatalog(page, output) {
  const viewport = page.viewportSize();
  await page.locator('[data-us-action="catalog"]').click();
  const panel = page.locator('dialog[aria-label="美国站商品建档核查"]');
  const item = key => panel.locator('[data-catalog-' + key + ']');
  const save = async key => {
    const ready = page.waitForEvent('download');
    await item(key).click();
    return readFile(await (await ready).path(), 'utf8');
  };
  await panel.waitFor();
  const template = await save('template');
  const hasPlan = template !== '\uFEFF' + catalogHeader + '\r\n';
  if (hasPlan) {
    assert.equal(template, '\uFEFF' + catalogPlan(template));
    assert.equal(await save('save'), catalogMarkdown(analyzeCatalog(template)));
    await writeFile(join(output,'catalog-plan.tsv'),template);
  }
  assert.equal(await item('save').isEnabled(), hasPlan);
  const put = (name, data) => item('file').setInputFiles({
    name, mimeType: 'text/tab-separated-values', buffer:Buffer.from(data)
  });
  const rows = Array.from({ length: 26 }, (_,i) => [
    'US', 'order-' + i, 'Example', '1/2" PTFE ' + (i ? '316' : 'PP') + ' <img src=none>', '1 台', 'MPN' + i,
    i === 0 ? '036000291452' : i === 25 ? '00036000291452' : '', '', '同款',
    'B0' + String(i).padStart(8,'0'), i % 25 ? '' : '相符', i === 1 ? '待审批' : '已核', '2025-03-14', 'TEST-' + i
  ].join('\t'));
  const data = [catalogHeader,...rows,''].join('\r\n');
  const check = analyzeCatalog(data);
  assert.deepEqual(check.counts, {conflict:2, missing:1, review:23});
  await put('catalog.tsv', data);
  await item('label').filter({ hasText:'catalog.tsv' }).waitFor();
  const actions = panel.locator('[data-catalog-index="0"]');
  assert.equal(await actions.locator('tbody tr').count(),24);
  assert.equal(await panel.locator('img').count(),0);
  assert.match(await actions.innerText(),/第 27 行/);
  const paste = page.locator('.us-paste-dialog');
  const text = paste.locator('[data-table-text]'), preview = paste.locator('[data-table-preview]');
  const apply = paste.locator('[data-table-apply]');
  await item('paste').click();
  assert.ok(await text.evaluate(t => t === document.activeElement));
  await text.fill(data.replace('order-1', '@formula'));
  await preview.click();
  assert.match(await paste.locator('[data-table-error]').textContent(),/第 3 行/);
  assert.ok(await text.evaluate(t => t.value.slice(t.selectionStart,t.selectionEnd).includes('@formula')));
  assert.ok(await apply.isDisabled());
  await text.fill(data);
  await preview.click();
  assert.ok(await apply.isEnabled());
  await text.fill('中'.repeat(180000));
  assert.ok(await apply.isDisabled());
  await preview.click();
  assert.match(await paste.locator('[data-table-error]').innerText(), /512 KB/);
  await page.keyboard.press('Escape');
  await paste.waitFor({ state:'detached' });
  assert.equal(await save('save'),catalogMarkdown(check));
  await item('paste').click();
  await text.fill(data + '\t'.repeat(13) + '\r\n');
  await preview.click();
  assert.match(await paste.locator('[data-table-note]').innerText(), /先纠错 2 个/);
  for (const width of [320,820]) {
    await page.setViewportSize({ width, height:700 });
    await paste.evaluate(el => { el.scrollTop=0; });
    assert.ok(await paste.evaluate(el => el.scrollWidth <= el.clientWidth+1));
    await page.screenshot({ path:join(output,'catalog-paste-'+width+'.png') });
  }
  await apply.click();
  await paste.waitFor({ state:'detached' });
  assert.match(await item('label').textContent(),/粘贴/);
  assert.equal(await save('save'),catalogMarkdown(check));
  await actions.locator('[data-catalog-step="1"]').click();
  assert.equal(await actions.locator('tbody tr').count(),2);
  assert.match(await actions.innerText(),/order-25/);
  await item('filter').selectOption({ label:'待补证' });
  assert.equal(await actions.locator('tbody tr').count(),1);
  await item('filter').selectOption({ label:'先纠错' });
  assert.equal(await actions.locator('tbody tr').count(),2);
  const md = await save('save');
  assert.equal(md,catalogMarkdown(check));
  await writeFile(join(output,'catalog.tsv'),data);
  await writeFile(join(output,'catalog.md'),md);
  for (const [width,height] of [[1366,870],[820,900],[390,844],[320,660]]) {
    await page.setViewportSize({width,height});
    await panel.evaluate(el=>{el.scrollTop=0;});
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
      [...el.querySelectorAll('.us-responsive')].every(box=>box.scrollWidth<=box.clientWidth+1)), 'catalog width '+width);
    await page.screenshot({path:join(output, 'catalog-' + width + '.png')});
  }
  await put('invalid.tsv', data.replace('\r\nUS','\r\nUK'));
  await item('error').filter({ hasText:'第 2 行' }).waitFor();
  assert.ok(await item('save').isDisabled());
  assert.equal(await item('results').locator('tbody tr').count(),0);
  await put('invalid.tsv', Buffer.from([0xff]));
  await item('error').filter({hasText:'UTF-8'}).waitFor();
  assert.equal(await save('template'), template);
  if (hasPlan) {
    await item('reset').click();
    assert.equal(await save('save'), catalogMarkdown(analyzeCatalog(template)));
  }
  await panel.locator('[data-dialog-close]').click();
  await panel.waitFor({state:'detached'});
  await page.setViewportSize(viewport);
}
