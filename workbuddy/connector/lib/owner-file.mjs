import { link, open, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

async function writeOwner(path, data) {
  const file = await open(path, 'wx');
  try { await file.writeFile(data); await file.sync(); }
  finally { await file.close(); }
}

// Publish a complete owner record without overwriting an existing lease.
// A process exiting before link() leaves no ambiguous empty lock at path.
export async function createOwnerFile(path, value, { allowExclusiveWrite = false } = {}) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  const data = JSON.stringify(value);
  const file = await open(temporary, 'wx');
  try {
    try { await file.writeFile(data); await file.sync(); }
    finally { await file.close(); }
    try { await link(temporary, path); }
    catch (error) {
      if (!allowExclusiveWrite || !['EXDEV', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM'].includes(error.code)) throw error;
      // Some removable media do not support hard links. Keep wx exclusivity
      // there. An interrupted partial record stays blocked for inspection.
      await writeOwner(path, data);
    }
  } finally {
    // A leftover temporary name must not make a successful link look like a
    // failed acquisition, leaving an active lock with nobody to release it.
    for (let attempt = 0; ; attempt++) {
      try { await unlink(temporary); break; }
      catch (error) {
        if (error.code === 'ENOENT') break;
        if (attempt >= 3) { console.warn('写锁临时文件清理失败', error.code); break; }
        await delay(10 * 2 ** attempt);
      }
    }
  }
}
