import { readFile, mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { BackupStore } from './backup-store.mjs';
import { acquireStoreLock } from './store-lock.mjs';
import { decodeBytes, digestBytes, parseDocument, snapshotBytes } from './snapshot-file.mjs';

// A polling reader in this process can reopen the destination during every
// Windows rename retry. Queue only the file-handle operations, across store
// instances. Never hold the queue during validation, change callbacks or fsync.
const fileAccess = new Map();
async function withFileAccess(path, operation, platform = process.platform) {
  if (platform !== 'win32') return operation();
  const key = resolve(path).toLowerCase();
  const previous = fileAccess.get(key);
  let release;
  const done = new Promise(resolveDone => { release = resolveDone; });
  fileAccess.set(key, done);
  if (previous) await previous;
  try { return await operation(); }
  finally {
    if (fileAccess.get(key) === done) fileAccess.delete(key);
    release();
  }
}

const writerQueues = new Map();
const writeContext = new AsyncLocalStorage();

// Local writers wait for a FIFO handoff rather than racing each other to
// create the same file every 60 ms. Other processes use an exclusive owner file.
async function withWriteTurn(path, operation) {
  const absolute = resolve(path), key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  const parents = writeContext.getStore() || [];
  if (parents.some(owner => owner.key === key && owner.active))
    throw Object.assign(new Error('同一写入回调不能再次修改当前文件。'), { status: 409 });
  const deadline = performance.now() + 5000;
  const queue = writerQueues.get(key) || new Set();
  if (!writerQueues.has(key)) writerQueues.set(key, queue);
  else await new Promise((grant, reject) => {
    const next = () => { clearTimeout(timer); grant(); };
    const timer = setTimeout(() => {
      queue.delete(next);
      reject(Object.assign(new Error('当前文件仍有写入任务，请稍后重试。'), { status: 503 }));
    }, 5000);
    queue.add(next);
  });
  const owner = { key, active: true };
  try { return await writeContext.run([...parents, owner], operation, deadline); }
  finally {
    owner.active = false;
    const next = queue.values().next().value;
    if (next) { queue.delete(next); next(); }
    else writerQueues.delete(key);
  }
}

// Windows may briefly deny replacing an existing file while another reader or
// scanner holds it open. Retry only the rename of the already flushed temp file;
// the caller keeps its write lock and its business callback is never replayed.
export async function renameWithRetry(source, destination, { renameFile = rename, wait = delay, platform = process.platform, beforeRename } = {}) {
  return withFileAccess(destination, async () => {
    for (let attempt = 0; ; attempt++) {
      if (beforeRename) await beforeRename();
      try { return await renameFile(source, destination); }
      catch (error) {
        if (platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 7) throw error;
        await wait(Math.min(10 * 2 ** attempt, 160));
      }
    }
  }, platform);
}

// HTTP and stdio processes share this lock; the JSON format stays readable by hand.
export class JsonStore {
  constructor(path, fallback, validate = value => value, { snapshots = false } = {}) {
    this.path = path;
    this.fallback = fallback;
    this.validate = validate;
    this.backups = snapshots ? new BackupStore(join(dirname(path), 'backups')) : null;
  }

  async read() {
    let raw;
    try { raw = await withFileAccess(this.path, () => readFile(this.path, this.backups ? undefined : 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return { value: structuredClone(this.fallback), revision: 'missing', raw: null };
      throw error;
    }
    try {
      if (this.backups) raw=decodeBytes(raw);
      return { value: this.validate(parseDocument(raw)), revision: createHash('sha256').update(raw).digest('hex'), raw };
    } catch (error) {
      const details=this.backups ? {code:error.code==='WORKSPACE_NEWER' ? error.code : 'WORKSPACE_INVALID'} : {};
      throw Object.assign(new Error(`无法读取 ${this.path}：${error.message} 请检查原文件或 .bak 备份，原数据未覆盖。`), { status: 500,...details });
    }
  }

  // A lock-only caller may coordinate a second file with the same writer
  // lock. It must not initialize a missing ledger or reformat legacy JSON.
  async update(change, expectedRevision, { lockOnly = false } = {}) {
    return withWriteTurn(this.path, deadline => this.#transaction(async current => {
      const value = structuredClone(current);
      const result = await change(value);
      return { value, result };
    }, expectedRevision, deadline, lockOnly));
  }

  // .bak retains the exact original bytes, including legacy formatting.
  async previousSnapshot(revision) {
    if (!this.backups || typeof revision!=='string' || !/^[a-f0-9]{64}$/.test(revision)) return null;
    const path = this.path+'.bak';
    try {
      const snapshot = await withFileAccess(path,()=>snapshotBytes(path));
      if (snapshot.revision===revision) return this.validate(parseDocument(snapshot.raw));
    } catch (error) { if (error.code!=='ENOENT') throw error; }
    return this.backups.stateAt(revision);
  }

  async invalidSnapshot(expected) {
    if (!this.backups) throw new Error('只有工作区支持检查损坏文件。');
    const stale=()=>Object.assign(new Error('工作区已恢复、移走或发生变化，请载入最新数据。'),{status:409});
    let snapshot;
    try { snapshot=await snapshotBytes(this.path); }
    catch(error) { if (error.code==='ENOENT') throw stale(); throw error; }
    if (expected!==undefined && expected!==snapshot.revision) throw stale();
    try { this.validate(parseDocument(snapshot.raw)); }
    catch(error) {
      if (error.code==='WORKSPACE_NEWER') throw Object.assign(new Error('请先升级工作台。'),{status:409});
      return snapshot;
    }
    throw stale();
  }

  async repairInvalid(expected,readReplacement,checkOriginal) {
    if (!this.backups || typeof expected!=='string' || !/^[a-f0-9]{64}$/u.test(expected))
      throw Object.assign(new Error('恢复前需要核对原文件版本。'),{status:428});
    return withWriteTurn(this.path,async deadline=>{
      const release=await acquireStoreLock(this.path+'.lock',deadline);
      try {
        const before=await this.invalidSnapshot(expected);
        checkOriginal?.(before.info);
        const raw=JSON.stringify(this.validate(await readReplacement()),null,2);
        await release.verify();
        // Never rotate a corrupt primary into the known-good .bak. Save it
        // separately and verify the bytes on disk before replacing anything.
        const suffix='.invalid-'+Date.now()+'-'+randomUUID()+'.bin';
        const path=this.path+suffix;
        const copy=await open(path,'wx',0o600);
        try { await copy.writeFile(before.raw); await copy.sync(); }
        finally { await copy.close(); }
        const saved=await snapshotBytes(path);
        if (saved.revision!==expected) throw new Error('损坏文件的副本未通过校验，原文件未替换。');
        await this.atomicWrite(this.path,raw,async()=>{
          // renameWithRetry already owns the in-process reader slot. Use
          // the independent snapshot reader, never queue another read().
          if (JSON.stringify(this.validate(await readReplacement()),null,2)!==raw)
            throw Object.assign(new Error('备份内容已更改，请重新选择。'),{status:409});
          const current=await this.invalidSnapshot(expected);
          if (current.info.stamp!==before.info.stamp || (await snapshotBytes(path)).revision!==expected)
            throw Object.assign(new Error('原文件或留档在恢复期间变化，请重新检查。'),{status:409});
          await release.verify();
        });
        return {value:JSON.parse(raw),revision:digestBytes(raw),suffix};
      } finally { await release(); }
    });
  }

  async replace(value, expectedRevision, { check }={}) {
    // Snapshot the complete value before waiting for the writer slot. In
    // particular deleting array keys cannot shrink the old array length.
    const replacement = structuredClone(this.validate(value));
    return withWriteTurn(this.path, deadline =>
      this.#transaction(async current => {
        if (check) await check(current,replacement);
        return { value: replacement };
      },expectedRevision,deadline));
  }

  async #transaction(change, expectedRevision, deadline, lockOnly = false) {
    await mkdir(dirname(this.path), { recursive: true });
    const release = await acquireStoreLock(`${this.path}.lock`, deadline);
    try {
      const current = await this.read();
      if (expectedRevision !== undefined && expectedRevision !== current.revision) {
        throw Object.assign(new Error('工作区已被其他页面或 WorkBuddy 更新。请先导出本页备份，再载入最新数据。'), { status: 409 });
      }
      const next = await change(current.value);
      if (lockOnly) {
        await release.verify();
        return { value: current.value, revision: current.revision, result: next.result };
      }
      const value = this.validate(next.value), result = next.result;
      const raw = JSON.stringify(value, null, 2);
      await release.verify();
      if (raw === current.raw) return { value, revision: current.revision, result };
      if (current.raw !== null && this.backups) await this.backups.create(current.value, 'auto', '修改前自动快照');
      if (current.raw !== null) await this.atomicWrite(`${this.path}.bak`, current.raw, release.verify);
      await this.atomicWrite(this.path, raw, release.verify);
      return { value, revision: createHash('sha256').update(raw).digest('hex'), result };
    } finally { await release(); }
  }

  async atomicWrite(path, raw, beforeRename) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    let file;
    try {
      file = await open(temporary, 'wx');
      await file.writeFile(raw, 'utf8');
      await file.sync();
      await file.close(); file = null;
      await renameWithRetry(temporary, path, { beforeRename });
    } finally {
      if (file) await file.close();
      await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
}
