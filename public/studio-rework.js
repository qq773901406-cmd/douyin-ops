import { characterForShot } from '../workbuddy/connector/lib/character-image.mjs';
import { filmReviewMark, motionFlags, motionPrompt, referenceIssue, secondsText } from '../workbuddy/connector/lib/motion-reference.mjs';
import { shotRate } from '../shared/local-video.mjs';
import { saveMotionPack } from './motion-io.js';
import { dialog, esc } from './workspace-ui.js';

// Only translate tags in a known format, never arbitrary notes. A time out
// of range (including a changed in-point) becomes a whole-shot reminder.
export function shotFixes(shot) {
  const fixes=[], seen=new Set();
  const motion=shot.motion;
  const length=motion.endUs-motion.startUs;
  for (const line of (shot.reviewNotes || '').split(/\r?\n/u)) {
    const film=filmReviewMark(line,motion);
    const clip=/^\[原片 (\d+(?:\.\d+)?) 秒\] (\S+)$/u.exec(line);
    const flag=film?.flag || clip?.[2];
    if (!motionFlags.includes(flag)) continue;
    const rate=shotRate(shot);
    const t=film ? film.offsetUs : Math.round((Math.round(Number(clip[1])*rate)-(shot.cut?.startFrame || 0))*1e6/rate);
    const offsetUs=t>=0 && t<length ? t : undefined;
    const key=flag+'#'+offsetUs;
    if (!seen.has(key)) {
      seen.add(key);
      fixes.push(offsetUs===undefined?{flag}:{flag,offsetUs});
    }
  }
  return fixes;
}

export function reworkPlan(project) {
  const issue=referenceIssue(project);
  if (!project.motionReference || issue) throw new Error(issue || '请先绑定原动作。');
  return project.shots.flatMap((shot,index)=>{
    if (shot.reviewStatus!=='rejected') return [];
    const {motion}=shot, fixes=shotFixes(shot);
    return [{index,fixes,image:!!characterForShot(project,shot),
      number:String(index+1).padStart(2,'0'),seconds:secondsText(motion.endUs-motion.startUs)}];
  });
}

export function openReworkPack({project,isCurrent}) {
  const plan=reworkPlan(project);
  if (!plan.length) throw new Error('没有需返工的镜头。');
  const label='导出返工镜头';
  const modal=dialog(label,'<section class="motion-lengths studio-rework">'+
    '<p>只导出勾选的静音原动作和对应提示词。文件名沿用原编号，手写验收备注和旧结果保留在本机。</p>'+
    '<div class="rework-rows">'+plan.map(({number,index,seconds,fixes,image})=>
      '<article data-rework-row="'+index+'">'+
        '<label><input type="checkbox" data-include checked><strong>镜头 '+number+' · '+seconds+' 秒</strong>'+
        '<span>'+(image?'已关联角色图':'需另选角色图')+'</span></label>'+
        (fixes.length?'<div class="rework-flags">'+fixes.map((fix,i)=>
          '<label><input type="checkbox" data-fix="'+i+'" '+(i<24?'checked':'')+'>'+
          (fix.offsetUs===undefined?'全段':secondsText(fix.offsetUs)+' 秒')+' · '+esc(fix.flag)+'</label>').join('')+
          '</div>':'<small>未识别到问题标签，保留原动作要求。</small>')+
        (fixes.length>24?'<p>本镜仅预选前 24 处，请核对后再导出。</p>':'')+
        '<details><summary>查看提示词</summary><p></p></details></article>').join('')+'</div>'+
    '<label data-images><input type="checkbox" checked>附上已关联的本机角色图</label>'+
    '<p class="form-hint">时间相对每段原动作。请核对标签，取消勾选可去掉相应的提示语。仅在本机打包，不调用生成服务。</p>'+
    '<p role="status"></p><p role="alert" class="form-error"></p>'+
    '<div class="form-actions"><button class="button button-light" data-close-pack type="button">关闭</button>'+
    '<button class="button button-green" data-save-pack type="button">导出</button></div></section>');
  modal.setAttribute('aria-label',label);
  const find=key=>modal.querySelector(key);
  const problem=find('[role=alert]'), status=find('[role=status]'), save=find('[data-save-pack]'), close=find('[data-close-pack]');
  const images=find('[data-images]'),refs=images.querySelector('input');
  let current;
  function preview() {
    const selection=[];
    let count=0, invalid='';
    for (const row of plan) {
      const node=find('[data-rework-row="'+row.index+'"]');
      const include=node.querySelector('[data-include]'), detail=node.querySelector('details');
      include.disabled=!!current;
      node.querySelectorAll('[data-fix]').forEach(input=>input.disabled=!!current || !include.checked);
      detail.hidden=!include.checked;
      if (!include.checked) continue;
      const fixes=Array.from(node.querySelectorAll('[data-fix]:checked'),input=>row.fixes[Number(input.dataset.fix)]);
      const text=detail.querySelector('p');
      try {
        text.textContent=motionPrompt(project,row.index,{fixes});
      } catch (error) {
        text.textContent=error.message;
        invalid='镜头 '+row.number+' · '+error.message;
      }
      selection.push({index:row.index,fixes});
      if (row.image) count++;
    }
    refs.disabled=!!current;images.hidden=!count;
    save.disabled=!!current || !selection.length || !!invalid;
    save.textContent=current?'正在打包…':'导出 '+selection.length+' 段';
    close.textContent=current?'取消导出':'关闭';
    problem.textContent=invalid;
    return selection;
  }
  preview();
  modal.addEventListener('change',()=>{ status.textContent='';preview(); });
  close.onclick=()=>modal.close();
  modal.addEventListener('close',()=>current?.abort(),{once:true});
  save.onclick=async()=>{
    if (current) return;
    try {
      if (!isCurrent()) throw new Error('制作表单已变化，请重新打开。');
      const selection=preview();
      if (save.disabled) return;
      current=new AbortController();
      preview();
      status.textContent='核对原片并导出静音片段…';
      const name=await saveMotionPack(project,current.signal,!images.hidden && refs.checked,selection);
      status.textContent='已请求下载 '+name+'。新结果请按原编号放回，重新验收后再拼接。';
    } catch (error) {
      status.textContent=error.name==='AbortError'?'已取消。':error.message;
    } finally { current=null;preview(); }
  };
  return modal;
}
