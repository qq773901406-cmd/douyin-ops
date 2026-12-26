import { lstat, mkdir, readFile, readdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { createOwnerFile } from '../workbuddy/connector/lib/owner-file.mjs';

const alive = pid => {
  if (!Number.isSafeInteger(pid) || pid < 1) return true;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
};
const unavailable = () => Object.assign(new Error('浏览器连接正在恢复，请稍后重新检查；当前操作未执行。'), { code: 'BROWSER_RECOVERING' });
const read = async path => {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size < 1 || info.size > 4096) throw unavailable();
    const value = JSON.parse(await readFile(path, 'utf8'));
    if (!Number.isSafeInteger(value?.pid) || value.pid < 1 || value.pid > 0x7fffffff ||
        typeof value.token !== 'string' || !value.token.trim() || value.token !== value.token.trim() ||
        (value.host !== undefined && value.host !== hostname())) throw unavailable();
    return value;
  }
  catch (error) { if (error.code === 'ENOENT') return null; throw unavailable(); }
};

async function createClaim(path) {
  const value = { pid: process.pid, host: hostname(), token: randomUUID(), at: new Date().toISOString() };
  await createOwnerFile(path, value);
  let closing;
  return () => closing ??= (async () => {
    const current = await read(path);
    if (sameOwner(value, current)) await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  })();
}

const sameOwner = (a, b) => a.token === b?.token && a.pid === b.pid && a.host === b.host && a.at === b.at;
const exited = (path, owner, pidAlive) => owner.pid !== process.pid && !resolve(path).startsWith('\\\\') &&
  pidAlive(owner.pid) === false;

async function removeIfExited(path, owner, pidAlive) {
  if (!exited(path, owner, pidAlive)) return false;
  const current = await read(path);
  if (!current) return true;
  if (!sameOwner(owner, current) || !exited(path, current, pidAlive)) return false;
  await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  return true;
}
// The maintenance marker and command claims use a two-sided handshake. A command
// registers before its second marker check; recovery registers before scanning
// claims. Thus neither can slip between the other's check and action.
export async function acquireBrowserActivity(dataDir) {
  const directory = join(dataDir, 'background-services', 'browser-activity');
  const maintenance = join(directory, 'maintenance.json');
  await mkdir(directory, { recursive: true });
  if (await read(maintenance)) throw unavailable();
  const release = await createClaim(join(directory, `${randomUUID()}.json`));
  try { if (await read(maintenance)) throw unavailable(); }
  catch (error) { await release(); throw error; }
  return release;
}

export async function acquireBrowserMaintenance(dataDir, { pidAlive = alive } = {}) {
  const directory = join(dataDir, 'background-services', 'browser-activity');
  const path = join(directory, 'maintenance.json');
  await mkdir(directory, { recursive: true });
  let release;
  try { release = await createClaim(path); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // Reclaim only an identified exited owner. Atomic rename is not a lock;
    // leave stale maintenance for the owning supervisor's startup cleanup.
    return { ok: false, reason: '浏览器恢复锁已存在，等待原恢复过程结束。' };
  }
  try {
    for (const name of await readdir(directory)) {
      if (name === 'maintenance.json' || !name.endsWith('.json')) continue;
      const file = join(directory, name);
      const claim = await read(file);
      if (!claim) continue;
      if (!await removeIfExited(file, claim, pidAlive)) {
        await release();
        return { ok: false, reason: '仍有浏览器命令执行中，恢复已延后。' };
      }
    }
    return { ok: true, release };
  } catch (error) { await release(); throw error; }
}

// Call only after acquiring the supervisor's OS-enforced singleton lock.
export async function clearExitedBrowserMaintenance(dataDir, { pidAlive = alive } = {}) {
  const path = join(dataDir, 'background-services', 'browser-activity', 'maintenance.json');
  const owner = await read(path);
  if (owner) await removeIfExited(path, owner, pidAlive);
}
