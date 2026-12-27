import { pictureInterval, videoAttachment } from './local-video.mjs';

// Output sizes chosen for the local export. The original picture is always
// contained in full, including any source marks or captions along its edges.
export const coverSizes = Object.freeze([
  Object.freeze({ratio:'3:4', width:900, height:1200}),
  Object.freeze({ratio:'4:3', width:1200, height:900}),
  Object.freeze({ratio:'16:9', width:1280, height:720})
]);
export const maxCoverSize = 8 * 1024 * 1024;
export const coverName = ratio => 'cover-' + ratio.replace(':','x') + '.png';
export const coverForPlatform = (ratio, platform) =>
  platform === 'bilibili' ? ratio !== '3:4' : platform === 'douyin' ? ratio !== '16:9' : true;

export function frameFit(sourceWidth, sourceHeight, width, height) {
  if (![sourceWidth,sourceHeight,width,height].every(n=>Number.isSafeInteger(n) && n>0))
    throw new Error('无法确定视频画幅。');
  const k = Math.min(width/sourceWidth,height/sourceHeight);
  const w = Math.max(1,Math.round(sourceWidth*k)), h = Math.max(1,Math.round(sourceHeight*k));
  return { x:Math.floor((width-w)/2), y:Math.floor((height-h)/2), width:w, height:h };
}

export function linkedCovers(draft) {
  const covers = draft?.localCovers;
  if (draft?.format !== '视频' || covers?.version !== 1 || !Array.isArray(covers.images) ||
    covers.images.length !== coverSizes.length) return null;
  const file = videoAttachment(draft.asset,draft.localVideo);
  if (!file || covers.videoSha256 !== file.sha256 || !Number.isSafeInteger(covers.atMs) ||
      !Number.isSafeInteger(covers.durationMs) || covers.atMs<0 || covers.atMs>=covers.durationMs ||
      covers.durationMs > 86400000 || file.duration && Math.abs(Math.round(file.duration*1000)-covers.durationMs)>100) return null;
  const images = [], paths = new Set(), hashes = new Set();
  for (const spec of coverSizes) {
    const image = covers.images.find(row=>row?.ratio === spec.ratio);
    if (!image || image.width !== spec.width || image.height !== spec.height ||
      typeof image.path !== 'string' || image.path.length > 5000 || !/^(?:[a-z]:[\\/]|\/(?!\/))/iu.test(image.path) ||
      /[\u0000-\u001f\u007f]/u.test(image.path) || !/\.png$/iu.test(image.path) ||
      typeof image.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(image.sha256) ||
      !Number.isSafeInteger(image.size) || image.size < 45 || image.size > maxCoverSize ||
      paths.has(image.path) || hashes.has(image.sha256)) return null;
    paths.add(image.path); hashes.add(image.sha256);
    images.push({...spec,path:image.path,sha256:image.sha256,size:image.size});
  }
  return {version:1,videoSha256:file.sha256,atMs:covers.atMs,durationMs:covers.durationMs,images};
}

// Rank downscaled samples by contrast and local detail. A bright blank frame
// or a black transition is rarely useful. This does not assess who is visible.
export function frameQuality(rgba,width,height) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width<2 || height<2 ||
      width*height>1e6 || rgba?.length!==width*height*4) return 0;
  let sum=0, squares=0, edges=0, clipped=0;
  const last = new Float32Array(width);
  for (let y=0;y<height;y++) {
    let left=0;
    for (let x=0;x<width;x++) {
      const i=(x+y*width)*4;
      const luma=(rgba[i]*.2126 + rgba[i+1]*.7152 + rgba[i+2]*.0722)*rgba[i+3]/255;
      sum+=luma; squares+=luma*luma;
      if (luma<9 || luma>246) clipped++;
      if (x>0) edges+=Math.min(80,Math.abs(left-luma));
      if (y>0) edges+=Math.min(80,Math.abs(last[x]-luma));
      last[x]=luma; left=luma;
    }
  }
  const n=width*height, contrast=Math.sqrt(Math.max(0,squares/n-(sum/n)**2));
  return (Math.min(contrast,65)+edges/n)*(1-0.85*clipped/n);
}

// Preserve file timestamps for exported cover metadata. The slider and
// candidates can only reach milliseconds inside the picture's half-open span.
export function coverSpan(durationMs,file) {
  if (!Number.isSafeInteger(durationMs) || durationMs<1 || durationMs>86400000) return null;
  const {videoStartUs,videoDurationUs}=pictureInterval(durationMs/1000,file);
  const start=videoDurationUs ? Math.ceil(videoStartUs/1000) : 0;
  const end=videoDurationUs ? Math.min(durationMs,Math.ceil((videoStartUs+videoDurationUs)/1000)) : durationMs;
  return start<end ? {start,end} : null;
}

// The cover slider and archive store integer milliseconds. Use the first
// millisecond inside the selected CFR frame, never one in the previous shot.
// For an imported video of unknown frame rate, use its actual player position.
export function coverPosition(seconds,durationMs,file,rate) {
  const span=coverSpan(durationMs,file);
  if (!span || !Number.isFinite(seconds) || seconds<0 || seconds>durationMs/1000+.001) return null;
  const ms=seconds*1000;
  const {videoStartUs=0,videoDurationUs}=pictureInterval(durationMs/1000,file);
  const start=videoStartUs/1000;
  if (ms<start-.001 || videoDurationUs && ms>=start+videoDurationUs/1000) return null;
  if (rate!==undefined) {
    if (!Number.isSafeInteger(rate) || rate<1 || rate>120) return null;
    const frame=Math.max(0,Math.floor((ms-start+.001)*rate/1000));
    const last=Math.max(0,Math.round((span.end-start)*rate/1000)-1);
    return Math.min(span.end-1,Math.ceil(start+Math.min(frame,last)*1000/rate));
  }
  return Math.min(span.end-1,Math.max(span.start,Math.round(ms)));
}

export function frameChoices(durationMs,file) {
  const span=coverSpan(durationMs,file);
  if (!span) return [];
  const {start,end}=span;
  return [...new Set([0.08,0.26,0.45,0.64,0.86].map(k=>start+Math.floor((end-start)*k)))];
}
