import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));

export async function stop(child) {
  if (child && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, 'exit');
    child.kill();
    await closed;
  }
}

// Only isolated localhost workbenches can be started by the HTTP tests. Never
// inherit an operator's browser session or reach the system BrowserSkill CLI.
export async function start(host, dataDir) {
  const directory = resolve(dataDir);
  if (!['127.0.0.1', '::1'].includes(host) || !directory.startsWith(resolve(root, '.codex_tmp') + sep)) {
    throw new Error('HTTP 测试只能使用回环地址和独立临时目录。');
  }
  const probe = createServer();
  probe.listen(0, host);
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, HOST: host, PORT: String(port), DOUFENG_DATA_DIR: directory,
      BSK_BIN: join(directory, 'browser-disabled-for-http-tests'), BSK_SESSION_ID: '',
    },
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  for (let attempt = 0; attempt < 100; attempt++) {
    if (output.includes('已就绪')) return { child, port, base: `http://${host === '::1' ? '[::1]' : host}:${port}` };
    if (child.exitCode !== null) throw new Error(output);
    await delay(50);
  }
  await stop(child);
  throw new Error(`启动超时：${output}`);
}
