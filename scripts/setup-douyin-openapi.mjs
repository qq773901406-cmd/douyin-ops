import { randomBytes, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createPrivateOAuthFile, defaultOpenApiFile, DouyinOpenApiAuth } from '../server/douyin-openapi-auth.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const exists = path => lstat(path).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});
const outside = (dir, path) => {
  const name = relative(dir, path);
  return name === '..' || name.startsWith('..' + sep) || isAbsolute(name);
};

class SetupError extends Error {}

function authorizationCallback(redirect, state, text) {
  const reject = () => { throw new SetupError('回调地址、授权范围或随机校验值不匹配，未换取令牌。请重新发起授权。'); };
  if (!text.startsWith(redirect + '?') || text.length > 8192 || /[#\\\s]/.test(text)) reject();
  const params = new URL(text).searchParams;
  if ([...params.keys()].some(k => !['code', 'state', 'scopes'].includes(k) || params.getAll(k).length !== 1) ||
      params.get('state') !== state || !/^[\x21-\x7e]{1,2048}$/.test(params.get('code') || '') ||
      params.has('scopes') && !params.get('scopes').split(/[,\s]+/).includes('video.create.bind')) reject();
  return params.get('code');
}

async function authorize({ account_id, client_key, ask, output, now, fetchImpl }) {
  const supplied = await ask('网站应用已登记且由你控制的 HTTPS 回调地址  ');
  let callback;
  try { callback = new URL(supplied); } catch {}
  if (callback?.protocol !== 'https:' || callback.username || callback.password || supplied.length > 2048 ||
      /[?#\\\s]/.test(supplied) || (callback.href !== supplied && callback.href !== supplied + '/')) {
    throw new SetupError('请使用已登记的 HTTPS 回调地址，不能包含登录信息、查询参数或片段。');
  }
  const redirect = callback.href, state = randomBytes(32).toString('hex');
  const url = new URL('https://open.douyin.com/platform/oauth/connect/');
  url.search = new URLSearchParams({ client_key, response_type: 'code', scope: 'video.create.bind', redirect_uri: redirect, state });
  output.write('请在浏览器打开以下地址，核对授权账号和发布权限。请勿分享链接，回调服务不要自行换码。\n');
  output.write(url.href + '\n');
  const text = await ask('粘贴浏览器返回的完整回调 URL（隐藏）  ');
  const code = authorizationCallback(redirect, state, text);
  if (await ask('确认刚授权的抖音号为 ' + account_id + '，请重新输入该抖音号（隐藏）  ') !== account_id) {
    throw new SetupError('抖音号未确认，未换取令牌。');
  }
  const client_secret = await ask('输入该应用的 Client Secret（隐藏）  ');
  if (!/^[\x21-\x7e]{1,1024}$/.test(client_secret)) throw new SetupError('应用密钥格式不正确，未发起请求。');
  const issued_at = new Date(now()).toISOString();
  try {
    const response = await fetchImpl('https://open.douyin.com/oauth/access_token/', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000), cache: 'no-store',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_key, client_secret, code, grant_type: 'authorization_code' })
    });
    if (!response.ok || response.redirected) throw new Error();
    const body = await response.json();
    if (body?.data?.error_code !== 0 || body.message && body.message !== 'success') throw new Error();
    return { open_id: body.data.open_id, issued_at, source: body.data };
  } catch {
    throw new SetupError('官方换码结果未确认，未自动重试。请核对应用授权后重新发起，勿重复使用旧回调。');
  }
}

async function prompt(input, output, options) {
  let hidden = false;
  const echo = new Writable({ write(chunk, encoding, done) {
    if (!hidden) output.write(chunk);
    done();
  } });
  const rl = createInterface({ input, output: echo, terminal: true, historySize: 0 });
  rl.on('SIGINT', () => rl.close());
  // Stop terminal echo synchronously even when a pasted block contains both
  // the final public field and a secret in the same input event.
  let received = 0;
  rl.on('line', () => { if (++received === (options.authorize ? 3 : 4)) hidden = true; });
  const lines = rl[Symbol.asyncIterator]();
  const ask = async message => {
    if (message) output.write(message);
    const result = await lines.next();
    if (result.done) throw new Error();
    return result.value.trim();
  };
  const importGrant = async () => {
    const open_id = await ask('已核对的该应用用户 OpenID  ');
    const issued_at = await ask('授权签发时间（如 2026-12-16T12:30:00+08:00）  ');
    hidden = true;
    output.write('粘贴授权 JSON 的 data 对象或完整响应，输入将隐藏。最后按回车，取消请按 Ctrl+C。\n');
    let raw = '', parsed;
    while (raw.length <= 65536) {
      const line = await ask();
      raw += line + '\n';
      if (!raw.trimStart().startsWith('{') || raw.length > 65536) throw new Error();
      try { parsed = JSON.parse(raw); break; }
      catch { if (!line) throw new Error(); }
    }
    const source = parsed.data ?? parsed;
    if (parsed.message && parsed.message !== 'success') throw new Error();
    return { open_id, issued_at, source };
  };
  try {
    const account_id = await ask('目标抖音号（非昵称）  ');
    const client_key = await ask('应用 Client Key  ');
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(account_id) || account_id === '0' ||
        !/^[A-Za-z0-9_.-]{1,256}$/.test(client_key) || client_key === '0') throw new SetupError('请核对抖音号和 Client Key。');
    const { open_id, issued_at, source } = options.authorize
      ? await authorize({ ...options, account_id, client_key, ask, output }) : await importGrant();
    if (rl.closed) throw new Error();
    // Never copy client_secret, descriptions or other unrelated response data.
    const { open_id: received, access_token, refresh_token, scope, error_code, expires_in, refresh_expires_in } = source;
    return { account_id, client_key, open_id, issued_at,
      data: { open_id: received, access_token, refresh_token, scope, error_code, expires_in, refresh_expires_in } };
  } finally { rl.close(); }
}

export async function setupDouyinOpenApi({ args = [], env = process.env, input = process.stdin, output = process.stdout,
  now = Date.now, createFile = createPrivateOAuthFile, checkWindowsFile, fetchImpl = globalThis.fetch } = {}) {
  const report = (message, code = 1) => { output.write(message + '\n'); return code; };
  try {
    const runtimeDir = resolve(env.DOUFENG_DATA_DIR || join(root, 'runtime'));
    const inspect = env => new DouyinOpenApiAuth({ runtimeDir, env, now, checkWindowsFile }).status();
    if (args.length === 1 && args[0] === '--check') {
      const status = await inspect(env);
      if (!status.ready) return report(status.message);
      return report('仅离线校验。账号指纹 ' + status.accountKey.slice(0,12) + '。' + status.message + ' 访问令牌有效期至 ' + status.expiresAt +
        '。发布结果查询权限' + (status.canQuery ? '已配置。' : '未配置。'), 0);
    }
    const request = args.length === 1 && args[0] === '--authorize';
    if (args.length && !request) return report('仅支持交互配置、--authorize 首次授权或 --check 离线检查。请勿通过命令行传递凭据。');
    if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== 'function') return report('请使用本机交互终端配置授权。');
    const file = defaultOpenApiFile(env);
    if (env.DOUFENG_DOUYIN_OPENAPI_FILE) return report('已指定自定义授权路径。此工具仅新建默认文件，可用 --check 检查自定义配置。');
    if (!file || !isAbsolute(file) || /^[/\\]{2}/.test(file) || !outside(root, file) || !outside(runtimeDir, file)) {
      return report('默认授权路径必须位于项目和运行目录以外的本机用户目录。');
    }
    const dir = dirname(file), home = dirname(dir);
    if (relative(home, await realpath(home)) || (await lstat(home)).isSymbolicLink()) return report('用户目录存在链接，已停止。');
    if (!await exists(dir)) await mkdir(dir, { mode: 0o700 });
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink() || relative(dir, await realpath(dir)) ||
        process.platform !== 'win32' && (info.uid !== process.getuid() || info.mode & 0o022)) return report('请使用安全的独立用户目录。');
    const occupied = '默认授权文件或链接已存在。请先核对并安全移走旧文件，本工具不会覆盖。';
    if (await exists(file)) return report(occupied);
    const config = await prompt(input, output, { authorize: request, now, fetchImpl });
    if (relative(dir, await realpath(dir))) return report('授权目录已变化，已停止。');
    const temporary = join(dir, '.oauth-' + randomUUID() + '.tmp');
    const handle = await createFile(temporary);
    try {
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size || stat.nlink !== 1 || relative(temporary, await realpath(temporary))) throw new Error();
        await handle.writeFile(JSON.stringify(config), 'utf8');
        await handle.sync();
      } finally { await handle.close(); }
      const status = await inspect({ DOUFENG_DOUYIN_OPENAPI_FILE: temporary });
      if (!status.ready) return report(status.message);
      // Linking a staged file is atomic and, unlike rename, cannot overwrite
      // a file or symlink created by another process during the prompt.
      try { await link(temporary, file); }
      catch (error) { if (error.code === 'EEXIST') return report(occupied); throw error; }
      return report('已安全保存到用户目录的 .doufeng/douyin-openapi.json。账号指纹 ' + status.accountKey.slice(0,12) + '，未发布内容。', 0);
    } finally { await unlink(temporary); }
  } catch (error) {
    if (error instanceof SetupError) return report(error.message);
    return report('未能完成配置。请检查终端、授权 JSON 和用户目录权限，勿在命令行或聊天中粘贴凭据。');
  }
}

if (process.argv[1] && !relative(fileURLToPath(import.meta.url), resolve(process.argv[1]))) {
  process.exitCode = await setupDouyinOpenApi({ args: process.argv.slice(2) });
}
