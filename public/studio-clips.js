import { dialog, esc } from './workspace-ui.js';
import { fileIssue, uploadLocalVideo, videoTitle, verifyLocalVideo } from './local-video.js';
import { clipLibrary, libraryPanel, libraryRow, checkLibrary } from './studio-library.js';
import { projectDetails } from './studio-import.js';
import { videoAttachment, selectedDuration, pictureSeconds, pictureInterval } from '../shared/local-video.mjs';
import { referenceDuration } from '../workbuddy/connector/lib/motion-reference.mjs';
import { copyVideo, newShot, resetChangedCuts } from '../workbuddy/connector/lib/video-projects.mjs';

export function clipSlots(project,rework=false) {
  if (rework) {
    if (!project.motionReference || project.sourceProductionId || project.sourceMediaTaskId || project.status==='completed') return [];
    return project.shots.flatMap((shot,i)=>shot.reviewStatus==='rejected' ? [i] : []);
  }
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

export function placement(project,rows,rework=false) {
  const available=clipSlots(project,rework);
  if(!project.motionReference) return rows.map((_,i)=>available[i]);
  const assigned=rows.map(row=>row.slot===undefined ? namedShot(row.file) : row.slot);
  if (rework) return assigned;
  const spare=available.filter(slot=>!assigned.includes(slot));
  return assigned.map(slot=>slot??spare.shift());
}

export function clipIssue(file) {
  return fileIssue(file) || (file.size>1024**3 ? '单个镜头不能超过 1 GB。' : '');
}

export function clipPlan(project,rows,rework=false) {
  const slots=clipSlots(project,rework);
  if (!rows.length) return '请选择视频。';
  if (rows.length>slots.length) return '当前还可放入 ' + slots.length + ' 段视频，请移除多余文件。';
  const mapped=placement(project,rows,rework);
  if(mapped.some(slot=>!slots.includes(slot))) return rework ?
    '请选择已标为需返工的镜头。没有编号时，请手动对应。' : '有编号不在空镜头中，请重新指定镜头。';
  if(new Set(mapped).size!==mapped.length) return '多个文件指向同一镜头，请选择不同的编号。';
  if (rows.some(row=>row.problem)) return '请先移除无法使用的视频。';
  if (rows.some(row=>!row.details)) return '正在读取画面和时长…';
  const existing=project.shots.reduce((sum,s,i)=>sum+(mapped.includes(i)?0:selectedDuration(s)),0);
  const seconds = rows.reduce((n,row)=>n+pictureSeconds(row.details),existing);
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
export function fillClips(project,rows,{aiGenerated=false,adaptRatio=false,rework=false,titles=[]}={}) {
  const message=clipPlan(project,rows,rework);
  if (message) throw new Error(message);
  const slots=placement(project,rows,rework), next=structuredClone(project);
  for (const [i,row] of rows.entries()) {
    const problem=duplicate(project,rows,i);
    if (problem) throw new Error(problem);
    const file=attachment(row), index=slots[i], shot=next.shots[index] || newShot();
    const title=videoTitle(file.fileName);
    delete shot.cut;
    if (!next.title.trim()) next.title=title;
    next.shots[index]={...shot,asset:file.path,localVideo:file,reviewStatus:'pending',
      action:shot.action.trim() ? shot.action : title,seconds:shot.motion ? shot.seconds : Math.max(1,Math.round(pictureSeconds(file)))};
  }
  if (adaptRatio && !project.motionReference && !project.id && !project.shots.some(s=>s.asset?.trim())) {
    const {width,height,ratio}=rows[0].details;
    next.ratio=ratio || (width>height?'16:9':'9:16');
  }
  if (aiGenerated || rows.some(row=>row.declaration==='ai-generated')) {
    next.aiGenerated=true; next.contentDeclaration='ai-generated';
  } else if (!next.aiGenerated && !next.contentDeclaration && rows.some(row=>row.declaration==='external-source'))
    next.contentDeclaration='external-source';
  resetChangedCuts(project.shots,next.shots);
  if (rework && project.id) {
    // Keep the prior project, source timeline, rendered video and draft intact.
    // Only a new editable project may point at the replacement files.
    const variant=copyVideo(next);
    const base=(next.title.replace(/（修订 \d+）$/u,'').trim() || '原动作').slice(0,105);
    const used=new Set([next.title,...titles]);
    let n=2;
    while (used.has(base+'（修订 '+n+'）')) n++;
    variant.title=base+'（修订 '+n+'）';
    variant.revisionOf=project.id;
    variant.shots=next.shots.map((shot,i)=>({...shot,id:variant.shots[i].id}));
    variant.status='producing';
    return variant;
  }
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

export function openClipBatch({project,apply,isCurrent,adaptRatio=false,files,library,rework=false,titles=[]}) {
  const slots=clipSlots(project,rework);
  const heading=rework?'换入返工结果':library?'本机素材库':'批量放入分镜';
  const modal=dialog(heading,`<section class="studio-clips">
    ${library?'<div class="clip-library"></div>':''}
    <div class="clip-picker" ${library?'hidden':''}><button type="button" class="button button-light" data-clip-pick>选择多个视频</button>
      <input type="file" multiple accept=".mp4,.webm,.mov" hidden>
      <span>或拖放到这里 · 最多 ${slots.length} 段 · 每段 1 GB 以内</span></div>
    <p class="form-hint">${rework?
      '只替换需返工的镜头。按文件名中的“镜头02”或“shot-02”匹配编号。请核对新旧文件，替换后重验本镜和相邻衔接。'+
      (project.id?'保存时新建修订项目，保留原项目和旧草稿。':'仅更新当前未保存的分镜表单。'):
      project.motionReference?'按“镜头02”或“shot-02”对应空位，无编号的按顺序补空。确认编号和动作后再放入。':
      library?'按选用顺序填空镜头，可上下调整。':'按文件名排序，先填空镜头，再追加分镜。已有素材和动作描述会保留。'}点击文件名可预览。${library?'复用完整原文件，原截取、验收和投稿记录不会转移。':''}</p>
    <video hidden playsinline controls preload="metadata" aria-label="待导入镜头预览"></video>
    <div data-clip-list></div>
    <label><input data-clip-ai type="checkbox">这些素材包含 AI 生成内容</label>
    <p role="status"></p><p class="form-error" role="alert"></p>
    <div class="form-actions"><button class="button button-light" data-clip-stop type="button" hidden>${library?'停止核对':'停止复制'}</button>
      <button class="button button-green" data-clip-apply type="button" disabled>${rework?project.id?'换入并建立修订版':'换入所选镜头':library?'核对并放入分镜':'复制并放入分镜'}</button></div>
    </section>`,{guard:()=>!transfer || library || confirm('停止复制并关闭？当前分镜不会改变。')});
  modal.setAttribute('aria-label',heading);
  const $=sel=>modal.querySelector(sel), list=$('[data-clip-list]'), player=$('video');
  const choose=$('[data-clip-pick]'), input=$('[type=file]'), ai=$('[data-clip-ai]');
  const send=$('[data-clip-apply]'), stop=$('[data-clip-stop]'), status=$('[role=status]'), error=$('[role=alert]');
  let rows=[], reading, transfer, preview, url, userAI=false;
  const active=()=>modal.open && isCurrent();
  const mediaUrl=file=>'/api/media?path='+encodeURIComponent(file.path);
  const renderLibrary=library && libraryPanel($('.clip-library'),clipLibrary(library(),project),{
    toggle(entry) {
      if (!active() || transfer) return;
      const index=rows.findIndex(row=>row.result.sha256===entry.file.sha256);
      if(index>=0) rows.splice(index,1);
      else if(rows.length<slots.length) rows.push(libraryRow(entry));
      error.textContent='';paint();
    },
    preview(entry) { if(active() && !transfer) previewFile(libraryRow(entry)); }
  });
  ai.onchange=()=>{ userAI=ai.checked; };
  function previewFile(row) {
    const same=preview===row || row.library && preview?.result?.sha256===row.result.sha256;
    clearPreview();
    if (!same) {
      preview=row;player.hidden=false;
      player.src=row.library?mediaUrl(row.result):(url=URL.createObjectURL(row.file));
      player.scrollIntoView({block:'nearest'});
    }
  }
  player.onerror=()=>{ if(preview && player.error) error.textContent='无法预览该素材，请确认本机文件仍可读取。'; };
  function clearPreview() {
    player.pause(); player.hidden=true; preview=null;
    player.removeAttribute('src'); player.load();
    if (url) URL.revokeObjectURL(url);
    url='';
  }
  function paint() {
    const issue=clipPlan(project,rows,rework);
    const targets=placement(project,rows,rework);
    const disabled=!!transfer;
    list.innerHTML=rows.map((row,i)=>{
      const move=(op,label,blocked,icon)=>`<button type="button" data-clip-op="${op}" aria-label="${label}第 ${i+1} 段" ${disabled || blocked ? 'disabled':''}>${icon}</button>`;
      const seconds=pictureSeconds(row.details);
      const info=row.problem || (row.details ? Number(seconds.toFixed(3))+' 秒 · '+row.details.width+' × '+row.details.height : '读取中…');
      const slot=targets[i],shot=project.shots[slot],target=referenceDuration(shot);
      const targetInfo=project.motionReference && shot?.motion ?
        '原动作 '+Number(target.toFixed(3))+' 秒'+(row.details && Math.abs(target-seconds)>.001 ?
          ' · '+(target>seconds?'短':'长')+' '+Number(Math.abs(target-seconds).toFixed(3))+' 秒':'') : '';
      return `<div class="clip-line" data-row="${i}">
        ${project.motionReference?`<select data-clip-slot aria-label="文件 ${i+1} 对应镜头" ${disabled?'disabled':''}>
          ${slots.includes(slot)?'':'<option value="" disabled selected>请选择</option>'}
          ${slots.map(n=>'<option value="'+n+'" '+(n===slot?'selected':'')+'>镜头 '+String(n+1).padStart(2,'0')+'</option>').join('')}</select>`:
          '<b>'+String(slot+1).padStart(2,'0')+'</b>'}
        <div><button type="button" data-clip-op="preview" aria-pressed="${preview===row}" ${disabled || !row.details?'disabled':''}>${esc(row.file.name)}</button>
          <small class="${row.problem?'form-error':''}">${esc(info)}${row.result && !row.problem?(row.library?' · 本机复用':' · 已复制'):''}</small>
          ${rework && slots.includes(slot)?'<small>将替换 '+esc(shot.localVideo?.fileName || '镜头 '+(slot+1))+'</small>':''}
          ${targetInfo?'<small>'+esc(targetInfo)+'</small>':''}</div>
        <div>${project.motionReference?'':move('up','上移',i===0,'↑')+move('down','下移',i===rows.length-1,'↓')}${move('remove','移除',false,'×')}</div>
      </div>`;
    }).join('');
    choose.disabled=input.disabled=disabled;
    const locked=project.aiGenerated || project.contentDeclaration==='ai-generated' || rows.some(row=>row.declaration==='ai-generated');
    if (locked) ai.checked=true;
    ai.disabled=disabled || locked;
    if(library) { ai.checked=locked || userAI; renderLibrary(rows,disabled,slots.length); }
    send.disabled=disabled || !!issue;
    stop.hidden=!disabled;
    if (disabled) return;
    const seconds=rows.reduce((sum,row)=>sum+(pictureSeconds(row.details) || 0),0);
    status.textContent=library && !rows.length?'可选 '+slots.length+' 段，选用时核对原文件，无需重新复制。':
      issue || '本次共 ' + rows.length + ' 段，' + Number(seconds.toFixed(3)) + ' 秒。放入后逐镜验收，暂不建稿。';
  }
  async function select(files) {
    if (library || !active() || transfer || !files?.length) return;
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
      previewFile(row);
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
    if (transfer || clipPlan(project,rows,rework)) return;
    if (!active()) { error.textContent='项目已变化，请重新选择。'; return; }
    const controller=transfer=new AbortController();
    clearPreview(); error.textContent=''; paint();
    try {
      for (const [i,row] of rows.entries()) {
        const report=bytes=>{
          if (modal.open && !controller.signal.aborted)
            status.textContent='正在复制 '+(i+1)+' / '+rows.length+' · '+Math.floor(bytes/row.file.size*100)+'%';
        };
        if (library) {
          status.textContent='正在核对 '+(i+1)+' / '+rows.length+' · '+row.file.name;
          try { await verifyLocalVideo(row.result,mediaUrl(row.result),controller.signal); }
          catch (e) { throw new Error(row.file.name+' · '+e.message); }
        } else if (!row.result) {
          report(0);
          row.result=await uploadLocalVideo(row.file,controller.signal,report,{finishedVideo:true});
          Object.assign(row.details,pictureInterval(row.details.duration,row.result.timing));
        }
        if (controller.signal.aborted || !active()) throw new Error('项目已变化，本次分镜未保存。');
        const problem=duplicate(project,rows,i);
        if (problem) {
          row.problem=problem; row.duplicate=true;
          throw new Error('检测到重复视频，请移除重复项。原分镜未变。');
        }
      }
      if(library) checkLibrary(rows,clipLibrary(library(),project));
      apply(fillClips(project,rows,{aiGenerated:ai.checked,adaptRatio,rework,titles}),placement(project,rows,rework));
      modal.close();
    } catch (e) {
      error.textContent=controller.signal.aborted?(library?'已停止核对，原分镜未变。':'复制已停止。原分镜未变，已复制的文件保留在本机。'):e.message;
    } finally {
      transfer=null;
      if (modal.open) paint();
    }
  };
  modal.addEventListener('close',()=>{reading?.abort(); transfer?.abort(); clearPreview();},{once:true});
  if (files?.length) void select(files); else paint();
  return modal;
}
