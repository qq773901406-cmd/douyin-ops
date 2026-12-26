// Positional IDs must never turn into CLI flags (in particular "stop --all").
export const isBskId = value => typeof value === 'string' && value.length > 0
  && !value.startsWith('-') && !/[\s\p{Cc}]/u.test(value);

function uniqueRows(rows, key, valid) {
  if (!Array.isArray(rows)) return false;
  const seen = new Set();
  for (const row of rows) {
    const id = row?.[key];
    if (!isBskId(id) || seen.has(id) || !valid(row)) return false;
    seen.add(id);
  }
  return true;
}

export const browserListComplete = rows => uniqueRows(rows, 'instance_id',
  row => row.unresponsive === undefined || typeof row.unresponsive === 'boolean');
export const sessionListComplete = rows => uniqueRows(rows, 'session_id',
  row => row.browser_instance_id === undefined || isBskId(row.browser_instance_id));

export const partialReply = result => !!(result?.truncated || result?.partial || result?.has_more || result?.next_cursor ||
  result?.complete === false || result?.incomplete);

function completeCount(status, type) {
  const key = type + 's', rows = status[key];
  return !status[key + '_truncated'] && status[key + '_complete'] !== false &&
    [type + '_count', key + '_total'].every(field => status[field] === undefined || status[field] === rows.length);
}

// Shared by the launcher, workbench and restart checks. A partially decoded
// response is never evidence that the daemon has no browsers or sessions.
export function bskStatusProblem(status) {
  if (!Number.isSafeInteger(status?.pid) || status.pid < 1 || status.pid > 0x7fffffff ||
      status.ok === false || status.success === false || status.error || partialReply(status) ||
      !Array.isArray(status.browsers) || !Array.isArray(status.sessions) ||
      !completeCount(status, 'browser') || !completeCount(status, 'session') ||
      (status.version_skew_browsers != null && !Array.isArray(status.version_skew_browsers))) return 'incomplete';
  if (status.version_skew_browsers?.length) return 'skew';
  if (!browserListComplete(status.browsers) || !sessionListComplete(status.sessions)) return 'ambiguous';
  return null;
}

// A request that timed out before a session ID arrived cannot be reconciled
// by selecting or closing a guessed session. Only accept a fully healthy,
// empty status obtained after the original request's expiry.
export function expiredStartCleared(status, expiresAt, now) {
  return Number.isSafeInteger(expiresAt) && expiresAt > 0 && now >= expiresAt &&
    !bskStatusProblem(status) && status.browsers.length > 0 && !status.sessions.length &&
    status.browsers.every(row => !row.unresponsive);
}
