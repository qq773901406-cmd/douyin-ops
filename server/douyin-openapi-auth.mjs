import { execFile } from 'node:child_process';
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';

const repository = fileURLToPath(new URL('../', import.meta.url));
const refreshUrl = 'https://open.douyin.com/oauth/refresh_token/';
const margin = 60_000;
const hash = value => createHash('sha256').update(value).digest();
const validId = value => typeof value === 'string' && /^[\x21-\x7e]{1,256}$/.test(value) && value !== '0';
const token = value => typeof value === 'string' && /^[\x21-\x7e]{1,4096}$/.test(value);
const expiry = ms => ms ? new Date(ms).toISOString() : '';
const inside = (directory, path) => {
  const name = relative(directory, path);
  return name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name);
};

class AuthError extends Error {
  constructor(message, code = 'OPENAPI_AUTH_INVALID') {
    super(message);
    this.code = code;
    this.status = 409;
  }
}
const safeError = error => error instanceof AuthError ? error : new AuthError('无法安全读取抖音开放平台授权，请检查本机配置和文件权限。');
const mismatch = () => new AuthError('开放平台账号或应用已变化，请重新核对账号和审批。', 'OPENAPI_ACCOUNT_CHANGED');
const expired = () => new AuthError('开放平台授权已过期，请在本机更新用户授权。', 'OPENAPI_AUTH_EXPIRED');

// Use the OS ACL, not the POSIX mode emulated by Node on Windows. No secret
// or user-controlled path is interpolated into the script or passed as argv.
async function windowsAcl(path, operation) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    ...operation,
    "Write-Output 'OK'"
  ].join('\n');
  const system = process.env.SystemRoot;
  const binary = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await promisify(execFile)(binary, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, timeout: 8000, maxBuffer: 4096, env: { SystemRoot: system, DOUFENG_ACL_FILE: path }
  });
  return stdout.trim() === 'OK';
}
async function privateWindowsFile(path) {
  return windowsAcl(path, [
    '$sid = [System.Security.Principal.SecurityIdentifier]',
    "$allowed = @($me, 'S-1-5-18', 'S-1-5-32-544')",
    '$acl = Get-Acl -LiteralPath $env:DOUFENG_ACL_FILE',
    'if ($acl.GetOwner($sid).Value -notin $allowed) { exit 1 }',
    'foreach ($rule in $acl.GetAccessRules($true,$true,$sid)) {',
    "  if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) { exit 1 }",
    '}'
  ]);
}

// The setup command creates a unique, empty file. Apply a private security
// descriptor at creation, never alter a pre-existing file or directory ACL.
export async function createPrivateOAuthFile(path) {
  if (process.platform !== 'win32') return open(path, 'wx', 0o600);
  const created = await windowsAcl(path, [
    '$owner = [System.Security.Principal.SecurityIdentifier]::new($me)',
    '$acl = [System.Security.AccessControl.FileSecurity]::new()',
    '$acl.SetAccessRuleProtection($true,$false)',
    '$acl.SetOwner($owner)',
    "$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($owner,'FullControl','Allow'))",
    '$file = [System.IO.FileStream]::new($env:DOUFENG_ACL_FILE,[System.IO.FileMode]::CreateNew,[System.Security.AccessControl.FileSystemRights]::Write,[System.IO.FileShare]::None,4096,[System.IO.FileOptions]::None,$acl)',
    '$file.Dispose()'
  ]);
  if (!created || !await privateWindowsFile(path)) throw new AuthError('无法创建私有授权文件。');
  return open(path, 'r+');
}

async function protectedSource(path, runtimeDir, checkWindowsFile) {
  if (!path) throw new AuthError('尚未配置本机抖音开放平台授权。', 'OPENAPI_NOT_CONFIGURED');
  if (!isAbsolute(path) || /^[/\\]{2}/.test(path) || process.platform === 'win32' && !/^[A-Za-z]:[/\\][^:]+$/.test(path)) {
    throw new AuthError('请为开放平台授权指定本机绝对路径。');
  }
  const stats = await lstat(path).catch(error => {
    if (error.code === 'ENOENT') throw new AuthError('尚未配置本机抖音开放平台授权。', 'OPENAPI_NOT_CONFIGURED');
    throw error;
  });
  const file = await realpath(path);
  if (!stats.isFile() || stats.nlink !== 1 || stats.size > 65536 || inside(repository, file) ||
      runtimeDir && inside(await realpath(runtimeDir).catch(() => resolve(runtimeDir)), file)) {
    throw new AuthError('开放平台授权必须使用项目和运行目录以外的独立本机文件。');
  }
  const privateFile = process.platform === 'win32' ? await checkWindowsFile(file) :
    stats.uid === process.getuid() && !(stats.mode & 0o077);
  if (!privateFile) throw new AuthError('请限制本机开放平台授权文件的读取权限。');
  const handle = await open(file, 'r');
  try {
    const current = await handle.stat();
    if (current.ino !== stats.ino || current.dev !== stats.dev || current.ctimeMs !== stats.ctimeMs) throw mismatch();
    return { file, raw: (await handle.readFile('utf8')).replace(/^\uFEFF/, '') };
  } finally { await handle.close(); }
}

function seconds(value, days) {
  if (typeof value === 'string' && /^\d{1,8}$/.test(value)) value = Number(value);
  if (!Number.isInteger(value) || value <= 0 || value > days * 86400) throw new AuthError('开放平台授权有效期不正确。');
  return value * 1000;
}

function grant(data, openId, at, previous) {
  if (!data || data.error_code !== undefined && data.error_code !== 0 || !token(data.access_token)) {
    throw new AuthError('请核对开放平台用户授权结果。');
  }
  if (data.open_id !== openId) throw mismatch();
  const scopes = typeof data.scope === 'string' ? data.scope.split(/[,\s]+/) : [];
  if (!scopes.includes('video.create.bind')) {
    throw new AuthError('该应用尚未取得用户的 video.create.bind 发布授权。', 'OPENAPI_SCOPE_MISSING');
  }
  let refreshToken = previous?.refreshToken || '', refreshUntil = previous?.refreshUntil || 0;
  if (data.refresh_token !== undefined || data.refresh_expires_in !== undefined) {
    if (!token(data.refresh_token)) throw new AuthError('请核对开放平台刷新凭据。');
    refreshToken = data.refresh_token;
    // Refreshing an access token does not extend the original refresh grant.
    refreshUntil = Math.min(at + seconds(data.refresh_expires_in, 30), previous?.refreshUntil ?? Infinity);
  }
  return { accessToken: data.access_token, until: at + seconds(data.expires_in, 15), refreshToken, refreshUntil,
    canQuery: scopes.includes('posting.behavior') };
}

// The operator's grant stays read-only. Both the sidecar and JsonStore's
// backup contain only authenticated ciphertext bound to this exact grant.
function seal(source, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', source.key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { revision: source.revision, payload: Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64') };
}
function unseal(source, state) {
  if (state.revision !== source.revision) return source.initial;
  const bytes = Buffer.from(state.payload, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', source.key, bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8'));
}

export function defaultOpenApiFile(env) {
  const home = env === process.env ? homedir() : env.USERPROFILE || env.HOME;
  return home && join(home, '.doufeng', 'douyin-openapi.json');
}

export class DouyinOpenApiAuth {
  #path;
  #runtimeDir;
  #fetch;
  #now;
  #checkWindowsFile;
  #pending = new Map();
  constructor({ runtimeDir, env = process.env, fetchImpl = globalThis.fetch, now = Date.now, checkWindowsFile = privateWindowsFile } = {}) {
    this.#path = env.DOUFENG_DOUYIN_OPENAPI_FILE || defaultOpenApiFile(env);
    this.#runtimeDir = runtimeDir;
    this.#fetch = fetchImpl;
    this.#now = now;
    this.#checkWindowsFile = checkWindowsFile;
  }
  async #source() {
    const { file, raw } = await protectedSource(this.#path, this.#runtimeDir, this.#checkWindowsFile);
    const { account_id: accountId, client_key: clientKey, open_id: openId, issued_at: issued, data } = JSON.parse(raw);
    if (typeof accountId !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(accountId) || accountId === '0' ||
        !validId(clientKey) || !validId(openId)) throw new AuthError('请核对开放平台应用、OpenID 和绑定抖音号。');
    const at = Date.parse(issued);
    if (typeof issued !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(issued) ||
        !Number.isFinite(at) || at > this.#now() || expiry(Date.parse(issued.slice(0,10))).slice(0,10) !== issued.slice(0,10)) {
      throw new AuthError('请核对包含时区的开放平台授权时间。');
    }
    const accountKey = hash(JSON.stringify(['douyin-openapi-v1', clientKey, openId, accountId])).toString('hex');
    return { accountKey, accountId, clientKey, openId, initial: grant(data, openId, at),
      key: hash('doufeng-oauth-key\0' + raw), revision: hash('doufeng-oauth-source\0' + raw).toString('hex'),
      store: new JsonStore(file + '.refresh', {}) };
  }
  async #request(source, current) {
    if (!current.refreshToken || current.refreshUntil <= this.#now()) throw expired();
    const at = this.#now();
    let body;
    try {
      const result = await this.#fetch(refreshUrl, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_key: source.clientKey, grant_type: 'refresh_token', refresh_token: current.refreshToken })
      });
      if (!result.ok) throw new Error();
      body = await result.json();
    } catch { throw new AuthError('开放平台授权刷新暂不可用，请稍后核对。', 'OPENAPI_REFRESH_FAILED'); }
    if (body?.data?.error_code === 10010) throw expired();
    if (body?.data?.error_code !== 0 || body.message && body.message !== 'success') {
      throw new AuthError('开放平台未接受刷新，请核对用户授权。', 'OPENAPI_REFRESH_FAILED');
    }
    const next = grant(body.data, source.openId, at, current);
    if (next.until <= this.#now() + margin) throw expired();
    return next;
  }
  async #refresh(source) {
    // Re-read under the cross-process lock, then check the operator has not
    // swapped files while the HTTPS request was in flight.
    const { result } = await source.store.update(async state => {
      if ((await this.#source()).revision !== source.revision) throw mismatch();
      const current = unseal(source, state);
      if (current.until > this.#now() + margin) return current;
      const next = await this.#request(source, current);
      if ((await this.#source()).revision !== source.revision) throw mismatch();
      Object.assign(state, seal(source, next));
      return next;
    });
    return result;
  }
  async status() {
    try {
      const source = await this.#source();
      const current = unseal(source, (await source.store.read()).value);
      const needsRefresh = current.until <= this.#now() + margin;
      const ready = !needsRefresh || current.refreshUntil > this.#now();
      return { ready, accountId: source.accountId, accountKey: source.accountKey, needsRefresh, canQuery: ready && current.canQuery === true,
        expiresAt: expiry(current.until), refreshExpiresAt: expiry(current.refreshUntil),
        message: !ready ? expired().message : needsRefresh ? '已配置开放平台授权，执行前将刷新。' : '已配置开放平台用户授权。' };
    } catch (error) {
      return { ready: false, accountId: '', accountKey: '', expiresAt: '', canQuery: false, message: safeError(error).message };
    }
  }
  async credentials(expectedAccountKey) {
    try {
      const source = await this.#source();
      if (expectedAccountKey !== source.accountKey) throw mismatch();
      let current = unseal(source, (await source.store.read()).value);
      if (current.until <= this.#now() + margin) {
        if (!current.refreshToken || current.refreshUntil <= this.#now()) throw expired();
        if (!this.#pending.has(source.revision)) {
          this.#pending.set(source.revision, this.#refresh(source).finally(() => this.#pending.delete(source.revision)));
        }
        current = await this.#pending.get(source.revision);
      }
      if ((await this.#source()).revision !== source.revision) throw mismatch();
      if (current.until <= this.#now() + margin) throw expired();
      return { accessToken: current.accessToken, openId: source.openId, accountKey: source.accountKey, accountId: source.accountId,
        canQuery: current.canQuery === true };
    } catch (error) { throw safeError(error); }
  }
}
