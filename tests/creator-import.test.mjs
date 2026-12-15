import test from 'node:test';
import assert from 'node:assert/strict';
import { previewCreatorImport } from '../server/creator-import.mjs';
import { updateWindows } from '../server/growth-signals.mjs';

const id = '9988776655443322110', start = Date.parse('2026-12-01T00:00:00Z');
const hour = 3600000, now = start + 100 * hour;
const at = hours => new Date(start + hour * hours).toISOString();
const work = { workId: id, publishedAt: at(0), title: '本人的已同步作品', observedAt: at(1), plays: 1, followers: 0 };
const saved = updateWindows([], [work, { ...work, workId: '123' }], now);
const csv = '作品ID,复盘窗口,采集时间,播放量,单篇吸粉,栏目\n';
const check = (text, works = saved) => previewCreatorImport({ works, text, now });
const get = result => result.works.find(w => w.workId === id);
const invalid = (text, works = saved) => {
  const result = check(text, works);
  assert.ok(result.summary.error, String(text));
  assert.deepEqual(result.works, works);
  return result.rows.find(r => r.status === 'error');
};

test('UTF-8 BOM, quoted multiline title, Excel long IDs, grouped counts and backfills round-trip', () => {
  const input = Buffer.from('\ufeff作品名称,作品ID,复盘窗口,采集时间,播放量,单篇吸粉,栏目\r\n' +
    '"截断""标题\r\n不可信","=""' + id + '""",72小时,,"2,350",15,旅行\r\n' +
    '同标题,="' + id + '",24,,"1,240",8,旅行\r\n');
  const before = structuredClone(saved);
  const result = check(input);
  assert.deepEqual(saved, before);
  assert.deepEqual(result.summary, { total: 2, ready: 2, skip: 0, error: 0 });
  assert.equal(result.encoding, 'utf-8');
  assert.equal(result.delimiter, ',');
  assert.deepEqual(result.rows.map(r => r.line), [2, 4]);
  assert.equal(result.rows[0].title, work.title);
  assert.equal(get(result).h24.nominal, true);
  assert.equal(get(result).h24.recordedAt, at(100));
  assert.equal(get(result).h24.plays, 1240);
  assert.equal(get(result).h72.followers, 15);
  assert.equal(get(result).series, '旅行');
  const replay = check(input, result.works);
  assert.equal(replay.summary.skip, 2);
  assert.deepEqual(replay.works, result.works);
});

test('GB18030 export decodes without a lossy fallback', () => {
  const bytes = Buffer.from('d7f7c6b749442cb8b4c5ccb4b0bfda2cb2a5b7c5c1bf2cb5a5c6aacefcb7db2cc0b8c4bf0a3132332c32342c39302c312cc2c3d0d0', 'hex');
  const result = check(bytes);
  assert.equal(result.encoding, 'gb18030');
  assert.equal(result.rows[0].series, '旅行');
  assert.equal(result.rows[0].status, 'ready');
  assert.throws(() => check(Buffer.from([255, 255])), { status: 400 });
});

test('TSV, an official link and spreadsheet IDs resolve only synchronized works; data is paired by instant', () => {
  const text = '视频 ID\t作品链接\t统计时间\t播放次数\t吸粉量\t系列\t粉丝总数\t发布时间\n' +
    "'" + id + '\thttps://www.douyin.com/video/' + id + '?foo=1\t2026/12/02 9:00\t201\t3\t旅行\t9000\t2026-12-01 08:00\n' +
    'https://www.douyin.com/note/' + id + '\t\t2026-12-04 08:00:00\t700\t8\t\t9900\t\n';
  const result = check(text);
  assert.equal(result.delimiter, '\t');
  assert.equal(result.summary.ready, 2);
  assert.equal(get(result).h24.observedAt, at(25));
  assert.equal(get(result).h24.nominal, false);
  assert.equal(get(result).h72.followers, 8);
  assert.equal(get(result).latest.perK, 11.43);
  invalid('视频ID,作品链接,复盘窗口,播放量,吸粉量\n123,https://www.douyin.com/video/' + id + ',24,100,3');
  invalid('标题,作品ID,复盘窗口,播放量,吸粉量\n' + work.title + ',345,24,100,3');
  invalid('发布时间,作品ID,复盘窗口,播放量,吸粉量\n2026-12-02 00:00,123,24,100,3');
});

test('the grace interval excludes its upper bound; other times only update latest', () => {
  for (const h of [24, 72]) {
    for (const offset of [-1, 0, 2 * hour - 1, 2 * hour]) {
      const when = new Date(start + h * hour + offset).toISOString();
      const result = check(csv + id + ',,' + when + ',10,0,');
      assert.equal(result.rows[0].status, 'ready');
      const inside = offset >= 0 && offset < 2 * hour;
      assert.equal(result.rows[0].window, inside ? h : null);
      assert.equal(Boolean(get(result)['h' + h]), inside);
      assert.equal(get(result).latest.observedAt, when);
      if (!inside) invalid(csv + id + ',' + h + ',' + when + ',10,0,');
    }
  }
});

test('incomplete rows, formulas, rounded IDs, ambiguous timestamps and impossible counts block the entire batch', () => {
  for (const badId of ['9.9888E+18', '=123', '0123', 'https://www.douyin.com.example/video/123', 'https://v.douyin.com/abc']) {
    invalid(csv + badId + ',24,,100,3,');
  }
  for (const when of ['2026-11-31 09:00', '2026-12-02', '2026-12-02 24:00', '2026-12-02 09:60', '2026-12-02T01:00:00.000+08:60', at(-1), at(101), '']) {
    invalid(csv + id + ',,' + when + ',20,1,');
  }
  for (const pair of ['1,000,2', '0,1', '20,-1', '1.2万,5', ',1', '100,', '2e3,1', '2.5,2', '9007199254740993,3', '"45,00",3']) {
    const row = invalid(csv + id + ',24,,100,3,\n123,72,,' + pair + ',');
    assert.equal(row.line, 3);
  }
  invalid(csv + id + ',24,,100,1,=1+1');
  const empty = check(csv + id + ',24,,,,\n123,72,,0,0,', saved.map(w => ({ ...w, latest: null })));
  assert.deepEqual(empty.summary, { total: 2, ready: 1, error: 0, skip: 1 });
});

test('complete captures stay immutable, while same-instant play-only slots can gain followers', () => {
  const existing = updateWindows(saved, [{ ...work, observedAt: at(24), plays: 50, likes: 9, followers: null }], now);
  const result = check(csv + id + ',24,,50,1,', existing);
  assert.equal(get(result).h24.likes, 9);
  assert.equal(get(result).h24.followers, 1);
  invalid(csv + id + ',24,' + at(25) + ',55,2,', result.works);
  const labeled = check(csv + id + ',24,,50,1,旅行', result.works);
  assert.equal(labeled.summary.ready, 1);
  assert.equal(get(labeled).series, '旅行');
  invalid(csv + id + ',24,,50,1,宠物', labeled.works);
});

test('only valid synchronized Douyin works and single-line series labels can be imported', () => {
  const text = csv + id + ',24,,20,3,';
  invalid(text, [{ ...work, platform: 'other' }]);
  invalid(text, [{ ...work, visibility: 'restricted' }]);
  invalid(text + '<栏目>');
  invalid(text + '栏'.repeat(33));
  assert.throws(() => check(text, [work, work]), { status: 400 });
  assert.throws(() => check(text, [{ ...work, workId: Number(id) }]), { status: 400 });
});

test('detect contradictions in any order, including stale non-window rows and series', () => {
  const row = (h, pair) => id + ',,' + at(h) + ',' + pair;
  const prior = check(csv + row(90, '500,20,')).works;
  for (const rows of [
    [row(24, '100,5,'), row(72, '300,4,')],
    [row(72, '50,5,'), row(24, '70,3,')],
    [row(10, '100,5,'), row(20, '90,6,')],
    [row(12, '50,1,'), row(12, '50,2,')],
    [row(24, '100,5,旅行'), row(72, '300,7,骑行')],
    [row(24, '100,5,'), row(25, '101,6,')],
    [row(91, '490,20,')], [row(88, '510,20,')]
  ]) invalid(csv + rows.join('\n'), prior);
  assert.equal(check(csv + row(12, '40,1,'), prior).summary.skip, 1);
});

test('reject missing or ambiguous headers, account metrics, malformed CSV and oversized payloads', () => {
  for (const name of ['粉丝总数', '账号新增粉丝', '净增粉丝', '粉丝数', '播放次数']) {
    assert.throws(() => check(csv.replace('单篇吸粉', name) + id + ',24,,100,3,'), { status: 400 });
  }
  for (const input of [csv, csv + '"123,24,,200,2,', csv + '"123"x,24,,200,2,', csv + '123,24,,200,2,\0',
    csv.replace('作品ID', '标题') + '123,24,,200,2,']) assert.throws(() => check(input), { status: 400 });
  assert.throws(() => check('测'.repeat(400000)), { status: 413 });
  assert.throws(() => check(csv + '123,24,,200,2,\n'.repeat(1001)), { status: 413 });
});
