import { lstat, readFile, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createOwnerFile } from './owner-file.mjs';
import { recoveryGate } from './recovery-gate.mjs';

const host = hostname();
const type = 'json-store-v1';
const livePid = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const busy = () => Object.assign(new Error('数据正在被其他进程写入或写锁身份不明。若持续出现，请先检查数据目录中的 .lock 文件。'), { status: 503 });
const lost = () => Object.assign(new Error('数据写锁已变化，未接管其他进程的写入。'), { status: 409 });
const transient = error => process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error.code);

// null means absent. Never treat an unreadable or partially written record,
// a symlink or an old lock with no machine identity as proof of an exit.
async function readLock(path) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size < 1 || info.size > 4096) return false;
    const lock = JSON.parse(await readFile(path, 'utf8'));
    if (lock?.type !== type || !host || lock.host !== host || !Number.isSafeInteger(lock.pid) || lock.pid < 1 ||
        lock.pid > 0x7fffffff || typeof lock.owner !== 'string' || !uuid.test(lock.owner) ||
        typeof lock.createdAt !== 'string' || !Number.isFinite(Date.parse(lock.createdAt))) return false;
    return lock;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    return false;
  }
}

// Only stale-lock removers need the gate. New writers use exclusive create,
// so none can enter between checking a dead owner under the gate and unlink.
// Both the task runner and ordinary writers use the same recovery path.
export async function storeLockAvailable(path, pidAlive = livePid) {
  const previous = await readLock(path);
  if (previous === null) return true;
  if (!previous || previous.pid === process.pid || resolve(path).startsWith('\\\\') || pidAlive(previous.pid) !== false) return false;
  let release;
  try { release = await recoveryGate(path + '.recovery', pidAlive); }
  catch (error) { if (error.status === 409) return false; throw error; }
  try {
    const current = await readLock(path);
    if (current === null) return true;
    if (!current || current.owner !== previous.owner || current.pid !== previous.pid || current.createdAt !== previous.createdAt ||
        pidAlive(current.pid) !== false) return false;
    await unlink(path);
    return true;
  } finally { await release(); }
}

export async function acquireStoreLock(path, deadline = performance.now() + 5000) {
  const owner = randomUUID();
  const record = { type, host, pid: process.pid, createdAt: new Date().toISOString(), owner };
  for (;;) {
    try { await createOwnerFile(path, record, { allowExclusiveWrite: true }); break; }
    catch (error) {
      if (error.code !== 'EEXIST' && !transient(error)) throw error;
      if (performance.now() >= deadline) throw busy();
      if (error.code !== 'EEXIST') { await delay(60); continue; }
      // Do not flush a new temporary file on every poll of a live writer.
      while (!await storeLockAvailable(path)) {
        if (performance.now() >= deadline) throw busy();
        await delay(60);
      }
    }
  }
  let closing;
  const check = async () => {
    const current = await readLock(path);
    if (!current || current.owner !== owner || current.pid !== process.pid) throw lost();
  };
  const release = () => closing ??= (async () => {
    for (let attempt = 0; ; attempt++) {
      await check();
      try { return await unlink(path); }
      catch (error) {
        if (!transient(error) || attempt >= 5) throw error;
        await delay(10 * 2 ** attempt);
      }
    }
  })();
  release.verify = async () => { if (closing) throw lost(); await check(); };
  return release;
}
