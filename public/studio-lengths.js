import { checkedCut,clipFrames,editableClip,shotRate } from '../shared/local-video.mjs';
import { referenceIssue,sameAsReference } from '../workbuddy/connector/lib/motion-reference.mjs';
import { resetChangedCuts } from '../workbuddy/connector/lib/video-projects.mjs';
import { dialog,esc } from './workspace-ui.js';
import { verifyLocalVideo } from './local-video.js';
import { motionLength } from './studio-trim.js';
import { canEstimateOffset, estimateSource, offsetSuggestion } from './motion-offset.js';

const number=i=>String(i+1).padStart(2,'0');
export function motionLengths(project) {
  if (!project.motionReference || !project.shots?.length) return [];
  const issue=referenceIssue(project);
  if (issue) throw new Error(issue);
  return project.shots.map((shot,index)=>{
    const rate=shotRate(shot),goal=motionLength(shot);
    const file=editableClip(shot.asset,shot.localVideo);
    const row={index,rate,goal,file};
    if (!file) return {...row,reason:shot.asset?'需重新选择本机视频':'还缺素材'};
    if (sameAsReference(project.motionReference,shot)) return {...row,reason:'请换成生成结果'};
    if (!goal) return {...row,reason:'原动作不足一帧，请调整切点'};
    let cut;
    try { cut=checkedCut(shot.cut,file,rate); }
    catch { return {...row,reason:'原选段已失效，请重新选择'}; }
    const first=cut?.startFrame||0, end=cut?.endFrame||clipFrames(file,rate);
    const delta=end-first-goal;
    const item={...row,first,end,delta};
    if (shot.reviewStatus==='rejected') return {...item,reason:'已退回，保留原记录'};
    if (!delta) return {...item,reason:'已对齐'};
    if (delta<0) return {...item,reason:'少 '+(-delta)+' 帧，请检查入点或更换素材'};
    const next=checkedCut({startFrame:first,endFrame:first+goal,sha256:file.sha256,frameRate:rate},file,rate);
    return {...item,next,reason:'去掉结尾 '+delta+' 帧',suggested:!cut && shot.reviewStatus==='pending'};
  });
}

export function applyLengths(project,selected,estimates=new Map()) {
  const plan=motionLengths(project);
  const changed=[...new Set(selected)];
  if (!changed.length || changed.some(i=>!Number.isInteger(i) || !plan[i]?.next))
    throw new Error('请重新核对所选分镜和原动作时长。');
  const next=structuredClone(project);
  for (const i of changed) {
    const {file,goal,rate,suggested}=plan[i];
    const result=estimates.get(i);
    if (result && (!suggested || result.sha256!==file.sha256 || result.last-result.first!==goal ||
        result.source!==project.motionReference.sha256)) throw new Error('估算时的素材或选段已变化，请重新核对。');
    next.shots[i].cut=result ? checkedCut({startFrame:result.first,endFrame:result.last,
      sha256:file.sha256,frameRate:rate},file,rate) : plan[i].next;
    next.shots[i].reviewStatus='pending';
  }
  const affected=[...changed,...resetChangedCuts(project.shots,next.shots)].sort((a,b)=>a-b);
  return {project:next,affected};
}

export function openLengthCheck({project,isCurrent,apply,edit}) {
  const plan=motionLengths(project);
  const possible=plan.filter(row=>row.next);
  const eligible=possible.filter(row=>row.suggested && canEstimateOffset(row.file,row.goal,row.rate));
  const heading='核对原动作时长';
  const modal=dialog(heading,`<section class="motion-lengths">
    <p>按每秒 ${plan[0].rate} 帧核对。默认保留当前入点，仅截掉多余的尾部。短片段和原文件保持原样。</p>
    ${project.motionReference.frameRate?'':'<p>原片没有固定剪辑帧率，目标按时间戳折算，可能存在一帧内的舍入差异。</p>'}
    ${eligible.length?`<div class="length-estimate">
      <button class="text-link" type="button" data-length-estimate>按画面变化估算所选入点</button>
      <button class="text-link" type="button" data-length-restore hidden>还原本次估算</button>
      <span data-estimate-summary>只估算待验收且未手动选段的镜头，结果可先核对。</span>
    </div>`:''}
    <div class="length-rows">${plan.map(row=>{
      const {index,first,goal,end,delta,next,reason,rate,file}=row;
      const shot=project.shots[index];
      const label=esc(file?.fileName || '镜头 '+number(index));
      const interval=first===undefined?'目标 '+goal+' 帧':(end-first)+' 帧 / 目标 '+goal+' 帧';
      const status=shot.reviewStatus==='approved'?' · 已验收':shot.cut?' · 已手动选段':'';
      const selectable=file && first!==undefined && clipFrames(file,rate)>=2;
      return `<div data-length-row="${index}">
        <label><input type="checkbox" data-length-select="${index}" ${next?'':'disabled'} ${row.suggested?'checked':''}>
        <span><b>${number(index)} · ${label}</b>
        <small>${interval}${status}</small>
        <small data-length-detail ${delta?'class="has-difference"':''}>${esc(reason)}${next?' · 入点 '+Number((first/rate).toFixed(3))+' 秒':''}</small></span></label>
        ${selectable?'<button type="button" class="text-link" data-edit-length="'+index+'">单独截取</button>':''}</div>`;
    }).join('')}</div>
    <p class="form-hint">仅预选还没验收且未截取的长镜头。时长对齐后，还要核对动作、方向和衔接。</p>
    <p role="status"></p><p class="form-error" role="alert"></p>
    <div class="form-actions"><button type="button" class="button button-light" data-dismiss>关闭</button>
      <button type="button" class="button button-green" data-length-apply ${possible.length?'':'hidden'}>应用所选截取</button></div>
  </section>`);
  modal.setAttribute('aria-label',heading);
  const controls=[...modal.querySelectorAll('[data-length-select]')];
  const send=modal.querySelector('[data-length-apply]'),status=modal.querySelector('[role=status]'),problem=modal.querySelector('[role=alert]');
  const selected=()=>controls.filter(c=>c.checked).map(c=>Number(c.dataset.lengthSelect));
  const estimate=modal.querySelector('[data-length-estimate]'),restore=modal.querySelector('[data-length-restore]');
  const report=modal.querySelector('[data-estimate-summary]');
  const estimates=new Map();
  let checking,analyzing=false,backup;
  function update() {
    const indices=selected();
    send.disabled=!indices.length || !!checking;
    if (restore) restore.disabled=!!checking;
    if(!indices.length) {
      if (estimate) estimate.disabled=true;
      status.textContent=possible.length?'请勾选要截取的镜头。':'没有可批量截取的镜头。';
      return;
    }
    if (estimate) estimate.disabled=checking ? !analyzing : !eligible.some(row=>indices.includes(row.index));
    const {affected}=applyLengths(project,indices,estimates);
    status.textContent='将截取 '+indices.length+' 镜。镜头 '+affected.map(number).join('、')+' 需要验收。';
  }
  function busy(value) {
    for (const input of controls) input.disabled=value||!plan[Number(input.dataset.lengthSelect)].next;
    for (const button of modal.querySelectorAll('[data-edit-length]')) button.disabled=value;
    update();
  }
  const detail=i=>modal.querySelector('[data-length-row="'+i+'"] [data-length-detail]');
  const isReady=()=>modal.open && isCurrent();
  if (estimate) {
    estimate.onclick=async()=>{
      if (analyzing) { checking?.abort(); return; }
      if (checking || !isReady()) return;
      const selection=selected();
      const items=eligible.filter(row=>selection.includes(row.index));
      if (!items.length) return;
      const controller=checking=new AbortController();
      const {signal}=controller;
      analyzing=true;busy(true);problem.textContent='';
      estimate.textContent='取消估算';
      try {
        report.textContent='正在核对参考片…';
        const source=await estimateSource(project.motionReference,signal);
        const results=[];
        for (const row of items) {
          if (!isReady()) throw new Error('项目已改变，请重新打开。');
          report.textContent='正在估算镜头 '+number(row.index)+' · '+(results.length+1)+' / '+items.length;
          const value=await offsetSuggestion(project.motionReference,project.shots[row.index],signal,source);
          results.push({row,value});
        }
        if (!isReady() || signal.aborted) return;
        backup??=controls.map((box,i)=>({checked:box.checked,detail:detail(i).textContent}));
        let offered=0;
        for (const {row:{index,file,rate},value} of results) {
          if (value.issue) {
            estimates.delete(index);
            controls[index].checked=false;
            detail(index).textContent='暂未勾选。'+value.issue+' 重新勾选将只截尾。';
          } else {
            estimates.set(index,{...value,sha256:file.sha256,source:source.reference.sha256});
            detail(index).textContent='建议从 '+Number((value.first/rate).toFixed(3))+' 秒开始 · 去头 '+value.lead+' 帧、去尾 '+value.tail+' 帧';
            offered++;
          }
        }
        restore.hidden=false;
        report.textContent='本次有 '+offered+' 镜可以试用。'+(items.length-offered)+' 镜无法确定，已取消勾选。请核对后再应用。';
      } catch(error) {
        if (modal.open) report.textContent=signal.aborted?'已取消，保留原选择。':error.message;
      } finally {
        analyzing=false;checking=undefined;
        if(modal.open) {estimate.textContent='按画面变化估算所选入点';busy(false);}
      }
    };
    restore.onclick=()=>{
      if (!backup || checking) return;
      estimates.clear();
      for(const [i,entry] of backup.entries()) {
        detail(i).textContent=entry.detail;
        controls[i].checked=entry.checked;
      }
      backup=undefined;restore.hidden=true;
      report.textContent='已还原估算前的选择和入点。';
      update();
    };
  }
  modal.onchange=update;
  modal.querySelector('[data-dismiss]').onclick=()=>modal.close();
  modal.addEventListener('close',()=>checking?.abort(),{once:true});
  for (const button of modal.querySelectorAll('[data-edit-length]')) button.onclick=()=>{
    if (checking || !modal.open) return;
    if (!isCurrent()) { problem.textContent='当前分镜已改变，请重新打开。';return; }
    modal.addEventListener('close',()=>{if (isCurrent()) edit(Number(button.dataset.editLength));},{once:true});
    modal.close();
  };
  send.onclick=async()=>{
    if (checking || !modal.open) return;
    const indices=selected();
    const controller=checking=new AbortController();
    problem.textContent='';busy(true);
    try {
      const check=()=>{if(!modal.open || !isCurrent()) throw new Error('项目已变化，请重新核对。');};
      check();
      for (const i of indices) {
        const {file}=plan[i];
        status.textContent='正在核对镜头 '+number(i)+' 的本机文件…';
        await verifyLocalVideo(file,'/api/media?path='+encodeURIComponent(file.path),controller.signal);
        check();
      }
      apply(applyLengths(project,indices,estimates));
      modal.close();
    } catch(error) {
      if (modal.open) problem.textContent=error.message;
    } finally {
      checking=null;
      if (modal.open) busy(false);
    }
  };
  update();
  return modal;
}
