import { isDeepStrictEqual } from 'node:util';
import { publicationRecorded } from '../shared/publish-target.mjs';
import { checkProductionDraft, checkRenderedFile } from './production-media.mjs';

const mismatch = () => Object.assign(new Error('原预览、草稿或续作记录已变化，保留原记录等待核实。'), { status: 409 });
const mediaFields = ['asset', 'title', 'caption', 'seconds', 'aiGenerated', 'contentDeclaration',
  'generationReceipt', 'audioVerification', 'motionVerification', 'editVerification'];

export const previewHasEvidence = run => !!(run.asset || run.draftId || run.videoId || run.workspaceArchive || run.browserUpload ||
  run.openApiAttempts?.length || run.evidence || run.platformObservedAt || run.reconciledAt || run.reconciledResult ||
  publicationRecorded(run));

export function resumedPreview(state, runId, auditId) {
  const run = state.runs.find(row => row.id === runId);
  const matches = state.generationResumptions.filter(row => row.id === auditId);
  const audit = matches[0], original = audit?.originalRun;
  if (!auditId || matches.length !== 1 || audit.runId !== runId || audit.status !== 'running' ||
      audit.publicationSubmitted !== false || !run?.previewOnly || run.trigger !== 'preview' || run.productionMode !== 'ai-pet' ||
      run.generationResumeId !== auditId || run.status !== 'rendering' || run.generationState !== 'running' ||
      previewHasEvidence(run) || !original?.previewOnly || original.trigger !== 'preview' || original.status !== 'failed' ||
      original.productionMode !== 'ai-pet' || original.generationState !== 'uncertain' || previewHasEvidence(original) ||
      !original.binding || !original.sourceReferences?.length || state.generationResolutions.some(row => row.runId === runId) ||
      run.workspaceAccount !== (original.workspaceAccount ?? audit.workspaceAccount) ||
      audit.workspaceAccount !== undefined && audit.workspaceAccount !== run.workspaceAccount ||
      !isDeepStrictEqual(run.binding, original.binding) || !isDeepStrictEqual(run.sourceReferences, original.sourceReferences))
    throw mismatch();
  return { run, audit };
}

// The result and audit share a single daily ledger transaction. Restrict the
// renderer to media fields so it cannot overwrite the task or its authority.
export function finishPreviewArchive(state, runId, auditId, archive, recovered = false) {
  const { run, audit } = resumedPreview(state, runId, auditId);
  if (!isDeepStrictEqual(audit.pendingArchive, archive)) throw mismatch();
  const { rendered, sha256, videoId, draftId } = archive;
  const finishedAt = new Date().toISOString();
  for (const key of mediaFields) if (Object.hasOwn(rendered, key)) run[key] = rendered[key];
  Object.assign(run, { sha256, videoId, draftId, generationState: 'completed', status: 'preview',
    message: recovered ? '已核对原草稿、成片和生成回执，恢复预览记录。没有重新生成或发布。' :
      '原预览续作完成，有声成片已验证。没有启用计划或发布。', finishedAt, generationWait: null });
  Object.assign(audit, { status: 'completed', finishedAt, assetSha256: sha256, videoId, draftId,
    ...(recovered ? { recoveredAt: finishedAt } : {}) });
  delete audit.pendingArchive;
}

// The workspace and the daily ledger are separate files. Recover only an
// already committed pair after an interrupted write, without invoking the
// renderer, adding a draft, opening a browser or changing any authorization.
export async function recoverPreviewArchive(service, runId, auditId, release, active = () => true) {
  const { value, revision } = await service.store.read();
  const { run, audit } = resumedPreview(value, runId, auditId);
  const archive = audit.pendingArchive;
  if (!archive || !active()) return false;
  const { videoId, draftId, sha256, rendered } = archive;
  const [workspace, queue] = await Promise.all([service.workspace.read(), service.automation.store.read()]);
  const drafts = workspace.value.drafts.filter(row => row.sourceProductionId === runId || row.id === draftId);
  const videos = workspace.value.videos.filter(row => row.id === videoId || row.sourceProductionId === runId);
  const draft = drafts[0], video = videos[0];
  if (!drafts.length && !videos.length) return false;
  if (run.workspaceAccount !== undefined) checkProductionDraft(workspace.value,
    { ...run, ...rendered, videoId, draftId, id: runId, workspaceAccount: run.workspaceAccount });
  if (!videoId || !draftId || drafts.length !== 1 || videos.length !== 1 || draft.sourceProductionId !== runId ||
      draft.id !== draftId || draft.sourceVideoId !== videoId || draft.sourceProductionResumeId !== auditId ||
      draft.status !== '待检查' || publicationRecorded(draft, workspace.value.metrics) || video.status !== 'completed' ||
      draft.platform !== 'douyin' || draft.format !== '视频' || draft.productionMode !== 'ai-pet' ||
      video.asset !== rendered.asset || video.title !== rendered.title ||
      draft.pubTitle !== rendered.title || !isDeepStrictEqual(draft.sourceReferences, run.sourceReferences) ||
      ['title', 'caption', 'asset', 'contentDeclaration', 'aiGenerated', 'generationReceipt', 'audioVerification', 'motionVerification']
        .some(key => !isDeepStrictEqual(draft[key], rendered[key])) ||
      queue.value.items.some(item => item.sourceProductionId === runId || item.sourceDraftId === draftId ||
        item.sourcePath === rendered.asset || item.approval?.asset === rendered.asset) ||
      await service.verifyPetRendered(rendered, run) !== sha256) throw mismatch();
  const file = await checkRenderedFile(service, rendered, sha256);
  const saved = await service.store.update(async state => {
    const [latestWorkspace, latestQueue] = await Promise.all([service.workspace.read(), service.automation.store.read(), release.verify()]);
    if (!active()) return false;
    if (workspace.revision !== latestWorkspace.revision || queue.revision !== latestQueue.revision) throw mismatch();
    await file.confirm();
    if (!active()) return false;
    finishPreviewArchive(state, runId, auditId, archive, true);
    return true;
  }, revision);
  return saved.result;
}
