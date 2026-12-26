import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { PollCheckpoint } from './poll-checkpoint.mjs';
import { dailyTiming } from './daily-production.mjs';
import { previewDeliveryEvidence, shanghaiDay } from '../shared/automation-model.mjs';

const digest = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
export const liveState = service => digest([service.busy, service.error, service.executionWait, !!service.timer, service.stopping, service.environment]);

// A day, schedule window or RSS candidate may change without a disk write.
// Never hold a result past the first such boundary. A product folder can be
// removed independently of all the ledgers, so probe it on every refresh.
export function validUntil(snapshot, now) {
  const { config, newsItems } = snapshot;
  const day = 86400000, offset = 8 * 3600000;
  let end = (Math.floor((now + offset) / day) + 1) * day - offset;
  if (snapshot.busy) return now;
  const due = dailyTiming.due(config, shanghaiDay(now));
  if (Number.isFinite(due)) {
    if (due > now) end = Math.min(end, due);
    else if (due + dailyTiming.windowMs >= now) end = Math.min(end, due + dailyTiming.windowMs + 1);
  }
  if (config.productionMode !== 'ai-pet') {
    if (config.sourceMode !== 'news') return now;
    for (const row of newsItems || []) {
      const published = Date.parse(row.publishedAt);
      const start = published - dailyTiming.newsLeadMs, stop = published + dailyTiming.newsAgeMs + 1;
      if (start > now) end = Math.min(end, start);
      if (stop > now) end = Math.min(end, stop);
    }
  }
  return end;
}

function revisionOf(snapshot, jimengAvailable) {
  const { revision, eligible, todayRun, scheduleState, busy, error, environment, readiness, nextRunAt } = snapshot;
  // checkedAt describes when a readiness probe took place. It is not a change
  // in readiness. The write revision remains the full daily ledger digest.
  return digest([3, revision, eligible, todayRun?.id, scheduleState, busy, error, snapshot.executionWait, environment,
    readiness?.checks, readiness?.canEnable, nextRunAt, snapshot.generationResolutionStatus, jimengAvailable]);
}

// The workbench needs every searchable row, not a copy of each historical
// pipeline input, recovery snapshot and underlying platform receipt. The
// unqualified API and explicit export still use the complete ledger.
function fields(value, keys) {
  const output = {};
  for (const key of keys) {
    const field = value?.[key];
    if (typeof field === 'string' || typeof field === 'number' || typeof field === 'boolean') output[key] = field;
  }
  return output;
}

const runFields = [
  'id', 'day', 'startedAt', 'finishedAt', 'trigger', 'previewOnly', 'status', 'message',
  'productionMode', 'sourceMode', 'title', 'workspaceAccount', 'videoId', 'draftId', 'seconds', 'sha256',
  'archiveRecoveredAt', 'generationState', 'submitStartedAt', 'reconciledResult', 'platformWorkId', 'boundWorkId',
  'platformObservedAt', 'platformUrl', 'publishedUrl', 'boundUrl', 'platformTrackingRef'
];
const details = {
  binding: ['accountId', 'executionMode', 'retryOfRunId'],
  approval: ['publishChannel'],
  browserUpload: ['startedAt', 'uploadedAt', 'effectState'],
  platformReview: ['state', 'observedAt'],
  audioVerification: ['nonSilent'],
  motionVerification: ['passed']
};
const article = item => fields(item, ['title', 'url', 'publishedAt', 'sourceName']);
const warnings = rows => Array.isArray(rows) ? rows.map(row => typeof row === 'string' ? row :
  typeof row?.message === 'string' ? row.message : '请在导出的运行记录中核对提示详情。') : [];

function runSummary(run) {
  const row = fields(run, runFields);
  if (previewDeliveryEvidence(run)) row.previewDeliveryEvidence = true;
  for (const [name, keys] of Object.entries(details)) {
    if (run[name]) row[name] = fields(run[name], keys);
  }
  for (const name of ['sourceArticles', 'sourceReferences']) {
    if (Array.isArray(run[name])) row[name] = run[name].filter(item => item && typeof item === 'object').map(article);
  }
  if (run.asset) row.hasAsset = true;
  if (run.warnings?.length) row.warnings = warnings(run.warnings);
  return row;
}

function panelView(snapshot) {
  const { config, revision, eligible, scheduleState, busy, error, environment, todayRun, generationResolutionStatus,
    readiness, nextRunAt, sourceMessage, metricsMessage, lastSync } = snapshot;
  const newsItems = config.productionMode !== 'ai-pet' && config.sourceMode === 'news' ?
    [...(snapshot.newsItems || [])].sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt)).slice(0, 5).map(article) : [];
  return {
    config, revision, eligible, scheduleState, busy, error, generationResolutionStatus, readiness, nextRunAt,
    ...(snapshot.executionWait ? { executionWait: snapshot.executionWait } : {}),
    sourceMessage, metricsMessage, newsItems, runs: snapshot.runs.map(runSummary), todayRun: todayRun && runSummary(todayRun),
    environment: environment && fields(environment, ['ok', 'checkedAt', 'message']),
    lastSync: lastSync && { ...fields(lastSync, ['at', 'added', 'existing']), warnings: warnings(lastSync.warnings) }
  };
}

export class DailyProductionPanel {
  constructor(service, checkpoint = new PollCheckpoint()) {
    this.service = service;
    this.checkpoint = checkpoint;
    this.index = join(service.runtimeDir, 'jimeng-workflow', 'index.json');
  }

  async read(previous) {
    const service = this.service;
    const probe = await this.checkpoint.check([service.store.path, service.workspace.path, service.automation.store.path, this.index]);
    const clock = service.now(), live = liveState(service);
    const prior = probe.value;
    if (prior && previous === prior.panelRevision && live === prior.live && clock >= prior.at && clock < prior.until)
      return { unchanged: true, panelRevision: prior.panelRevision, workspaceRevision: prior.workspaceRevision };
    // A damaged workspace must not hide the control for pausing a news or
    // pet schedule. A missing revision also prevents an unchanged fast path.
    const [workspace, jimengAvailable] = await Promise.all([
      service.workspace.read().catch(() => null), stat(this.index).then(file => file.isFile(), () => false)
    ]);
    const snapshot = await service.snapshot({ workspace });
    const panelRevision = revisionOf(snapshot, jimengAvailable);
    const workspaceRevision = workspace?.revision ?? null;
    if (workspaceRevision && live === liveState(service)) {
      await probe.remember({ panelRevision, workspaceRevision, live, at: clock, until: validUntil(snapshot, clock) });
    }
    if (panelRevision === previous) return { unchanged: true, panelRevision, workspaceRevision };
    return { ...panelView(snapshot), jimengAvailable, panelRevision, workspaceRevision };
  }
}
