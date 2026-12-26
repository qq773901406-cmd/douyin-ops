import { lstat, mkdir, open, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const blocked = message => Object.assign(new Error(message), { status: 409 });
const validPid = pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff;
const missingOk = error => { if (error.code !== 'ENOENT') throw error; };
const occupied = () => blocked('另一进程正在恢复执行锁，请稍后重试。');
const opaque = () => blocked('恢复锁身份不明，请检查原文件，未接管执行。');

// Rename an already populated directory into place. The OS cannot replace
// another non-empty directory. Even on a sudden exit the visible gate has
// an identifiable owner, and concurrent starters cannot all back off.
async function removeMarker(directory, name) {
  if (name) await unlink(join(directory, name)).catch(missingOk);
  try { await rmdir(directory); }
  catch (error) {
    if (['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) return;
    // Windows can report EPERM for an already reoccupied directory.
    if (error.code === 'EPERM' && (await readdir(directory).catch(missingOk))?.length) return;
    throw error;
  }
}

async function claimOwner(directory, pidAlive) {
  const name = process.pid + '-' + randomUUID();
  const staging = dirname(directory) + '.' + name + '.tmp';
  await mkdir(staging);
  let entered = false;
  try {
    const marker = await open(join(staging, name), 'wx');
    await marker.close();
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await rename(staging, directory);
        entered = true;
        return () => removeMarker(directory, name);
      } catch (error) {
        if (error.code === 'ENOENT') throw occupied();
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'ENOTDIR'].includes(error.code)) throw error;
      }
      const stat = await lstat(directory).catch(missingOk);
      if (!stat) continue;
      if (!stat.isDirectory()) throw opaque();
      const entries = await readdir(directory, { withFileTypes: true }).catch(missingOk);
      if (!entries) continue;
      if (entries.length === 0) { await removeMarker(directory); continue; }
      if (entries.length !== 1 || !entries[0].isFile()) throw opaque();
      const match = /^(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.exec(entries[0].name);
      const pid = Number(match?.[1]);
      if (!validPid(pid)) throw opaque();
      if (pid === process.pid || pidAlive(pid) !== false) throw occupied();
      // The old name is unique. A second reclaimer cannot remove the next
      // owner's marker, and rmdir cannot remove a non-empty directory.
      await removeMarker(directory, entries[0].name);
    }
    throw occupied();
  } finally { if (!entered) await removeMarker(staging, name); }
}

export async function recoveryGate(directory, pidAlive) {
  // On Windows, rename(directory, oldFile) can replace a legacy lock
  // file. Reserve the outer name with mkdir and only rename inside it.
  try { await mkdir(directory); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const previous = await lstat(directory).catch(missingOk);
    if (!previous) throw occupied();
    if (!previous.isDirectory()) throw opaque();
  }
  const path = join(directory, 'owner');
  const existing = await lstat(path).catch(missingOk);
  if (existing && !existing.isDirectory()) throw opaque();
  const release = await claimOwner(path, pidAlive);
  return async () => {
    await release();
    await removeMarker(directory);
  };
}
