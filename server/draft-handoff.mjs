import { draftTopics } from '../shared/automation-model.mjs';
import { isDeepStrictEqual } from 'node:util';
import { sameAsReference } from '../workbuddy/connector/lib/motion-reference.mjs';
import { assertDouyinVideoDraft, fileDeclaration, localVideoHash, publicationRecorded, workspaceVideoIndex } from '../shared/publish-target.mjs';

const conflict=message=>Object.assign(new Error(message),{status:409,code:'requires_action'});

// The planner, scheduled production workflows and the editorial desk must
// copy the same verified file and the same declarations into pending review.
export function draftHandoff(wb,draft) {
  if (!draft?.id || !Array.isArray(wb?.drafts) || wb.drafts.filter(row=>row.id===draft.id).length!==1)
    throw conflict('无法唯一确认草稿，请刷新后核对。');
  assertDouyinVideoDraft(draft);
  if (publicationRecorded(draft,wb.metrics))
    throw conflict('已有提交、发布或作品关联记录，请先核对，未重复入队。');
  if (draft.account && draft.account!==wb.account)
    throw conflict('请切回草稿所属的工作区账号。');
  if (draft.sourceProductionId) throw conflict('每日生产草稿请回到原任务核对。');
  if (draft.sourceVideoId && sameAsReference(wb.videos?.find(v=>v.id===draft.sourceVideoId)?.motionReference,draft))
    throw conflict('关联项目的原动作参考片不能代替成片。');
  if (draft.pubTitle!=null && typeof draft.pubTitle!=='string') throw conflict('草稿发布标题格式有误，请核对后再送审。');
  const file=draft.localVideo;
  if (file && !localVideoHash(draft))
    throw conflict('草稿素材与视频记录不一致，请重新选择并核对。');
  const index = workspaceVideoIndex(wb);
  if (index.recorded.has(draft.id) || index.linkedHashes.has(file?.sha256))
    throw conflict('相同视频已有提交、发布或作品关联记录，请查看原稿，未重复入队。');
  const required = index.declarations.get(file?.sha256);
  if (required && fileDeclaration(draft) && required !== fileDeclaration(draft))
    throw conflict('相同视频的内容声明存在冲突，请核对原稿。');
  return {
    draftId:draft.id,asset:draft.asset,title:draft.pubTitle?.trim()||draft.title,caption:draft.caption,
    tags:draftTopics(draft),contentDeclaration:required || draft.contentDeclaration,
    aiGenerated:required === 'ai-generated' || draft.aiGenerated,
    ...(file ? {expectedDraftSha256:file.sha256,originalFileName:file.fileName} : {})
  };
}

export function verifyHandoff(fresh,account,draft,expected) {
  const matching=fresh?.drafts?.filter(row=>row.id===draft.id);
  if (fresh?.account!==account || matching?.length!==1 || !isDeepStrictEqual(matching[0],draft) ||
      publicationRecorded(draft,fresh.metrics))
    throw conflict('送审时账号、草稿或作品关联已变化，请刷新核对。');
  // A different draft or a recycled record can acquire a work ID mid-copy.
  const verified = draftHandoff(fresh,matching[0]);
  if (expected && !isDeepStrictEqual(verified,expected)) throw conflict('送审期间相同视频的声明已变化，请刷新核对。');
}

export function checkRenderDraft(output,draft,taskId) {
  if (draft.sourceEditionId || draft.sourceProductionId || draft.sourceMediaTaskId && taskId && draft.sourceMediaTaskId!==taskId)
    throw conflict('成片已保存，草稿与制作任务不一致，未进入待审批队列。');
  const asset=output.asset || output.artifact;
  if (asset && asset!==draft.asset || output.videoId && output.videoId!==draft.sourceVideoId ||
      output.media && (!output.media.decoded || !output.media.sha256 || output.media.sha256!==draft.localVideo?.sha256 ||
        draft.localVideo?.path!==draft.asset))
    throw conflict('成片的文件、校验结果或关联项目已变化，未进入待审批队列。');
}
