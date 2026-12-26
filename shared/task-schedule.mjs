import { taskInstant } from '../workbuddy/connector/lib/task-time.mjs';
export { taskInstant };

// The runner and the seven-day calendar use the same wall-clock rules. Only
// the runner persists nextRunAt; projections never override that timestamp.
const invalid = message => Object.assign(new Error(message), { status: 400 });
const formatters = new Map();
const dayMs = 86400000;

function formatter(timezone) {
  if (typeof timezone !== 'string' || !timezone || timezone.length > 100) throw invalid('排期时区无效。');
  let result = formatters.get(timezone);
  if (result) formatters.delete(timezone);
  else {
    try {
      result = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, hourCycle: 'h23',
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch { throw invalid('排期时区无效。'); }
    if (formatters.size >= 32) formatters.delete(formatters.keys().next().value);
  }
  formatters.set(timezone, result);
  return result;
}

export function validateTaskSchedule(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !['once', 'daily', 'weekly'].includes(value.type))
    throw invalid('任务排期必须为 once、daily 或 weekly。');
  if (value.type === 'once') return { type: 'once', at: taskInstant(value.at) };
  if (typeof value.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value.time))
    throw invalid('周期任务需要有效的 HH:mm 时间。');
  const timezone = value.timezone === undefined ? 'Asia/Shanghai' : value.timezone;
  formatter(timezone);
  const schedule = { type: value.type, time: value.time, timezone };
  if (value.startAt !== undefined) schedule.startAt = taskInstant(value.startAt);
  if (value.type === 'weekly') {
    if (!Array.isArray(value.daysOfWeek) || !value.daysOfWeek.length ||
        [...value.daysOfWeek].some(day => !Number.isInteger(day) || day < 0 || day > 6))
      throw invalid('每周任务需要 daysOfWeek，0 为周日、6 为周六。');
    schedule.daysOfWeek = [...new Set(value.daysOfWeek)].sort();
  }
  return schedule;
}

function wallTime(zone, instant) {
  const parts = {};
  for (const part of zone.formatToParts(instant)) if (part.type !== 'literal') parts[part.type] = Number(part.value);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

// Check offsets on both sides of a possible transition. A missing local time
// has no exact match. Repeated local times always use the first occurrence,
// even when a search starts between the two occurrences.
function resolveWallTime(zone, wall) {
  const before = wall - dayMs, after = wall + dayMs;
  const first = wall - (wallTime(zone, before) - before);
  const second = wall - (wallTime(zone, after) - after);
  if (first === second) return wallTime(zone, first) === wall ? first : null;
  const early = Math.min(first, second), late = Math.max(first, second);
  if (wallTime(zone, early) === wall) return early;
  return wallTime(zone, late) === wall ? late : null;
}

// Fifteen dates cover the next weekly slot even if this week's time is
// skipped by daylight saving. The dashboard only needs the first seven days.
export function* recurringTaskTimes(schedule, after) {
  const zone = formatter(schedule.timezone === undefined ? 'Asia/Shanghai' : schedule.timezone);
  const now = schedule.startAt ? Math.max(after, Date.parse(schedule.startAt) - 1) : after;
  const date = Math.floor(wallTime(zone, now) / dayMs) * dayMs;
  const [hour, minute] = schedule.time.split(':').map(Number);
  for (let offset = 0; offset < 15; offset++) {
    const day = date + offset * dayMs;
    if (schedule.type === 'weekly' && !schedule.daysOfWeek.includes(new Date(day).getUTCDay())) continue;
    const candidate = resolveWallTime(zone, day + (hour * 60 + minute) * 60000);
    if (candidate !== null && candidate > now) yield candidate;
  }
}

export function nextTaskRunAt(schedule, after) {
  const now = new Date(after).getTime();
  if (!Number.isFinite(now)) throw invalid('当前时间无效。');
  if (schedule.type === 'once') return schedule.at;
  for (const candidate of recurringTaskTimes(schedule, now)) return new Date(candidate).toISOString();
  throw invalid('无法计算下次执行时间。');
}
