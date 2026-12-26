import { isDeepStrictEqual } from 'node:util';
import { parseZonedTime } from '../workbuddy/connector/lib/task-time.mjs';
import { trackingIdentity } from './douyin-work-receipt.mjs';
import { liveClaims, submissionClaims } from './douyin-ownership.mjs';
import { saveObservationResult } from './observation-write.mjs';

// The tracking receipt is authoritative. Each derived ledger is updated once
// per batch, with an independent outcome for each work. The caller acknowledges
// the receipt only after both the owner and workspace writes have succeeded.
const problem = error => String(error?.message || error || '写入回采结果失败。').slice(0, 1500);
const asTime = row => Date.parse(row.collectedAt || row.createdAt || row.date) || 0;

// A retry can find a more recent projection or the exact write whose
// acknowledgement was lost. Equal clocks alone cannot identify that write.
// Compare only fields owned by the tracker, never notes or manual status.
function needsUpdate(row, key, incoming) {
  if (row[key] == null || row[key] === '') return true;
  const current = parseZonedTime(row[key]), next = parseZonedTime(incoming[key]);
  if (!Number.isFinite(current) || !Number.isFinite(next)) throw new Error('原记录的回采时间无效，未覆盖原有数据。');
  if (current === next && Object.keys(incoming).some(field => field !== key && !isDeepStrictEqual(row[field], incoming[field])))
    throw new Error('同一回采时间已有不同的审核或指标记录，请核对原始凭据。');
  return current < next;
}

function reviewFields({ target, observation }) {
  const { workId, url, observedAt, reviewState, evidence, publishedAt } = observation;
  return {
    platform: 'douyin', platformWorkId: workId, platformUrl: url, platformObservedAt: observedAt,
    platformReview: { state: reviewState, observedAt, evidence }, platformTrackingRef: target.ref,
    ...(publishedAt ? { platformPublishedAt: publishedAt } : {}),
  };
}

function ownerIndex(state, kind) {
  const rows = kind === 'daily' ? state.runs : state.items;
  return new Map(rows.map(row => [row.id, row]));
}

function checkOwner(entry, owner, matches, conflict) {
  const { target, observation } = entry.record;
  if (!owner || !matches(target, owner)) throw new Error('提交记录或人工核实结论已变化，回采证据已保留，未覆盖结论。');
  const receipt = trackingIdentity(owner);
  if (receipt.error) throw new Error(receipt.error);
  if ((receipt.workId && receipt.workId !== observation.workId) || (owner.platformTrackingRef && owner.platformTrackingRef !== target.ref))
    throw new Error('提交记录已经关联另一作品。');
  const issue = conflict(target, observation.workId);
  if (issue) throw new Error(issue);
}

function workspaceIndex(state) {
  const drafts = new Map(state.drafts.map(draft => [draft.id, draft]));
  const metrics = new Map(), duplicates = new Set();
  for (const metric of state.metrics) {
    if (metrics.has(metric.id)) duplicates.add(metric.id);
    metrics.set(metric.id, metric);
  }
  return { drafts, metrics, duplicates };
}

function applyWorkspace(state, index, { record, fields }) {
  const { target, observation, samples } = record;
  const draft = target.draftId && index.drafts.get(target.draftId);
  const receipt = draft && trackingIdentity(draft);
  if (draft && (draft.platform && draft.platform !== 'douyin' || target.kind === 'daily' && draft.sourceProductionId !== target.id ||
    receipt.error || receipt.workId && receipt.workId !== observation.workId ||
    draft.platformWorkId && (draft.platformWorkId !== observation.workId || draft.platformTrackingRef !== target.ref) ||
    draft.platformTrackingRef && draft.platformTrackingRef !== target.ref)) throw new Error('草稿已关联另一条作品记录。');
  // Check all samples for this work before modifying even the draft. A
  // conflict on the last sample must not partially apply the earlier ones.
  const writes = [];
  for (const sample of samples) {
    if (index.duplicates.has(sample.id)) throw new Error('同一天的效果记录编号重复，未选择其中一条覆盖。');
    const metric = index.metrics.get(sample.id);
    if (metric && (metric.source !== 'douyin-tracking' || metric.platform && metric.platform !== 'douyin' || metric.platformWorkId !== observation.workId ||
        metric.accountId !== target.accountId || metric.sourceTarget !== target.ref || metric.date !== sample.day ||
        (metric.draftId || '') !== (target.draftId || '') || trackingIdentity(metric).error))
      throw new Error('效果记录编号与已有数据冲突。');
    const values = { ...sample.metrics, collectedAt: sample.observedAt, metricObservedAt: sample.metricObservedAt, evidence: sample.evidence };
    if (!metric || needsUpdate(metric, 'collectedAt', values)) writes.push({ sample, values });
  }
  if (draft && needsUpdate(draft, 'platformObservedAt', fields)) Object.assign(draft, fields);
  for (const { sample, values } of writes) {
    let metric = index.metrics.get(sample.id);
    if (!metric) {
      metric = {
        id: sample.id, source: 'douyin-tracking', sourceTarget: target.ref,
        accountId: target.accountId, platform: 'douyin', platformWorkId: observation.workId,
        publishedUrl: observation.url, draftId: target.draftId, mTitle: target.title,
        date: sample.day, createdAt: sample.observedAt
      };
      state.metrics.push(metric);
      index.metrics.set(metric.id, metric);
    }
    Object.assign(metric, values);
  }
  return writes.length > 0;
}

function markErrors(entries, error) {
  const message = problem(error);
  for (const entry of entries) entry.problem ||= message;
}

export async function projectObservations(service, pending, matches, verify) {
  const entries = pending.map(record => ({ record, fields: reviewFields(record), problem: '' }));
  const groups = [];
  for (const kind of ['daily', 'queue']) {
    const rows = entries.filter(row => row.record.target.kind === kind);
    if (!rows.length) continue;
    const store = kind === 'daily' ? service.dailyProduction.store : service.automation.store;
    try {
      const { revision } = await saveObservationResult(store, async state => {
        await verify?.();
        const owners = ownerIndex(state, kind);
        const conflict = await liveClaims(service, kind, state);
        for (const entry of rows) {
          const owner = owners.get(entry.record.target.id);
          try {
            checkOwner(entry, owner, matches, conflict);
            if (needsUpdate(owner, 'platformObservedAt', entry.fields)) Object.assign(owner, entry.fields);
          } catch (error) { entry.problem = problem(error); }
        }
      }, verify);
      for (const entry of rows) entry.ownerRevision = revision;
      groups.push({ rows, kind });
    } catch (error) { markErrors(rows, error); }
  }
  if (entries.some(row => !row.problem)) {
    try {
      const { revision } = await saveObservationResult(service.workspace, async state => {
        await verify?.();
        // The other ledger can also acquire a manual link while the workspace
        // lock is pending. Recheck both without taking another write lock.
        const [daily, queue] = await Promise.all([service.dailyProduction.store.read(), service.automation.store.read()]);
        const conflict = submissionClaims(daily.value, queue.value);
        for (const { rows, kind } of groups) {
          try {
            const current = kind === 'daily' ? daily : queue;
            const owners = ownerIndex(current.value, kind);
            for (const entry of rows) {
              if (entry.problem) continue;
              try {
                const owner = owners.get(entry.record.target.id);
                checkOwner(entry, owner, matches, conflict);
                if (needsUpdate(owner, 'platformObservedAt', entry.fields))
                  throw new Error('写入工作区前原提交的回采信息已变化，请重新核对。');
              }
              catch (error) { entry.problem = problem(error); }
              entry.ownerRevision = current.revision;
              entry.peerRevision = (kind === 'daily' ? queue : daily).revision;
            }
          } catch (error) { markErrors(rows, error); }
        }
        const index = workspaceIndex(state);
        let changed = false;
        for (const entry of entries) {
          if (entry.problem) continue;
          try { if (applyWorkspace(state, index, entry)) changed = true; }
          catch (error) { entry.problem = problem(error); }
        }
        if (changed) state.metrics.sort((a, b) => asTime(a) - asTime(b));
      }, verify);
      for (const entry of entries) if (!entry.problem) entry.workspaceRevision = revision;
    } catch (error) { markErrors(entries, error); }
  }
  return new Map(entries.map(entry => [entry.record.target.ref, entry]));
}

// A successful batch can lose only its last receipt write. Reuse that result
// when the workspace and both submission ledgers are unchanged. On any change,
// run the usual identity and conflict checks again for that work.
export async function confirmedProjections(service, records, attempts, automatic) {
  const confirmed = new Map(), reads = new Map();
  const revision = store => {
    if (!reads.has(store)) reads.set(store, store.read().then(current => current.revision));
    return reads.get(store);
  };
  for (const record of records) {
    const { ref, kind } = record.target;
    const ack = attempts.get(ref)?.ack;
    if (!ack) continue;
    if (ack.problem) {
      if (automatic) confirmed.set(ref, { record, problem: ack.problem });
      continue;
    }
    const owner = kind === 'daily' ? service.dailyProduction.store : service.automation.store;
    const peer = kind === 'daily' ? service.automation.store : service.dailyProduction.store;
    if (!ack.ownerRevision || !ack.peerRevision || !ack.workspaceRevision || !owner.read || !peer.read || !service.workspace.read) continue;
    const [a, b, c] = await Promise.all([revision(owner), revision(peer), revision(service.workspace)]);
    if (a === ack.ownerRevision && b === ack.peerRevision && c === ack.workspaceRevision) confirmed.set(ref, { record, ...ack });
  }
  return confirmed;
}
