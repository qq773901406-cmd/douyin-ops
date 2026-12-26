// Run from verify-amazon-ui.mjs with local fixtures and no outbound traffic.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { analyzeDemandTable, demandHeader, demandMarkdown, topTermsScope, pricingScope } from '../shared/amazon-demand.mjs';
import { readTopTerms } from '../shared/amazon-top-terms.mjs';
import { gzipSync } from 'node:zlib';
import { recheckIdsTable } from '../shared/amazon-offer-table.mjs';
import { parseQueryReport } from '../shared/amazon-query-report.mjs';
import { parsePricingReport, pricingRequest } from '../shared/amazon-pricing-report.mjs';

export async function verifyDemand(page, output, target) {
  await page.locator('[data-us-action="demand"]').click();
  const panel = page.locator('.us-demand-dialog');
  const read = (part, file, content) => panel.locator('[data-demand-file="' + part + '"]').setInputFiles({
    name: file, mimeType: 'application/octet-stream', buffer: Buffer.isBuffer(content) ? content : Buffer.from(content)
  });
  const close = () => panel.locator('[data-dialog-close]').click();
  const save = async key => {
    const download = page.waitForEvent('download');
    await panel.locator('[data-demand-' + key + ']').click();
    return readFile(await (await download).path(), 'utf8');
  };
  const problem = panel.locator('[data-demand-error]');
  const check = panel.locator('[data-demand-check]');
  const report = panel.locator('[data-demand-save]');
  await panel.waitFor();
  assert.ok(await report.isDisabled());
  assert.ok(await check.isHidden());
  assert.equal(await save('template'), '\uFEFF' + demandHeader + '\r\n');
  const line = (i, volume = '2,000') => ['US', '2025-01-01', '样品泵', '半英寸',
    'query ' + String(i).padStart(2, '0') + ' <img src=none>', volume, '10%', '-15%', '0.1%', '2.55%',
    'B000000001', 'B099999999', ''].join('\t');
  const text = [demandHeader, ...Array.from({ length: 25 }, (_, i) => line(i)), ''].join('\r\n');
  const input = await analyzeDemandTable(text, [target]);
  const expected = demandMarkdown(input);
  await panel.locator('[data-demand-paste]').click();
  const paste = page.locator('.us-paste-dialog');
  await paste.locator('[data-table-text]').fill(text.replace('2.55%','2.55'));
  await paste.locator('[data-table-preview]').click();
  assert.match(await paste.locator('[data-table-error]').textContent(),/第 2 行/);
  assert.ok(await paste.locator('[data-table-apply]').isDisabled());
  await paste.locator('[data-table-text]').fill(text + '\t'.repeat(12));
  await paste.locator('[data-table-preview]').click();
  assert.match(await paste.locator('[data-table-note]').innerText(), /已录入读数 25 条/);
  await paste.locator('[data-table-apply]').click();
  await paste.waitFor({state:'detached'});
  assert.equal(await save('save'),expected);
  await read('terms', 'demo.tsv', text);
  await panel.locator('[data-demand-results]').filter({ hasText: '已录入读数' }).waitFor();
  assert.match(await panel.locator('[data-demand-results]').innerText(), /25 条/);
  assert.equal(await panel.locator('img').count(), 0);
  const volume = panel.locator('[data-demand-index="0"]');
  assert.equal(await volume.locator('tbody tr').count(), 24);
  await volume.locator('[data-demand-step="1"]').click();
  assert.equal(await volume.locator('tbody tr').count(), 1);
  assert.match(await volume.innerText(), /query 24/);
  assert.ok(await volume.locator('[data-demand-step="1"]').isDisabled());
  assert.equal(await save('save'), expected);
  await writeFile(join(output, 'demand.tsv'), text);
  await writeFile(join(output, 'demand.md'), expected);
  await writeFile(join(output, 'demand-target.json'), JSON.stringify(target));
  await volume.locator('[data-demand-step="-1"]').click();
  assert.equal(await volume.locator('tbody tr').count(), 24);
  assert.equal(await save('check'), '\uFEFF' + recheckIdsTable(['B099999999']));
  const top = panel.locator('[data-demand-index="1"]');
  await top.locator('summary').click();
  assert.match(await top.innerText(), /未覆盖/);
  for (const [width, height] of [[1366,920], [820,850], [390,810], [320,680]]) {
    await page.setViewportSize({ width, height });
    await panel.evaluate(el => { el.scrollTop = 0; });
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
      [...el.querySelectorAll('.us-responsive')].every(t => t.scrollWidth <= t.clientWidth + 1)), '需求表溢出 ' + width);
    await page.screenshot({ path: join(output, 'demand-' + width + '.png') });
  }
  await read('terms', 'bad.tsv', [demandHeader, line(1), line(1, '100')].join('\n'));
  await problem.filter({ hasText: '第 3 行' }).waitFor();
  assert.match(await problem.innerText(), /仍是原结果/);
  assert.equal(await save('save'), expected);
  await read('terms', 'bad.tsv', Buffer.from([0x80]));
  await problem.filter({ hasText: 'UTF-8' }).waitFor();
  await read('assessments', 'bad.json', '{}');
  await problem.filter({ hasText: '第 1 份' }).waitFor();
  assert.equal(await save('save'), expected);
  const changed = { ...target, offers: [...target.offers, { ...target.offers[0], asin: 'B099999999', url: '' }] };
  await read('assessments', 'good.json', JSON.stringify(changed));
  await check.waitFor({ state: 'hidden' });
  const current = demandMarkdown(analyzeDemandTable(text, [changed]));
  assert.equal(await save('save'), current);
  const startDate = '2025-02-01', endDate = '2025-02-28';
  const ids = ['B000000001', 'B000000002'];
  const reportData = JSON.stringify({
    reportSpecification: {
      reportType: 'GET_BRAND_ANALYTICS_SEARCH_QUERY_PERFORMANCE_REPORT',
      reportOptions: { reportPeriod: 'MONTH', asin: ids.join(' ') }, marketplaceIds: ['ATVPDKIKX0DER'],
      dataStartTime: startDate, dataEndTime: endDate
    },
    dataByAsin: ids.map((asin, index) => ({
      startDate, endDate, asin,
      searchQueryData: { searchQuery: '1/2" pump <img src=none>', searchQueryVolume: 501 },
      impressionData: { totalQueryImpressionCount: 1008, asinImpressionCount: index ? 10 : 17 },
      clickData: { totalClickCount: 50, asinClickCount: 5 },
      cartAddData: { totalCartAddCount: 20, asinCartAddCount: 2 },
      purchaseData: { totalPurchaseCount: 12, asinPurchaseCount: index ? 0 : 1,
        totalMedianPurchasePrice: { amount: 163, currencyCode: 'USD' } }
    }))
  });
  await read('sqp', 'brand.json', reportData);
  const back = panel.locator('[data-demand-back]');
  await back.waitFor();
  const official = demandMarkdown(parseQueryReport(reportData));
  assert.equal(await save('save'), official);
  await writeFile(join(output, 'brand.json'), reportData);
  await writeFile(join(output, 'brand.md'), official);
  assert.equal(await panel.locator('[data-demand-index="0"] tbody tr').count(), 1);
  assert.equal(await panel.locator('img').count(), 0);
  assert.ok(await check.isHidden());
  assert.ok(await panel.locator('[data-demand-load="assessments"]').isHidden());
  await top.locator('summary').click();
  assert.equal(await top.locator('tbody tr').count(), 2);
  assert.match(await top.innerText(), /−1\.67/);
  for (const [width, height] of [[1366,960], [820,900], [390,810], [320,680]]) {
    await page.setViewportSize({ width, height });
    await top.evaluate(el => el.scrollIntoView({ block: 'center' }));
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
      [...el.querySelectorAll('.us-responsive')].every(t => t.scrollWidth <= t.clientWidth + 1)), '品牌报告溢出 ' + width);
    await page.screenshot({ path: join(output, 'sqp-' + width + '.png') });
  }
  await read('sqp', 'bad.json', reportData.replace('ATVPDKIKX0DER', 'CA'));
  await problem.filter({ hasText: '美国站' }).waitFor();
  assert.equal(await save('save'), official);
  await back.click();
  assert.equal(await save('save'), current);
  assert.ok(await panel.locator('[data-demand-load="assessments"]').isVisible());
  const ranked = Array.from({ length: 28 }, (_, i) => [1,2,3].map(rank => ({
    departmentName: 'Amazon.com', searchTerm: i >= 25 ? 'from child ASIN ' + i : line(i).split('\t')[4],
    searchFrequencyRank: 301 + i, clickShareRank: rank,
    clickedAsin: i >= 25 && rank === 3 ? 'B099999999' : 'B1' + String(3 * i + rank).padStart(8, '0'),
    clickShare: [0, 0.22, 0.135, 0.1][rank], conversionShare: [0, 0.17, 0.14, 0.08][rank]
  }))).flat();
  const sample = JSON.stringify({
    reportSpecification: {
      reportType: 'GET_BRAND_ANALYTICS_SEARCH_TERMS_REPORT', reportOptions: { reportPeriod: 'DAY' },
      marketplaceIds: ['ATVPDKIKX0DER'], dataStartTime: startDate, dataEndTime: startDate
    },
    dataByDepartmentAndSearchTerm: [...ranked, ranked[0]]
  });
  const compressed = gzipSync(sample);
  const matched = await readTopTerms(() => new Blob([sample]).stream(), topTermsScope(text,[changed]));
  assert.equal(matched.additional.length, 81);
  const md = demandMarkdown(matched);
  await read('top','search.json.gz',compressed);
  await panel.locator('[data-demand-count]').filter({ hasText: '热门搜索词日报' }).waitFor();
  assert.equal(await save('save'), md);
  const fresh = await save('check');
  assert.equal(fresh, '\uFEFF' + recheckIdsTable(matched.additional));
  assert.doesNotMatch(fresh, /src=none|B099999999/);
  const batches = panel.locator('[data-demand-batch]');
  assert.equal(await batches.locator('option').count(), 3);
  for (const n of [1,2]) {
    await batches.selectOption(String(n));
    const part = await save('check');
    const subset = matched.additional.slice((n - 1) * 80, n * 80);
    assert.equal(part, '\uFEFF' + recheckIdsTable(subset));
    await writeFile(join(output, 'search-' + n + '.tsv'), part);
  }
  await writeFile(join(output, 'search.json.gz'), compressed);
  await writeFile(join(output, 'search-target.json'), JSON.stringify(changed));
  await writeFile(join(output, 'search.md'), md);
  await writeFile(join(output, 'search-new.tsv'), fresh);
  assert.equal(await volume.locator('tbody tr').count(), 24);
  await volume.locator('[data-demand-step="1"]').click();
  assert.equal(await volume.locator('tbody tr').count(), 4);
  assert.match(await volume.innerText(), /from child ASIN/);
  await top.locator('summary').click();
  assert.match(await top.innerText(), /−5\.00/);
  assert.equal(await top.locator('tbody tr').count(), 24);
  assert.equal(await top.locator('a').count(), 24);
  assert.ok(await top.locator('a').evaluateAll(links => links.every(a =>
    a.href === 'https://www.amazon.com/dp/' + a.textContent && a.relList.contains('noopener') &&
    a.relList.contains('noreferrer') && a.target === '_blank' && a.referrerPolicy === 'no-referrer')));
  assert.equal(await panel.locator('img').count(), 0);
  for (const [width, height] of [[1366,960], [820,900], [390,810], [320,680]]) {
    await page.setViewportSize({ width, height });
    await top.evaluate(el => el.scrollIntoView({ block: 'start' }));
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
      [...el.querySelectorAll('.us-responsive')].every(t => t.scrollWidth <= t.clientWidth + 1)), '热门词溢出 ' + width);
    await page.screenshot({ path: join(output, 'top-' + width + '.png') });
  }
  await read('top', 'bad.json', sample.replace('ATVPDKIKX0DER', 'CA'));
  await problem.filter({ hasText: '美国站' }).waitFor();
  assert.equal(await save('save'), md);
  await read('top', 'bad.gz', compressed.subarray(0, -8));
  await problem.filter({ hasText: 'GZIP' }).waitFor();
  assert.equal(await save('save'), md);
  // Make cancellation deterministic without shipping a giant test fixture.
  await page.evaluate(() => {
    const stream = File.prototype.stream;
    File.prototype.stream = function () {
      if (this.name !== 'pending.json') return stream.call(this);
      File.prototype.stream = stream;
      return new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{')); } });
    };
  });
  await read('top', 'pending.json', sample);
  await panel.locator('[data-demand-cancel]').waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await panel.isVisible());
  await panel.locator('[data-demand-cancel]').click();
  await problem.filter({ hasText: '取消读取' }).waitFor();
  assert.equal(await save('save'), md);
  assert.equal(await batches.inputValue(), '2');
  await back.click();
  assert.ok(await batches.isHidden());
  assert.equal(await save('save'), current);
  const priceScope = pricingScope([changed]);
  const req = await save('request');
  assert.equal(req, pricingRequest(priceScope));
  const response = JSON.stringify({ responses: [
    { status: { statusCode: 200 }, body: {
      asin: 'B099999999', marketplaceId: 'ATVPDKIKX0DER',
      featuredBuyingOptions: [{ buyingOptionType: 'New', segmentedFeaturedOffers: [{
        sellerId: 'NOT-FOR-EXPORT', condition: 'New', fulfillmentType: 'MFN',
        listingPrice: { currencyCode: 'USD', amount: 115.21 },
        shippingOptions: [{ shippingOptionType: 'DEFAULT', price: { currencyCode: 'USD', amount: 10.09 } }],
        featuredOfferSegments: [{ customerMembership: 'PRIME', segmentDetails: {
          glanceViewWeightPercentage: 64, sampleLocation: { postalCode: { value: '02108', countryCode: 'US' } }
        } }]
      }] }],
      similarItems: [{ items: [{ asin: 'B055551111' }] }]
    } },
    { status: { statusCode: 429 }, body: { errors: [{ message: 'NOT-FOR-EXPORT' }] } }
  ] });
  const pricing = demandMarkdown(parsePricingReport(response, priceScope));
  await read('pricing', 'prices.json', response);
  await panel.locator('[data-demand-count]').filter({ hasText: '推荐报价与竞价核验' }).waitFor();
  assert.match(await volume.innerText(), /\$125\.30/);
  assert.match(await volume.innerText(), /失败 429/);
  assert.doesNotMatch(await panel.textContent(), /NOT-FOR-EXPORT/);
  assert.equal(await save('save'), pricing);
  assert.equal(await save('check'), '\uFEFF' + recheckIdsTable(['B055551111']));
  await writeFile(join(output, 'prices.json'), response);
  await writeFile(join(output, 'pricing-request.json'), req);
  await writeFile(join(output, 'prices.md'), pricing);
  await top.locator('summary').click();
  for (const [width,height] of [[1366,960],[820,900],[390,810],[320,680]]) {
    await page.setViewportSize({ width, height });
    await top.evaluate(el => el.scrollIntoView({ block: 'start' }));
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
      [...el.querySelectorAll('.us-responsive')].every(t => t.scrollWidth <= t.clientWidth + 1)), '报价溢出 ' + width);
    await page.screenshot({ path: join(output, 'pricing-' + width + '.png') });
  }
  await read('pricing', 'bad.json', response.replace('USD','CAD'));
  await problem.filter({ hasText: 'USD' }).waitFor();
  assert.equal(await save('save'), pricing);
  await read('pricing', 'request.json', req);
  await problem.filter({ hasText: 'responses' }).waitFor();
  assert.equal(await save('save'), pricing);
  await back.click();
  assert.equal(await save('save'), current);
  const many = { ...changed, offers: Array.from({ length: 21 }, (_,i) => ({
    ...changed.offers.at(-1), asin: 'B' + String(200 + i).padStart(9,'0')
  })) };
  await read('assessments', 'multiple.json', JSON.stringify(many));
  await panel.locator('[data-demand-price-batch]').selectOption('2');
  assert.equal(await save('request'), pricingRequest(topTermsScope('', [many]), 2));
  await page.setViewportSize({ width: 1366, height: 900 });
  await close();
  await panel.waitFor({ state: 'detached' });
}
