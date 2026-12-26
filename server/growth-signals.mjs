// Account scoping belongs to the caller. Never join works by title, hashtag,
// publication day or author nickname. Counters are cumulative on ONE work.
const HOUR = 3600000, DAY = 24 * HOUR;
const WINDOWS = [24, 72], GRACE = 2 * HOUR;
const rows = value => Array.isArray(value) ? value.filter(v => v && typeof v === 'object') : [];
const label = (v, length) => typeof v === 'string' ? v.trim().slice(0, length) : '';
const iso = ms => new Date(ms).toISOString();
const round = n => Math.round(n * 100) / 100;
const ratio = (views, follows) => views > 0 && follows != null ? round(follows * 1000 / views) : null;
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
function key(v) {
  if (Number.isSafeInteger(v)) v = String(v);
  return typeof v === 'string' && /^[1-9]\d{0,31}$/.test(v) ? v : '';
}
function count(v) {
  if (typeof v === 'string' && /^(0|[1-9]\d*)$/.test(v)) v = Number(v);
  return Number.isSafeInteger(v) && v >= 0 ? v : null;
}
function instant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  const at = Date.parse(value);
  // JS accepts dates such as February 30 and silently rolls them into March.
  if (!Number.isFinite(at) || at < 0 || iso(Date.parse(value.slice(0, 10))).slice(0, 10) !== value.slice(0, 10)) return NaN;
  return at;
}
function clock(now) {
  if (!Number.isSafeInteger(now) || now < 0 || now > 8.64e15) fail('复盘时间无效。');
}
function windowAt(age) {
  return WINDOWS.find(h => age >= h * HOUR && age < h * HOUR + GRACE);
}
function point(row, at) {
  const plays = count(row.plays), follows = count(row.followers);
  const followers = plays !== null && follows !== null && follows <= plays ? follows : null;
  return { observedAt: iso(at), plays, followers, perK: ratio(plays, followers),
    likes: count(row.likes), comments: count(row.comments), shares: count(row.shares), manual: row.manual === true };
}
function workRow(id, input, published) {
  return { workId: id, title: label(input.title, 180), series: label(input.series, 80),
    visibility: input.visibility === 'public' ? 'public' : 'unknown',
    publishedAt: iso(published), latest: null, h24: null, h72: null };
}
function compatible(work, sample, at) {
  for (const known of [work.h24, work.h72, work.latest]) {
    if (!known) continue;
    const previous = Date.parse(known.observedAt);
    for (const field of ['plays', 'followers']) {
      if (known[field] === null || sample[field] === null) continue;
      if (previous <= at && known[field] > sample[field] || previous >= at && known[field] < sample[field]) return false;
    }
  }
  return true;
}
function richer(candidate, saved) {
  return !saved || (saved.plays === null && candidate.plays !== null) ||
    (saved.followers === null && candidate.followers !== null);
}
function save(work, sample, hours) {
  const old = work.latest;
  // Do not stitch followers from a different poll to a newer play count.
  if (!old || (sample.observedAt > old.observedAt && (sample.plays !== null || old.plays === null)) ||
    (old.observedAt === sample.observedAt && richer(sample, old))) work.latest = sample;
  if (!hours || sample.plays === null) return;
  const capture = work['h' + hours];
  if (!capture?.manual && richer(sample, capture)) work['h' + hours] = sample;
}

// Read back only data owned by this projection. A clock rollback must not erase
// committed captures, but a read for an earlier instant cannot display them.
function restore(previous, through = Infinity) {
  const map = new Map();
  for (const row of rows(previous)) {
    const id = key(row.workId), start = instant(row.publishedAt);
    if (!id || !Number.isFinite(start) || start > through) continue;
    const work = map.get(id) || workRow(id, row, start);
    if (Date.parse(work.publishedAt) !== start) continue;
    for (const hours of [...WINDOWS, null]) {
      const raw = hours ? row['h' + hours] : row.latest;
      const at = instant(raw?.observedAt);
      if (!Number.isFinite(at) || at < start || at > through || (hours && windowAt(at - start) !== hours)) continue;
      const sample = point(raw, at);
      if (sample.manual) {
        const recorded = instant(raw.recordedAt);
        if (!Number.isFinite(recorded) || recorded < at || recorded > through) continue;
        sample.recordedAt = iso(recorded);
        sample.nominal = raw.nominal === true;
      }
      if (compatible(work, sample, at)) save(work, sample, hours);
    }
    map.set(id, work);
  }
  return map;
}
const newest = (a, b) => b.publishedAt.localeCompare(a.publishedAt) || a.workId.localeCompare(b.workId);

/** Keep the first usable sample in [24h,26h) and [72h,74h). A complete
 * same-window pair may replace a play-only reading. Later polls do not move
 * a captured pair. Manual backfills are explicit and retain recording time. */
export function updateWindows(previousWorks, observations, now = Date.now()) {
  clock(now);
  const map = restore(previousWorks);
  const ordered = rows(observations).map(raw => ({ raw, observed: instant(raw.observedAt) }))
    .sort((a, b) => Number(a.raw.manual === true) - Number(b.raw.manual === true) ||
      (a.observed || 0) - (b.observed || 0));
  for (const { raw, observed } of ordered) {
    const manual = raw.manual === true, id = key(raw.workId), saved = map.get(id);
    const start = instant(raw.publishedAt ?? saved?.publishedAt);
    if (!id || !Number.isFinite(start) || start > now || (raw.platform && !['douyin', '抖音'].includes(raw.platform)) ||
      (raw.visibility && !['public', 'unknown'].includes(raw.visibility))) {
      if (manual) fail('请核对作品 ID 和真实发布时间。');
      continue;
    }
    if (saved && start !== Date.parse(saved.publishedAt)) {
      if (manual) fail('发布时间与已登记作品不一致。', 409);
      continue;
    }
    const work = saved || workRow(id, raw, start);
    if (manual && !WINDOWS.includes(raw.window)) fail('请选择 24 或 72 小时复盘。');
    const nominal = manual && raw.observedAt == null;
    const at = nominal ? start + raw.window * HOUR : observed;
    const hours = windowAt(at - start);
    if (!Number.isFinite(at) || at < start || at > now || (manual && hours !== raw.window)) {
      if (manual) fail('复盘时间未到，或实际统计时间不在所选窗口内。');
      continue;
    }
    const sample = point(raw, at);
    if (manual) {
      if (sample.plays == null || sample.followers == null) fail('请填写同期累计播放和作品吸粉数，吸粉人数不能超过播放量。');
      sample.nominal = nominal;
      sample.recordedAt = iso(now);
      const existing = work['h' + hours];
      if (existing?.followers != null) {
        if (existing.plays === sample.plays && existing.followers === sample.followers) continue;
        fail('该窗口已有完整数据，未重复覆盖。', 409);
      }
    }
    if (!compatible(work, sample, at)) {
      if (manual) fail('累计数据与先后记录冲突，请核对统计时段和作品。', 409);
      continue;
    }
    work.title ||= label(raw.title, 180);
    work.series ||= label(raw.series, 80);
    if (raw.visibility === 'public') work.visibility = 'public';
    save(work, sample, hours);
    map.set(id, work);
  }
  return [...map.values()].sort(newest);
}

function review(work, now) {
  const start = Date.parse(work.publishedAt), {h24, h72} = work;
  const output = { ...work, delta: { plays: null, followers: null, perK: null, intervalPerK: null }, nextDue: null };
  for (const h of WINDOWS) {
    const due = start + h * HOUR;
    const status = work['h' + h] ? 'captured' : now < due ? 'pending' : now < due + GRACE ? 'due' : 'missed';
    output['status' + h] = status;
    if (status === 'due' || status === 'pending') output.nextDue ||= iso(due);
  }
  if (h24 && h72) {
    const change = output.delta;
    change.plays = h72.plays - h24.plays;
    if (h24.followers !== null && h72.followers !== null) {
      change.followers = h72.followers - h24.followers;
      change.intervalPerK = ratio(change.plays, change.followers);
      if (h24.perK !== null && h72.perK !== null) change.perK = round(h72.perK - h24.perK);
    }
  }
  return output;
}

function median(numbers) {
  const sorted = [...numbers].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
const rate = sample => sample.followers * 1000 / sample.plays;
const evaluated = sample => sample?.plays >= 500 && sample.followers !== null;
// Reviews are ordered by canonical UTC instant. Stop as soon as a comparison
// cohort is full, even if a large archive is loaded on the daily overview.
function* historyOf(reviews, target, from = 0) {
  const cutoff = iso(Date.parse(target.publishedAt) - 60 * DAY);
  for (let i = from; i < reviews.length; i++) {
    const row = reviews[i];
    if (row.publishedAt < cutoff) break;
    if (row.publishedAt < target.publishedAt) yield row;
  }
}

// Use the three most recent mature posts, not three cherry-picked failures.
// One missing sample or one rebound breaks the streak. Only the planning
// weight changes. Execution state, approvals and cadence stay with the caller.
function frequency(reviews, recent, now) {
  const groups = new Map(), result = [];
  for (const item of recent) {
    if (!item.series || item.status72 === 'pending') continue;
    if (!groups.has(item.series)) groups.set(item.series, []);
    const group = groups.get(item.series);
    if (group.length < 3) group.push(item);
  }
  for (const [series, group] of groups) {
    if (group.length < 3 || !group.every(row => evaluated(row.h72))) continue;
    const newest = group[0], until = Date.parse(newest.h72.observedAt) + 7 * DAY;
    if (now >= until) continue;
    const control = [];
    for (const row of historyOf(reviews, newest)) {
      if (row.series && row.series !== series && evaluated(row.h72)) control.push(row);
      if (control.length === 12) break;
    }
    if (control.length < 3 || control.reduce((n, r) => n + r.h72.followers, 0) < 10) continue;
    const base = median(control.map(row => rate(row.h72)));
    if (base < 2 || !group.every(row => rate(row.h72) < base / 2)) continue;
    const scores = group.map(row => round(rate(row.h72)));
    result.push({ series, until: iso(until), scale: 0.5, baseline: round(base), samples: control.length,
      workIds: group.map(row => row.workId), scores,
      reason: `最近 3 条在 72 小时每千播放吸粉 ${scores.join('、')} 人，均低于其他栏目 ${control.length} 条同期中位数（${round(base)} 人）的一半。7 天内降低推荐频率，再复测。` });
  }
  return result;
}

function comparisonGroup(reviews, work, start, window, compareFollowers=true) {
  const plays = [], paired = [], field = 'h'+window;
  for (const row of historyOf(reviews, work, start)) {
    if (row[field]?.plays > 0 && plays.length < 12) plays.push(row[field].plays);
    if (evaluated(row[field])) paired.push(row[field]);
    if (paired.length === 12 || !compareFollowers && plays.length === 12) break;
  }
  return { plays, paired, baseline: paired.length >= 3 ? median(paired.map(rate)) : null };
}

function findSignals(reviews, recent, cooldowns) {
  const recommendations = [], breakouts = [];
  const cooling = new Set(cooldowns.map(row => row.series));
  for (const [index, work] of recent.entries()) {
    const window = work.h72 ? 72 : 24, field = 'h' + window, sample = work[field];
    if (!(sample?.plays >= 500)) continue;
    const item = { workId: work.workId, title: work.title, series: work.series, window,
      plays: sample.plays, followers: sample.followers, perK: sample.perK, manual: sample.manual };
    // Peers are strictly older distinct works from the same account. We
    // never compare 24h plays against 72h totals or unrestricted lifetime data.
    const peers = comparisonGroup(reviews, work, index + 1, window, evaluated(sample));
    const base = peers.plays.length >= 3 ? median(peers.plays) : null;
    if (base !== null && sample.plays >= base * 2) {
      const multiple = round(sample.plays / base);
      // A reach spike and a reason to follow are separate observations. Use
      // the existing low-efficiency thresholds only as a prompt to retest.
      const gap = evaluated(sample) && peers.baseline >= 2 && rate(sample) < peers.baseline / 2 &&
        peers.paired.reduce((n, row) => n + row.followers, 0) >= 10;
      const conversion = gap ? { baseline: round(peers.baseline), samples: peers.paired.length } : null;
      breakouts.push({ ...item, baseline: base, samples: peers.plays.length, multiple, cooling: cooling.has(work.series),
        ...(conversion ? {conversionGap:conversion} : {}),
        reason: `${window} 小时播放 ${sample.plays}，为此前 ${peers.plays.length} 条相同时段中位数的 ${multiple} 倍。` +
          (sample.followers === null ? '尚无单篇吸粉数据。' : `每千播放吸粉 ${sample.perK} 人。`) +
          (gap ? `此前 ${conversion.samples} 条同期吸粉中位数为 ${conversion.baseline} 人／千播放。保留开场，片尾试着讲清下一期能看到什么。` : '') });
    }
    // Use the latest complete pair. A plays-only 72 h sample does not erase
    // the 24 h comparison, and a true zero at 72 h must never be ignored.
    const earlyOnly = window === 72 && sample.followers === null;
    const pair = earlyOnly ? work.h24 : sample;
    if (cooling.has(work.series) || !evaluated(pair) || pair.followers < 3) continue;
    const hours = earlyOnly ? 24 : window;
    const {paired,baseline} = earlyOnly ? comparisonGroup(reviews, work, index + 1, hours) : peers;
    if (baseline === null) continue;
    const efficiency = rate(pair);
    if (efficiency >= baseline * 1.25 && efficiency >= baseline + 1) {
      recommendations.push({ ...item, window:hours, plays:pair.plays, followers:pair.followers, perK:pair.perK, manual:pair.manual,
        ...(earlyOnly ? {earlyOnly:true} : {}), baseline: round(baseline), samples: paired.length, lift: round(efficiency - baseline),
        reason: `${hours} 小时每千播放吸粉 ${pair.perK} 人，此前 ${paired.length} 条同期中位数为 ${round(baseline)} 人。` +
          (earlyOnly ? '72 小时缺单篇吸粉，仅作早期线索。' : '') + '建议沿用题材，换一个开场复测。' });
    }
  }
  recommendations.sort((a, b) => Number(!!a.earlyOnly) - Number(!!b.earlyOnly) || b.lift - a.lift || b.followers - a.followers);
  breakouts.sort((a, b) => b.multiple - a.multiple || b.plays - a.plays);
  return { recommendations, breakouts };
}

/** A due window remains due until a play count arrives or the grace period
 * expires. Callers must rate-limit retries even when nextDue is in the past. */
export function growthSignals(works, now = Date.now()) {
  clock(now);
  const reviews = [...restore(works, now).values()].sort(newest).map(row => review(row, now));
  const summary = { works: reviews.length, captured24: 0, captured72: 0, paired24: 0, paired72: 0,
    due: 0, pending: 0, missed: 0 };
  let nextDue = null;
  const dueIds = [];
  for (const item of reviews) {
    if (item.nextDue && (!nextDue || item.nextDue < nextDue)) nextDue = item.nextDue;
    for (const h of WINDOWS) {
      const status = item['status' + h];
      if (status === 'captured') {
        summary['captured' + h]++;
        if (item['h' + h].perK !== null) summary['paired' + h]++;
      } else summary[status]++;
      if (status === 'due') dueIds.push(item.workId);
    }
  }
  const recent = reviews.filter(row => Date.parse(row.publishedAt) >= now - 30 * DAY);
  const cooldowns = frequency(reviews, recent, now);
  return { nextDue, dueIds, reviews, summary, cooldowns, ...findSignals(reviews, recent, cooldowns) };
}
