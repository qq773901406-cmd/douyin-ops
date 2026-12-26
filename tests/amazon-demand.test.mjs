import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, mkdtempSync, writeFileSync, readFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { newAssessment, emptyOffer } from '../shared/amazon-assessment.mjs';
import { recheckIdsTable, previewOfferTable } from '../shared/amazon-offer-table.mjs';
import { demandHeader, demandColumns, demandPlan, analyzeDemandTable, demandView, demandMarkdown } from '../shared/amazon-demand.mjs';

const base = {
  market: 'US', asOf: '2025-12-01', niche: 'Fixture pumps', target: 'small', query: 'sample query',
  volume: '2,340', growth90: '−5.64%', growth180: '200%', share: '1.001%', conversion: '0.25%',
  top1: 'B000000001', top2: 'B000000002', top3: 'https://amazon.com/dp/b000000003?tag=private'
};
const fields = Object.keys(demandColumns);
const line = r => fields.map(key => r[key] ?? '').join('\t');
const raw = (...rows) => [demandHeader, ...rows.map(row => line(row)), ''].join('\r\n');
const sample = (...rows) => raw(...rows.map(row => ({ ...base, ...row })));
const target = (name, ...ids) => ({
  ...newAssessment('2025-12-01'), title: name, assumptions: 'never export private notes',
  offers: ids.map(asin => ({ ...emptyOffer(), asin, price: '991.23', source: 'retail', evidence: 'private notes' }))
});
const seed = { market: 'US', target: '½', query: 'sample' };

test('待查词与实际零读数分开，缺失值不解释为没有需求或没有竞争对手', () => {
  const plan = raw(seed, { ...seed, query: 'two', conversion: 'N/A', top1: '—', volume: '-' });
  const m = analyzeDemandTable(plan, [target('A', '0000000042')]);
  assert.deepEqual(m.metrics, { planned: 2, recorded: 0, volumes: 0, scopes: 0, topCount: 0, distinctKnown: 1, additional: null });
  assert.equal(demandView(m).metrics.at(-1)[1], '待取数');
  assert.match(demandMarkdown(m), /没有搜索量读数/);
  assert.doesNotMatch(demandMarkdown(m), /未覆盖 0 个|991.23|private notes/);
  const zero = analyzeDemandTable(raw({ ...seed, asOf: base.asOf, niche: base.niche, volume: '0', conversion: '0.0000%' }));
  assert.equal(zero.metrics.recorded, 1);
  assert.equal(zero.metrics.volumes, 1);
  assert.equal(zero.rows[0].volume, 0);
  assert.equal(zero.rows[0].conversion, 0);
  assert.match(demandMarkdown(zero), /\| 0 \| 待核 \/ 待核 \| 待核 \| 0%/);
});

test('同词行只保留一次，兼容不同核查对象和规范化字符，跨日期与细分市场分别核对', () => {
  const rows = sample({}, { query: 'ＳAMPLE   QUERY', target: 'wide' }, { query: 'another query', top1: 'B000000003', top3: '' },
    { asOf: '2025-12-02' }, { niche: 'Second' });
  const targets = [target('A', 'B000000001', 'B000000001'), target('B', 'B000000001', 'B000000002')];
  const original = structuredClone(targets);
  const m = analyzeDemandTable(rows, targets);
  assert.deepEqual(original, targets);
  assert.equal(m.duplicates, 1);
  assert.equal(m.rows.length, 4);
  assert.deepEqual(m.rows[0].targets, ['small', 'wide']);
  assert.equal(m.rows[0].volume, 2340);
  assert.deepEqual([m.rows[0].growth90, m.rows[0].growth180, m.rows[0].share], [-5.64, 200, 1.001]);
  assert.equal(m.metrics.scopes, 3);
  assert.equal(m.metrics.topCount, 3);
  assert.equal(m.metrics.distinctKnown, 2);
  assert.equal(m.metrics.additional, 1);
  assert.deepEqual(m.additional, ['B000000003']);
  const matching = m.products.filter(p => p.asin === 'B000000001');
  assert.equal(matching.length, 3);
  assert.deepEqual(matching[0].matched, ['01', '02']);
  const several = m.products.find(p => p.asin === 'B000000003' && p.positions.length === 2);
  assert.ok(several);
  assert.equal(several.first, 1);
  assert.deepEqual(several.positions.map(p => p.rank), [3, 1]);
  const sheet = recheckIdsTable(m.additional);
  assert.doesNotMatch(sheet, /private|tag=|sample|991/);
  assert.deepEqual(previewOfferTable(target('a'), sheet).additions, [{ ...emptyOffer(), asin: 'B000000003' }]);
  const md = demandMarkdown(m);
  assert.match(md, /https:\/\/www\.amazon\.com\/dp\/B000000003/);
  assert.doesNotMatch(md, /private|tag=|991\.23|9,360|11,700/);
});

test('无对照时只列高点击观察，不把现有清单未知解释成全是新增对手', () => {
  for (const refs of [[], [target('blank')]]) {
    const m = analyzeDemandTable(sample({}), refs);
    assert.equal(m.metrics.additional, null);
    assert.deepEqual(m.additional, []);
    assert.match(demandMarkdown(m), /未对照/);
  }
  assert.throws(() => analyzeDemandTable(sample({}), Array(31).fill(target('a'))), /30/);
});

test('核查表只接受单一口径，定位重复冲突、错误日期和错误计量单位', () => {
  for (const patch of [
    { market: 'UK' }, { market: '' }, { asOf: '' }, { asOf: '2025-02-29' }, { asOf: '2999-01-01' }, { niche: '' },
    { query: '' }, { query: 'x\u202ey' }, { volume: '1,23' }, { volume: '1.0' }, { volume: '-8' }, { volume: '3e5' },
    { share: '0.3' }, { share: '100.000001%' }, { conversion: '-0.05%' }, { growth90: '-100.1%' },
    { growth180: '2.6' }, { top1: 'b000000002' }, { top3: 'https://example.org/dp/B000000004' }
  ]) assert.throws(() => analyzeDemandTable(sample(patch)), /第 2 行/, JSON.stringify(patch));
  for (const patch of [{ volume: '2000' }, { share: '' }, { top2: 'B000000005' }]) {
    assert.throws(() => analyzeDemandTable(sample({}, patch)), /第 3 行.*第 2 行/);
  }
  assert.throws(() => analyzeDemandTable(sample({}).replace('核查对象', '搜索词')), /表头/);
  assert.throws(() => analyzeDemandTable(sample({}).trimEnd().split('\t').slice(0, -1).join('\t')), /列数/);
  assert.throws(() => analyzeDemandTable('a'.repeat(525000)), /512/);
});

test('CSV 可调序，百分号和编号保留，Markdown 表格不会注入链接或多出单元格', () => {
  const keys = [...fields].reverse();
  const f = { ...base, query: 'x|y](javascript:test) <b>', top1: '0000000345', share: '50％' };
  const text = '\uFEFF' + keys.join(',') + '\r\n' + keys.map(k => '"' + f[k] + '"').join(',');
  const m = analyzeDemandTable(text);
  const md = demandMarkdown(m);
  assert.equal(m.rows[0].top1, '0000000345');
  assert.equal(m.rows[0].share, 50);
  assert.match(md, /x&#124;y/);
  assert.doesNotMatch(md, /javascript:|<b>|tag=|private/);
  for (const line of md.split('\n').filter(line => line.startsWith('|') && line.includes('x&#124;y'))) {
    assert.ok([7, 8].includes(line.split('|').length - 1));
  }
});

test('离线待查词只接受计划，避免附带后台读数或可执行单元格，带英寸标记可复核', () => {
  const input = raw({ ...seed, query: '1/2" AODD' });
  const plan = demandPlan(input);
  assert.equal(analyzeDemandTable(plan).rows[0].query, '1/2" AODD');
  for (const v of ['=1+1', '＋1', '\u200b@SUM(1)', '-8', '－2']) {
    assert.throws(() => demandPlan(raw({ ...seed, target: v })), /公式/);
  }
  assert.throws(() => demandPlan(sample({})), /不能内嵌/);
  assert.throws(() => demandPlan(raw(seed, seed)), /重复/);
  assert.throws(() => demandPlan(raw({ ...seed, asOf: '2025-02-01' })), /不能内嵌/);
});

test('独立脚本可导出需求报告，内嵌词表拒绝实绩和公式，并保护已有文件', t => {
  const dir = mkdtempSync(join(tmpdir(), 'amazon-demand-test-'));
  const cli = fileURLToPath(new URL('../workbuddy/connector/skills/amazon-us-competition/scripts/evaluate.mjs', import.meta.url));
  const build = fileURLToPath(new URL('../scripts/build-amazon-offline.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, args, { cwd: dir, windowsHide: true, encoding: 'utf8' });
  const ok = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.error?.message || r.stderr); return r.stdout; };
  const read = name => readFileSync(join(dir, name), 'utf8');
  const write = (name, text) => writeFileSync(join(dir, name), text);
  t.after(() => {
    for (const name of ['empty.tsv', 'plan.tsv', 'data.tsv', 'demo.json', 'report.md', 'offline.html', 'invalid.html']) {
      const file = join(dir, name);
      if (existsSync(file)) unlinkSync(file);
    }
    rmdirSync(dir);
  });
  ok(cli, '--demand-template', 'empty.tsv');
  assert.equal(read('empty.tsv'), '\uFEFF' + demandHeader + '\r\n');
  const a = target('Demo', 'B000000001');
  write('demo.json', JSON.stringify(a));
  write('plan.tsv', raw({ ...seed, query: '</script><b>pumps</b>' }));
  write('data.tsv', sample({}));
  const expected = demandMarkdown(analyzeDemandTable(read('data.tsv'), [a]));
  assert.equal(ok(cli, '--demand', 'data.tsv', 'demo.json'), expected);
  ok(cli, '--demand', 'data.tsv', 'demo.json', 'report.md');
  assert.equal(read('report.md'), expected);
  assert.match(run(cli, '--demand', 'plan.tsv', 'report.md').stderr, /已存在/);
  assert.equal(read('report.md'), expected);
  assert.match(run(cli, '--demand', 'data.tsv', 'empty.tsv').stderr, /第 1 份/);
  ok(build, 'offline.html', 'demo.json', '--plan', 'plan.tsv');
  const html = read('offline.html');
  assert.match(html, /data-open-demand/);
  assert.match(html, /local\/shared\/amazon-demand.mjs/);
  assert.doesNotMatch(html, /<\/script><b>pumps/);
  assert.match(run(build, 'invalid.html', '--plan', 'data.tsv').stderr, /不能内嵌/);
  assert.equal(existsSync(join(dir, 'invalid.html')), false);
  write('plan.tsv', raw({ ...seed, query: '=1+1' }));
  assert.match(run(build, 'invalid.html', '--plan', 'plan.tsv').stderr, /公式/);
  write('data.tsv', Uint8Array.of(0x80));
  assert.match(run(cli, '--demand', 'data.tsv').stderr, /UTF-8/);
});
