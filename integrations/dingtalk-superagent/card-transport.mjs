import { REPOSITORY } from './policy.mjs';
import { DeliveryError } from './outbound-transport.mjs';

const endpoint = 'https://api.dingtalk.com/v1.0/card/instances/createAndDeliver';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const actions = new Set(['approve', 'stop', 'supplement', 'view_pr']);
const badCard = () => new DeliveryError('任务卡片或投放目标无效。', { code: 'invalid_card', status: 400 });
const uncertain = () => new DeliveryError('卡片投放结果待核对，请检查原钉钉会话。', { code: 'delivery_uncertain', uncertain: true });
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\s\u0000-\u001f\u007f]/.test(value);
const text = (value, maximum) => typeof value === 'string' && value.length <= maximum;

function safePullURL(value) {
  const prefix = 'https://github.com/' + REPOSITORY + '/pull/';
  return typeof value === 'string' && value.startsWith(prefix) && /^[1-9]\d*$/.test(value.slice(prefix.length));
}

export function buildCardRequest({ config, cards, message }) {
  const { card, conversationId, conversationType, requesterId } = message;
  if (!config.enabled || !cards?.enabled || !identifier(cards.templateId)) {
    throw new DeliveryError('请先启用机器人和已发布的卡片模板。', { code: 'card_disabled' });
  }
  if (!identifier(config.clientId) || !identifier(config.corpId) || !identifier(requesterId) || !identifier(conversationId)
    || !config.allowedUserIds?.includes(requesterId) || !['1', '2'].includes(conversationType)) throw badCard();
  const group = conversationType === '2';
  if (group && !config.allowedConversationIds?.includes(conversationId)) throw badCard();
  if (!uuid.test(card?.outTrackId || '') || !uuid.test(card.ticketId || '') || !text(card.title, 256)
    || !text(card.status, 64) || !text(card.text, 12000) || (card.scope !== undefined && !text(card.scope, 8000))
    || (card.allowPush !== undefined && typeof card.allowPush !== 'boolean') || !Array.isArray(card.actions) || card.actions.length > 4
    || card.actions.some(action => !actions.has(action)) || (card.prUrl && !safePullURL(card.prUrl))
    || (card.actions.includes('view_pr') && !safePullURL(card.prUrl))) throw badCard();
  const param = {
    ticketId: card.ticketId, title: card.title, status: card.status, text: card.text, prUrl: card.prUrl || '',
    scope: card.scope || card.text,
    approvalScope: card.allowPush ? '批准后，Worker 可在授权范围内修改代码、测试，并向目标仓库提交草稿 PR。' : '批准后，Worker 可在授权范围内修改代码并测试。',
    showApprove: String(card.actions.includes('approve')), showStop: String(card.actions.includes('stop')),
    showSupplement: String(card.actions.includes('supplement')), showViewPr: String(card.actions.includes('view_pr')),
  };
  const spaceType = group ? 'IM_GROUP' : 'IM_ROBOT';
  const spaceId = group ? conversationId : requesterId;
  return {
    cardTemplateId: cards.templateId, outTrackId: card.outTrackId, callbackType: 'STREAM', userIdType: 1,
    cardData: { cardParamMap: param }, openSpaceId: 'dtv1.card//' + spaceType + '.' + spaceId,
    ...(group ? { imGroupOpenSpaceModel: { supportForward: false }, imGroupOpenDeliverModel: { robotCode: config.clientId } }
      : { imRobotOpenSpaceModel: { supportForward: false }, imRobotOpenDeliverModel: { spaceType } }),
  };
}

export async function deliverCard({ config, cards, message, getAccessToken, fetchImpl = fetch, beforeSend }) {
  const body = buildCardRequest({ config, cards, message });
  let token;
  try { token = await getAccessToken(); } catch {}
  if (typeof token !== 'string' || !token) throw new DeliveryError('等待钉钉应用访问令牌。', { code: 'token_unavailable', retryable: true });
  await beforeSend?.();
  let response;
  try {
    response = await fetchImpl(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', 'x-acs-dingtalk-access-token': token }, body: JSON.stringify(body) });
  } catch { throw uncertain(); }
  if (response.status === 429) throw new DeliveryError('钉钉卡片投放限流。', { code: 'rate_limited', retryable: true });
  if (response.status >= 400 && response.status < 500 && ![408, 409].includes(response.status)) {
    throw new DeliveryError('钉钉拒绝投放卡片，请检查模板、卡片权限及原会话。', { code: 'card_rejected' });
  }
  if (!response.ok) throw uncertain();
  let receipt;
  try { receipt = await response.json(); } catch { throw uncertain(); }
  if (receipt?.success === false) throw new DeliveryError('钉钉报告卡片投放失败。', { code: 'card_rejected' });
  const rows = receipt?.result?.deliverResults;
  if (receipt?.success !== true || receipt.result?.outTrackId !== body.outTrackId || !Array.isArray(rows) || rows.length !== 1) throw uncertain();
  const row = rows[0];
  if (!row || 'dtv1.card//' + row.spaceType + '.' + row.spaceId !== body.openSpaceId) throw uncertain();
  if (row.success === false) throw new DeliveryError('钉钉报告目标会话投放失败。', { code: 'card_rejected' });
  if (row.success !== true) throw uncertain();
  return { sent: true, delivery: 'dingtalk-card', outTrackId: body.outTrackId, conversationId: message.conversationId };
}

function readObject(value) {
  if (typeof value === 'string') {
    if (Buffer.byteLength(value) > 65536) throw badCard();
    try { value = JSON.parse(value); } catch { throw badCard(); }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badCard();
  return value;
}

export function normalizeCardCallback(envelope, config) {
  const body = readObject(envelope?.data);
  const eventId = envelope.headers?.messageId;
  if (!identifier(eventId) || body.type !== 'actionCallback' || !uuid.test(body.outTrackId || '')
    || !identifier(body.userId) || !identifier(body.corpId) || body.corpId !== config.corpId
    || !config.allowedUserIds?.includes(body.userId) || (body.userIdType !== undefined && Number(body.userIdType) !== 1)) throw badCard();
  const privateData = readObject(readObject(body.content).cardPrivateData);
  if (!Array.isArray(privateData.actionIds) || privateData.actionIds.length !== 1 || !identifier(privateData.actionIds[0])) throw badCard();
  const button = privateData.actionIds[0];
  const action = privateData.params?.action ?? button;
  if (!actions.has(action) || (actions.has(button) && button !== action)) throw badCard();
  let spaceType = body.spaceType, spaceId = body.spaceId;
  if (spaceType !== undefined && !['IM_GROUP', 'IM_ROBOT'].includes(spaceType)) throw badCard();
  if (spaceId !== undefined && !identifier(spaceId)) throw badCard();
  if (spaceId?.startsWith('dtv1.card//')) {
    const match = /^dtv1\.card\/\/(IM_GROUP|IM_ROBOT)\.(.+)$/.exec(spaceId);
    if (!match || spaceType && match[1] !== spaceType) throw badCard();
    spaceType = match[1]; spaceId = match[2];
  }
  if (spaceType === 'IM_GROUP' && spaceId && !config.allowedConversationIds?.includes(spaceId)) throw badCard();
  if (spaceType === 'IM_ROBOT' && spaceId && spaceId !== body.userId) throw badCard();
  // outTrackId maps to the host's immutable issuance record. Client parameters
  // may identify a button; they never select an actor, ticket, target, or URL.
  return { eventId, outTrackId: body.outTrackId, action, senderId: body.userId, corpId: body.corpId,
    robotCode: config.clientId, ...(spaceType && { spaceType }), ...(spaceId && { spaceId }) };
}
