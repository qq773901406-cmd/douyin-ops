import { shotRate } from './local-video.mjs';
import { localVideoHash, publicationRecorded } from './publish-target.mjs';

const rangeOf=shot=>[shot.motion?.startFrame,shot.motion?.endFrame,shot.motion?.startUs,shot.motion?.endUs];
function sameReference(a,b) {
  const ref=a.motionReference, other=b?.motionReference;
  if (!ref || !other || !/^[a-f0-9]{64}$/u.test(ref.sha256) || ref.sha256!==other.sha256 ||
      (ref.videoStartUs||0)!==(other.videoStartUs||0) || ref.frameRate!==other.frameRate ||
      a.shots.length!==b.shots.length) return false;
  return a.shots.every((shot,i)=>{
    const next=b.shots[i], span=rangeOf(shot);
    return shot.motion?.sha256===ref.sha256 && next.motion?.sha256===ref.sha256 &&
      span.every((v,k)=>Number.isSafeInteger(v) && v===rangeOf(next)[k]);
  });
}

// Link only explicit revisions with the same reference and boundaries.
// Imported data may contain duplicate IDs or cycles. Keep such work visible.
export function revisionTree(videos) {
  const projects=new Map(), conflicts=new Set(), parents=new Map(), ordered=[];
  const children=new Map(), roots=new Map();
  for (const p of videos) {
    if (!p?.id || p.sourceProductionId || p.sourceMediaTaskId || !p.motionReference ||
        !Array.isArray(p.shots) || !p.shots.length || p.shots.length>12 || p.shots.some(s=>!s)) continue;
    if (projects.has(p.id)) conflicts.add(p.id);
    projects.set(p.id,p);
  }
  for (const id of conflicts) projects.delete(id);
  for (const p of projects.values()) {
    if (p.id!==p.revisionOf && sameReference(p,projects.get(p.revisionOf))) parents.set(p.id,p.revisionOf);
  }
  for (const start of projects.keys()) {
    if (roots.has(start)) continue;
    const path=new Set();
    let id=start;
    while (parents.has(id) && !roots.has(id) && !path.has(id)) {
      path.add(id);
      id=parents.get(id);
    }
    if (path.has(id)) {
      // Disconnect the cycle, never promoting one of its members arbitrarily.
      let current=id;
      do {
        const next=parents.get(current);
        parents.delete(current);
        current=next;
      } while (current!==id);
    } else if (!roots.has(id)) path.add(id);
    for (const key of [...path].reverse()) {
      const parent=parents.get(key);
      roots.set(key,roots.get(parent) || key);
      ordered.push(key);
      if (!parent) continue;
      if (!children.has(parent)) children.set(parent,[]);
      children.get(parent).push(key);
    }
  }
  return {projects,parents,children,roots,ordered};
}

export function renderMatches(project,movie) {
  const edit=movie?.editVerification;
  if (!project.id || edit?.projectId!==project.id || movie.status!=='completed' ||
      !movie.sourceMediaTaskId || !localVideoHash(movie) || movie.ratio!==project.ratio ||
      !Array.isArray(edit.shots) || edit.shots.length!==project.shots.length ||
      edit.frameRate!==shotRate(project.shots[0])) return false;
  const pinned=edit.sourceTimeline;
  if (pinned!==undefined && (!project.motionReference || !pinned || pinned.sha256!==project.motionReference.sha256 ||
      pinned.videoStartUs!==(project.motionReference.videoStartUs || 0) || !Array.isArray(pinned.ranges) ||
      pinned.ranges.length!==project.shots.length)) return false;
  return project.shots.every((shot,i)=>{
    const row=edit.shots[i],hash=localVideoHash(shot);
    return hash && row?.sha256===hash &&
      (!pinned || JSON.stringify(pinned.ranges[i])===JSON.stringify(rangeOf(shot))) &&
      row.cut?.startFrame===shot.cut?.startFrame && row.cut?.endFrame===shot.cut?.endFrame;
  });
}

const date=item=>Date.parse(item.createdAt) || 0;
function group(map,id,value) {
  if (!map.has(id)) map.set(id,[]);
  map.get(id).push(value);
}

// Only explicit local project ancestry or two renders of the same project
// link versions. A title, account name or similar-looking file is insufficient.
export function studioVersions(state,queue=new Map()) {
  const own=item=>item && (!item.account || item.account===state.account);
  const videos=(state.videos || []).filter(own);
  const {projects,parents,children,roots,ordered}=revisionTree(videos);
  const result=new Map();
  if (!projects.size) return result;
  const drafts=new Map(), files=new Map(videos.map(v=>[v.id,v])), receipts=new Map();
  const metrics=Array.isArray(state.metrics)?new Set(state.metrics.filter(m=>own(m) && m.platformWorkId &&
    (!m.platform || ['douyin','抖音'].includes(m.platform))).map(m=>m.draftId)):state.metrics;
  for (const d of state.drafts || []) {
    if (!d?.id || !own(d) || !d.sourceMediaTaskId || !d.sourceVideoId || d.sourceProductionId || d.format!=='视频') continue;
    const movie=files.get(d.sourceVideoId);
    const p=projects.get(movie?.editVerification?.projectId);
    if (!p || movie.status!=='completed' || movie.sourceMediaTaskId!==d.sourceMediaTaskId ||
        movie.asset!==d.asset || !localVideoHash(d) || localVideoHash(movie)!==localVideoHash(d)) continue;
    const item={id:d.id,movie,created:date(movie),recorded:publicationRecorded(d,metrics) || queue.has(d.id)};
    group(drafts,p.id,item);
    const family=roots.get(p.id);
    if (item.recorded) receipts.set(family,(receipts.get(family)||0)+1);
  }
  // A revision can exist before it has a render. Traverse past such projects
  // in both directions, stopping at a fork instead of guessing a favourite.
  const earlier=new Map(), following=new Map(), branch=new Map();
  for (const id of ordered) {
    const parent=parents.get(id);
    earlier.set(id,drafts.get(parent) || earlier.get(parent));
  }
  for (const id of ordered.slice().reverse()) {
    const later=children.get(id);
    if (!later?.length) continue;
    if (later.length===1) {
      const [child]=later;
      following.set(id,drafts.get(child) || following.get(child));
      branch.set(id,drafts.has(child) ? child : branch.get(child) || child);
    }
  }
  const only=rows=>rows?.length===1 ? rows[0].id : undefined;
  for (const [id,items] of drafts) {
    const p=projects.get(id), rejected=p.shots.some(s=>s.reviewStatus==='rejected');
    // Timestamps separate independent renders, not manual copies of one file.
    const groups=new Map();
    for (const item of items) group(groups,item.created,item);
    const times=[...groups.keys()].sort((a,b)=>a-b);
    for (const [index,time] of times.entries()) {
      const bucket=groups.get(time);
      const ambiguous=bucket.length>1 || (!time && items.length>1);
      const previous=index ? groups.get(times[index-1]) : earlier.get(id);
      const later=index<times.length-1 ? groups.get(times[index+1]) : following.get(id);
      const pending=children.has(id);
      const superseded=!!(later || pending);
      const projectId=!later && pending ? branch.get(id) : undefined;
      for (const current of bucket) {
        const {movie}=current, changed=!renderMatches(p,movie);
        const linked=(receipts.get(roots.get(id))||0)>Number(current.recorded);
        if (!previous && !superseded && !p.revisionOf && !changed && !rejected && !linked && !ambiguous) continue;
        const notice=[
          rejected ? '关联项目有分镜需返工，请核对画面。':'',
          changed ? '原分镜已调整，当前草稿仍使用之前的成片。':'',
          superseded ? later?'已有后续成片，请核对版本。':'有修订项目，当前草稿仍使用旧版。':'',
          ambiguous || pending && !later && !projectId ? '有多份关联记录，请核对版本。':'',
          linked ? '其他版本已有队列或投稿记录，请先核对，避免重复发布。':''
        ].filter(Boolean).join('');
        result.set(current.id,{title:movie.title,label:superseded?'旧版':rejected?'需返工':changed?'分镜有变动':
            parents.has(id)?'修订版':previous?'后续成片':'核对版本',
          original:ambiguous?undefined:only(previous),next:ambiguous?undefined:only(later),linked,changed,superseded,projectId,notice,
          defaultTitle:p.revisionOf?movie.title?.replace(/（修订 \d+）$/u,'').trim():movie.title});
      }
    }
  }
  return result;
}
