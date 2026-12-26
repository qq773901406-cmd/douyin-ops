import { beijingTaskInput, firstExecution } from '../workbuddy/connector/lib/task-time.mjs';
export { beijingTaskInput };

// A cancelled task must be re-enabled before it runs again. The runner only
// resumes read-only tasks, and never repeats an attempted one-time action.
export function operationActions(task, attempted) {
  if (task.kind === 'media.studio') return { run:false, cancel:task.status==='running', resume:false };
  const consumed = task.schedule.type === 'once' && attempted;
  const blocked = consumed || ['unknown', 'running'].includes(task.status);
  return {
    run: !blocked && !['cancelled', 'interrupted'].includes(task.status) && (task.enabled || !task.idempotencyKey?.startsWith('legacy-job:')),
    cancel: task.enabled || task.status === 'running',
    resume: !blocked && task.readOnly === true && !task.enabled
  };
}

export function scheduleFeedback(task, scheduler) {
  if (task.status === 'running') return '原任务正在执行，请查看进度。';
  if (task.status === 'completed') return '原任务已经完成，请查看执行回执。';
  if (task.status === 'unknown') return '原任务结果待核实，未重新启用排期。';
  if (!task.enabled || task.status !== 'scheduled') return '原任务已停用，请在任务列表查看状态。';
  if (!task.nextRunAt || !Number.isFinite(Date.parse(task.nextRunAt))) return '排期已保存，下次执行时间需要核实。';
  if (scheduler?.running !== true || scheduler.error) return '排期已保存，本地调度器尚未就绪。';
  return '排期已启用，下次执行时间为 ' + beijingTaskInput(task.nextRunAt).replace('T', ' ') + '（北京时间）。';
}

// Keep the original ID when a background refresh removes an option. In
// particular, dropping an unavailable BV job must never select the whole batch.
export function operationSelection(field, value, snapshot, platforms = {}, statuses = {}) {
  const selected = String(value ?? '');
  let choices, placeholder = '请选择', problem = '', missing;
  switch (field.type) {
    case 'bilibiliJob':
      placeholder = '按轮次检查，最多 20 条';
      choices = (snapshot.bilibili?.targets || []).map(row => [row.jobId, row.title + ' · ' + row.bvid]);
      problem = snapshot.bilibili?.error || '';
      missing = '原投稿暂时不可用';
      break;
    case 'product':
      choices = (snapshot.products || []).map(row => [row.id, row.title + '（' + row.imageCount + '张本地图）']);
      missing = '原商品暂时不可用';
      break;
    case 'draft':
      choices = (snapshot.drafts || []).map(row => [row.id, (platforms[row.platform] || row.platform) + ' · ' + row.title]);
      missing = '原发布草稿暂时不可用';
      break;
    case 'wanTask':
      choices = (snapshot.tasks || []).filter(row => row.kind === 'media.wan')
        .map(row => [row.id, row.name + '（' + (statuses[row.status] || row.status) + '）']);
      missing = '原图生视频任务暂时不可用';
      break;
    case 'select':
      choices = Object.entries(field.options || {});
      missing = '原选项暂时不可用';
      if (selected) placeholder = '';
      break;
    default: return null;
  }
  const matches = selected ? choices.filter(([id]) => id === selected).length : 0;
  const absent = !!selected && !matches;
  if (absent) problem ||= missing + '，请刷新核对或重新选择。';
  if (matches > 1) problem ||= field.label + '编号重复，请核对原始记录。';
  return { choices, placeholder, selected, absent, missing, problem };
}

export function restorePendingForm(attempt, catalog) {
  if (!attempt || typeof attempt.key !== 'string' || !attempt.key || typeof attempt.fingerprint !== 'string') return null;
  let body;
  try { body = JSON.parse(attempt.fingerprint); } catch { return null; }
  if (!body || typeof body.kind !== 'string' || typeof body.name !== 'string' || !body.input || typeof body.input !== 'object' || Array.isArray(body.input) || typeof body.enabled !== 'boolean') return null;
  const definition = catalog.find(item => item.kind === body.kind), schedule = body.schedule;
  if (!definition || !schedule || !['once', 'daily', 'weekly'].includes(schedule.type)) return null;
  const at = beijingTaskInput(schedule.type === 'once' ? schedule.at : schedule.startAt);
  if (!at) return null;
  const formDraft = { kind: body.kind, name: body.name, at, repeat: schedule.type };
  for (const field of definition.fields) {
    // An absent input was deliberately empty; applying catalog defaults would change the request.
    formDraft[field.name] = Object.hasOwn(body.input, field.name) ? body.input[field.name] : field.type === 'checkbox' ? false : field.type === 'platforms' ? [] : '';
    if (field.type === 'lines' && Array.isArray(formDraft[field.name])) formDraft[field.name] = formDraft[field.name].join('\n');
  }
  return { kind: body.kind, formDraft };
}

export function operationRequestBody(definition, kind, formDraft, intent) {
  const input = {};
  for (const field of definition.fields) {
    const raw = formDraft[field.name];
    if (field.type === 'checkbox') input[field.name] = raw === true;
    else if (field.type === 'platforms') input[field.name] = formDraft.platforms;
    else if (raw !== '' && raw !== undefined) input[field.name] = field.type === 'number' ? Number(raw) : field.type === 'lines' ? String(raw).split(/\r?\n/).map(s => s.trim()).filter(Boolean) : raw;
  }
  const first = firstExecution(formDraft.at), repeat = formDraft.repeat || 'once';
  const schedule = repeat === 'once' ? { type: 'once', at: first.iso } : { type: repeat, time: formDraft.at.slice(11, 16), timezone: 'Asia/Shanghai', startAt: first.iso, ...(repeat === 'weekly' ? { daysOfWeek: [first.weekday] } : {}) };
  return { name: formDraft.name, kind, input, schedule, enabled: intent === 'schedule' };
}
