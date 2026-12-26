import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { publicationRecorded } from '../shared/publish-target.mjs';
import { checkProductionDraft, checkRenderedFile, renderedMedia } from './production-media.mjs';

const mismatch = () => Object.assign(new Error('生产归档与原任务、工作区或视频凭据不一致，已暂停并保留记录。'), { status: 409 });

// The workbench and production journal are different files. Persist the two
// intended IDs with the media digest *before* writing a video and draft. An
// interruption can then be reconciled without creating or dispatching either.
export function productionArchive(run, videoId, draftId) {
  const value = [videoId, draftId, run.id, run.startedAt, run.day, run.trigger, run.previewOnly, run.workspaceAccount,
    run.sourceMode, run.productionMode, run.binding, run.productKey, run.productId, run.newsItemIds, run.sourceArticles,
    run.petSourceKeys, run.petSourceHashes, run.sourceReferences, run.title, run.caption, run.seconds,
    run.asset, run.sha256, run.aiGenerated, run.contentDeclaration, run.generationReceipt, run.editVerification,
    run.audioVerification, run.motionVerification];
  const digest = createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return { version: 1, videoId, draftId, digest };
}

function pendingRun(run) {
  const archive = run.workspaceArchive;
  const { videoId, draftId } = archive;
  if (!videoId || !draftId || typeof run.workspaceAccount !== 'string' ||
      !isDeepStrictEqual(archive, productionArchive(run, videoId, draftId)) ||
      (run.videoId || run.draftId) && (run.videoId !== videoId || run.draftId !== draftId) ||
      run.generationResumeId || run.productionMode === 'ai-pet' && run.generationState !== 'completed' ||
      !run.binding || run.previewOnly !== (run.trigger === 'preview') ||
      run.browserUpload || run.openApiAttempts?.length || run.evidence || run.reconciledAt || run.reconciledResult ||
      publicationRecorded(run) || !/^[a-f0-9]{64}$/.test(run.sha256 || '')) throw mismatch();
  return { ...run, videoId, draftId };
}

export async function recoverProductionArchive(service, runId, release, active = () => true) {
  const snapshot = await service.store.read();
  const saved = snapshot.value.runs.find(row => row.id === runId);
  if (!active() || saved?.status !== 'rendering' || !saved.workspaceArchive || saved.generationResumeId) return false;
  const run = pendingRun(saved);
  const [workspace, queue] = await Promise.all([service.workspace.read(), service.automation.store.read()]);
  const linked = row => row.sourceProductionId === runId || row.id === run.videoId || row.id === run.draftId;
  if (!workspace.value.videos.some(linked) && !workspace.value.drafts.some(linked)) return false;
  checkProductionDraft(workspace.value, run);
  if (queue.value.items.some(item => item.sourceProductionId === runId || item.sourceDraftId === run.draftId ||
      item.approval?.asset === run.asset || item.sourcePath === run.asset)) throw mismatch();
  if (run.productionMode === 'ai-pet') {
    const rendered = renderedMedia(run, run);
    if (await service.verifyPetRendered(rendered, run) !== run.sha256) throw mismatch();
  }
  const file = await checkRenderedFile(service, run, run.sha256);
  const result = await service.store.update(async state => {
    const [latestWorkspace, latestQueue] = await Promise.all([service.workspace.read(), service.automation.store.read(), release.verify()]);
    if (latestWorkspace.revision !== workspace.revision || latestQueue.revision !== queue.revision) throw mismatch();
    const current = state.runs.find(row => row.id === runId);
    if (!isDeepStrictEqual(current, saved)) throw mismatch();
    await file.confirm();
    if (!active()) return false;
    const finishedAt = new Date().toISOString();
    Object.assign(current, { videoId: run.videoId, draftId: run.draftId, archiveRecoveredAt: finishedAt, finishedAt,
      status: run.previewOnly ? 'preview' : 'failed', message: run.previewOnly ?
        '已核对并恢复原预览，未再次生成或发布。' : '已找回原成片和草稿。发布前运行中断，计划已暂停，未自动补发。' });
    if (!run.previewOnly && state.config.authorizedAt === run.binding.authorizedAt) state.config.enabled = false;
    return true;
  }, snapshot.revision);
  return result.result;
}
