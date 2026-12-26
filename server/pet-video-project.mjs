// Archive the actual edit decisions in the studio. This is a read-only
// projection of a verified run and cannot approve or dispatch a shot.
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { hashFile } from '../lib/fs-utils.mjs';
import { newShot } from '../workbuddy/connector/lib/video-projects.mjs';

export function petStoryHash(plan) {
  const normalize = text => text.replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(JSON.stringify({
    story: normalize(plan.story), shots: plan.shots.map(shot => normalize(shot.prompt))
  })).digest('hex');
}

export async function petStudioFields(rendered) {
  const receipt = rendered.generationReceipt;
  if (!receipt?.assemblyReport) {
    // Historical integrations kept only a summary, without per-shot files.
    return { shots: [newShot({ seconds: Math.round(rendered.seconds), action: 'AI 生成萌宠动态镜头并配原创音乐。', camera: '竖屏 AI 萌宠动态镜头' })] };
  }
  const mismatch = () => Object.assign(new Error('逐镜制作记录与已核验的成片不一致，请保留原文件核对。'), { status: 409 });
  const directory = dirname(rendered.asset);
  if (receipt.path !== join(directory, 'generation.json')) throw mismatch();
  const record = JSON.parse(await readFile(receipt.path, 'utf8'));
  const { plan, firstFrames, shots } = record;
  if (!isDeepStrictEqual(record.result, rendered) || !isDeepStrictEqual(shots, receipt.shots)
    || !Array.isArray(shots) || shots.length !== 4 || !Array.isArray(plan?.shots) || plan.shots.length !== 4
    || !Array.isArray(firstFrames) || firstFrames.length < 1 || firstFrames.length > 4
    || plan.shots.some(shot => shot?.seconds !== 5 || typeof shot.prompt !== 'string' || !shot.prompt.trim())) throw mismatch();
  if (typeof plan.story !== 'string' || petStoryHash(plan) !== receipt.storyHash) throw mismatch();
  const actual = await realpath(directory);
  const rows = await Promise.all(shots.map(async (shot, i) => {
    const frame = firstFrames[i % firstFrames.length];
    if (!frame || frame.sha256 !== shot.firstFrameSha256 || typeof frame.path !== 'string') throw mismatch();
    // Source paths can be outside the workspace or have changed since the
    // job. Only reference the verified frozen copy in this run.
    const filename = `first-frame-${i + 1}${extname(frame.path).toLowerCase()}`;
    const frozen = join(directory, filename);
    let referenceImage = '';
    try {
      if (/\.(png|jpe?g|webp)$/i.test(filename) && await realpath(frozen) === join(actual, filename)
          && await hashFile(frozen) === shot.firstFrameSha256) referenceImage = frozen;
    } catch { /* The original shot can still be reviewed without an image. */ }
    return newShot({
      id: `pet-shot-${i + 1}-${shot.sha256.slice(0, 12)}`, seconds: 5,
      action: plan.shots[i].prompt, camera: '', asset: shot.asset, referenceImage,
      reviewNotes: referenceImage ? '' : '本镜首帧副本缺失或校验不符。请核对当次输入图。'
    });
  }));
  return { shots: rows, characterReference: rows.every(row => row.referenceImage) ? rows[0].referenceImage : '' };
}
