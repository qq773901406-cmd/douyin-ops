import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseQueryReport, queryView, decodeQueryReportFile, maxQueryBytes, maxQueryRows } from '../shared/amazon-query-report.mjs';
import { demandMarkdown } from '../shared/amazon-demand.mjs';

const start = '2024-02-01', end = '2024-02-29', first = 'B000000001', second = 'B000000002';
const spec = () => ({
  reportType: 'GET_BRAND_ANALYTICS_SEARCH_QUERY_PERFORMANCE_REPORT', dataStartTime: start,
  dataEndTime: end, marketplaceIds: ['ATVPDKIKX0DER'], reportOptions: { reportPeriod: 'MONTH', asin: first + ' ' + second }
});
const item = (asin = first, query = 'sample query') => ({
  startDate: start, endDate: end, asin, searchQueryData: { searchQuery: query, searchQueryVolume: 4000 },
  impressionData: { totalQueryImpressionCount: 5512, asinImpressionCount: 193 },
  clickData: { totalClickCount: 321, asinClickCount: 20, asinClickShare: 0.01 },
  cartAddData: { totalCartAddCount: 59, asinCartAddCount: 4 },
  purchaseData: { totalPurchaseCount: 40, asinPurchaseCount: 1, asinPurchaseShare: 0.97,
    totalMedianPurchasePrice: { amount: 95.40, currencyCode: 'USD' }, asinMedianPurchasePrice: { amount: 89, currencyCode: 'USD' } }
});
const json = (rows = [item()], patch = {}) => JSON.stringify({ reportSpecification: { ...spec(), ...patch }, dataByAsin: rows });
const parse = (...args) => parseQueryReport(json(...args));

test('同一个报告里两个 ASIN 共享查询总量，复算份额而不信任预填比例，差值取未舍入部分', () => {
  const rows = [item(), item(second), item(), item(first, 'Sample query')];
  const m = parse(rows);
  assert.deepEqual([m.queries.length, m.active, m.duplicates, m.conflicts, m.pairs], [2, 2, 1, 0, 3]);
  const { sections } = queryView(m);
  assert.equal(sections[0].rows.length, 2);
  assert.deepEqual(sections[0].rows[0], ['sample query', '4,000', '5,512', '321', '59', '40', '$95.40']);
  assert.deepEqual(sections[1].rows[0], [first, 'sample query', '3.50%', '6.23%', '6.78%', '2.50%', '−3.73']);
  assert.deepEqual(sections[2].rows[0], [first, 'sample query', '193', '20', '4', '1', '$89.00']);
  assert.doesNotMatch(demandMarkdown(m), /8,000|97\.00%/);
  const equal = item();
  equal.clickData = { totalClickCount: 3, asinClickCount: 1 };
  equal.purchaseData.totalPurchaseCount = 6;
  equal.purchaseData.asinPurchaseCount = 1;
  assert.equal(queryView(parse([equal])).sections[1].rows[0].at(-1), '−16.67');
});

test('跨子体总数或中位价冲突时只保留各子体动作，其他词不受影响，同子体内部冲突拒绝混入', () => {
  const wrong = item(second);
  wrong.searchQueryData.searchQueryVolume = 9000;
  for (const bad of [wrong, { ...item(second), purchaseData: { ...item().purchaseData, totalMedianPurchasePrice: null } }]) {
    const m = parse([item(), bad, item(second, 'unrelated')]);
    const { sections } = queryView(m);
    assert.equal(m.conflicts, 1);
    assert.deepEqual(sections[0].rows[0].slice(1), Array(6).fill('待核'));
    assert.equal(sections[0].rows[1][1], '4,000');
    assert.deepEqual(sections[1].rows[0].slice(2), Array(5).fill('—'));
    assert.equal(sections[2].rows[0].at(-1), '$89.00');
  }
  assert.throws(() => parse([item(), { ...wrong, asin: first }]), /第 2 条.*不同读数/);
});

test('空报告、缺失、零分母、无购买的价格和低于 0.005% 的份额各自保留语义', () => {
  const empty = parse([]);
  assert.equal(empty.active, 0);
  assert.deepEqual(empty.missing, [first, second]);
  assert.deepEqual(queryView(empty).sections, []);
  assert.match(demandMarkdown(empty), /不能据此推定/);
  const row = item();
  row.impressionData = { totalQueryImpressionCount: 100000, asinImpressionCount: 1 };
  row.clickData = { totalClickCount: 0, asinClickCount: 0 };
  row.cartAddData = { totalCartAddCount: 900000, asinCartAddCount: 899999 };
  Object.assign(row.purchaseData, { totalPurchaseCount: null, asinPurchaseCount: '-' });
  const { sections } = queryView(parse([row]));
  assert.deepEqual(sections[1].rows[0].slice(2), ['<0.01%', '—', '>99.99%', '—', '—']);
  assert.deepEqual(sections[2].rows[0].slice(-2), ['缺数据', '无读数']);
  assert.deepEqual(sections[0].rows[0].slice(-2), ['缺数据', '无读数']);
  row.purchaseData.asinPurchaseCount = 0;
  row.purchaseData.totalPurchaseCount = 3;
  const next = queryView(parse([row])).sections;
  assert.deepEqual(next[2].rows[0].slice(-2), ['0', '无读数']);
  assert.equal(next[1].rows[0][5], '0.00%');
});

test('美国站、单周期、日历真实值及行内所属 ASIN 逐项核对', () => {
  assert.equal(parse([], { dataStartTime: start + 'T00:00:00-08:00', dataEndTime: end + 'T23:59:59-08:00' }).end, end);
  for (const [period, from, to] of [['WEEK', '2025-03-09', '2025-03-15'], ['QUARTER', '2024-10-01', '2024-12-31']]) {
    const patch = { reportOptions: { reportPeriod: period, asin: first }, dataStartTime: from, dataEndTime: to };
    assert.equal(parse([{ ...item(), startDate: from, endDate: to }], patch).period, period);
    assert.throws(() => parse([item()], patch), /周期不一致/);
  }
  for (const patch of [
    { reportType: 'other' }, { marketplaceIds: ['ATVPDKIKX0DER', 'OTHER'] }, { marketplaceIds: ['OTHER'] },
    { dataStartTime: '2024-02-02' }, { dataEndTime: '2024-02-30' }, { dataEndTime: '2024-03-31' },
    { dataStartTime: '2999-01-01', dataEndTime: '2999-01-31' }, { reportOptions: { reportPeriod: 'DAILY', asin: first } },
    { reportOptions: { reportPeriod: 'QUARTER', asin: first }, dataStartTime: '2024-02-01', dataEndTime: '2024-04-30' },
    { reportOptions: { reportPeriod: 'WEEK', asin: first }, dataStartTime: '2024-02-01', dataEndTime: '2024-02-07' },
    { reportOptions: { reportPeriod: 'MONTH', asin: 'unknown' } }, { reportOptions: { reportPeriod: 'MONTH', asin: (first + ' ').repeat(19) } }
  ]) assert.throws(() => parse([], patch), Error, JSON.stringify(patch));
  assert.throws(() => parse([item('B999999999')]), /不在报告请求/);
  assert.throws(() => parseQueryReport('{}'), /SP-API/);
});

test('拒绝错误金额、缺数据区和失真计数，只允许不采用的报告比例字段使用科学记数', () => {
  const amount = change => ({ ...item(), purchaseData: { ...item().purchaseData, asinMedianPurchasePrice: change } });
  for (const row of [
    { ...item(), clickData: null }, { ...item(), clickData: { totalClickCount: 1, asinClickCount: 3 } },
    { ...item(), impressionData: { totalQueryImpressionCount: 1.1 } }, { ...item(), cartAddData: { asinCartAddCount: -2 } },
    { ...item(), clickData: { asinClickCount: '4' } }, item(first, ''), amount({ amount: 12.345, currencyCode: 'USD' }),
    amount({ amount: 10, currencyCode: 'EUR' }), amount({ amount: 10 }), amount({ amount: '12.00', currencyCode: 'USD' })
  ]) assert.throws(() => parse([row]), /第 1 条/);
  assert.equal(parseQueryReport(json().replace('0.97', '9.7E-8')).pairs, 1);
  for (const value of ['4e3', '4000.000000000000001', '9007199254740992']) {
    assert.throws(() => parseQueryReport(json().replace('4000', value)), /科学计数|精确读取|非负整数/);
  }
  assert.throws(() => parseQueryReport(json().replace('"asinClickCount":20', '"asinClickCount":20,"asinClick\\u0043ount":1')), /重复字段/);
  assert.throws(() => decodeQueryReportFile(Uint8Array.of(0x80)), /UTF-8/);
  assert.throws(() => decodeQueryReportFile({ byteLength: maxQueryBytes + 1 }), /32 MB/);
  assert.throws(() => parse(Array(maxQueryRows + 1).fill(null)), /20,000/);
});

test('品牌搜索词以纯文本呈现，不把多余字段、账号或未披露成本写入 Markdown', () => {
  const hostile = item(first, 'C|D <b> [link](javascript:bad)');
  const raw = json([{ ...hostile, contact: 'PRIVATE-EMAIL' }], { apiKey: 'PRIVATE-KEY' });
  const md = demandMarkdown(parseQueryReport(raw));
  assert.doesNotMatch(md, /<b>|javascript:|PRIVATE/);
  assert.match(md, /C&#124;D/);
  assert.match(md, /https:\/\/www.amazon.com\/dp\/B000000001/);
});

test('独立命令行读取超过 512 KB 的品牌报告，保护已有文件，不把商品 JSON 当作品牌数据', t => {
  const dir = mkdtempSync(join(tmpdir(), 'amazon-query-test-'));
  const cli = fileURLToPath(new URL('../workbuddy/connector/skills/amazon-us-competition/scripts/evaluate.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, '--sqp', ...args], { cwd: dir, windowsHide: true, encoding: 'utf8' });
  const source = join(dir, 'report.json'), path = join(dir, 'market.md');
  t.after(() => {
    for (const file of [source, path]) if (existsSync(file)) unlinkSync(file);
    rmdirSync(dir);
  });
  const text = json(Array.from({ length: 1100 }, (_, i) => item(first, 'term ' + i)));
  assert.ok(Buffer.byteLength(text) > 512 * 1024);
  writeFileSync(source, '\uFEFF' + text);
  const result = run(source, path);
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.equal(readFileSync(path, 'utf8'), demandMarkdown(parseQueryReport(text)));
  assert.match(run(source, path).stderr, /已存在/);
  writeFileSync(source, json());
  assert.equal(run(source).stdout, demandMarkdown(parse()));
  writeFileSync(source, '{}');
  assert.match(run(source).stderr, /SP-API/);
  assert.match(run(path).stderr, /--sqp/);
});
