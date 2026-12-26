import { isDeepStrictEqual } from 'node:util';
import { draftIdentityLock, fileDeclaration, localVideoHash, publicationEvidence, sameDraftIdentity } from '../shared/publish-target.mjs';

const fail=message=>Object.assign(new Error(message),{status:409});
const managedKeys=['sourceMediaTaskId','sourceProductionId','sourceEditionId','handoffManifestId'];
const receiptKeys=['platformWorkId','platformUrl','platformReview','platformPublishedAt','platformTrackingRef',
  'boundWorkId','boundUrl','submitStartedAt','submittedAt','submitted','reconciledResult','publishedAt','priorPublishedMark','previousSubmission'];
function rows(state,key) {
  return state[key].concat(state.trash.filter(r=>r.collection===key).map(r=>r.item));
}

// Older workspaces can contain a live draft and a recycled version with
// the same item id. Distinguish them by their actual slot. Only unchanged
// survivors may remain when the user resolves such a conflict.
function slots(state) {
  const groups=new Map();
  const add=(item,slot)=>{
    let group=groups.get(item.id);
    if (!group) groups.set(item.id,group=new Map());
    group.set(slot,item);
  };
  for (const item of state.drafts) add(item,null);
  for (const entry of state.trash) if (entry.collection==='drafts') add(entry.item,entry.id);
  return groups;
}

// A normal editor write may change copy, restore a recycled draft or mark
// publication manually. It may not attach the saved receipt to a different
// medium. Explicit backup restoration has its own preview and revision gate.
export async function guardDraftEdits(current,next,automation) {
  const original=slots(current),updated=slots(next);
  for (const [id,items] of updated) {
    const prior=original.get(id);
    if (items.size===1 && (prior?.size || 0)<=1) continue;
    for (const [slot,draft] of items) {
      if (!isDeepStrictEqual(prior?.get(slot),draft))
        throw fail('草稿和回收站中的记录编号重复，请先核对原稿。');
    }
  }
  if (!original.size) return;
  const metrics=new Set(rows(current,'metrics').filter(row=>row.platformWorkId).map(row=>row.draftId));
  const changed=new Set();
  for (const [id, group] of original) {
    if (group.size!==1) continue;
    const before=group.values().next().value;
    const after=updated.get(id)?.values().next().value;
    if (after===undefined || isDeepStrictEqual(before,after)) continue;
    const lock=draftIdentityLock(before,metrics);
    const unlinkedProject=before.sourceVideoId && !lock && !after.sourceVideoId &&
      ((before.asset || '')!==(after.asset || '') || after.format==='图文');
    if (before.sourceVideoId && !unlinkedProject && before.sourceVideoId!==after.sourceVideoId ||
        managedKeys.some(k=>before[k] && before[k]!==after[k]) ||
        receiptKeys.some(k=>before[k] && !isDeepStrictEqual(before[k],after[k])) ||
        publicationEvidence(before) && !publicationEvidence(after))
      throw fail('原稿关联的制作记录或回执已变化，请刷新后核对。');
    if (lock && (!sameDraftIdentity(before,after,lock) || localVideoHash(before)!==localVideoHash(after) ||
        fileDeclaration(before) && fileDeclaration(before)!==fileDeclaration(after) ||
        (before.format==='图文' || after.format==='图文') && !isDeepStrictEqual(before.images,after.images)))
      throw fail('请保留原稿的素材、声明和投稿平台。修改关联时请另存新草稿。');
    if ((before.format!=='图文' || after.format!=='图文') &&
        (!sameDraftIdentity(before,after,'queue') || localVideoHash(before)!==localVideoHash(after)))
      changed.add(before.id);
  }
  // Do not make routine workspace writes depend on an unrelated queue.
  if (!changed.size) return;
  const queue=await automation.store.read().catch(()=>{throw fail('暂时无法核对送审记录，请保留原稿，另存新草稿。');});
  if (queue.value.items.some(row=>changed.has(row.sourceDraftId)))
    throw fail('原稿已送审，无法替换原视频或平台。请在队列中核对，或另存新草稿。');
}
