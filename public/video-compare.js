// Revoke preview URLs when the dialog closes. Optional reference reuse
// of temporary files is scoped to this editor. Saved local originals are
// checked against their media record before loading either track.
import { verifyLocalVideo } from './local-video.js';
import { shotRate, videoAttachment, selectedDuration } from '../shared/local-video.mjs';
const sizeLimit = 4 * 1024 ** 3;
const stamp = seconds => seconds.toFixed(2) + ' 秒';
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function referenceStart(project,index) {
  if (!Array.isArray(project?.shots) || !Number.isInteger(index) || index<0 || index>=project.shots.length) return 0;
  const motion=project.shots[index]?.motion;
  if(motion && motion.sha256===project.motionReference?.sha256 && Number.isSafeInteger(motion.startUs)) return motion.startUs/1e6;
  const clipRate=shotRate(project.shots[index]);
  let total=0;
  for (const shot of project.shots.slice(0,index)) {
    const duration=selectedDuration(shot);
    if (!(duration>0)) return 0;
    total+=Math.round(duration*clipRate);
  }
  return total/clipRate;
}

export function sharedWindow(tracks) {
  if (!Array.isArray(tracks) || tracks.length !== 2 || !tracks[0] || !tracks[1] ||
      tracks.some(({ duration, cue }) => !Number.isFinite(duration) || duration <= 0 ||
        !Number.isFinite(cue) || cue < 0 || cue > duration)) return null;
  if (tracks.some(({from=0,to,duration,cue})=>!Number.isFinite(from) || from<0 || from>cue ||
      to!==undefined && (!Number.isFinite(to) || to<cue || to>duration))) return null;
  const start = -Math.min(...tracks.map(t => t.cue-(t.from ?? 0)));
  const end = Math.min(...tracks.map(t => (t.to ?? t.duration) - t.cue));
  return end - start > .01 ? { start: start || 0, end } : null;
}

export function mediaSummary({ videoWidth, videoHeight, duration }, planned, ratio) {
  if (![videoWidth, videoHeight, duration].every(v => Number.isFinite(v) && v > 0)) throw new Error('暂时读不到画面，请选择可播放的本地视频。');
  const info = [`${videoWidth} × ${videoHeight}`, stamp(duration)];
  const [w, h] = String(ratio).split(':').map(Number);
  if (w > 0 && h > 0 && Math.abs(videoWidth * h / (videoHeight * w) - 1) > .04) info.push('画幅与计划不同');
  if (Number(planned) > 0 && duration + .001 < Number(planned)) info.push('短于计划 ' + planned + ' 秒');
  return info.join(' · ');
}

function trackMarkup(label, key) {
  return `<section class="compare-track">
    <h3>${label}</h3>
    <div class="compare-pick">
      <input type="file" id="compare-${key}" aria-label="${label}" hidden accept=".mp4,.mov,.webm,video/mp4,video/quicktime,video/webm">
      <button type="button" data-pick-track class="button button-light" aria-label="选择或更换${label}">选择文件</button>
      <span data-track-name></span>
      <button type="button" class="text-link" data-restore-track hidden>用回项目原片</button>
    </div>
    <div class="compare-window"><span>选择本地视频</span></div>
    <p data-details role="status"></p>
    <div class="compare-row"><label>秒 <input aria-label="${label}定位秒数" data-position type="number" min="0" step="0.01" disabled></label>
      <button type="button" data-cue class="button button-light" aria-label="${label}设为对齐点" disabled>设为对齐点</button><output>尚未对齐</output></div>
  </section>`;
}

export function openVideoComparison({ index, seconds, ratio, onNote, shot, reference, motionReference, onReference, offset=0 }) {
  const clipRate=shotRate(shot);
  const saved=videoAttachment(shot?.asset,shot?.localVideo);
  const original=shot?.motion && shot.motion.sha256===motionReference?.sha256 ?
    videoAttachment(motionReference.path,motionReference) : null;
  if(original) {reference=undefined;onReference=undefined;}
  const dialog = document.createElement('dialog');
  dialog.className = 'recovery-dialog compare-dialog';
  dialog.setAttribute('aria-labelledby', 'compare-title');
  dialog.innerHTML = `<div class="compare-row"><h2 id="compare-title">镜头 ${index + 1} · 动作对照</h2>
    <button type="button" class="button button-light" data-close>关闭</button></div>
    <p>${original?'从原片切点与本镜入点同步播放，点击标记可对照关键动作。临时换片只在本窗口有效。':
      '拖到同一个动作或输入时间，再分别点“设为对齐点”。同步播放限两段重叠的范围。选取的参考录屏不会上传。'}</p>
    <label class="compare-reuse" ${onReference?'':'hidden'}><input type="checkbox" data-reuse ${reference?'checked':''}>在此项目继续使用参考录屏。换项目或刷新后释放。</label>
    <div class="compare-grid">${trackMarkup('参考录屏', 'reference')}${trackMarkup('本镜原片', 'local')}</div>
    <section class="compare-sync">
      <div class="compare-row compare-beats" data-beats hidden></div><p data-motion-match hidden></p>
      <div class="compare-row"><button type="button" class="button button-green" data-play disabled>同步播放</button>
        <button type="button" class="button button-light" data-step="-0.1" disabled>− 0.1 秒</button>
        <button type="button" class="button button-light" data-step="${-1/clipRate}" disabled>− ${original?'1/'+clipRate+' 秒':'1 帧'}</button>
        <button type="button" class="button button-light" data-back disabled>回到对齐点</button>
        <button type="button" class="button button-light" data-step="${1/clipRate}" disabled>＋ ${original?'1/'+clipRate+' 秒':'1 帧'}</button>
        <button type="button" class="button button-light" data-step="0.1" disabled>＋ 0.1 秒</button>
        <label>速度 <select data-rate><option value="0.25">0.25×</option><option value="0.5" selected>0.5×</option><option value="1">1×</option></select></label></div>
      <input type="range" min="0" max="1" step="0.001" value="0" aria-label="两段视频共同进度" disabled>
      <div class="compare-row compare-clock"><output data-times aria-live="off">请选择两段视频</output><span data-range></span></div>
    </section>
    <section class="motion-audit" data-motion-audit hidden>
      <button type="button" class="button button-light" data-audit>查看同一时刻的对照图</button>
      <div role="status" data-audit-body></div>
    </section>
    <div class="field"><label for="compare-note">动作与衔接备注</label><textarea id="compare-note" rows="2" maxlength="1000" placeholder="例如，录屏里爪垫已到镜头前，本镜两爪还在耳边。"></textarea></div>
    <div class="compare-row"><button type="button" class="button button-light" data-add disabled>把两个时间点和备注写入本镜</button>
      <p data-message role="status">保留原备注和验收状态</p></div>`;
  const find = selector => dialog.querySelector(selector);
  const slider = find('input[type=range]'), play = find('[data-play]'), back = find('[data-back]');
  const steps = [...dialog.querySelectorAll('[data-step]')];
  const reuse=find('[data-reuse]');
  const times = find('[data-times]'), range = find('[data-range]'), rate = find('[data-rate]');
  const add = find('[data-add]'), note = find('textarea'), message = find('[data-message]');
  const tracks = [...dialog.querySelectorAll('.compare-track')].map(node => ({
    holder: node.querySelector('.compare-window'), input: node.querySelector('input'), info: node.querySelector('[data-details]'),
    pick:node.querySelector('[data-pick-track]'), fileName:node.querySelector('[data-track-name]'), restore:node.querySelector('[data-restore-track]'),
    position: node.querySelector('[data-position]'), cueButton: node.querySelector('[data-cue]'),
    cueText: node.querySelector('output'), cue: 0, duration: null
  }));
  let span, frame, sequence = 0, playing = false, closed = false;
  const audit=find('[data-motion-audit]'),auditButton=find('[data-audit]'),auditBody=find('[data-audit-body]');
  let checking;
  function resetAudit() {
    checking?.abort();checking=undefined;
    auditBody.replaceChildren();auditButton.textContent='查看同一时刻的对照图';
    audit.hidden=true;
  }
  auditButton.addEventListener('click',async()=>{
    if(checking) { resetAudit();audit.hidden=false;return; }
    if(!original || !saved || !tracks.every(t=>t.bound && t.duration)) return;
    stop();
    checking=new AbortController();
    const {signal}=checking;
    auditButton.textContent='取消取帧';
    auditBody.textContent='正在本机核对两段视频并提取标记、首尾和中间画面…';
    try {
      const {showAudit}=await import('./motion-audit.js');
      signal.throwIfAborted();
      await showAudit(auditBody,{source:original,result:saved,shot,index,signal});
      if(!signal.aborted) auditButton.textContent='收起对照图';
    } catch (error) {
      if(signal.aborted) return;
      checking=undefined;auditButton.textContent='重试取帧';
      auditBody.textContent=error.message;
    }
  });
  const remember=()=>onReference?.(reuse.checked && tracks[0].duration ? tracks[0].file : undefined);
  reuse.addEventListener('change',remember);
  const hiddenMessage = '页面在后台，已暂停联播。回到前台后点“同步播放”，也可按 0.1 秒逐步对照。';
  function visibilityChanged() {
    if (!document.hidden || !playing) return;
    stop(); message.textContent = hiddenMessage;
  }
  function stop() {
    sequence++;
    cancelAnimationFrame(frame);
    playing = false;
    for (const t of tracks) t.video?.pause();
    play.textContent = '同步播放';
  }
  function release(t) {
    resetAudit();
    const video = t.video;
    t.video = null;
    if (video) {
      video.pause(); video.removeAttribute('src'); video.load(); video.remove();
      if (t.url) URL.revokeObjectURL(t.url);
    }
    t.check?.abort();t.check=undefined;t.bound=false;
    t.file=undefined; t.from=0; t.to=undefined;
    t.url = null; t.duration = null; t.cue = 0; t.cueSet = false; t.cueButton.disabled = true;
    t.position.disabled = true; t.position.value = '';
    t.info.textContent = ''; t.cueText.textContent = '尚未对齐';
    t.fileName.textContent=''; t.pick.textContent='选择文件';
    t.holder.textContent = '选择本地视频';
  }
  function clock() {
    for (const t of tracks) {
      if (t.duration && document.activeElement !== t.position) t.position.value = t.video.currentTime.toFixed(2);
    }
    if (!tracks.every(t => t.duration)) return;
    times.textContent = `录屏 ${stamp(tracks[0].video.currentTime)}　原片 ${stamp(tracks[1].video.currentTime)}`;
  }
  function seek(offset) {
    if (!span) return;
    const target = clamp(offset, span.start, span.end);
    for (const t of tracks) {
      const position = clamp(t.cue + target, 0, t.duration);
      // A redundant seek (even to zero) can interrupt a buffered video.
      if (Math.abs(t.video.currentTime - position) > .0001) t.video.currentTime = position;
    }
    slider.value = String(target); clock();
  }
  function motionStatus() {
    audit.hidden=!(original && saved && tracks.every(t=>t.bound && t.duration));
    const markers=find('[data-beats]'), state=find('[data-motion-match]');
    markers.hidden=state.hidden=true;
    markers.replaceChildren();
    if(!original || !tracks[0].bound || !tracks[0].duration) return;
    const [source,target]=tracks;
    for(const {us,note} of shot.motion.beats) {
      const time=us/1e6, offset=time-source.cue;
      const button=document.createElement('button');
      button.type='button';
      button.textContent=stamp(time-source.from)+' · '+(note||'动作');
      button.disabled=!span || offset<span.start || offset>=span.end;
      if(button.disabled) button.title='标记不在当前共同范围内';
      button.addEventListener('click',()=>{stop();seek(offset);});
      markers.append(button);
    }
    markers.hidden=!markers.childElementCount;
    if(!target.duration) return;
    const delta=(target.to-target.from)-(source.to-source.from);
    state.hidden=false;
    state.textContent=Math.abs(delta)>.001 ?
      '本镜选段比原动作'+(delta>0?'长':'短')+' '+Math.abs(delta).toFixed(3)+' 秒。请核对首尾和中间动作，联播只覆盖共同范围。' :
      '两段时长相符。请核对具体动作方向、遮挡和节奏。';
    if(!target.bound) state.textContent='临时对照 · '+state.textContent;
  }
  function align(reset = false) {
    stop();
    span = sharedWindow(tracks);motionStatus();
    slider.disabled = play.disabled = back.disabled = !span;
    for (const button of steps) button.disabled = !span;
    add.disabled = !tracks.every(t => t.duration);
    range.textContent = '';
    if (!span) {
      if (add.disabled) times.textContent = '请选择两段可播放的视频';
      else { clock(); range.textContent = '两段没有重叠时间，请重新设对齐点'; }
      return;
    }
    slider.min = String(span.start); slider.max = String(span.end);
    range.textContent = '共同范围 ' + stamp(span.end - span.start);
    if (reset) seek(0);
    else { slider.value = '0'; clock(); }
  }
  function tick() {
    if (!playing || !span) return;
    const offset = tracks[1].video.currentTime - tracks[1].cue;
    if (offset >= span.end - .001 || tracks.some(t => t.video.ended)) {
      stop(); seek(span.end); return;
    }
    const reference = tracks[0], expected = reference.cue + offset;
    if (!reference.video.seeking && Math.abs(reference.video.currentTime - expected) > .08) {
      reference.video.currentTime = clamp(expected, 0, reference.duration);
    }
    slider.value = String(offset); clock();
    frame = requestAnimationFrame(tick);
  }
  async function toggle() {
    if (playing) { stop(); return; }
    if (!span) return;
    if (document.hidden) { stop(); message.textContent = hiddenMessage; return; }
    if (Number(slider.value) >= span.end - .01) seek(span.end > .01 ? 0 : span.start);
    else seek(Number(slider.value));
    const id = ++sequence;
    playing = true; play.textContent = '暂停两段';
    message.textContent = '静音对比动作，时间由浏览器解码位置估算';
    try {
      await Promise.all(tracks.map(t => {
        t.video.muted = true;
        t.video.playbackRate = Number(rate.value);
        return t.video.play();
      }));
      if (id === sequence) tick();
    } catch {
      if (id !== sequence) return;
      stop(); message.textContent = document.hidden ? hiddenMessage : '同步播放失败，可独立拖动画面检查编码和位置。';
    }
  }
  tracks.forEach((t, i) => {
    const attached=i?saved:original;
    if(!i) t.restore.textContent='用回原动作片';
    function load(file,bound=false) {
      if (!bound && !file) return;
      stop(); release(t); align();
      t.restore.hidden = !attached || bound;
      if (!i && !bound) onReference?.(undefined);
      if (!bound && (!/\.(?:mp4|webm|mov)$/i.test(file.name) || !file.size || file.size > sizeLimit)) {
        t.info.textContent = '请选择不超过 4GB 的 MP4、WebM 或 MOV。';
        t.input.value = ''; return;
      }
      const video = document.createElement('video');
      t.fileName.textContent = bound ? attached.fileName : file.name;
      t.fileName.title = t.fileName.textContent;
      t.pick.textContent = '更换';
      video.controls = true; video.playsInline = true; video.preload = 'metadata'; video.muted = true;
      video.setAttribute('aria-label', i ? '本镜原片' : '参考录屏');
      t.video = video;
      const active = () => t.video === video && !closed;
      video.addEventListener('loadedmetadata', () => {
        if (!active()) return;
        try {
          const summary=mediaSummary(video, i ? seconds : null, i ? ratio : null);
          if (bound && i && saved.duration && Math.abs(video.duration-saved.duration)>1/clipRate)
            throw new Error('镜头时长与记录不符，请核对原文件。');
          const motion=bound && !i && shot.motion, cut=bound && i && shot.cut;
          const from=motion ? motion.startUs/1e6 : cut ? cut.startFrame/clipRate : 0;
          const end=motion ? motion.endUs/1e6 : cut ? cut.endFrame/clipRate : video.duration;
          if(motion && end-video.duration>.002) throw new Error('参考录屏时长无法覆盖选段，请核对原片。');
          const to=Math.min(video.duration,end);
          t.bound=bound;
          if (to<=from) throw new Error('原片无法覆盖选段，请重新选择。');
          const guess=!original && !i && Number.isFinite(offset) && offset>0 && offset<video.duration-.01 ? offset : from;
          t.from=from; t.to=to; t.cue=guess;
          t.file=file;
          t.info.textContent = (bound ? (i?'项目原片 · ':'原动作 · ') : attached ? '临时对照，项目未换片 · ' : !i && reference===file ? '本次录屏 · ' : '') + summary +
            (motion || cut ? ' · 选段 '+stamp(from)+'–'+stamp(to) : '');
          t.duration = video.duration; t.cueButton.disabled = t.position.disabled = false;
          t.position.min = String(from); t.position.max = String(to);
          t.position.value = guess.toFixed(2);
          if (guess>0) video.currentTime=guess;
          t.cueText.textContent = (motion ? '原片切点 ' : !i && guess>0 ? '按前镜时长估算 ' : '默认 ') + stamp(guess);
          if (!i) remember();
          align();
        } catch (error) { t.info.textContent = error.message; }
      });
      video.addEventListener('error', () => {
        if (!active()) return;
        stop(); release(t); align(); t.input.value = '';
        if (!i) remember();
        t.info.textContent = '当前浏览器无法解码该文件，请重新选择。';
      });
      video.addEventListener('pause', () => {
        if (!active() || !playing || !video.paused) return;
        const end = video.ended;
        stop();
        if (end) seek(span.end);
        else message.textContent = document.hidden ? hiddenMessage : '播放已暂停，可用共同进度条或 0.1 秒按钮逐步对照。';
      });
      video.addEventListener('timeupdate', () => { if (active() && !playing) clock(); });
      video.addEventListener('seeked', () => { if (active() && !playing) clock(); });
      t.url = bound ? null : URL.createObjectURL(file);
      t.holder.replaceChildren(video);
      if(!bound) { video.src=t.url;return; }
      const url='/api/media?path='+encodeURIComponent(attached.path);
      t.check=new AbortController();
      t.info.textContent='正在核对本机视频…';
      verifyLocalVideo(attached,url,t.check.signal).then(()=>{
        if(active()) video.src=url;
      }).catch(error=>{
        if(!active()) return;
        release(t);align();t.restore.hidden=false;t.info.textContent=error.message;
      });
    }
    t.pick.addEventListener('click',()=>t.input.click());
    t.input.addEventListener('change',()=>{ load(t.input.files?.[0]); t.input.value=''; });
    if(attached) {
      t.restore.addEventListener('click',()=>load(undefined,true));load(undefined,true);
    } else if (!i && reference) load(reference);
    t.position.addEventListener('change', () => {
      if (!t.duration) return;
      stop();
      const seconds = t.position.valueAsNumber;
      if (Number.isFinite(seconds)) t.video.currentTime = clamp(seconds, t.from, t.to);
      t.position.value = t.video.currentTime.toFixed(2); clock();
    });
    t.position.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); t.position.blur(); }
    });
    t.cueButton.addEventListener('click', () => {
      if (!t.video || !t.duration) return;
      stop();
      if (t.video.currentTime<t.from || t.video.currentTime>t.to) {
        message.textContent='当前时间不在所用选段内，请在选段范围内对齐。'; return;
      }
      t.cue = t.video.currentTime; t.cueSet = true;
      t.cueText.textContent = '已对齐 ' + stamp(t.cue);
      align(tracks.every(item => item.cueSet));
    });
  });
  slider.addEventListener('input', () => { stop(); seek(Number(slider.value)); });
  for (const button of steps) button.addEventListener('click', () => {
    stop(); seek(Number(slider.value) + Number(button.dataset.step));
  });
  rate.addEventListener('change', () => { for (const t of tracks) if (t.video) t.video.playbackRate = Number(rate.value); });
  back.addEventListener('click', () => { stop(); seek(0); });
  play.addEventListener('click', toggle);
  add.addEventListener('click', () => {
    if (!tracks.every(t => t.duration)) return;
    stop(); clock();
    if (!note.value.trim()) { message.textContent = '请先写下看到的动作或衔接问题。'; note.focus(); return; }
    try {
      onNote(`[录屏 ${stamp(tracks[0].video.currentTime)} / 本镜 ${stamp(tracks[1].video.currentTime)}] ${note.value.trim()}`);
      note.value = '';
      message.textContent = '已追加到本镜备注，保存项目后归档。';
    } catch (error) { message.textContent = error.message; }
  });
  function canClose() { return !note.value.trim() || confirm('对照备注尚未写入本镜，放弃这段文字？'); }
  function dispose() {
    if (closed) return;
    closed = true; stop(); tracks.forEach(release);
    document.removeEventListener('visibilitychange', visibilityChanged);
    window.removeEventListener('pagehide', dispose);
    dialog.remove();
  }
  find('[data-close]').addEventListener('click', () => { if (canClose()) dialog.close(); });
  dialog.addEventListener('cancel', e => { if (!canClose()) e.preventDefault(); });
  dialog.addEventListener('close', dispose);
  document.addEventListener('visibilitychange', visibilityChanged);
  window.addEventListener('pagehide', dispose);
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}
