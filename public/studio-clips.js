import { dialog, esc } from './workspace-ui.js';
import { fileIssue, uploadLocalVideo, videoTitle } from './local-video.js';
import { projectDetails } from './studio-import.js';
import { videoAttachment, selectedDuration } from '../shared/local-video.mjs';
import { referenceDuration } from '../workbuddy/connector/lib/motion-reference.mjs';
import { newShot, resetChangedCuts } from '../workbuddy/connector/lib/video-projects.mjs';

export function clipSlots(project) {
  const count=project.motionReference ? project.shots.length : 12;
  return Array.from({length:count},(_,i)=>i).filter(i=>!project.shots[i]?.asset?.trim());
}

export function sortedClips(files) {
  const collator = new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'});
  return [...files].sort((a,b)=>collator.compare(a.name,b.name));
}

export function namedShot(file) {
  // Deliberately ignore dates and arbitrary platform job IDs.
  const name=file.name.normalize('NFKC').replace(/\.(mp4|mov|webm)$/iu,'');
  const hit=/(?:^|[\s_.-])(?:shot|镜头|分镜)[\s_.-]*([0-9]{1,3})(?!\d)/iu.exec(name) ||
    /^第\s*(\d{1,3})\s*(?:段|镜|个镜头)/u.exec(name);
  return hit ? Number(hit[1])-1 : undefined;
}

export function placement(project,rows) {
  const available=clipSlots(project);
  if(!project.motionReference) return rows.map((_,i)=>available[i]);
  const assigned=rows.map(row=>row.slot===undefined ? namedShot(row.file) : row.slot);
  const spare=available.filter(slot=>!assigned.includes(slot));
  return assigned.map(slot=>slot??spare.shift());
}

export function clipIssue(file) {
  return fileIssue(file) || (file.size>1024**3 ? '单个镜头不能超过 1 GB。' : '');
}

export function clipPlan(project,rows) {
  const slots=clipSlots(project);
  if (!rows.length) return '请选择视频。';
  if (rows.length>slots.length) return '当前还可放入 ' + slots.length + ' 段视频，请移除多余文件。';
  const mapped=placement(project,rows);
  if(mapped.some(slot=>!slots.includes(slot))) return '有编号不在空镜头中，请重新指定镜头。';
  if(new Set(mapped).size!==mapped.length) return '多个文件指向同一镜头，请选择不同的空位。';
  if (rows.some(row=>row.problem)) return '请先移除无法使用的视频。';
  if (rows.some(row=>!row.details)) return '正在读取画面和时长…';
  const existing=project.shots.reduce((sum,s)=>sum+selectedDuration(s),0);
  const seconds = rows.reduce((n,row)=>n+row.details.duration,existing);
  if (!Number.isFinite(seconds) || seconds>120.001) return '已知素材总长超过 120 秒，请先精简。';
  return '';
}

function attachment(row) {
  const local=videoAttachment(row.result?.path,{...row.result,...row.details});
  if (!local?.duration || local.duration>120 || local.size!==row.file.size || local.fileName!==row.file.name)
    throw new Error('镜头的文件记录不完整，请重新选择。');
  return local;
}

function duplicate(project,rows,index) {
  const file=attachment(rows[index]);
  const matches = entry => entry?.sha256===file.sha256 || entry?.path===file.path;
  if (matches(project.motionReference)) return '原动作参考片不能作为生成结果，请放入替换后的镜头。';
  const existing=project.shots.findIndex(s=>s.asset===file.path || matches(videoAttachment(s.asset,s.localVideo)));
  if (existing>=0) return '与已有镜头 ' + (existing+1) + ' 重复。';
  const earlier=rows.slice(0,index).findIndex(row=>matches(row.result));
  return earlier<0 ? '' : '与「' + rows[earlier].file.name + '」重复。';
}

// Build the entire next editor in memory. Copy failures, duplicates and
// cancellation leave the existing shots (including reviews) untouched.
export function fillClips(project,rows,{aiGenerated=false,adaptRatio=false}={}) {
  const message=clipPlan(project,rows);
  if (message) throw new Error(message);
  const slots=placement(project,rows), next=structuredClone(project);
  for (const [i,row] of rows.entries()) {
    const problem=duplicate(project,rows,i);
    if (problem) throw new Error(problem);
    const file=attachment(row), index=slots[i], shot=next.shots[index] || newShot();
    const title=videoTitle(file.fileName);
    delete shot.cut;
    if (!next.title.trim()) next.title=title;
    next.shots[index]={...shot,asset:file.path,localVideo:file,reviewStatus:'pending',
      action:shot.action.trim() ? shot.action : title,seconds:shot.motion ? shot.seconds : Math.max(1,Math.round(file.duration))};
  }
  if (adaptRatio && !project.motionReference && !project.id && !project.shots.some(s=>s.asset?.trim())) {
    const {width,height,ratio}=rows[0].details;
    next.ratio=ratio || (width>height?'16:9':'9:16');
  }
  if (aiGenerated) { next.aiGenerated=true; next.contentDeclaration='ai-generated'; }
  resetChangedCuts(project.shots,next.shots);
  return next;
}

function probe(file,signal) {
  return new Promise((resolve,reject)=>{
    if (signal.aborted) { reject(signal.reason); return; }
    const video=document.createElement('video'), url=URL.createObjectURL(file);
    video.muted=true; video.playsInline=true;
    const timeout=setTimeout(()=>finish(new Error('读取超时，请核对视频文件。')),30000);
    const abort=()=>finish(signal.reason);
    function finish(error,details) {
      clearTimeout(timeout);
      signal.removeEventListener('abort',abort);
      video.onloadeddata=video.onerror=null;
      video.removeAttribute('src'); video.load();
      URL.revokeObjectURL(url);
      if (error) reject(error); else resolve(details);
    }
    signal.addEventListener('abort',abort,{once:true});
    video.onerror=()=>finish(new Error('无法预览，请转成兼容的 MP4。'));
    video.onloadeddata=()=>{
      try { finish(null,projectDetails(video)); }
      catch (error) { finish(error); }
    };
    video.preload='auto'; video.src=url;
  });
}

export function openClipBatch({project,apply,isCurrent,adaptRatio=false,files}) {
  const slots=clipSlots(project);
  const modal=dialog('批量放入分镜',`<section class="studio-clips">
    <div class="clip-picker"><button type="button" class="button button-light" data-clip-pick>选择多个视频</button>
      <input type="file" multiple accept=".mp4,.webm,.mov" hidden>
      <span>或拖放到这里 · 最多 ${slots.length} 段 · 每段 1 GB 以内</span></div>
    <p class="form-hint">${project.motionReference?'按“镜头02”或“shot-02”对应空位，无编号的按顺序补空。确认编号和动作后再放入。':
      '按文件名排序，先填空镜头，再追加分镜。已有素材和动作描述会保留。'}点击文件名可预览。</p>
    <video hidden playsinline controls preload="metadata" aria-label="待导入镜头预览"></video>
    <div data-clip-list></div>
    <label><input data-clip-ai type="checkbox">这些素材包含 AI 生成内容</label>
    <p role="status"></p><p class="form-error" role="alert"></p>
    <div class="form-actions"><button class="button button-light" data-clip-stop type="button" hidden>停止复制</button>
      <button class="button button-green" data-clip-apply type="button" disabled>复制并放入分镜</button></div>
    </section>`,{guard:()=>!transfer || confirm('停止复制并关闭？当前分镜不会改变。')});
  modal.setAttribute('aria-label','批量放入分镜');
  const $=sel=>modal.querySelector(sel), list=$('[data-clip-list]'), player=$('video');
  const choose=$('[data-clip-pick]'), input=$('[type=file]'), ai=$('[data-clip-ai]');
  const send=$('[data-clip-apply]'), stop=$('[data-clip-stop]'), status=$('[role=status]'), error=$('[role=alert]');
  let rows=[], reading, transfer, preview, url;
  const active=()=>modal.open && isCurrent();
  function clearPreview() {
    player.pause(); player.hidden=true; preview=null;
    player.removeAttribute('src'); player.load();
    if (url) URL.revokeObjectURL(url);
    url='';
  }
  function paint() {
    const issue=clipPlan(project,rows);
    const targets=placement(project,rows);
    const disabled=!!transfer;
    list.innerHTML=rows.map((row,i)=>{
      const move=(op,label,blocked,icon)=>`<button type="button" data-clip-op="${op}" aria-label="${label}第 ${i+1} 段" ${disabled || blocked ? 'disabled':''}>${icon}</button>`;
      const info=row.problem || (row.details ? Number(row.details.duration.toFixed(3))+' 秒 · '+row.details.width+' × '+row.details.height : '读取中…');
      const slot=targets[i],shot=project.shots[slot],target=referenceDuration(shot);
      const targetInfo=project.motionReference && shot?.motion ?
        '原动作 '+Number(target.toFixed(3))+' 秒'+(row.details && Math.abs(target-row.details.duration)>.001 ?
          ' · '+(target>row.details.duration?'短':'长')+' '+Number(Math.abs(target-row.details.duration).toFixed(3))+' 秒':'') : '';
      return `<div class="clip-line" data-row="${i}">
        ${project.motionReference?`<select data-clip-slot aria-label="文件 ${i+1} 对应镜头" ${disabled?'disabled':''}>
          ${slots.includes(slot)?'':'<option value="" disabled selected>请选择</option>'}
          ${slots.map(n=>'<option value="'+n+'" '+(n===slot?'selected':'')+'>镜头 '+String(n+1).padStart(2,'0')+'</option>').join('')}</select>`:
          '<b>'+String(slot+1).padStart(2,'0')+'</b>'}
        <div><button type="button" data-clip-op="preview" aria-pressed="${preview===row}" ${disabled || !row.details?'disabled':''}>${esc(row.file.name)}</button>
          <small class="${row.problem?'form-error':''}">${esc(info)}${row.result && !row.problem?' · 已复制':''}</small>
          ${targetInfo?'<small>'+esc(targetInfo)+'</small>':''}</div>
        <div>${project.motionReference?'':move('up','上移',i===0,'↑')+move('down','下移',i===rows.length-1,'↓')}${move('remove','移除',false,'×')}</div>
      </div>`;
    }).join('');
    choose.disabled=input.disabled=ai.disabled=disabled;
    send.disabled=disabled || !!issue;
    stop.hidden=!disabled;
    if (disabled) return;
    const seconds=rows.reduce((sum,row)=>sum+(row.details?.duration || 0),0);
    status.textContent=issue || '本次共 ' + rows.length + ' 段，' + Number(seconds.toFixed(3)) + ' 秒。放入后逐镜验收，暂不建稿。';
  }
  async function select(files) {
    if (!active() || transfer || !files?.length) return;
    reading?.abort(); clearPreview(); error.textContent=''; ai.checked=false;
    if (files.length>slots.length) {
      rows=[]; paint();
      error.textContent='还可放入 '+slots.length+' 段。本次选择未应用，请减少文件数量。';
      return;
    }
    const controller=reading=new AbortController();
    rows=sortedClips(files).map(file=>({file,problem:clipIssue(file)}));
    paint();
    for (const row of [...rows]) {
      if (row.problem || !rows.includes(row)) continue;
      try { row.details=await probe(row.file,controller.signal); }
      catch (e) { row.problem=e.message; }
      if (!active() || controller.signal.aborted) return;
      paint();
    }
  }
  choose.onclick=()=>input.click();
  list.onchange=event=>{
    const menu=event.target.closest('[data-clip-slot]');
    if(!menu || transfer || !active())return;
    const index=Number(menu.closest('[data-row]').dataset.row),slot=Number(menu.value);
    if(!rows[index] || !slots.includes(slot)) return;
    rows[index].slot=slot;
    paint();
    list.querySelector('[data-row="'+index+'"] select')?.focus({preventScroll:true});
  };
  input.onchange=()=>{ void select([...input.files]); input.value=''; };
  modal.addEventListener('dragover',event=>event.preventDefault());
  modal.addEventListener('drop',event=>{ event.preventDefault(); void select(event.dataTransfer?.files); });
  list.onclick=event=>{
    const button=event.target.closest('[data-clip-op]');
    if (!button || transfer || button.disabled) return;
    const i=Number(button.closest('[data-row]').dataset.row), op=button.dataset.clipOp, row=rows[i];
    if (!row) return;
    error.textContent='';
    if (op==='preview') {
      const same=preview===row;
      clearPreview();
      if (!same) {
        preview=row; player.hidden=false; player.src=url=URL.createObjectURL(row.file);
        player.scrollIntoView({block:'nearest'});
      }
    } else if (op==='remove') {
      if (preview===row) clearPreview();
      rows.splice(i,1);
      for (const r of rows) if (r.duplicate) { r.problem=''; r.duplicate=false; }
    } else {
      const to=i+(op==='up'?-1:1);
      if (rows[to]) [rows[i],rows[to]]=[rows[to],row];
    }
    paint();
  };
  stop.onclick=()=>transfer?.abort();
  send.onclick=async()=>{
    if (transfer || clipPlan(project,rows)) return;
    if (!active()) { error.textContent='项目已变化，请重新选择。'; return; }
    const controller=transfer=new AbortController();
    clearPreview(); error.textContent=''; paint();
    try {
      for (const [i,row] of rows.entries()) {
        const report=bytes=>{
          if (modal.open && !controller.signal.aborted)
            status.textContent='正在复制 '+(i+1)+' / '+rows.length+' · '+Math.floor(bytes/row.file.size*100)+'%';
        };
        if (!row.result) {
          report(0);
          row.result=await uploadLocalVideo(row.file,controller.signal,report,{finishedVideo:true});
        }
        if (controller.signal.aborted || !active()) throw new Error('项目已变化，本次分镜未保存。');
        const problem=duplicate(project,rows,i);
        if (problem) {
          row.problem=problem; row.duplicate=true;
          throw new Error('检测到重复视频，请移除重复项。原分镜未变。');
        }
      }
      apply(fillClips(project,rows,{aiGenerated:ai.checked,adaptRatio}),placement(project,rows));
      modal.close();
    } catch (e) {
      error.textContent=controller.signal.aborted?'复制已停止。原分镜未变，已复制的文件保留在本机。':e.message;
    } finally {
      transfer=null;
      if (modal.open) paint();
    }
  };
  modal.addEventListener('close',()=>{reading?.abort(); transfer?.abort(); clearPreview();},{once:true});
  if (files?.length) void select(files); else paint();
  return modal;
}
