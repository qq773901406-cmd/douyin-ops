// Keep a friendly file name separate from the unique path used by the media
// store. It is a display label only and must never participate in path joins.
export function videoFileName(value) {
  return typeof value === 'string' && value.length <= 255 && /\.(?:mp4|mov|webm)$/iu.test(value) &&
    !/[\\/:\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value) &&
    value.slice(0,value.lastIndexOf('.')).trim() ? value : '';
}

// Keep existing projects and cuts at 24 fps. Only a verified, constant-rate
// motion reference can opt a new timeline into another supported rate.
export const clipRate = 24;
export const editRates=Object.freeze([20,24,25,30,48,50,60]);
export function shotRate(shot) {
  const rate=shot?.motion?.frameRate;
  return editRates.includes(rate)?rate:clipRate;
}
export function clipFrames(localVideo,rate=clipRate) {
  const n=pictureSeconds(localVideo)*rate;
  return Number.isFinite(n) && n>=0.5 ? Math.round(n) : 0;
}

export function checkedCut(cut,localVideo,rate=clipRate) {
  if (cut===undefined) return;
  const {startFrame,endFrame,sha256}=cut || {};
  const frames=clipFrames(localVideo,rate);
  if (!editRates.includes(rate) || (cut?.frameRate===undefined?clipRate:cut.frameRate)!==rate ||
      !Number.isSafeInteger(startFrame) || !Number.isSafeInteger(endFrame) ||
      startFrame<0 || endFrame<=startFrame || endFrame>frames || endFrame>rate*120 ||
      !sha256 || sha256!==localVideo?.sha256 || !/^[a-f0-9]{64}$/u.test(sha256))
    throw new Error('截取范围或素材校验不匹配，请重新确认入点和出点。');
  if (startFrame===0 && endFrame===frames) return;
  return {startFrame,endFrame,sha256,...(rate===clipRate?{}:{frameRate:rate})};
}

export function selectedDuration(shot) {
  const file=shot?.localVideo;
  if (!file?.duration || file.path!==shot.asset) return 0;
  return shot.cut ? (shot.cut.endFrame-shot.cut.startFrame)/shotRate(shot) : pictureSeconds(file);
}

export function pictureSeconds(file) {
  return file?.videoDurationUs ? file.videoDurationUs/1e6 : file?.duration;
}

// Keep original container duration for draft/preview verification. Only store
// an extra picture interval if it materially differs from the media duration.
export function pictureInterval(duration,timing) {
  const {videoStartUs,videoDurationUs}=timing || {};
  if (!(duration>0 && Number.isFinite(duration)) ||
      !Number.isSafeInteger(videoStartUs) || videoStartUs<0 || videoStartUs>120000000 ||
      !Number.isSafeInteger(videoDurationUs) || videoDurationUs<=0 || videoDurationUs>120000000 ||
      videoStartUs+videoDurationUs>duration*1e6+2000 ||
      (!videoStartUs && Math.abs(duration*1e6-videoDurationUs)<2000)) return {};
  return {videoStartUs,videoDurationUs};
}

// A cached upload can add an expected hash, never override the hash of an
// existing file. The server checks the bytes again when creating the queue.
export function videoAttachment(asset, entry) {
  if (!asset || entry?.path !== asset || typeof asset !== 'string' ||
      !videoFileName(entry.fileName) || !Number.isSafeInteger(entry.size) ||
      entry.size <= 0 || entry.size > 4 * 1024 ** 3 ||
      typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(entry.sha256)) return null;
  const { path, fileName, size, sha256, width, height, duration } = entry;
  const result = { path, fileName, size, sha256 };
  if ([width,height].every(n => Number.isSafeInteger(n) && n > 0) && Number.isFinite(duration) && duration > 0)
    Object.assign(result,{ width, height, duration },pictureInterval(duration,entry));
  return result;
}

export function videoLabel({ asset, localVideo }) {
  return (!localVideo?.path || localVideo.path === asset) && videoFileName(localVideo?.fileName) ||
    String(asset || '').split(/[\\/]/u).at(-1) || '';
}

// Finished imports can be larger than the local editor supports.
export function editableClip(asset,entry) {
  const file=videoAttachment(asset,entry);
  if (!file || file.size>1024**3 || !file.duration || file.duration>120 || !clipFrames(file)) return null;
  return file;
}
