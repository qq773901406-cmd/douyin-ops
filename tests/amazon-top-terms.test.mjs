import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { newAssessment, emptyOffer } from '../shared/amazon-assessment.mjs';
import { recheckIdsTable } from '../shared/amazon-offer-table.mjs';
import { readTopTerms, topTermsView } from '../shared/amazon-top-terms.mjs';
import { demandMarkdown, demandHeader, topTermsScope } from '../shared/amazon-demand.mjs';
import { readReportObjects } from '../shared/amazon-report-reader.mjs';

const spec = {
  reportType: 'GET_BRAND_ANALYTICS_SEARCH_TERMS_REPORT',
  reportOptions: { reportPeriod: 'DAY' },
  dataStartTime: '2025-02-23', dataEndTime: '2025-02-23', marketplaceIds: ['ATVPDKIKX0DER']
};
const row = (rank, patch = {}) => ({
  departmentName: 'Amazon.com', searchTerm: 'pump', searchFrequencyRank: 107,
  clickedAsin: 'B00000000' + rank, clickShareRank: rank, clickShare: [0, .21, .16, .08][rank],
  conversionShare: [0, .18, .27, .06][rank], ...patch
});
const group = patch => [1,2,3].map(n => row(n, patch));
const json = (rows = group(), patch = {}) => JSON.stringify({
  reportSpecification: { ...spec, ...patch }, dataByDepartmentAndSearchTerm: rows
});
const open = input => () => new Blob([input]).stream();
const read = (input, scope, options) => readTopTerms(open(input), scope, options);
const known = new Map([['B000000003', ['01', '02']]]);
function sliced(input, size) {
  const bytes = Buffer.from(input);
  let index = 0;
  return () => new ReadableStream({
    pull(c) {
      if (index >= bytes.length) { c.close(); return; }
      c.enqueue(bytes.subarray(index, index + size));
      index += size;
    }
  });
}

test('US terms recover unsorted groups by ASIN without mixing periods, spellings or departments', async () => {
  const first = group({ searchTerm: 'AIR   PUMP', searchFrequencyRank: 18 });
  const second = group({ searchTerm: 'Air pump', departmentName: 'Tools' });
  const third = group({ searchTerm: 'alternative', searchFrequencyRank: 22 });
  const other = group({ searchTerm: 'other', clickedAsin: 'B000000004' });
  const input = json([other[0], third[1], ...first, third[0], ...second, third[2], first[2]]);
  let reads = 0;
  const passes = [];
  const result = await readTopTerms(() => { reads++; return open(input)(); }, {
    queries: ['ＡＩＲ PUMP', 'air pump', 'empty'], known
  }, { onProgress: ({ pass }) => passes.push(pass) });
  assert.equal(reads, 2);
  assert.deepEqual(passes, [1,2]);
  assert.equal(result.count, 11);
  assert.equal(result.distinct, 2);
  assert.equal(result.matchedIds, 1);
  assert.equal(result.duplicates, 1);
  assert.equal(result.conflicts, 0);
  assert.deepEqual(result.missing, ['empty']);
  assert.deepEqual(result.additional, ['B000000001', 'B000000002']);
  assert.deepEqual(result.groups.map(g => [g.term, g.requested, g.rows.length]), [
    ['AIR   PUMP', true, 3], ['Air pump', true, 3], ['alternative', false, 3]
  ]);
  for (const g of result.groups) {
    assert.deepEqual(g.rows.map(r => r.rank), [1,2,3]);
    assert.equal(g.found, 1);
    assert.ok(Math.abs(g.click - .45) < 1e-12);
    assert.equal(g.conversion, .51);
  }
  const view = topTermsView(result);
  assert.match(view.title, /日报.*2025-02-23/);
  assert.deepEqual(view.sections[0].rows[0].slice(4, 7), ['45.00%','51.00%','1']);
  assert.equal(view.sections[1].rows[0][6], '−3.00');
  assert.equal(view.sections[1].rows[1][6], '+11.00');
  assert.equal(view.sections[1].rows[2][7], '01、02');
  assert.deepEqual(view.sections[2].rows[0].slice(2), [3,3,3]);
  assert.match(demandMarkdown(result), /不能换算成搜索量/);
});

test('one byte chunks preserve BOM, nested strings, UTF-8, separators and reversed envelope', async () => {
  const query = '试验泵💧 1/2" [}]{\\\\"|<img src=none>';
  const content = '\uFEFF ' + JSON.stringify({
    dataByDepartmentAndSearchTerm: [row(1, { searchTerm: query, more: { raw:[0, '}]'] } })],
    reportSpecification: spec
  }, null, 2).replace('"reportSpecification"', '"report\\u0053pecification"');
  for (const size of [1, 2, 17, 79]) {
    const report = await readTopTerms(sliced(content, size));
    assert.equal(report.bytes, Buffer.byteLength(content));
    assert.equal(report.groups[0].term, query);
    assert.equal(report.groups[0].click, null);
    const md = demandMarkdown(report);
    assert.doesNotMatch(md, /<img|<\/table/);
    assert.match(md, /只返回 1 个名次/);
  }
  const archive = gzipSync(content);
  const zipped = await readTopTerms(sliced(archive, 7), {}, { gzip: true });
  assert.equal(zipped.groups[0].term, query);
  assert.equal(zipped.bytes, Buffer.byteLength(content));
  for (const damaged of [archive.subarray(0,-3), Buffer.from('not gzip')]) {
    await assert.rejects(read(damaged, {}, { gzip: true }), /GZIP/);
  }
});

test('anomalous whole groups never generate new recheck ASINs or misleading totals', async () => {
  const cases = [
    [[...group(), row(1, { clickShare: .18 })], /同一名次/],
    [[row(1), row(2, { clickedAsin: 'b000000001' }), row(3)], /多个名次/],
    [[row(1), row(2, { clickedAsin: 'B0000000002' }), row(3)], /格式/],
    [[row(1), row(2, { searchFrequencyRank: 34 }), row(3)], /频率排名冲突/],
    [[row(1), row(2, { clickShare: .39 }), row(3)], /与份额矛盾/],
    [[row(1), row(2, { conversionShare: .9 }), row(3)], /超过/],
    [[row(1, { clickShare: .99 }), row(2)], /超过/]
  ];
  for (const [rows, reason] of cases) {
    const report = await read(json(rows), { known, queries: ['pump'] });
    assert.equal(report.conflicts, 1);
    assert.deepEqual(report.additional, []);
    assert.equal(report.matchedIds, 0);
    assert.equal(report.groups[0].conversion, null);
    assert.equal(report.groups[0].click, null);
    assert.deepEqual(report.groups[0].rows, []);
    assert.match(report.groups[0].reason, reason);
    assert.doesNotMatch(demandMarkdown(report), /amazon\.com\/dp\//);
  }
});

test('missing shares, real zeros, tiny changes and scientific notation remain distinct', async () => {
  const content = json([
    row(1, { conversionShare: null }),
    row(2, { conversionShare: .15999 }),
    row(3, { clickShare: 1e-7, conversionShare: 0 })
  ]);
  const report = await read(content);
  const first = report.groups[0];
  assert.equal(first.conversion, null);
  assert.ok(first.click > .37);
  const view = topTermsView(report);
  assert.equal(view.sections[0].rows[0][5], '未给出');
  assert.deepEqual(view.sections[1].rows[0].slice(5,7), ['未给出', '—']);
  assert.equal(view.sections[1].rows[1][6], '−0.01 到 0 之间');
  assert.deepEqual(view.sections[1].rows[2].slice(4,6), ['<0.01%','0.00%']);
  for (const ratio of ['1e-999', '1.00000000000000000000001', '0.9999999999999999999999']) {
    await assert.rejects(read(content.replace('1e-7', ratio)), /精确读取/);
  }
});

test('only explicit US Brand Analytics periods and valid records are accepted', async () => {
  for (const patch of [
    { marketplaceIds: ['CA'] }, { marketplaceIds: ['ATVPDKIKX0DER', 'MX'] },
    { reportType: 'GET_BRAND_ANALYTICS_SEARCH_QUERY_PERFORMANCE_REPORT' },
    { reportOptions: { reportPeriod: 'YEAR' } }, { dataEndTime: '2025-02-24' },
    { reportOptions: { reportPeriod: 'WEEK' }, dataEndTime: '2025-02-28' }
  ]) await assert.rejects(read(json([], patch)), Error);
  const week = await read(json([], { reportOptions: { reportPeriod: 'WEEK' }, dataEndTime: '2025-03-01' }));
  assert.equal(week.period, 'WEEK');
  assert.match(demandMarkdown(week), /没有匹配/);
  for (const patch of [
    { searchFrequencyRank: 0 }, { searchFrequencyRank: 3.1 }, { searchTerm: '' }, { searchTerm: 'a\nb' },
    { departmentName: 0 }, { clickedAsin: null }, { clickShareRank: 0 }, { clickShareRank: 4 },
    { clickShare: 1.1 }, { clickShare: -1 }, { clickShare: undefined }, { conversionShare: '0.1' }
  ]) await assert.rejects(read(json([row(1), row(2, patch)]), { queries: ['different'] }), /第 2 条/);
});

test('duplicate members, broken UTF-8, trailing content, excessive depth and record size fail closed', async () => {
  const valid = json();
  const extra = valid.replace('{"reportSpecification"', '{"report\\u0053pecification":' + JSON.stringify(spec) + ',"reportSpecification"');
  const dup = valid.replace('"searchTerm":', '"search\\u0054erm":"oops","searchTerm":');
  for (const content of [extra, dup]) await assert.rejects(read(content), /重复字段/);
  for (const content of [
    '', '[]', '{}', valid.slice(0,-1), valid + ' true', valid.slice(0,-2) + ',]}',
    valid.slice(0,-1) + ' ,}', valid + ']', valid.slice(0,-1) + ', "bad": 1}',
    valid.replace(',"dataBy', '"dataBy'), valid.replace('[{"department', '[null,{"department'),
    valid.replace('"pump"', '"incomplete'), valid.replace('{"report', '{"extra":1,"report')
  ]) await assert.rejects(read(content), Error);
  await assert.rejects(read(Buffer.concat([Buffer.from(valid), Buffer.from([0xf0,0x94])])), /UTF-8/);
  await assert.rejects(read(json([row(1, { source: 'x'.repeat(65536) })])), /过长/);
  await assert.rejects(read(valid.replace('"pump"', '['.repeat(25) + '0' + ']'.repeat(25))), /过深/);
});

test('abort before open or in a pending read releases the stream and preserves cancellation', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readTopTerms(() => assert.fail('opened after abort'), {}, { signal: controller.signal }), /取消/);
  let cancelled = false;
  const pending = new AbortController();
  const input = new ReadableStream({
    start(c) { c.enqueue(Buffer.from('{')); },
    cancel() { cancelled = true; }
  });
  await assert.rejects(readTopTerms(() => input, {}, {
    signal: pending.signal, onProgress: () => { setTimeout(() => pending.abort(), 1); }
  }), /取消/);
  assert.equal(cancelled, true);
  assert.equal(input.locked, false);
  const readFailure = new ReadableStream({ pull(c) { c.error(new Error('local file removed')); } });
  await assert.rejects(readReportObjects(() => readFailure, () => {}, () => {}), /读取失败/);
  assert.equal(readFailure.locked, false);
});

test('changing the matching ASIN within a same-length file invalidates the second pass', async () => {
  let first = true;
  const file = json();
  const openAgain = () => {
    const input = first ? file : file.replace('B000000003', 'B000000009');
    first = false;
    return open(input)();
  };
  await assert.rejects(readTopTerms(openAgain, { known }), /两次读取/);
});

test('scope respects the demand template with no invented matches and limits retained groups', async () => {
  const line = ['US','','Sample-A','','pump head', ...Array(8).fill('')].join('\t');
  const scope = topTermsScope(demandHeader + '\r\n' + line + '\r\n');
  assert.deepEqual(scope.queries, ['pump head']);
  const rows = Array.from({ length: 10001 }, (_, i) => row(1, { searchTerm: 'no ' + i }));
  const input = json(rows);
  await assert.rejects(read(input), /10,000/);
  const empty = await read(input, scope);
  assert.equal(empty.count, 10001);
  assert.deepEqual(empty.missing, ['pump head']);
  assert.equal(empty.groups.length, 0);
  assert.equal(empty.additional.length, 0);
  assert.match(demandMarkdown(empty), /未命中/);
});

test('CLI uses only the supplied local report, outputs a fresh list and refuses to overwrite it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'amazon-top-'));
  const cli = fileURLToPath(new URL('../workbuddy/connector/skills/amazon-us-competition/scripts/evaluate.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, windowsHide: true, encoding: 'utf8' });
  const [source, plan, target, md, tsv] = ['report.json.gz','plan.tsv','a.json','summary.md','new.tsv'].map(x => join(dir,x));
  t.after(() => {
    for (const file of [source, plan, target, md, tsv]) if (existsSync(file)) unlinkSync(file);
    rmdirSync(dir);
  });
  const text = json([...group(), ...group({ searchTerm: 'PUMP head', searchFrequencyRank: 22 })]);
  const table = demandHeader + '\r\n' + ['US','','Sample-A','','pump head', ...Array(8).fill('')].join('\t') + '\r\n';
  const base = { ...newAssessment('2025-02-25', { title: 'Sample-A' }), assumptions: 'PRIVATE-COST',
    offers: [{ ...emptyOffer(), asin: 'B000000003', evidence: 'PRIVATE-URL' }] };
  const expected = demandMarkdown(await read(text, topTermsScope(table,[base])));
  writeFileSync(source, gzipSync(text));
  writeFileSync(plan, table);
  writeFileSync(target, JSON.stringify(base));
  const result = run('--top-terms',source,plan,target,md);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(md,'utf8'), expected);
  assert.doesNotMatch(expected, /PRIVATE/);
  assert.notEqual(run('--top-terms',source,plan,md).status, 0);
  assert.equal(readFileSync(md,'utf8'), expected);
  const fresh = run('--top-recheck',source,plan,target,tsv);
  assert.equal(fresh.status, 0, fresh.stderr);
  const external = recheckIdsTable(['B000000001','B000000002']);
  assert.equal(readFileSync(tsv,'utf8'), '\uFEFF' + external);
  assert.equal(run('--top-recheck',source,target).stdout, external);
  assert.notEqual(run('--top-recheck',source,target,tsv).status, 0);
  assert.notEqual(run('--top-recheck',source,plan).status, 0);
  assert.equal(readFileSync(tsv,'utf8'), '\uFEFF' + external);
  assert.equal(readFileSync(target,'utf8'), JSON.stringify(base));
});

test('recheck batches deduplicate before slicing and match the frequency order in the prioritization table', async () => {
  const items = Array.from({ length: 165 }, (_, i) => row(1, {
    searchTerm: 'word ' + i, clickedAsin: 'B' + String(i + 10).padStart(9, '0')
  }));
  const repeats = ['important','other'].map(searchTerm => ({ ...items.at(-1), searchTerm }));
  const report = await read(json([...items, ...repeats]), { known, queries: [...items,...repeats].map(x => x.searchTerm) });
  assert.equal(report.additional[0], items.at(-1).clickedAsin);
  assert.deepEqual(topTermsView(report).sections[2].rows.map(r => r[0]), report.additional);
  const noisy = [report.additional[0], ...report.additional, report.additional[5]];
  for (const i of [1,2,3]) assert.equal(recheckIdsTable(noisy,i), recheckIdsTable(report.additional.slice(80*(i-1), 80*i)));
  for (const i of [0, -1, 1.2, NaN, 4]) assert.throws(() => recheckIdsTable(noisy,i), /165.*3 批/);
});
