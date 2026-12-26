import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, mkdtempSync, writeFileSync, readFileSync, unlinkSync, rmdirSync } from 'node:fs';
import {
  catalogFields, catalogHeader, catalogGtin, analyzeCatalog, catalogPlan,
  catalogMarkdown, maxCatalogRows
} from '../shared/amazon-catalog.mjs';

const seed = { market: 'US', id: 'Sample-PP', brand: 'Example', spec: '1/2" FNPT PP', unit: '1 台' };
const complete = {
  ...seed, mpn: 'Z-PP', match: '同款', asin: 'B000000001', access: '已核',
  date: '2025-09-01', evidence: 'Test-001'
};
const keys = Object.keys(catalogFields);
const raw = (...rows) => [catalogHeader, ...rows.map(r => keys.map(k => r[k] ?? '').join('\t')), ''].join('\r\n');
const check = (...rows) => analyzeCatalog(raw(...rows));
const one = patch => check({ ...complete, ...patch }).rows[0];

// GS1 UK example, plus synthetic numbers. Do not use these to list items.
test('GTIN validation preserves the original digits, leading zeros and check digit 0', () => {
  for (const code of ['5012345678900', '96385074', '036000291452', '10012345000017']) {
    assert.equal(catalogGtin(code), code.padStart(14, '0'));
    for (let i = 0; i < code.length; i++) {
      const bad = code.slice(0, i) + ((Number(code[i]) + 1) % 10) + code.slice(i + 1);
      assert.throws(() => catalogGtin(bad), /校验位/);
    }
  }
  assert.equal(catalogGtin(''), '');
  for (const value of [0, 96385074, undefined, '00000000', '00000000000000', '36000291452',
    '03600029 1452', '3.60003E+10', '036000291452.0', '０３６０００２９１４５２', '012345678901234']) {
    assert.throws(() => catalogGtin(value), /原始数字/);
  }
});

test('a catalog match may lack GTIN, but identification does not grant new page rights', () => {
  const [initial, matched] = [check(seed), check(complete)];
  assert.deepEqual(initial.counts, { conflict:0, missing:1, review:0 });
  assert.match(initial.rows[0].action, /补完整订货号/);
  assert.deepEqual(matched.counts, { conflict:0, missing:0, review:1 });
  assert.doesNotMatch(matched.rows[0].action, /豁免/);
  assert.equal(one({ asin: '' }).status, '待补证');
  assert.equal(one({ match: '无匹配', asin: '' }).status, '待补证');
  assert.equal(one({ match: '无匹配' }).status, '先纠错');
  assert.equal(one({ identity: '豁免已批' }).status, '先纠错');
  const fresh = { match: '无匹配', asin: '', identity: '豁免已批' };
  assert.equal(one(fresh).status, '交人工复核');
  assert.equal(one({ ...fresh, identity: '豁免待审' }).status, '待补证');
  assert.equal(one({ ...fresh, gtin: '036000291452' }).status, '先纠错');
  assert.equal(one({ ...fresh, identity: '相符', gtin: '036000291452' }).status, '交人工复核');
  assert.equal(one({ gtin: '10012345000017', identity:'相符' }).status, '待补证');
  assert.equal(one({ gtin: '10012345000017', identity:'相符', unit:'一套 3 件' }).status, '交人工复核');
  assert.equal(one({ gtin: '036000291452' }).status, '待补证');
  assert.equal(one({ identity: '相符' }).status, '先纠错');
  assert.equal(one({ access: '受限' }).status, '先纠错');
  assert.equal(one({ access: '待审批' }).status, '待补证');
  assert.equal(one({ match: '冲突' }).status, '先纠错');
  assert.equal(one({ identity: '不符' }).status, '先纠错');
  assert.equal(one({ date: '' }).status, '待补证');
  assert.equal(one({ evidence: '' }).status, '待补证');
  for (const patch of [{ date: '2025-02-29' }, { date: '9999-01-03' }, { gtin: '00000000' },
    { asin: 'https://amazon.com.evil.invalid/dp/B000000001' }, { carton: '12345671' }]) {
    assert.equal(one(patch).status, '先纠错');
  }
});

test('cross-row conflict checks use normalized identifiers and physical line numbers', () => {
  const a = { ...complete, gtin: '036000291452', identity: '相符' };
  const b = { ...a, id: 'ＳＡＭＰＬＥ-PP', spec: '316', brand: 'EXAMPLE', mpn: 'z-pp',
    gtin: '0036000291452', asin: 'https://www.amazon.com/dp/b000000001?tag=private' };
  const data = '\ufeff' + raw(a,b).replace('\nUS', '\n\r\nUS');
  const model = analyzeCatalog(data);
  assert.deepEqual(model.counts, { conflict:2, missing:0, review:0 });
  for (const r of model.rows) {
    for (const p of [/核查编号与第/, /销售 GTIN 与?第|销售 GTIN与第/, /可购 ASIN与第/, /同品牌订货号与第/]) assert.match(r.action, p);
    assert.match(r.action, r.line === 3 ? /第 4 行/ : /第 3 行/);
  }
  const md = catalogMarkdown(model);
  assert.match(md, /\| 036000291452 \|/);
  assert.match(md, /\| 0036000291452 \|/);
  assert.doesNotMatch(md, /private|tag=/);
  const pack = { ...complete, id:'Box', mpn:'Z-BOX', asin:'B000000002', carton:'00036000291452' };
  const split = check(a, pack);
  assert.equal(split.counts.conflict, 2);
  for (const r of split.rows) assert.match(r.action, /运输外箱使用了相同 GTIN/);
  assert.match(one({ gtin:a.gtin, carton:pack.carton }).action, /复核本行/);
  assert.deepEqual(check(complete, { ...pack, mpn: complete.mpn }).counts, { conflict:0, missing:2, review:0 });
  const other = { ...pack, brand: 'Other', mpn: complete.mpn };
  assert.equal(check(complete,other).counts.review, 2);
  assert.equal(check({ ...complete, carton:a.gtin }, other).counts.missing, 2);
});

test('catalog templates isolate pending research, validate headers, and preserve quoted values', () => {
  const plan = catalogPlan(raw(seed));
  const data = check(seed);
  assert.equal(catalogPlan(plan), plan);
  assert.deepEqual(analyzeCatalog(plan), data);
  const csv = [keys.map(k => catalogFields[k]).reverse().join(','),
    keys.map(k => '"' + (seed[k] ?? '').replaceAll('"', '""') + '"').reverse().join(',')].join('\n');
  assert.deepEqual(analyzeCatalog(csv), data);
  for (const patch of [{mpn:'Z-PP'}, {gtin:'036000291452'}, {match:'未查'}, {evidence:'private'}, {asin:'not-valid'}]) {
    assert.throws(() => catalogPlan(raw({ ...seed, ...patch })), /只保留前五列/);
  }
  assert.throws(() => catalogPlan(raw(seed,seed)), /只保留前五列/);
  const clean = catalogMarkdown(check({ ...seed, id:'X|<b>![go](https://example.com)', spec:'A & B' }));
  assert.doesNotMatch(clean, /<b>|\[go\]|https:|A & B/);
  for (const patch of [{ access:'OK' }, {match:'未知'}, {id:''}, {market:'UK'}, {brand:'＝NEW()'},
    {id:'\u202eTEST'}, { spec: '@TEST' }, {evidence:'x'.repeat(101)}]) {
    assert.throws(() => check({ ...seed, ...patch }), /第 2 行/);
  }
  assert.throws(() => analyzeCatalog('中'.repeat(180000)), /512 KB/);
  assert.throws(() => analyzeCatalog(raw(seed).replace('核查编号','站点')), /表头/);
  assert.throws(() => analyzeCatalog(raw(seed).trimEnd()), /14 列/);
  assert.throws(() => check(...Array(maxCatalogRows + 1).fill(seed)), /500 行/);
  const many = check(...Array(maxCatalogRows).fill(complete));
  assert.equal(many.counts.conflict, maxCatalogRows);
  assert.ok(many.rows.every(row => row.action.length < 250));
});

test('portable catalog CLI and offline builder use the same plan without embedding account evidence', t => {
  const dir = mkdtempSync(join(tmpdir(), 'us-identity-'));
  const cli = fileURLToPath(new URL('../workbuddy/connector/skills/amazon-us-competition/scripts/evaluate.mjs', import.meta.url));
  const build = fileURLToPath(new URL('../scripts/build-amazon-offline.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, args, { cwd: dir, windowsHide: true, encoding:'utf8' });
  const ok = (...args) => {
    const r = run(...args);
    assert.equal(r.status, 0, r.error?.message || r.stderr);
    return r.stdout;
  };
  const fail = (...args) => { const r = run(...args); assert.ok(r.status > 0, r.error?.message); };
  const read = name => readFileSync(join(dir,name), 'utf8');
  t.after(() => {
    for (const name of ['blank.tsv','plan.tsv','done.tsv','report.md','local.html','restricted.html']) {
      const path = join(dir,name);
      if (existsSync(path)) unlinkSync(path);
    }
    rmdirSync(dir);
  });
  ok(cli, '--catalog-template', 'blank.tsv');
  assert.equal(read('blank.tsv'), '\uFEFF' + catalogHeader + '\r\n');
  fail(cli, '--catalog-template', 'blank.tsv');
  writeFileSync(join(dir,'done.tsv'),raw(complete));
  const expected = catalogMarkdown(check(complete));
  assert.equal(ok(cli, '--catalog', 'done.tsv'), expected);
  ok(cli,'--catalog','done.tsv','report.md');
  fail(cli,'--catalog','done.tsv','report.md');
  fail(cli,'--catalog','done.tsv','plan.tsv');
  fail(cli,'--catalog','done.tsv','report.md','ignored');
  assert.equal(read('report.md'), expected);
  writeFileSync(join(dir,'plan.tsv'),raw({ ...seed, spec:'</script><img src=bad>' }));
  ok(build,'local.html','--catalog','plan.tsv');
  const html = read('local.html');
  assert.match(html, /Sample-PP/);
  assert.doesNotMatch(html, /<\/script><img src=bad>|Test-001/);
  fail(build,'restricted.html','--catalog','done.tsv');
  fail(build,'restricted.html','--catalog','plan.tsv','--catalog','plan.tsv');
  assert.ok(!existsSync(join(dir,'restricted.html')));
});

test('a rectangular Excel selection may include blank formatted rows without moving error lines', () => {
  const empty = '\t'.repeat(keys.length - 1);
  const input = raw(seed, {}, { ...seed, id:'second' }, {});
  assert.equal(input.split('\r\n')[2],empty);
  const data = analyzeCatalog(input);
  assert.deepEqual(data.rows.map(r=>r.line),[2,4]);
  assert.equal(catalogPlan(input),catalogPlan(raw(seed,{...seed,id:'second'})));
  assert.throws(() => analyzeCatalog(raw({},{})), /至少填写/);
  assert.throws(() => analyzeCatalog(raw(seed,{}, { ...seed, access:'yes' })), /第 4 行/);
  assert.throws(() => analyzeCatalog(raw(seed,{}, { market:'US' })), /第 4 行/);
});
