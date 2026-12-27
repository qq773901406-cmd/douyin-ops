import { dialog, esc } from './workspace-ui.js';
import { fileIssue, uploadLocalVideo, videoTitle } from './local-video.js';
import { motionTime, secondsText, motionPrompt } from '../workbuddy/connector/lib/motion-reference.mjs';
import { suggestCuts, suggestBeats, nearestFrame, frameAt, motionRanges, savedTimeline, canReviseMotion, reviseMotion, canFillBrief } from './motion-timeline.js';
import { analyzeMotion, saveMotionClip, saveMotionPack } from './motion-io.js';
import { characterForShot } from '../workbuddy/connector/lib/character-image.mjs';

const stamp=us=>Number((us/1e6).toFixed(3));
const b=(key,text)=>'<button type="button" data-motion="'+key+'">'+text+'</button>';
const faces=['抱头','歪头','张嘴','放爪','伸爪','收回'];
const duet={
  subject:'前景黑白猫替换为橘猫，原橘猫替换为布偶猫。',
  visualIdentity:'橘猫保留暖橘色虎斑和白色口鼻，布偶猫保留蓝眼睛、深色耳朵和浅色长毛。两只猫始终各自跟随对应原角色，身体前后关系不变，只出现自然猫爪。'
};

function layout(project) {
  return `<div class="motion-tools">
    <div class="motion-row motion-source"><button class="button button-light" type="button" data-motion="choose">选择本机原片</button>
      <input type="file" hidden accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov" data-motion-file>
      <span data-motion-info>支持 MP4、MOV、WebM，最长 120 秒，最大 1 GB。</span>
    </div>
    <div data-motion-progress role="status" aria-live="polite"></div>
    <div data-motion-error role="alert"></div>
    <p class="motion-empty">本机解码后按画面变化建议切点。你可以逐帧调整，标出重要动作，再为每段导出静音视频和替换提示词。原片会复制到本机素材库，整个过程无需平台积分。</p>
    <div class="motion-body" hidden>
      <div class="motion-left">
        <video playsinline controls muted preload="auto" aria-label="原片预览"></video>
        <span class="motion-warning" data-motion-playback></span>
        <div class="motion-row motion-clock">
          ${b('prev','上一帧')}${b('next','下一帧')}
          <label><input aria-label="原片时间（秒）" type="number" min="0" step="any" inputmode="decimal" data-motion-seconds> 秒</label>
          <output data-motion-frame></output>
        </div>
        <div class="motion-graph"><canvas aria-hidden="true" height="80" width="960"></canvas>
          <input type="range" min="0" value="0" step="1" aria-label="定位原片帧" data-motion-slider></div>
        <div class="motion-row motion-edit">
          ${b('cut','在此切开')}${b('start','从这帧开始')}${b('end','用到这帧')}${b('all','恢复全长')}
        </div>
        <div class="motion-note">
          <div class="motion-row"><input data-motion-note placeholder="标记动作，可选填方向或姿势" aria-label="动作标记" maxlength="160">
            ${b('mark','标记此帧')}</div>
          <div class="motion-row motion-tags">${faces.map(note=>'<button type="button" data-quick-note="'+note+'">'+note+'</button>').join('')}</div>
        </div>
        <div class="motion-tags motion-marks" data-motion-marks></div>
        <details class="motion-hints">
          <summary data-motion-advice></summary>
          <span>点时间回看原片。加入后，提示词会要求对齐这些帧。画面变化也可能来自运镜，具体动作请看过后补充。</span>
          <div class="motion-row motion-tags" data-motion-hints></div>
          <div class="motion-row">${b('accept','加入建议时间点')}${b('undo','撤销未改写的建议')}</div>
        </details>
      </div>
      <div class="motion-right">
        <div class="motion-row"><strong>角色替换</strong>${b('duet','套用双猫示例')}</div>
        <textarea data-motion-subject aria-label="角色对应关系" rows="2" maxlength="5000" placeholder="写清哪个角色换成谁，例如前景黑白猫换成橘猫">${esc(project.subject)}</textarea>
        <details><summary>外观与连续性要求</summary>
          <textarea data-motion-identity aria-label="外观要求" rows="3" maxlength="5000" placeholder="保持毛色、体型、道具位置一致">${esc(project.visualIdentity)}</textarea>
        </details>
        <div class="motion-row motion-config"><strong data-motion-total></strong>
          <select aria-label="切点灵敏度" data-motion-level>
            <option value="few">少切</option><option value="normal" selected>标准</option><option value="more">多切</option>
          </select>${b('detect','重新建议')}${b('clear','合为一段')}</div>
        <span>按画面变化建议切点，可手动增减。每个项目最多 12 段，出点属于下一段。</span>
        <div data-motion-ranges></div>
        <div data-motion-copy hidden><label>替换提示词<textarea aria-label="替换提示词" rows="5" readonly></textarea></label>
          <span>在视频编辑工具中同时选择导出的片段和角色图，提交前核对预览与费用。</span></div>
      </div>
    </div>
    <div class="motion-row motion-footer" hidden>
      <span data-motion-change></span>
      <label hidden data-pack-characters><input type="checkbox" checked><span></span></label>
      <button type="button" class="button button-light" data-motion="pack">导出全部片段与提示词</button>
      <button type="button" class="button button-green" data-motion="apply">建立分镜</button>
    </div>
  </div>`;
}

function drawWave(canvas,{differences,reference},points,notes,frame) {
  const ctx=canvas.getContext('2d'), w=canvas.width,h=canvas.height;
  const x=n=>Math.round(n/Math.max(reference.frames-1,1)*(w-4));
  ctx.clearRect(0,0,w,h);
  const max=Math.max(150,...differences);
  const bars=new Array(w/4).fill(0);
  differences.forEach((n,i)=>{const bar=Math.floor(x(i)/4);bars[bar]=Math.max(bars[bar],n);});
  ctx.fillStyle='#81ab91';
  bars.forEach((height,i)=>ctx.fillRect(i*4,h,3,-Math.max(3,Math.round(height*(h-12)/max))));
  ctx.fillStyle='rgba(235,237,235,.85)';
  ctx.fillRect(0,0,x(points[0]),h);ctx.fillRect(x(points.at(-1)),0,w,h);
  ctx.fillStyle='#225939';points.forEach(n=>ctx.fillRect(Math.min(w-4,x(n)),0,4,h));
  ctx.fillStyle='#dc773c';notes.forEach(({frame:n})=>ctx.fillRect(x(n)-3,0,12,13));
  ctx.fillStyle='#142320';ctx.fillRect(x(frame),0,4,h);
}

export function openMotionEditor({project,isCurrent,apply,index}) {
  let dirty=false, busy=false, scan, points=[],notes=[], current=0, ready=false, stopAt, animation;
  const controller=new AbortController(), {signal}=controller;
  const modal=dialog('按原片拆镜',layout(project),{wide:true,guard:()=>!dirty || confirm('尚未应用切点或标记，放弃本次修改？')});
  modal.classList.add('motion-dialog');
  modal.setAttribute('aria-label','按原片拆镜');
  const $=selector=>modal.querySelector(selector);
  const control=key=>$('[data-motion="'+key+'"]');
  const video=$('video'), file=$('[data-motion-file]'), seconds=$('[data-motion-seconds]'), slider=$('[data-motion-slider]');
  const note=$('[data-motion-note]'), marks=$('[data-motion-marks]'), list=$('[data-motion-ranges]');
  let suggestions=[],added=new Set();
  const subject=$('[data-motion-subject]'), identity=$('[data-motion-identity]');
  const progress=$('[data-motion-progress]'), error=$('[data-motion-error]'), copy=$('[data-motion-copy]');
  function check(){
    if(!modal.open || signal.aborted || !isCurrent()) throw new Error('制作项目已变化，请关闭后重新打开。');
  }
  function run(action) {
    if(busy || !modal.open) return;
    error.textContent='';progress.textContent='';
    Promise.resolve().then(()=>{check();return action();}).catch(problem=>{
      if(modal.open && !signal.aborted){progress.textContent='';error.textContent=problem.message;}
    });
  }
  function lock(value) {
    busy=value;
    modal.setAttribute('aria-busy',String(value));
    modal.querySelectorAll('.motion-tools :is(button,textarea,select,input)').forEach(el=>{el.disabled=value;});
    if(!value && scan) updatePosition();
  }
  function hidePrompt(){copy.hidden=true;copy.querySelector('textarea').value='';}
  function ranges(){return motionRanges(scan,points,notes);}
  function options() {
    const same=project.motionReference?.sha256===scan.reference.sha256;
    return {scan,points,notes,subject:subject.value,visualIdentity:identity.value,
      title:(same?project.title:videoTitle(scan.reference.fileName)) || '原动作替换'};
  }
  function updatePosition() {
    const now=scan.timesUs[current], frameCount=scan.reference.frames;
    slider.value=current;
    if(document.activeElement!==seconds) seconds.value=secondsText(now);
    $('[data-motion-frame]').textContent='第 '+(current+1)+' / '+frameCount+' 帧';
    control('prev').disabled=busy || !current;
    control('next').disabled=busy || current===frameCount-1;
    control('start').disabled=busy || current>=points.at(-1) || current===points[0];
    control('end').disabled=busy || current<points[0] || current+1===points.at(-1);
    const inside=current>=points[0] && current<points.at(-1);
    const exists=points.includes(current) && current!==points[0] && inside;
    control('cut').textContent=exists?'移除此切点':'在此切开';
    control('cut').disabled=busy || !inside || current===points[0] || (!exists && points.length>=13);
    control('mark').disabled=busy || !inside;
    control('mark').textContent=notes.some(beat=>beat.frame===current)?'更新标记':'标记此帧';
    modal.querySelectorAll('[data-quick-note]').forEach(el=>{el.disabled=busy || !inside;});
    for(const [index,row] of [...list.children].entries()) {
      row.classList.toggle('here',current>=points[index] && current<points[index+1]);
    }
    drawWave($('canvas'),scan,points,notes,current);
  }
  function showHints(clips) {
    // Only undo the exact entries inserted here. Manually re-marked frames
    // are different entries, even if the new note is blank.
    added=new Set(notes.filter(row=>added.has(row)));
    suggestions=added.size?[]:suggestBeats(scan,clips);
    const count=suggestions.length;
    $('[data-motion-advice]').textContent=added.size?'已加入 '+added.size+' 个建议时间点':
      count?'可回看 '+count+' 处画面变化':notes.length>=12?'已标记 12 处或更多，单镜可继续手动标记':'暂未找到其他明显变化';
    $('[data-motion-hints]').innerHTML=suggestions.map(({frame,index})=>
      '<button type="button" data-jump="'+frame+'">第 '+(index+1)+' 段 · '+stamp(scan.timesUs[frame])+' 秒</button>').join('');
    control('accept').hidden=!count;
    control('undo').hidden=!added.size;
  }
  function refresh() {
    const clips=ranges();
    showHints(clips);
    hidePrompt();
    $('[data-motion-total]').textContent=clips.length+' 段 · '+motionTime(scan.timesUs[points.at(-1)]-scan.timesUs[points[0]]);
    const revise=canReviseMotion(project,scan,points);
    const local=revise || !project.id && !project.asset && !project.motionReference ||
      project.motionReference?.sha256===scan.reference.sha256;
    const art=local?clips.map((_,i)=>characterForShot(project,revise ? project.shots[i] : null)).filter(Boolean):[];
    const include=$('[data-pack-characters]');
    include.hidden=!art.length;
    include.querySelector('span').textContent='附带本机角色图（'+new Set(art.map(file=>file.sha256)).size+' 张，覆盖 '+art.length+' 段）';
    control('apply').textContent=revise?'应用标记与角色':'建立分镜';
    $('[data-motion-change]').textContent=revise?'保留当前素材与脚本，修改过的镜头需要重新验收。':
      canFillBrief(project)?'保留当前标题、角色图、风格与备注，按原片建立分镜。':
      '建立新的制作项目。已有项目的素材和验收记录不会带入。';
    marks.innerHTML=notes.map(({frame,note})=>`<span><button type="button" data-jump="${frame}">${stamp(scan.timesUs[frame])}s · ${esc(note||'动作')}</button>
      <button type="button" data-unmark="${frame}" aria-label="移除第 ${frame+1} 帧标记">×</button></span>`).join('');
    list.innerHTML=clips.map((clip,i)=>`<section>
      <div class="motion-row"><button type="button" class="motion-jump" data-jump="${clip.startFrame}" aria-label="定位第 ${i+1} 段开始">
        ${String(i+1).padStart(2,'0')}　${stamp(clip.startUs)}–${stamp(clip.endUs)} 秒</button>
        <span>${clip.endFrame-clip.startFrame} 帧${clip.beats.length?' · '+clip.beats.length+' 个标记':''}</span></div>
      <div class="motion-row">
        <button type="button" data-preview="${i}">预览</button>
        <button type="button" data-export="${i}">导出静音片段</button>
        <button type="button" data-prompt="${i}">替换提示词</button>
        ${i?'<button type="button" data-join="'+i+'">并入上段</button>':''}
      </div></section>`).join('');
    updatePosition();
  }

  function stop() {stopAt=undefined;cancelAnimationFrame(animation);video.pause();}
  const relativeTime=()=>Math.max(0,Math.round(video.currentTime*1e6)-(scan.reference.videoStartUs||0));
  function positionPreview() {
    const start=scan.timesUs[current], span=scan.timesUs[current+1]-start;
    // Seek just inside the requested frame, not across a rounding boundary.
    video.currentTime=((scan.reference.videoStartUs||0)+start+Math.min(1000,span/4))/1e6;
  }
  function seek(frame) {
    stop();
    current=Math.max(0,Math.min(scan.reference.frames-1,frame));
    if(ready) positionPreview();
    seconds.value=secondsText(scan.timesUs[current]);
    updatePosition();
  }
  function tick() {
    if(!modal.open || !scan || video.paused) return;
    const us=relativeTime();
    const end=stopAt??scan.reference.frames;
    if(us>=scan.timesUs[end]) { seek(end-1); return; }
    const frame=frameAt(scan.timesUs,us);
    if(frame!==current) {current=frame;updatePosition();}
    animation=requestAnimationFrame(tick);
  }
  video.addEventListener('play',()=>{cancelAnimationFrame(animation);tick();});
  video.addEventListener('pause',()=>{stopAt=undefined;cancelAnimationFrame(animation);});
  video.addEventListener('seeked',()=>{
    if(!modal.open || !scan || !ready || !video.paused) return;
    const frame=frameAt(scan.timesUs,relativeTime());
    if(current!==frame) {current=frame;updatePosition();}
  });
  video.addEventListener('ended',()=>{if(scan && modal.open) seek(scan.reference.frames-1);});
  video.addEventListener('loadedmetadata',()=>{
    if(!modal.open || !scan) return;
    // The editor is usable as soon as the scan finishes. A late preview
    // follows the selected frame without replacing a time still being typed.
    ready=true;positionPreview();
  });
  video.addEventListener('error',()=>{
    if(!modal.open) return;
    ready=false;
    $('[data-motion-playback]').textContent='当前浏览器无法播放此编码。仍可按时间选段，但请用可预览的原片核对动作。';
  });

  async function load(source,picked=false) {
    if (picked && dirty && !confirm('更换原片将清除尚未应用的切点与标记，继续？')) return;
    stop();
    lock(true);
    try {
      if(picked) {
        const issue=fileIssue(source);
        if(issue || source.size>1024**3) throw new Error(issue || '原片不能超过 1 GB。');
        progress.textContent='正在复制到本机素材库…';
        source=await uploadLocalVideo(source,signal,bytes=>{
          if(!signal.aborted)progress.textContent='正在复制到本机素材库 · '+Math.floor(100*bytes/source.size)+'%';
        },{finishedVideo:true,motionSource:true});
      }
      check();
      progress.textContent='正在逐帧读取画面和时间…';
      const next=await analyzeMotion(source,signal);
      check();
      const prior=savedTimeline(project,next);
      if(!picked && !prior) throw new Error('分镜顺序或时间已变动，请还原原片分段，或重新选片建立新项目。');
      scan=next;ready=false;dirty=false;
      points=prior?.points || [0,...suggestCuts(scan),scan.reference.frames];
      notes=prior?.notes || [];current=prior && index!==undefined ? points[Number(index)]??points[0] : points[0];note.value='';
      const {reference}=scan;
      slider.max=reference.frames-1;seconds.max=secondsText(reference.durationUs);
      $('[data-motion-info]').textContent=reference.fileName+' · '+reference.width+' × '+reference.height+' · '+
        reference.frames+' 帧 · '+(reference.frameRate?reference.frameRate+' 帧/秒 · ':'')+motionTime(reference.durationUs)+(reference.estimatedEnd?'（末帧时长估算）':'')+
        (reference.videoStartUs?' · 已跳过画面前的 '+motionTime(reference.videoStartUs):'');
      $('[data-motion-playback]').textContent='';
      $('.motion-body').hidden=false;$('.motion-footer').hidden=false;$('.motion-empty').hidden=true;
      control('choose').textContent='更换原片';
      video.src='/api/media?path='+encodeURIComponent(reference.path);
      progress.textContent=prior?'已核对原片与全部切点。':'已在本机分析，建议 '+(points.length-2)+' 个切点。';
      refresh();
      if(prior && index!==undefined) list.children[Number(index)]?.scrollIntoView({block:'nearest'});
    } finally { lock(false); }
  }
  function edit(nextPoints,nextNotes=notes) {
    stop();motionRanges(scan,nextPoints,nextNotes);
    points=nextPoints;notes=nextNotes;dirty=true;refresh();
  }
  function mark(text) {
    edit(points,[...notes.filter(n=>n.frame!==current),{frame:current,note:text.trim()}].sort((a,b)=>a.frame-b.frame));
    note.value='';
  }
  function timeInput(){
    const us=Math.round(seconds.valueAsNumber*1e6);
    if(!Number.isFinite(us) || us<0 || us>scan.reference.durationUs) throw new Error('请输入原片范围内的时间。');
    seek(nearestFrame(scan.timesUs,us));
  }
  function action(button) {
    const data=button.dataset;
    if(data.motion==='choose') { file.click();return; }
    if(!scan) return;
    if(data.jump!==undefined) {seek(+data.jump);return;}
    if(data.unmark!==undefined) {edit(points,notes.filter(n=>n.frame!==+data.unmark));return;}
    if(data.quickNote) {mark(data.quickNote);return;}
    if(data.join!==undefined) {edit(points.filter((n,i)=>i!==+data.join));return;}
    if(data.preview!==undefined) {
      if(!ready) throw new Error('等待原片加载后再预览。');
      seek(points[+data.preview]);stopAt=points[+data.preview+1];
      return video.play();
    }
    if(data.export!==undefined) {
      stop();lock(true);progress.textContent='正在导出并逐帧核对时间…';
      const index=+data.export;
      return saveMotionClip(scan.reference,ranges()[index],index,signal).then(result=>{
        progress.textContent='已请求下载 '+result.name+'，仅供参考动作使用。';
      }).finally(()=>lock(false));
    }
    if(data.prompt!==undefined) {
      const prompt=motionPrompt(reviseMotion(project,options()).project,+data.prompt);
      const output=copy.querySelector('textarea');
      copy.hidden=false;output.value=prompt;output.focus();output.select();
      copy.scrollIntoView({block:'nearest'});
      return navigator.clipboard?.writeText(prompt).then(()=>{progress.textContent='已复制第 '+(+data.prompt+1)+' 段的提示词。';})
        .catch(()=>{progress.textContent='已选中文字，请按 Ctrl+C 复制。';});
    }
    const first=points[0],last=points.at(-1);
    switch(data.motion) {
      case 'prev':seek(current-1);break;
      case 'next':seek(current+1);break;
      case 'mark':mark(note.value);break;
      case 'accept': {
        if(note.value.trim()) throw new Error('请先把输入中的动作标记到当前帧，再加入建议。');
        if(!suggestions.length) return;
        added=new Set(suggestions.map(({frame})=>({frame,note:''})));
        edit(points,[...notes,...added].sort((a,b)=>a.frame-b.frame));
        progress.textContent='已加入 '+added.size+' 个时间点。点标记回看，可补充动作名称。';
        break;
      }
      case 'undo':edit(points,notes.filter(row=>!added.has(row)));break;
      case 'start':edit([current,...points.filter(n=>n>current)]);break;
      case 'end':edit([...points.filter(n=>n<=current),current+1]);break;
      case 'all':edit([0,...points.slice(1,-1),scan.reference.frames]);break;
      case 'cut':edit(points.includes(current)?points.filter(n=>n!==current):[...points,current].sort((a,b)=>a-b));break;
      case 'detect':edit([first,...suggestCuts(scan,$('[data-motion-level]').value).filter(n=>n>first && n<last),last]);break;
      case 'clear':edit([first,last]);break;
      case 'duet':
        if ((subject.value.trim() || identity.value.trim()) && !confirm('用双猫示例覆盖本窗口中的角色与外观要求？')) return;
        subject.value=duet.subject;identity.value=duet.visualIdentity;dirty=true;hidePrompt();break;
      case 'pack': {
        if(note.value.trim()) throw new Error('还有未标记的说明，请先标记或清空输入框。');
        const {project:script}=reviseMotion(project,options());
        stop();lock(true);
        progress.textContent='正在逐段导出、核对帧数和打包，共 '+script.shots.length+' 段。关闭窗口可取消。';
        progress.scrollIntoView({block:'nearest'});
        const label=$('[data-pack-characters]');
        return saveMotionPack(script,signal,!label.hidden && label.querySelector('input').checked).then(name=>{
          progress.textContent='已请求下载 '+name+'，包含静音参考片、配套提示词和分镜时间表。';
        }).finally(()=>lock(false));
      }
      case 'apply': {
        if(note.value.trim()) throw new Error('还有一条动作说明未标记，请先标记或清空输入框。');
        const result=reviseMotion(project,options());
        if(apply(result)===false) return;
        dirty=false;modal.close();break;
      }
    }
  }
  file.addEventListener('change',()=>{
    const source=file.files?.[0];file.value='';
    if(source)run(()=>load(source,true));
  });
  for (const el of [subject,identity,note]) el.addEventListener('input',()=>{dirty=true;hidePrompt();});
  seconds.addEventListener('change',()=>run(timeInput));
  seconds.addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();run(timeInput);}});
  note.addEventListener('keydown',event=>{if(event.key==='Enter' && !event.isComposing){event.preventDefault();run(()=>mark(note.value));}});
  slider.addEventListener('input',()=>{if(scan && !busy)seek(slider.valueAsNumber);});
  $('.motion-tools').addEventListener('click',event=>{
    const button=event.target.closest('button');
    if(button && !button.disabled)run(()=>action(button));
  });
  modal.addEventListener('close',()=>{
    controller.abort();stop();video.removeAttribute('src');video.load();
  },{once:true});
  if(project.motionReference) run(()=>load(project.motionReference));
  return modal;
}
