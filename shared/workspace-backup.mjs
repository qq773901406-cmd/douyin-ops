import { collections, normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';

export const maxWorkspaceBytes=8*1024*1024;
export const maxBackupBytes=16*1024*1024;
export const workspaceBytes=state=>new TextEncoder().encode(JSON.stringify(state)).length;
export const formatWorkspaceSize=size=>size<1024 ? size+' B' : size<1024*1024 ?
  (size/1024).toFixed(1)+' KB' : (size/1024/1024).toFixed(2)+' MB';

// Preserve interoperability with older plain-state exports and v1 backup
// envelopes. The write limit applies to the normalized state, not indentation.
export function checkedImport(input) {
  if (!input || typeof input!=='object' || Array.isArray(input)) throw new Error('请选择有效的工作区 JSON。');
  if (input.format && (input.format!=='doufeng-workspace' || input.version!==1))
    throw new Error('不支持这个备份版本。');
  const state=input.format ? input.state : input;
  if (!state || !Array.isArray(state.records) || !Array.isArray(state.drafts))
    throw new Error('文件不是有效的工作区备份。');
  const result=normalizeState(state);
  if (workspaceBytes(result)>maxWorkspaceBytes)
    throw Object.assign(new Error('工作区内容超过 8 MB，请保留原文件并减少单次导入的数据量。'),{status:413});
  return result;
}

export function parseBackup(text) {
  let data;
  try { data=JSON.parse(text.replace(/^\uFEFF/,'')); }
  catch { throw new Error('JSON 格式不完整，请使用原始导出文件。'); }
  return checkedImport(data);
}

export async function readBackupFile(file) {
  if (file.size>maxBackupBytes) throw new Error('备份文件超过 16 MB，请保留原件并减少单次导入的数据量。');
  let raw;
  try { raw=await file.arrayBuffer(); }
  catch { throw new Error('无法读取这份 JSON 备份，请检查文件是否仍在原位置。'); }
  let text;
  try { text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw); }
  catch { throw new Error('请使用 UTF-8 编码的 JSON 备份。'); }
  return parseBackup(text);
}

export function workspaceSummary(state) {
  const bytes=workspaceBytes(state);
  const largest=[...collections,'trash'].map(key=>({key,bytes:workspaceBytes(state[key]||[])}))
    .sort((a,b)=>b.bytes-a.bytes);
  return {bytes,largest:largest[0],ratio:bytes/maxWorkspaceBytes};
}
