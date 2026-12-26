import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isInside } from '../lib/fs-utils.mjs';

const slash = name => name.split(sep).join('/');
const temporary = path => /(?:\.(?:lock|lease)(?:\.recovery)?|\.tmp)$/i.test(path)
  || /^(?:uploads\/|distribution\/[^/]+\/manifest\.json\.)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.part$/i.test(path);
const changed = () => new Error('文件在读取期间有变化，或实际位置与清单路径不符。');
const signature = info => ({
  size: Number(info.size), mtimeMs: Number(info.mtimeMs), ctimeMs: Number(info.ctimeMs), ino: Number(info.ino),
  stamp: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':'),
});
export const sameFile = (first, last) => Boolean(first?.stamp && first.stamp === last?.stamp);
export const localPath = path => typeof path === 'string' && isAbsolute(path) && !/^(?:[\\/]{2})|\0/.test(path)
  && (process.platform !== 'win32' || /^[a-z]:[\\/][^:]*$/i.test(path));
export const validEntry = path => typeof path === 'string' && !/[\\:\0]/.test(path)
  && path.split('/').every(part => part !== '' && part !== '.' && part !== '..');

// Callers use canonical roots. Check the actual location again at the point of
// use, including existing parent directories and Windows junctions.
export async function checkDirectory(path) {
  if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path))) throw changed();
}

export async function prepareParent(root, path) {
  if (!isInside(root, path)) throw changed();
  let current = root;
  await checkDirectory(current);
  for (const part of relative(root, dirname(path)).split(sep).filter(Boolean)) {
    current = join(current, part);
    try { await mkdir(current); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    await checkDirectory(current);
  }
}

async function inspect(path, singleLink) {
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || (singleLink && info.nlink !== 1n) || relative(path, await realpath(path))) throw changed();
  return signature(info);
}

// A bounded positional read cannot chase a growing file. Hash the very bytes
// written to the copy. Reuse one block for the whole tree, including rechecks.
export async function readAndHash(path, buffer, signal, { target, singleLink, onChunk } = {}) {
  signal?.throwIfAborted();
  const before = await inspect(path, singleLink);
  const source = await open(path, 'r');
  let output;
  try {
    if (!sameFile(before, signature(await source.stat({ bigint: true })))) throw changed();
    if (target) {
      await checkDirectory(dirname(target));
      output = await open(target, 'wx');
      const created = await inspect(target, true);
      if (!sameFile(created, signature(await output.stat({ bigint: true })))) throw changed();
    }
    const digest = createHash('sha256');
    let offset = 0;
    while (offset < before.size) {
      signal?.throwIfAborted();
      const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, before.size - offset), offset);
      if (!bytesRead) throw changed();
      digest.update(buffer.subarray(0, bytesRead));
      if (output) {
        let written = 0;
        while (written < bytesRead) {
          signal?.throwIfAborted();
          const { bytesWritten } = await output.write(buffer, written, bytesRead - written, offset + written);
          if (!bytesWritten) throw new Error('备份副本写入不完整。');
          written += bytesWritten;
        }
      }
      offset += bytesRead;
      if (onChunk) await onChunk(bytesRead);
    }
    signal?.throwIfAborted();
    if (output) await output.sync();
    if (!sameFile(before, signature(await source.stat({ bigint: true }))) || !sameFile(before, await inspect(path, singleLink))) throw changed();
    return { info: before, digest: digest.digest('hex') };
  } finally {
    try { await source.close(); }
    finally { await output?.close(); }
  }
}

export async function inventory(root, signal, { source = false } = {}) {
  const files = [], excluded = [], issues = [];
  async function walk(directory) {
    signal?.throwIfAborted();
    let entries;
    try {
      await checkDirectory(directory);
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      issues.push({ path: slash(relative(root, directory)), message: '无法列出目录，可能已移动或经过链接。' });
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      signal?.throwIfAborted();
      const path = join(directory, entry.name), name = slash(relative(root, path));
      if (!validEntry(name) || !isInside(root, resolve(path))) {
        issues.push({ path: name, message: '无法安全还原此文件名，未复制。' });
        continue;
      }
      if (source && temporary(name) && !entry.isDirectory() && !entry.isSymbolicLink()) {
        excluded.push({ path: name, reason: '瞬态锁、租约或临时写入文件' }); continue;
      }
      try {
        const info = await lstat(path, { bigint: true });
        if (info.isSymbolicLink()) issues.push({ path: name, message: '符号链接未跟随，避免读取目录之外的数据。' });
        else if (info.isDirectory()) await walk(path);
        else if (info.isFile() && (source || info.nlink === 1n)) files.push({ path: name, ...signature(info) });
        else issues.push({ path: name, message: '特殊文件或额外硬链接未通过检查。' });
      } catch (error) {
        signal?.throwIfAborted();
        issues.push({ path: name, message: '读取文件信息失败。' });
      }
    }
  }
  await walk(root);
  return { files, excluded, issues };
}

export function changes(first, last) {
  const before = new Map(first.map(entry => [entry.path, entry]));
  const after = new Map(last.map(entry => [entry.path, entry]));
  const result = [];
  for (const [path, entry] of before) {
    if (!sameFile(entry, after.get(path))) result.push({ path, change: after.has(path) ? 'modified' : 'removed' });
  }
  for (const path of after.keys()) if (!before.has(path)) result.push({ path, change: 'added' });
  return result;
}
