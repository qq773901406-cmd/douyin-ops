import { lstat, mkdir, readdir, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { inspectSnapshot, parseDocument, snapshotBytes } from './snapshot-file.mjs';
import { normalizeState, collections } from './workspace-model.mjs';

const validId = /^(auto|manual|restore)-\d{13}-[a-f0-9-]{36}\.json$/;
export class BackupStore {
  constructor(directory) { this.directory = directory; this.summaries = new Map(); }
  path(id) {
    if (typeof id!=='string' || !validId.test(id)) throw Object.assign(new Error('备份编号无效。'), { status: 400 });
    return join(this.directory, id);
  }
  async checkDirectory() {
    let info;
    try { info=await lstat(this.directory); }
    catch(error) { if (error.code==='ENOENT') return false; throw error; }
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('备份目录的位置异常，原文件保留。');
    return true;
  }
  async create(state, kind = 'manual', label = '') {
    if (!['auto', 'manual', 'restore'].includes(kind)) throw new Error('备份类型无效。');
    const valid = normalizeState(state);
    if (!await this.checkDirectory()) {
      await mkdir(this.directory, { recursive: true });
      if (!await this.checkDirectory()) throw new Error('备份目录不可用，原文件保留。');
    }
    const id = `${kind}-${Date.now()}-${randomUUID()}.json`;
    const temporary = this.path(id) + '.tmp';
    const data = { format: 'doufeng-workspace', version: 1, createdAt: new Date().toISOString(), kind, label: String(label).slice(0, 100), state: valid };
    let file;
    try {
      file = await open(temporary, 'wx'); await file.writeFile(JSON.stringify(data, null, 2)); await file.sync();
      await file.close(); file = null; await rename(temporary, this.path(id));
    } finally { if (file) await file.close(); await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
    if (kind === 'auto') {
      const previous = (await readdir(this.directory)).filter(name => validId.test(name) && name.startsWith('auto-')).sort().reverse().slice(30);
      for (const name of previous) await unlink(this.path(name)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    return { id, createdAt: data.createdAt, kind, label: data.label };
  }
  async read(id) {
    return (await this.snapshot(id)).backup;
  }
  async snapshot(id,info) {
    const path = this.path(id);
    let snapshot,data;
    try {
      snapshot=await snapshotBytes(path,undefined,info);
      data=parseDocument(snapshot.raw);
    }
    catch (error) { if (error.code === 'ENOENT') throw Object.assign(new Error('备份不存在。'), { status: 404 }); throw new Error('备份无法读取，请保留原文件并检查内容。'); }
    if (!data || data.format !== 'doufeng-workspace' || data.version !== 1 || data.kind!==id.split('-')[0]
        || !Array.isArray(data.state?.records) || !Array.isArray(data.state?.drafts))
      throw Object.assign(new Error('备份类型或内容与文件不匹配，已保留原文件。'),{status:400});
    return {backup:{...data,state:normalizeState(data.state)},backupRevision:snapshot.revision};
  }
  // Only automatically saved history belongs to this version chain. A
  // user-supplied ID, account or timestamp is never proof of a common base.
  async stateAt(revision) {
    if (typeof revision!=='string' || !/^[a-f0-9]{64}$/.test(revision)) return null;
    if (!await this.checkDirectory()) return null;
    let names;
    try { names=await readdir(this.directory); }
    catch (error) { if (error.code==='ENOENT') return null; throw error; }
    const automatic=names.filter(id=>validId.test(id) && id.startsWith('auto-')).sort().reverse().slice(0,30);
    for (const id of automatic) {
      let backup;
      try { backup=await this.read(id); } catch { continue; }
      if (backup.kind!=='auto') continue;
      const raw=JSON.stringify(backup.state,null,2);
      if (createHash('sha256').update(raw).digest('hex')===revision) return backup.state;
    }
    return null;
  }

  async list() {
    if (!await this.checkDirectory()) { this.summaries.clear(); return []; }
    let names;
    try { names = await readdir(this.directory); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const result = [], fresh=new Map();
    // Never cache file contents. Reuse only display metadata while the file's
    // identity, size, mtime and ctime still match. Preview/restore always read.
    for (const id of names.filter(name => validId.test(name)).sort().reverse()) {
      try {
        const info=await inspectSnapshot(this.path(id));
        let summary=this.summaries.get(id);
        if (!summary || summary.stamp!==info.stamp) {
          const {backup:data}=await this.snapshot(id,info);
          const counts=Object.fromEntries(collections.map(key=>[key,data.state[key].length]));
          const row={id,createdAt:data.createdAt,kind:data.kind,label:data.label,bytes:info.bytes,counts,
            account:data.state.account,trashed:data.state.trash.length,available:true};
          summary={stamp:info.stamp,row};
        }
        fresh.set(id,summary);
        result.push(structuredClone(summary.row));
      } catch { result.push({ id, kind:id.split('-')[0], available: false, label: '文件损坏或格式不兼容' }); }
    }
    this.summaries=fresh;
    return result.sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
  }
}
