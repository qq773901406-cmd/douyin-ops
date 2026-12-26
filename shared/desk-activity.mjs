const text = value => typeof value === 'string' ? value.trim() : '';

// Legacy datetime-local values are interpreted in Beijing, never the host TZ.
export function instant(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'number') return Number.isFinite(value) && Number.isFinite(new Date(value).getTime()) ? value : null;
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(value);
  if (!match) return null;
  const [, year, month, day, hour = '00', minute = '00', second = '00', fraction = '', zone = '+08:00'] = match;
  const date = new Date(`${year}-${month}-${day}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== `${year}-${month}-${day}` || +hour > 23 || +minute > 59 || +second > 59) return null;
  const result = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}${fraction.slice(0,4)}${zone}`);
  return Number.isFinite(result) ? result : null;
}

// A cutoff changes only this read model. Compare timestamps from all linked
// records before dropping an old task so a new schedule or action survives.
function activityTimes(row) {
  const batch = /^batch_(\d{4})(\d{2})(\d{2})_/.exec(text(row.key));
  return [row.date, row.day, batch && batch.slice(1).join('-'), row.createdAt, row.updatedAt, row.startedAt, row.finishedAt,
    row.reviewedAt, row.acceptedAt, row.approvedAt, row.proposedAt, row.scheduledAt, row.approval?.scheduledAt,
    row.submitStartedAt, row.submittedAt, row.publishedAt, row.platformPublishedAt, row.reconciledAt,
    row.scheduledFor, row.nextRunAt, row.schedule?.at, row.schedule?.startAt];
}

// undefined means undated. null means a supplied date was invalid, so even
// an otherwise old group must remain visible for manual inspection.
function latestActivity(row, latest) {
  for (const value of activityTimes(row)) {
    if (value == null || value === '') continue;
    const slash = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(text(value));
    const at = instant(slash ? slash[1] + '-' + slash[2].padStart(2,'0') + '-' + slash[3].padStart(2,'0') : value);
    if (at === null) return null;
    if (latest === undefined || at > latest) latest = at;
  }
  return latest;
}

export function beforeCutoff(records, cutoff, latest) {
  if (cutoff === null || latest === null || latest >= cutoff) return false;
  for (const row of records) {
    latest = latestActivity(row, latest);
    if (latest === null || latest >= cutoff) return false;
  }
  return latest !== undefined;
}

export function recoveredWanSource(run) {
  const output = run.output;
  return run.status === 'completed' && run.kind === 'media.wanRecover' &&
    typeof output?.originalTaskId === 'string' && output.remoteResubmitted !== true
    ? output.originalTaskId : '';
}

// One date per inactive task is enough for any inclusive cutoff. Never send
// task inputs or provider output to the desk to determine recency.
export function operationHistory(runs, includeDates = true) {
  const recovered = new Set(), latest = new Map();
  for (const run of runs) {
    const source = recoveredWanSource(run);
    if (source) recovered.add(source);
    if (!includeDates || !run.taskId) continue;
    const previous = latest.get(run.taskId);
    if (previous !== null) latest.set(run.taskId, latestActivity(run, previous));
  }
  return { recovered, latest };
}
