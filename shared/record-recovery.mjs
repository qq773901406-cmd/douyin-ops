import { collections, normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { recordTitle } from '../workbuddy/connector/lib/workspace-actions.mjs';
import { draftIdentityLock } from './publish-target.mjs';
import { maxWorkspaceBytes, workspaceBytes } from './workspace-backup.mjs';

const keyFor=(collection,id)=>JSON.stringify([collection,id]);
const conflicts=message=>Object.assign(new Error(message),{status:409});
const recordLinks={draftId:'drafts',sourceDraftId:'drafts',videoId:'videos',sourceVideoId:'videos',revisionOf:'videos',
  sourceProductId:'products',sourceIdeaId:'ideas',metricId:'metrics',sourceMetricId:'metrics',
  sourceRecordId:'records',sourceResearchId:'research',sourceCommentId:'comments'};
const managed=['sourceProductionId','sourceEditionId','sourceMediaTaskId','taskId','jobId','runId',
  'originalTaskId','handoffManifestId','generationReceipt','queueId','sourceProductionResumeId','platformWorkId'];
export const maxRecoveryRows=100;
function index(state) {
  const active=new Set(), recycled=new Set(), linked=new Set(), origins=new Set();
  function add(collection,row,container) {
    container.add(keyFor(collection,row.id));
    if (row.sourceKey && collection==='products') origins.add(row.sourceKey);
    for(const [key,target] of Object.entries(recordLinks)) {
      if(row[key]) linked.add(keyFor(target,row[key]));
    }
    if (collection==='videos' && row.editVerification?.projectId) linked.add(keyFor('videos',row.editVerification.projectId));
    if(Array.isArray(row.sourceProductIds)) for(const id of row.sourceProductIds) linked.add(keyFor('products',id));
  }
  for(const group of collections) for(const row of state[group]) add(group,row,active);
  for(const entry of state.trash) add(entry.collection,entry.item,recycled);
  return {active,recycled,linked,origins};
}

function reasonFor(collection,row,key,account,here,there) {
  if (here.active.has(key)) return '已在工作区，保留当前版本';
  if (here.recycled.has(key)) return '请从当前回收站恢复';
  if (row.account && row.account!==account) return '记录属于其他账号';
  if (there.recycled.has(key)) return '备份中存在相同编号的回收站记录';
  if (collection==='metrics') return '效果记录需要与原作品一起核对';
  if (collection==='drafts') {
    if (draftIdentityLock(row) || row.scheduledAt || row.scheduledFor || row.approvedAt ||
        (row.status && !['待人工准备','待检查'].includes(row.status)) || row.ck1 || row.ck2 || row.ck3)
      return '草稿包含投稿、排期或检查记录';
    if (row.asset || row.localVideo || row.images?.length || row.localCovers || row.cover)
      return '含素材的草稿需要与原视频一起核对';
  }
  if (collection==='videos' && (row.asset || ['completed','producing'].includes(row.status)))
    return '制作中或已有成片，请先核对制作回执';
  if (collection==='products' && row.sourceKey && here.origins.has(row.sourceKey))
    return '已存在相同来源的商品';
  if (here.linked.has(key) || there.linked.has(key) || managed.some(field=>row[field]) ||
      Object.keys(recordLinks).some(field=>row[field]) || row.sourceProductIds?.length)
    return '有关联记录，需要一起核对';
  return '';
}

// Analyze both directions including the recycle bin. Recovery is append-only,
// scoped to the original account and never creates a new posting action.
export function recoveryCatalog(current,backup) {
  if (!current.account.trim() || current.account!==backup.account)
    return {issue:'两份工作区的账号不同，请核对来源后使用整份恢复。',entries:[]};
  const here=index(current), there=index(backup);
  const entries=[];
  for (const collection of collections) {
    for (const row of backup[collection]) {
      const key=keyFor(collection,row.id);
      const reason=reasonFor(collection,row,key,current.account,here,there);
      entries.push({collection,id:row.id,key,title:String(recordTitle(row)),row,reason});
    }
  }
  return {issue:'',entries};
}

export function recoverRecords(current,backup,picks) {
  if (!Array.isArray(picks) || !picks.length || picks.length>maxRecoveryRows)
    throw Object.assign(new Error('每次请选择 1 至 '+maxRecoveryRows+' 条记录。'),{status:400});
  const wanted=new Set();
  for(const pick of picks) {
    if (!pick || !collections.includes(pick.collection) || !pick.id || typeof pick.id!=='string' ||
        Object.keys(pick).some(key=>!['id','collection'].includes(key)))
      throw Object.assign(new Error('只能按类型和编号选择原记录。'),{status:400});
    wanted.add(keyFor(pick.collection,pick.id));
  }
  if(wanted.size!==picks.length) throw conflicts('重复选择了相同记录。');
  const {issue,entries}=recoveryCatalog(current,backup);
  if(issue) throw conflicts(issue);
  const merged=structuredClone(current);
  const chosenOrigins=new Set();
  for(const item of entries) {
    if(!wanted.delete(item.key)) continue;
    if(item.reason) throw conflicts(item.reason+'。');
    if(item.collection==='products' && item.row.sourceKey) {
      if(chosenOrigins.has(item.row.sourceKey)) throw conflicts('选择的商品具有相同来源，请只选一份。');
      chosenOrigins.add(item.row.sourceKey);
    }
    merged[item.collection].push(structuredClone(item.row));
  }
  if(wanted.size) throw conflicts('部分记录不在这份备份中，请重新核对。');
  const result=normalizeState(merged);
  if(workspaceBytes(result)>maxWorkspaceBytes)
    throw Object.assign(new Error('找回后将超过 8 MB 保存上限，请减少选择或先导出并整理工作区。'),{status:413});
  return result;
}
