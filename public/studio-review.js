import { decoderTime, verifyLocalVideo as verify } from './local-video.js';
import { dialog, esc } from './workspace-ui.js';
import { checkedCut, clipFrames, clipRate as defaultRate, shotRate, videoAttachment } from '../shared/local-video.mjs';
import { motionFlags as choices } from '../workbuddy/connector/lib/motion-reference.mjs';

const timeAt = (n,clipRate) => Number((n / clipRate).toFixed(3)) + ' 秒';
const number = n => String(n + 1).padStart(2, '0');
const atFrame=({origin,rate,end,video},n)=>decoderTime(origin+n/rate,Math.min(video.duration,origin+end/rate));

export function reviewWindow(shot) {
  if (!shot) return null;
  const file = videoAttachment(shot.asset,shot.localVideo);
  const clipRate=shotRate(shot),half=Math.round(clipRate/2);
  const frames = clipFrames(file,clipRate);
  if (!file || !frames || frames > 120 * clipRate) return null;
  const cut = checkedCut(shot.cut,file,clipRate);
  const start = cut?.startFrame ?? 0, end = cut?.endFrame ?? frames;
  return { file, start, end, tail:Math.max(start,end-half), head:Math.min(start+half,end) };
}

function available(shot) {
  try { return !!reviewWindow(shot); }
  catch { return false; }
}

// A clip can be checked before its predecessor arrives. Only an adjacent
// pair can settle the incoming cut, and empty slots must never be bridged.
export function reviewPlan(shots) {
  const present=shots.map(available);
  return shots.map((shot,i)=>{
    const missing=!present[i], standalone=!missing && i>0 && !present[i-1];
    const waiting=standalone && shot.reviewStatus==='clipChecked';
    return {missing,standalone,pending:!missing && !waiting && shot.reviewStatus!=='approved'};
  });
}

export function reviewStart(shots) {
  const plan=reviewPlan(shots);
  const pending=plan.findIndex(s=>s.pending);
  return pending>=0 ? pending : plan.findIndex(s=>!s.missing);
}

export function reviewNote(text,flag,frame,clipRate=defaultRate) {
  const note = String(text || '').trimEnd();
  if (!choices.includes(flag) || !Number.isSafeInteger(frame) || frame < 0) throw new Error('请选择问题和时间点。');
  const issue = '[原片 ' + timeAt(frame,clipRate) + '] ' + flag;
  const result = note.split('\n').includes(issue) ? note : [note,issue].filter(Boolean).join('\n');
  if (result.length > 5000) throw new Error('备注已满，请先精简。');
  return result;
}

export function openShotReview({project,isCurrent,record,notify}) {
  const shots=project.shots;
  let clipRate=defaultRate;
  const stamp=n=>timeAt(n,clipRate);
  let index=reviewStart(shots), controller, sequence=0, frameId, timer, current, previous, ready=false;
  if (index<0) throw new Error('先从本机选择镜头视频，再逐镜验收。');
  const plan=reviewPlan(shots),replay=!plan.some(s=>s.pending);
  const following=()=>plan.findIndex((s,i)=>i>index && (replay?!s.missing:s.pending && shots[i].reviewStatus!=='approved' && !(s.standalone && shots[i].reviewStatus==='clipChecked')));
  const dirty=()=>note.value!==(shots[index].reviewNotes || '');
  const discard=()=>!dirty() || confirm('这条备注尚未记入分镜，放弃修改？');
  const modal=dialog('逐镜验收',`<section class="studio-review">
    <nav aria-label="选择验收镜头"></nav>
    <div class="clip-progress"><b></b><span></span></div>
    <div data-pair></div>
    <div class="clip-play">
      <button type="button" data-play="cut" class="button button-light">连看切点</button>
      <button type="button" data-play="clip" class="button button-light">播放本镜</button>
      <button type="button" data-boundary class="text-link">回到切点</button>
      <output></output>
    </div>
    <div data-position>
      <button type="button" data-step="-1" aria-label="本镜前一帧">−</button>
      <input type="range" min="0" max="0" value="0" step="1" aria-label="本镜在原片中的位置">
      <button type="button" data-step="1" aria-label="本镜后一帧">＋</button>
    </div>
    <p role="status"></p>
    <details><summary>动作与验收备注</summary>
      <p data-action></p>
      <div data-flags>${choices.map(label=>'<button type="button" disabled>'+label+'</button>').join('')}</div>
      <textarea aria-label="本镜验收备注" placeholder="选问题标签可自动记下原片时间" rows="2" maxlength="5000"></textarea>
      <button class="text-link" type="button" data-note>只记备注</button>
    </details>
    <p role="alert" class="form-error"></p>
    <div class="form-actions">
      <button class="text-link" type="button" data-skip>跳过</button>
      <button class="button button-light" type="button" data-review="rejected">需返工</button>
      <button class="button button-green" type="button" data-review="approved">通过并下一镜</button>
    </div>
  </section>`,{wide:true,guard:discard});
  modal.setAttribute('aria-label','逐镜验收');
  const $=s=>modal.querySelector(s), all=s=>[...modal.querySelectorAll(s)];
  const pair=$('[data-pair]'), note=$('textarea'), nav=$('nav'), alert=$('[role=alert]');
  const info=$('[role=status]'), slider=$('[type=range]'), clock=$('output');
  const playClip=$('[data-play=clip]'), playCut=$('[data-play=cut]'), pass=$('[data-review=approved]');
  let playing='', resumeClip=false;

  const frame = () => Math.max(current.start, Math.min(current.end-1, Math.floor((current.video.currentTime-current.origin)*clipRate + 0.0001)));
  function updateTime() {
    if (!current) return;
    slider.value=frame();
    clock.textContent=stamp(frame())+' / '+stamp(current.end);
  }
  function stop() {
    sequence++;
    cancelAnimationFrame(frameId);
    current?.video.pause(); previous?.video.pause();
    playing=''; resumeClip=false;
    playCut.textContent='连看切点'; playClip.textContent='播放本镜';
  }
  function dispose() {
    stop(); ready=false;
    controller?.abort();
    clearTimeout(timer);
    for (const clip of [previous,current]) if (clip) {
      clip.video.removeAttribute('src');
      clip.video.load();
    }
    previous=current=null;
  }
  function boundary() {
    stop();
    if (previous) previous.video.currentTime=atFrame(previous,previous.end-1);
    if (current) current.video.currentTime=atFrame(current,current.start);
    updateTime();
  }
  function controls(enabled) {
    ready=enabled;
    for (const btn of all('[data-play],[data-step],[data-flags] button,[data-boundary],[type=range],[data-review=approved]'))
      btn.disabled=!enabled;
    playCut.hidden=!previous;
    $('[data-boundary]').textContent=previous?'回到切点':'回到开头';
  }
  function fail(message) {
    clearTimeout(timer);
    stop(); controls(false);
    info.textContent='';
    alert.textContent=message;
  }
  function progress() {
    const count=shots.filter(shot=>shot.reviewStatus==='approved').length;
    $('.clip-progress b').textContent='镜头 '+number(index)+' / '+shots.length;
    $('.clip-progress span').textContent='已通过 '+count+' 镜 · 保存项目后归档';
    nav.innerHTML=shots.map((s,i)=>{
      const state=plan[i].missing ? 'missing' : s.reviewStatus;
      const label={approved:'已通过',rejected:'需返工',pending:'待验收',clipChecked:'本镜已看，待核衔接',missing:'暂无可验收的本机视频'}[state] || '待验收';
      return `<button type="button" data-index="${i}" aria-current="${index===i?'step':'false'}" data-state="${esc(state)}" aria-label="镜头 ${i+1}，${label}" title="${label}" ${plan[i].missing?'disabled':''}>${number(i)}</button>`;
    }).join('');
    nav.querySelector('[aria-current=step]')?.scrollIntoView({block:'nearest',inline:'nearest'});
    const last=following()<0;
    pass.textContent=plan[index].standalone ? (last?'本镜已看，结束':'本镜已看，下一镜') :
      (last?'通过并结束':'通过并下一镜');
    $('[data-skip]').textContent=last?'结束':'跳过';
  }
  function track(i,prior,signal) {
    const range=reviewWindow(shots[i]);
    if (!range) throw new Error('镜头 '+(i+1)+' 缺少本机素材，请回到分镜选择视频。');
    const {file,start,end}=range,rate=shotRate(shots[i]),origin=(file.videoStartUs||0)/1e6;
    const url='/api/media?path='+encodeURIComponent(file.path);
    const box=document.createElement('figure');
    const label=(prior?'上一镜结尾':'本镜')+' · '+number(i);
    const text=prior ? '尾帧 '+timeAt(end-1,rate) : '选用 '+stamp(start)+' – '+stamp(end);
    box.innerHTML=`<figcaption><b>${label}</b><span>${text}</span></figcaption>
      <video playsinline preload="auto" aria-label="${esc(label)}"></video>
      <small title="${esc(file.fileName)}">${esc(file.fileName)}</small>`;
    pair.append(box);
    const video=box.querySelector('video');
    const decoded=new Promise((resolve,reject)=>{
      video.addEventListener('loadeddata',()=>{
        if (video.videoWidth!==file.width || video.videoHeight!==file.height ||
          !Number.isFinite(video.duration) || Math.abs(video.duration-file.duration)>1/rate) {
          reject(new Error('画幅或时长与记录不符，请重新选择视频。')); return;
        }
        const at=atFrame({origin,rate,end,video},prior?end-1:start);
        if (Math.abs(video.currentTime-at)<.0001) resolve();
        else {
          video.addEventListener('seeked',resolve,{once:true,signal});
          video.currentTime=at;
        }
      },{once:true,signal});
      video.addEventListener('error',()=>{
        if (signal.aborted) return;
        const message='镜头 '+(i+1)+' 无法解码，请检查原文件。';
        if (ready) fail(message);
        reject(new Error(message));
      },{signal});
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    });
    video.src=url;
    return {...range,origin,rate,video,checked:Promise.all([decoded,verify(file,url,signal)])};
  }

  async function show(i) {
    dispose();
    index=i;
    clipRate=shotRate(shots[i]);
    controller=new AbortController();
    const {signal}=controller;
    pair.replaceChildren();
    clock.textContent=''; slider.min=slider.max=slider.value='0';
    const shot=shots[i];
    note.value=shot.reviewNotes || '';
    $('details').open=!!note.value;
    $('[data-action]').textContent=shot.action || '未填写动作描述';
    alert.textContent='';
    info.textContent='正在核对原视频与选段…';
    progress();
    try {
      if (!isCurrent()) throw new Error('当前项目已变化，请重新打开。');
      if (i && !plan[i].standalone) previous=track(i-1,true,signal);
      current=track(i,false,signal);
      controls(false);
      slider.min=current.start;
      slider.max=current.end-1;
      slider.value=current.start;
      timer=setTimeout(()=>{
        if (!signal.aborted) { fail('核对超时，请检查文件后重新打开镜头。'); controller.abort(); }
      },90000);
      await Promise.all([current.checked,previous?.checked]);
      if (signal.aborted || !modal.open) return;
      clearTimeout(timer);
      if (!isCurrent()) throw new Error('项目已更新，请重新打开。');
      controls(true); updateTime();
      info.textContent=previous ? '连看切点按原速播放前后各半秒，短段取实际时长。画面定位按 '+clipRate+' 帧/秒估算。'
        : i ? '上一镜暂无可用素材。可以先看本镜，补齐镜头 '+number(i-1)+' 后还要核对衔接。'
        : '视频已核对。请检查选段动作、画面和声音。';
    } catch (error) {
      if (!signal.aborted && modal.open) fail(error.message);
    }
  }
  function play(mode) {
    if (!ready || !isCurrent() || document.hidden || mode==='cut' && !previous) return;
    const pause=mode===playing;
    const resume=resumeClip && mode==='clip';
    stop();
    if (pause) {
      if (mode==='clip') { resumeClip=true; playClip.textContent='继续播放'; }
      updateTime(); return;
    }
    const id=sequence;
    playing=mode;
    (mode==='clip'?playClip:playCut).textContent='暂停';
    const run=async(clip,first,end,next)=>{
      if (id!==sequence) return;
      const video=clip.video;
      video.currentTime=atFrame(clip,first);
      const tick=()=>{
        if (id!==sequence || !modal.open) return;
        if (document.hidden) { stop(); return; }
        if (clip===current) updateTime();
        if (video.ended || video.currentTime>=clip.origin+end/clip.rate) {
          video.pause(); video.currentTime=atFrame(clip,end-1);
          updateTime();
          if (next) next(); else stop();
          return;
        }
        if (video.paused) { stop(); return; }
        frameId=requestAnimationFrame(tick);
      };
      try { await video.play(); tick(); }
      catch { if (id===sequence) fail('播放已中断，请重新打开镜头核对。'); }
    };
    if (mode==='cut') {
      current.video.currentTime=atFrame(current,current.start);
      void run(previous,previous.tail,previous.end,()=>void run(current,current.start,current.head));
    } else void run(current,resume?frame():current.start,current.end);
  }
  function seek(n) {
    if (!ready) return;
    stop();
    current.video.currentTime=atFrame(current,Math.max(current.start,Math.min(n,current.end-1)));
    if (n>current.start) { resumeClip=true; playClip.textContent='从这里播放'; }
    updateTime();
  }
  function next() {
    const upcoming=following();
    if (upcoming>=0) void show(upcoming);
    else {
      const left=shots.filter(s=>s.reviewStatus!=='approved').length;
      modal.close();
      const waiting=shots.filter(s=>s.reviewStatus==='clipChecked').length;
      notify(left ? '还有 '+left+' 镜未通过。'+(waiting?'其中 '+waiting+' 镜还需核对衔接。':'')+'验收记录已写入编辑区。' :
        shots.length===1?'本镜已通过。保存项目后生效。':'已逐镜通过。请保存项目后核对拼接。');
    }
  }
  function commit(status) {
    if (!modal.open) return;
    if (!isCurrent()) { fail('当前项目已变化，请重新打开。'); return; }
    if (status==='approved' && !ready) return;
    try {
      stop();
      if(status==='approved' && plan[index].standalone) status='clipChecked';
      record(index,status || shots[index].reviewStatus,note.value);
      if (status) next();
      else { info.textContent='备注已记入分镜，验收状态不变。'; }
    } catch (error) { alert.textContent=error.message; }
  }
  nav.onclick=event=>{
    const btn=event.target.closest('button');
    if (btn && !btn.disabled && discard()) void show(Number(btn.dataset.index));
  };
  playClip.onclick=()=>play('clip');
  playCut.onclick=()=>play('cut');
  $('[data-boundary]').onclick=boundary;
  slider.oninput=()=>seek(slider.valueAsNumber);
  for (const btn of all('[data-step]')) btn.onclick=()=>seek(frame()+Number(btn.dataset.step));
  for (const btn of all('[data-flags] button')) btn.onclick=()=>{
    if (!ready) return;
    stop();
    try { note.value=reviewNote(note.value,btn.textContent,frame(),clipRate); }
    catch (error) { alert.textContent=error.message; }
  };
  for (const btn of all('[data-review]')) btn.onclick=()=>commit(btn.dataset.review);
  $('[data-skip]').onclick=()=>{if (discard()) next();};
  $('[data-note]').onclick=()=>commit();
  const pause=()=>{ if (document.hidden) stop(); };
  document.addEventListener('visibilitychange',pause);
  modal.addEventListener('close',()=>{ dispose(); document.removeEventListener('visibilitychange',pause); },{once:true});
  void show(index);
  return modal;
}
