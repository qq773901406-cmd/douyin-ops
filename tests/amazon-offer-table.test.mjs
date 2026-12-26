import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, unlinkSync, rmdirSync } from 'node:fs';
import { offerHeader, previewOfferTable, offerColumns, recheckEntries, recheckDraft, recheckTable } from '../shared/amazon-offer-table.mjs';
import { newAssessment, emptyOffer, maxOffers, normalizeAssessment } from '../shared/amazon-assessment.mjs';
import { assessmentMarkdown } from '../shared/amazon-markdown.mjs';

const raw = () => ({ ...newAssessment('2025-12-10'), variant: '半英寸 PP 泵，一件装' });
const row = {
  name: 'Pump 1/2" PP', asin: 'b000000001', parent: '', source: '站内', relation: '同规格',
  observed: '2025-12-10', price: '$1,099.90', availability: '可购', zip: '02108', round: 'AM',
  keyword: 'test pump', page: '1', position: '2', placement: '自然', brand: 'Example', ratings: '1,201',
  url: 'https://www.amazon.com/dp/B000000001?tag=unused', evidence: '核过配置、运费和件数'
};
const line = patch => Object.keys(offerColumns).map(key => ({ ...row, ...patch })[key]).join('\t');
const source = patch => offerHeader + '\r\n' + line(patch);

test('复制 Excel 表头及数据无需另行转义英寸，保留前导零，字段与分析往返一致', () => {
  const initial = raw();
  const r = previewOfferTable(initial, '\uFEFF\n' + source({}) + '\r\n' + line({ keyword: 'new', price: 'USD 1099.90' }));
  assert.deepEqual(initial.offers, []);
  assert.deepEqual(r.lines, [3, 4]);
  assert.equal(r.additions[0].zip, '02108');
  assert.equal(r.additions[0].name, 'Pump 1/2" PP');
  assert.equal(r.additions[0].ratings, '1201');
  assert.equal(r.additions[0].price, '1099.90');
  assert.equal(r.additions[0].url, '');
  assert.equal(r.analysis.comparison.median, 109990);
  assert.equal(r.analysis.comparison.count, 1);
  assert.equal(r.analysis.searches.length, 2);
  assert.deepEqual(normalizeAssessment(r.analysis.data), r.analysis.data);
});

test('CSV 带英文表头、逗号、双引号和多行证据，错行按物理行号提示', () => {
  const csv = 'name,source,relation,price,evidence\n"Pump, 1/2""",brand,reference,"$1,234.50","A\nB"';
  const r = previewOfferTable(raw(), csv);
  assert.equal(r.additions[0].evidence, 'A\nB');
  assert.equal(r.additions[0].price, '1234.50');
  assert.equal(r.analysis.comparison.count, 0);
  assert.throws(() => previewOfferTable(raw(), csv + '\n\nB,brand,reference,19.990,A'), /第 5 行.*美元/);
  assert.throws(() => previewOfferTable(raw(), csv + '\nB,brand,reference,1,999.00,A'), /第 4 行列数/);
  assert.throws(() => previewOfferTable(raw(), csv.slice(0, -1)), /第 2 行引号未闭合/);
  assert.throws(() => previewOfferTable(raw(), csv + '\n"bad"text,brand,reference,1,A'), /引号后/);
});

test('未知来源、含混价格、无效链接、公式与错列整批拒绝，已填报价原样保留', () => {
  const current = previewOfferTable(raw(), source({})).analysis.data;
  const before = structuredClone(current);
  for (const patch of [
    { source: '' }, { source: '亚马逊吧' }, { relation: 'direct-ish' }, { relation: '' }, { relation: '__proto__' },
    { availability: '是' }, { observed: '12/10/25' }, { asin: '=123' }, { zip: '2108' },
    { asin: 'B000000002' }, { url: 'javascript:alert(1)' }, { ratings: '3.4k' }, { page: '-2' },
    ...['CAD 25', '¥99', 'USD', '€12', '$12-$19', '=123+2', '30.05$40', '9,90', '1,24,000', '1e2', '0', '.'].map(price => ({ price }))
  ]) {
    assert.throws(() => previewOfferTable(current, source({}) + '\n' + line(patch)), /第 3 行/);
  }
  assert.deepEqual(current, before);
  assert.throws(() => previewOfferTable(current, 'source,relation,name,型号\nbrand,reference,样品,样品'), /重复/);
  assert.throws(() => previewOfferTable(current, 'source,relation,unknown\nbrand,reference,样品'), /表头无法识别/);
  assert.throws(() => previewOfferTable(current, 'name,relation\n样品,reference'), /证据来源/);
  assert.throws(() => previewOfferTable(current, 'name,source\n样品,brand'), /可比程度/);
  assert.throws(() => previewOfferTable(current, 'source,relation,name\n,,\n'), /没有可添加/);
  assert.throws(() => previewOfferTable(current, source({ name: 'x\u0000' })), /无效字符/);
  assert.throws(() => previewOfferTable(current, '中'.repeat(180000)), /512/);
});

test('预览能反映对已填报价的影响，行数和总文件大小按合并后校验', () => {
  const original = previewOfferTable(raw(), source({})).analysis;
  const other = previewOfferTable(original.data, source({ price: '199' }));
  assert.equal(original.comparison.count, 1);
  assert.equal(other.offset, 1);
  assert.equal(other.analysis.comparison.count, 0);
  assert.match(other.analysis.rows[0].reason, /冲突/);
  const full = { ...raw(), offers: Array(maxOffers).fill(emptyOffer()) };
  assert.throws(() => previewOfferTable(full, source({})), /合计超过/);
  assert.throws(() => previewOfferTable(raw(), offerHeader + '\n' + Array(maxOffers + 1).fill(line({})).join('\n')), /最多导入/);
  const large = { ...emptyOffer(), name: '甲'.repeat(200), evidence: '乙'.repeat(800), source: 'brand', url: 'https://example.com/' + '中'.repeat(2000) };
  assert.throws(() => previewOfferTable({ ...raw(), offers: Array(45).fill(large) },
    'name,source,relation,evidence,url\n' + Array(30).fill([large.name, 'brand', 'reference', large.evidence, large.url].join(',')).join('\n')), /512/);
});

test('追加优惠行可确定已有普通价的父体关系，预览和报告保留来源与曝光', () => {
  const parent = 'B0000000AA';
  const sibling = { asin: 'B000000002', position: 3, url: '', parent };
  const initial = previewOfferTable(raw(), source({}) + '\n' + line(sibling)).analysis;
  assert.equal(initial.comparison.count, 2);
  const preview = previewOfferTable(initial.data, source({ parent, price: 99, availability: '有条件', position: 4 }));
  const { rows, comparison, searches, data } = preview.analysis;
  assert.equal(rows[0].reason, '');
  assert.match(rows[1].reason, /同父体重复/);
  assert.match(rows[2].reason, /优惠/);
  assert.deepEqual([searches[0].slots, searches[0].asins], [3, 2]);
  assert.equal(comparison.count, 1);
  assert.equal(comparison.median, 109990);
  assert.equal(initial.data.offers[0].parent, '');
  assert.equal(initial.data.offers.length, 2);
  const md = assessmentMarkdown(data);
  assert.match(md, /同父体重复/);
  assert.match(md, /有条件的优惠价/);
  const conflict = previewOfferTable(data, source({ price: '899', position: 5 })).analysis;
  assert.equal(conflict.comparison.count, 0);
  assert.equal(conflict.searches[0].slots, 4);
  assert.match(assessmentMarkdown(conflict.data), /同父体内有子 ASIN 价格冲突/);
});

test('按子体生成核价清单。旧报价不计入当日进度，同一父体下的不同子体仍各有入口', () => {
  const data = previewOfferTable(raw(), source({})).analysis.data;
  const first = { ...data.offers[0], parent: 'B099999999' };
  data.offers = [
    { ...first, source: 'archive' }, { ...first, observed: '2025-12-09' },
    { ...first, source: 'retail', asin: '', url: 'https://example.com/' },
    { ...first, asin: '0000078901', price: '', availability: 'unavailable' },
    { ...first, asin: '0000078901', round: 'PM', availability: 'conditional' },
    { ...first, asin: '0000078901', zip: '' }, { ...first, asin: 'B000000003', evidence: '' }
  ];
  const before = structuredClone(data);
  const queue = recheckEntries(data);
  assert.deepEqual(queue.map(({ asin, logged, pending, original }) => [asin, logged, pending, original]),
    [['B000000001', 0, null, 0], ['0000078901', 2, 5, 3], ['B000000003', 0, 6, 6]]);
  const draft = recheckDraft(first);
  assert.deepEqual(draft, { ...emptyOffer(), asin: first.asin, name: first.name });
  assert.deepEqual(data, before);
  assert.equal(recheckEntries({ ...data, offers: [draft] })[0].pending, 0);
  assert.throws(() => recheckDraft({ asin: '' }), /子 ASIN/);
  assert.throws(() => recheckDraft({ asin: 'https://example.com/dp/B000000001' }), /ASIN/);
});

test('TSV 只传递规范商品链接和保守默认值。第三方链接、内部名称、地区、成本与上次观察不会夹带', () => {
  const data = previewOfferTable(raw(), source({})).analysis.data;
  const first = { ...data.offers[0], name: '=1+1', url: 'https://www.amazon.com/dp/B000000001?tag=unused' };
  data.offers = [
    first, { ...first, source: 'tracker', asin: 'b000000001', url: 'https://example.com/private' },
    { ...first, asin: '0000078901', url: '' }, { ...first, asin: '', url: 'https://amazon.com/gp/product/123456E007' }
  ];
  const text = recheckTable(data);
  assert.doesNotMatch(text, /1\+1|tag=|private|02108|1099|Pump|test pump|2025-12-10/);
  assert.match(text, /https:\/\/www.amazon.com\/dp\/0000078901/);
  assert.equal(text.trimEnd().split('\r\n').length, 4);
  const check = previewOfferTable(raw(), text);
  assert.deepEqual(check.additions, ['B000000001', '0000078901', '123456E007'].map(asin => ({ ...emptyOffer(), asin })));
  assert.equal(check.analysis.comparison.count, 0);
  assert.equal(check.analysis.searches.length, 0);
  assert.throws(() => recheckTable(raw()), /没有可复核/);
  assert.throws(() => recheckTable({ ...raw(), offers: [{ ...first, asin: 'notASIN' }] }), /ASIN/);
});

test('离线命令行可生成空模板、预览、追加和复算，拒绝覆盖与编码损坏的输入', t => {
  const dir = mkdtempSync(join(tmpdir(), 'amazon-offers-test-'));
  const cli = fileURLToPath(new URL('../workbuddy/connector/skills/amazon-us-competition/scripts/evaluate.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, windowsHide: true, encoding: 'utf8' });
  const load = name => readFileSync(join(dir, name), 'utf8');
  t.after(() => {
    for (const name of ['base.json', 'sheet.tsv', 'out.json', 'export.md', 'new.json', 'recheck.tsv']) {
      const path = join(dir, name);
      if (existsSync(path)) unlinkSync(path);
    }
    rmdirSync(dir);
  });
  const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.error?.message || r.stderr); return r.stdout; };
  ok('--template', 'base.json');
  assert.deepEqual(JSON.parse(load('base.json')).offers, []);
  writeFileSync(join(dir, 'base.json'), JSON.stringify(raw()));
  ok('--offers-template', 'sheet.tsv');
  assert.equal(load('sheet.tsv'), '\uFEFF' + offerHeader + '\r\n');
  writeFileSync(join(dir, 'sheet.tsv'), load('sheet.tsv') + line({}));
  const pre = JSON.parse(ok('--preview', 'base.json', 'sheet.tsv'));
  assert.equal(pre.additions, 1);
  assert.equal(pre.observations[0].line, 2);
  assert.equal(pre.priceGroups[0].comparison.count, 1);
  assert.equal(existsSync(join(dir, 'out.json')), false);
  ok('--append', 'base.json', 'sheet.tsv', 'out.json');
  const result = JSON.parse(load('out.json'));
  assert.equal(result.offers.length, 1);
  ok('--recheck', 'out.json', 'recheck.tsv');
  assert.equal(load('recheck.tsv'), '\uFEFF' + recheckTable(result));
  assert.equal(ok('--recheck', 'out.json'), recheckTable(result));
  assert.match(run('--recheck', 'out.json', 'recheck.tsv').stderr, /已存在/);
  assert.match(run('--recheck', 'base.json').stderr, /没有可复核/);
  assert.match(run('--recheck', 'out.json', 'new.json').stderr, /扩展名/);
  assert.equal(JSON.parse(ok('--preview', 'base.json', 'recheck.tsv')).priceGroups.length, 0);
  assert.equal(JSON.parse(ok('--summary', 'out.json')).searches[0].organic, 1);
  ok('out.json', 'export.md');
  assert.equal(load('export.md'), assessmentMarkdown(result));
  assert.match(run('--append', 'base.json', 'sheet.tsv', 'base.json').stderr, /已存在/);
  assert.deepEqual(JSON.parse(load('base.json')), raw());
  writeFileSync(join(dir, 'sheet.tsv'), Uint8Array.of(0x80));
  assert.match(run('--append', 'base.json', 'sheet.tsv', 'new.json').stderr, /UTF-8/);
  assert.equal(existsSync(join(dir, 'new.json')), false);
});
