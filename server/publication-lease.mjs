import { lstat, mkdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createOwnerFile } from '../workbuddy/connector/lib/owner-file.mjs';

const blocked = () => Object.assign(new Error('发布执行锁无法识别。请先核对原进程，保留执行锁。'), { status: 503, code: 'PUBLICATION_LOCK_INVALID' });
const held = () => Object.assign(new Error('另一个发布进程正在处理发布或回采，请等它结束后再试。'), { status: 503, code: 'PUBLICATION_BUSY' });
const missingOk = error => { if (error.code !== 'ENOENT') throw error; };

async function readPublisher(path) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || !info.size || info.size > 4096) throw blocked();
    const saved = JSON.parse(await readFile(path, 'utf8'));
    if (!Number.isSafeInteger(saved?.pid) || saved.pid < 1 || saved.pid > 0x7fffffff) throw blocked();
    return saved;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw blocked();
  }
}

function exited(pid) {
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) {
    if (error.code === 'ESRCH') return true;
    throw blocked();
  }
}

// A failed window cleanup must leave the submission receipt intact and
// must not strand a live process lock. The next window still has its own guard.
export async function releasePublicationResources(release, windowReservation) {
  try { await windowReservation?.(); }
  finally { await release?.(); }
}

// A second running scheduler may have observed the claim before the owning
// process exited. This passive check can only defer recovery. Acquisition
// under the queue lock is still required before changing any task.
export async function livePublicationOwner(directory) {
  const owner = await readPublisher(join(directory, 'runner.lock'));
  return !!owner && !exited(owner.pid);
}

export async function acquirePublicationLease(directory, store) {
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'runner.lock'), owner = randomUUID();
  const owns = saved => saved?.owner === owner && saved.pid === process.pid;
  let closing;
  const release = () => closing ??= (async () => {
    if (owns(await readPublisher(path))) await unlink(path).catch(missingOk);
  })();
  release.verify = async () => {
    if (closing || !owns(await readPublisher(path)))
      throw Object.assign(new Error('发布执行权已变化，已停止当前操作。'), { status: 409 });
  };
  // The queue write lock serializes recovery with other servers and with
  // read-only maintenance. Old installations recorded just the PID and time.
  let attempted = false;
  try {
    await store.update(async () => {
      const previous = await readPublisher(path);
      if (previous) {
        if (!exited(previous.pid)) throw held();
        await unlink(path);
      }
      attempted = true;
      await createOwnerFile(path, { pid: process.pid, owner, at: new Date().toISOString() });
    }, undefined, { lockOnly: true });
    await release.verify();
    return release;
  } catch (error) {
    if (attempted) await release();
    throw error;
  }
}
