import { lstat, realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { hashFile, isInside } from './fs-utils.mjs';

// Creation may establish the first digest. Upload and submission must instead
// supply the previously approved digest and can never adopt another one.
export async function capturePublicationFile(directory, file, message) {
  return inspectFile(directory, file, undefined, message);
}

export async function verifyPublicationFile(directory, file, expected, message) {
  if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected))
    throw Object.assign(new Error(message), { status: 409 });
  return (await inspectFile(directory, file, expected, message)).confirm;
}

async function inspectFile(directory, file, expected, message) {
  const changed = () => Object.assign(new Error(message), { status: 409 });
  if (typeof file !== 'string' || !isAbsolute(file) || !isInside(directory, file)) throw changed();
  try {
    const [root, path, entry] = await Promise.all([realpath(directory), realpath(file), lstat(file)]);
    if (!entry.isFile() || !entry.size || !isInside(root, path)) throw changed();
    const before = await stat(path, { bigint: true });
    if (!before.isFile() || before.size < 1n) throw changed();
    const sha256 = await hashFile(path);
    if (expected !== undefined && sha256 !== expected) throw changed();
    // Callers can wait on several stores after hashing. Recheck the exact file
    // under the intent write lock without hashing a large video under that lock.
    const confirm = async () => {
      const [currentRoot, actual, after] = await Promise.all([realpath(directory), realpath(file), lstat(file, { bigint: true })])
        .catch(error => { if (['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP'].includes(error.code)) throw changed(); throw error; });
      if (currentRoot !== root || actual !== path || !after.isFile() ||
          ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(field => before[field] !== after[field])) throw changed();
    };
    await confirm();
    return { sha256, confirm };
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP'].includes(error.code)) throw changed();
    throw error;
  }
}
