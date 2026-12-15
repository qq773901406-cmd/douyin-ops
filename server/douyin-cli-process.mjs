import { spawn } from 'node:child_process';
const MAX_STDOUT = 2 * 1024 * 1024;
const MAX_STDERR = 256 * 1024;
const fault = (message, code = 'DOUYIN_CLI_ERROR', status = 502) => Object.assign(new Error(message), { code, status });

// Shared bounded process transport. Callers must compile their own fixed allowlist.
export function runDouyinCliProcess(binary, args, { timeoutMs = 30000, killGraceMs = 1000, terminationGraceMs = 1000, env = process.env, spawnImpl = spawn } = {}) {
  if (!Array.isArray(args) || args.some(value => typeof value !== 'string' || value.includes('\0'))) throw fault('CLI 参数无效。', 'CLI_COMMAND_DENIED', 400);
  timeoutMs = Math.min(300000, Math.max(1, Number.isFinite(timeoutMs) ? timeoutMs : 30000));
  return new Promise((resolveRun, reject) => {
    let child, stdout = [], stdoutBytes = 0, stderrBytes = 0, settled = false, stopped = false, spawned = false, stopError, timer, killTimer, terminationTimer;
    let confirmTermination;
    const terminationConfirmed = new Promise(done => { confirmTermination = done; });
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(killTimer); clearTimeout(terminationTimer);
      error ? reject(error) : resolveRun(value);
    };
    const close = code => {
      stopped = true; confirmTermination();
      finish(stopError, stopError ? undefined : { exitCode: code, stdout: Buffer.concat(stdout).toString('utf8') });
    };
    const abort = error => {
      if (stopError || stopped) return;
      stopError = error; stdout = []; clearTimeout(timer);
      try { child.kill('SIGTERM'); } catch { /* Wait for close; kill() is not proof of exit. */ }
      if (stopped) return;
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* Still require a close event. */ }
        if (stopped) return;
        terminationTimer = setTimeout(() => {
          const uncertain = fault('抖音 CLI 进程停止尚未确认；新的授权操作已锁定，请等待进程退出。', 'CLI_TERMINATION_UNCONFIRMED', 503);
          // Internal lifecycle signal only. Never serialize a process handle,
          // command output or credentials into an HTTP error response.
          Object.defineProperty(uncertain, 'terminationConfirmed', { value: terminationConfirmed });
          finish(uncertain);
        }, terminationGraceMs);
      }, killGraceMs);
    };
    try { child = spawnImpl(binary, args, { shell: false, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { finish(fault('无法启动已配置的抖音 CLI。', 'CLI_START_FAILED', 503)); return; }
    timer = setTimeout(() => abort(fault('抖音 CLI 请求超时；未自动重试，请稍后检查状态。', 'CLI_TIMEOUT', 504)), timeoutMs);
    child.once('spawn', () => { spawned = true; });
    child.on('error', error => {
      const failure = fault(error.code === 'ENOENT' ? '尚未安装抖音官方 CLI。' : '无法启动或停止已配置的抖音 CLI。', error.code === 'ENOENT' ? 'CLI_NOT_INSTALLED' : 'CLI_START_FAILED', 503);
      if (!spawned && !child.pid) { stopped = true; confirmTermination(); finish(failure); }
      else abort(failure);
    });
    child.stdout.on('data', chunk => { if (stopError || settled) return; stdoutBytes += chunk.length; if (stdoutBytes > MAX_STDOUT) abort(fault('抖音 CLI 响应超过读取上限。', 'CLI_OUTPUT_LIMIT')); else stdout.push(chunk); });
    child.stderr.on('data', chunk => { if (stopError || settled) return; stderrBytes += chunk.length; if (stderrBytes > MAX_STDERR) abort(fault('抖音 CLI 诊断输出超过读取上限。', 'CLI_OUTPUT_LIMIT')); });
    child.once('close', close);
  });
}
