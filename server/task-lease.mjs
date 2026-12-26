import { lstat, readFile, unlink } from 'node:fs/promises';
import { createOwnerFile } from '../workbuddy/connector/lib/owner-file.mjs';
import { recoveryGate } from '../workbuddy/connector/lib/recovery-gate.mjs';
import { storeLockAvailable } from '../workbuddy/connector/lib/store-lock.mjs';

const blocked = message => Object.assign(new Error(message), { status: 409 });
const validPid = pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff;
const missingOk = error => { if (error.code !== 'ENOENT') throw error; };
const opaque = () => blocked('任务恢复锁身份不明，请检查原文件，未接管执行。');

async function readOwner(path) {
  try {
    const meta = await lstat(path);
    if (!meta.isFile() || !meta.size || meta.size > 4096) throw opaque();
    const owner = JSON.parse(await readFile(path, 'utf8'));
    if (!validPid(owner?.pid)) throw opaque();
    return owner;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw blocked('任务锁无法读取或身份不明，请保留证据并检查，未接管执行。');
  }
}

export async function releaseTaskLease(path, owner) {
  const saved = await readOwner(path);
  if (saved?.owner === owner && saved.pid === process.pid) await unlink(path).catch(missingOk);
}

export async function verifyTaskLease(path, owner) {
  const saved = await readOwner(path);
  if (!saved || saved.owner !== owner || saved.pid !== process.pid)
    throw blocked('任务执行权已变化，停止执行。');
}

export async function acquireTaskLease({ path, storePath, owner, pidAlive, acquiredAt }) {
  const releaseGate = await recoveryGate(path + '.recovery', pidAlive);
  let acquired = false;
  try {
    try {
      const previous = await readOwner(path);
      if (previous) {
        if (typeof previous.owner !== 'string' || !previous.owner.trim()) throw opaque();
        if (previous.pid === process.pid || pidAlive(previous.pid) !== false) throw blocked('任务执行器已由存活进程持有，未启动第二个实例。');
        await unlink(path);
      }
      await createOwnerFile(path, { pid: process.pid, owner, acquiredAt });
      acquired = true;
      if (!await storeLockAvailable(storePath + '.lock', pidAlive)) throw blocked('任务账本仍被其他进程锁定或写锁身份不明。');
    } finally { await releaseGate(); }
  } catch (error) {
    if (acquired) await releaseTaskLease(path, owner);
    throw error;
  }
}
