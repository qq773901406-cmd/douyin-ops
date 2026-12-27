import { assemblyIssue } from '../shared/studio-assembly.mjs';
import { revisionTree, renderMatches } from '../shared/studio-versions.mjs';
import { reviewPlan } from './studio-review.js';
import { esc } from './workspace-ui.js';

function stepFor(project,rendered) {
  const {shots}=project;
  const step=(kind,label,index)=>({kind,label,index,shotId:shots[index]?.id});
  if (project.status==='blocked') return step('blocked','查看问题');
  if (!project.motionReference && shots.every(s=>!s.asset && s.reviewStatus!=='rejected')) return step('edit','继续编辑');
  const rejected=shots.findIndex(shot=>shot.reviewStatus==='rejected');
  if (rejected>=0) return step('rework','返工第 '+(rejected+1)+' 镜',rejected);
  const review=reviewPlan(shots);
  const index=review.findIndex(row=>row.pending);
  if (index>=0) return step('review',shots[index].reviewStatus==='clipChecked' ?
    '核对第 '+(index+1)+' 镜衔接':'验收第 '+(index+1)+' 镜',index);
  const empty=shots.findIndex(s=>!s.asset?.trim());
  if (empty>=0) return step('attach','补第 '+(empty+1)+' 镜',empty);
  const issue=assemblyIssue(project);
  if (shots.length===1 && !project.motionReference && !shots[0].cut && !shots[0].motion && !review[0].missing &&
      shots[0].reviewStatus==='approved') return step('whole','核对整片');
  if (issue) return step('check','检查分镜',issue.index);
  if (!rendered.some(movie=>renderMatches(project,movie))) return step('assemble',shots.length===1?'核对剪辑':'核对拼接');
}

// This is a shortcut to a local editor, independent of scheduling, platform
// receipts or approval. Never infer a successful render from the title alone.
export function studioResume(state,current) {
  const own=p=>p && (!p.account || p.account===state.account);
  const videos=(state.videos || []).filter(own);
  const outputs=new Map();
  for (const item of videos) {
    const id=item.editVerification?.projectId;
    if (!id) continue;
    if (!outputs.has(id)) outputs.set(id,[]);
    outputs.get(id).push(item);
  }
  const {children,projects}=revisionTree(videos);
  const rows=[];
  function visit(p,draft=false) {
    if (!own(p) || !Array.isArray(p.shots) || !p.shots.length || p.shots.length>12 ||
        p.shots.some(s=>!s || typeof s!=='object') || p.sourceProductionId || p.sourceMediaTaskId ||
        p.status==='completed' || !draft && (!p.id || !p.motionReference &&
          !p.shots.some(s=>s.asset || s.reviewStatus==='rejected'))) return;
    // An explicit newer revision takes over the reminder. A later edit of
    // the original or a local unsaved form still gets its own shortcut.
    if (!draft && children.get(p.id)?.some(id=>{
      const child=projects.get(id);
      return Date.parse(child.createdAt)>=Date.parse(p.updatedAt || p.createdAt);
    })) return;
    const saved=draft && p.id && videos.find(item=>item.id===p.id);
    if (saved?.sourceProductionId || saved?.sourceMediaTaskId) return;
    const conflict=draft && p.id && (!saved || saved.updatedAt!==p.updatedAt);
    const step=conflict ? {kind:'conflict',label:'核对暂存'} : stepFor(p,outputs.get(p.id)||[]);
    if (!step && !draft) return;
    rows.push({id:p.id || '',title:p.title || '未命名视频',draft,count:p.shots.length,
      approved:p.shots.filter(s=>s.reviewStatus==='approved').length,
      time:Date.parse(p.updatedAt || p.createdAt) || 0,...(step || {kind:'edit',label:'继续编辑'})});
  }
  if (current) visit(current,true);
  const active=rows[0]?.id;
  for (const p of videos) if (p.id!==active) visit(p);
  return rows.sort((a,b)=>Number(b.draft)-Number(a.draft)||b.time-a.time);
}

export function resumeButton(row) {
  return '<button type="button" class="button button-light" data-studio-resume="'+row.kind+
    '" data-project="'+esc(row.id)+'" data-studio-draft="'+row.draft+'" data-source-shot="'+esc(row.shotId)+'">'+
    esc(row.label)+'</button>';
}

export function resumePanel(rows) {
  if (!rows?.length) return '';
  const item=row=>'<div class="resume-item"><div>'+
    '<span>'+(row.draft?'未保存的编辑':'继续制作')+'</span>'+
    '<b>'+esc(row.title)+'</b><small>'+row.approved+' / '+row.count+' 镜已通过</small></div>'+
    resumeButton(row)+'</div>';
  const others=rows.length>1?'<details data-studio-list><summary>还有 '+(rows.length-1)+' 个项目</summary>'+
    rows.slice(1,6).map(item).join('')+
    (rows.length>6?'<button class="text-link" type="button" data-go="video">全部制作项目</button>':'')+
    '</details>':'';
  return '<section class="studio-resume" aria-label="继续制作">'+item(rows[0])+others+'</section>';
}
