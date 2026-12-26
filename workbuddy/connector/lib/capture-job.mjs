import { randomUUID, createHash } from 'node:crypto';
import { taskInstant } from './task-time.mjs';
import { captureTarget } from './capture-target.mjs';

const invalid = (message, status = 400) => Object.assign(new Error(message), { status, code: 'requires_action' });

export function captureSource(input) {
  const url = captureTarget(input?.url, input?.extractor);
  if (!['once', 'daily', 'weekly'].includes(input.repeat)) throw invalid('回采频率必须为单次、每天或每周。');
  return { url: url.href, extractor: input.extractor, repeat: input.repeat, nextRunAt: taskInstant(input.nextRunAt) };
}

// Bind the definition to its original slot. The displayed nextRunAt advances
// after each scheduled capture, while the request itself stays immutable.
export function captureRequestHash(label, source) {
  return createHash('sha256').update(JSON.stringify({ label, ...source })).digest('hex');
}

export async function saveCaptureJob(store, input) {
  const source = captureSource({ ...input, repeat: input?.repeat === undefined ? 'once' : input.repeat });
  const label = String(input.label || '').trim().slice(0, 100) || '效果回采';
  const key = input.requestId === undefined ? randomUUID() : input.requestId;
  if (typeof key !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(key))
    throw invalid('回采请求编号需要有效的 UUID。');
  const id = 'capture-' + key.toLowerCase();
  // nextRunAt changes after each execution. Match retries against the first
  // request, never against a projected time or a completed run's empty slot.
  const requestHash = captureRequestHash(label, source);
  const { result } = await store.update(jobs => {
    const prior = jobs.filter(row => row.id === id);
    if (prior.length) {
      if (prior.length !== 1 || prior[0].requestHash !== requestHash)
        throw invalid('回采请求编号已用于其他计划，请核对原记录。', 409);
      return { created: false, job: prior[0] };
    }
    const job = { id, requestHash, label, ...source, enabled: true, createdAt: new Date().toISOString(),
      runner: 'workbuddy', lastResult: null };
    jobs.push(job);
    return { created: true, job };
  });
  return result;
}
