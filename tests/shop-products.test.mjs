import test from 'node:test';
import assert from 'node:assert/strict';
import { newProduct, validateProduct, productProfit, parseProductReports, findProductImageDraft } from '../workbuddy/connector/lib/shop-products.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { moveToTrash, restoreTrash } from '../workbuddy/connector/lib/workspace-actions.mjs';

const product = extra => ({ ...newProduct(), id: 'sample', title: '收纳包', price: '100', cost: '30', shipping: '10', feeRate: '5', ...extra });
const report = (price, cost = '$5') => parseProductReports('收纳包', { pricing: `| 建议定价 | ${price} |\n| 货源成本 | ${cost} |` }, '2026-10-15');

test('利润包含固定费用、平台费和退货预留', () => {
  assert.deepEqual(productProfit(product({ packaging: '2', adCost: '8', returnRate: '3' })), { price: 100, fee: 5, reserve: 3, totalCost: 58, profit: 42, margin: 42 });
});
test('未填写必需费用时不显示利润', () => {
  for (const key of ['price', 'cost', 'shipping', 'feeRate']) assert.equal(productProfit(product({ [key]: '' })), null);
  assert.equal(productProfit(product({ price: '0' })), null);
});
test('非法费用和比例不会产生误导性的实时利润', () => {
  for (const extra of [{ adCost: '-10' }, { returnRate: '101' }, { packaging: 'abc' }, { cost: '-1' }, { feeRate: 'NaN' }, { shipping: ' ' }]) assert.equal(productProfit(product(extra)), null, JSON.stringify(extra));
});
test('支持明确的价格及千位分隔符', () => {
  assert.equal(report('$1,299.90').price, '1299.90');
  assert.equal(report('USD 29.90').price, '29.90');
  assert.equal(report('29.90 美元').price, '29.90');
});
test('区间、负数及不明确的价格留空待核实', () => {
  for (const price of ['$10–20', '$10-$20', '-$5', '$-5', '约 $20', '$19.99（原价 $29.99）', '1,99', '12.3.4']) assert.equal(report(price).price, '', price);
  assert.match(report('$10–20').notes, /价格.*留空/);
});
test('表格空白价格列不会误读备注列', () => {
  const p = parseProductReports('收纳包', { pricing: '| 建议定价 | | 参考 $99 |\n| 货源成本 | $5 |' });
  assert.equal(p.price, '');
});
test('不同币种的采购成本留空', () => {
  const p = report('$29.9', 'CNY 10');
  assert.equal(p.currency, 'USD'); assert.equal(p.cost, ''); assert.match(p.notes, /币种不同/);
});
test('中英文币种、全角符号和货币后缀按单元格识别', () => {
  for (const [price, cost, currency] of [
    ['US$ ２９.９０', '5 美金', 'USD'], ['29.90 欧元', '€5', 'EUR'],
    ['29.90 英镑', 'GBP 5', 'GBP'], ['RMB 29.90', '5 元', 'CNY'],
    ['￥29.90 日元', 'JP¥5', 'JPY'], ['CN¥29.90', '5 人民币', 'CNY']
  ]) {
    const p = report(price, cost);
    assert.deepEqual([p.price, p.cost, p.currency], ['29.90', '5', currency], price);
  }
  for (const cost of ['10 元', '10 欧元', '10 英镑', '10 日元']) {
    const p = report('29 美元', cost);
    assert.equal(p.cost, '', cost);
    assert.equal(productProfit({ ...p, shipping: '0', feeRate: '0' }), null);
  }
});
test('单格内币种互相矛盾、超限或带有模糊单位时都留空', () => {
  for (const price of ['$20 人民币', 'CNY 10 USD', '¥20 欧元', '£20 USD', 'USD 20/件', '100,000,001', '0'.repeat(31) + '1']) {
    const p = report(price);
    assert.equal(p.price, '', price); assert.match(p.notes, /留空/);
  }
  assert.equal(report('$20', '€20日元').cost, '');
  assert.match(report('20', '5').notes, /未标币种.*USD/);
  assert.match(report('¥20', '￥10').notes, /确认是否为日元/);
});
test('商品保存和利润预览一致拒绝隐式类型转换、截断及数值下溢', () => {
  for (const cost of ['0x10', '0b11', true, [5], {}, '0'.repeat(30) + '9', '3e-999']) {
    assert.throws(() => validateProduct(product({ cost })), /费用/);
    assert.equal(productProfit(product({ cost })), null);
  }
  assert.equal(validateProduct(product({ cost: '2.5e1' })).cost, '2.5e1');
  assert.equal(productProfit(product({ cost: 0, shipping: 0, feeRate: 0 })).margin, 100);
});
test('日期必须真实存在，允许闰日', () => {
  assert.equal(validateProduct(product({ sourceDate: '2024-02-29' })).sourceDate, '2024-02-29');
  for (const date of ['2025-02-29', '2026-13-01', '2026-02-30']) assert.throws(() => validateProduct(product({ sourceDate: date })), /日期/);
});
test('报价冲突时不随第一行选取价格，相同数值的不同小数位可以合并', () => {
  const parse = pricing => parseProductReports('样品', { pricing });
  const row = parse('| 建议售价 | USD 19.90 |\n| 售价 | $20 |\n| 进货价 | 5 元 |\n| 采购成本 | $5 |');
  assert.equal(row.price, ''); assert.equal(row.cost, '');
  assert.match(row.notes, /多个报价/);
  assert.equal(parse('| 售价 | $20.00 |\n| 建议售价 | 020 USD |').price, '20.00');
  assert.equal(parse('| 售价 | 9.50 USD |\n| 售价 | 9.50–20 USD |').price, '');
});
test('截断价格表时只采用完整行，金额后仍有数字或单位则不采用', () => {
  const cut = '| 进货价 | $12';
  const prefix = '| 售价 | $100 |\n'.padEnd(12000 - cut.length - 1, 'x') + '\n' + cut;
  for (const rest of ['9.90 |', ' 元 |', '–16 |']) {
    const p = parseProductReports('样品', { pricing: prefix + rest });
    assert.equal(p.price, '100');
    assert.equal(p.cost, '');
    assert.ok(p.documents.pricing.length <= 12000);
    assert.match(p.notes, /完整行/);
  }
  assert.equal(parseProductReports('样品', { pricing: prefix + '\n注释' }).cost, '12');
});
test('货源链接必须是可解析的 HTTP 地址', () => {
  assert.equal(validateProduct(product({ supplierUrl: 'https://example.com/product/1' })).supplierUrl, 'https://example.com/product/1');
  for (const url of ['https://', 'http://bad host', 'javascript:alert(1)']) assert.throws(() => validateProduct(product({ supplierUrl: url })), /链接/);
});
test('兼容旧工作区且拒绝更高版本和重复编号', () => {
  assert.equal(normalizeState({ schemaVersion: 4 }).schemaVersion, 5);
  assert.deepEqual(normalizeState({}).products, []);
  assert.throws(() => normalizeState({ schemaVersion: 99 }), /升级/);
  assert.throws(() => normalizeState({ products: [product(), product()] }), /重复/);
});
test('商品回收和恢复保持完整报告与素材引用', () => {
  const state = normalizeState({ products: [product({ documents: { analysis: '原始报告' }, images: [{ name: 'a.png', path: '/uploads/a.png' }] })] });
  const before = structuredClone(state.products[0]);
  const deleted = moveToTrash(state, 'products', 'sample');
  assert.equal(state.products.length, 0);
  restoreTrash(state, deleted.id);
  assert.deepEqual(state.products[0], before); assert.equal(state.trash.length, 0);
});
test('商品图文只复用同平台未发布的图文草稿', () => {
  const draft = { sourceProductId: 'sample', platform: 'douyin', status: '待人工准备', format: '图文' };
  const rows = [{ ...draft, id: 'video', format: '视频', sourceVideoId: 'v' }, { ...draft, id: 'published', status: '已发布' }, { ...draft, id: 'other', platform: 'instagram' }, { ...draft, id: 'image' }];
  assert.equal(findProductImageDraft(rows, 'sample', 'douyin').id, 'image');
  assert.equal(findProductImageDraft(rows, 'sample', 'facebook'), undefined);
});

test('识别单列币种、独立金额列和表头货币，人民币成本不会按美元算利润', () => {
  const read = pricing => parseProductReports('样品', { pricing });
  const mixed = read('| 售价 | 199 | USD |\n| 进货价 | 120 | CNY |');
  assert.deepEqual([mixed.price, mixed.cost, mixed.currency], ['199','','USD']);
  assert.match(mixed.notes, /币种不同/);
  assert.equal(productProfit({ ...mixed, shipping: '0', feeRate: '0' }), null);
  for (const newline of ['\n','\r\n','\r']) {
    const rows = ['项目 | 币种 | 金额 | MOQ | 备注', ':---|:---:|---:|---|---',
      '售价 | 日元 | ￥199 | 10 | 蓝色', '进价 | JPY | 120 | 20 | 1000g'];
    const p = read(rows.join(newline));
    assert.deepEqual([p.price,p.cost,p.currency], ['199','120','JPY']);
    assert.doesNotMatch(p.notes, /暂按|留空/);
  }
  for (const heading of ['金额（欧元）','单价 [EUR]','PRICE / EUR','EUR','Amount EUR','价格：€']) {
    const p = read('| 项目 | ' + heading + ' | 说明 |\n|---|---|---|\n| **售价** | **29.00** | Retail launch |\n|采购价|12|优先|');
    assert.deepEqual([p.price,p.cost,p.currency], ['29.00','12','EUR'], heading);
  }
});

test('额外的报价、缺失的金额、单位冲突和表内不支持的货币不会取第一列计算', () => {
  for (const pricing of [
    '|售价|$99|$109|', '|售价|99|129|', '|售价|99|CNY|USD|', '|售价|$99|人民币|',
    '|售价|99|单位: CNY 15|', '|售价|99|活动价 69|', '|售价|99|参考价99元|',
    '|售价|99|CAD|', '|售价|99|/件|', '|售价|1**2**|',
    '项目|金额|币种\n---|---|---\n售价|99|港币', '项目|金额（欧元）|备注\n---|---|---\n售价|$99|样品',
    '项目|金额|备注\n---|---|---\n售价||$99', '项目|价格（万元）\n---|---\n售价|9',
    '项目|USD|CNY\n---|---|---\n售价|99|700', '项目|CAD|说明\n---|---|---\n售价|99|现货'
  ]) {
    const p = parseProductReports('样品', { pricing });
    assert.equal(p.price, '', pricing);
    assert.match(p.notes, /留空/, pricing);
  }
  for (const note of ['1000g','Retail launch','可选 3 色','MOQ 10 件','蓝色','以报价单为准']) {
    const p = parseProductReports('样品', { pricing: '|售价|USD 99|' + note + '|' });
    assert.equal(p.price,'99',note);
  }
});

test('价格表跳过注释与围栏内的旧示例，不把上一份表头继承到下一份表中', () => {
  const pricing = ['<!--','|售价|$129|','-->','```markdown','|采购成本|$999|','```',
    '~~~~','|售价|$799|','~~~','|售价|$299|','~~~~',
    '|项目|金额(GBP)|','|---|---|','|售价|25|','','|进货价|5|CNY|'].join('\n');
  const p = parseProductReports('样品', { pricing });
  assert.deepEqual([p.price,p.currency,p.cost],['25','GBP','']);
  assert.match(p.notes,/币种不同/);
  assert.equal(p.documents.pricing,pricing);
  const old = parseProductReports('样品', { pricing: '<!-- a --> <!--\n|售价|129|\n-->' });
  assert.equal(old.price, '');
  const partial = '|采购成本|120';
  const clipped = '|售价|$99|\r'.padEnd(11999 - partial.length, 'x') + '\r' + partial + '0|';
  const short = parseProductReports('样品', { pricing: clipped });
  assert.deepEqual([short.price,short.cost],['99','']);
});
