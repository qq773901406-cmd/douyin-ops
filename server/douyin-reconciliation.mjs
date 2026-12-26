import { dailyPreview, hasWorkBinding } from '../shared/automation-model.mjs';
import { trackingStore } from './douyin-tracking.mjs';
import { ownsWork, publicVideoUrl, reconciledWorkUrl, trackingIdentity } from './douyin-work-receipt.mjs';

const conflict = message => Object.assign(new Error(message), { status: 409 });

// The queue, daily run and first tracking sample can be saved at different
// times. Serialize manual decisions with publication and collection, then
// check the other ledger without taking a second writer lock.
export async function withReconciliation(automation, save) {
  const release = await automation.lease();
  try { return await save(release.verify); }
  finally { await release(); }
}

export async function reviewWorkDecision(automation, kind, rows, row, decision) {
  if (dailyPreview(row)) throw conflict('仅预览的记录不能登记为发布结果。请核对原记录。');
  const ref = kind + ':' + row.id;
  const url = decision.result === 'published' ? reconciledWorkUrl(rows, row, decision.url) : '';
  const identity = trackingIdentity(row);
  if (identity.error) throw conflict(identity.error);
  if (row.platformTrackingRef && row.platformTrackingRef !== ref)
    throw conflict('已有关联指向另一条提交记录，请核实原回执。');
  const { value: tracking } = await trackingStore(automation.runtimeDir).read();
  const record = tracking.records.find(entry => entry.target.ref === ref);
  if (!url) {
    if (record || hasWorkBinding(row, kind))
      throw conflict('该记录已经关联平台作品，请先核实已有回执，不能直接改为未发布。');
    return '';
  }
  if (record) {
    const { target, observation } = record;
    const binding = kind === 'daily' ? row.binding : row.approval;
    const sha256 = kind === 'daily' ? row.sha256 : binding?.sha256;
    const draft = kind === 'daily' ? row.draftId : row.sourceDraftId;
    if (target.accountId !== binding?.accountId || target.browserId !== binding?.browserId || target.sha256 !== sha256 ||
        target.submitStartedAt !== row.submitStartedAt || (target.draftId || '') !== (draft || '') ||
        publicVideoUrl(observation.workId) !== url)
      throw conflict('作品链接、账号或提交凭据与已保存的回采结果不一致。');
  }
  const peers = kind === 'daily' ? (await automation.store.read()).value.items : (await automation.dailyLedger()).runs;
  if (peers.some(peer => !dailyPreview(peer) && ownsWork(peer, url)) ||
      tracking.records.some(entry => entry.target.ref !== ref && publicVideoUrl(entry.observation.workId) === url))
    throw conflict('该作品已归属另一条提交记录，请核对每日生产、发布队列和回采凭据。');
  return url;
}
