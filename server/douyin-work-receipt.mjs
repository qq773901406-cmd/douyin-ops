// Compare only public work identifiers. OpenAPI item_id can be opaque and
// must never be used to manufacture a public video URL.
const workId = /^[1-9]\d{0,19}$/;
const invalid = message => Object.assign(new Error(message), { status: 409 });

// A later DOM read may fail with no effect of its own. Only the transfer's
// own explicit no-effect diagnostic can rule out a possible remote draft.
export function recordInterruptedUpload(upload, problem) {
  if (!upload || upload.uploadedAt) return;
  upload.effectState = problem.step === 'upload' && ['none', 'committed'].includes(problem.effectState)
    ? problem.effectState : 'unknown';
}

// Keep both the last acknowledged intent and any late platform response.
// Neither replaces the current on-disk evidence until a human reconciles it.
export function conflictingReceipt(expected, observed) {
  const fields = ['startedAt', 'submitStartedAt', 'browserUpload', 'openApiAttempts'];
  return { at: new Date().toISOString(),
    expected: Object.fromEntries(fields.filter(k => Object.hasOwn(expected, k)).map(k => [k, expected[k]])),
    ...(observed && { observed }) };
}

export function publicVideoUrl(id) {
  return typeof id === 'string' && workId.test(id) ? `https://www.douyin.com/video/${id}` : '';
}

function parseWorkLink(value, short) {
  if (typeof value !== 'string' || !value.trim()) return;
  let url;
  try { url = new URL(value); } catch { return; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return;
  const modal = url.searchParams.getAll('modal_id');
  if (short && url.hostname === 'v.douyin.com' && !modal.length && /^\/[A-Za-z0-9_-]{3,80}\/?$/.test(url.pathname))
    return { shortUrl: `https://v.douyin.com/${url.pathname.split('/')[1]}/` };
  if (!['www.douyin.com', 'douyin.com'].includes(url.hostname)) return;
  const id = /^\/video\/(\d{1,32})\/?$/.exec(url.pathname)?.[1];
  if (!id || modal.length > 1 || modal.length && modal[0] !== id) return;
  return { id };
}

export function workLink(value, { short = false } = {}) {
  const parsed = parseWorkLink(value, short);
  return parsed?.shortUrl || publicVideoUrl(parsed?.id);
}

// Read historical browser receipts without promoting a short link or an
// opaque OpenAPI item_id to a verified video ID. Any explicit contradiction
// blocks tracking until the user has checked the original submission.
export function trackingIdentity(row) {
  const ids = new Set();
  for (const value of [row.platformWorkId, row.boundWorkId, row.evidence?.platformWorkId, row.receiptConflict?.observed?.platformWorkId]) {
    if (value === '' || value == null) continue;
    if (typeof value !== 'string' || !/^\d{1,32}$/.test(value)) return { error: '作品回执中的编号无效，请核对原始记录。' };
    ids.add(value);
  }
  for (const value of [row.publishedUrl, row.platformUrl, row.boundUrl]) {
    if (value === '' || value == null) continue;
    const parsed = parseWorkLink(value, true);
    if (!parsed) return { error: '作品回执中的链接无效或有冲突，请核对原始记录。' };
    if (parsed.id) ids.add(parsed.id);
  }
  if (ids.size > 1) return { error: '同一回执包含不同作品编号，请先核对原始记录。' };
  return { workId: ids.values().next().value || '' };
}

function receiptLinks(row) {
  return [row.publishedUrl, row.platformUrl, row.boundUrl].map(value => workLink(value, { short: true })).filter(Boolean);
}

export function receiptWorkIds(row) {
  const links = receiptLinks(row).filter(link => !link.endsWith('/')).map(link => link.split('/').at(-1));
  return [row.platformWorkId, row.boundWorkId, row.evidence?.platformWorkId, row.receiptConflict?.observed?.platformWorkId, ...links].filter(Boolean);
}

export function ownsWork(row, url) {
  return receiptLinks(row).includes(url) || receiptWorkIds(row).some(id => publicVideoUrl(String(id)) === url);
}

export function reconciledWorkUrl(rows, row, value) {
  const url = workLink(value, { short: true });
  if (!url) throw invalid('请填写核实后的抖音视频链接，如 https://www.douyin.com/video/数字编号。');
  if (receiptWorkIds(row).some(id => publicVideoUrl(String(id)) !== url))
    throw invalid('作品链接与已有回执不一致，请核对原作品的完整视频链接。');
  if (rows.some(other => other.id !== row.id && ownsWork(other, url)))
    throw invalid('该作品链接已归属另一条记录，不能重复登记。');
  return url;
}
