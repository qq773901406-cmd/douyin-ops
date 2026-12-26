import { saveObservationResult } from './observation-write.mjs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { shanghaiDay } from '../shared/automation-model.mjs';
import { parseZonedTime } from '../workbuddy/connector/lib/task-time.mjs';
import { failure } from './bilibili-observation.mjs';
import { checkBilibiliTarget, sameBilibiliReceipt } from './bilibili-receipts.mjs';

const source = 'bilibili-tracking';
const description = { published: '已发布', pending: '审核中', rejected: '审核未通过' };
const problem = error => String(error?.message || error || 'B 站本地同步失败。').slice(0, 1000);
const metricId = (job, day) => 'bilibili-' + createHash('sha256').update(job + ':' + day).digest('hex').slice(0, 32);
const byJob = records => new Map(records.map(record => [record.target.jobId, record]));

function indexRows(rows) {
  const byId = new Map();
  for (const row of rows) {
    if (byId.has(row.id)) throw failure('工作区存在重复记录编号，请检查原记录。');
    byId.set(row.id, row);
  }
  return byId;
}

const reviewSummary = state => '平台当前状态为' + description[state] + '。原始投稿回执保留。';

// Validate both destinations before changing either. A lost acknowledgement
// can leave the exact same observation in the workspace. A matching clock
// by itself does not identify that observation.
function shouldWrite(row, target, observation, day) {
  if (!row) return true;
  const time = parseZonedTime(observation.observedAt);
  if (row.source !== source || row.platform !== 'bilibili' || row.platformWorkId !== target.bvid ||
      row.publishedUrl !== target.url || row.accountUid && row.accountUid !== target.account.uid ||
      row.assetSha256 && row.assetSha256 !== target.assetSha256 ||
      (row.sourceTarget !== undefined || day) && row.sourceTarget !== target.jobId || day && row.date !== day)
    throw failure('B 站审核或指标编号与工作区已有记录冲突，未覆盖原数据。');
  const prior = parseZonedTime(day ? row.collectedAt : row.observedAt);
  if (!Number.isFinite(prior) || prior > time) throw failure('工作区已有较新记录或观察时间不可核实，未写入较旧结果。');
  if (day && row.metricObservedAt !== undefined) {
    const times = row.metricObservedAt;
    if (!times || typeof times !== 'object' || Array.isArray(times) || Object.values(times).some(value => {
      const at = parseZonedTime(value);
      return !Number.isFinite(at) || at > prior || shanghaiDay(at) !== day;
    })) throw failure('B 站分项指标时间与工作区回采记录不一致，请核对原始凭据。');
  }
  if (prior < time) return true;
  const same = day ?
    isDeepStrictEqual(row.rawMetrics, observation.rawMetrics) && Object.entries(observation.metrics).every(([key, value]) =>
      row[key] === value && parseZonedTime(row.metricObservedAt?.[key]) === prior) &&
      Object.entries(row.metricObservedAt || {}).every(([key, value]) =>
        parseZonedTime(value) !== prior || Object.hasOwn(observation.metrics, key)) :
    row.reviewState === observation.reviewState;
  if (!same || !isDeepStrictEqual(row.evidence, observation.evidence))
    throw failure('同一回采时间已有不同的 B 站审核、指标或证据，请核对原始记录。');
  return false;
}

function applyRecord(state, reviews, metrics, { target, observation }) {
  const time = parseZonedTime(observation.observedAt), day = shanghaiDay(time);
  const recordId = 'bilibili-review-' + target.jobId;
  const id = metricId(target.jobId, day), keys = Object.keys(observation.metrics);
  let review = reviews.get(recordId), metric = metrics.get(id);
  // Check both destinations before touching either one. A manual note or
  // metric with a matching ID must never become a platform receipt.
  const writeReview = shouldWrite(review, target, observation);
  const writeMetric = keys.length && shouldWrite(metric, target, observation, day);
  if (!writeReview && !writeMetric) return false;
  const fields = { source, platform: 'bilibili', platformWorkId: target.bvid, sourceTarget: target.jobId,
    accountUid: target.account.uid, publishedUrl: target.url, date: day, evidence: observation.evidence,
    ...(target.assetSha256 ? { assetSha256: target.assetSha256 } : {}) };
  if (!review) {
    review = { id: recordId, type: 'B站审核回采', category: '动作', title: target.title };
    state.records.push(review);
    reviews.set(recordId, review);
  }
  if (writeReview) {
    if (review.summary === undefined || review.summary === reviewSummary(review.reviewState))
      review.summary = reviewSummary(observation.reviewState);
    Object.assign(review, fields, { observedAt: observation.observedAt, reviewState: observation.reviewState });
  }
  if (!writeMetric) return true;
  if (!metric) {
    metric = { id, mTitle: target.title };
    state.metrics.push(metric);
    metrics.set(id, metric);
  }
  const metricObservedAt = { ...metric.metricObservedAt };
  for (const key of keys) metricObservedAt[key] = observation.observedAt;
  Object.assign(metric, fields, observation.metrics, { metricObservedAt, collectedAt: observation.observedAt,
    rawMetrics: observation.rawMetrics });
  return true;
}

function unchanged(record, index) {
  const current = index.get(record.target.jobId);
  if (!sameBilibiliReceipt(record, current)) throw failure('B 站回采回执已变化，未使用旧结果。');
  return current;
}

// Commit each browser read immediately. Once the session is closed, project
// the completed part of the batch in one workspace transaction and acknowledge
// successful jobs in one journal update. No browser work on a replay.
export async function projectBilibili(service, records) {
  if (!records.length) return;
  const saved = byJob((await service.store.read()).value.records);
  const entries = [];
  for (const record of records) {
    const current = unchanged(record, saved);
    if (current.sequence !== current.projectedSequence) entries.push({ record: current, error: '' });
  }
  if (!entries.length) return;
  const noChanges = new Error('没有可写入工作区的回执。');
  try {
    if (!service.workspace) throw failure('工作区未连接，已保留回采证据，等待归档。');
    await saveObservationResult(service.workspace, async state => {
      const [targets, latest] = await Promise.all([service.targets(), service.store.read()]);
      const owners = new Map(targets.map(target => [target.jobId, target]));
      const receipts = byJob(latest.value.records);
      const reviews = indexRows(state.records), metrics = indexRows(state.metrics);
      let applied = false;
      for (const entry of entries) {
        const { record } = entry;
        try {
          const current = unchanged(record, receipts);
          if (current.sequence === current.projectedSequence) continue;
          checkBilibiliTarget(record.target, owners.get(record.target.jobId));
          if (applyRecord(state, reviews, metrics, record)) applied = true;
        } catch (error) { entry.error = problem(error); }
      }
      // An empty update would create a previously missing workspace and
      // invalidate other tabs' revisions, even though every job was blocked.
      if (!applied) throw noChanges;
    });
  } catch (error) {
    if (error !== noChanges) for (const entry of entries) entry.error ||= problem(error);
  }
  try {
    await service.store.update(state => {
      const index = byJob(state.records);
      for (const entry of entries) {
        let current;
        try { current = unchanged(entry.record, index); }
        catch (error) { entry.error = problem(error); continue; }
        if (current.projectedSequence === current.sequence) { entry.error = ''; continue; }
        current.projectionError = entry.error;
        if (!entry.error) current.projectedSequence = current.sequence;
      }
    });
  } catch (error) {
    // An interrupted release after the rename can lose only the confirmation.
    const latest = await service.store.read().catch(() => null);
    if (!latest) throw error;
    const index = byJob(latest.value.records);
    if (!entries.every(({ record }) => {
      const current = index.get(record.target.jobId);
      return sameBilibiliReceipt(record, current) && current.projectedSequence === record.sequence;
    })) throw error;
    return;
  }
  const failed = entries.find(entry => entry.error);
  if (failed) throw failure(failed.error);
}
