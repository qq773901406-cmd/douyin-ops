import { recoverRecords } from '../shared/record-recovery.mjs';

const fail=(message,status=409)=>Object.assign(new Error(message),{status});
const digest=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const has=(picks,type,id)=>id && picks.some(row=>row.collection===type && row.id===id);

async function checkTasks(picks,{automation,operations}) {
  if(picks.some(row=>row.collection==='drafts')) {
    const queue=await automation.store.read().catch(()=>{throw fail('暂时无法核对发布队列，请稍后检查草稿。');});
    if(queue.value.items.some(row=>has(picks,'drafts',row.sourceDraftId)))
      throw fail('所选草稿已在发布队列中留有记录，请先核对。');
  }
  if(!picks.some(row=>['videos','drafts','products'].includes(row.collection))) return;
  const state=await operations.runner.snapshot().catch(()=>{throw fail('暂时无法核对运营任务，请保留现有工作区。');});
  const linked=row=>row && (has(picks,'drafts',row.draftId) || has(picks,'drafts',row.sourceDraftId)
    || has(picks,'products',row.productId) || has(picks,'products',row.sourceProductId)
    || has(picks,'videos',row.projectId) || has(picks,'videos',row.videoId) || has(picks,'videos',row.sourceVideoId));
  if(state.tasks.some(task=>linked(task.input)) || state.runs.some(run=>linked(run.input) || linked(run.output)))
    throw fail('所选内容关联了运营任务，请在任务中心核对原始记录。');
}

// Never pass a partial selection to the whole-workspace restore action.
// Load original rows from the verified file while holding the workspace lock.
export async function restoreRecords(context,revision,input) {
  if (!digest(revision) || !digest(input?.backupRevision)) throw fail('请重新预览当前工作区和原备份。',428);
  if (typeof input.id!=='string' || !Array.isArray(input.picks)
      || Object.keys(input).some(key=>!['id','backupRevision','picks'].includes(key)))
    throw fail('仅支持从已确认的本机备份选择记录。',400);
  const {stateStore,backups}=context;
  const {value,revision:saved}=await stateStore.update(async current=>{
    const snapshot=await backups.snapshot(input.id);
    if (snapshot.backupRevision!==input.backupRevision) throw fail('备份内容已变化，请重新预览。');
    const next=recoverRecords(current,snapshot.backup.state,input.picks);
    await checkTasks(input.picks,context);
    await backups.create(current,'restore','找回 '+input.picks.length+' 条记录前的工作区');
    const groups=new Set(input.picks.map(row=>row.collection));
    for(const key of groups) current[key]=next[key];
  },revision);
  return {state:value,revision:saved,count:input.picks.length};
}
