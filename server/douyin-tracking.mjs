import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { reservationWait } from '../lib/bsk-window-guard.mjs';
import { parseZonedTime, validCalendarDay } from '../workbuddy/connector/lib/task-time.mjs';
import { dailyPreview, shanghaiDay } from '../shared/automation-model.mjs';
import { startScheduler, stopScheduler } from './scheduler-lifecycle.mjs';
import { idleSchedule } from './idle-schedule.mjs';
import { releasePublicationResources } from './publication-lease.mjs';
import { confirmedProjections, projectObservations } from './douyin-projection.mjs';
import { trackingIdentity } from './douyin-work-receipt.mjs';
import { liveClaims, submissionClaims } from './douyin-ownership.mjs';
import { saveObservationResult } from './observation-write.mjs';

const fail = (message, status = 409) => Object.assign(new Error(message), { status });
const eligible = new Set(['submitted', 'published', 'uncertain']);
const reviews = new Set(['pending', 'published', 'rejected', 'unknown']);
const counts = ['plays', 'likes', 'mComments', 'shares', 'saves', 'followers'];
const percentages = ['completion', 'retention', 'conversion'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validTime = value => Number.isFinite(parseZonedTime(value));
const sameOrNewer = (a, b) => validTime(a) && Date.parse(a) >= Date.parse(b);
const compact = value => String(value || '').replace(/\s+/g, '');
const automaticStatuses = new Set(['submitted', 'published']);
const dailyTimePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const automaticWindowMs = 10 * 60000;
class BatchSkipped extends Error {}
class ConfirmationError extends Error {
  constructor(cause) {
    super(String(cause?.message || cause), { cause });
    this.status = cause?.status;
    this.code = cause?.code;
  }
}
const errorsOf = rows => rows.filter(row => row.error).map(row => `${row.ref}：${row.error}`).join('\n').slice(0, 1500);
const combinedError = (...messages) => [...new Set(messages.filter(Boolean).map(String))].join(' ').slice(0, 1500);
const scheduledAt = (day, time) => new Date(`${day}T${time}:00+08:00`).toISOString();
const nextDay = day => shanghaiDay(Date.parse(`${day}T12:00:00+08:00`) + 86400000);
const firstFutureDay = (now, time) => {
  const day = shanghaiDay(now);
  return now < Date.parse(scheduledAt(day, time)) ? day : nextDay(day);
};
const defaultConfig = now => ({ enabled: true, dailyTime: '06:30', timeZone: 'Asia/Shanghai', firstDay: firstFutureDay(now, '06:30') });
const reviewWindowsAllowed = config => config?.enabled === true && config.allowReviewWindows === true;

function nextAutomaticAt(state, now) {
  const config = state.config || defaultConfig(now);
  if (!config.enabled) return '';
  let day = shanghaiDay(now);
  if (day < config.firstDay) day = config.firstDay;
  const consumed = new Set((state.automaticRuns || []).map(run => run.day));
  while (consumed.has(day) || now - Date.parse(scheduledAt(day, config.dailyTime)) > automaticWindowMs) day = nextDay(day);
  return scheduledAt(day, config.dailyTime);
}

function conflictingLink(url, workId) {
  const video = url.pathname.match(/^\/video\/(\d+)\/?$/)?.[1];
  const modal = url.searchParams.getAll('modal_id');
  return !!(video && video !== workId) || modal.length > 1 || (modal.length === 1 && modal[0] !== workId);
}

function workUrl(input, workId) {
  let url;
  try { url = new URL(input); } catch {}
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port
    || !['www.douyin.com', 'douyin.com'].includes(url.hostname)
    || url.pathname !== `/video/${workId}` || conflictingLink(url, workId)) throw fail('作品链接必须与抖音作品编号一致。', 400);
  return `https://www.douyin.com/video/${workId}`;
}

function metricsFrom(input = {}) {
  if (!object(input)) throw fail('效果指标必须是对象。', 400);
  const metrics = {};
  for (const key of Object.keys(input)) {
    if (![...counts, ...percentages].includes(key)) throw fail(`不支持的效果指标：${key}`, 400);
    const value = input[key];
    // A missing field is unknown; it is never a measured zero.
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0
      || (counts.includes(key) ? !Number.isSafeInteger(value) : value > 100)) throw fail(`效果指标 ${key} 无效。`, 400);
    metrics[key] = value;
  }
  return metrics;
}

function evidenceFrom(evidence, workId) {
  let evidenceUrl;
  try { evidenceUrl = new URL(evidence?.url); } catch {}
  if (!evidenceUrl || evidenceUrl.protocol !== 'https:' || evidenceUrl.username || evidenceUrl.password || evidenceUrl.port
    || !['creator.douyin.com', 'www.douyin.com', 'douyin.com'].includes(evidenceUrl.hostname)
    || conflictingLink(evidenceUrl, workId)
    || typeof evidence?.text !== 'string' || !evidence.text.trim() || evidence.text.length > 20000) {
    throw fail('审核观察需要抖音页面地址和可核实的页面文字。', 400);
  }
  return { url: evidenceUrl.href, text: evidence.text };
}

function observationFrom(input) {
  if (!object(input) || typeof input.accountId !== 'string' || !input.accountId.trim()
    || typeof input.workId !== 'string' || !/^\d{1,32}$/.test(input.workId)
    || !reviews.has(input.reviewState) || !validTime(input.observedAt)) throw fail('审核观察缺少账号、作品编号、状态或时间。', 400);
  const result = {
    accountId: input.accountId, workId: input.workId, url: workUrl(input.url, input.workId),
    reviewState: input.reviewState, observedAt: new Date(input.observedAt).toISOString(),
    evidence: evidenceFrom(input.evidence, input.workId),
    metrics: metricsFrom(input.metrics)
  };
  if (input.publishedAt !== undefined) {
    if (!validTime(input.publishedAt) || Date.parse(input.publishedAt) > Date.parse(result.observedAt) + 300000) throw fail('平台发布时间无效。', 400);
    result.publishedAt = new Date(input.publishedAt).toISOString();
  }
  return result;
}

function targetFrom(kind, row) {
  const binding = kind === 'daily' ? row.binding : row.approval;
  if (!eligible.has(row.status) || dailyPreview(row) || !validTime(row.submitStartedAt)
    || !binding?.accountId || !binding.browserId || !/^[a-f0-9]{64}$/.test(kind === 'daily' ? row.sha256 : binding.sha256)) return null;
  const ref = `${kind}:${row.id}`, receipt = trackingIdentity(row);
  const bindingIssue = receipt.error || (row.platformTrackingRef && row.platformTrackingRef !== ref
    ? '本条提交已关联其他回采记录，请核对原始回执。' : '');
  return {
    ref, kind, id: row.id, accountId: binding.accountId, browserId: binding.browserId,
    ...(receipt.workId ? { receiptWorkId: receipt.workId } : {}), ...(bindingIssue ? { bindingIssue } : {}),
    sha256: kind === 'daily' ? row.sha256 : binding.sha256, submitStartedAt: row.submitStartedAt,
    draftId: (kind === 'daily' ? row.draftId : row.sourceDraftId) || '',
    title: (kind === 'queue' ? binding.title ?? row.title : row.title) || '',
    caption: (kind === 'queue' ? binding.caption ?? row.caption : row.caption) || '',
    status: row.status, publishedUrl: row.publishedUrl || '',
    reconciledAt: row.reconciledAt || '', reconciledResult: row.reconciledResult || ''
  };
}
const identity = target => digest([target.ref, target.accountId, target.browserId, target.sha256, target.submitStartedAt, target.draftId]);
const guardIdentity = target => digest([identity(target), target.title, target.caption, target.status, target.publishedUrl, target.reconciledAt, target.reconciledResult]);
const sampleId = (accountId, workId, day) => `douyin-${digest([accountId, workId, day]).slice(0, 32)}`;
const pendingProjection = row => row.projectedSequence < row.sequence;
function checkReceipt(target, workId) {
  if (target.bindingIssue) throw fail(target.bindingIssue);
  if (target.receiptWorkId && target.receiptWorkId !== workId) throw fail('观察作品与已核实链接或平台回执不一致。');
}
// Include actual evidence and samples: an in-place correction must invalidate
// any cached acknowledgement even when the sequence and timestamp are equal.
const projectionKey = row => digest([row.sequence, row.target, row.binding, row.observation, row.samples]);
const acknowledgementDelays = [0, 60_000, 5 * 60_000];

// Confirmation failures belong to a particular observation, not to the
// browser. Derive them from the live ledger so a newer sample or a successful
// write by another process also clears the warning.
function pendingConfirmations(records, attempts, enabled) {
  if (!attempts.size) return;
  let count = 0, manual = 0, next = Infinity;
  for (const record of records) {
    const attempt = attempts.get(record.target.ref);
    if (!attempt?.ack || !pendingProjection(record) || attempt.key !== projectionKey(record)) continue;
    count++;
    if (!enabled || !Number.isFinite(attempt.retryAt)) manual++;
    else next = Math.min(next, attempt.retryAt);
  }
  if (count) return { count, manual, nextEligibleAt: Number.isFinite(next) ? new Date(next).toISOString() : '' };
}

function automaticProofFrom(proposal, target, observation) {
  const proof = proposal?.bindingProof;
  let profile, evidenceProof;
  try { profile = new URL(proof?.profileUrl); } catch {}
  try { evidenceProof = JSON.parse(observation.evidence.text).bindingProof; } catch {}
  const content = compact(String(target.title || '') + String(target.caption || ''));
  if (!object(proof) || proof.kind !== 'douyin-rendered-dom-v1'
    || proof.targetRef !== target.ref || proof.browserId !== target.browserId || proof.assetSha256 !== target.sha256
    || proof.submittedAt !== target.submitStartedAt || proof.accountId !== target.accountId || proof.workId !== observation.workId
    || !compact(target.title) || !compact(target.caption) || compact(proof.cardTitle) !== content || compact(proof.previewTitle) !== content
    || !validTime(proof.cardTime) || Date.parse(proof.cardTime) < Date.parse(target.submitStartedAt) - 60000
    || Date.parse(proof.cardTime) > Date.parse(target.submitStartedAt) + 15 * 60000
    || Date.parse(proof.cardTime) > Date.parse(observation.observedAt) + 60000
    || proof.cardMatches !== 1 || proof.profileMatches !== 1 || !Number.isSafeInteger(proof.stableSamples) || proof.stableSamples < 3
    || !profile || profile.protocol !== 'https:' || profile.username || profile.password || profile.port
    || !['www.douyin.com', 'douyin.com'].includes(profile.hostname) || !/^\/user\/self\/?$/.test(profile.pathname)
    || conflictingLink(profile, observation.workId)
    || !object(evidenceProof) || digest(evidenceProof) !== digest(proof)) {
    throw fail('作品身份凭据不足，未自动绑定；需要唯一匹配完整标题与文案、账号、提交时间和稳定作品链接。');
  }
  if (workUrl(proof.previewUrl, observation.workId) !== observation.url) throw fail('作品身份凭据中的链接不一致，未自动绑定。');
  return structuredClone(proof);
}

function bindingFrom(input, target, observation) {
  if (!object(input) || !['manual', 'automatic'].includes(input.source)) throw fail('作品绑定来源无效。', 400);
  const binding = { source: input.source, at: observation.observedAt, evidence: structuredClone(observation.evidence) };
  if (input.source === 'automatic') binding.proof = automaticProofFrom({ bindingProof: input.proof }, target, observation);
  return binding;
}

function observationIndex({ records }) {
  const byRef = new Map(), works = new Map();
  for (const row of records) {
    byRef.set(row.target.ref, row);
    works.set(JSON.stringify([row.target.accountId, row.observation.workId]), row.target.ref);
  }
  return { records, byRef, works };
}

function applyObservation(index, target, input, bindingInput, now) {
  const observation = observationFrom(input);
  if (observation.accountId !== target.accountId) throw fail('观察账号与提交账号不一致。');
  if (Date.parse(observation.observedAt) < Date.parse(target.submitStartedAt)) throw fail('观察时间早于此次提交。');
  if (!Number.isFinite(now) || Date.parse(observation.observedAt) > now + 300000) throw fail('观察时间不能位于未来。', 400);
  if (target.boundWorkId && target.boundWorkId !== observation.workId) throw fail('观察作品与已绑定作品不一致。');
  checkReceipt(target, observation.workId);
  const binding = bindingInput ? bindingFrom(bindingInput, target, observation) : null;
  const work = JSON.stringify([observation.accountId, observation.workId]), { ref } = target;
  const previous = index.byRef.get(ref);
  if (previous && (identity(previous.target) !== identity(target) || previous.observation.workId !== observation.workId))
    throw fail('提交绑定或作品编号发生变化，不能重新归属旧回采记录。');
  if (index.works.has(work) && index.works.get(work) !== ref) throw fail('此账号的同一作品已归属另一条提交记录。');
  if (previous && sameOrNewer(previous.observation.observedAt, observation.observedAt)) {
    if (Date.parse(previous.observation.observedAt) === Date.parse(observation.observedAt) &&
        !isDeepStrictEqual(observationFrom(previous.observation), observation))
      throw fail('同一回采时间收到不同的观察，已保留原始记录。');
    return { accepted: false, sequence: previous.sequence };
  }

  // Build the next sample before mutating the receipt. Invalid input for one
  // work must not leave a partially changed row in a successful batch.
  const samples = previous?.samples.slice() || [];
  const keys = Object.keys(observation.metrics);
  if (keys.length) {
    const day = shanghaiDay(Date.parse(observation.observedAt)), id = sampleId(target.accountId, observation.workId, day);
    const position = samples.findIndex(row => row.id === id), existing = samples[position];
    const metricObservedAt = { ...existing?.metricObservedAt };
    for (const key of keys) metricObservedAt[key] = observation.observedAt;
    const sample = { ...existing, id, day, metrics: { ...existing?.metrics, ...observation.metrics }, metricObservedAt,
      observedAt: observation.observedAt, evidence: observation.evidence };
    if (position === -1) samples.push(sample);
    else samples[position] = sample;
  }
  const record = previous || { projectedSequence: 0, ...(binding ? { binding } : {}) };
  Object.assign(record, { target: structuredClone(target), observation, sequence: (previous?.sequence || 0) + 1,
    samples: samples.slice(-90), projectionError: '' });
  if (!previous) {
    index.records.push(record);
    index.byRef.set(ref, record);
    index.works.set(work, ref);
  }
  return { accepted: true, sequence: record.sequence };
}

function validate(state) {
  if (state?.version !== 1 || !Array.isArray(state.records)) throw new Error('抖音回采记录格式无效，请保留原文件。');
  if (state.config !== undefined) {
    const config = state.config;
    if (!object(config) || typeof config.enabled !== 'boolean' || !dailyTimePattern.test(config.dailyTime || '')
      || config.allowReviewWindows !== undefined && typeof config.allowReviewWindows !== 'boolean'
      || config.timeZone !== 'Asia/Shanghai' || !validCalendarDay(config.firstDay)) throw new Error('抖音回采排期格式无效。');
  }
  if (state.automaticRuns !== undefined) {
    if (!Array.isArray(state.automaticRuns)) throw new Error('抖音自动回采执行记录格式无效。');
    const days = new Set();
    for (const run of state.automaticRuns) {
      if (!object(run) || !validCalendarDay(run.day) || days.has(run.day) || run.trigger !== 'scheduler'
        || !['running', 'completed', 'failed', 'skipped'].includes(run.status)
        || !validTime(run.startedAt) || !validTime(run.scheduledAt) || shanghaiDay(Date.parse(run.scheduledAt)) !== run.day
        || run.finishedAt !== undefined && !validTime(run.finishedAt)
        || run.targetCount !== undefined && (!Number.isSafeInteger(run.targetCount) || run.targetCount < 0))
        throw new Error('抖音自动回采执行记录无效。');
      days.add(run.day);
    }
  }
  const refs = new Set(), works = new Set();
  for (const row of state.records) {
    const target = row?.target;
    if (!target || !['daily', 'queue'].includes(target.kind) || target.ref !== `${target.kind}:${target.id}`
      || typeof target.accountId !== 'string' || !target.accountId || typeof target.browserId !== 'string' || !target.browserId
      || !/^[a-f0-9]{64}$/.test(target.sha256) || !validTime(target.submitStartedAt)
      || !Number.isSafeInteger(row.sequence) || row.sequence < 1 || !Number.isSafeInteger(row.projectedSequence)
      || row.projectedSequence < 0 || row.projectedSequence > row.sequence
      || !Array.isArray(row.samples) || row.samples.length > 90) throw new Error('抖音回采目标记录无效。');
    const observation = observationFrom(row.observation);
    const submitted = Date.parse(target.submitStartedAt), observed = Date.parse(observation.observedAt);
    if (observed < submitted) throw new Error('抖音回采观察早于提交时间。');
    if (row.binding !== undefined) {
      if (!validTime(row.binding?.at) || Date.parse(row.binding.at) < submitted || Date.parse(row.binding.at) > observed)
        throw new Error('抖音作品绑定时间无效。');
      bindingFrom(row.binding, target, observationFrom({
        accountId: observation.accountId, workId: observation.workId, url: observation.url,
        reviewState: observation.reviewState, observedAt: row.binding.at, evidence: row.binding.evidence,
      }));
    }
    const workKey = JSON.stringify([observation.accountId, observation.workId]);
    if (observation.accountId !== target.accountId || refs.has(target.ref) || works.has(workKey)) throw new Error('抖音回采作品归属重复或不一致。');
    refs.add(target.ref); works.add(workKey);
    const ids = new Set();
    for (const sample of row.samples) {
      const sampled = parseZonedTime(sample?.observedAt);
      if (!Number.isFinite(sampled) || sampled < submitted || sampled > observed || sample.day !== shanghaiDay(sampled)
        || sample.id !== sampleId(target.accountId, observation.workId, sample.day) || ids.has(sample.id)) throw new Error('抖音效果样本编号或时间无效。');
      const metrics = metricsFrom(sample.metrics), times = sample.metricObservedAt;
      if (!Object.keys(metrics).length || Object.keys(metrics).length !== Object.keys(sample.metrics).length ||
          !object(times) || Object.keys(times).length !== Object.keys(metrics).length ||
          Object.keys(metrics).some(key => {
            const at = parseZonedTime(times[key]);
            return !Number.isFinite(at) || at < submitted || at > sampled || shanghaiDay(at) !== sample.day;
          })) throw new Error('抖音效果样本与各指标的观察时间不一致。');
      evidenceFrom(sample.evidence, observation.workId);
      ids.add(sample.id);
    }
  }
  return state;
}

export const trackingStore = runtimeDir =>
  new JsonStore(join(runtimeDir, 'douyin-tracking', 'state.json'), { version: 1, records: [] }, validate);

/**
 * The injected inspector must uniquely identify the work on the observed account.
 * Titles alone are not proof of ownership. This module never publishes or retries.
 */
export class DouyinTracking {
  constructor(runtimeDir, { workspace, automation, dailyProduction, inspect, discover, collectBatch, intervalMs = 30000, now = () => Date.now() } = {}) {
    this.store = trackingStore(runtimeDir);
    this.workspace = workspace; this.automation = automation; this.dailyProduction = dailyProduction;
    this.inspect = inspect; this.discover = discover; this.collectBatch = collectBatch; this.now = now;
    this.intervalMs = intervalMs; this.timer = null; this.busy = false; this.stopping = false; this.error = ''; this.windowWait = '';
    this.syncAttempts = new Map();
  }

  async targets(trackingSnapshot) {
    return (await this.submissions(trackingSnapshot)).targets;
  }

  async submissions(trackingSnapshot) {
    const [daily, queue, saved] = await Promise.all([this.dailyProduction.store.read(), this.automation.store.read(),
      trackingSnapshot ? { value: trackingSnapshot } : this.store.read()]);
    const records = new Map(saved.value.records.map(row => [row.target.ref, row]));
    const conflict = submissionClaims(daily.value, queue.value, saved.value.records);
    const targets = [...daily.value.runs.map(row => targetFrom('daily', row)), ...queue.value.items.map(row => targetFrom('queue', row))].filter(Boolean).map(target => {
      const row = records.get(target.ref);
      if (row && !target.bindingIssue && (identity(row.target) !== identity(target) ||
          target.receiptWorkId && target.receiptWorkId !== row.observation.workId))
        target.bindingIssue = '当前提交与原回采记录不一致，已保留旧数据。请先核对账号、视频和作品链接。';
      const issue = conflict(target, target.receiptWorkId || row?.observation.workId);
      if (issue) target.bindingIssue ||= issue;
      const observation = !target.bindingIssue && row?.observation;
      return { ...target, boundWorkId: observation?.workId || '', boundUrl: observation?.url || '' };
    });
    return { targets, conflict };
  }

  async snapshot() {
    const { value, revision } = await this.store.read();
    const config = value.config || defaultConfig(this.now());
    const confirmations = pendingConfirmations(value.records, this.syncAttempts, config.enabled && this.timer && !this.stopping);
    return { ...value, config, automaticRuns: value.automaticRuns || [], revision,
      scheduler: { running: !!this.timer, busy: this.busy, error: this.error, intervalMs: this.intervalMs,
        ...(confirmations ? { confirmations } : {}),
        ...(this.activeDay ? { activeDay: this.activeDay } : {}),
        ...(this.windowWait && config.enabled ? { windowWait: this.windowWait } : {}),
        ...(this.executionWait && config.enabled ? { executionWait: this.executionWait } : {}),
        mode: 'daily', nextRunAt: nextAutomaticAt({ ...value, config }, this.now()), lateMinutes: automaticWindowMs / 60000 } };
  }

  async initialize() {
    const current = await this.store.read();
    if (current.value.config && current.value.automaticRuns) return current;
    return this.store.update(state => {
      state.config ||= defaultConfig(this.now());
      state.automaticRuns ||= [];
    });
  }

  async configure(input, revision) {
    if (!revision || !object(input) || Object.keys(input).some(key => !['enabled', 'dailyTime', 'allowReviewWindows'].includes(key))
      || typeof input.enabled !== 'boolean' || typeof input.dailyTime !== 'string' || !dailyTimePattern.test(input.dailyTime)
      || input.allowReviewWindows !== undefined && typeof input.allowReviewWindows !== 'boolean'
      || input.allowReviewWindows && !input.enabled) throw fail('请提供启用状态和有效的每日回采时间，额外开窗需同时开启每日回采。', 400);
    if (this.busy) throw fail('回采正在进行，结束后再调整排期。');
    await this.store.update(state => {
      const previous = state.config || defaultConfig(this.now());
      state.automaticRuns ||= [];
      const unchanged = previous.enabled === input.enabled && previous.dailyTime === input.dailyTime;
      const allowReviewWindows = input.enabled && (input.allowReviewWindows ?? reviewWindowsAllowed(previous));
      state.config = { enabled: input.enabled, dailyTime: input.dailyTime, timeZone: 'Asia/Shanghai',
        firstDay: unchanged ? previous.firstDay : firstFutureDay(this.now(), input.dailyTime),
        ...(allowReviewWindows ? { allowReviewWindows: true } : {}) };
    }, revision);
    this.executionWait = this.windowWait = '';
  }

  async recordObservation(ref, input, { target: inspectedTarget, binding, verify } = {}) {
    const target = inspectedTarget || (await this.targets()).find(item => item.ref === ref);
    if (!target || target.ref !== ref) throw fail('没有可回采的提交记录。');
    return this.recordVerifiedObservation(target, input, binding, verify);
  }

  needsProjection(row, automatic) {
    if (!pendingProjection(row)) return false;
    if (!automatic) return true;
    const attempt = this.syncAttempts.get(row.target.ref);
    return !attempt || attempt.key !== projectionKey(row) || attempt.retryAt <= this.now();
  }

  async projectPending(ref, { revision, automatic = false, verify } = {}) {
    const saved = await this.store.read();
    if (revision !== undefined && saved.revision !== revision) throw fail('回采记录已变更，请刷新后重新核对。');
    const selected = ref instanceof Set ? target => ref.has(target.ref) : target => !ref || target.ref === ref;
    const pending = saved.value.records.filter(row => selected(row.target) && this.needsProjection(row, automatic));
    if (!pending.length) return [];
    await verify?.();
    const attempts = new Map(pending.map(record => {
      const { ref } = record.target, key = projectionKey(record);
      const previous = this.syncAttempts.get(ref);
      return [ref, previous?.key === key ? previous : { key, failures: 0 }];
    }));
    const confirmed = await confirmedProjections(this, pending, attempts, automatic);
    const fresh = await projectObservations(this, pending.filter(record => !confirmed.has(record.target.ref)), (target, owner) => {
      const current = targetFrom(target.kind, owner);
      return current && guardIdentity(current) === guardIdentity(target);
    }, verify);
    const outcomes = new Map(pending.map(({ target: { ref } }) => [ref, confirmed.get(ref) || fresh.get(ref)]));
    await this.acknowledge(outcomes, attempts, verify);
    return [...outcomes.values()].map(({ record, problem }) => ({
      ref: record.target.ref, sequence: record.sequence, applied: !problem, error: problem
    }));
  }

  async acknowledge(outcomes, attempts, verify) {
    let latest, writeError;
    try {
      latest = await this.store.update(async state => {
        await verify?.();
        for (const current of state.records) {
          const ref = current.target.ref, outcome = outcomes.get(ref);
          if (!outcome || !pendingProjection(current) || projectionKey(current) !== attempts.get(ref).key) continue;
          current.projectionError = outcome.problem;
          if (!outcome.problem) current.projectedSequence = current.sequence;
        }
      });
    } catch (error) {
      // A release failure after rename can report an error on a committed
      // write. Check the exact receipt before scheduling any recovery.
      writeError = error;
      latest = await this.store.read().catch(() => null);
    }
    const rows = new Map(latest?.value.records.map(row => [row.target.ref, row]));
    let unresolved = false;
    for (const [ref, { problem, ownerRevision, peerRevision, workspaceRevision }] of outcomes) {
      const attempt = attempts.get(ref), current = rows.get(ref);
      if (latest && (!current || projectionKey(current) !== attempt.key)) {
        if (this.syncAttempts.get(ref)?.key === attempt.key) this.syncAttempts.delete(ref);
        if (writeError) unresolved = true;
        continue;
      }
      if (current && !pendingProjection(current)) { this.syncAttempts.delete(ref); continue; }
      // Unresolved business conflicts are visible and await a manual sync or
      // a newer observation. Only a missing final write gets bounded retries.
      if (problem && current?.projectionError === problem) {
        this.syncAttempts.set(ref, { key: attempt.key });
        continue;
      }
      unresolved = true;
      const delay = acknowledgementDelays[attempt.failures || 0];
      this.syncAttempts.set(ref, { key: attempt.key, failures: (attempt.failures || 0) + 1,
        ack: { problem, ownerRevision, peerRevision, workspaceRevision }, retryAt: delay === undefined ? Infinity : this.now() + delay });
    }
    if (writeError && unresolved) throw new ConfirmationError(writeError);
  }

  async syncSaved(revision, { automatic = false } = {}) {
    if (!revision) throw fail('请刷新回采状态后再同步。', 428);
    if (this.busy || this.stopping) throw fail('回采正在执行或已停止，请稍后再试。', 503);
    this.busy = true;
    let release;
    try {
      const saved = await this.store.read();
      if (saved.revision !== revision) throw fail('回采记录已变更，请刷新后重新核对。');
      if ((automatic && !saved.value.config?.enabled) || !saved.value.records.some(row => this.needsProjection(row, automatic)))
        return { projections: [] };
      // Local recovery must never call a browser or claim an automatic day.
      // Serialize against publication and recheck the snapshot after waiting.
      release = await this.automation.lease();
      if (this.stopping) return { projections: [] };
      const projections = await this.projectPending(undefined, { revision, automatic, verify: release.verify });
      return { projections };
    } finally { try { await release?.(); } finally { this.busy = false; } }
  }

  async recordVerifiedBatch(observations, verify) {
    // Hold one owner lock at a time, always before the tracking ledger. Browser
    // reads finish first. The tracking receipt is committed before projection.
    const outcomes = new Map();
    if (new Set(observations.map(row => row.target.ref)).size !== observations.length)
      throw fail('集中回采目标编号重复，未保存本批观察。');
    for (const kind of ['daily', 'queue']) {
      const rows = observations.filter(row => row.target.kind === kind);
      if (!rows.length) continue;
      const ownerStore = kind === 'daily' ? this.dailyProduction.store : this.automation.store;
      try {
        const { result } = await saveObservationResult(ownerStore, async state => {
          const owners = new Map((kind === 'daily' ? state.runs : state.items).map(row => [row.id, row]));
          const stored = await saveObservationResult(this.store, async tracking => {
            await verify?.();
            const conflict = await liveClaims(this, kind, state);
            const index = observationIndex(tracking);
            const now = this.now();
            return rows.map(({ target, observation, binding }) => {
              try {
                const automatic = binding?.source === 'automatic';
                const owner = owners.get(target.id), current = owner && targetFrom(kind, owner);
                if (!current || guardIdentity(current) !== guardIdentity(target) || automatic && !automaticStatuses.has(current.status))
                  throw fail('提交记录在检查期间已变化，未保存绑定或观察。');
                checkReceipt(current, observation?.workId);
                const issue = conflict(current, observation?.workId);
                if (issue) throw fail(issue);
                const accepted = applyObservation(index, target, observation, binding, now);
                return automatic && accepted.accepted ? { ...accepted, automaticallyBound: true } : accepted;
              } catch (error) { return { error }; }
            });
          }, verify);
          return stored.result;
        }, verify);
        rows.forEach(({ target }, i) => outcomes.set(target.ref, result[i]));
      } catch (error) {
        for (const { target } of rows) outcomes.set(target.ref, { error });
      }
    }
    return outcomes;
  }

  async recordVerifiedObservation(target, observation, binding, verify) {
    const outcomes = await this.recordVerifiedBatch([{ target, observation, binding }], verify);
    const outcome = outcomes.get(target.ref);
    if (outcome.error) throw outcome.error;
    return outcome;
  }

  async bind(ref, url, { discover = this.discover } = {}) {
    if (this.busy || this.stopping) throw fail('回采正在执行或已停止，请稍后再试。', 503);
    if (typeof discover !== 'function') throw fail('尚未接入已验证的抖音作品核对器。', 503);
    let parsed;
    try { parsed = new URL(url); } catch {}
    const workId = parsed?.pathname.match(/^\/video\/(\d{1,32})$/)?.[1];
    if (!workId) throw fail('请提供完整的抖音作品链接。', 400);
    workUrl(url, workId);
    this.busy = true;
    let release;
    try {
      release = await this.automation.lease();
      const { targets, conflict } = await this.submissions();
      const target = targets.find(row => row.ref === ref);
      if (!target) throw fail('没有可绑定的提交记录。');
      if (target.boundWorkId && target.boundWorkId !== workId) throw fail('此提交已经绑定另一作品，不能自动更换归属。');
      checkReceipt(target, workId);
      const issue = conflict(target, workId);
      if (issue) throw fail(issue);
      await release.verify();
      if (this.stopping) throw fail('回采已停止，未打开浏览器。', 503);
      const proposal = await discover(structuredClone(target));
      if (proposal?.requiresExplicitBinding !== true || proposal.candidate?.workId !== workId) throw fail('页面未能唯一核实指定作品，未保存绑定。');
      const result = await this.recordVerifiedObservation(target, proposal.candidate, { source: 'manual' }, release.verify);
      this.error = '';
      const projections = await this.projectPending(ref, { verify: release.verify });
      return { ref, ...result, projections };
    } catch (error) { if (!(error instanceof ConfirmationError)) this.error = error.message; throw error; }
    finally { try { if (release) await release(); } finally { this.busy = false; } }
  }

  async performChecks(ref, { automatic = false, windowIds, windowReservation, beforeBatch, verify } = {}) {
    const results = [];
    const guard = async () => {
      await verify();
      await beforeBatch?.();
      if (this.stopping) throw fail('回采已停止，未打开浏览器。', 503);
    };
    let targets = (await this.targets()).filter(target => ref ? target.ref === ref : target.boundWorkId || automaticStatuses.has(target.status));
    if (ref && !targets.length) throw fail('没有可回采的提交记录。');
    if (windowIds) {
      targets = targets.filter(target => target.boundWorkId && windowIds.has(target.boundWorkId));
      if (!targets.length) return { results, projections: [] };
    }
    targets = targets.filter(target => {
      if (!target.bindingIssue) return true;
      results.push({ ref: target.ref, error: target.bindingIssue });
      return false;
    });
    if (automatic) {
      if (typeof this.collectBatch !== 'function') throw fail('集中回采读取器尚未接入，未打开浏览器。', 503);
      // Recheck authorization after building the batch. Its account or
      // browser may have changed since the target snapshot was read.
      const [queue, daily] = await Promise.all([this.automation.store.read(), this.dailyProduction.store.read()]);
      const binding = queue.value.config;
      if (!binding.accountId || !binding.browserId || !binding.verifiedAt
        || daily.value.config.accountId !== binding.accountId || daily.value.config.browserId !== binding.browserId) {
        throw fail('自动回采需要当前已确认且一致的账号与浏览器绑定，未打开浏览器。');
      }
      targets = targets.filter(target => {
        if (target.accountId === binding.accountId && target.browserId === binding.browserId) return true;
        results.push({ ref: target.ref, error: '作品与当前已确认的账号或浏览器不同，本轮未打开其他窗口。' });
        return false;
      });
    }
    let batch;
    if (targets.length && typeof this.collectBatch === 'function') {
      const refs = new Set(targets.map(target => target.ref));
      if (refs.size !== targets.length) throw fail('集中回采目标编号重复，未打开浏览器。');
      await guard();
      const rows = await this.collectBatch(structuredClone(targets), windowReservation);
      await verify();
      if (!Array.isArray(rows) || rows.length !== targets.length || new Set(rows.map(row => row?.ref)).size !== targets.length
        || rows.some(row => !row || !refs.has(row.ref))) throw fail('集中回采返回的作品归属不完整，未写入观察。');
      batch = new Map(rows.map(row => [row.ref, row]));
    }
    const observations = [];
    for (const target of targets) {
      if (this.stopping && !batch) break;
      if (!batch) await guard();
      try {
        let observation, binding;
        const collected = batch?.get(target.ref);
        if (collected?.error && collected.cleanupError !== collected.error) throw fail(String(collected.error));
        if (target.boundWorkId) observation = batch ? collected.observation : await this.inspect(structuredClone(target));
        else if (automaticStatuses.has(target.status)) {
          if (!batch && typeof this.discover !== 'function') throw fail('尚未接入作品自动识别，请核实并提供作品链接。', 503);
          const proposal = batch ? collected.proposal : await this.discover(structuredClone(target));
          if (proposal) {
            observation = observationFrom(proposal.candidate);
            binding = { source: 'automatic', proof: automaticProofFrom(proposal, target, observation) };
          }
        }
        if (batch && observation) {
          observations.push({ target, observation, binding });
          results.push({ ref: target.ref, ...(collected.cleanupError ? { error: String(collected.cleanupError) } : {}) });
          continue;
        }
        const result = observation ? await this.recordVerifiedObservation(target, observation, binding, verify) : {
          accepted: false, unresolved: true,
          error: target.boundWorkId ? '本次未能唯一核实目标作品，未采到新的审核状态或指标；保留上次数据，请检查作品是否仍可见或存在同名作品。'
            : target.status === 'uncertain' ? '提交结果不确定，不能自动建立首次绑定；请核实作品并提供完整链接。'
              : '本次未能唯一核实新作品，尚未自动绑定；下次每日回采会继续检查，也可提供完整作品链接核实。'
        };
        results.push({ ref: target.ref, ...result });
      } catch (error) { results.push({ ref: target.ref, error: combinedError(batch?.get(target.ref)?.cleanupError, error.message || error) }); }
    }
    if (observations.length) {
      const saved = await this.recordVerifiedBatch(observations, verify);
      for (const row of results) {
        const outcome = saved.get(row.ref);
        if (outcome?.error) row.error = combinedError(row.error, outcome.error.message || outcome.error);
        else if (outcome) Object.assign(row, outcome);
      }
    }
    const selection = windowIds ? new Set(targets.map(target => target.ref)) : ref;
    this.error = errorsOf(results);
    const projections = await this.projectPending(selection, { verify });
    return { results, projections };
  }

  // Regular growth reviews use the API and saved data. Opening a browser
  // outside the daily batch requires a separate, explicit opt-in.
  async collectWindow(ids) {
    if (!Array.isArray(ids) || !ids.length || this.busy || this.stopping) return;
    const windowIds = new Set(ids);
    this.busy = true;
    let release;
    try {
      const { value } = await this.store.read();
      if (!reviewWindowsAllowed(value.config) || this.stopping) return;
      const targets = await this.targets(value);
      if (this.stopping || !targets.some(target => target.boundWorkId && windowIds.has(target.boundWorkId))) return;
      release = await this.automation.lease();
      const beforeBatch = async () => {
        const saved = await this.store.read();
        if (this.stopping || !reviewWindowsAllowed(saved.value.config)) throw new BatchSkipped('额外回采已停用，未打开浏览器。');
      };
      const { results, projections } = await this.performChecks('', { automatic: true, windowIds, beforeBatch, verify: release.verify });
      return { failed: [...results, ...projections].some(row => row.error) };
    } catch (error) {
      if (!(error instanceof BatchSkipped)) throw error;
    } finally { try { await release?.(); } finally { this.busy = false; } }
  }
  async checkNow(ref) {
    if (this.busy || this.stopping) throw fail('回采正在执行或已停止，请稍后再试。', 503);
    if (typeof this.inspect !== 'function' && typeof this.collectBatch !== 'function') throw fail('尚未接入已验证的抖音页面读取器。', 503);
    this.busy = true;
    let release;
    try {
      release = await this.automation.lease();
      return await this.performChecks(ref, { verify: release.verify });
    } catch (error) { if (!(error instanceof ConfirmationError)) this.error = error.message; throw error; }
    finally { try { if (release) await release(); } finally { this.busy = false; } }
  }

  async tick() {
    if (this.busy || this.stopping) return;
    const idle = this.timer && !this.error ? await idleSchedule(this, this.now) : null;
    if (idle?.skip || this.busy || this.stopping) return;
    const { value: saved, revision } = await this.initialize(), now = this.now(), day = shanghaiDay(now);
    if (this.busy || this.stopping) return;
    this.windowWait = '';
    this.executionWait = '';
    if (!saved.config.enabled) return idle?.defer();
    const due = Date.parse(scheduledAt(day, saved.config.dailyTime));
    if (day < saved.config.firstDay || now < due || saved.automaticRuns.some(run => run.day === day)) {
      // Try interrupted local writes once per observation set and process.
      // An unresolved conflict stays visible; avoid a write attempt every tick.
      if (saved.records.some(row => this.needsProjection(row, true))) return this.syncSaved(revision, { automatic: true });
      // A pending confirmation can be due before the next batch. Keep
      // consulting its own retry clock until it has been written.
      if (idle && !saved.records.some(pendingProjection)) {
        const midnight = Date.parse(scheduledAt(nextDay(day), '00:00'));
        await idle.defer(due > now ? due : midnight);
      }
      return;
    }
    this.busy = true;
    let release, claimed, windowReservation;
    const expired = (at, time) => day !== shanghaiDay(time) || time - Date.parse(at) > automaticWindowMs;
    try {
      // The same process-wide publication lease serializes restart, manual reads
      // and scheduler claims. Persist the claim before creating any window.
      release = await this.automation.lease();
      await release.verify();
      if (this.stopping) return;
      const windows = this.automation.publisher?.windows;
      if (windows && !expired(scheduledAt(day, saved.config.dailyTime), this.now())) {
        // Reserve across workbenches. No browser starts until the durable
        // claim below. Occupancy alone must not consume the day's one batch.
        try { windowReservation = await windows.acquire(undefined, { reserve: true }); }
        catch (problem) {
          if (!['BROWSER_WINDOW_BUSY', 'BROWSER_CLEANUP_PENDING'].includes(problem.code)) throw problem;
          this.windowWait = problem.message;
          return;
        }
      }
      if (this.stopping) return;
      const committed = await this.store.update(async state => {
        await release.verify();
        if (windowReservation) {
          this.windowWait = await reservationWait(windowReservation);
          if (this.windowWait) return;
        }
        const atClaim = this.now();
        if (this.stopping || !state.config.enabled || day < state.config.firstDay || state.automaticRuns.some(run => run.day === day)
          || state.config.dailyTime !== saved.config.dailyTime || atClaim < Date.parse(scheduledAt(day, state.config.dailyTime))) return;
        const at = scheduledAt(day, state.config.dailyTime);
        const run = { day, trigger: 'scheduler', scheduledAt: at, startedAt: new Date(atClaim).toISOString(),
          status: expired(at, atClaim) ? 'skipped' : 'running' };
        if (run.status === 'skipped') {
          run.finishedAt = run.startedAt;
          run.message = '已超过每日回采时段，今天不补开窗口，等待下一天。';
        }
        state.automaticRuns.push(run);
        return run;
      });
      claimed = committed.result;
      if (!claimed || claimed.status === 'skipped') return;
      this.activeDay = claimed.day;
      const beforeBatch = async () => {
        const { value } = await this.store.read();
        const run = value.automaticRuns.find(row => row.day === day);
        if (!value.config.enabled || value.config.dailyTime !== saved.config.dailyTime || day < value.config.firstDay ||
            run?.status !== 'running' || run.startedAt !== claimed.startedAt || run.scheduledAt !== claimed.scheduledAt)
          throw new BatchSkipped('回采安排或执行记录已变化，本日未开窗。');
        if (this.stopping || expired(claimed.scheduledAt, this.now()))
          throw new BatchSkipped(this.stopping ? '回采服务已停止，本日未开窗。' : '已超过每日回采时段，本日未开窗。');
      };
      await beforeBatch();
      const result = await this.performChecks(undefined, { automatic: true, windowReservation, beforeBatch, verify: release.verify });
      const errors = [...result.results, ...result.projections].filter(row => row.error);
      await saveObservationResult(this.store, async state => {
        await release.verify();
        const run = state.automaticRuns.find(row => row.day === day);
        if (run?.status !== 'running' || run.startedAt !== claimed.startedAt) return;
        Object.assign(run, { status: errors.length ? 'failed' : 'completed', finishedAt: new Date(this.now()).toISOString(),
          targetCount: result.results.length, message: errors.length ? errorsOf(errors).slice(0, 1500) : '本日集中回采结束；不会再次自动开窗。' });
      }, release.verify);
      return result;
    } catch (error) {
      if (!release && error.code === 'PUBLICATION_BUSY') {
        this.executionWait = '已有发布或回采操作正在执行。';
        return;
      }
      const skipped = error instanceof BatchSkipped;
      if (!(error instanceof ConfirmationError)) this.error = skipped ? '' : String(error?.message || error);
      if (claimed?.status === 'running') await this.store.update(async state => {
        await release.verify();
        const run = state.automaticRuns.find(row => row.day === day);
        if (run?.status === 'running' && run.startedAt === claimed.startedAt) Object.assign(run, {
          status: skipped ? 'skipped' : 'failed', finishedAt: new Date(this.now()).toISOString(), message: String(error?.message || error).slice(0, 1500) });
      });
      if (skipped) return;
      throw error;
    } finally {
      this.activeDay = '';
      try { await releasePublicationResources(release, windowReservation); } finally { this.busy = false; }
    }
  }

  async start() {
    if (this.timer) return;
    if (typeof this.collectBatch !== 'function' || !Number.isSafeInteger(this.intervalMs) || this.intervalMs < 1000) throw fail('集中回采读取器或检查间隔未配置。', 503);
    return startScheduler(this, { intervalMs: this.intervalMs, initialize: () => this.initialize(),
      tick: () => this.tick(), onError: error => { if (!(error instanceof ConfirmationError)) this.error = error.message; } });
  }

  stop() { return stopScheduler(this); }
}
