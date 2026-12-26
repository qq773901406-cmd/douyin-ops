import test from 'node:test';
import assert from 'node:assert/strict';
import { exampleInputs } from '../shared/amazon-economics.mjs';
import { analyzeAssessment, newAssessment, parseAsin, parseAssessment, decodeAssessmentFile, normalizeAssessment, emptyOffer, maxOffers, maxBytes } from '../shared/amazon-assessment.mjs';
import { assessmentMarkdown, comparisonText, priceBound, adBound } from '../shared/amazon-markdown.mjs';

const date = '2025-12-01';
const raw = (offers = []) => ({
  ...newAssessment(date), title: '样品', variant: '1/2 英寸 PP + PTFE，一件装', inputs: { ...exampleInputs }, offers
});
const offer = (asin, price = '199', patch) => ({
  ...emptyOffer(), name: '示例款', price, asin, observed: date, relation: 'direct',
  availability: 'regular', zip: '02108', round: '上午', evidence: 'PP 与 PTFE，单件，含运费', ...patch
});

test('仅借用有效 USD 售价，不把采购、运费或非美元金额当作亚马逊已核费用', () => {
  const product = { title: '样品', price: '199.90', cost: '100', shipping: '10', feeRate: '12' };
  assert.equal(newAssessment(date, { ...product, currency: 'CNY' }).inputs.price, '');
  assert.equal(newAssessment(date, product).inputs.price, '');
  const input = newAssessment(date, { ...product, currency: 'USD' }).inputs;
  assert.equal(input.price, '199.90');
  assert.deepEqual(Object.values(input).filter(Boolean), ['199.90']);
  assert.equal(newAssessment(date, { ...product, price: '12.355', currency: 'USD' }).inputs.price, '');
});

test('ASIN 及美国站链接标准化，拒绝其他站点、伪装域名和不一致引用', () => {
  const id = 'B0000000AA';
  for (const value of [id.toLowerCase(), 'https://amazon.com/abc/dp/B0000000aa/ref=test?tag=foo',
    'https://www.amazon.com/gp/product/' + id, 'https://m.amazon.com/gp/aw/d/' + id]) assert.equal(parseAsin(value), id);
  for (const value of ['https://www.amazon.com.evil.test/dp/' + id, 'https://amazon.co.uk/dp/' + id,
    'https://evil.test@amazon.com/dp/' + id, 'https://www.amazon.com/dp/' + id + 'Z', 'B00?00A0A1', 'x', [], {}]) {
    assert.throws(() => parseAsin(value), /ASIN|网址/);
  }
  assert.throws(() => normalizeAssessment(raw([offer(id, 200, { url: 'https://www.amazon.com/dp/B0000000A2' })])), /不一致/);
  const entry = normalizeAssessment(raw([offer('', 200, { url: 'https://www.amazon.com/dp/B0000000AA?tag=test' })])).offers[0];
  assert.equal(entry.asin, id);
  assert.equal(entry.url, '');
});

test('仅统计明确的分析当日站内同规格报价，保留站外与旧报价的跟价上限', () => {
  const rows = [
    offer('B000000001', 199), offer('B000000002', 249), offer('B000000003', 300),
    ...['brand', 'tracker', 'retail', 'archive'].map(source => offer('B000000004', 138.9, { source })),
    offer('B000000005', 129, { relation: 'adjacent' }), offer('B000000006', 100, { observed: '2025-11-30' }),
    offer('B000000007', 99, { evidence: '' }), offer('B000000008', ''), offer('', 50)
  ];
  const r = analyzeAssessment(raw(rows));
  assert.deepEqual(r.comparison, { count: 3, min: 19900, max: 30000, median: 24900, delta: 2008 });
  assert.equal(r.rows[3].ceiling, 3667);
  assert.ok(r.rows.slice(3).every(row => row.reason));
  assert.match(comparisonText(r.comparison), /高 20\.08%/);
  assert.equal(analyzeAssessment({ ...raw(rows), variant: '' }).comparison.count, 0);
});

test('子 ASIN 与父体分别去重，冲突记录整组排除且不受导入顺序影响', () => {
  const parent = 'B0000000AA';
  const group = [offer('B000000001', '199.00'), offer('B000000001', 199, { parent }), offer('B000000002', 199, { parent }),
    offer('B000000003', 150), offer('B000000003', 120), offer('B000000004', '200.01')];
  const r = analyzeAssessment(raw(group));
  assert.equal(r.comparison.count, 2);
  assert.equal(r.comparison.median, 19950.5);
  assert.match(comparisonText(r.comparison), /199\.505/);
  assert.match(r.rows[1].reason, /重复/);
  assert.match(r.rows[2].reason, /父体/);
  assert.match(r.rows[3].reason, /冲突/);
  assert.deepEqual(analyzeAssessment(raw(group.toReversed())).comparison, r.comparison);
  assert.equal(analyzeAssessment(raw([...group, offer('B000000005', 111, { parent })])).comparison.count, 1);
  assert.equal(analyzeAssessment(raw([offer('B000000001', 100, { parent }), offer('B000000001', 100, { parent: 'B00000000B' })])).comparison.count, 0);
});

test('同批只在有条件优惠、参考或未填价行出现的父体也用于去重，优惠价本身不纳入', () => {
  const parent = 'B0000000AA', id = 'B000000001', b = 'B000000002';
  const sibling = offer(b, 199, { parent });
  const first = offer(id, 199);
  for (const extra of [
    offer(id, 109, { parent, availability: 'conditional' }),
    offer(id, 129, { parent, relation: 'reference' }),
    offer(id, '', { parent }),
    offer(id, 199, { parent, evidence: '' })
  ]) {
    for (const rows of [[first, extra, sibling], [sibling, first, extra], [extra, sibling, first]]) {
      const r = analyzeAssessment(raw(rows));
      assert.equal(r.comparison.count, 1);
      assert.equal(r.comparison.median, 19900);
      assert.equal(r.rows.filter(row => row.reason === '同父体重复').length, 1);
      assert.ok(r.rows[rows.indexOf(extra)].reason);
      assert.equal(analyzeAssessment(raw([...rows, offer('B000000003', 159, { parent })])).comparison.count, 0);
    }
    for (const patch of [{ zip: '90210' }, { round: '晚间' }, { source: 'tracker' }, { observed: '2025-11-11' }]) {
      assert.equal(analyzeAssessment(raw([first, sibling, { ...extra, ...patch }])).comparison.count, 2);
    }
  }
});

test('核价排除被当作可售子体的父体，保留真正子体，同批冲突不波及其他组', () => {
  const parent = 'B0000000AA', id = 'B000000001';
  for (const pair of [[offer(parent), offer(id, 159, { parent })], [offer(id, 159, { parent }), offer(parent)]]) {
    const r = analyzeAssessment(raw(pair));
    assert.equal(r.comparison.count, 1);
    assert.equal(r.comparison.median, 15900);
    assert.match(r.rows.find(row => row.asin === parent).reason, /父体.*子/);
  }
  assert.equal(analyzeAssessment(raw([offer(parent, 199, { parent })])).comparison.count, 0);
  assert.equal(analyzeAssessment(raw([offer(parent), offer('', '', { parent })])).comparison.count, 0);
  const separate = analyzeAssessment(raw([offer(parent), offer(id, 159, { parent, round: '下午' })]));
  assert.deepEqual(separate.priceGroups.map(g => g.comparison.count), [1, 1]);
  assert.equal(analyzeAssessment(raw([offer(parent, 199, { parent: id }), offer(id, 139, { parent })])).comparison.count, 0);
});

test('同批子体有两个普通价时无法用同父体的剩余低价代替，另一父体仍可统计', () => {
  const parent = 'B0000000AA', id = 'B000000001';
  for (const extra of [{ parent }, { evidence: '' }, { name: '' }]) {
    const rows = [offer(id, 155, { parent }), offer(id, 169, extra), offer('B000000002', 129, { parent }),
      offer('B000000003', 189, { parent: 'B0000000BB' })];
    const result = analyzeAssessment(raw(rows));
    assert.equal(result.comparison.count, 1);
    assert.equal(result.comparison.median, 18900);
    assert.match(result.rows[0].reason, /冲突/);
    assert.match(result.rows[2].reason, /父体.*冲突/);
    assert.deepEqual(analyzeAssessment(raw(rows.toReversed())).comparison, result.comparison);
  }
  const conflict = analyzeAssessment(raw([offer(id, 159, { parent }),
    offer(id, 119, { parent: 'B0000000BB', availability: 'conditional' })]));
  assert.equal(conflict.comparison.count, 0);
  assert.match(conflict.rows[0].reason, /父体.*冲突/);
});

test('模板校验可往返，拒绝无效日期、境外币种、异常字段和过大文件', () => {
  const value = raw([offer('B000000001', '199.98')]);
  assert.deepEqual(parseAssessment('\uFEFF' + JSON.stringify(value)), value);
  assert.throws(() => parseAssessment('not-json'), /JSON/);
  assert.throws(() => parseAssessment('中'.repeat(200000)), /512/);
  for (const patch of [
    { asOf: '2025-02-29' }, { asOf: '2999-02-28' }, { market: 'CA' }, { currency: 'CNY' }, { schema: 'v9' },
    { title: ['bad'] }, { inputs: { price: '20', priceCny: '10' } }, { offers: Array(maxOffers + 1).fill(emptyOffer()) },
    { offers: [offer('B000000001', 199, { observed: '2025-12-02' })] },
    { offers: [offer('B000000001', 199, { url: 'javascript:alert(1)', source: 'brand' })] },
    { offers: [offer('B000000001', 199, { source: '__proto__' })] }
  ]) assert.throws(() => parseAssessment(JSON.stringify({ ...value, ...patch })));
  assert.throws(() => parseAssessment('{"__proto__":{}}'), /字段/);
});

test('导入只解析完整 UTF-8 文件，识别同一对象内重复键、转义键和被浮点舍入的数字', () => {
  const data = raw([offer('B000000001', '199'), offer('B000000002', '201')]);
  data.title = '引号 "price": 1, "price": 2 和 { } \\ /[]';
  data.assumptions = '外部报价含 "offer" 和 3e5 等原文不作为数字';
  const source = JSON.stringify(data);
  const bytes = new TextEncoder().encode('\uFEFF' + source);
  assert.deepEqual(parseAssessment(decodeAssessmentFile(bytes)), data);
  const replace = text => source.replace('"price":"299"', text);
  for (const value of ['"price": 9, "price": 99', '"pr\\u0069ce" : 0, "price": "9"']) {
    assert.throws(() => parseAssessment(replace(value)), /重复字段/);
  }
  assert.throws(() => parseAssessment(source.replace('"offers":', '"offers": [], "offers":')), /重复字段/);
  assert.throws(() => parseAssessment(replace('"price":9.000000000000000003')), /精确/);
  assert.throws(() => parseAssessment(replace('"price":9e1')), /科学计数/);
  assert.throws(() => parseAssessment(replace('"price":0.' + '0'.repeat(180000) + '3')), /精确/);
  assert.equal(parseAssessment(replace('"price": 100.30')).inputs.price, '100.3');
  assert.equal(parseAssessment(replace('"price": 1000')).inputs.price, '1000');
  assert.throws(() => decodeAssessmentFile(Uint8Array.of(0x80)), /UTF-8/);
  assert.throws(() => decodeAssessmentFile(new Uint8Array(maxBytes + 1)), /512/);
});

test('导出 Markdown 保留证据边界，外部正文不能写入 HTML、跳转链接或额外表格列', () => {
  const sample = raw([offer('B000000001', 138.90, {
    name: 'abc|<img src=x>', evidence: '![x](file:///a)\n## 假标题 | [打开](javascript:alert)',
    url: 'https://example.org/xyz(1)?a=b&y=3', source: 'tracker'
  })]);
  sample.assumptions = '## 说明\n<script>alert(1)</script>';
  const md = assessmentMarkdown(sample);
  assert.match(md, /没有符合条件/);
  assert.match(md, /\$36\.67/);
  assert.match(md, /第三方跟踪/);
  assert.match(md, /xyz%281%29/);
  assert.doesNotMatch(md, /<img|<script|!\[x\]|\[打开\]|\n## 假标题|javascript:|NaN|Infinity/);
  assert.equal(md.split('\n').find(row => row.includes('abc')).split('|').length, 10);
  const sparse = raw();
  sparse.inputs = { price: 1 };
  assert.match(assessmentMarkdown(sparse), /待填写/);
  assert.doesNotMatch(assessmentMarkdown(sparse), /undefined/);
  const stressed = analyzeAssessment({ ...sample, inputs: { ...sample.inputs, landed: '300', adRate: '80' } }).economics;
  assert.match(priceBound(stressed, 'minimumPrice'), /不可达/);
  assert.match(adBound(stressed.base), /不达标/);
});
