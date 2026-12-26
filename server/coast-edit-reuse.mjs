import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

// Reuse only a byte-verified edition made from an identical filming plan.
// The main reel and an A/B side story are distinct even for the same ballot.
function sameFilm(run,source) {
  if (run.comparison || source.comparison) {
    return !run.episode && !source.episode && !!run.comparison?.sourceRunId &&
      isDeepStrictEqual(run.comparison,source.comparison);
  }
  return !!run.episode?.coast && !!run.episode.seriesId && run.episode.seriesId === source.episode?.seriesId &&
    Number.isInteger(run.episode.episode) && run.episode.episode === source.episode.episode &&
    isDeepStrictEqual(run.episode.coast, source.episode.coast);
}
export async function reuseCoastMedia(service, run, source, signal) {
  if (!source || !run.editedFrom || source.id !== run.editedFrom || run.id === source.id ||
      source.status !== 'review' || !run.account || source.account !== run.account ||
      source.format !== 'both' || run.format !== source.format || !sameFilm(run,source)) return null;

  const signatures = source.checksums;
  if (!['poster', 'video'].every(key => /^[a-f0-9]{64}$/.test(signatures?.[key]))) return null;
  signal.throwIfAborted();
  // Write the verified buffers themselves, never re-open the source paths for copying.
  const { bytes: poster } = await service.file(source.id, 'poster', signatures.poster);
  signal.throwIfAborted();
  const { bytes: video } = await service.file(source.id, 'video', signatures.video);
  signal.throwIfAborted();
  if ((await service.workspace.read()).value.account !== run.account) throw new Error('账号已变化，未复用原稿素材。');

  const media = join(service.root, 'media');
  if (!/^[0-9a-f-]{36}$/.test(run.id) || relative(media, await realpath(media))) {
    throw new Error('请检查实机视频目录。');
  }
  const directory = join(media, run.id);
  signal.throwIfAborted();
  await mkdir(directory, { mode: 0o700 });
  if (relative(directory, await realpath(directory))) throw new Error('无法安全写入修订稿素材。');
  const options = { flag: 'wx', mode: 0o600, signal };
  await writeFile(join(directory, 'poster.png'), poster, options);
  await writeFile(join(directory, 'video.mp4'), video, options);
  await writeFile(join(directory, 'render-receipt.json'), JSON.stringify({
    runId: run.id, ...(run.comparison?{comparison:run.comparison}:{episode: run.episode.episode, setup: run.episode.coast.setup}),
    method: run.comparison?.cut==='making'?'threejs-making-reuse':run.comparison?'threejs-comparison-reuse':'threejs-gameplay-reuse',
    aiGenerated: true, copiedAt: new Date(service.now()).toISOString(),
    sourceRunId: source.id, checksums: { poster: signatures.poster, video: signatures.video }
  }, null, 2), options);
  return signatures;
}
