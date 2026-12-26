import { isDeepStrictEqual } from 'node:util';
import { bilibiliWorkURL } from '../lib/bilibili-work-url.mjs';
import { failure, validateBilibiliObservation } from './bilibili-observation.mjs';

function validateTarget(target) {
  const account = target?.account;
  const work = bilibiliWorkURL(target?.url);
  if (typeof target?.jobId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(target.jobId) ||
      !work || work.bvid !== target.bvid || work.url !== target.url ||
      typeof target.title !== 'string' || !target.title.trim() || [...target.title].length > 80 ||
      typeof account?.name !== 'string' || !account.name.trim() || [...account.name].length > 100 ||
      typeof account.uid !== 'string' || !/^(?:[1-9]\d{0,19})?$/.test(account.uid) ||
      target.assetSha256 !== undefined && (typeof target.assetSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(target.assetSha256)))
    throw failure('B 站回采记录缺少有效的投稿、作品或账号信息。');
}

function unique(target, jobs, ids) {
  validateTarget(target);
  if (jobs.has(target.jobId) || ids.has(target.bvid)) throw failure('B 站任务编号或 BV 编号重复，请核对原投稿。');
  jobs.add(target.jobId);
  ids.add(target.bvid);
}

export function bilibiliTargets(jobs) {
  const targets = [], refs = new Set(), ids = new Set();
  for (const job of jobs) {
    if (!['submitted', 'published'].includes(job.status)) continue;
    const work = bilibiliWorkURL(job.receipt?.url);
    if (!work) continue;
    if (job.receipt.bvid !== undefined && job.receipt.bvid !== work.bvid) throw failure('B 站作品编号与稿件链接不一致。');
    const target = { jobId: job.id, title: job.title, account: { uid: job.account?.uid ?? '', name: job.account?.name }, ...work,
      ...(job.video?.sha256 !== undefined ? { assetSha256: job.video.sha256 } : {}) };
    unique(target, refs, ids);
    targets.push(target);
  }
  return targets;
}

export function validateBilibiliTracking(value) {
  if (value?.version !== 1 || !Array.isArray(value.records)) throw failure('B 站回采账本格式无效，请检查备份。');
  const jobs = new Set(), works = new Set();
  for (const row of value.records) {
    unique(row?.target, jobs, works);
    if (!Number.isSafeInteger(row.sequence) || !Number.isSafeInteger(row.projectedSequence) ||
        row.sequence < 1 || row.projectedSequence < 0 || row.projectedSequence > row.sequence ||
        row.projectionError !== undefined && typeof row.projectionError !== 'string')
      throw failure('B 站回采序号无效。');
    validateBilibiliObservation(row.target, row.observation);
  }
  return value;
}

export function checkBilibiliTarget(expected, current) {
  if (!current || expected.jobId !== current.jobId || expected.title !== current.title ||
      expected.bvid !== current.bvid || expected.url !== current.url ||
      expected.account.uid !== current.account.uid || expected.account.name !== current.account.name ||
      expected.assetSha256 && expected.assetSha256 !== current.assetSha256)
    throw failure('B 站原投稿的账号、素材、标题或作品编号已变化，停止回采并保留原回执。');
}

export function sameBilibiliReceipt(a, b) {
  return !!b && a.sequence === b.sequence && isDeepStrictEqual(a.target, b.target) &&
    isDeepStrictEqual(a.observation, b.observation);
}

export function selectBilibiliBatch(targets, records, jobId, limit = 20) {
  const prior = new Map(records.map(row => [row.target.jobId, row]));
  const works = new Map(records.map(row => [row.target.bvid, row.target.jobId]));
  const candidates = targets.filter(t => !jobId || t.jobId === jobId);
  if (!candidates.length) throw failure('没有带 BV 作品链接的已提交或已发布 B站回执。');
  for (const target of candidates) {
    const saved = prior.get(target.jobId);
    if (saved) checkBilibiliTarget(saved.target, target);
    if (works.has(target.bvid) && works.get(target.bvid) !== target.jobId)
      throw failure('本条 BV 号已有另一份回采记录，不能重新归属。');
  }
  // Unseen submissions first, then the oldest sample. Break timestamp ties
  // by count so a coarse or fixed clock cannot starve the end of the list.
  return candidates.map(target => {
    const record = prior.get(target.jobId);
    return { target, record, at: record ? Date.parse(record.observation.observedAt) : -Infinity };
  }).sort((a, b) => a.at - b.at || (a.record?.sequence || 0) - (b.record?.sequence || 0)).slice(0, limit);
}

export function saveBilibiliObservation(state, target, observation, before) {
  const record = state.records.find(row => row.target.jobId === target.jobId);
  if (record) {
    checkBilibiliTarget(record.target, target);
    if (!before || !sameBilibiliReceipt(before, record) || record.projectedSequence !== record.sequence)
      throw failure('B 站回采记录已变更或尚未同步，未覆盖现有观察。');
    const delta = Date.parse(observation.observedAt) - Date.parse(record.observation.observedAt);
    if (delta < 0 || delta === 0 && !isDeepStrictEqual(observation, record.observation))
      throw failure('B 站观察时间倒退或同一时间的结果不一致，已保留原记录。');
  } else if (before || state.records.some(row => row.target.bvid === target.bvid))
    throw failure('B 站回采记录已移除或作品已关联其他投稿，未写入。');
  const saved = { target, observation, sequence: (record?.sequence || 0) + 1, projectedSequence: record?.projectedSequence || 0 };
  if (record) Object.assign(record, saved, { projectionError: '' });
  else state.records.push(saved);
  return structuredClone(saved);
}
