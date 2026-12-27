import { analyzeMotion } from './motion-io.js';
import { clipFrames, shotRate } from '../shared/local-video.mjs';
import { referenceRange } from '../workbuddy/connector/lib/motion-reference.mjs';

// Accumulate picture changes on the editor's frame grid. This avoids assuming
// the input has one decoded frame per output frame. Ignore the previous shot.
export function activity(scan,from,to,count,rate) {
  const values=new Float64Array(count);
  for(let i=1;i<scan.differences.length;i++) {
    const time=scan.timesUs[i];
    if(time<=from || time>=to) continue;
    const k=Math.round((time-from)*rate/1e6);
    if(k>0 && k<count) values[k]+=scan.differences[i];
  }
  // Limit the effect of a single flash and smooth sub-frame timestamp noise.
  const peaks=Float64Array.from(values,v=>Math.sqrt(Math.min(150,Math.max(0,v-2))));
  return peaks.map((v,i)=>(peaks[i-1]||0)*.2+v*.6+(peaks[i+1]||0)*.2);
}

export function normalized(a,b,offset,first,last) {
  let x=0,y=0,xx=0,yy=0,xy=0;
  for(let i=first;i<last;i++) {
    const u=a[i],v=b[i+offset];
    x+=u;y+=v;xx+=u*u;yy+=v*v;xy+=u*v;
  }
  const n=last-first, vx=xx-x*x/n,vy=yy-y*y/n;
  if(n<5 || vx<n*.05 || vy<n*.05) return 0;
  return Math.max(-1,Math.min(1,(xy-x*y/n)/Math.sqrt(vx*vy)));
}

export function estimateOffset(source,take,shot) {
  const rate=shotRate(shot), reference=source.reference;
  const motion=referenceRange(shot.motion,reference);
  if (!motion || source.timesUs[motion.startFrame]!==motion.startUs ||
      source.timesUs[motion.endFrame]!==motion.endUs || take.reference.sha256!==shot.localVideo.sha256 ||
      take.reference.sha256===reference.sha256 || (take.reference.videoStartUs||0)!==(shot.localVideo.videoStartUs||0))
    throw new Error('画面时间与当前分镜不同，请核对原片与本镜素材。');
  const frames=Math.round((motion.endUs-motion.startUs)*rate/1e6);
  const count=Math.round(take.reference.durationUs*rate/1e6);
  if (count!==clipFrames(shot.localVideo,rate)) throw new Error('本镜时长已变化，请重新选择文件。');
  const slack=count-frames;
  if (slack<=0 || frames<rate) return {issue:'可选入点太少或动作过短，请手动核对。'};
  const a=activity(source,motion.startUs,motion.endUs,frames,rate);
  const b=activity(take,0,take.reference.durationUs,count,rate);
  const margin=Math.max(2,Math.round(rate*.08)),end=frames-margin;
  const scores=[];
  for(let i=0;i<=slack;i++) scores.push(normalized(a,b,i,margin,end));
  const best=Math.max(...scores), first=scores.indexOf(best);
  if (best<.62) return {issue:'两段画面没有足够稳定的共同变化，请手动核对。'};
  // A lone event or one repeating beat does not identify an unambiguous cut.
  let support=0;
  for(let i=0;i<3;i++) {
    const at=k=>margin+Math.round((end-margin)*k/3);
    if(normalized(a,b,first,at(i),at(i+1))>=.5) support++;
  }
  const nearby=Math.max(1,Math.round(rate*.05));
  if (support<2 || scores.some((score,i)=>i!==first && best-score < (Math.abs(i-first)>nearby ? .1 : .015)))
    return {issue:'多处入点相近或只有一处变化能对上，请手动核对。'};
  return {first,last:first+frames,lead:first,tail:slack-first,support};
}

export function canEstimateOffset(file,goal,rate) {
  return goal>=rate && clipFrames(file,rate)>goal &&
    /(?:^|[\\/])(?:finished-[a-f0-9]{64}|[a-f0-9-]{36})\.(mp4|webm|mov)$/u.test(file.path);
}

export async function estimateSource(reference,signal) {
  const source=await analyzeMotion(reference,signal);
  if (source.reference.durationUs!==reference.durationUs || source.reference.frames!==reference.frames ||
      (source.reference.videoStartUs||0)!==(reference.videoStartUs||0))
    throw new Error('参考片时间已变化，请重新分析原片。');
  return source;
}

export async function offsetSuggestion(reference,shot,signal,scanned) {
  const source=scanned || await estimateSource(reference,signal);
  const take=await analyzeMotion(shot.localVideo,signal);
  signal.throwIfAborted();
  return estimateOffset(source,take,shot);
}
