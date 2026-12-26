// Mirrors the fixed edit in tools/pet_video/assemble.py. These checks bind
// technical evidence to the files that were actually selected for this job.
import { createHash } from 'node:crypto';
import { readFile, lstat, realpath } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { hashFile } from './fs-utils.mjs';

const four = rows => Array.isArray(rows) && rows.length === 4;
const near = (value, target, tolerance) => Number.isFinite(value) && Math.abs(value - target) <= tolerance;
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const issue = message => Object.assign(new Error(message), { status: 409, code: 'requires_action' });

export function verifiedVideo(video, output = false) {
  if (video?.decoded !== true || video.fps !== 16 || !Number.isInteger(video.width) || !Number.isInteger(video.height)
    || !Number.isInteger(video.frames) || !Number.isFinite(video.seconds)) return false;
  const timing = video.timing;
  if (timing?.passed !== true || timing.checkedFrames !== video.frames || !Number.isFinite(timing.maxDriftMs)
    || timing.maxDriftMs < 0 || timing.maxDriftMs > 1.1) return false;
  return output
    ? video.width === 468 && video.height === 832 && video.frames === 320 && near(video.seconds, 20, .1) && near(timing.firstSeconds, 0, .0011)
    : video.width >= 468 && video.height >= 832 && video.frames >= 80 && video.seconds >= 5;
}

export function verifiedAudio(audio) {
  return audio?.decoded === true && audio.nonSilent === true && audio.passed === true
    && Number.isFinite(audio.rmsDb) && audio.rmsDb > -45 && audio.rmsDb <= 0
    && Number.isFinite(audio.peakDb) && audio.peakDb > -25 && audio.peakDb <= 0 && audio.peakDb >= audio.rmsDb
    && near(audio.seconds, 20, .15) && Array.isArray(audio.rmsDbBySecond) && audio.rmsDbBySecond.length === 20
    && audio.rmsDbBySecond.every(db => Number.isFinite(db) && db > -55 && db <= 0)
    && Array.isArray(audio.silentSeconds) && !audio.silentSeconds.length
    && Number.isFinite(audio.clippedFraction) && audio.clippedFraction >= 0 && audio.clippedFraction <= .001;
}

export function verifiedMotion(shot) {
  return shot?.checked === true && shot.passed === true && shot.sampleCount === 80
    && Array.isArray(shot.reasons) && !shot.reasons.length && shot.loopPeriodFrames === null
    && Number.isFinite(shot.longestStillSeconds) && shot.longestStillSeconds >= 0 && shot.longestStillSeconds < 1;
}

export function verifiedEdit(edit) {
  return edit?.checked === true && edit.passed === true && edit.comparedFrames === 320
    && four(edit.shots) && edit.shots.every((row, index) => row?.shot === index + 1 && row.startFrame === index * 80
      && row.matchesSource === true && row.nearestSourceShot === row.shot && verifiedMotion(row.motion)
      && Number.isFinite(row.meanError) && row.meanError >= 0 && row.meanError <= 1.5
      && Number.isFinite(row.maxError) && row.maxError >= row.meanError && row.maxError <= 4);
}

export function verifyAssemblyEvidence(report, { asset, assetSha256, sourceHashes }) {
  if (report?.status !== 'completed' || typeof report.asset !== 'string' || resolve(report.asset) !== resolve(asset)
    || !validHash(assetSha256) || report.sha256 !== assetSha256 || report.fit !== 'contain'
    || !four(sourceHashes) || !sourceHashes.every(validHash) || new Set(sourceHashes).size !== 4
    || !isDeepStrictEqual(report.sourceHashes, sourceHashes)) throw issue('合成回执与成片、完整画幅或四镜源片顺序不符。');
  const motion = report.motionVerification;
  if (!verifiedVideo(report.video, true) || report.seconds !== report.video.seconds
    || !four(report.sourceVideos) || !report.sourceVideos.every(video => verifiedVideo(video))
    || !verifiedAudio(report.audioVerification) || motion?.checked !== true || motion.passed !== true
    || motion.distinctSourceCount !== 4 || !Array.isArray(motion.nearDuplicatePairs) || motion.nearDuplicatePairs.length
    || !four(motion.shots) || !motion.shots.every(verifiedMotion) || !verifiedEdit(report.editVerification)) {
    throw issue('成片没有通过有声、运动、逐帧衔接或二十秒时长检查。');
  }
}

export async function checkAssemblyFiles(directory, shots, expected) {
  const asset = join(directory, 'video.mp4'), path = join(directory, 'assembly-verification.json');
  const root = await realpath(directory);
  for (const file of [asset, path]) {
    const info = await lstat(file).catch(() => null);
    if (!info?.isFile() || !info.size || (file === path && info.size > 1024 * 1024)
      || relative(root, await realpath(file)) !== basename(file)) {
      throw issue('缺少本次生产目录内的成片或合成验证报告。');
    }
  }
  const bytes = await readFile(path);
  let report;
  try { report = JSON.parse(bytes.toString('utf8')); } catch { throw issue('合成验证报告损坏，请保留原始片段。'); }
  const assetSha256 = await hashFile(asset);
  const binding = { asset, assetSha256, sourceHashes: shots.map(shot => shot.sha256) };
  verifyAssemblyEvidence(expected, binding);
  verifyAssemblyEvidence(report, binding);
  if (!isDeepStrictEqual(report, expected)) throw issue('磁盘合成验证报告和本次工具返回的回执不同。');
  for (const [i, shot] of shots.entries()) {
    if (await hashFile(shot.asset) !== shot.sha256) throw issue(`镜头 ${i + 1} 的文件在合成期间发生变化。`);
  }
  return { assetSha256, assemblyReport: { path, sha256: createHash('sha256').update(bytes).digest('hex') } };
}
