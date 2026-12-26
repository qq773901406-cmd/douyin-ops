import { channelMatches, inReviewWindow } from '../shared/automation-model.mjs';
import { publicVideoUrl, receiptWorkIds } from './douyin-work-receipt.mjs';
import { withReconciliation, reviewWorkDecision } from './douyin-reconciliation.mjs';

const minute = 60_000;
const messages = new Map([
  [2, '平台标记为不适宜公开，请到抖音核实。'],
  [4, '平台仍在审核，暂未确认公开。'],
  [5, '已通过抖音开放平台核实作品公开。']
]);

function due(item, config, now) {
  const { approval, evidence } = item;
  if (item.status !== 'submitted' || approval?.fromWorkbench !== true ||
      !channelMatches(approval, config) || !inReviewWindow(item, config) ||
      approval.reviewSince !== config.reviewSince || approval.reviewWorkspace !== config.reviewWorkspace ||
      evidence?.kind !== 'douyin-openapi' || typeof evidence.itemId !== 'string' || !evidence.itemId.trim()) return false;
  const submitted = Date.parse(item.finishedAt || evidence.checkedAt || item.submitStartedAt);
  const age = now - submitted;
  if (!(age >= 5 * minute && age <= 72 * 60 * minute)) return false;
  const last = item.openApiReview?.checkedAt;
  return !last || Date.parse(last) < submitted || now - Date.parse(last) >= 20 * minute;
}

function authorized(identity, config) {
  return identity?.canQuery === true && identity.accountKey === config.openApiAccountKey &&
    identity.accountId === config.accountId;
}

// Do not reassign a work already bound by a different receipt or by the user.
function consistentWork(state, item, result) {
  if (result?.itemId !== item.evidence.itemId) return false;
  const ids = [...receiptWorkIds(item), result.platformWorkId].filter(Boolean);
  if (ids.some(id => !publicVideoUrl(id) || id !== ids[0])) return false;
  return !state.items.some(other => other.id !== item.id && (
    other.evidence?.itemId === result.itemId ||
    ids.length && receiptWorkIds(other).some(id => String(id) === ids[0])
  ));
}

// Optional read-only platform check. Never hold the queue lock across OAuth
// refresh or a platform request. An intervening manual decision wins.
export async function reviewSubmission(service, now = Date.now()) {
  const api = service.openApi;
  if (service.stopping || !api?.auth || !api.client?.query) return false;
  try {
    const { value, revision } = await service.store.read();
    const { config } = value;
    if (!config.enabled || config.publishChannel !== 'openapi' || !config.openApiAccountKey ||
        !config.accountId || !config.openApiWorkspace || !config.verifiedAt) return false;
    const target = value.items.find(item => due(item, config, now));
    if (!target || !await service.matchesWorkspace(config)) return false;
    const status = await api.auth.status();
    if (status?.ready !== true || !authorized(status, config)) return false;
    const credentials = await api.auth.credentials(config.openApiAccountKey);
    if (!authorized(credentials, config) || !credentials.openId || !credentials.accessToken) return false;

    const checkedAt = new Date(now).toISOString();
    // Reserve the interval atomically, including timeouts and process restarts.
    const claim = await service.store.update(async state => {
      if (service.stopping || !await service.matchesWorkspace(state.config)) return false;
      state.items.find(item => item.id === target.id).openApiReview = { checkedAt };
      return true;
    }, revision);
    if (!claim.result || service.stopping) return false;
    let result;
    try {
      result = await api.client.query({
        openId: credentials.openId, accessToken: credentials.accessToken, itemId: target.evidence.itemId
      });
    } catch { /* Never store remote errors, credentials, or profile data. */ }

    const current = await api.auth.status();
    if (service.stopping || current?.ready !== true || !authorized(current, config)) return false;
    const save = verify => service.store.update(async state => {
      if (service.stopping || !await service.matchesWorkspace(state.config)) return false;
      const item = state.items.find(row => row.id === target.id);
      // The platform announced removal of video_status in December 2024.
      // Missing fields and a matching item ID alone do not establish visibility.
      if (!consistentWork(state, item, result) || !messages.has(result.videoStatus)) {
        item.message = '未取得可核实的公开状态，请到抖音核实。';
        return true;
      }
      if (result.videoStatus === 5) {
        const id = result.platformWorkId || receiptWorkIds(item)[0];
        if (id) {
          let url;
          try {
            url = await reviewWorkDecision(service, 'queue', state.items, item,
              { result: 'published', url: publicVideoUrl(id) });
          } catch {
            item.message = '公开作品与其他发布或回采凭据无法核对，请先核实原作品归属。';
            return true;
          }
          await verify();
          if (service.stopping || !await service.matchesWorkspace(state.config)) return false;
          item.platformWorkId = id;
          item.publishedUrl = url;
        }
        item.status = 'published';
      }
      item.openApiReview.videoStatus = result.videoStatus;
      item.message = messages.get(result.videoStatus);
      return true;
    }, claim.revision);
    // Hold the publisher lease only for the local assignment, after the
    // platform request, so a manual decision can still win during the query.
    const saved = result?.videoStatus === 5 ? await withReconciliation(service, save) : await save();
    return saved.result;
  } catch {
    // A queue revision conflict, a lost grant or an unavailable workspace
    // cannot disable scheduling or justify another submission.
    return false;
  }
}
