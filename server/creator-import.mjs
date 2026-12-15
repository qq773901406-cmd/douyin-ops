import { updateWindows } from './growth-signals.mjs';

const HOUR = 3600000;
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const normalize = value => value.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

function decode(input) {
  if (typeof input !== 'string' && !(input instanceof Uint8Array)) fail('请粘贴表格或上传 CSV / TSV 文件。');
  if (Buffer.byteLength(input) > 1024 * 1024) fail('导入文件不能大于 1 MiB。', 413);
  if (typeof input === 'string') return { text: input, encoding: 'utf-8' };
  for (const encoding of ['utf-8', 'gb18030']) {
    try { return { text: new TextDecoder(encoding, { fatal: true }).decode(input), encoding }; }
    catch { /* Excel exports may use GB18030. */ }
  }
  fail('无法识别编码，请另存为 UTF-8 或 GB18030。');
}

// Track physical lines, including blank lines and newlines inside quoted titles.
function parse(text) {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffd]/.test(text)) fail('文件含无效字符，请导出 CSV 或 TSV 纯文本。');
  const data = text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  const first = data.match(/^[^\n]*\S[^\n]*$/m)?.[0] || '';
  const delimiter = first.includes('\t') ? '\t' : ',';
  const records = [];
  let fields = [], cell = '', inside = false, closed = false, line = 1, start = 1;
  for (let i = 0; i <= data.length; i++) {
    const c = data[i] ?? '\n';
    if (inside) {
      if (c === '"' && data[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') { inside = false; closed = true; }
      else { if (c === '\n') line++; cell += c; }
    } else if (c === delimiter || c === '\n') {
      if (!closed && cell.includes('"') && !/^="\d+"$/.test(cell.trim())) fail('第 ' + start + ' 行引号格式有误。');
      fields.push(cell.trim());
      if (fields.length > 128) fail('最多支持 128 列。', 413);
      cell = '';
      closed = false;
      if (c === '\n') {
        if (fields.length > 1 || fields[0]) records.push({ line: start, fields });
        if (records.length > 1001) fail('每批最多导入 1000 行。', 413);
        fields = [];
        start = ++line;
      }
    } else if (closed) {
      if (c !== ' ') fail('第 ' + start + ' 行引号后存在多余字符。');
    } else if (c === '"' && !cell) {
      inside = true;
      cell = '';
    } else cell += c;
  }
  if (inside) fail('第 ' + start + ' 行引号未闭合。');
  if (records.length < 2) fail('请提供表头和至少一行作品数据。');
  return { header: records[0].fields, records: records.slice(1), delimiter };
}

const columns = {
  id: ['作品id', '作品编号', '视频id', '视频编号', '图文id', 'aweme_id', 'awemeid', 'item_id', 'workid'],
  url: ['作品链接', '视频链接', '图文链接', '分享链接', '作品地址', '视频地址', 'url'],
  window: ['复盘窗口', '复盘窗口(小时)', '窗口', '统计窗口', '发布后小时数', 'window'],
  observed: ['采集时间', '观测时间', '统计时间', '统计截至时间', '统计截止时间', '数据时间', '快照时间', 'observedat'],
  published: ['发布时间', '作品发布时间', '视频发布时间', 'publishedat'],
  plays: ['播放量', '播放量(次)', '播放次数', '累计播放', '累计播放量', '作品播放量', '视频播放量', '播放', 'plays'],
  followers: ['单篇吸粉', '单篇吸粉数', '单篇吸粉量', '作品吸粉', '作品吸粉数', '作品吸粉量', '视频吸粉量',
    '吸粉', '吸粉数', '吸粉量', '涨粉', '涨粉数', '涨粉量', '作品涨粉量', '作品新增粉丝数', '新增关注人数', '新增关注', 'followers'],
  series: ['栏目', '栏目标签', '系列', '系列名称', 'series']
};
function identify(header) {
  const indices = {};
  header.forEach((name, i) => {
    const key = normalize(name);
    const column = Object.keys(columns).find(name => columns[name].includes(key));
    if (!column) return;
    if (column in indices) fail('存在重复或同义列「' + name.slice(0, 30) + '」，请只保留一列。');
    indices[column] = i;
  });
  if (indices.id == null && indices.url == null) fail('请提供作品 ID 或完整抖音作品链接，无法按标题匹配。');
  if (indices.plays == null || indices.followers == null) fail('请提供播放量和单篇吸粉，账号净增和粉丝总数不可代替作品吸粉。');
  if (indices.window == null && indices.observed == null) fail('请提供采集时间或明确的 24 / 72 小时复盘窗口。');
  return indices;
}

function workId(value) {
  const literal = value.match(/^(?:="(\d+)"|'?(\d+))$/);
  const link = value.match(/^https:\/\/(?:(?:www\.)?douyin\.com\/(?:video|note)|www\.iesdouyin\.com\/share\/(?:video|note))\/(\d+)\/?(?:[?#]\S*)?$/i);
  const id = literal?.[1] || literal?.[2] || link?.[1] || '';
  if (!/^[1-9]\d{0,31}$/.test(id)) fail('请提供原始数字作品 ID 或完整抖音作品链接，不支持科学计数法、公式和短链。');
  return id;
}

function count(value, label) {
  if (!/^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)$/.test(value)) fail(label + '须填非负整数，不能留空、使用缩写或科学计数法。');
  const n = Number(value.replaceAll(',', ''));
  if (!Number.isSafeInteger(n)) fail(label + '超出安全整数范围。');
  return n;
}

function time(value) {
  const m = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})[ T](\d{1,2}):(\d\d)(?::(\d\d)(?:\.(\d{1,3}))?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.exec(value);
  const bad = () => fail('日期时间无效，请填写真实年月日和时分，例如 2026-12-15 14:30。未注明时区时按北京时间。');
  if (!m || +m[5] > 23 || +m[6] > 59 || +m[7] > 59 || (m[9] && m[9] !== 'Z' && m[9].slice(1) > '14:00')) bad();
  const pad = v => v.padStart(2, '0');
  const date = m[1] + '-' + pad(m[3]) + '-' + pad(m[4]);
  const day = Date.parse(date);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date) bad();
  const timestamp = Date.parse(date + 'T' + pad(m[5]) + ':' + m[6] + ':' + (m[7] || '00') +
    '.' + (m[8] || '0') + (m[9] || '+08:00'));
  if (!Number.isFinite(timestamp)) bad();
  return { timestamp, precision: m[8] ? 1 : m[7] ? 1000 : 60000 };
}

function readRow(row, get, workMap, now) {
  const ids = [get('id'), get('url')].filter(Boolean).map(workId);
  if (!ids.length) fail('作品 ID 或作品链接为空。');
  if (ids.length > 1 && ids[0] !== ids[1]) fail('作品 ID 与作品链接不一致。');
  row.workId = ids[0];
  const work = workMap.get(row.workId);
  if (!work || (work.platform && !['douyin', '抖音'].includes(work.platform)) ||
    (work.visibility && !['public', 'unknown'].includes(work.visibility))) fail('当前账号未同步该作品，请先同步本人作品。');
  row.title = work.title || '';
  if (!get('plays') && !get('followers')) {
    row.status = 'skip';
    row.reason = '未填写播放量和单篇吸粉';
    return null;
  }
  const start = Date.parse(work.publishedAt);
  if (!Number.isFinite(start)) fail('已同步作品缺少有效发布时间。');
  if (get('published')) {
    const { timestamp, precision } = time(get('published'));
    if (start < timestamp || start >= timestamp + precision) fail('发布时间与已同步作品不一致。');
  }
  row.plays = count(get('plays'), '播放量');
  row.followers = count(get('followers'), '单篇吸粉');
  if (row.followers > row.plays) fail('单篇吸粉不能超过播放量。');
  row.series = get('series');
  if (row.series.length > 32 || /[\r\n\t<>]|^[=+@-]/.test(row.series)) fail('栏目须为 32 字以内的单行纯文本。');
  const label = normalize(get('window'));
  const selected = label.match(/^(?:发布后)?(24|72)(?:小时|h)?$/);
  if (label && !selected) fail('复盘窗口只接受 24 或 72 小时。');
  const hours = selected ? +selected[1] : null;
  row.nominal = !get('observed');
  if (row.nominal && !hours) fail('请提供采集时间或 24 / 72 小时历史快照。');
  const at = row.nominal ? start + hours * HOUR : time(get('observed')).timestamp;
  if (at < start || at > now) fail('采集时间须在发布时间和当前时间之间。');
  row.observedAt = new Date(at).toISOString();
  row.window = [24, 72].find(h => at >= start + h * HOUR && at < start + (h + 2) * HOUR) ?? null;
  if (hours && row.window !== hours) fail('采集时间不在指定复盘窗口内。');
  return at;
}

function checkCumulative(row, known) {
  if (!known) return;
  const diff = Date.parse(row.observedAt) - Date.parse(known.observedAt);
  for (const key of ['plays', 'followers']) {
    if (known[key] == null) continue;
    if ((diff <= 0 && row[key] > known[key]) || (diff >= 0 && row[key] < known[key])) {
      fail('同期数值不一致或累计数据倒退，请核对统计时段。');
    }
  }
}

function merge(row, work, previous, now) {
  if (row.series && work.series && row.series !== work.series) fail('已有不同栏目，请先在作品页核对。');
  const current = row.window ? work['h' + row.window] : work.latest;
  // Automatic latest samples normally ignore regressions. Show conflicts to the
  // operator instead, including stale rows that would not advance latest.
  for (const saved of [previous, work.h24, work.h72, work.latest]) checkCumulative(row, saved);
  const observation = { workId: row.workId, plays: row.plays, followers: row.followers,
    manual: Boolean(row.window), window: row.window };
  if (!row.nominal) observation.observedAt = row.observedAt;
  const sameTime = [current, work.latest].find(point => point?.observedAt === row.observedAt);
  if (sameTime) for (const key of ['likes', 'comments', 'shares']) observation[key] = sameTime[key];
  const [next] = updateWindows([work], [observation], now);
  if (!next) fail('作品状态无效，请重新同步。');
  const updated = row.window ? next['h' + row.window] : next.latest;
  const captured = updated?.observedAt === row.observedAt && updated.plays === row.plays && updated.followers === row.followers;
  const changed = captured && (current?.observedAt !== updated.observedAt || current.followers == null);
  const addSeries = row.series && !work.series;
  if (!changed && !addSeries) {
    row.status = 'skip';
    row.reason = !row.window && !captured ? '已有更新的累计数据' : '已登记相同数据';
    return work;
  }
  row.status = 'ready';
  row.reason = !changed ? '仅补充栏目' : !row.window ? '仅更新最新累计数据' :
    row.nominal ? '补录历史快照' : '按采集时间登记复盘';
  return { ...work, ...(changed ? next : {}), series: work.series || row.series };
}

/** Caller must scope works to one synchronized account. Preview never persists
 * data, and any invalid row discards the entire staged result. */
export function previewCreatorImport({ works, text, now = Date.now() }) {
  if (!Array.isArray(works) || !Number.isSafeInteger(now) || now < 0 || now > 8.64e15) fail('作品数据或导入时间无效。');
  const decoded = decode(text);
  const { header, records, delimiter } = parse(decoded.text);
  const index = identify(header);
  const workMap = new Map();
  for (const work of structuredClone(works)) {
    const id = String(work?.workId);
    if (!/^[1-9]\d{0,31}$/.test(id) || workMap.has(id) ||
      (typeof work.workId !== 'string' && !Number.isSafeInteger(work.workId))) fail('同步记录中存在无效或重复的作品 ID，请重新同步。');
    workMap.set(id, work);
  }
  const pending = [];
  const rows = records.map(({ line, fields }) => {
    const row = { line, status: 'error', workId: '', title: '', window: null, plays: null, followers: null,
      series: '', reason: '', observedAt: null, nominal: false };
    try {
      if (fields.length !== header.length) fail('列数与表头不一致，请检查分隔符和带逗号的数值。');
      const at = readRow(row, key => fields[index[key]] ?? '', workMap, now);
      if (at != null) pending.push({ row, at });
    } catch (err) {
      if (!err.status) throw err;
      row.reason = err.message;
    }
    return row;
  });
  const last = new Map();
  for (const { row } of pending.sort((a, b) => a.at - b.at)) {
    try {
      workMap.set(row.workId, merge(row, workMap.get(row.workId), last.get(row.workId), now));
      last.set(row.workId, row);
    } catch (err) {
      if (!err.status) throw err;
      row.reason = err.message;
    }
  }
  const summary = { total: rows.length, ready: 0, error: 0, skip: 0 };
  for (const row of rows) summary[row.status]++;
  return { works: summary.error ? structuredClone(works) : [...workMap.values()], rows, summary,
    encoding: decoded.encoding, delimiter };
}
