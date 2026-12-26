import { createHash } from 'node:crypto';
import { liveState, validUntil } from './daily-panel.mjs';
import { PollCheckpoint } from './poll-checkpoint.mjs';
import { browserUploadReview, dailyPublicationUnclear, previewDeliveryEvidence } from '../shared/automation-model.mjs';
import { operationHistory } from '../shared/desk-activity.mjs';

const rows = value => Array.isArray(value) ? value.filter(item => item && typeof item === 'object' && !Array.isArray(item)) : [];
const fields = (row, names) => {
  const selected = {};
  for (const name of names) {
    const value = row?.[name];
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') selected[name] = value;
  }
  return selected;
};
const dates = ['date', 'day', 'createdAt', 'updatedAt', 'startedAt', 'finishedAt', 'reviewedAt', 'acceptedAt',
  'approvedAt', 'proposedAt', 'scheduledAt', 'submitStartedAt', 'submittedAt', 'publishedAt', 'platformPublishedAt',
  'reconciledAt', 'scheduledFor', 'nextRunAt'];
const runFields = ['id', 'title', 'trigger', 'previewOnly', 'draftId', 'videoId', 'status', 'generationState',
  'submitted', 'reschedulingRequired', ...dates];
const taskFields = ['id', 'name', 'kind', 'status', 'enabled', 'readOnly', ...dates];

// These summaries are read-only. Details, exports and mutation checks keep using
// the actual ledgers, including all of their receipts and revision tokens.
export function deskProduction(state) {
  const checks = rows(state.readiness?.checks).filter(check => check.state === 'blocked');
  return {
    view: 'desk', config: fields(state.config, ['enabled', 'executionMode', 'productionMode']),
    nextRunAt: state.nextRunAt,
    readiness: { checks: checks.map(check => fields(check, ['state', 'label'])) },
    generationResolutionStatus: rows(state.generationResolutionStatus).map(row => fields(row, ['runId', 'abandoned'])),
    runs: rows(state.runs).map(run => {
      const row = fields(run, runFields);
      if (run.platformReview?.state) row.platformReview = fields(run.platformReview, ['state']);
      if (run.approval?.scheduledAt) row.approval = fields(run.approval, ['scheduledAt']);
      if (previewDeliveryEvidence(run)) row.previewDeliveryEvidence = true;
      if (dailyPublicationUnclear(run)) row.publicationUnclear = true;
      const upload = browserUploadReview(run);
      if (upload) row.uploadReview = upload;
      return row;
    })
  };
}

export function deskOperations(state) {
  const { latest, recovered } = operationHistory(rows(state.runs));
  const scheduler = state.scheduler || {};
  return {
    view: 'desk', scheduler: { running: scheduler.running,
      error: typeof scheduler.error === 'string' && scheduler.error.trim() ? '调度异常' : '' },
    tasks: rows(state.tasks).map(task => {
      const row = fields(task, taskFields);
      if (task.schedule) {
        row.schedule = fields(task.schedule, ['type', 'time', 'timezone', 'at', 'startAt']);
        if (Array.isArray(task.schedule.daysOfWeek))
          row.schedule.daysOfWeek = task.schedule.daysOfWeek.map(day => Number.isInteger(day) ? day : null);
      }
      const source = task.kind === 'media.wan' ? task.id : task.kind === 'media.wanRecover' ? task.input?.taskId : '';
      if (source && recovered.has(source)) row.recovered = true;
      if (!task.enabled && latest.get(task.id) !== undefined) row.receiptActivity = latest.get(task.id);
      return row;
    })
  };
}

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

// Home polls already carry the creative run status. Piggyback changed local
// schedules without returning the ledgers or reopening their other panels.
export class DeskSchedules {
  constructor(production, runner, maxAgeMs = 180000) {
    this.production = production;
    this.runner = runner;
    this.dailyPoll = new PollCheckpoint({ maxAgeMs });
    this.taskPoll = new PollCheckpoint({ maxAgeMs });
  }

  async daily(previous) {
    const service = this.production;
    const probe = await this.dailyPoll.check([service.store.path, service.workspace.path, service.automation.store.path]);
    const clock = service.now(), live = liveState(service), prior = probe.value;
    if (prior && previous === prior.revision && live === prior.live && clock >= prior.at && clock < prior.until) return;
    const snapshot = await service.snapshot();
    const data = deskProduction(snapshot), revision = digest(data);
    if (live === liveState(service))
      await probe.remember({ revision, live, at: clock, until: validUntil(snapshot, clock) });
    if (previous !== revision) return { ...data, deskRevision: revision };
  }

  async tasks(previous) {
    const runner = this.runner, probe = await this.taskPoll.check([runner.store.path]);
    const prior = probe.value;
    if (prior && previous === prior.revision && prior.live === digest(runner.schedulerStatus())) return;
    const snapshot = await runner.snapshot();
    const data = deskOperations(snapshot), revision = digest(data);
    await probe.remember({ revision, live: digest(snapshot.scheduler) });
    if (previous !== revision) return { ...data, deskRevision: revision };
  }

  async changes(headers) {
    const daily = headers['x-doufeng-desk-daily'], tasks = headers['x-doufeng-desk-tasks'];
    const valid = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    // undefined is omitted for an unchanged view, null means the ledger
    // could not be read. Never present a stale count as a successful refresh.
    const [production, operations] = await Promise.all([
      valid(daily) ? this.daily(daily).catch(() => null) : undefined,
      valid(tasks) ? this.tasks(tasks).catch(() => null) : undefined
    ]);
    return production === undefined && operations === undefined ? {} : { schedules: { production, operations } };
  }
}
