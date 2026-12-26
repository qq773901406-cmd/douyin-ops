import { basename } from 'node:path';
import { checkedImport, maxBackupBytes } from '../shared/workspace-backup.mjs';
import { parseDocument, digestBytes, snapshotBytes } from '../workbuddy/connector/lib/snapshot-file.mjs';

const fail=(message,status=409)=>Object.assign(new Error(message),{status,repair:true});
const hash=s=>typeof s==='string' && /^[a-f0-9]{64}$/u.test(s);
const changed=()=>fail('原文件或备份已变化，请关闭并重新核对。');

// This API is separate from restore. A normal PUT or an older client cannot
// overwrite an unreadable workspace. No path or replacement write on a GET.
async function diskSource(store,id) {
  if (typeof id!=='string') throw fail('请选择备份。',400);
  const path=id==='previous' ? store.path+'.bak' : store.backups.path(id);
  try {
    const {raw,revision,info}=await snapshotBytes(path,maxBackupBytes);
    const data=parseDocument(raw), state=checkedImport(data);
    if (id!=='previous' && (data.format!=='doufeng-workspace' || data.kind!==id.split('-')[0]))
      throw fail('备份类型与文件不匹配，请选择其他副本。');
    return {state,backupRevision:revision,createdAt:id==='previous'?info.mtime:data.createdAt,bytes:info.bytes};
  } catch (error) {
    if (error.repair) throw error;
    if (error.status===413) throw fail('备份大小超出导入范围，请保留文件。',413);
    throw fail('这份备份不可用，请选择其他副本。');
  }
}

export async function repairList(store) {
  const {revision,info}=await store.invalidSnapshot();
  const candidates=[];
  try {
    const prior=await diskSource(store,'previous');
    candidates.push({id:'previous',kind:'previous',label:'上次写入前的副本',createdAt:prior.createdAt,
      bytes:prior.bytes,available:true});
  } catch {
    candidates.push({id:'previous',kind:'previous',label:'上次写入前的副本缺失或无法读取',available:false});
  }
  let issue;
  try { candidates.push(...await store.backups.list()); }
  catch { issue='暂时无法列出历史备份。可以检查本机副本或选择已有的 JSON 文件。'; }
  return {revision,stamp:digestBytes(info.stamp),bytes:info.bytes,modifiedAt:info.mtime,candidates,issue};
}

async function current(store,revision,stamp) {
  if (!hash(revision) || !hash(stamp)) throw fail('请先核对损坏文件的版本。',428);
  const {info}=await store.invalidSnapshot(revision);
  if (digestBytes(info.stamp)!==stamp) throw changed();
}
export async function previewRepair(store,revision,stamp,id) {
  await current(store,revision,stamp);
  return diskSource(store,id);
}

export async function repairWorkspace(store,revision,body) {
  const {id,stamp,confirmed,backupRevision,state}=body;
  if (confirmed!==true || typeof id!=='string' ||
      Object.keys(body).some(k=>!['id','stamp','confirmed','state','backupRevision'].includes(k)))
    throw fail('请先预览并确认要恢复的副本。',400);
  const incoming=id==='local';
  if (incoming ? !state || Object.hasOwn(body,'backupRevision') : Object.hasOwn(body,'state') || !hash(backupRevision))
    throw fail('请只指定一份已预览的备份。',400);
  await current(store,revision,stamp);
  async function source() {
    if (incoming) {
      try { return checkedImport(state); }
      catch (error) { throw fail('工作区副本无效或超过 8 MB，请核对原文件。',error.status || 400); }
    }
    const backup=await diskSource(store,id);
    if (backupRevision!==backup.backupRevision) throw changed();
    return backup.state;
  }
  const result=await store.repairInvalid(revision,source,info=>{
    if (digestBytes(info.stamp)!==stamp) throw changed();
  });
  return {state:result.value,revision:result.revision,retained:basename(store.path)+result.suffix};
}

export async function handleRepair(store,req,url,bodyJson) {
  if (req.headers['sec-fetch-site']!=='same-origin' || req.headers['x-doufeng-repair']!=='1' ||
      req.method==='POST' && !req.headers.origin)
    throw fail('请从本机工作台预览恢复选项。',403);
  const revision=req.headers['if-match'];
  try {
    if (req.method==='GET') {
      if (!url.search) return await repairList(store);
      if (url.searchParams.size===1 && url.searchParams.has('id'))
        return await previewRepair(store,revision,req.headers['x-doufeng-stamp'],url.searchParams.get('id'));
    } else if (req.method==='POST' && !url.search && /^application\/json(?:;|$)/i.test(req.headers['content-type']||'')) {
      return await repairWorkspace(store,revision,await bodyJson(req,maxBackupBytes));
    }
    throw fail('恢复请求无效。',400);
  } catch(error) {
    if (error.repair) throw error;
    if (error.status===409) throw fail('原文件、写锁或备份发生变化，请载入最新数据再核对。');
    if (error.status===503) throw fail('仍有其他进程在写入，请稍后重新检查。',503);
    if (['ENOSPC','EDQUOT'].includes(error.code)) throw fail('本机空间不足，无法安全保存原文件副本。',507);
    if (error.status===400 || error.status===413) throw fail('备份编号、数据或大小不符合要求。',error.status);
    throw fail('暂时无法检查或写入本机工作区，请保留现有文件并核对目录权限。',500);
  }
}
