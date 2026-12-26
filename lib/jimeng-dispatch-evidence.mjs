import { isDeepStrictEqual } from 'node:util';
import { partialReply } from './bsk-status.mjs';
import { parseZonedTime } from '../workbuddy/connector/lib/task-time.mjs';

// A rejected locator alone cannot prove there was no other click or charge.
// Read the related records under the same file snapshot as the shot plan.
// Never send raw prompts, session IDs, paths or balances to the dashboard.
const text = value => typeof value === 'string' && !!value.trim();
const amount = value => Number.isSafeInteger(value) && value >= 0;
const tab = value => text(value) || Number.isSafeInteger(value) && value > 0;
const invalid = () => Object.assign(new Error('点击或人工操作回执缺失或已变化。'), { localCheck: true });

function sameAttempt(receipt, intent, page, user, progress) {
  const start = parseZonedTime(intent.createdAt), end = parseZonedTime(receipt.observedAt);
  return text(receipt.runId) && text(receipt.intentId) && text(intent.session) && tab(intent.tabId)
    && [undefined, null, '', 'none'].includes(receipt.clickSource) && !receipt.taskId
    && (receipt.creditsSpent == null || receipt.creditsSpent === 0)
    && (intent.firstFrameOnly === undefined || intent.firstFrameOnly === true)
    && (intent.priorSubmissionCount === undefined || amount(intent.priorSubmissionCount)
      && intent.priorSubmissionCount === progress.submissionCount)
    && (intent.priorShot4ConfirmedUnaccepted === undefined || intent.priorShot4ConfirmedUnaccepted === true)
    && (page.shot === undefined || page.shot === receipt.shot)
    && (user.shot === undefined || user.shot === receipt.shot)
    && [intent, page, user].every(entry => entry.runId === receipt.runId && entry.intentId === receipt.intentId)
    && page.originalRunId === receipt.originalRunId && page.session === intent.session && page.tabId === intent.tabId
    && user.claimedSession === intent.session && user.userClicked === false && user.manualHandoffOccurred === false
    && [page.recordedAt, user.at].every(value => start <= parseZonedTime(value) && parseZonedTime(value) <= end)
    && page.visibleQueueOrRunning === false && page['historyMatchesShot' + receipt.shot] === false;
}

function sameBalance(receipt, intent, page, credits) {
  const at = parseZonedTime(credits.at);
  const { gift, recharge, subscription } = credits;
  const total = gift + recharge + subscription;
  return [gift, recharge, subscription, total].every(amount)
    && parseZonedTime(intent.createdAt) <= at && at <= parseZonedTime(receipt.observedAt)
    && receipt.freshCreditBreakdown === true && receipt.providerAccepted === false
    && intent.purchase === false && intent.freeGiftCreditsBefore === gift
    && amount(intent.displayedCreditCost)
    && intent.rechargeCreditsBefore === recharge && intent.subscriptionCreditsBefore === subscription
    && receipt.freeGiftCreditsBefore === gift && receipt.freeGiftCreditsAfter === gift
    && receipt.rechargeCredits === recharge && receipt.subscriptionCredits === subscription
    && [page.visibleBalance, credits.detectedTotal, receipt.closingTotalCredits].every(value => value === total);
}

function noClick(reply, intent) {
  const data = reply?.data;
  return Number.isSafeInteger(reply?.exit_code) && reply.exit_code > 0 && reply.ok !== true &&
    reply.success !== true && !partialReply(reply) && !partialReply(data) &&
    data?.effect_state === 'none' && data.tab_id === intent.tabId && data.clicked !== true &&
    (data.session_id === undefined || data.session_id === intent.session);
}

export async function undispatchedEvidence(files, receipt, intent, progress) {
  const evidence = receipt.evidenceHashes;
  if (!evidence || !Array.isArray(receipt.evidence)) return null;
  const names = Object.keys(evidence);
  const locators = names.filter(name => name.endsWith('Locator'));
  const required = ['intent', 'pageEvidence', 'creditEvidence', 'userDecisionEvidence', 'rawResult', 'firstLocator'];
  if (names.length > 20 || names.length !== receipt.evidence.length ||
      required.some(name => !evidence[name]) || locators.length !== receipt.locatorCommands ||
      new Set(receipt.evidence).size !== names.length ||
      new Set(names.map(name => evidence[name]?.path)).size !== names.length) return null;
  const records = new Map();
  for (const name of names) {
    const entry = evidence[name];
    if (!text(entry?.sha256) || !receipt.evidence.includes(entry.path)) throw invalid();
    if (name.endsWith('Screen')) {
      if (!await files.matches(entry.path, entry.sha256, 16 * 1024 * 1024)) throw invalid();
    } else {
      records.set(name, await files.json(entry.path, entry.sha256));
    }
  }
  const page = records.get('pageEvidence'), user = records.get('userDecisionEvidence');
  const raw = records.get('rawResult'), preflight = records.get('preflight');
  if (!isDeepStrictEqual(intent, records.get('intent')) || !sameAttempt(receipt, intent, page, user, progress)
    || !sameBalance(receipt, intent, page, records.get('creditEvidence'))) return null;
  if (records.has('sessionStop')) {
    const stop = records.get('sessionStop'), when = parseZonedTime(stop?.checkedAt);
    if (stop?.session_id !== intent.session || stop.closed !== true || !Array.isArray(stop.stopped) ||
        !stop.stopped.includes(intent.session) || !(parseZonedTime(intent.createdAt) <= when &&
          when <= parseZonedTime(receipt.observedAt))) return null;
  }
  if (records.has('preflight') && !preflight) return null;
  if (preflight && (preflight.runId !== intent.runId || preflight.originalRunId !== intent.originalRunId ||
      preflight.shot !== intent.shot || preflight.session !== intent.session || preflight.tab !== intent.tabId ||
      preflight.prompt !== intent.prompt || preflight.quote !== intent.displayedCreditCost)) return null;
  if (!Number.isSafeInteger(raw.exit) || raw.exit <= 0 || !text(raw.output)) return null;
  const reply = JSON.parse(raw.output.replace(/^\uFEFF/, ''));
  if (reply?.exit_code !== raw.exit || !isDeepStrictEqual(records.get('firstLocator'), reply)) return null;
  const results = locators.map(key => records.get(key));
  if (!results.every(row => noClick(row, intent))) return null;
  return results.every(row => row.data.reason === 'element_not_visible') ? 'element_not_visible' : 'no_effect';
}
