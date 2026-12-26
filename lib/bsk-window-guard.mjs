import { isBskId, partialReply, sessionListComplete } from './bsk-status.mjs';

// No browser identifiers leave this module through errors or status().
const blocked = (code, message) => Object.assign(new Error(message), { code, status: 409 });
const busy = () => blocked('BROWSER_WINDOW_BUSY', '工作台已有浏览器任务正在使用窗口，请等它结束后再试。');
const unresolved = () => blocked('BROWSER_CLEANUP_PENDING', '上一个浏览器窗口尚未确认关闭，请核实原窗口，工作台不会再开新窗口。');

// Verify inside the task writer lock, before persisting a running job.
// A competing workbench defers the scheduler without consuming its slot.
export async function reservationWait(reservation) {
  try { await reservation?.verify?.(); return ''; }
  catch (error) {
    if (error.code === 'BROWSER_WINDOW_BUSY') return busy().message;
    if (error.code === 'BROWSER_CLEANUP_PENDING') return unresolved().message;
    throw error;
  }
}

export function sessionPresence(sessions, owner, { requireBrowser = false } = {}) {
  if (!isBskId(owner?.sessionId) || !sessionListComplete(sessions)) return null;
  const matches = sessions.filter(row => row.session_id === owner.sessionId);
  if (!matches.length) return { present: false };
  const id = matches[0].browser_instance_id;
  if (matches.length !== 1 || (id !== undefined && !isBskId(id)) ||
    (owner.browserId && (requireBrowser || id !== undefined) && owner.browserId !== id)) return null;
  return { present: true, browserId: id || owner.browserId };
}

export function requestEnded(payload) {
  return !!payload && typeof payload === 'object' && !Array.isArray(payload)
    && !payload.session && !payload.session_id && !partialReply(payload) && payload.ok !== false && payload.success !== false && !payload.error
    && ['cancelled', 'canceled', 'expired'].includes(payload.state);
}

// One workbench owns one window at a time, including the start/claim and stop
// phases. Never queue a stale click. A new job can only enter after the previous
// job finished and a lost cleanup reply has been reconciled read-only.
export class BskWindowGuard {
  #owner = null;
  #reservation = null;
  #checkClosed = null;
  #journal;
  #pending = false;
  #settling = null;
  #generation = 0;
  constructor(journal) {
    this.#journal = journal;
  }
  status() {
    return { busy: !!this.#owner || !!this.#settling, cleanupPending: !!this.#checkClosed || this.#pending };
  }
  async passive() {
    const local = () => this.#owner || this.#settling || this.#checkClosed;
    if (!this.#journal?.passive || local()) return this.status();
    const generation = this.#generation;
    let remote;
    try { remote = await this.#journal.passive(); }
    catch { remote = { busy: false, cleanupPending: true }; }
    // Discard a delayed file read if a local job acquired and possibly
    // released the slot in the meantime.
    if (local() || generation !== this.#generation) return this.status();
    this.#pending = remote.cleanupPending;
    return remote;
  }
  async verifyClosed() {
    const release = await this.acquire(undefined, { clearIfGone: true });
    await release();
  }
  async acquire(checkIdle, { clearIfGone = false, reserve = false } = {}) {
    if (this.#settling) await this.#settling;
    if (this.#owner) {
      // Idle previews can have been closed directly in Chrome. Only their
      // owning adapter may verify and surrender the slot.
      const previous = this.#owner;
      if (!previous.checkIdle || previous.checking) throw busy();
      previous.checking = true;
      try { await previous.checkIdle(); } catch { /* An inconclusive check keeps ownership. */ }
      finally { previous.checking = false; }
      if (this.#owner) throw busy();
    }
    const owner = {};
    this.#generation++;
    this.#owner = owner;
    if (this.#checkClosed) {
      let closed = false;
      try { closed = await this.#checkClosed(); } catch { /* Keep the original probe for the next request. */ }
      if (closed !== true) {
        this.#owner = null;
        throw unresolved();
      }
      this.#checkClosed = null;
    }
    let revision;
    if (this.#journal) {
      let checked;
      try { checked = await this.#journal.inspect({ clearIfGone }); } catch { /* Missing evidence cannot authorize another window. */ }
      this.#pending = !checked?.revision && !checked?.busy;
      if (!checked?.revision) {
        this.#owner = null;
        throw checked?.busy ? busy() : unresolved();
      }
      revision = checked.revision;
      if (reserve && this.#journal.reserve) {
        try { owner.record = await this.#journal.reserve(revision); }
        catch (error) {
          this.#owner = null;
          if (error.status === 409) throw busy();
          this.#pending = true;
          throw unresolved();
        }
      }
    }
    owner.checkIdle = checkIdle;
    const release = checkClosed => {
      // Both the browser adapter and the scheduler may release this lease.
      // The last caller must also wait for this owner's durable cleanup.
      if (this.#owner !== owner) return owner.settled;
      this.#owner = null;
      this.#reservation = null;
      if (!owner.record) {
        this.#checkClosed = checkClosed || null;
        return;
      }
      // Persist an uncertain stop before another local owner can enter.
      // Never turn a completed submission into a failure on cleanup errors.
      this.#pending = !!checkClosed;
      const settle = async () => { await owner.record.finish(!checkClosed); return true; };
      this.#settling = settle().catch(() => {
        this.#checkClosed = settle;
        console.warn('浏览器窗口记录清理未确认，下一次启动前会重新核实。');
      }).finally(() => { this.#settling = null; });
      owner.settled = this.#settling;
      return owner.settled;
    };
    if (reserve) release.verify = async () => {
      if (this.#owner !== owner || this.#reservation !== release) throw busy();
      if (owner.record?.verify) {
        let valid;
        try { valid = await owner.record.verify(); } catch { throw unresolved(); }
        if (!valid || this.#owner !== owner || this.#reservation !== release) throw busy();
      }
    };
    if (this.#journal) release.track = async details => {
      if (this.#owner !== owner) throw busy();
      try {
        if (owner.record && !owner.record.activate) {
          await owner.record.identify(details.sessionId);
        } else {
          const active = owner.record ? await owner.record.activate(details) : await this.#journal.begin(revision, details);
          if (this.#owner !== owner) {
            // No prepare was sent. A late reservation release must not leak a
            // start record or let this caller open a window after cancellation.
            await active.finish(true);
            throw busy();
          }
          owner.record = active;
        }
      } catch (error) {
        if (error.status === 409) throw busy();
        this.#pending = true;
        throw unresolved();
      }
    };
    this.#reservation = release;
    return release;
  }
  async claim(reservation) {
    const release = reservation === undefined ? await this.acquire() : reservation;
    if (typeof release !== 'function' || this.#reservation !== release) throw busy();
    this.#reservation = null;
    return release;
  }
}
