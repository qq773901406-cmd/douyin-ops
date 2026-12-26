import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyParcel, estimateParcel, normalizeParcel, parcelWarning, parcelRows } from '../shared/amazon-logistics.mjs';
import { analyzeAssessment, newAssessment, parseAssessment } from '../shared/amazon-assessment.mjs';
import { assessmentMarkdown } from '../shared/amazon-markdown.mjs';
import { exampleInputs } from '../shared/amazon-economics.mjs';

const parcel = (length, width, height, weight) => ({ length, width, height, weight });
const quotes = (dims, price = 19900) => estimateParcel(dims, price).quotes;
const labels = dims => quotes(dims).map(row => row.tier);
test('包装为可选项，未填写时兼容旧文件，部分填写不会凭空补数', () => {
  const data = newAssessment('2025-12-01');
  assert.equal(analyzeAssessment(data).logistics, null);
  assert.deepEqual(parseAssessment(JSON.stringify({ ...data, parcel: emptyParcel() })), data);
  const pending = analyzeAssessment({ ...data, parcel: { length: 12.5 } });
  assert.deepEqual(pending.logistics.missing, ['width','height','weight']);
  assert.deepEqual(pending.logistics.quotes, []);
  assert.match(assessmentMarkdown(pending.data), /请补齐外箱宽/);
  const unpriced = estimateParcel(parcel(28, 26, 26, 5.5), null);
  assert.equal(unpriced.quotes[0].shipping, null);
  assert.equal(unpriced.quotes[0].billedLb, 13);
  assert.equal(parcelRows(unpriced)[0][4], '缺售价');
  for (const raw of [{ height: -1 }, { length: '1e2' }, { weight: '0' }, { weight: 0.00001 }, { width: [2] }, { basis: 'fact' }, { inches: 8 }, null]) {
    assert.throws(() => normalizeParcel(raw));
  }
});
test('按长中短三边和大号标准 8 英寸、20 磅边界定档，不先四舍五入', () => {
  assert.deepEqual(labels(parcel(20.32, 45.72, 35.56, 9.071)), ['大号标准','大号标准']);
  assert.deepEqual(labels(parcel(20.321, 45.72, 35.56, 9.071)), ['小型大件','小型大件']);
  assert.deepEqual(labels(parcel(45.72, 20.32, 35.56, 9.072)), ['小型大件','小型大件']);
  assert.deepEqual(labels(parcel(38.1, 30.48, 1.905, .45)), ['小号标准','小号标准']);
  assert.deepEqual(labels(parcel(38.1, 30.48, 1.906, .45)), ['大号标准','大号标准']);
  assert.equal(quotes(parcel(38.1, 30.48, 1.905, .05))[0].billedLb, .125);
  assert.deepEqual(labels(parcel(52,24,23,22.679)), ['小型大件','小型大件']);
  assert.deepEqual(labels(parcel(52,24,23,22.68)), ['超出试算范围','超出试算范围']);
});
test('跨期的小中大件档位、薄包装的体积重最小边和超出 50 磅的处理', () => {
  assert.deepEqual(labels(parcel(71.12, 30, 12, 1)), ['小型大件','小型大件']);
  assert.deepEqual(labels(parcel(71.121, 30, 12, 1)), ['小型大件','中型大件']);
  assert.deepEqual(labels(parcel(100, 30, 12, 1)), ['大型大件','大型大件']);
  assert.deepEqual(labels(parcel(135, 30, 12, 1)), ['大型大件','超大型大件']);
  assert.deepEqual(labels(parcel(156, 30, 12, 1)), ['超出试算范围','超出试算范围']);
  const thin = quotes(parcel(76.2, 2, 1, 0.01))[0];
  assert.equal(thin.dim, 30 * 2 * 2 / 139);
  assert.equal(thin.billedLb, 1);
  const over = estimateParcel(parcel(56, 52, 40, 12), 29900);
  assert.ok(over.quotes[0].dim > 50 && over.pounds < 50);
  assert.equal(over.quotes[0].shipping, null);
  assert.equal(over.quotes[0].packaging, null);
  assert.match(parcelWarning(over, 3000), /重新核价/);
});
test('费率按美元售价的 10 和 50 分界，小号按 2oz、大号按 4oz 向上取档', () => {
  const small = parcel(10, 10, 1, .05), large = parcel(10, 10, 4, .1);
  for (const [price, expected] of [[999,262], [1000,351], [5000,351], [5001,377]]) assert.equal(quotes(small,price)[0].base,expected);
  assert.equal(quotes(large, 5000)[1].base,379);
  assert.equal(quotes(large, 5001)[1].base,435);
  assert.equal(quotes(parcel(10,10,10,.1), 5000)[1].base,401);
  assert.equal(quotes(parcel(10,10,10,1.36))[0].base,734);
  assert.equal(quotes(parcel(10,10,10,1.361))[0].base,785);
});
test('四款装箱示例复算配送费与可选包装服务，计费重和体积重分开', () => {
  for (const [dims, weight, peak, regular, optional] of [
    [parcel(23,20,18,2.1), 4.75, 862, 858, null], [parcel(28,26,26,5.5), 13, 1361, 1262, 168],
    [parcel(37,35,34,10.5), 24, 1794, 1706, 260], [parcel(54,50,38,12), 46, 2659, 2594, 404]
  ]) {
    const [a,b] = quotes(dims);
    assert.equal(a.billedLb, weight);
    assert.equal(b.billedLb, weight);
    assert.equal(a.shipping, peak);
    assert.equal(b.shipping, regular);
    assert.equal(a.packaging, optional);
    assert.equal(b.packaging, optional);
  }
});
test('显示费用冲突但不改变已填的履约费用和利润，保留假设标记与日期证据', () => {
  const data = { ...newAssessment('2026-01-15'), inputs: exampleInputs, parcel: parcel(54,50,38,12) };
  const analysis = analyzeAssessment(data);
  assert.equal(analysis.economics.base.ceiling,11352);
  assert.equal(analysis.logistics.volumeLitres,102.6);
  assert.match(parcelWarning(analysis.logistics, 3000),/包装费/);
  assert.match(parcelWarning(analysis.logistics, 2000),/配送费/);
  assert.equal(parcelWarning(analysis.logistics, 4000),'');
  const md = assessmentMarkdown(data);
  assert.match(md,/假设装箱/);
  assert.match(md,/\$26\.59/);
  assert.match(md,/2027-01-15/);
  assert.match(md,/GABBX6GZPA8MSZGW/);
  assert.doesNotMatch(md,/NaN|undefined|Infinity/);
});
