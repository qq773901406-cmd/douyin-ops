import { filmComparison, filmShotAt } from './film-comparison.js';
import { localVideoHash } from '../shared/publish-target.mjs';

import { motionFlags as filmFlags } from '../workbuddy/connector/lib/motion-reference.mjs';
const mismatch='分镜或剪辑已变化。请先保存自己的修改，再重新对照成片。';
const stamp=us=>Number((us/1e6).toFixed(6))+' 秒';
const maxNotes=120;

export function filmNote(film,sourceTime,filmTime,flag) {
  const row=filmShotAt(film,filmTime);
  if (!row?.shotId || !filmFlags.includes(flag) || !Number.isFinite(sourceTime) || sourceTime<0 ||
      sourceTime>film.original.durationUs/1e6 || filmTime>=film.file.duration) throw new Error('请选择有效的成片画面和问题。');
  const sourceUs=Math.round(sourceTime*1e6);
  const frame=Math.min(row.cut.endFrame-1,Math.max(row.cut.startFrame,Math.floor((filmTime+.000001)*film.rate)));
  const clipFrame=row.sourceStart+frame-row.cut.startFrame;
  const text='[成片 '+stamp(Math.round(frame*1e6/film.rate))+' / 参考 '+stamp(sourceUs)+
    ' / 本镜素材 '+stamp(Math.round(clipFrame*1e6/film.rate))+'] '+flag;
  return {shotId:row.shotId,index:row.index,frame,clipFrame,sourceUs,flag,text};
}

export function verifyFilmTarget(film,project,row) {
  const shot=project?.shots?.[row?.index];
  const range=shot?.motion;
  if (!row?.shotId || project?.id!==film.projectId || project.account && project.account!==film.account ||
      project.shots.length!==film.segments.length || shot?.id!==row.shotId ||
      project.motionReference?.sha256!==film.original.sha256 ||
      (project.motionReference.videoStartUs||0)!==(film.original.videoStartUs||0) ||
      localVideoHash(shot)!==row.sourceSha256 || (shot.cut?.startFrame || 0)!==row.sourceStart ||
      shot.cut?.endFrame!==row.sourceEnd || shot.cut && shot.cut.sha256!==row.sourceSha256 ||
      ['sha256','startFrame','endFrame','startUs','endUs','frameRate'].some(k=>range?.[k]!==row.motion[k]))
    throw new Error(mismatch);
}

// Build the full edit before touching any field. A stale last shot, or a full
// note, must also leave the first shot intact. Use the known labels and times.
export function prepareFilmNotes(film,project,notes) {
  if (!Array.isArray(notes) || !notes.length || notes.length>maxNotes) throw new Error('请选择需要返工的画面。');
  const updates=new Map();
  for (const {shotId,index,frame,sourceUs,flag} of notes) {
    const row=film.segments[index];
    verifyFilmTarget(film,project,row);
    if (row.shotId!==shotId || !Number.isSafeInteger(frame) || frame<row.cut.startFrame ||
        frame>=row.cut.endFrame || !Number.isSafeInteger(sourceUs)) throw new Error(mismatch);
    const {text}=filmNote(film,sourceUs/1e6,frame/film.rate,flag);
    const prior=updates.get(index) ?? (project.shots[index].reviewNotes || '').trimEnd();
    const next=prior.split('\n').includes(text) ? prior : [prior,text].filter(Boolean).join('\n');
    if (next.length>5000) throw new Error('分镜 '+(index+1)+' 的备注将超过 5000 字，请先精简。');
    updates.set(index,next);
  }
  return updates;
}

// Session-only. Keep positions and known flag names, not editable note text,
// user paths, captions or media. Rebuild display text from this render.
export function noteCacheKey(film) {
  if (!film?.draftId || !film.projectId || !film.archive?.taskId || !film.archive.videoId) return '';
  return 'doufeng.film-notes.v1.'+JSON.stringify([film.account,film.draftId,film.projectId,
    film.archive.videoId,film.archive.taskId,film.file.sha256]);
}

function timeline(film) {
  return [film.original.sha256,film.original.videoStartUs||0,film.rate,
    film.segments.map(row=>[row.shotId,row.sourceSha256,row.sourceStart,row.sourceEnd,
      row.cut.startFrame,row.cut.endFrame,row.motion.startFrame,row.motion.endFrame,row.motion.startUs,row.motion.endUs])];
}

export function saveFilmNotes(film,rows,storage) {
  try {
    const key=noteCacheKey(film);
    if (!key || rows.length>maxNotes) return false;
    const local=storage || sessionStorage;
    if (!rows.length) local.removeItem(key);
    else local.setItem(key,JSON.stringify({timeline:timeline(film),
      points:rows.map(({index,frame,sourceUs,flag})=>[index,frame,sourceUs,flag])}));
    return true;
  } catch { return false; }
}

export function readFilmNotes(film,storage) {
  try {
    const key=noteCacheKey(film);
    if (!key) return [];
    const raw=(storage || sessionStorage).getItem(key);
    if (!raw || raw.length>64000) return [];
    const {timeline:prior,points}=JSON.parse(raw);
    if (!Array.isArray(points) || points.length>maxNotes ||
        JSON.stringify(timeline(film))!==JSON.stringify(prior)) return [];
    const seen=new Set();
    return points.map(point=>{
      if (!Array.isArray(point) || point.length!==4) throw new Error(mismatch);
      const [index,frame,sourceUs,flag]=point;
      if (![index,frame,sourceUs].every(Number.isSafeInteger)) throw new Error(mismatch);
      const row=filmNote(film,sourceUs/1e6,frame/film.rate,flag);
      if (sourceUs<film.full.startUs || sourceUs>=film.full.endUs ||
          row.index!==index || row.frame!==frame || seen.has(row.text)) throw new Error(mismatch);
      seen.add(row.text);
      return row;
    });
  } catch { return []; }
}

// A tab may contain review points that have not been transferred yet, or
// rejected shots already in the editor but not yet saved to the workspace.
// Return only counts and the jump target. Never include the review text.
export function pendingFilmReviews(state,editing,storage) {
  const result=new Map(),own=row=>row && (!row.account || row.account===state.account);
  if (!state.account || !Array.isArray(state.videos) || !state.videos.length) return result;
  const videos=new Map(state.videos.filter(own).map(p=>[p.id,p]));
  const saved=own(editing) && editing.id && videos.get(editing.id);
  const changed=saved && editing.updatedAt===saved.updatedAt && Array.isArray(editing.shots) &&
    editing.shots.some(s=>s?.reviewStatus==='rejected');
  for (const d of state.drafts || []) {
    if (!own(d) || !d.id || d.format!=='视频' || !d.sourceVideoId || !d.sourceMediaTaskId) continue;
    const projectId=videos.get(d.sourceVideoId)?.editVerification?.projectId;
    if (!projectId) continue;
    const checkEditor=changed && projectId===editing.id;
    const key=noteCacheKey({account:state.account,draftId:d.id,projectId,
      archive:{videoId:d.sourceVideoId,taskId:d.sourceMediaTaskId},file:{sha256:localVideoHash(d)}});
    // Validate full timelines only for drafts with pending work.
    if (!checkEditor) {
      try { if (!(storage || sessionStorage).getItem(key)) continue; }
      catch { continue; }
    }
    const film=filmComparison(state,d);
    if (!film?.segments) continue;
    const count=readFilmNotes(film,storage).length;
    const unsaved=checkEditor ? film.segments.filter(row=>{
      const shot=editing.shots[row.index],original=saved.shots[row.index];
      if (shot?.reviewStatus!=='rejected' || original.reviewStatus==='rejected' &&
          shot.reviewNotes===original.reviewNotes) return false;
      try { verifyFilmTarget(film,editing,row); return true; }
      catch { return false; }
    }) : [];
    if (count || unsaved.length) result.set(d.id,{
      count,projectId,shotId:unsaved[0]?.shotId,
      notice:[count ? '本标签页有 '+count+' 处返工标记尚未带回制作台。':'',
        unsaved.length ? '制作台还有 '+unsaved.length+' 镜返工修改未保存。':''].join('')
    });
  }
  return result;
}

export function filmNotesPanel(container,{film,stop,snapshot,locate,apply}) {
  const rows=readFilmNotes(film);
  let cached=!!rows.length, enabled=false;
  const find=key=>container.querySelector(key);
  container.innerHTML='<summary>记录返工问题 <span data-count></span></summary>'+
    '<p>点问题标签暂停并记下两边时间。确认带回后，涉及的分镜会在制作表单中标为需返工。原成片和草稿保持不变。</p>'+
    '<div class="film-note-flags"></div><ol></ol><button class="button button-light" type="button" data-transfer hidden></button>'+
    '<button type="button" class="text-link" data-clear-notes hidden>清空标记</button>'+
    '<p role="status"></p>';
  const status=find('[role=status]'), transfer=find('[data-transfer]'), list=find('ol');
  const clear=find('[data-clear-notes]');
  function save() {
    cached=saveFilmNotes(film,rows);
    if (rows.length && !cached) status.textContent+=' 仅本窗口有效，请在关闭前带回制作台。';
    else if (!cached) status.textContent+=' 暂时无法清除本标签页的暂存。';
  }
  function render() {
    const count=new Set(rows.map(row=>row.shotId)).size;
    find('[data-count]').textContent=count ? ' · '+count+' 镜 '+rows.length+' 处' : '';
    list.replaceChildren();
    for (const [index,row] of rows.entries()) {
      const li=document.createElement('li'), label=document.createElement('span'), remove=document.createElement('button');
      label.textContent='镜头 '+(row.index+1)+' '+row.text;
      const show=document.createElement('button');
      show.className='text-link'; show.type='button'; show.dataset.replay='';
      show.textContent='回看'; show.disabled=!enabled;
      show.setAttribute('aria-label','回看第 '+(index+1)+' 处问题');
      show.onclick=()=>{ stop(); try { locate(row); } catch (error) { status.textContent=error.message; } };
      remove.type='button';remove.className='text-link'; remove.dataset.remove='';
      remove.textContent='移除';
      remove.setAttribute('aria-label','移除第 '+(index+1)+' 处问题');
      remove.onclick=()=>{
        rows.splice(index,1); render();
        status.textContent='已移除这一处。';
        save();
        (list.querySelectorAll('[data-remove]')[Math.min(index,rows.length-1)] || find('summary')).focus();
      };
      li.append(label,show,remove);list.append(li);
    }
    transfer.textContent='带回制作台 · '+count+' 镜需返工';
    clear.hidden=transfer.hidden=!count;
    transfer.disabled=!enabled;
  }
  if (rows.length) {
    render(); container.open=true;
    status.textContent='已恢复本标签页暂存的标记。点“回看”可定位到两边原来的画面。';
  }
  clear.onclick=()=>{
    if (!rows.length || !confirm('清空这里的全部标记？已保存的分镜备注会保留。')) return;
    rows.length=0;
    status.textContent='已清空标记。';
    save(); render(); find('summary').focus();
  };
  for (const flag of filmFlags) {
    const button=document.createElement('button');
    button.className='button button-light';button.type='button';button.textContent=flag;
    button.disabled=true;
    button.onclick=()=>{
      stop();
      try {
        const row=snapshot(flag);
        if (rows.some(item=>item.shotId===row.shotId && item.text===row.text)) {
          status.textContent='这个时间点已记过同一问题。';return;
        }
        if (rows.length>=maxNotes) throw new Error('已记满 120 处，请先带回制作台。');
        rows.push(row); render();
        list.scrollTop=list.scrollHeight;
        status.textContent='已记下镜头 '+(row.index+1)+' 的问题。';
        save();
        if (cached) status.textContent+=' 已暂存到本标签页，重新打开此草稿对照可继续。';
      } catch (error) { status.textContent=error.message; }
    };
    find('.film-note-flags').append(button);
  }
  transfer.onclick=()=>{
    stop();
    try {
      if (apply(rows.slice())) { rows.length=0; save(); }
      else status.textContent='制作表单保持原样。问题仍在这里。';
    } catch (error) { status.textContent=error.message; }
  };
  return {
    ready(ready) {
      enabled=ready;
      transfer.disabled=!enabled;
      for (const button of container.querySelectorAll('.film-note-flags button, [data-replay]')) button.disabled=!enabled;
    },
    pending:()=>rows.length>0,
    unsaved:()=>rows.length>0 && !cached,
    reveal() { container.open=true; transfer.focus(); }
  };
}
