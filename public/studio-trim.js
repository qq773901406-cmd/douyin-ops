import { dialog, esc } from './workspace-ui.js';
import { checkedCut, clipFrames, clipRate as defaultRate, shotRate, videoAttachment, pictureSeconds } from '../shared/local-video.mjs';
import { referenceDuration } from '../workbuddy/connector/lib/motion-reference.mjs';
import { decoderTime, verifyLocalVideo } from './local-video.js';
import { canEstimateOffset, offsetSuggestion } from './motion-offset.js';

export const secondsAt = (frame,clipRate=defaultRate) => Number((frame/clipRate).toFixed(3));

export function trimSelection(file,start,end,clipRate=defaultRate) {
  const total=clipFrames(file,clipRate);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start<0 || end>secondsAt(total,clipRate) || end<=start)
    throw new Error('请按先后设置入点和出点，且不要超出原视频。');
  const startFrame=Math.round(start*clipRate), endFrame=Math.round(end*clipRate);
  if (startFrame>=endFrame) throw new Error('选段至少保留一帧。');
  return checkedCut({startFrame,endFrame,sha256:file.sha256,frameRate:clipRate},file,clipRate);
}

export function motionLength(shot) {
  if(!shot?.motion) return 0;
  const rate=shotRate(shot);
  return shot.motion.frameRate===rate ? shot.motion.endFrame-shot.motion.startFrame : Math.round(referenceDuration(shot)*rate);
}

export function matchMotionLength(shot,startFrame) {
  const frames=motionLength(shot);
  const available=clipFrames(shot.localVideo,shotRate(shot));
  if(!frames || !Number.isSafeInteger(startFrame) || startFrame<0 || startFrame+frames>available)
    throw new Error('从这个入点开始没有足够画面，请前移入点或更换素材。');
  return {first:startFrame,last:startFrame+frames};
}

export function trimShot({index,shot,apply,separate=false,reference}) {
  const clipRate=shotRate(shot), stamp=frame=>secondsAt(frame,clipRate);
  const file=videoAttachment(shot.asset,shot.localVideo);
  const count=clipFrames(file,clipRate), origin=(file?.videoStartUs||0)/1e6;
  const target=motionLength(shot);
  const canEstimate=reference && shot.motion && canEstimateOffset(file,target,clipRate);
  if (count<2 || count>120*clipRate) throw new Error('此片段缺少可截取的画面，请重新选择。');
  const fields=(key,name)=>`<div class="trim-point">
    <label>${name}（秒）<input type="number" inputmode="decimal" min="0" max="${stamp(count)}" step="0.001" data-point="${key}"></label>
    <div><button type="button" data-step="-1" aria-label="${name}往前一帧">−</button>
    <button type="button" data-mark>用当前时间</button><button type="button" data-step="1" aria-label="${name}往后一帧">＋</button></div>
    </div>`;
  const title='截取镜头 '+(index+1);
  const modal=dialog(title,`<section class="studio-trim">
    <video controls playsinline preload="auto" aria-label="原片定位"></video>
    <span>${esc(file.fileName)} · 画面 ${Number(pictureSeconds(file).toFixed(3))} 秒${origin?` · 已跳过片头 ${Number(origin.toFixed(3))} 秒无画面部分`:''}</span>
    <div class="trim-timeline" aria-hidden="true"><div></div></div>
    <div class="trim-points">${fields('in','入点')}${fields('out','出点')}</div>
    <output></output><p role="alert" class="form-error"></p>
    ${shot.motion?`<div class="motion-length">
      <span>原动作 ${Number(referenceDuration(shot).toFixed(6))} 秒 · 目标 ${target} 帧</span>
      ${target>0 && count>=target?'<button type="button" class="button button-light" data-trim-match disabled>从入点取原动作时长</button>':
        '<span>画面不足，无法按原动作时长截取。</span>'}
      <span data-trim-delta></span>
      ${canEstimate?`<div class="trim-offset">
        <button type="button" class="text-link" data-estimate disabled>按画面变化估算入点</button>
        <span data-offset-status role="status">只在本机比较节奏，结果需预览核对。</span>
        <button type="button" class="button button-light" data-offset-use hidden>试用建议</button>
      </div>`:''}
    </div>`:''}
    <p class="form-hint">按每秒 ${clipRate} 帧选取，出点为下一段的开始。${separate?'选段会打开为新剪辑，原片和原草稿保留。':'原文件和计划秒数保持不变。更改后请重新验收本镜及其衔接。'}</p>
    <div class="form-actions">
      <button type="button" data-reset-cut class="button button-light">使用整段</button>
      <button type="button" data-play-cut class="button button-light" disabled>预览选段</button>
      <button type="button" data-save-cut class="button button-green" disabled>${separate?'用选段新建剪辑':'应用选段'}</button>
    </div></section>`);
  modal.setAttribute('aria-label',title);
  const $=selector=>modal.querySelector(selector);
  const video=$('video'), timeline=$('.trim-timeline div'), output=$('output'), problem=$('[role=alert]');
  const start=$('[data-point=in]'), end=$('[data-point=out]'), play=$('[data-play-cut]'), save=$('[data-save-cut]');
  const match=$('[data-trim-match]'),delta=$('[data-trim-delta]');
  const max=stamp(count);
  let ready=false, previewEnd=null, animation, loading, sequence=0;
  function read() {
    const cut=trimSelection(file,start.valueAsNumber,end.valueAsNumber,clipRate);
    return {cut,first:cut?.startFrame ?? 0,last:cut?.endFrame ?? count};
  }
  function show() {
    try {
      const {cut,first,last}=read();
      output.textContent=(cut?'保留 ':'整段 ')+stamp(last-first)+' 秒 · '+(last-first)+' 帧';
      if(delta) {
        const difference=last-first-target;
        delta.textContent=difference?'比目标'+(difference>0?'多':'少')+Math.abs(difference)+' 帧，请核对起止动作。':
          '选段已对齐目标帧数，请预览起止动作。';
      }
      timeline.style.marginLeft=first/count*100+'%';
      timeline.style.width=(last-first)/count*100+'%';
      play.disabled=!ready;
      save.disabled=!ready || separate && !cut;
      if (ready) problem.textContent='';
      return {first,last,cut};
    } catch (e) {
      output.textContent='';
      if(delta)delta.textContent='';
      problem.textContent=e.message;
      timeline.style.width='0';
      play.disabled=save.disabled=true;
    }
  }
  function stop() {
    sequence++;
    previewEnd=null;
    cancelAnimationFrame(animation);
    play.textContent='预览选段';
    video.pause();
  }
  function time(t) {
    if (!ready) return;
    stop();
    const length=pictureSeconds(file);
    video.currentTime=decoderTime(origin+Math.min(Math.max(0,t),Math.max(0,length-0.001)),origin+length);
  }
  function points(first,last) {
    start.value=stamp(first); end.value=stamp(last);
    show();
  }
  for (const field of [start,end]) {
    const group=field.closest('.trim-point');
    const set=frame=>{
      const clamped=Math.max(0,Math.min(count,frame));
      field.value=stamp(clamped);
      time((field===start?clamped:clamped-1)/clipRate);
      show();
    };
    field.oninput=()=>{stop(); show();};
    field.onchange=()=>{
      if (Number.isFinite(field.valueAsNumber) && field.valueAsNumber>=0 && field.valueAsNumber<=max)
        set(Math.round(field.valueAsNumber*clipRate));
    };
    group.querySelector('[data-mark]').onclick=()=>{
      if (ready) set(Math.round((video.currentTime-origin)*clipRate));
    };
    for (const button of group.querySelectorAll('[data-step]')) button.onclick=()=>{
      const old=field.valueAsNumber;
      if (Number.isFinite(old)) set(Math.round(old*clipRate)+Number(button.dataset.step));
    };
  }
  $('[data-reset-cut]').onclick=()=>{ points(0,count); time(0); };
  if(match)match.onclick=()=>{
    if(!ready)return;
    try {
      const {first,last}=matchMotionLength(shot,Math.round(start.valueAsNumber*clipRate));
      points(first,last);time(first/clipRate);
    } catch(error) { problem.textContent=error.message; }
  };
  const estimate=$('[data-estimate]'),use=$('[data-offset-use]'),hint=$('[data-offset-status]');
  let checking,suggestion,previous;
  if(estimate) estimate.onclick=async()=>{
    if(!ready) return;
    if(checking) { checking.abort();return; }
    const work=checking=new AbortController();
    const signal=AbortSignal.any([controller.signal,work.signal]);
    estimate.textContent='取消估算';use.hidden=true;
    hint.textContent='正在本机读取两段视频的画面变化…';
    suggestion=previous=undefined;
    try {
      signal.throwIfAborted();
      const result=await offsetSuggestion(reference,shot,signal);
      if (!ready || !modal.open || signal.aborted) return;
      if (result.issue) { hint.textContent=result.issue;return; }
      const {first,lead,tail}=result;
      suggestion=result;
      hint.textContent='建议从 '+stamp(first)+' 秒开始，去掉开头 '+lead+' 帧、结尾 '+tail+' 帧。请检查动作与方向。';
      use.textContent='试用建议';use.hidden=false;
    } catch (error) {
      if(modal.open && ready) hint.textContent=signal.aborted?'已停止，原选段保留。':error.message;
    } finally {
      checking=undefined;estimate.textContent='重新估算入点';
    }
  };
  if(use) use.onclick=()=>{
    if(!ready || !suggestion) return;
    if (previous) {
      start.value=previous.start;end.value=previous.end;
      const value=show();
      if(value) time(value.first/clipRate);
      previous=undefined;use.textContent='试用建议';
    } else {
      previous={start:start.value,end:end.value};
      points(suggestion.first,suggestion.last);
      time(suggestion.first/clipRate);
      use.textContent='恢复试用前选段';
    }
  };
  function follow() {
    if (previewEnd===null || !modal.open) return;
    if (video.ended || video.currentTime>=origin+previewEnd || document.hidden) {
      const last=previewEnd-1/clipRate;
      stop();
      if (!document.hidden) time(last);
      return;
    }
    animation=requestAnimationFrame(follow);
  }
  play.onclick=async()=>{
    if (previewEnd!==null) { stop(); return; }
    const range=show();
    if (!range || !ready) return;
    time(range.first/clipRate);
    const current=sequence;
    previewEnd=range.last/clipRate;
    play.textContent='停止预览';
    try { await video.play(); if (current===sequence) follow(); }
    catch { if (current===sequence) { stop(); problem.textContent='暂时无法播放所选范围，请检查视频。'; } }
  };
  save.onclick=()=>{
    const range=show();
    if (!range || !ready) return;
    try { stop(); apply(range.cut); modal.close(); }
    catch (e) { problem.textContent=e.message; }
  };
  function failure(message) {
    ready=false;
    if(match)match.disabled=true;
    if(estimate)estimate.disabled=true;
    clearTimeout(loading);
    stop();
    play.disabled=save.disabled=true;
    problem.textContent=message;
  }
  const controller=new AbortController();
  const url='/api/media?path='+encodeURIComponent(file.path);
  let failed=false;
  video.onloadeddata=async()=>{
    if(failed || controller.signal.aborted)return;
    try { await verifyLocalVideo(file,url,controller.signal); }
    catch(error) {if(modal.open && !controller.signal.aborted)failure(error.message);return;}
    if(!modal.open || failed || controller.signal.aborted)return;
    clearTimeout(loading);
    if (!Number.isFinite(video.duration) || Math.abs(video.duration-file.duration)>1/clipRate || !video.videoWidth)
      return failure('视频与原记录不符，请重新选择文件并验收。');
    ready=true;
    if(match)match.disabled=false;
    if(estimate)estimate.disabled=false;
    const range=show();
    if (range) time(range.first/clipRate);
  };
  video.onerror=()=>{failed=true;controller.abort();failure('本机视频无法播放，请重新选择文件。');};
  video.onended=stop;
  video.onpause=()=>{ if (video.paused && previewEnd!==null) stop(); };
  const pauseHidden=()=>{ if (document.hidden) stop(); };
  document.addEventListener('visibilitychange',pauseHidden);
  modal.addEventListener('close',()=>{
    controller.abort();
    document.removeEventListener('visibilitychange',pauseHidden);
    clearTimeout(loading); stop();
    video.onloadeddata=video.onerror=null;
    video.removeAttribute('src'); video.load();
  },{once:true});
  points(shot.cut?.startFrame ?? 0,shot.cut?.endFrame ?? count);
  loading=setTimeout(()=>{failed=true;controller.abort();failure('视频核对超时，请核对本机文件。');},90000);
  video.src=url;
  return modal;
}
