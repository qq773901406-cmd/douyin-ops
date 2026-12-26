import { dailyPreview } from '../shared/automation-model.mjs';
import { receiptWorkIds } from './douyin-work-receipt.mjs';

// The daily scheduler and the queue keep independent submission receipts.
// A public work can already have an owner before its first tracking sample.
// Opaque provider IDs and short links are not evidence of a numeric work ID.
export function submissionClaims(daily, queue, records = []) {
  const owners = new Map();
  const key = (account, work) => JSON.stringify([account, work]);
  const claim = (ref, account, work) => {
    if (typeof account !== 'string' || !account || typeof work !== 'string' || !/^\d{1,32}$/.test(work)) return;
    const id = key(account, work);
    if (!owners.has(id)) owners.set(id, ref);
    else if (owners.get(id) !== ref) owners.set(id, null);
  };
  for (const [rows, kind] of [[daily.runs, 'daily'], [queue.items, 'queue']]) {
    for (const row of rows) {
      if (dailyPreview(row) || !['submitted', 'published', 'uncertain'].includes(row.status)) continue;
      const account = (kind === 'daily' ? row.binding : row.approval)?.accountId;
      for (const work of receiptWorkIds(row)) claim(kind + ':' + row.id, account, work);
    }
  }
  for (const row of records) claim(row.target.ref, row.target.accountId, row.observation.workId);
  return (target, work) => {
    if (!work) return '';
    const owner = owners.get(key(target.accountId, work));
    return owner !== undefined && owner !== target.ref ? '此账号的同一作品已归属另一条提交记录，请核对每日生产和发布队列的回执。' : '';
  };
}

// Read the peer without a nested write lock. The caller already owns the
// publication lease and may hold the submission ledger being updated.
export async function liveClaims(service, kind, state) {
  const [daily, queue] = await Promise.all([
    kind === 'daily' ? state : service.dailyProduction.store.read().then(row => row.value),
    kind === 'queue' ? state : service.automation.store.read().then(row => row.value),
  ]);
  return submissionClaims(daily, queue);
}
