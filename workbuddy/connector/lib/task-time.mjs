const invalid = message => Object.assign(new Error(message), { status: 400 });

export function validCalendarDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const year = Number(value.slice(0, 4)), month = Number(value.slice(5, 7)), day = Number(value.slice(8));
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (month !== 2) return day <= 30 || ![4, 6, 9, 11].includes(month);
  return day <= 28 || day === 29 && year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

export function parseZonedTime(value) {
  // Date.parse normalizes Feb 30 to March. Validate the written calendar date
  // before applying its offset, which may take it into a different UTC day.
  const match = typeof value === 'string' &&
    /^(\d{4}-\d{2}-\d{2})[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  return match && validCalendarDay(match[1]) ? Date.parse(value.replace(' ', 'T')) : NaN;
}

export function taskInstant(value) {
  const time = parseZonedTime(value);
  if (!Number.isFinite(time)) throw invalid('任务需要包含时区的有效日期和时间。');
  return new Date(time).toISOString();
}

// datetime-local has no offset. Both the label and the server schedule use
// Beijing time even if the operator edits the form from another timezone.
export function beijingTaskInput(value) {
  const instant = typeof value === 'number' ? value : Date.parse(value);
  const wall = new Date(instant + 8 * 3600000);
  return Number.isFinite(wall.getTime()) ? wall.toISOString().slice(0, 16) : '';
}

export function firstExecution(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::00)?$/.test(value))
    throw new Error('请填写有效的北京时间。');
  const local = value.slice(0, 16);
  const at = Date.parse(local + ':00+08:00');
  if (beijingTaskInput(at) !== local) throw new Error('请填写有效的北京时间。');
  return { iso: new Date(at).toISOString(), weekday: new Date(at + 8 * 3600000).getUTCDay() };
}
