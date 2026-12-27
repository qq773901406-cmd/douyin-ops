import { filmReviewMark, referenceFile, referenceRange, referenceIssue } from '../workbuddy/connector/lib/motion-reference.mjs';
import { editRates, shotRate, videoAttachment } from '../shared/local-video.mjs';
import { localVideoHash } from '../shared/publish-target.mjs';
import { studioVersions } from '../shared/studio-versions.mjs';

const mismatch='成片与当前分镜的时间或素材记录不同，请打开原制作项目核对。';
const unique=(rows,id,account)=>{
  if (!id) return;
  if (!Array.isArray(rows)) return;
  const matches=rows.filter(row=>row?.id===id && (!row.account || row.account===account));
  if (matches.length===1) return matches[0];
};
const us=(frame,rate)=>Math.round(frame*1e6/rate);
const timingText=n=>Math.abs(n)<2 ? '对齐' : (n<0?'提前 ':'推后 ')+Number((Math.abs(n)/1e6).toFixed(6))+' 秒';

export function filmComparison(state,draft) {
  if (!draft?.sourceVideoId || draft.format!=='视频' || !draft.sourceMediaTaskId || !localVideoHash(draft)) return null;
  const {videos=[],account}=state;
  if (!account || draft.account && draft.account!==account) return null;
  const movie=unique(videos,draft.sourceVideoId,account);
  const edit=movie?.editVerification;
  if (!edit?.projectId) return null;
  const project=unique(videos,edit.projectId,account);
  if (!project?.motionReference && !edit.sourceTimeline) return null;
  const fail=()=>{throw new Error(mismatch);};
  try {
    // The open form can retain unsaved copy and cover edits, but its asset
    // must still be the same as the unique draft in this workspace.
    const saved=unique(state.drafts,draft.id,account);
    if (!saved || saved.format!==draft.format || saved.asset!==draft.asset ||
        saved.sourceVideoId!==draft.sourceVideoId || saved.sourceMediaTaskId!==draft.sourceMediaTaskId ||
        localVideoHash(saved)!==localVideoHash(draft) || saved.localVideo?.size!==draft.localVideo.size) fail();
    const file=videoAttachment(movie.asset,movie.localVideo);
    if (!file?.duration || !project?.motionReference || project===movie || movie.status!=='completed' ||
        movie.asset!==draft.asset || file.sha256!==localVideoHash(draft) || file.size!==draft.localVideo.size ||
        movie.sourceMediaTaskId!==draft.sourceMediaTaskId || !Array.isArray(edit.shots) ||
        !Array.isArray(project.shots) || !project.shots.length || project.shots.length>12 ||
        edit.shots.length!==project.shots.length || !editRates.includes(edit.frameRate) ||
        edit.frameRate!==shotRate(project.shots[0]) || !Number.isSafeInteger(edit.frames) ||
        edit.frames<=0 || edit.frames>edit.frameRate*120 || Math.abs(file.duration-edit.frames/edit.frameRate)>.000002 ||
        referenceIssue(project)) fail();
    const original=referenceFile(project.motionReference);
    const pinned=edit.sourceTimeline;
    if (file.sha256===original.sha256 || pinned!==undefined && (!pinned || original.sha256!==pinned.sha256 ||
        (original.videoStartUs||0)!==pinned.videoStartUs || !Array.isArray(pinned.ranges) ||
        pinned.ranges.length!==edit.shots.length)) fail();
    const first=project.shots[0].motion.startUs;
    let cursor=0;
    const segments=edit.shots.map((row,index)=>{
      const shot=project.shots[index], motion=referenceRange(shot.motion,original);
      if (!motion || !localVideoHash(shot) || localVideoHash(shot)!==row.sha256 ||
          row.startFrame!==cursor || !Number.isSafeInteger(row.frames) || row.frames<1 ||
          row.cut?.startFrame!==shot.cut?.startFrame || row.cut?.endFrame!==shot.cut?.endFrame ||
          shot.cut && (row.frames!==shot.cut.endFrame-shot.cut.startFrame || shot.cut.sha256!==row.sha256) ||
          pinned && JSON.stringify(pinned.ranges[index])!==JSON.stringify([motion.startFrame,motion.endFrame,motion.startUs,motion.endUs])) fail();
      cursor+=row.frames;
      const startUs=us(row.startFrame,edit.frameRate),endUs=us(cursor,edit.frameRate);
      const deltaUs=startUs-(motion.startUs-first), endDeltaUs=endUs-(motion.endUs-first);
      return {index,shotId:shot.id,sourceSha256:row.sha256,sourceStart:shot.cut?.startFrame||0,
        sourceEnd:shot.cut?.endFrame,motion,startUs,endUs,deltaUs,endDeltaUs,difference:timingText(deltaUs),
        cut:{sha256:file.sha256,startFrame:row.startFrame,endFrame:cursor,frameRate:edit.frameRate}};
    });
    if (cursor!==edit.frames) fail();
    const last=segments.at(-1), markers=segments.flatMap(s=>s.motion.beats);
    const full={...segments[0].motion,endUs:last.motion.endUs,endFrame:last.motion.endFrame,beats:markers};
    const offset=segments.slice(1).filter(row=>Math.abs(row.deltaUs)>1);
    const summary=(offset.length ? offset.length+' 个切点有偏移' :
      segments.length>1 ? '各镜起点对齐' : '单镜成片')+' · 片尾'+timingText(last.endDeltaUs);
    return {account,draftId:draft.id,projectId:project.id,original,file,segments,full,summary,legacy:!pinned,ratio:movie.ratio,rate:edit.frameRate,
      archive:{videoId:movie.id,taskId:movie.sourceMediaTaskId}};
  } catch { return {issue:mismatch}; }
}

// Require the recorded timeline of both renders. A draft copied from the
// same file, a fork without a single parent, or a stale edit is insufficient.
export function previousFilm(state,draft,current) {
  if (!current?.segments || !draft?.id || current.draftId!==draft.id || current.legacy || draft.account && draft.account!==state.account ||
      current.account!==state.account || current.file.size>1024**3) return;
  const saved=unique(state.drafts,draft.id,state.account);
  if (!saved || saved.sourceVideoId!==current.archive.videoId || localVideoHash(saved)!==current.file.sha256 ||
      saved.sourceMediaTaskId!==current.archive.taskId) return;
  const link=studioVersions(state).get(saved.id)?.original;
  const prior=unique(state.drafts,link,state.account);
  if (!prior || prior.id===saved.id || prior.sourceVideoId===saved.sourceVideoId ||
      prior.sourceMediaTaskId===saved.sourceMediaTaskId) return;
  const previous=filmComparison(state,prior);
  if (!previous?.segments || previous.legacy || previous.file.sha256===current.file.sha256 ||
      previous.file.size>1024**3 || previous.original.sha256!==current.original.sha256 ||
      (previous.original.videoStartUs||0)!==(current.original.videoStartUs||0) ||
      previous.segments.length!==current.segments.length) return;
  const changed=[],marks=[];
  const project=unique(state.videos,current.projectId,state.account);
  if (!project) return;
  for (const row of current.segments) {
    const old=previous.segments[row.index];
    if (!old || ['startFrame','endFrame','startUs','endUs'].some(k=>row.motion[k]!==old.motion[k])) return;
    if (row.sourceSha256!==old.sourceSha256 || row.sourceStart!==old.sourceStart || row.sourceEnd!==old.sourceEnd ||
        row.cut.endFrame-row.cut.startFrame!==old.cut.endFrame-old.cut.startFrame) changed.push(row.index);
    const groups=new Map();
    const notes=project.shots[row.index].reviewNotes;
    for(const line of typeof notes==='string'?notes.split(/\r?\n/u):[]) {
      const mark=filmReviewMark(line,row.motion);
      if (mark?.offsetUs===undefined) continue;
      if(!groups.has(mark.offsetUs)) groups.set(mark.offsetUs,new Set());
      groups.get(mark.offsetUs).add(mark.flag);
    }
    marks.push([...groups].map(([offsetUs,flags])=>({offsetUs,flags:[...flags]})).sort((a,b)=>a.offsetUs-b.offsetUs));
  }
  return {...previous,changed,marks};
}

// Chromium may report a seek one microsecond before the exact frame boundary.
export function filmShotAt(plan,seconds) {
  if (!Number.isFinite(seconds) || seconds<0) return;
  const position=Math.round(seconds*1e6);
  if (position>plan.segments.at(-1).endUs+1) return;
  return plan.segments.findLast(row=>row.startUs<=position+1);
}

export function comparisonTrack(plan,index=-1) {
  const segment=index===-1 ? null : plan.segments[index];
  if (index!==-1 && !segment) throw new Error('镜头不存在。');
  const motion=segment?.motion || plan.full;
  const cut=segment?.cut || {sha256:plan.file.sha256,startFrame:0,endFrame:plan.segments.at(-1).cut.endFrame,frameRate:plan.rate};
  return {asset:plan.file.path,localVideo:plan.file,motion,cut};
}

export function filmButton(state,draft) {
  const plan=filmComparison(state,draft);
  if (!plan) return '';
  if (plan.issue) return '<p class="form-hint danger-text">'+mismatch+'</p>';
  return '<div class="film-action"><button type="button" class="button button-light" data-plan="compare-film">成片与原动作对照</button>'+
    '<small>'+plan.segments.length+' 镜 · '+plan.summary+'</small></div>';
}
