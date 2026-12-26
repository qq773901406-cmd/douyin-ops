import { dirname, isAbsolute, join } from 'node:path';
import { realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { isInside } from '../lib/fs-utils.mjs';
import { capturePublicationFile, verifyPublicationFile } from '../lib/publication-file.mjs';
import { publicationRecorded } from '../shared/publish-target.mjs';

const fail = message => Object.assign(new Error(message), { status: 409 });
const changed = '视频文件发生变化，已停止。';
const petEvidence = ['generationReceipt', 'audioVerification', 'motionVerification', 'editVerification'];
const mediaKeys = ['asset', 'title', 'caption', 'seconds', 'directory', 'aiGenerated', 'contentDeclaration', ...petEvidence];

// A renderer supplies media. It cannot assign a run, account, scheduling
// mode, publication receipt or state. Snapshot nested evidence as well.
export function renderedMedia(input, run) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('缺少成片信息。');
  const media = structuredClone(Object.fromEntries(mediaKeys.filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]])));
  if (typeof media.asset !== 'string' || !isAbsolute(media.asset) || !/\.mp4$/i.test(media.asset) ||
      typeof media.title !== 'string' || !media.title.trim() || typeof media.caption !== 'string' ||
      !Number.isFinite(media.seconds) || media.seconds <= 0)
    throw fail('缺少成片路径、标题、文案或时长，已停止。');
  if (media.directory !== undefined) media.directory = dirname(media.asset);
  if (run.productionMode !== 'ai-pet') {
    if (media.aiGenerated || petEvidence.some(key => media[key] != null) ||
        media.contentDeclaration && media.contentDeclaration !== 'external-source')
      throw fail('成片声明与本次图卡制作方式不一致，已停止。');
    delete media.aiGenerated;
    for (const key of petEvidence) delete media[key];
    if (run.sourceMode === 'news') media.contentDeclaration = 'external-source';
  }
  return media;
}

export async function checkRenderedFile(service, media, expected) {
  const directory = join(service.directory, 'videos');
  const [root, actual] = await Promise.all([realpath(service.runtimeDir), realpath(directory)]);
  if (!isInside(root, actual) || root === actual) throw fail('成片目录不在本次运行目录内。');
  const inspected = expected === undefined ? await capturePublicationFile(directory, media.asset, changed) :
    { sha256: expected, confirm: await verifyPublicationFile(directory, media.asset, expected, changed) };
  return { sha256: inspected.sha256, confirm: async () => {
    const [latestRoot, latestDirectory] = await Promise.all([realpath(service.runtimeDir), realpath(directory)]);
    if (latestRoot !== root || latestDirectory !== actual) throw fail(changed);
    await inspected.confirm();
  } };
}

export function productionApproval(run) {
  const { asset, sha256, title, caption, contentDeclaration, aiGenerated } = run;
  const { accountId, browserId } = run.binding;
  return Object.freeze({ asset, sha256, title, caption, accountId, browserId,
    ...(contentDeclaration ? { contentDeclaration } : {}), ...(aiGenerated ? { aiGenerated } : {}) });
}

export function checkProductionDraft(state, run) {
  const drafts = state.drafts.filter(row => row.sourceProductionId === run.id || row.id === run.draftId);
  const videos = state.videos.filter(row => row.sourceProductionId === run.id || row.id === run.videoId);
  const [draft] = drafts, [video] = videos;
  if (run.workspaceAccount !== state.account || !run.videoId || !run.draftId || videos.length !== 1 || drafts.length !== 1 ||
      video.id !== run.videoId || video.sourceProductionId !== run.id || video.status !== 'completed' ||
      draft.id !== run.draftId || draft.sourceProductionId !== run.id || draft.sourceVideoId !== run.videoId ||
      video.sourceProductionResumeId !== run.generationResumeId || draft.sourceProductionResumeId !== run.generationResumeId ||
      draft.status !== '待检查' || draft.platform !== 'douyin' || draft.format !== '视频' ||
      draft.productionMode !== run.productionMode || draft.sourceMode !== run.sourceMode ||
      draft.pubTitle !== run.title || draft.caption !== run.caption ||
      publicationRecorded(draft, state.metrics) ||
      ['asset', 'title', 'contentDeclaration', 'aiGenerated', ...petEvidence].some(key =>
        !isDeepStrictEqual(video[key], run[key]) || !isDeepStrictEqual(draft[key], run[key])) ||
      !isDeepStrictEqual(draft.sourceReferences, run.sourceReferences) ||
      !isDeepStrictEqual(draft.sourceArticles ?? [], run.sourceArticles ?? []) ||
      draft.sourceProductId !== run.productId || video.sourceProductId !== run.productId)
    throw fail('每日生产关联的成片、草稿或发布记录已变化，请核对原任务。');
}
