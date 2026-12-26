import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyOffer, newAssessment, parseCheckedJson } from '../shared/amazon-assessment.mjs';
import { demandMarkdown, topTermsScope, pricingScope } from '../shared/amazon-demand.mjs';
import { parsePricingReport, pricingRequest, pricingView, decodePricingFile, maxPricingBytes } from '../shared/amazon-pricing-report.mjs';

const asin = 'B000000001', other = 'B000000002', third = 'B000000003';
const price = amount => ({ currencyCode: 'USD', amount });
const shipping = amount => ({ shippingOptionType: 'DEFAULT', price: price(amount) });
const group = (customerMembership, weight) => ({
  customerMembership, segmentDetails: { glanceViewWeightPercentage: weight,
    sampleLocation: { postalCode: { value: '02108-1200', countryCode: 'US' } } }
});
const offer = (amount, condition = 'New') => ({
  sellerId: 'PRIVATE-MERCHANT', listingPrice: price(amount), fulfillmentType: 'MFN', condition, shippingOptions: [shipping(2.5)]
});
const low = (offers, itemCondition = 'New', offerType = 'Consumer') => ({
  lowestPricedOffersInput: { itemCondition, offerType }, offers
});
const sample = () => ({
  asin, marketplaceId: 'ATVPDKIKX0DER',
  featuredBuyingOptions: [{ buyingOptionType: 'New', segmentedFeaturedOffers: [
    { ...offer(51.51), points: { pointsNumber: 12 }, promotions: [{ promotionType: 'COUPON', promotionSavings: { discountedPrice: price(39.1) } }],
      featuredOfferSegments: [group('PRIME', 0.3), group('NON_PRIME', 39.7)] },
    { ...offer(56.09), fulfillmentType: 'AFN', shippingOptions: [shipping(0)], featuredOfferSegments: [group('DEFAULT', 60)] }
  ] }],
  lowestPricedOffers: [low([{ ...offer(51.51), condition: undefined, subCondition: 'New', primeDetails: { eligibility: 'REGIONAL' } }]),
    low([offer(33, 'Used')], 'Used'), low([offer(22)], 'New', 'Business')],
  referencePrices: [{ name: 'CompetitivePriceThreshold', price: price(49) }, { name: 'PRIVATE-EXTENSION', price: price(1) }],
  similarItems: [{ items: [{ asin }, { asin: other }, { asin: third }, { asin: other }] }]
});
const response = body => ({ status: { statusCode: 200 }, body });
const input = (...responses) => JSON.stringify({ responses });
const report = (body, scope) => parsePricingReport(input(response(body)), scope);
const assessment = { ...newAssessment('2025-03-02', { title: '样品泵' }), assumptions:'PRIVATE-COST',
  offers: [{ ...emptyOffer(), asin, evidence: 'PRIVATE-EVIDENCE' }, { ...emptyOffer(), asin: third }] };
const scope = topTermsScope('', [assessment, assessment]);

test('pricing request batches only distinct US identifiers and requires an explicit batch on large lists', () => {
  const json = pricingRequest(scope);
  assert.doesNotMatch(json, /PRIVATE|样品泵/);
  const { requests } = JSON.parse(json);
  assert.deepEqual(requests.map(row => row.asin), [asin, third]);
  assert.deepEqual(requests[0], {
    asin, marketplaceId: 'ATVPDKIKX0DER', includedData: ['featuredBuyingOptions','referencePrices','lowestPricedOffers','similarItems'],
    lowestPricedOffersInputs: [{ itemCondition: 'New', offerType: 'Consumer' }],
    uri: '/products/pricing/2022-05-01/items/competitiveSummary', method: 'GET'
  });
  const many = { known: new Map(Array.from({ length: 41 }, (_, i) => ['B' + String(i).padStart(9, '0'), []])) };
  assert.throws(() => pricingRequest(many), /20 个编号/);
  const ids = [1,2,3].flatMap(n => JSON.parse(pricingRequest(many, n)).requests.map(row => row.asin));
  assert.deepEqual(ids, [...many.known.keys()]);
  for (const n of [0,1.2,4,NaN,'1']) assert.throws(() => pricingRequest(many, n), /批次/);
  assert.throws(() => pricingRequest(topTermsScope()), /有效子 ASIN/);
});

test('new offers keep shipping, buyer groups, Prime coverage and references separate without revealing seller IDs', () => {
  const model = report(sample(), scope);
  assert.equal(model.covered, 1);
  assert.deepEqual(model.additional, [other]);
  assert.deepEqual(model.items[0].matching, ['01','02']);
  assert.equal(model.items[0].excluded, 2);
  assert.deepEqual(model.items[0].featured.map(o => o.total), [5401,5609]);
  assert.deepEqual(model.items[0].low.map(o => [o.total,o.prime]), [[5401,'部分地区']]);
  assert.deepEqual(model.similar.map(s => s.asin), [other, third]);
  assert.deepEqual(model.items[0].featured[0].extras, ['促销','积分']);
  assert.equal(model.items[0].unknownReferences, 1);
  const view = pricingView(model);
  assert.equal(view.sections[1].rows.length, 3);
  assert.deepEqual(view.sections[2].rows.map(r => r[4]), ['0.3%','39.7%','60%']);
  assert.equal(view.sections[3].rows[0][3], '$49.00');
  const md = demandMarkdown(model);
  assert.match(md, /&#36;54\.01 至 &#36;56\.09/);
  assert.match(md, /02108/);
  assert.match(md, /amazon\.com\/dp\/B000000002/);
  assert.doesNotMatch(JSON.stringify(model) + md, /PRIVATE|02108-1200|33\.00|22\.00|39\.10|sellerId/);
});

test('unknown, conflicting or nondefault shipping stays unpriced, duplicate explicit zero is allowed', () => {
  const item = sample();
  item.featuredBuyingOptions = [];
  item.lowestPricedOffers = [low([
    undefined, [], [shipping(1), shipping(2)], [shipping(0), { shippingOptionType: 'DEFAULT' }],
    [{ ...shipping(1), shippingOptionType: 'RUSH' }], [shipping(0),shipping(0)]
  ].map(shippingOptions => ({ ...offer(90), shippingOptions })))];
  const model = report(item);
  assert.deepEqual(model.items[0].low.map(row => row.total), [null,null,null,null,null,9000]);
  assert.match(demandMarkdown(model), /运费冲突/);
  assert.match(demandMarkdown(model), /部分）/);
  item.lowestPricedOffers[0].offers.pop();
  assert.deepEqual(pricingView(report(item)).metrics[1], ['已知含运价', '0 个编号']);
  assert.match(demandMarkdown(report(item)), /运费待核/);
});

test('item errors, empty results and untrusted conditions cannot create prices or fake coverage', () => {
  const body = sample();
  body.featuredBuyingOptions[0].segmentedFeaturedOffers[0].condition = 'Used';
  body.featuredBuyingOptions[0].segmentedFeaturedOffers[1].subCondition = 'Refurbished';
  body.lowestPricedOffers[0].offers[0].subCondition = 'OpenBox';
  const mixed = input(response(body), { status: { statusCode: 400 }, body: { asin: 'BAD', errors: [{ message: 'PRIVATE' }] } },
    response({ ...sample(), asin: other, errors: [{ message: 'PRIVATE' }] }), response({ asin: third, marketplaceId: body.marketplaceId }));
  const model = parsePricingReport(mixed, scope);
  assert.equal(model.items[0].excluded, 5);
  assert.equal(model.covered, 2);
  const md = demandMarkdown(model);
  assert.match(md, /失败 400/);
  assert.match(md, /失败 200/);
  assert.doesNotMatch(md, /BAD|PRIVATE|税前小计 \||51\.51/);
  assert.equal(pricingView(model).metrics[1][1], '0 个编号');
  assert.equal(report(sample()).additional.length, 0);
});

test('foreign marketplace, malformed precision, duplicate fields, invalid postcodes and oversized inputs fail locally', () => {
  const s = sample();
  const text = input(response(s));
  for (const [from, to, pattern] of [
    ['ATVPDKIKX0DER', 'A1F83G8C2ARO7P', /美国站/], ['"USD"','"CAD"', /USD/],
    ['51.51','51.515', /两位小数/], ['51.51','"51.51"', /数字金额/], ['51.51','51.510000000000001', /精确读取/],
    ['51.51','0', /大于零/], ['"amount":51.51', '"amount":12,"\\u0061mount":51.51', /重复字段/],
    ['"02108-1200"', '"MA"', /邮编/], ['"US"', '"CA"', /位于美国/], ['"PRIME"', '"PRIVATE"', /分组类型/],
    ['"glanceViewWeightPercentage":0.3', '"glanceViewWeightPercentage":101', /0 到 100/],
    ['"statusCode":200','"statusCode":"200"',/状态码/]
  ]) assert.throws(() => parsePricingReport(text.replace(from, to)), pattern);
  assert.throws(() => parsePricingReport(input(response(s), response(s))), /无效或重复/);
  assert.throws(() => parsePricingReport(input(...Array(21).fill(response(s)))), /20/);
  assert.throws(() => parsePricingReport(pricingRequest(scope)), /responses/);
  assert.throws(() => parsePricingReport(' '.repeat(maxPricingBytes) + '中'), /4 MB/);
  assert.throws(() => decodePricingFile(new Uint8Array([255])), /UTF-8/);
  const nested = input(response({ ...s, promotions: { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } } }));
  assert.throws(() => parseCheckedJson(nested), /嵌套/);
  assert.equal(parsePricingReport(nested).items.length, 1);
});

test('CLI exports requests, response and recheck files, refuses overwrite and leaves the source unchanged', t => {
  const dir = mkdtempSync(join(tmpdir(), 'amazon-prices-'));
  const cli = fileURLToPath(new URL('../workbuddy/connector/skills/amazon-us-competition/scripts/evaluate.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, windowsHide: true, encoding: 'utf8' });
  const files = ['raw.json','request.json','a.json','prices.md','new.tsv'].map(x => join(dir, x));
  const [source, req, target, md, tsv] = files;
  t.after(() => { for (const file of files) if (existsSync(file)) unlinkSync(file); rmdirSync(dir); });
  const text = input(response(sample()));
  writeFileSync(source, text);
  writeFileSync(target, JSON.stringify(assessment));
  const single = pricingScope([assessment]);
  for (const args of [['--pricing-request',req,target],['--pricing',source,target,md],['--pricing-recheck',source,target,tsv]]) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.notEqual(run(...args).status, 0);
  }
  assert.equal(readFileSync(req,'utf8'), pricingRequest(single));
  assert.equal(readFileSync(md,'utf8'), demandMarkdown(parsePricingReport(text, single)));
  assert.match(readFileSync(tsv,'utf8'), /B000000002/);
  assert.doesNotMatch(readFileSync(tsv,'utf8'), /PRIVATE|B000000003|51\.51/);
  assert.equal(run('--pricing',source).stdout, demandMarkdown(parsePricingReport(text)));
  assert.notEqual(run('--pricing-recheck',source).status, 0);
  assert.notEqual(run('--pricing',req).status, 0);
  assert.equal(readFileSync(source, 'utf8'), text);
  assert.equal(readFileSync(target, 'utf8'), JSON.stringify(assessment));
});

test('matched plans use only fee assumptions, never purchase costs, membership weights, references or missing shipping', () => {
  const item = sample();
  const offers = [196.50, 246.50, 196.50, 200].map(n => offer(n));
  offers.push({ ...offer(1), shippingOptions: [] });
  item.featuredBuyingOptions[0].segmentedFeaturedOffers = offers;
  item.lowestPricedOffers = [low([{ ...offer(1), shippingOptions: [] }])];
  const inputs = { price: '97.83', landed: '8888.88', fulfillment: '30', referralRate: '12', minimumFee: '0.30',
    adRate: '15', lossRate: '5', targetRate: '20' };
  const e = { ...assessment, inputs };
  const a = pricingScope([e, { ...e, inputs: { ...inputs, adRate: '10' } }, assessment]);
  const result = report(item, a);
  assert.equal(result.limits.rows.length, 6);
  assert.equal(result.limits.terms.length, 3);
  assert.deepEqual(result.limits.rows.slice(0, 3), [
    [asin,'01','推荐下端（部分）','$199.00','$65.52','$42.01'],
    [asin,'01','推荐上端（部分）','$249.00','$89.52','$61.36'],
    [asin,'02','推荐下端（部分）','$199.00','$75.47','$50.96']
  ]);
  assert.deepEqual(result.limits.rows[4].slice(-2), ['待补充','待补充']);
  const md = demandMarkdown(result);
  assert.doesNotMatch(md + JSON.stringify(result), /8888\.88|97\.83|PRIVATE/);
  assert.match(md, /内部费用假设/);
  assert.equal(inputs.landed, '8888.88');
  assert.deepEqual(report({ ...item, asin: other }, a).limits.rows, []);
  assert.deepEqual(report({ ...item, featuredBuyingOptions: [] }, a).limits.rows, []);
});
