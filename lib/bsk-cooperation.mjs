import { mkdtemp, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isBskId, sessionStopSucceeded } from './bsk-client.mjs';
import { agentTabs, sameAgentTab } from './bsk-tabs.mjs';

const option = (args, name) => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1]; };
const fail = (reason, message = '浏览器协作状态已变化，请重新核对页面；未重放操作。') => Object.assign(new Error(message), { code: reason, reason, requiresReconcile: true });
const same = (a, b) => String(a) === String(b);
const hasControlArgs = args => args.some(arg => /^--(?:context|observation|tab-id)(?:=|$)/.test(arg));
// Only the top-level observation belongs to this sync. The nested DOM payload
// can be reused from an older capture, even on an unchanged page.
const controlArgs = (snapshot, includeTab = true) => [
  '--context', snapshot.context_id,
  ...(snapshot.observation_id ? ['--observation', snapshot.observation_id] : []),
  ...(includeTab ? ['--tab-id', String(snapshot.tab_id)] : []),
];
export const isControlledBskAction = args => ['navigate', 'evaluate', 'click', 'fill', 'press', 'upload', 'download', 'hover', 'select', 'drag', 'scroll-to', 'wheel'].includes(args[0]);

// Strict control rotates the context. Target control may keep a context while
// rotating observations. Only fixed readers can be repeated under either policy.
export class BskCooperation {
  constructor(invoke, { tempRoot = tmpdir(), readAttempts = 3 } = {}) {
    this.invoke = invoke;
    this.tempRoot = path.resolve(tempRoot);
    this.readAttempts = readAttempts;
    this.sessions = new Map();
    this.opening = new Set();
  }
  async open(session, { initial = true } = {}) {
    if (!isBskId(session)) throw fail('cooperation_invalid_session');
    if (this.sessions.has(session) || this.opening.has(session)) throw fail('cooperation_session_conflict');
    this.opening.add(session);
    try {
      const directory = await mkdtemp(path.join(this.tempRoot, 'doufeng-bsk-'));
      this.sessions.set(session, { session, directory, serial: 0, initial, busy: false, baseline: null, permit: null, tabs: new Map(), contexts: new Set(), observations: new Set() });
    } finally { this.opening.delete(session); }
  }
  async stop(session, timeout, command = this.invoke) {
    if (!isBskId(session)) throw fail('cooperation_invalid_session');
    const state = this.sessions.get(session);
    if (state?.stopping) return state.stopping;
    if (this.opening.has(session) || state?.busy) throw fail('cooperation_session_busy');
    // A failed claim also needs to close its own window, even before open().
    if (!state) return this.dispatchStop(session, timeout, command);
    state.busy = true;
    state.permit = null;
    state.stopping = this.dispatchStop(session, timeout, command, state);
    try { return await state.stopping; }
    finally { state.busy = false; }
  }
  async dispatchStop(session, timeout, command, state) {
    const args = ['session', 'stop', session];
    if (state?.hasObservation && !state.halted) {
      // A close is also a controlled action. Never recycle the permission that
      // drove the preceding input. No wait or forced hand-back during cleanup.
      const current = await this.sync(state, undefined, Math.min(timeout, 6000), false);
      args.push(...controlArgs(current, false));
    }
    const result = await command(args, timeout);
    if (!sessionStopSucceeded(result, session)) throw fail('cooperation_stop_failed', '浏览器未确认关闭本次会话，请检查窗口状态。');
    return result;
  }
  async close(session) {
    const state = this.sessions.get(session);
    if (this.opening.has(session) || state?.busy) throw fail('cooperation_session_busy');
    if (!state) return;
    // Delete only the mkdtemp directory owned by this session, never a caller path.
    const resolved = path.resolve(state.directory);
    if (path.dirname(resolved) !== this.tempRoot || !path.basename(resolved).startsWith('doufeng-bsk-')) throw fail('cooperation_cleanup_invalid');
    state.busy = true;
    try {
      await rm(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 60 });
      this.sessions.delete(session);
    } finally { state.busy = false; }
  }
  async exclusive(session, action) {
    const state = this.sessions.get(session);
    if (!state) throw fail('cooperation_session_missing');
    if (state.stopping) throw fail('cooperation_session_closing');
    if (state.halted) throw fail(state.halted);
    if (state.busy) throw fail('cooperation_session_busy');
    state.busy = true;
    try { return await action(state); }
    finally { state.busy = false; }
  }
  checkReady(state, result) {
    if (result?.stopped || result?.state?.mode === 'user_aborted' || result?.reason === 'user_aborted') {
      state.halted = 'user_aborted'; throw fail('user_aborted', '用户已停止浏览器任务，本轮不会自动恢复。');
    }
    if (result?.ready === false || result?.state?.mode !== 'ready' || result?.state?.editing === true) {
      state.halted = 'cooperation_not_ready'; throw fail('cooperation_not_ready', '浏览器当前由用户操作或暂停，本轮已停止自动输入。');
    }
    if (!Array.isArray(result.activity) || result.activity.length) {
      state.halted = 'cooperation_human_activity'; throw fail('cooperation_human_activity', '检测到人工页面操作，需要重新核对当前业务状态。');
    }
    const hasObservation = Object.hasOwn(result, 'observation_id');
    const policy = result.control_policy ?? (hasObservation ? 'target' : 'strict');
    if (!isBskId(result.context_id) || !Number.isSafeInteger(result.tab_id) || result.tab_id < 0
      || !['strict', 'target'].includes(policy)
      || (state.policy && (policy !== state.policy || state.hasObservation !== hasObservation))
      || (policy === 'strict' && state.contexts.has(result.context_id))
      || (policy === 'target' && !hasObservation)
      || (hasObservation && (!isBskId(result.observation_id) || state.observations.has(result.observation_id)))
      || (result.observation_origin?.session_id !== undefined && result.observation_origin.session_id !== state.session)) {
      state.halted = 'cooperation_invalid_context'; throw fail(state.halted);
    }
    state.policy = policy;
    state.hasObservation = hasObservation;
    state.contexts.add(result.context_id);
    if (hasObservation) state.observations.add(result.observation_id);
  }
  async sync(state, tabId, budgetMs = 20000, waitForPerson = true) {
    const deadline = Date.now() + Math.max(1, budgetMs);
    const remaining = () => {
      const value = deadline - Date.now();
      if (value <= 0) throw fail('cooperation_deadline');
      return value;
    };
    state.permit = null;
    const previous = state.baseline;
    const file = path.join(state.directory, `${++state.serial}.json`);
    const baseline = previous && (tabId === undefined || same(previous.tab, tabId)) ? previous : null;
    const args = ['cooperate', 'sync', '--settle', '--session', state.session, '--timeout-ms', String(Math.min(5000, Math.max(1, remaining() - 500))), '--save-full', file];
    if (baseline) args.push('--baseline', baseline.file);
    if (tabId !== undefined) args.push('--tab-id', String(tabId));
    let result;
    try { result = await this.invoke(args, remaining()); }
    catch (error) { state.halted = error.reason || error.code || 'cooperation_sync_failed'; throw error; }
    const aborted = result?.stopped || result?.state?.mode === 'user_aborted' || result?.reason === 'user_aborted';
    const held = result?.ready === false || result?.state?.editing === true || ['manual_hold', 'human_active', 'held', 'yielding'].includes(result?.state?.mode);
    if (!aborted && held && waitForPerson) {
      // Wait only; never resume an old selector or submission after a person
      // intervenes. A fresh sync is collected before returning for reconciliation.
      for (let attempt = 0; attempt < 2 && remaining() > 500; attempt++) {
        let waited;
        try { waited = await this.invoke(['cooperate', 'wait', '--session', state.session, '--timeout-ms', String(Math.min(5000, Math.max(1, remaining() - 500)))], remaining()); }
        catch (error) { state.halted = error.reason || error.code || 'cooperation_wait_failed'; throw error; }
        if (waited?.stopped || waited?.reason === 'user_aborted' || waited?.state?.mode === 'user_aborted') {
          state.halted = 'user_aborted'; throw fail('user_aborted', '用户已停止浏览器任务，本轮不会自动恢复。');
        }
        if (waited?.ready === true) { await this.sync(state, tabId, remaining(), false); break; }
        if (waited?.ready !== false) break;
      }
      state.halted = 'cooperation_requires_reconcile';
      throw fail('cooperation_requires_reconcile', '已停止自动输入并等待人工操作；需要重新核对业务状态后继续。');
    }
    this.checkReady(state, result);
    if (tabId !== undefined && !same(tabId, result.tab_id)) { state.halted = 'cooperation_tab_changed'; throw fail('cooperation_tab_changed'); }
    // CLI invocations do not share an in-memory baseline. The exact full file
    // is required on the next sync; stdout alone may be an abbreviated delta.
    let saved;
    try { saved = JSON.parse(await readFile(file, 'utf8')); }
    catch { state.halted = 'cooperation_baseline_missing'; throw fail(state.halted); }
    if (saved?.context_id !== result.context_id || !same(saved.tab_id, result.tab_id)
      || saved.observation_id !== result.observation_id
      || (saved.control_policy !== undefined && saved.control_policy !== state.policy)
      || ((state.hasObservation || saved.observation_origin?.session_id !== undefined) && saved.observation_origin?.session_id !== state.session)) {
      state.halted = 'cooperation_baseline_invalid'; throw fail(state.halted);
    }
    state.baseline = { file, tab: result.tab_id };
    // Only the immediate predecessor participates in the next sync. Discard
    // obsolete full DOM copies after the replacement has been verified. If
    // Windows still holds a handle, final cleanup removes the directory.
    const obsolete = state.lastSaved;
    state.lastSaved = file;
    if (obsolete) await unlink(obsolete).catch(() => {});
    return result;
  }
  unchanged(before, after) {
    return after.kind === 'unchanged' && after.previous_context_id === before.context_id
      && (before.observation_id ? after.previous_observation_id === before.observation_id && after.observation_id !== before.observation_id
        : after.context_id !== before.context_id)
      && same(after.tab_id, before.tab_id) && after.history_complete === true
      && Array.isArray(after.changes) && after.changes.length === 0
      && Array.isArray(after.activity) && after.activity.length === 0;
  }
  async inspectInside(state, args, timeout, attempts) {
    const deadline = Date.now() + timeout;
    const remaining = () => {
      const value = deadline - Date.now();
      if (value <= 0) throw fail('cooperation_deadline');
      return value;
    };
    let tabId = state.verifyTab ?? state.baseline?.tab;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const before = await this.sync(state, tabId, remaining());
      tabId = before.tab_id;
      state.initial = false;
      let result;
      const command = [...args];
      const timeoutIndex = command.indexOf('--timeout');
      const cliBudget = `${Math.min(10000, Math.max(1, remaining() - 500))}ms`;
      if (timeoutIndex < 0) command.push('--timeout', cliBudget); else command[timeoutIndex + 1] = cliBudget;
      try { result = await this.invoke([...command, ...controlArgs(before)], remaining()); }
      catch (error) {
        const rejectedRead = error.code === 'permission_denied' && error.reason === 'cooperation_sync_required' && error.effectState === 'none';
        if (attempts > 1 && attempt + 1 < attempts && rejectedRead) {
          // This fixed DOM reader was refused before dispatch. Wait, discard
          // the old observation, then synchronize and recompute the whole read.
          // Arbitrary scripts and every mutation are excluded from this path.
          let waited;
          try { waited = await this.invoke(['cooperate', 'wait', '--session', state.session, '--tab-id', String(tabId), '--timeout-ms', String(Math.min(5000, Math.max(1, remaining() - 500)))], remaining()); }
          catch (waitError) { state.halted = waitError.reason || waitError.code || 'cooperation_wait_failed'; throw waitError; }
          if (waited?.stopped || waited?.reason === 'user_aborted' || waited?.state?.mode === 'user_aborted') {
            state.halted = 'user_aborted'; throw fail('user_aborted');
          }
          if (waited?.ready !== true || waited?.state?.editing === true || (Array.isArray(waited?.activity) && waited.activity.length)) {
            state.halted = 'cooperation_requires_reconcile'; throw fail('cooperation_requires_reconcile');
          }
          remaining();
          continue;
        }
        state.halted = error.reason || error.code || 'cooperation_inspection_failed';
        throw error;
      }
      const after = await this.sync(state, tabId, remaining());
      remaining();
      if (this.unchanged(before, after)) {
        state.verifyTab = undefined;
        state.permit = controlArgs(after);
        return result;
      }
      // Discard the old DOM value and selectors. Only the fixed DOM inspector
      // is rerun, and the caller receives solely the newly inspected value.
    }
    throw fail('cooperation_page_changed');
  }
  async inspect(args, timeout, { readOnly = false } = {}) {
    if (args[0] !== 'evaluate' || hasControlArgs(args)) throw fail('cooperation_invalid_inspection');
    return this.exclusive(option(args, '--session'), state => this.inspectInside(state, args, timeout, readOnly ? this.readAttempts : 1));
  }
  async verifyFillContext(state, permit) {
    // A fill may already have changed an editor before synchronization was
    // requested. Only allow a fresh read on the same tab, never repeat input.
    const tabId = option(permit, '--tab-id');
    const waited = await this.invoke(['cooperate', 'wait', '--session', state.session,
      '--tab-id', tabId, '--timeout-ms', '5000'], 6500);
    if (waited?.stopped || waited?.reason === 'user_aborted' || waited?.state?.mode === 'user_aborted')
      throw fail('user_aborted');
    if (waited?.ready !== true || waited.state?.editing || waited.state?.mode && waited.state.mode !== 'ready' ||
        waited.activity?.length || waited.tab_id !== undefined && !same(waited.tab_id, tabId))
      throw fail('cooperation_requires_reconcile');
    const next = await this.sync(state, tabId, 10000, false);
    if (next.history_complete !== true || next.previous_context_id !== option(permit, '--context') ||
        next.previous_observation_id !== option(permit, '--observation'))
      throw fail('cooperation_requires_reconcile');
    state.verifyTab = tabId;
  }
  async checkLocation(state, allowedLocation) {
    const inspected = await this.inspectInside(state, ['evaluate', '({url:location.href})', '--session', state.session, '--timeout', '10s'], 20000, this.readAttempts);
    if (!allowedLocation(inspected.value?.url)) { state.permit = null; throw fail('cooperation_location_changed'); }
  }
  async preview(args, timeout, allowedLocation) {
    if (!['observe', 'screenshot'].includes(args[0]) || hasControlArgs(args)) throw fail('cooperation_invalid_preview');
    return this.exclusive(option(args, '--session'), async state => {
      if (state.verifyTab !== undefined) throw fail('cooperation_fresh_inspection_required');
      await this.checkLocation(state, allowedLocation);
      const permit = state.permit;
      state.permit = null;
      if (!permit) throw fail('cooperation_fresh_inspection_required');
      return this.invoke([...args, ...permit], timeout);
    });
  }
  async action(args, timeout, allowedLocation, { verifyFill = false } = {}) {
    if (hasControlArgs(args)) throw fail('cooperation_external_context');
    return this.exclusive(option(args, '--session'), async state => {
      if (state.verifyTab !== undefined) throw fail('cooperation_fresh_inspection_required');
      if (args[0] === 'navigate' && !state.initial) await this.checkLocation(state, allowedLocation);
      // Official 0.4 exception: only the untouched initial task tab permits
      // context-free navigation; CLI rejects it if a person already took over.
      const firstNavigation = args[0] === 'navigate' && state.initial;
      const permit = state.permit;
      state.initial = false;
      state.permit = null; // Consume before dispatch, including failed/unknown outcomes.
      if (!firstNavigation && !permit) throw fail('cooperation_fresh_inspection_required');
      let result;
      try {
        result = await this.invoke(firstNavigation ? args : [...args, ...permit], timeout);
      } catch (error) {
        if (verifyFill && args[0] === 'fill' && error.code === 'permission_denied' &&
            error.reason === 'cooperation_sync_required' && ['committed', 'unknown'].includes(error.effectState)) {
          try {
            await this.verifyFillContext(state, permit);
            error.reinspectFill = true;
          } catch (problem) {
            state.halted = problem.reason || problem.code || 'cooperation_requires_reconcile';
            throw problem;
          }
          throw error;
        }
        if (error.code !== 'fill_value_mismatch') state.halted = error.reason || error.code || 'cooperation_action_failed';
        throw error;
      }
      await this.sync(state);
      // A post-action context is not a business decision. The next mutation
      // needs another DOM inspection, even when the last action succeeded.
      return result;
    });
  }
  rememberTabs(state, result) {
    state.tabs = new Map(agentTabs(result, state.session).map(tab => [String(tab.tab_id), tab]));
    return result;
  }
  async tabs(args, timeout) {
    return this.exclusive(option(args, '--session'), async state => {
      if (args[1] === 'list') {
        state.tabs.clear();
        try {
          const listed = this.rememberTabs(state, await this.invoke(args, timeout));
          if (state.permit && !state.tabs.get(option(state.permit, '--tab-id'))?.active) state.permit = null;
          return listed;
        } catch (error) {
          state.permit = null;
          throw error;
        }
      }
      if (!['select', 'close'].includes(args[1]) || hasControlArgs(args)) throw fail('cooperation_unsupported_tab_action');
      if (state.verifyTab !== undefined) throw fail('cooperation_fresh_inspection_required');
      const target = state.tabs.get(String(args[2]));
      if (!target) throw fail('cooperation_unobserved_tab');
      state.tabs.clear();
      const snapshot = await this.sync(state, target.tab_id);
      const list = () => this.invoke(['tab', 'list', '--session', state.session, '--scope', 'agent'], timeout);
      try {
        if (!agentTabs(await list(), state.session).some(tab => sameAgentTab(target, tab))) throw fail('cooperation_tab_changed');
      } catch (error) {
        state.halted = error.reason || error.code || 'cooperation_tab_changed';
        throw error;
      }
      // Legacy tab commands do not accept control flags. Newer versions take
      // their tab as a positional argument, not an additional --tab-id.
      state.permit = null;
      state.initial = false;
      let result;
      try { result = await this.invoke(state.hasObservation ? [...args, ...controlArgs(snapshot, false)] : args, timeout); }
      catch (error) { state.halted = error.reason || error.code || 'cooperation_action_failed'; throw error; }
      state.baseline = null;
      try {
        const after = this.rememberTabs(state, await list());
        const next = [...state.tabs.values()].find(tab => tab.active);
        // A scope change to "user" is not a confirmed close.
        if (args[1] === 'select' ? !sameAgentTab(target, next) : after.tabs.some(tab => tab.tab_id === target.tab_id))
          throw fail('cooperation_tab_changed');
        if (next) await this.sync(state, next.tab_id);
      } catch (error) {
        state.tabs.clear();
        state.halted = error.reason || error.code || 'cooperation_tab_changed';
        throw error;
      }
      return result;
    });
  }
}
