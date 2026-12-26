import { randomUUID } from 'node:crypto';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runBsk, parseBskJson, BSK_TIMEOUTS, isBskId, sessionStopSucceeded } from '../lib/bsk-client.mjs';
import { BskWindowGuard, requestEnded, sessionPresence } from '../lib/bsk-window-guard.mjs';
import { browserListComplete, expiredStartCleared } from '../lib/bsk-status.mjs';
import { BskCooperation } from '../lib/bsk-cooperation.mjs';
import { isInside } from '../lib/fs-utils.mjs';
import { planBrowserConnectionRecovery } from '../lib/browser-connection-recovery.mjs';
import { shortDiagnostic } from '../lib/background-service-policy.mjs';

// Screenshot output must stay inside the runtime directory — input.path arrives
// from the client and was previously passed straight to the CLI's --out flag,
// allowing a crafted path to write outside runtime (path traversal).
// Resolve against the project root (matching the previous relative behaviour,
// where 'runtime/browser-screenshot.png' meant <root>/runtime/...), then require
// the result to stay within runtimeDir.
const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const runtimeDir = resolve(process.env.DOUFENG_DATA_DIR || join(root, 'runtime'));
const invalidPath = () => Object.assign(new Error('截图输出路径必须是 runtime 目录内的 PNG 或 JPEG 文件。'), { status: 400 });
function safeRuntimeOutPath(inputPath, directory) {
  const path = String(inputPath || 'runtime/browser-screenshot.png');
  const resolved = /^runtime[\\/]/i.test(path) ? resolve(directory, path.slice(8)) : resolve(root, path);
  if (!isInside(directory, resolved) || /[:\0]/.test(relative(directory, resolved))
    || !['.png', '.jpg', '.jpeg'].includes(extname(resolved).toLowerCase())) throw invalidPath();
  return resolved;
}

async function screenshotTarget(output, directory) {
  try {
    await mkdir(directory, { recursive: true });
    const rootDir = await realpath(directory), parent = await realpath(dirname(output));
    if (!isInside(rootDir, parent)) throw invalidPath();
    const target = join(parent, basename(output));
    const current = await lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (current && (!current.isFile() || current.nlink !== 1)) throw invalidPath();
    return target;
  } catch { throw invalidPath(); }
}

async function run(args, timeout = BSK_TIMEOUTS.DEFAULT_MS) {
  return runBsk(args, { timeout });
}

async function readStatus(invoke, owner) {
  const version = await invoke(['--version'], BSK_TIMEOUTS.STATUS_MS);
  if (!version.ok) return { installed: false, connected: false, message: shortDiagnostic(version.message), sessionId: null };
  // `doctor` can sync installed skills and emit update hints. Status requests
  // must remain read-only and must distinguish a daemon from a live extension.
  const result = await invoke(['status', '--json'], BSK_TIMEOUTS.STATUS_MS);
  const payload = parseBskJson(result.stdout);
  if (!result.ok || !payload || payload.ok === false || payload.success === false || payload.error) {
    return { installed: true, connected: false, version: version.stdout || '已安装',
      state: 'daemon_unavailable', sessionId: null, browserCount: null,
      message: shortDiagnostic(result.message || payload?.message || 'BrowserSkill 守护进程未响应，请检查后台连接。') };
  }
  const { state } = planBrowserConnectionRecovery({ health: { state: 'healthy' }, status: payload });
  if (Array.isArray(payload.browsers) && payload.browsers.length === 0 && state.status === 'needs_user_action'
    && Array.isArray(payload.sessions) && !payload.sessions.length && !payload.version_skew_browsers?.length) {
    state.status = 'disconnected';
    state.message = 'BrowserSkill 守护进程已运行，浏览器扩展尚未连接；请查看后台恢复状态或启用扩展本地连接。';
  }
  const session = state.status === 'connected' && sessionPresence(payload.sessions, owner, { requireBrowser: true });
  const sessionKnown = session?.present && isBskId(session.browserId) && state.connectedBrowserIds.includes(session.browserId);
  const browsers = (Array.isArray(payload.browsers) ? payload.browsers : [])
    .filter(browser => isBskId(browser?.instance_id) && state.connectedBrowserIds.includes(browser.instance_id))
    .map(browser => ({ id: browser.instance_id, name: [browser.label, browser.browser_name].filter(Boolean).join(' · ') || '浏览器' }));
  return { installed: true, connected: state.status === 'connected', version: version.stdout || '已安装',
    state: state.status, sessionId: sessionKnown ? owner.sessionId : null,
    activeBrowserId: sessionKnown ? session.browserId : null, browsers,
    browserCount: Array.isArray(payload.browsers) ? payload.browsers.length : null,
    responsiveBrowserCount: state.connectedBrowserIds.length,
    unresponsiveBrowserCount: state.unresponsiveBrowserCount,
    message: state.message };
}

function assertDouyinUrl(value) {
  let url;
  try { url = new URL(String(value || '')); } catch {}
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || !new Set(['douyin.com', 'www.douyin.com', 'creator.douyin.com']).has(url.hostname)) throw Object.assign(new Error('仅允许打开抖音和抖音创作者中心的 HTTPS 地址。'), { status: 400 });
  return url.href;
}

function previewLocation(value) {
  if (value === 'about:blank') return true;
  try { assertDouyinUrl(value); return true; } catch { return false; }
}

// Injectable command runner keeps session protocol tests entirely offline.
export async function startBrowserSkillSession(browserId, invoke = run, onUnconfirmed = () => {}, track, now = Date.now) {
  const expiresAt = now() + BSK_TIMEOUTS.TOKEN_TTL_MS;
  const token = `${expiresAt}:${randomUUID()}`;
  let sessionId, selected, prepared = false;
  const json = async (args, timeout = BSK_TIMEOUTS.SESSION_REQUEST_MS) => {
    const result = await invoke([...args, '--json'], timeout);
    const payload = parseBskJson(result.stdout);
    if (!result.ok || !payload || payload.ok === false || payload.error || payload.success === false) throw new Error(result.message || payload?.message || 'BrowserSkill 未完成请求，请检查扩展连接。');
    return payload;
  };
  try {
    if (browserId !== undefined && !isBskId(browserId)) return failure('INVALID_BROWSER', '请选择当前连接的浏览器。');
    const browsers = await json(['browsers']);
    if (!browserListComplete(browsers)) throw new Error('无法核实浏览器列表，请检查 BrowserSkill 版本和扩展连接。');
    const candidates = browsers.filter(b => isBskId(b?.instance_id) && !b.unresponsive && (!browserId || b.instance_id === browserId));
    if (candidates.length !== 1) throw new Error(candidates.length ? '连接了多个浏览器，请为本次操作选择一个浏览器，或暂时关闭其他浏览器的扩展连接。' : '没有找到可用浏览器，请启用所选浏览器的 BrowserSkill 扩展连接。');
    selected = candidates[0].instance_id;
    await track?.({ browserId: selected, expiresAt });
    prepared = true;
    await json(['session', 'request', '--prepare', token]);
    const started = await json(['session', 'start', '--browser', selected, '--request-id', token, '--no-focus', '--name', '豆蜂浏览器查看'], BSK_TIMEOUTS.SESSION_START_ADAPTER_MS);
    if (!isBskId(started.session_id) || started.browser_instance_id !== selected) throw new Error('浏览器会话与所选实例不一致。');
    sessionId = started.session_id;
    await track?.({ sessionId });
    const claimed = await json(['session', 'request', token, '--claim']);
    if (claimed.state !== 'active' || claimed.session?.session_id !== sessionId
      || (claimed.session.browser_instance_id !== undefined && claimed.session.browser_instance_id !== selected)) throw new Error('浏览器会话未领取成功，请检查扩展中的请求。');
    return { ok: true, sessionId, data: { session_id: sessionId, browser_instance_id: selected }, message: '浏览器会话已准备并领取。' };
  } catch (error) {
    if (prepared) {
      const pending = { sessionId, token, browserId: selected, expiresAt };
      if (!await cleanupSession(pending, invoke)) {
        onUnconfirmed(pending);
        return cleanupFailed();
      }
    }
    const code = ['BROWSER_WINDOW_BUSY', 'BROWSER_CLEANUP_PENDING'].includes(error.code) ? error.code : 'SESSION_START_FAILED';
    return { ok: false, code, message: shortDiagnostic(error.message), sessionId: null };
  }
}

const failure = (code, message) => ({ ok: false, code, message });
const cleanupFailed = () => failure('SESSION_CLEANUP_PENDING', '未确认原浏览器会话已关闭。请先结束会话，工作台不会再创建窗口。');
const conflict = () => failure('SESSION_BROWSER_CONFLICT', '已有其他浏览器会话或启动请求，请先结束原会话再切换。');
const unavailable = () => failure('SESSION_CHECK_FAILED', '无法确认原会话状态，请检查浏览器连接后重试。');

async function cleanupSession({ sessionId, token }, invoke) {
  const args = sessionId ? ['session', 'stop', sessionId, '--json'] : ['session', 'request', token, '--cancel', '--json'];
  try {
    const result = await invoke(args, BSK_TIMEOUTS.SESSION_STOP_MS);
    const payload = parseBskJson(result.stdout);
    if (!result.ok || !payload || payload.ok === false || payload.success === false || payload.error) return false;
    if (sessionId) return sessionStopSucceeded(payload, sessionId);
    return requestEnded(payload);
  } catch { return false; }
}

// The preview window belongs to this adapter, never to a caller-provided
// session ID. Status probes are passive: a stale probe cannot unbind a window
// which finished starting while the probe was in flight.
export function createBrowserSkillAdapter({ invoke = run, initialSession, directory = runtimeDir, windows = new BskWindowGuard(), cooperationOptions, now = Date.now } = {}) {
  const cooperation = new BskCooperation(async (args, timeout) => {
    const result = await invoke([...args, '--json'], timeout);
    const data = parseBskJson(result.stdout);
    if (!result.ok || !data || data.ok === false || data.success === false || data.error)
      throw new Error('浏览器未确认本次操作，请重新核对窗口。');
    return data;
  }, cooperationOptions);
  const dispose = session => cooperation.close(session).catch(() => console.warn('预览会话的临时观察清理失败。'));
  let active = isBskId(initialSession) ? { sessionId: initialSession, verify: true } : null;
  let pending = null, starting = null, busy = false, releaseWindow;
  let probes = new WeakMap();
  // A dashboard refresh can coincide with a second tab or connector poll.
  // Share only the outstanding CLI calls, never a previous response or a
  // session-list check that authorizes an actual operation.
  function probeStatus(probe, owner) {
    const cache = probes, previous = cache.get(probe);
    if (previous && previous.owner === owner) return previous.promise;
    const flight = { owner };
    flight.promise = readStatus(probe, owner).finally(() => {
      if (cache.get(probe) === flight) cache.delete(probe);
    });
    cache.set(probe, flight);
    return flight.promise;
  }
  async function surrender() {
    const release = releaseWindow;
    releaseWindow = null;
    await release?.();
  }
  async function checkIdle() {
    if (busy || starting || !active && !pending) return;
    busy = true;
    try {
      if (pending) {
        if (!pending.sessionId && await expiredRequestGone()) {
          pending = null;
          await surrender();
        }
      } else await verifyActive();
    } finally { busy = false; }
  }
  async function reserveWindow() {
    if (releaseWindow) return;
    try {
      releaseWindow = await windows.acquire(checkIdle);
      if (active && releaseWindow.track) {
        if (!isBskId(active.browserId)) { await surrender(); return unavailable(); }
        await releaseWindow.track({ browserId: active.browserId, sessionId: active.sessionId,
          expiresAt: now() + BSK_TIMEOUTS.TOKEN_TTL_MS });
      }
    } catch (problem) { await surrender(); return failure(problem.code, problem.message); }
  }
  const status = async (probe = invoke) => {
    const owner = active, epoch = probes;
    const result = await probeStatus(probe, owner);
    const occupied = windows.passive ? await windows.passive() : windows.status();
    const current = owner === active && epoch === probes;
    return { ...structuredClone(result), sessionId: current ? result.sessionId : null,
      activeBrowserId: current && result.sessionId ? result.activeBrowserId : null,
      ...(pending && !pending.sessionId ? { startCheckAt: new Date(pending.expiresAt).toISOString() } : {}),
      cleanupPending: !!pending, busy: busy || !!starting || (occupied.busy && !releaseWindow),
      previewCheckRequired: !!active && !pending && (!current || !result.sessionId),
      windowCheckRequired: occupied.cleanupPending };
  };
  async function presence(owner, requireBrowser) {
    try {
      const listed = await invoke(['session', 'list', '--json'], BSK_TIMEOUTS.SESSION_REQUEST_MS);
      return listed.ok ? sessionPresence(parseBskJson(listed.stdout), owner, { requireBrowser }) : null;
    } catch { return null; }
  }
  async function verifyActive() {
    const result = await presence(active, true);
    if (!result || (result.present && !isBskId(result.browserId))) return unavailable();
    if (!result.present) { await dispose(active.sessionId); active = null; await surrender(); return; }
    active = { ...active, browserId: result.browserId, verify: false };
  }
  async function reconcileStop() {
    if (!pending?.sessionId) return false;
    // The stop may have succeeded just before the CLI lost the reply. Check
    // the same session before issuing another user-requested close.
    const result = await presence(pending, true);
    return result ? !result.present : null;
  }
  async function expiredRequestGone() {
    const expiresAt = pending?.expiresAt, checkedAt = now();
    if (!Number.isSafeInteger(expiresAt) || checkedAt < expiresAt) return false;
    try {
      const result = await invoke(['status', '--json'], BSK_TIMEOUTS.STATUS_MS);
      return result.ok && expiredStartCleared(parseBskJson(result.stdout), expiresAt, checkedAt);
    } catch { return false; }
  }
  // A separate check lets users resolve a stale tab after a manual close or
  // service restart. No path through this action starts or stops a session.
  async function verifyWindow() {
    if (pending) {
      if (pending.sessionId) {
        if (!await reconcileStop()) return cleanupFailed();
        await dispose(pending.sessionId);
      } else if (!await expiredRequestGone()) {
        return failure('SESSION_CLEANUP_PENDING', '原启动请求尚未过期或无法确认会话已清空，未开启或关闭窗口。');
      }
      active = pending = null;
      await surrender();
    } else if (active) {
      const result = await presence(active, true);
      if (!result || (result.present && !isBskId(result.browserId))) return unavailable();
      if (result.present) {
        active = { ...active, browserId: result.browserId, verify: false };
        return { ok: true, message: '原预览会话仍在，未另开窗口。' };
      }
      await dispose(active.sessionId);
      active = null;
      await surrender();
    }
    try { await windows.verifyClosed(); }
    catch (error) { return failure(error.code || 'SESSION_CHECK_FAILED', error.message); }
    return { ok: true, message: '未发现待清理的窗口，未创建新会话。' };
  }
  async function start(browserId) {
    if (pending) return cleanupFailed();
    if (active) {
      const error = await verifyActive();
      if (error) return error;
      if (active) {
        if (browserId && browserId !== active.browserId) return conflict();
        const blocked = await reserveWindow();
        if (blocked) return blocked;
        return { ok: true, sessionId: active.sessionId, message: '继续使用当前浏览器会话。' };
      }
    }
    const blocked = await reserveWindow();
    if (blocked) return blocked;
    try {
      const result = await startBrowserSkillSession(browserId, invoke, request => { pending = request; }, releaseWindow?.track, now);
      if (result.ok) active = { sessionId: result.sessionId, browserId: result.data.browser_instance_id, initial: true };
      return result;
    } finally { if (!active && !pending) await surrender(); }
  }
  async function execute(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Object.assign(new Error('请求必须是 JSON 对象。'), { status: 400 });
    const action = String(input.action || 'status');
    if (action === 'status') return status();
    const url = action === 'navigate' && assertDouyinUrl(input.url);
    const output = action === 'screenshot' && safeRuntimeOutPath(input.path, directory);
    if (busy || (starting && action !== 'start')) return failure('SESSION_BUSY', '上一个浏览器操作仍在执行，请稍后再试。');
    if (action === 'start') {
      const browserId = input.browserId;
      if (browserId !== undefined && !isBskId(browserId)) return failure('INVALID_BROWSER', '请选择当前连接的浏览器。');
      if (starting) return starting.browserId === browserId ? starting.promise : conflict();
      probes = new WeakMap();
      starting = { browserId, promise: start(browserId) };
      try { return await starting.promise; } finally { starting = null; probes = new WeakMap(); }
    }
    if (!['verify', 'stop', 'navigate', 'observe', 'screenshot'].includes(action)) return failure('ACTION_NOT_ALLOWED', '本地工作台只开放会话、导航、观察和截图。');
    if (input.sessionId !== undefined && (!isBskId(input.sessionId) || input.sessionId !== (active || pending)?.sessionId)) {
      return failure('SESSION_NOT_OWNED', '只能操作本工作台领取的浏览器会话。');
    }
    busy = true;
    probes = new WeakMap();
    try {
      if (action === 'verify') return await verifyWindow();
      if (pending && action !== 'stop') return cleanupFailed();
      if (active?.verify) {
        const error = await verifyActive();
        if (error) return error;
      }
      if (!active && !pending) return failure('SESSION_REQUIRED', '请先启动 BrowserSkill 会话。');
      const blocked = await reserveWindow();
      if (blocked) return blocked;
      if (action === 'stop') {
        const owner = pending || active;
        const closed = await reconcileStop();
        if (closed === null) return unavailable();
        if (!closed) {
          let confirmed;
          if (cooperation.sessions.has(owner.sessionId)) {
            try { await cooperation.stop(owner.sessionId, BSK_TIMEOUTS.SESSION_STOP_MS); confirmed = true; }
            catch { confirmed = false; }
            await dispose(owner.sessionId);
          } else confirmed = await cleanupSession(owner, invoke);
          if (!confirmed) {
            pending = owner;
            return cleanupFailed();
          }
        }
        active = pending = null;
        await surrender();
        return { ok: true, message: '已结束本次浏览器会话。' };
      }
      const target = output && await screenshotTarget(output, directory);
      const session = ['--session', active.sessionId];
      try {
        if (!cooperation.sessions.has(active.sessionId)) await cooperation.open(active.sessionId, { initial: active.initial === true });
        if (action === 'navigate') {
          await cooperation.action(['navigate', url, ...session, '--timeout', '60s'], BSK_TIMEOUTS.NAVIGATE_ADAPTER_MS, previewLocation);
          return { ok: true, message: '已在当前会话打开页面。' };
        }
        const args = action === 'observe' ? ['observe', ...session] : ['screenshot', ...session, '--out', target];
        const data = await cooperation.preview(args, BSK_TIMEOUTS.DEFAULT_MS, previewLocation);
        return { ok: true, data };
      } catch (error) {
        if (error?.code === 'cooperation_location_changed') return failure('PAGE_CHANGED', '当前标签已离开抖音，已停止操作。');
        return failure('PAGE_UNCONFIRMED', '无法确认页面状态或操作结果，请先核对原窗口。未自动重试。');
      }
    } finally { busy = false; probes = new WeakMap(); }
  }
  return { execute, status };
}

const adapter = createBrowserSkillAdapter({ initialSession: process.env.BSK_SESSION_ID });
export const browserSkillStatus = adapter.status;
export const executeBrowserSkill = adapter.execute;
