import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exampleInputs } from '../shared/amazon-economics.mjs';
import { emptyOffer, newAssessment } from '../shared/amazon-assessment.mjs';
import { compareAssessments, portfolioMarkdown, portfolioMetrics, portfolioSections } from '../shared/amazon-portfolio.mjs';

const date = '2025-12-03';
const product = (name, cost = '', patch = {}) => ({
  ...newAssessment(date), title: name, variant: '一件装 | PP + PTFE',
  inputs: { ...exampleInputs, price: '199', landed: cost }, ...patch
});
const offer = (zip, price, asin = 'B000000001') => ({
  ...emptyOffer(), asin, zip, price, name: '对照', relation: 'direct', round: '上午',
  availability: 'regular', observed: date, evidence: '已确认同一规格，税前含运单件'
});

test('横向对照保留输入顺序，待核报价不视为亏损，不同采样不汇总中位价', () => {
  const a = product('产品 1', '', { offers: [
    offer('02108', 180), offer('02108', '180.01', 'B000000002'), offer('90210', 200)
  ] });
  const b = product('产品 2', '40'), c = product('产品 3', '60'), d = product('产品 4', '70');
  const m = compareAssessments([a, b, c, d]);
  assert.deepEqual(m.totals, {
    records: 4, withEvidence: 1, withCost: 3, tested: 3, resilient: 1, blockedLots: 0, shippingWarnings: 0
  });
  assert.deepEqual(portfolioSections(m)[0].rows.map(r => r.at(-1)), ['待核到仓价', '组合达标', '组合未达标', '基准未达标']);
  assert.deepEqual(portfolioSections(m)[3].rows.slice(0, 2).map(r => r.slice(1, 5)), [
    ['02108', '上午', '2 条', '$180.005'], ['90210', '上午', '1 条', '$200.00']
  ]);
  const md = portfolioMarkdown(m);
  assert.equal(m.entries[0].comparison.split, true);
  assert.ok(md.indexOf('产品 1') < md.indexOf('产品 2'));
  assert.doesNotMatch(md, /一件装 \| PP|NaN|undefined|Infinity/);
  assert.match(md, /一件装 &#124; PP/);
  assert.equal(portfolioMetrics(compareAssessments([a])).at(-1)[1], '待核算');
});

test('首批、常态与包装分开核对，分摊采用实际批次件数，触发条件不会被高单价掩盖', () => {
  const a = product('配置 A', '', {
    sourcing: { mode: 'batch', fx: 7, units: 10, factoryCny: 350, freight: 100, other: 0, inbound: 0, customs: 0 },
    advertising: { spendLimit: 150, conversionRate: 5 },
    launch: { minimumUnits: 10, setup: 300, cashLimit: 1500, lossLimit: 1000, exitFee: 0, recovery: 0 }
  });
  const b = product('配置 B', '', { parcel: { length: 54, width: 50, height: 38, weight: 12, basis: 'estimate' } });
  const m = compareAssessments([a, b]);
  assert.equal(m.totals.blockedLots, 1);
  assert.equal(m.totals.shippingWarnings, 1);
  const md = portfolioMarkdown(m);
  for (const fragment of ['¥282.59', '¥388.64', '$1.49', '$50.37', '数量条件冲突', '8 件', '$30.63 / −$0.63',
    '$29.98 / $0.02', '假设装箱', '没有符合条件的同日站内报价']) assert.ok(md.includes(fragment), fragment);
  assert.equal(a.inputs.landed, '');
  assert.equal(a.launch.quantity, undefined);
});

test('对照报告标记重复记录、日期和费率差异，不泄露备注与网页正文，不解释为独立样本', () => {
  const first = product('<b>申请|[查看](https://example.org)</b>', '', {
    assumptions: '内部敏感备注', offers: [{ ...offer('02108', '100'), round: '<a>|[url](abc)', evidence: '内部证据原文' }]
  });
  const second = product('Y', '', { asOf: '2025-12-02', inputs: { ...exampleInputs, adRate: 22 } });
  const m = compareAssessments([first, second, first]);
  const md = portfolioMarkdown(m);
  assert.match(md, /编号 01 和 03 内容完全相同/);
  assert.match(md, /分析日期不同/);
  assert.match(md, /目标贡献条件不同/);
  assert.doesNotMatch(md, /内部敏感备注|内部证据原文|<b>|<a>|\[查看\]|https:/);
  for (const block of md.split('\n\n').filter(block => block.startsWith('|'))) {
    const widths = new Set(block.split('\n').map(row => row.split('|').length));
    assert.equal(widths.size, 1, block);
  }
  assert.throws(() => compareAssessments([]), /30/);
  assert.throws(() => compareAssessments(Array(31).fill(first)), /30/);
  assert.throws(() => compareAssessments([first, { ...second, market: 'CA' }]), /第 2 份/);
});

test('命令行多款对照与浏览器共用一份报告，阻止覆盖和错误文件导致的部分输出', t => {
  const dir = mkdtempSync(join(tmpdir(), 'amazon-portfolio-test-'));
  const cli = fileURLToPath(new URL('../workbuddy/connector/skills/amazon-us-competition/scripts/evaluate.mjs', import.meta.url));
  const builder = fileURLToPath(new URL('../scripts/build-amazon-offline.mjs', import.meta.url));
  const run = (tool, ...args) => spawnSync(process.execPath, [tool, ...args], { cwd: dir, windowsHide: true, encoding: 'utf8' });
  const save = (name, value) => writeFileSync(join(dir, name), value);
  const exists = name => existsSync(join(dir, name));
  t.after(() => {
    for (const name of ['a.json', 'b.json', 'compare.md', 'partial.md', 'malformed.json', 'bad.html', 'ready.html']) {
      if (exists(name)) unlinkSync(join(dir, name));
    }
    rmdirSync(dir);
  });
  const inputs = [product('甲', '60'), product('乙', '45')];
  save('a.json', JSON.stringify(inputs[0]));
  save('b.json', JSON.stringify(inputs[1]));
  const expected = portfolioMarkdown(compareAssessments(inputs));
  const compare = (...args) => run(cli, '--compare', ...args);
  assert.equal(compare('a.json', 'b.json').stdout, expected);
  assert.equal(compare('a.json', 'b.json', 'compare.md').status, 0);
  assert.equal(readFileSync(join(dir, 'compare.md'), 'utf8'), expected);
  assert.match(compare('b.json', 'a.json', 'compare.md').stderr, /已存在/);
  assert.equal(readFileSync(join(dir, 'compare.md'), 'utf8'), expected);
  assert.match(compare('a.json').stderr, /2 至 30/);
  assert.match(compare(...Array(31).fill('a.json')).stderr, /2 至 30/);
  save('malformed.json', Uint8Array.of(0x80));
  assert.match(compare('a.json', 'malformed.json', 'partial.md').stderr, /第 2 份.*UTF-8/);
  assert.equal(exists('partial.md'), false);
  assert.match(run(builder, 'bad.html', 'malformed.json').stderr, /UTF-8/);
  assert.equal(exists('bad.html'), false);
  save('malformed.json', '{"title":"a","title":"b"}');
  assert.match(compare('malformed.json', 'b.json').stderr, /重复字段/);
  assert.match(run(builder, 'bad.html', 'malformed.json').stderr, /重复字段/);
  assert.equal(exists('bad.html'), false);
  const built = run(builder, 'ready.html', 'a.json', 'b.json');
  assert.equal(built.status, 0, built.stderr);
  const html = readFileSync(join(dir, 'ready.html'), 'utf8');
  assert.match(html, /local\/public\/amazon-results.js/);
  assert.match(html, /data-compare-all/);
});

test('美国自发货对照保留独立邮区、可选体积价、尺寸费、缺测和过期资料', () => {
  const samples = [product('小件','40',{ parcel:{ length:28, width:26, height:26, weight:5.5 } }),
    product('重货','50',{ parcel:{ length:54, width:50, height:38, weight:12, basis:'measured' } }),
    product('部分','30',{ parcel:{ length:54 } }), product('空白')];
  const model = compareAssessments(samples);
  const postal = portfolioSections(model).find(p => p.title === '美国自发货商业邮费');
  assert.equal(postal.rows.length,3);
  assert.deepEqual(postal.rows[0],['01','假设装箱 · 历史','13 lb / 0.70 ft³','$15.53 / $10.65','$21.37 / $15.81','$31.86 / $22.62','$0.00']);
  assert.deepEqual(postal.rows[1],['02','实测装箱 · 历史','48 lb','$69.93','$115.67','$174.15','$21.00']);
  assert.match(postal.rows[2].at(-1),/补齐/);
  assert.match(portfolioMarkdown(model), /USPS Ground Advantage/);
  assert.ok(!portfolioSections(compareAssessments([product('空白')])).some(p => p.title === postal.title));
});
