import { randomUUID } from 'node:crypto';
import { isBskId, BSK_TIMEOUTS } from './bsk-client.mjs';
import { requestEnded, sessionPresence } from './bsk-window-guard.mjs';
import { expiredStartCleared } from './bsk-status.mjs';

// Use one window for the whole operation. A stopped or cancelled job still
// needs its own cleanup command, independent of the job's abort signal.
export async function withBskSession({ windows, browserId, name, command, cleanup = command, cooperation, reservation, now = Date.now }, action) {
  if (!isBskId(browserId)) throw new Error('未选择可用的浏览器。');
  const release = await windows.claim(reservation);
  const expiresAt = now() + BSK_TIMEOUTS.TOKEN_TTL_MS;
  const token = `${expiresAt}:${randomUUID()}`;
  let sessionId, prepared = false;
  try {
    // Tracked requests must be prepared and claimed; extension permissions still apply.
    await release.track?.({ browserId, expiresAt });
    prepared = true;
    await command(['session', 'request', '--prepare', token], BSK_TIMEOUTS.SESSION_REQUEST_MS);
    const started = await command(['session', 'start', '--browser', browserId, '--no-focus', '--request-id', token, '--name', name], BSK_TIMEOUTS.SESSION_START_PUBLISHER_MS);
    if (!isBskId(started.session_id) || started.browser_instance_id !== browserId) throw new Error('浏览器实例与本次所选连接不一致，请重新检查连接。');
    sessionId = started.session_id;
    await release.track?.({ sessionId });
    const claimed = await command(['session', 'request', token, '--claim'], BSK_TIMEOUTS.SESSION_REQUEST_MS);
    if (claimed.state !== 'active' || claimed.session?.session_id !== sessionId
      || (claimed.session.browser_instance_id !== undefined && claimed.session.browser_instance_id !== browserId)) throw new Error('浏览器会话未能完成领取，请重新检查连接。');
    await cooperation.open(sessionId);
    return await action(sessionId);
  } finally {
    let closed = !prepared;
    try {
      if (sessionId) {
        await cooperation.stop(sessionId, BSK_TIMEOUTS.SESSION_STOP_MS, cleanup);
        closed = true;
      } else if (prepared) {
        const result = await cleanup(['session', 'request', token, '--cancel'], BSK_TIMEOUTS.CANCEL_MS);
        closed = requestEnded(result);
      }
    } catch { /* A lost cleanup reply cannot change the outcome of an upload or submission. */ }
    if (!closed) console.warn('未确认本次浏览器窗口已关闭，下一次启动前会先核实原会话。');
    if (sessionId) await cooperation.close(sessionId).catch(() => console.warn('浏览器协作临时文件清理失败。'));
    await release(closed ? null : async () => {
      if (!sessionId) {
        // A daemon can evict an expired request. If that lookup fails, take
        // a new full snapshot. Never override a positive active-session reply.
        try {
          const request = await cleanup(['session', 'request', token], BSK_TIMEOUTS.SESSION_REQUEST_MS);
          if (requestEnded(request)) return true;
          if (request?.session || request?.session_id || request?.state && request.state !== 'not_found') return false;
        } catch { /* An unavailable request alone is not proof of closure. */ }
        const checkedAt = now();
        if (checkedAt < expiresAt) return false;
        return expiredStartCleared(await cleanup(['status'], BSK_TIMEOUTS.STATUS_MS), expiresAt, checkedAt);
      }
      const sessions = await cleanup(['session', 'list'], BSK_TIMEOUTS.SESSION_REQUEST_MS);
      return sessionPresence(sessions, { sessionId, browserId }, { requireBrowser: true })?.present === false;
    });
  }
}
