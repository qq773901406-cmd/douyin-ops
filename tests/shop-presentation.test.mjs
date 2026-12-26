import test from 'node:test';
import assert from 'node:assert/strict';
import { csvText } from '../public/workspace-ui.js';
import {
  newProduct, validateProduct, productProfit, productExportRows, productCostNote,
  productDraftMedia, productDraftWarning, productDraftImages, withoutDraftImage
} from '../workbuddy/connector/lib/shop-products.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';

const sample = extra => ({ ...newProduct(), id: 'paper', title: '收纳架', currency: 'USD', price: '29.90', cost: '20', shipping: '10', feeRate: '12', ...extra });
const pic = (path, usage) => ({ path, name: '商品.png', ...(usage ? { usage } : {}) });

test('普通单件按十进制核算，保留真实零和旧版小额单位成本', () => {
  const result = productProfit(sample({ price: '0.3', cost: '.1', shipping: '.2', feeRate: '0' }));
  assert.equal(result.profit, 0);
  assert.equal(result.totalCost, .3);
  assert.equal(result.margin, 0);
  assert.equal(productProfit(sample({ cost: '1e-4', price: '1.5', shipping: '0', feeRate: '0' })).totalCost, .0001);
  const max = productProfit(sample({ price: '100000000', cost: '100000000', adCost: '100000000', packaging: '100000000', shipping: '100000000', feeRate: '100', returnRate: '100' }));
  assert.equal(max.margin, -500);
  assert.equal(max.profit, -500000000);
  assert.equal(productProfit(sample({ price: '0.01', cost: '.00', shipping: '.00', feeRate: '.01' })).fee, .000001);
});

test('内部导出带全费用和所用假设，负利润可直接计算，未确认值保持空白', () => {
  const detail = sample({ packaging: '1.2', adCost: '3', returnRate: '2.5', supplier: '供货单位' });
  const [labels, row, partial, unknown] = productExportRows([detail, sample(), sample({ shipping: '' })]);
  assert.ok([row, partial, unknown].every(item => item.length === labels.length));
  assert.deepEqual(labels.slice(0, 11), ['商品', '状态', '币种', '售价', '采购', '运费', '平台费率%', '估算利润', '估算利润率%', '供应商', '报告日期']);
  assert.deepEqual(row.slice(11), ['1.2', '3', '2.5', 3.588, .7475, 38.5355, '费用已录入']);
  assert.equal(row[7], -8.64); assert.equal(row[8], -28.88);
  assert.match(csvText([row]), /,"-8\.64","-28\.88",/);
  assert.match(partial.at(-1), /广告.*暂按零/);
  assert.equal(unknown[7], ''); assert.equal(unknown.at(-2), '');
  assert.match(unknown.at(-1), /待补充运费/);
  assert.match(productCostNote(sample({ price: '0' })), /核对售价/);
  assert.match(productCostNote(sample({ cost: 'NaN' })), /采购/);
  assert.doesNotMatch(productCostNote(sample({ packaging: 0, adCost: 0, returnRate: 0 })), /未填/);
});

test('文本导出防止空白、全角与不可见字符干扰，转义换行双引号，保留负数', () => {
  for (const v of ['=3+4', '  =3', '＠test', '　＋10', '\uFEFF\t@abc', '\u200b-abc', '\ttext', '\n换行', '\u0000 =1', '-2.5']) {
    assert.equal(csvText([[v]]), "\uFEFF\"'" + v + '"');
  }
  assert.equal(csvText([['原文，"标题"\n第二行', '换,行'], [null, undefined, NaN, Infinity, 0, -1.5]]),
    '\uFEFF"原文，""标题""\n第二行","换,行"\r\n"","","","","0","-1.5"');
});

test('旧卡片和内部卡片保留但不自动进入素材，公开卡优先级高于原图', () => {
  const old = pic('D:/store/private.png'), internal = pic('x/report.png', 'research');
  const original = pic('original.png'), show = pic('display.png', 'showcase');
  const p = sample({ images: [original], cards: [old, internal] });
  let result = productDraftMedia(p);
  assert.equal(result.source, 'images');assert.deepEqual(result.images, [original]);assert.equal(result.excluded, 2);
  p.cards.push(show);
  const normalized = normalizeState({ schemaVersion: 5, products: [p] }).products[0];
  assert.deepEqual(normalized.cards, [old, internal, show]);
  result = productDraftMedia(normalized);
  assert.equal(result.source, 'showcase');assert.deepEqual(result.images, [show]);assert.deepEqual(result.originals, [original]);
  assert.equal(productDraftMedia({ ...p, images: [], cards: [old, internal] }).source, 'none');
  assert.equal(productDraftMedia({ ...p, images: [], cards: [pic('D:\\STORE\\PRIVATE.png','showcase')] }, [p]).images.length, 0);
  assert.equal(productDraftMedia({ ...p, images: [pic('D:\\STORE\\PRIVATE.png')], cards: [] }, [p]).images.length, 0);
  assert.equal(validateProduct(sample({ cards: [pic('x','private')] })).cards[0].usage, undefined);
  assert.equal(validateProduct(sample({ images: [show] })).images[0].usage, undefined);
});

test('旧草稿风险提示只检查已关联素材，不改变已有内容', () => {
  const p = sample({ cards: [pic('report.png'), pic('show.png', 'showcase')] });
  const draft = { sourceProductId: p.id, images: ['primary.png', 'report.png'], asset: 'primary.png', pubTitle: '研究稿' };
  const copy = structuredClone(draft);
  assert.match(productDraftWarning(draft, [p]), /内部研究卡/);
  assert.deepEqual(draft, copy);
  assert.equal(productDraftWarning({ ...draft, images: ['show.png'] }, [p]), '');
  assert.match(productDraftWarning({ sourceProductIds: [p.id], pubTitle: '2026-01-10 选品研究汇总' }, [p]), /利润率/);
  assert.equal(productDraftWarning({ sourceProductIds: [p.id], pubTitle: '2026-01-10 商品选品清单' }, [p]), '');
});

test('移除旧图只改编辑副本，主图和检查标记同步，保留独立手填路径', () => {
  const p = sample({ cards: [pic('private.png', 'research'), pic('show.png', 'showcase')] });
  const draft = { sourceProductId: p.id, format: '图文', status: '可发布', ck1: true, ck2: true, ck3: true,
    asset: 'PRIVATE.png', cover: '旧封面', images: ['private.png', { path: 'show.png' }] };
  const copy = structuredClone(draft);
  const rows = productDraftImages(draft, [p]);
  assert.deepEqual(rows.map(({ primary, internal }) => [primary, internal]), [[true,true],[false,false]]);
  const removed = withoutDraftImage(draft, 0);
  assert.equal(removed.status, '待检查'); assert.equal(removed.asset, 'show.png'); assert.equal(removed.cover, '');
  assert.ok(!removed.ck1 && !removed.ck2 && !removed.ck3);
  assert.equal(productDraftWarning(removed, [p]), '');
  assert.equal(withoutDraftImage(removed, 0).asset, '');
  assert.equal(withoutDraftImage({ ...draft, asset: 'new.png' }, 0).asset, 'new.png');
  assert.deepEqual(draft, copy);
  for (const index of [-1, 2, .5, NaN]) assert.throws(() => withoutDraftImage(draft, index));
});
