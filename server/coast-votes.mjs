import { createHash } from 'node:crypto';

const videoPages = 10, commentPages = 20;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
const invalid = (message, status = 409) => Object.assign(new Error(message), { status });
const positiveId = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
const normalize = text => text.normalize('NFKC').toUpperCase().replace(/\s+/gu, '');

// Accept complete affirmative ballots only. Never scan arbitrary prose for a
// letter or a mention of a map (e.g. "不要A", "A还是B?", "B站" or "11").
function ballotReader(options) {
  if (!Array.isArray(options) || options.length !== 2 ||
      !options.every(name => typeof name === 'string' && name.trim() && name.length <= 64)) {
    throw invalid('投票需要两个明确的选项。', 400);
  }
  const names = options.map(normalize);
  if (names[0] === names[1]) throw invalid('投票选项不能相同。', 400);
  const ballots = names.map((name, i) => {
    const codes = i === 0 ? ['A', '1'] : ['B', '2'];
    return new Set([name, ...codes, ...codes.map(code => code + name)]);
  });
  return raw => {
    if (typeof raw !== 'string' || raw.length > 256) return -1;
    const vote = normalize(raw)
      .replace(/^(?:我)?(?:选择|选|投给|投票给|投|支持|要|想要)[:：]?/u, '')
      .replace(/^([AB12])[:,、.：]/u, '$1')
      .replace(/[!。.~👍❤❤️🔥]+$/u, '')
      .replace(/(?:一票|吧)$/u, '');
    const a = ballots[0].has(vote), b = ballots[1].has(vote);
    return a === b ? -1 : a ? 0 : 1;
  };
}

async function identity(cli) {
  if (!cli?.status) throw invalid('未配置抖音官方查询服务。', 503);
  const { auth, busy } = await cli.status();
  if (busy || !auth?.loggedIn || typeof auth.openId !== 'string' || !auth.openId.trim() || auth.openId === '0') {
    throw invalid('无法确认抖音授权账号，请先检查登录状态。');
  }
  return digest(auth.openId);
}

function nextPage(page, seen) {
  if (!positiveId(page.cursor) || seen.has(page.cursor)) {
    throw invalid('抖音返回了异常或重复的分页游标，未确认投票结果。', 502);
  }
  seen.add(page.cursor);
  return page.cursor;
}

async function* ownedPages(cli, limit) {
  const seen = new Set();
  let maxTime;
  for (let i = 0; i < limit; i++) {
    const page = await cli.videos(maxTime ? { count: 30, maxTime } : { count: 30 });
    if (!Array.isArray(page.videos) || typeof page.hasMore !== 'boolean') throw invalid('抖音作品列表格式有变，请稍后再试。', 502);
    yield page;
    if (!page.hasMore) break;
    maxTime = nextPage(page, seen);
  }
}

async function ownedVideo(cli, workId) {
  for await (const page of ownedPages(cli, videoPages)) {
    const video = page.videos.find(row => row.id === workId);
    if (video?.visibility && !['public','unknown'].includes(video.visibility))
      throw invalid('该作品当前不可公开查看，请核对可见范围与审核状态。');
    if (video) return video;
  }
  throw invalid('未在当前抖音账号最近 10 页作品中核实该作品 ID，请核对账号、作品及可见性。');
}

// Suggestions scan a small recent window. Binding always verifies the exact
// selected ID independently, including manually entered IDs on older pages.
export async function recentCoastVideos(cli, expectedOwner, matches) {
  const owner = await identity(cli);
  if (expectedOwner && owner !== expectedOwner) throw invalid('当前抖音账号与连载绑定账号不一致。');
  const found = new Map();
  let hasMore = false;
  for await (const page of ownedPages(cli, 3)) {
    hasMore = page.hasMore;
    for (const row of page.videos) {
      if (row?.visibility && !['public','unknown'].includes(row.visibility)) continue;
      if (!positiveId(row?.id) || row.id.length < 6 || !matches(row)) continue;
      if (!found.has(row.id)) found.set(row.id, { workId: row.id, title: row.title, createdAt: row.createdAt || '' });
    }
  }
  if (owner !== await identity(cli)) throw invalid('查找期间抖音授权账号发生变化，已丢弃本次结果。');
  return { candidates: [...found.values()], hasMore };
}

/** Recount from page zero on every poll. Only aggregate results leave this scope. */
export async function readCoastVotes(cli, { workId, options, expectedOwner } = {}) {
  if (!positiveId(workId)) throw invalid('请填写抖音作品数字 ID。', 400);
  const vote = ballotReader(options);
  const owner = await identity(cli);
  if (expectedOwner && expectedOwner !== owner) throw invalid('当前抖音账号与连载绑定账号不一致。');
  const video = await ownedVideo(cli, workId);
  const cursors = new Set(), seen = new Map(), voters = new Map();
  let complete = false, withheld = false, checkedAt, duplicates = 0, ignored = 0, pageToken = '0', expected = null;
  for (let i = 0; i < commentPages; i++) {
    const page = await cli.comments({ videoId: workId, pageToken });
    if (!Array.isArray(page.comments) || typeof page.hasMore !== 'boolean' || page.hasMore && !page.comments.length) {
      throw invalid('评论分页信息不完整，未确认投票结果。', 502);
    }
    checkedAt = page.checkedAt;
    withheld ||= page.withheld === true;
    if (page.total != null) {
      if (expected != null && expected !== page.total) throw invalid('读取期间评论总数发生变化，请稍后刷新。');
      expected = page.total;
    }
    for (const row of page.comments) {
      if (!positiveId(row.id)) throw invalid('无法核实评论 ID，未确认投票结果。', 502);
      const fingerprint = digest([row.author, row.reply, row.text]);
      if (seen.has(row.id)) {
        if (seen.get(row.id) !== fingerprint) throw invalid('读取期间同一评论的内容或作者发生变化，请稍后刷新。');
        duplicates++;
        continue;
      }
      seen.set(row.id, fingerprint);
      const choice = row.reply || !row.author ? -1 : vote(row.text);
      if (choice < 0) { ignored++; continue; }
      const key = digest(row.author);
      const mask = voters.get(key) ?? 0, bit = 1 << choice;
      if (mask & bit) duplicates++;
      voters.set(key, mask | bit);
    }
    if (!page.hasMore) {
      complete = !withheld && (expected == null || expected === seen.size);
      break;
    }
    pageToken = nextPage(page, cursors);
  }
  if (owner !== await identity(cli)) throw invalid('读票期间抖音授权账号发生变化，已丢弃本次结果。');
  const counts = [0, 0];
  for (const mask of voters.values()) {
    if (mask === 3) ignored += 2;
    else counts[mask - 1]++;
  }
  return { owner, counts, total: counts[0] + counts[1], ignored, duplicates, complete, checkedAt,
    title: video.title, createdAt: video.createdAt };
}
