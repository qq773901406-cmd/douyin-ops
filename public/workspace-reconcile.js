import { localVideoHash, publicationRecorded } from '../shared/publish-target.mjs';
import { recordTitle } from '../workbuddy/connector/lib/workspace-actions.mjs';
import { collections, normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { maxWorkspaceBytes, workspaceBytes } from '../shared/workspace-backup.mjs';

// Compare the JSON the store accepts, including unknown fields, list ordering
// and any platform receipts. Property order alone is immaterial. Only compare
// on recovery. The normal save path keeps using the server revision.
function sameJson(a,b) {
  if (a===b) return true;
  if (!a || !b || typeof a!=='object' || typeof b!=='object' || Array.isArray(a)!==Array.isArray(b)) return false;
  const keys=Object.keys(a);
  return keys.length===Object.keys(b).length && keys.every(k=>Object.hasOwn(b,k) && sameJson(a[k],b[k]));
}

// Reconcile whole rows by ID. Never combine individual fields inside a row:
// metadata, publishing receipts and their source IDs must stay together.
const profileLabels={persona:'账号定位',audience:'目标观众',pillars:'内容方向',diagnosis:'账号诊断'};
const links={draftId:'drafts',sourceVideoId:'videos',sourceProductId:'products',sourceIdeaId:'ideas',metricId:'metrics'};

function linkedRows(row) {
  const refs=[];
  if (!row || typeof row!=='object') return refs;
  for (const [key,group] of Object.entries(links)) if (typeof row[key]==='string' && row[key]) refs.push([group,row[key]]);
  for (const id of Array.isArray(row.sourceProductIds) ? row.sourceProductIds : []) refs.push(['products',id]);
  return refs;
}

function rowMaps(state) {
  return Object.fromEntries([...collections,'trash'].map(key=>[key,new Map((state?.[key]||[]).map(r=>[r.id,r]))]));
}

function identityKeys(key,row) {
  if (!row) return [];
  const ids=[];
  const add=(label,value)=>{ if (typeof value==='string' && value) ids.push(JSON.stringify([label,value])); };
  if (key==='drafts') {
    const platform=row.platform||'douyin';
    for (const field of ['sourceVideoId','sourceProductionId','sourceEditionId','handoffManifestId','platformWorkId'])
      add(platform+'.'+field,row[field]);
    if ((row.format||'视频')==='视频') {
      add(platform+'.sha256',localVideoHash(row));
      add(platform+'.asset',row.asset);
    }
  }
  if (key==='records') for (const field of ['sourceIdeaId','metricId']) add(field,row[field]);
  return ids;
}

function orderedLike(before,after) {
  const common=[...before.keys()].filter(id=>after.has(id));
  return [...after.keys()].filter(id=>before.has(id)).every((id,i)=>id===common[i]);
}

export function compareWorkspaces(original, local, server) {
  const copy = value=>normalizeState(JSON.parse(JSON.stringify(value)));
  const left=copy(local), right=server && copy(server), base=original && copy(original);
  if (!right || left.account!==right.account || base && base.account!==left.account || !left.account.trim())
    return {changes:[],issue:!right?'未找到最新工作区，请确认本机数据目录。':'账号不同，请分别保留并核对工作区。',merged:null};

  const changes=[], merged=structuredClone(right);
  const a=rowMaps(left), b=rowMaps(right), old=rowMaps(base);
  let issue=base ? '' : '未找到完全匹配的原版本，仅展示两边的差异。';
  const classify=(group,id,name,before,one,two)=>{
    if (sameJson(one,two)) return;
    const side=!base?'unknown':sameJson(before,two)?'local':sameJson(before,one)?'remote':'both';
    const change={group,id,name:String(name||'未命名记录'),side,local:one,remote:two};
    if (side==='both') change.reason='两边修改了同一条记录';
    changes.push(change);
    return change;
  };
  const lists=new Set([...collections,'trash']);
  for(const key of new Set([...Object.keys(left),...Object.keys(right),...Object.keys(base||{})])) {
    if (lists.has(key)) continue;
    const change=classify('settings',key,Object.hasOwn(profileLabels,key)?profileLabels[key]:key,base?.[key],left[key],right[key]);
    if (change?.side==='local') {
      if (!Object.hasOwn(profileLabels,key)) change.reason='该工作区字段需要单独核对';
      else merged[key]=left[key];
    }
  }
  for(const key of lists) {
    if (base && !orderedLike(old[key],a[key]) && !orderedLike(a[key],b[key]))
      issue='本页调整了已有记录的顺序，请先导出备份单独核对。';
    const take=new Map();
    for(const id of new Set([...a[key].keys(),...b[key].keys()])) {
      const one=a[key].get(id), two=b[key].get(id), before=old[key].get(id);
      const row=one||two;
      const name=recordTitle(key==='trash'?row.item:row);
      const change=classify(key,id,name,before,one,two);
      if (change?.side!=='local') continue;
      if (!one || key==='trash') change.reason='涉及本页删除或恢复操作';
      else if (one.account && one.account!==left.account) change.reason='记录属于其他账号';
      else if (right.trash.some(entry=>entry.collection===key && entry.item.id===id)) change.reason='最新工作区已回收这条记录';
      else if (key==='drafts' && (publicationRecorded(one,left.metrics) || publicationRecorded(before,base.metrics)))
        change.reason='已关联投稿的草稿需要单独核对';
      else take.set(id,one);
    }
    if (!take.size) continue;
    merged[key]=right[key].map(row=>take.get(row.id)||row);
    for(const [id,row] of take) if (!b[key].has(id)) merged[key].push(row);
  }

  const changedBy=side=>changes.filter(c=>c.side===side && c.group!=='settings');
  for (const side of ['local','remote']) {
    const other=side==='local'?'remote':'local';
    const concurrent=changedBy(other);
    const affected=new Map();
    for (const row of concurrent) {
      if (!affected.has(row.group)) affected.set(row.group,new Map());
      affected.get(row.group).set(row.id,row);
    }
    const touched=new Map();
    for (const row of concurrent) {
      for (const key of identityKeys(row.group,row[other])) touched.set(key,row);
    }
    for (const row of changedBy(side)) {
      const value=row[side];
      for(const [group,id] of linkedRows(value)) {
        const match=affected.get(group)?.get(id);
        if (match) (side==='local'?row:match).reason='另一边更改了关联记录';
      }
      if (side==='local' && identityKeys(row.group,value).some(key=>touched.has(key)))
        row.reason='两边可能重复记录了同一份内容';
    }
  }
  if (!issue && changes.some(c=>c.reason)) issue='请先核对标出的记录。两边的内容均已保留。';
  if (issue) return {changes,issue,merged:null};
  const normalized=copy(merged);
  if (workspaceBytes(normalized)>maxWorkspaceBytes)
    return {changes,issue:'合并后超过工作区的 8 MB 写入上限，请先导出备份。',merged:null};
  return {changes,issue:'',merged:normalized};
}
export function matchesWorkspace(local, remote) {
  if (!local || !remote) return false;
  try {
    // normalizeState can rewrite nested trash records. Keep both originals
    // untouched and match the wire format (e.g. absent undefined fields).
    const normalize = value => normalizeState(JSON.parse(JSON.stringify(value)));
    return sameJson(normalize(local),normalize(remote));
  } catch { return false; }
}

export function reconcileSave({remote,revision,latest,attempt}) {
  if (!remote || typeof remote.revision!=='string' || !remote.revision ||
      (remote.state===null ? remote.revision!=='missing' : !remote.state || remote.revision==='missing'))
    throw new Error('未能完整读取工作区，请重试核对。');
  if (matchesWorkspace(latest,remote.state)) return 'saved';
  if (attempt && matchesWorkspace(attempt,remote.state)) return 'previous-saved';
  if (revision===remote.revision || revision===null && remote.state===null) return 'unchanged';
  return 'conflict';
}
