import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { bskStatusProblem, expiredStartCleared, isBskId } from './bsk-status.mjs';

const tag = text => createHash('sha256').update(text).digest('hex');
const machine = tag(hostname());
// Node workers share the process time origin. PID reuse after a restart must
// still require fresh evidence from the daemon before any new window.
const processTag = tag(String(performance.timeOrigin));
const validTag = input => typeof input === 'string' && /^[0-9a-f]{64}$/.test(input);
const empty = () => ({ version: 1, window: null });
const live = pid => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
};

function validate(value) {
  const entry = value?.window;
  if (value?.version === 1 && entry === null) return value;
  const validOwner = entry && validTag(entry.machine) && validTag(entry.owner) &&
    Number.isSafeInteger(entry.pid) && entry.pid > 0 && entry.pid <= 0x7fffffff &&
    (entry.processTag === undefined || validTag(entry.processTag));
  // Only a pre-start reservation may be recovered without daemon evidence.
  // Reject a mixed record, even if someone added a reserved flag by mistake.
  const validPhase = validOwner && (entry.reserved === true
    ? validTag(entry.processTag) && entry.pending === false && !Object.hasOwn(entry,'browser') &&
      !Object.hasOwn(entry,'session') && !Object.hasOwn(entry,'expiresAt')
    : entry.reserved === undefined && validTag(entry.browser) && (entry.session === null || validTag(entry.session)) &&
      Number.isSafeInteger(entry.expiresAt) && entry.expiresAt > 0 && typeof entry.pending === 'boolean');
  if (value?.version !== 1 || !validPhase) throw new Error('浏览器窗口占用记录不完整。');
  return value;
}

// No IDs from a previous process can be used as command arguments. Compare
// the tags only against a fresh, complete BrowserSkill status response.
function confirmedGone(status, entry, now) {
  if (bskStatusProblem(status) || !status.browsers.length) return false;
  const browser = status.browsers.find(row => tag(row.instance_id) === entry.browser);
  if (browser?.unresponsive) return false;
  if (!entry.session || !browser) {
    // A start may have reached the daemon without a reply. After an extension
    // restart the old browser ID can also disappear. Require an expired start
    // request *and* a healthy, completely empty session list in either case.
    return expiredStartCleared(status, entry.expiresAt, now);
  }
  return !status.sessions.some(row => tag(row.session_id) === entry.session);
}

export class BskWindowJournal {
  #unsent = null;
  constructor(directory, probe, { pidAlive = live, now = Date.now } = {}) {
    this.store = new JsonStore(join(directory, 'background-services', 'browser-window.json'), empty(), validate);
    this.probe = probe;
    this.pidAlive = pidAlive;
    this.now = now;
  }

  #blocked(prior) {
    if (prior.machine !== machine) return { pending: true };
    if (!prior.pending && (prior.pid === process.pid
      ? prior.processTag === undefined || prior.processTag === processTag
      : this.pidAlive(prior.pid) !== false)) return { busy: true };
    if (!prior.reserved && !prior.session && this.now() < prior.expiresAt) return { pending: true };
  }

  // Called under the supervisor's read-only ledger lock. There is no
  // browser to protect if a local process died before sending prepare.
  async blocksRecovery() {
    const { value: { window: prior } } = await this.store.read();
    return !!prior && (!prior.reserved || !!this.#blocked(prior));
  }

  // Dashboard reads must work while the extension is offline and must never
  // probe, clean up, or acquire the previous owner's browser session.
  async passive() {
    const { value: { window: prior } } = await this.store.read();
    const blocked = prior && this.#blocked(prior);
    const busy = !!blocked?.busy && !isDeepStrictEqual(prior, this.#unsent);
    return { busy, cleanupPending: !!prior && !busy && (!prior.reserved || !!blocked) };
  }

  async inspect({ clearIfGone = false } = {}) {
    const { value: { window: prior }, revision } = await this.store.read();
    // A failed write followed by an unreadable file never returned control
    // to the browser adapter. Only this journal instance knows that no
    // prepare was sent. Do not clear a changed record or a later owner.
    if (this.#unsent && isDeepStrictEqual(prior, this.#unsent)) {
      // An existing preview can already have a session at acquisition.
      // In that case the missing acknowledgement does not imply a free slot.
      if (prior.session) {
        const checkedAt = this.now();
        if (!confirmedGone(await this.probe(), prior, checkedAt)) return { pending: true };
      }
      const cleared = await this.store.replace(empty(), revision);
      this.#unsent = null;
      return { revision: cleared.revision };
    }
    this.#unsent = null;
    if (prior) {
      const blocked = this.#blocked(prior);
      if (blocked) return blocked;
      const checkedAt = this.now();
      if (!prior.reserved && !confirmedGone(await this.probe(), prior, checkedAt)) return { pending: true };
      if (clearIfGone) {
        try { return { revision: (await this.store.replace(empty(), revision)).revision }; }
        catch (error) { if (error.status === 409) return { pending: true }; throw error; }
      }
    }
    return { revision };
  }

  // Capture the revision *before* a supervisor probe. A late reply must not
  // clear a newer record, even if the new start has also lost its stop reply.
  async beforeProbe() {
    const { value: { window: prior }, revision } = await this.store.read();
    if (!prior || this.#blocked(prior)) return null;
    const checkedAt = this.now();
    return async status => {
      if (!prior.reserved && !confirmedGone(status, prior, checkedAt)) return false;
      try { await this.store.replace(empty(), revision); return true; }
      catch (error) { if (error.status === 409) return false; throw error; }
    };
  }

  async #write(revision, entry) {
    if (!revision) throw new Error('缺少浏览器占用记录版本。');
    try { return (await this.store.replace({ version: 1, window: entry }, revision)).revision; }
    catch (error) {
      let saved;
      try { saved = await this.store.read(); }
      catch (readError) {
        this.#unsent = entry;
        throw readError;
      }
      if (!isDeepStrictEqual(saved.value.window, entry)) throw error;
      return saved.revision;
    }
  }

  // A scheduler can reserve before its durable daily claim. The reservation
  // has no browser IDs and cannot authorize a browser call on its own.
  async reserve(revision) {
    const entry = { pid: process.pid, processTag, machine, owner: tag(randomUUID()), reserved: true, pending: false };
    const saved = await this.#write(revision, entry);
    return {
      verify: async () => (await this.store.read()).revision === saved,
      activate: details => this.begin(saved, details),
      finish: () => this.store.update(state => {
        if (isDeepStrictEqual(state.window,entry)) state.window = null;
      })
    };
  }

  async begin(revision, { browserId, sessionId, expiresAt }) {
    if (!revision || !isBskId(browserId) || (sessionId !== undefined && !isBskId(sessionId)) ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= this.now()) throw new Error('窗口标识无效或请求已过期。');
    const entry = { pid: process.pid, processTag, machine, owner: tag(randomUUID()), browser: tag(browserId),
      session: sessionId ? tag(sessionId) : null, expiresAt, pending: false };
    await this.#write(revision, entry);
    const update = change => this.store.update(state => {
      if (state.window?.owner !== entry.owner) return false;
      change(state);
      return true;
    });
    return {
      identify: async id => {
        if (!isBskId(id)) throw new Error('会话标识无效。');
        const session = tag(id);
        const saved = await update(state => {
          if (state.window.pending || state.window.session && state.window.session !== session) throw new Error('窗口归属已变化。');
          state.window.session = session;
        });
        if (!saved.result) throw new Error('窗口占用记录已变化。');
      },
      finish: confirmed => update(state => {
        if (confirmed) state.window = null;
        else state.window.pending = true;
      }),
    };
  }
}
