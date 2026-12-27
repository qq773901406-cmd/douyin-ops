import { referenceFile, referenceRange, constantRate } from '../workbuddy/connector/lib/motion-reference.mjs';
import { newShot, newVideo } from '../workbuddy/connector/lib/video-projects.mjs';

export function checkScan(file,data) {
  const {timesUs,differences,width,height}=data || {};
  if(data?.sha256!==file.sha256 || !Array.isArray(timesUs) || timesUs[0]!==0 || timesUs.length<2 ||
      timesUs.length>14401 || !Array.isArray(differences) || differences.length!==timesUs.length-1 ||
      differences.some(n=>!Number.isInteger(n)||n<0||n>1000) ||
      timesUs.some((n,i)=>!Number.isSafeInteger(n)||i>0&&n<=timesUs[i-1]))
    throw new Error('参考片帧时间不完整，请重新选择。');
  return {timesUs,differences,width,height};
}

export function motionScan(file,data) {
  const {timesUs,differences,width,height}=checkScan(file,data);
  const durationUs=timesUs.at(-1);
  const reference=referenceFile({...file,width,height,frames:differences.length,duration:durationUs/1e6,
    durationUs,videoStartUs:data.videoStartUs,estimatedEnd:data.estimatedEnd,frameRate:constantRate(timesUs,data.estimatedEnd)});
  return {reference,timesUs,differences};
}

// Choose the first frame after a strong discontinuity. Rank by contrast
// with the surrounding frames, so a sustained pan isn't split repeatedly.
export function suggestCuts({timesUs,differences},sensitivity='normal') {
  const threshold=({few:230,normal:143,more:75})[sensitivity] ?? 143;
  const quiet=sensitivity==='more'?300000:450000;
  const candidates=[];
  for (let i=1;i<differences.length;i++) {
    const value=differences[i],time=timesUs[i];
    if (value<threshold || time<quiet || timesUs.at(-1)-time<quiet) continue;
    const surroundings=[];
    for (let j=Math.max(1,i-5);j<=Math.min(differences.length-1,i+5);j++) if(i!==j) surroundings.push(differences[j]);
    surroundings.sort((a,b)=>a-b);
    const typical=surroundings[Math.floor(surroundings.length/2)] || 0;
    if(value<typical*1.9 || value-typical<threshold*.65) continue;
    // Flash candidates have a second abrupt change within a few frames.
    if([i-1,i+1].some(j=>differences[j]>=value*.75 && Math.abs(timesUs[j]-time)<100000)) continue;
    candidates.push({i,score:value-typical});
  }
  const picked=[];
  for (const {i} of candidates.sort((a,b)=>b.score-a.score||a.i-b.i)) {
    if(!picked.some(j=>Math.abs(timesUs[j]-timesUs[i])<quiet)) picked.push(i);
    if(picked.length===11) break;
  }
  return picked.sort((a,b)=>a-b);
}

// Rank bursts of sustained change inside each cut. A flash, one jump or
// uniform motion alone says little about where to check a pose. Use PTS
// throughout so a doubled frame rate does not double the time windows.
export function suggestBeats({timesUs:t,differences:d},ranges) {
  const found=[];
  for(const [index,clip] of ranges.entries()) {
    const {startFrame:a,endFrame:b,startUs,endUs,beats}=clip;
    const limit=Math.min(4,Math.ceil((endUs-startUs)/2200000),12-beats.length);
    if(limit<=0 || endUs-startUs<650000) continue;
    const near=beats.map(mark=>t[mark.frame]);
    const candidates=[];
    let left=a+1,right=a+1,background=0;
    for(let i=a+1;i<b;i++) {
      while(left<i && t[i]-t[left]>650000) background-=Math.min(80,d[left++]);
      while(right<b && t[right]-t[i]<=650000) background+=Math.min(80,d[right++]);
      if(d[i]<5 || d[i]>=143 || t[i]-startUs<160000 || endUs-t[i]<160000) continue;
      const typical=background/(right-left);
      if(d[i]<typical*1.45+2) continue;
      let first=i,last=i,sum=0,cut=false,rises=false,falls=false;
      for(let j=left;j<right;j++) {
        if(d[j]<d[i]*.65) {
          if(j<i) rises=true;
          if(j>i) falls=true;
        }
        if(Math.abs(t[j]-t[i])>190000) continue;
        if(d[j]>=143) {cut=true;break;}
        if(d[j]<Math.max(4,typical+1)) continue;
        sum+=Math.min(60,d[j]-typical);
        first=Math.min(first,j);last=Math.max(last,j);
      }
      if(!cut && rises && falls && t[last]-t[first]>=70000)
        candidates.push({index,frame:i,score:sum+d[i]-typical});
    }
    let count=0;
    for(const candidate of candidates.sort((x,y)=>y.score-x.score || x.frame-y.frame)) {
      const time=t[candidate.frame];
      if(near.some(us=>Math.abs(us-time)<600000)) continue;
      found.push({...candidate,priority:count++});
      near.push(time);
      if(count>=limit) break;
    }
  }
  // Offer one per segment before second/third choices. Keep the whole-film
  // comparison within its twelve-marker budget without removing user marks.
  const free=12-ranges.reduce((sum,clip)=>sum+clip.beats.length,0);
  return found.sort((a,b)=>a.priority-b.priority||b.score-a.score||a.frame-b.frame)
    .slice(0,Math.max(0,free)).sort((a,b)=>a.frame-b.frame)
    .map(({index,frame})=>({index,frame}));
}

export function nearestFrame(timesUs,us,includeEnd=false) {
  let lower=0, upper=timesUs.length-(includeEnd?1:2);
  while (lower<upper) {
    const middle=(lower+upper)>>1;
    if (timesUs[middle]<us) lower=middle+1;
    else upper=middle;
  }
  return lower>0 && us-timesUs[lower-1]<timesUs[lower]-us ? lower-1 : lower;
}

export function frameAt(timesUs,us) {
  const nearest=nearestFrame(timesUs,us);
  return nearest>0 && timesUs[nearest]>us ? nearest-1 : nearest;
}

export function motionRanges(scan,points,notes=[]) {
  const {reference,timesUs}=scan;
  if(!Array.isArray(points) || points.length<2 || points.length>13)
    throw new Error('每个制作项目最多 12 个镜头。');
  for(const [i,n] of points.entries()) {
    if(!Number.isInteger(n)||n<0||n>reference.frames||i>0 && n<=points[i-1])
      throw new Error('入点、切点和出点必须按原片顺序排列。');
  }
  if (notes.some(mark=>mark.frame<points[0] || mark.frame>=points.at(-1)))
    throw new Error('选段之外仍有动作标记，请先移除标记或扩大范围。');
  return points.slice(0,-1).map((startFrame,i)=>{
    const endFrame=points[i+1];
    const beats=notes.filter(mark=>mark.frame>=startFrame&&mark.frame<endFrame)
      .sort((a,b)=>a.frame-b.frame).map(({frame,note})=>({frame,us:timesUs[frame],note}));
    return referenceRange({startFrame,endFrame,startUs:timesUs[startFrame],endUs:timesUs[endFrame],beats,
      sha256:reference.sha256},reference);
  });
}

export function projectFromMotion({scan,points,notes,subject,title,visualIdentity}) {
  const { width,height }=scan.reference;
  const ratio=width>1.2*height?'16:9':height>1.2*width?'9:16':'1:1';
  const shots=motionRanges(scan,points,notes).map(motion=>newShot({
    motion,seconds:Math.max(1,Math.ceil((motion.endUs-motion.startUs)/1000000)),
    action:'逐帧跟随参考片中对应主体的动作与节奏，保留动作起落和停顿。',
    camera:'保留原片取景与镜头运动。',
  }));
  return {...newVideo(),title:String(title||'').trim().slice(0,120)||'原动作替换',motionReference:scan.reference,
    subject:String(subject||'').trim(),visualIdentity:String(visualIdentity||'').trim(),ratio,shots,
    aiGenerated:true,contentDeclaration:'ai-generated'};
}

// Reopen the source with the saved frame numbers only if a fresh decode
// agrees at every boundary. Never infer time by adding rounded clip lengths.
export function savedTimeline(project,scan) {
  const file=project.motionReference;
  if (!file || file.sha256!==scan.reference.sha256 || file.frames!==scan.reference.frames ||
      file.durationUs!==scan.reference.durationUs || !project.shots.length) return;
  const points=[],notes=[];
  for(const {motion} of project.shots) {
    if(!motion || motion.sha256!==file.sha256 || scan.timesUs[motion.startFrame]!==motion.startUs
      || scan.timesUs[motion.endFrame]!==motion.endUs || points.length && points.at(-1)!==motion.startFrame) return;
    if(!points.length) points.push(motion.startFrame);
    points.push(motion.endFrame);
    for(const beat of motion.beats) {
      if (scan.timesUs[beat.frame]!==beat.us) return;
      notes.push({frame:beat.frame,note:beat.note});
    }
  }
  return {points,notes};
}

export function canReviseMotion(project,scan,points) {
  const saved=savedTimeline(project,scan);
  return !!saved && points.length===saved.points.length && saved.points.every((frame,i)=>frame===points[i]);
}

const reusable=['characterReference','setting','style','referenceVideo'];
const briefing=['provider','cost','budget','notes'];

// An untouched placeholder has no direction, per-shot media or review to lose.
// Unknown fields and modified shot defaults always keep the discard prompt.
export function canFillBrief(project) {
  const blank=newVideo(),shot=blank.shots[0];
  if (!project || project.shots?.length!==1 || project.asset || project.id ||
      project.motionReference || project.blocker || project.status!==blank.status) return false;
  if (Object.keys(project).some(k=>!Object.hasOwn(blank,k) && project[k]!=null)) return false;
  return Object.entries(project.shots[0]).every(([key,value])=>
    key==='id' || (key==='seconds' ? Number(value)===shot.seconds : Object.hasOwn(shot,key) && shot[key]===value));
}

// A changed boundary can make previously attached renders misleading. Fork
// a clean script in this case. Unchanged cuts retain shot IDs, edits and files.
export function reviseMotion(project,options) {
  const {scan,points,notes,subject,visualIdentity}=options;
  if (!canReviseMotion(project,scan,points)) {
    const preservesBrief=canFillBrief(project);
    const fresh=projectFromMotion({subject:project.subject,visualIdentity:project.visualIdentity,...options});
    if (project.motionReference?.sha256===scan.reference.sha256 || !project.id && !project.asset && !project.motionReference) {
      for(const key of reusable) fresh[key]=project[key] || '';
      if(!project.id && project.title?.trim())fresh.title=project.title.trim();
    }
    if(preservesBrief) {
      for(const key of briefing) fresh[key]=project[key] ?? fresh[key];
      if(project.ratio && project.ratio!=='9:16') fresh.ratio=project.ratio;
    }
    return {project:fresh,asNew:true,preservesBrief};
  }
  const next=structuredClone(project);
  next.motionReference={...scan.reference};
  // Keep legacy 24 fps cuts in their original time base on reopen.
  if(!project.motionReference.frameRate) delete next.motionReference.frameRate;
  next.subject=String(subject??project.subject).trim();
  next.visualIdentity=String(visualIdentity??project.visualIdentity).trim();
  const identityChanged=next.subject!==project.subject || next.visualIdentity!==project.visualIdentity ||
    (project.motionReference.videoStartUs||0)!==(scan.reference.videoStartUs||0);
  const ranges=motionRanges({...scan,reference:next.motionReference},points,notes);
  next.shots.forEach((shot,index)=>{
    if ((identityChanged || JSON.stringify(shot.motion.beats)!==JSON.stringify(ranges[index].beats)) &&
        ['approved','clipChecked'].includes(shot.reviewStatus)) shot.reviewStatus='pending';
    shot.motion=ranges[index];
  });
  return {project:next,asNew:false};
}
