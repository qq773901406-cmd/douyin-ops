import { partialReply } from './bsk-status.mjs';

// Tab IDs are only meaningful in this observation of this session. A partial
// or ambiguous list is unsafe even if it happens to include the desired ID.
const changed = () => Object.assign(new Error('无法确认当前会话的标签页归属，已停止标签操作。'),
  { code: 'cooperation_tab_changed', reason: 'cooperation_tab_changed', requiresReconcile: true });
const sessionMatches = (row, session) => row.session_id === undefined || row.session_id === session;

export function agentTabs(result, session) {
  if (!Array.isArray(result?.tabs) || !sessionMatches(result, session) || partialReply(result) ||
      (result.total != null && result.total !== result.tabs.length))
    throw changed();
  const ids = new Set(), owned = [];
  for (const tab of result.tabs) {
    if (!Number.isSafeInteger(tab?.tab_id) || tab.tab_id < 0 || ids.has(tab.tab_id)) throw changed();
    ids.add(tab.tab_id);
    if (tab.scope === 'user') continue;
    if (tab.scope !== 'agent' || !sessionMatches(tab, session) || typeof tab.url !== 'string' ||
        !tab.url || (tab.active !== undefined && typeof tab.active !== 'boolean')) throw changed();
    owned.push({ ...tab });
  }
  if (owned.filter(tab => tab.active).length > 1) throw changed();
  return owned;
}

export function sameAgentTab(before, current) {
  return !!before && !!current && before.scope === 'agent' && current.scope === 'agent' &&
    before.tab_id === current.tab_id && before.url === current.url &&
    ['window_id', 'opener_tab_id', 'session_id'].every(key => before[key] === undefined || before[key] === current[key]);
}
