// Revoke preview URLs when the dialog closes. Optional reference reuse
// of temporary files is scoped to this editor. Saved local originals are
// checked against their media record before loading either track.
import { comparisonTrack, filmShotAt } from './film-comparison.js';
import { filmNote, filmNotesPanel } from './film-notes.js';
import { filmRhythmPanel } from './film-rhythm.js';
import { decoderTime, verifyLocalVideo } from './local-video.js';
import { shotRate, videoAttachment, selectedDuration, pictureSeconds } from '../shared/local-video.mjs';
const sizeLimit = 4 * 1024 ** 3;
const stamp = seconds => seconds.toFixed(Math.abs(seconds*100-Math.round(seconds*100))<.0001?2:3) + ' 秒';
const positionValue = seconds => String(Number(seconds.toFixed(6)));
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
  if (tracks.some(({from=0,to,duration,cue,exclusive})=>!Number.isFinite(from) || from<0 || from>cue ||
      exclusive && cue>=(to??duration) || to!==undefined && (!Number.isFinite(to) || to<cue || to>duration))) return null;
  const start = -Math.min(...tracks.map(t => t.cue-(t.from ?? 0)));
  const end = Math.min(...tracks.map(t => (t.to ?? t.duration) - t.cue));
  // The source timeline is in microseconds. One 120 fps frame, or the
  // overlap left by independent cues, can be well under 10 milliseconds.
  return Math.round((end-start)*1e6)>0 ? { start: start || 0, end } : null;
}

// A selected range excludes the first frame of the next clip. At the right
// edge seek to the last in-range frame for aligned frame grids. With uneven
// timestamps use an instant just inside the range instead of assuming CFR.
export function comparePosition(offset,span,grid) {
  if (offset<span.end) return Math.max(offset,span.start);
  if (!span.exclusive) return span.end;
  const length=span.end-span.start;
  if (grid && length*grid>=.9999 && Math.abs(length*grid-Math.round(length*grid))<.0001)
    return Math.round(length*grid)===1 ? span.start : span.end-1/grid;
  return span.end-Math.min(.001,length/2);
}

export function mediaSummary({ videoWidth, videoHeight, duration }, planned, ratio) {
  if (![videoWidth, videoHeight, duration].every(v => Number.isFinite(v) && v > 0)) throw new Error('暂时读不到画面，请选择可播放的本地视频。');
  const info = [`${videoWidth} × ${videoHeight}`, duration.toFixed(2)+' 秒'];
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
    <div class="compare-row"><label>秒 <input aria-label="${label}定位秒数" data-position type="number" min="0" step="any" disabled></label>
      <button type="button" data-cue class="button button-light" aria-label="${label}设为对齐点" disabled>设为对齐点</button><output>尚未对齐</output></div>
  </section>`;
}

export function openVideoComparison({ index, seconds, ratio, onNote, shot, reference, motionReference, onReference, offset=0, film, previous, openShot, openCover }) {
  if (film) {
    index=-1;
    shot=comparisonTrack(film);
    motionReference=film.original;
    ratio=film.ratio;
  }
  const clipRate=shotRate(shot);
  const saved=videoAttachment(shot?.asset,shot?.localVideo);
  const original=shot?.motion && shot.motion.sha256===motionReference?.sha256 ?
    videoAttachment(motionReference.path,motionReference) : null;
  if(original) {reference=undefined;onReference=undefined;}
  const dialog = document.createElement('dialog');
  dialog.className = 'recovery-dialog compare-dialog';
  dialog.setAttribute('aria-labelledby', 'compare-title');
  dialog.innerHTML = `<div class="compare-row"><h2 id="compare-title">${film?'成片':'镜头 '+(index+1)} · 动作对照</h2>
    <button type="button" class="button button-light" data-close>关闭</button></div>
    <p>${film?'整片按第一个入点同步，每镜按各自的入点重新对齐。时间相同仍需人工核对姿势与节奏。':original?'从原片切点与本镜入点同步播放，点击标记可对照关键动作。临时换片只在本窗口有效。':
      '拖到同一个动作或输入时间，再分别点“设为对齐点”。同步播放限两段重叠的范围。选取的参考录屏不会上传。'}</p>
    ${film?`<div class="film-jump">
      <label>对照范围 <select data-film-range aria-label="对照范围"><option value="-1">整片 · ${film.segments.length} 镜</option>
      ${film.segments.map(row=>'<option value="'+row.index+'">镜头 '+(row.index+1)+' · 成片 '+stamp(row.startUs/1e6)+' · '+row.difference+'</option>').join('')}</select></label>
      <span data-film-summary role="status"></span>
      ${previous?'<small data-previous-cuts>单镜可对照上一版。'+(previous.changed.length?'素材或截取范围有变动的镜头 '+previous.changed.map(i=>i+1).join('、'):'各镜素材和截取范围相同。')+'</small>':''}
      ${openShot?'<button type="button" class="button button-light" data-film-shot disabled>回到分镜</button>':''}
      ${openCover?'<button type="button" class="text-link" data-film-cover disabled>用成片当前画面选封面</button>':''}
      ${film.legacy?'<small>旧版成片未保存原动作切点，以下使用当前项目的参考片和标记。</small>':''}
    </div>`:''}
    <label class="compare-reuse" ${onReference?'':'hidden'}><input type="checkbox" data-reuse ${reference?'checked':''}>在此项目继续使用参考录屏。换项目或刷新后释放。</label>
    <div class="compare-grid">${trackMarkup('参考录屏', 'reference')}${trackMarkup(film?'最终成片':'本镜原片', 'local')}</div>
    <section class="compare-sync">
      <div class="compare-row compare-beats" data-beats hidden></div><p data-motion-match hidden></p>
      ${previous?'<div class="compare-row compare-beats" data-review-times hidden></div>':''}
      <div class="compare-row"><button type="button" class="button button-green" data-play disabled>同步播放</button>
        <button type="button" class="button button-light" data-step="-0.1" disabled>− 0.1 秒</button>
        <button type="button" class="button button-light" data-step="${-1/clipRate}" disabled>− ${original?'1/'+clipRate+' 秒':'1 帧'}</button>
        <button type="button" class="button button-light" data-back disabled>回到对齐点</button>
        <button type="button" class="button button-light" data-step="${1/clipRate}" disabled>＋ ${original?'1/'+clipRate+' 秒':'1 帧'}</button>
        <button type="button" class="button button-light" data-step="0.1" disabled>＋ 0.1 秒</button>
        <label>速度 <select data-rate><option value="0.25">0.25×</option><option value="0.5" selected>0.5×</option><option value="1">1×</option></select></label></div>
      <input type="range" min="0" max="1" step="any" value="0" aria-label="两段视频共同进度" disabled>
      <div class="compare-row compare-clock"><output data-times aria-live="off">请选择两段视频</output><span data-range></span></div>
      ${film?'<div data-compare-shift hidden><span></span><button class="text-link" type="button">恢复按入点对齐</button></div>':''}
    </section>
    ${film && saved.size<=1024**3 ? '<section class="film-rhythm" aria-label="全片节奏检查"></section>' : ''}
    ${film && openShot ? '<details class="film-notes"></details>' : ''}
    <section class="motion-audit" data-motion-audit hidden>
      ${previous?'<label class="audit-previous" hidden><input type="checkbox" data-with-previous> 同时取上一版画面</label>':''}
      <button type="button" class="button button-light" data-audit>查看同一时刻的对照图</button>
      <div role="status" data-audit-body></div>
    </section>
    <div class="field" ${film?'hidden':''}><label for="compare-note">动作与衔接备注</label><textarea id="compare-note" rows="2" maxlength="1000" placeholder="例如，录屏里爪垫已到镜头前，本镜两爪还在耳边。"></textarea></div>
    <div class="compare-row"><button type="button" class="button button-light" data-add ${film?'hidden':''} disabled>把两个时间点和备注写入本镜</button>
      <p data-message role="status">${film?'只查看，不改动草稿或验收状态。':'保留原备注和验收状态'}</p></div>`;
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
  // Keep the actual cursor separate from a range control's rounded value.
  let cursor=0,atEnd=false;
  const audit=find('[data-motion-audit]'),auditButton=find('[data-audit]'),auditBody=find('[data-audit-body]');
  const previousOption=previous && find('[data-with-previous]');
  let checking,extracting=false;
  const pace=film && find('.film-rhythm');
  const shiftNotice=film && find('[data-compare-shift]');
  function alignPair(positions,label,caption) {
    const offsets=tracks.map((t,i)=>comparePosition(positions[i],{start:t.from,end:t.to,exclusive:t.exclusive},t.grid));
    for (const [i,t] of tracks.entries()) {
      t.cue=offsets[i];
      t.cueText.textContent=label+stamp(t.cue);
    }
    align(true);
    shiftNotice.hidden=false;
    shiftNotice.querySelector('span').textContent=caption;
  }
  if (shiftNotice) shiftNotice.querySelector('button').onclick=()=>{
    const focus=trackTime(tracks[0])-tracks[0].from;
    find('[data-film-range]').dispatchEvent(new Event('change'));
    seek(focus);
    play.focus({preventScroll:true});
  };
  const rhythm=pace && filmRhythmPanel(pace,{film,stop,
    busy(value) { auditButton.disabled=value; },
    locate(row,pair) {
      if (!tracks.every(t=>t.bound && t.duration)) return;
      const selector=find('[data-film-range]');
      selector.value=String(row.index);
      selector.dispatchEvent(new Event('change'));
      if (pair) {
        const timing='成片的变化估计比原片'+(row.lag<0?'早':'晚')+Math.abs(row.lag)+' 帧。';
        alignPair(pair.map((n,i)=>tracks[i].from+n/clipRate),'试对齐 ',timing+'仅调整本次预览，取帧和导出仍按入点。');
        message.textContent='按估算时差回看，请核对实际动作。';
      } else {
        seek(row.offset);
        message.textContent='已按本镜入点对齐，暂停在建议回看的位置。请核对实际动作。';
      }
      play.focus({preventScroll:true});
      find('.compare-grid').scrollIntoView({block:'start'});
    }
  });
  function enableRhythm() { rhythm?.ready(!extracting && tracks.every(t=>t.bound && t.duration)); }
  function resetAudit() {
    checking?.abort();checking=undefined;
    extracting=false;enableRhythm();
    auditBody.replaceChildren();auditButton.textContent='查看同一时刻的对照图';
    audit.hidden=true;
  }
  previousOption?.addEventListener('change',()=>{resetAudit();motionStatus();});
  auditButton.addEventListener('click',async()=>{
    if(checking) { resetAudit();audit.hidden=false;return; }
    if(!original || !saved || !tracks.every(t=>t.bound && t.duration)) return;
    stop();
    checking=new AbortController();
    const {signal}=checking;
    extracting=true;enableRhythm();
    auditButton.textContent='取消取帧';
    const prior=index>=0 && previousOption?.checked ? {previous,index,draftId:film.draftId} : undefined;
    auditBody.textContent=prior?'正在本机核对原片、上一版和当前成片，按各自入点取帧…':'正在本机核对两段视频并提取标记、首尾和中间画面…';
    try {
      const {showAudit}=await import('./motion-audit.js');
      signal.throwIfAborted();
      await showAudit(auditBody,{source:original,result:saved,shot,index,signal,archive:film?.archive,prior,stop,locate(offsetUs) {
        if (signal.aborted || !tracks.every(t=>t.bound && t.duration)) return;
        stop();
        for(const [i,t] of tracks.entries()) {
          t.cue=t.from;t.cueSet=false;
          t.cueText.textContent=(i?'选段入点 ':'原片切点 ')+stamp(t.cue);
        }
        align();
        seek(offsetUs/1e6);
        message.textContent='已按分镜入点重新对齐，暂停在所选时刻。';
        play.focus({preventScroll:true});
        find('.compare-grid').scrollIntoView({block:'start'});
      }});
      if(!signal.aborted) auditButton.textContent='收起对照图';
    } catch (error) {
      if(signal.aborted) return;
      checking=undefined;auditButton.textContent='重试取帧';
      auditBody.textContent=error.message;
    } finally {
      if (!signal.aborted) { extracting=false;enableRhythm(); }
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
    t.file=undefined; t.from=0; t.to=undefined; t.exclusive=false; t.grid=undefined; t.seek=undefined;
    t.url = null; t.duration = null; t.cue = 0; t.cueSet = false; t.cueButton.disabled = true;
    t.position.disabled = true; t.position.value = '';
    t.info.textContent = ''; t.cueText.textContent = '尚未对齐';
    t.fileName.textContent=''; t.pick.textContent='选择文件';
    t.holder.textContent = '选择本地视频';
  }
  const trackTime=t=>{
    const raw=t.video.currentTime;
    if (t.seek && Math.abs(raw-t.seek.at)<.0000015) return t.seek.position;
    t.seek=undefined;
    return Math.max(0,raw-t.origin);
  };
  function seekTrack(t,position) {
    const at=decoderTime(t.origin+position,t.origin+t.to);
    t.seek={at,position};
    // A redundant seek (even to zero) can interrupt a buffered video.
    if (Math.abs(t.video.currentTime-at)>.000001) t.video.currentTime=at;
  }
  const coverButton=film && openCover && find('[data-film-cover]');
  if (coverButton) coverButton.onclick=()=>{
    stop();
    try {
      const movie=tracks[1], seconds=trackTime(movie);
      if (!movie.bound || !movie.duration || movie.video.seeking || movie.video.readyState<2 ||
          seconds<movie.from-.000001 || seconds>=movie.to-.000001)
        throw new Error('请先把成片定位到本段的有效画面。');
      openCover(seconds);
    } catch (error) {
      message.textContent=error.message;
      message.scrollIntoView({block:'nearest'});
    }
  };
  const jumpShot=film && openShot && find('[data-film-shot]');
  const notes=jumpShot && filmNotesPanel(find('.film-notes'),{
    film,stop,
    locate(row) {
      if (!tracks.every(t=>t.bound && t.duration)) throw new Error('请先核对两段视频。');
      const selector=find('[data-film-range]');
      selector.value='-1';
      selector.dispatchEvent(new Event('change'));
      const targets=[row.sourceUs/1e6,row.frame/clipRate];
      // Reviewers can independently seek the two players. A note restores
      // both positions even when the original and the movie drift apart.
      alignPair(targets,'标记位置 ','按标记时的两个位置回看。');
      message.textContent='已停在镜头 '+(row.index+1)+' 的标记。切换对照范围可恢复按入点对齐。';
      play.focus({preventScroll:true});
      find('.compare-grid').scrollIntoView({block:'start'});
    },
    snapshot(flag) {
      if (!tracks.every(t=>t.bound && t.duration && !t.video.seeking && t.video.readyState>=2))
        throw new Error('正在定位画面，请等两边显示后再标记。');
      if (tracks.some(t=>trackTime(t)<t.from-.000001 || trackTime(t)>=t.to-.000001))
        throw new Error('画面超出当前选段，请先切换对照范围。');
      return filmNote(film,trackTime(tracks[0]),trackTime(tracks[1]),flag);
    },
    apply(rows) { return openShot(film.segments[rows[0].index],rows); }
  });
  const filmRow=()=>index>=0 ? film.segments[index] : filmShotAt(film,trackTime(tracks[1]));
  function clock() {
    for (const t of tracks) {
      if (t.duration && document.activeElement !== t.position) t.position.value = positionValue(trackTime(t));
    }
    if (!tracks.every(t => t.duration)) return;
    if (jumpShot) {
      const row=filmRow();
      jumpShot.disabled=!row?.shotId || !tracks.every(t=>t.bound);
      const label=row?.shotId ? '回到分镜 '+(row.index+1) : '回到分镜';
      if (jumpShot.textContent!==label) jumpShot.textContent=label;
    }
    times.textContent = `录屏 ${stamp(trackTime(tracks[0]))}　${film?'成片':'原片'} ${stamp(trackTime(tracks[1]))}`;
  }
  function seek(offset) {
    if (!span) return;
    atEnd=offset>=span.end-.000001;
    const target = comparePosition(atEnd?span.end:offset,span,span.grid);
    for (const t of tracks) {
      const position = comparePosition(t.cue+target,{start:t.from,end:t.to,exclusive:t.exclusive},t.grid);
      seekTrack(t,position);
    }
    cursor=target;
    slider.value = String(atEnd?span.end:target); clock();
  }
  function motionStatus() {
    if(previousOption) previousOption.parentElement.hidden=index<0;
    const priorTimes=previous && find('[data-review-times]');
    if (priorTimes) {
      priorTimes.replaceChildren();
      const times=previous.marks[index] || [];
      priorTimes.hidden=!times.length || !span || !tracks.every(t=>t.bound && t.duration);
      if(!priorTimes.hidden) {
        priorTimes.append('返工记录');
        for (const {offsetUs,flags} of times) {
          const jump=document.createElement('button');
          jump.type='button';
          jump.textContent=stamp(offsetUs/1e6)+' · '+flags.join('、');
          jump.disabled=offsetUs>=Math.round(Math.min(...tracks.map(t=>t.to-t.from))*1e6);
          if(jump.disabled) jump.title='时间点已超出当前共同画面范围';
          jump.onclick=()=>{
            find('[data-film-range]').dispatchEvent(new Event('change'));
            seek(offsetUs/1e6);
            play.focus({preventScroll:true});
            find('.compare-grid').scrollIntoView({block:'start'});
          };
          priorTimes.append(jump);
        }
      }
    }
    audit.hidden=!(original && saved && tracks.every(t=>t.bound && t.duration)) ||
      !!(film && (shot.motion.beats.length>12 || saved.size>1024**3));
    const markers=find('[data-beats]'), state=find('[data-motion-match]');
    markers.hidden=state.hidden=true;
    markers.replaceChildren();
    if(!original || !tracks[0].bound || !tracks[0].duration) return;
    const [source,target]=tracks;
    const many=film && shot.motion.beats.length>12;
    for(const {us,note} of many ? [] : shot.motion.beats) {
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
      (film?'成片选段比原动作':'本镜选段比原动作')+(delta>0?'长':'短')+' '+Math.abs(delta).toFixed(3)+' 秒。请核对首尾和中间动作，联播只覆盖共同范围。' :
      '两段时长相符。请核对具体动作方向、遮挡和节奏。';
    if (film && saved.size>1024**3) state.textContent+=' 成片超过 1 GB，仅支持联播。';
    else if (many) state.textContent+=' 切换到单个镜头可查看动作标记和对照图。';
    if(!target.bound) state.textContent='临时对照 · '+state.textContent;
  }
  function align(reset = false) {
    stop();
    if (shiftNotice) shiftNotice.hidden=true;
    span = sharedWindow(tracks);
    cursor=0;atEnd=false;
    if (span && tracks.some(t=>t.exclusive)) {
      span.exclusive=true;
      if (tracks.filter(t=>t.exclusive).every(t=>t.grid===clipRate)) span.grid=clipRate;
    }
    motionStatus();
    enableRhythm();
    slider.disabled = play.disabled = back.disabled = !span;
    for (const button of steps) button.disabled = !span;
    add.disabled = !tracks.every(t => t.duration);
    // Keep the route back to the whole movie even if a shot has no overlap.
    if (film) find('[data-film-range]').disabled=add.disabled;
    if (coverButton) coverButton.disabled=add.disabled || !tracks[1].bound;
    if (jumpShot) {
      notes.ready(!add.disabled && tracks.every(t=>t.bound));
      if (add.disabled) jumpShot.disabled=true;
    }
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
    const offset = trackTime(tracks[1]) - tracks[1].cue;
    if (offset >= span.end - .001 || tracks.some(t => t.video.ended || t.exclusive && trackTime(t)>=t.to)) {
      stop(); seek(span.end); return;
    }
    const reference = tracks[0], expected = reference.cue + offset;
    if (!reference.video.seeking && Math.abs(trackTime(reference) - expected) > .08) {
      reference.video.currentTime = reference.origin+clamp(expected, reference.from, reference.to);
    }
    cursor=offset;
    slider.value = String(offset); clock();
    frame = requestAnimationFrame(tick);
  }
  async function toggle() {
    if (playing) { stop(); return; }
    if (!span) return;
    if (document.hidden) { stop(); message.textContent = hiddenMessage; return; }
    if (atEnd || cursor >= span.end) seek(span.end > 0 ? 0 : span.start);
    else seek(cursor);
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
  if (film) {
    const selector=find('[data-film-range]'),summary=find('[data-film-summary]');
    jumpShot?.addEventListener('click',()=>{
      stop();
      try {
        if (notes.pending()) {
          notes.reveal(); message.textContent='有尚未带回的问题。请先带回制作台，或移除问题后再跳转。'; return;
        }
        if (!openShot(filmRow())) message.textContent='已停留在对照页，制作表单保持原样。';
      } catch (error) {
        message.textContent=error.message;
        message.scrollIntoView({block:'nearest'});
      }
    });
    summary.textContent=film.summary;
    selector.disabled=true;
    selector.addEventListener('change',()=>{
      if (!tracks.every(t=>t.duration && t.bound)) return;
      stop();resetAudit();
      index=Number(selector.value);
      shot=comparisonTrack(film,index);
      const row=film.segments[index];
      const start=shot.motion.startUs/1e6,end=shot.motion.endUs/1e6;
      const delta=row && row.endDeltaUs-row.deltaUs;
      summary.textContent=row ? '本镜起点'+row.difference+' · '+(Math.abs(delta)<2?'本镜时长相符':
        '本镜'+(delta<0?'短 ':'长 ')+stamp(Math.abs(delta)/1e6)) : film.summary;
      for (const [i,t] of tracks.entries()) {
        t.from=i?shot.cut.startFrame/clipRate:start;
        t.to=Math.min(t.duration,i?shot.cut.endFrame/clipRate:end);
        t.cue=t.from; t.cueSet=false;
        t.position.min=String(t.from);t.position.max=String(t.to);
        t.cueText.textContent=(i?'成片入点 ':'原片切点 ')+stamp(t.cue);
        t.info.textContent=t.summary+' · 选段 '+stamp(t.from)+'–'+stamp(t.to);
      }
      message.textContent='按原始入点对齐。';
      align(true);
      dialog.scrollTop=0;
    });
  }
  tracks.forEach((t, i) => {
    if (film) { t.pick.hidden=true; t.input.disabled=true; t.cueButton.hidden=true; }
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
      video.setAttribute('aria-label', i ? film?'最终成片':'本镜原片' : '参考录屏');
      t.video = video;
      const active = () => t.video === video && !closed;
      video.addEventListener('loadedmetadata', () => {
        if (!active()) return;
        try {
          t.origin=bound ? ((i?saved:motionReference).videoStartUs||0)/1e6 : 0;
          const duration=bound ? (i?pictureSeconds(saved):motionReference.duration)||video.duration : video.duration;
          const summary=mediaSummary({videoWidth:video.videoWidth,videoHeight:video.videoHeight,duration}, i ? seconds : null, i ? ratio : null);
          if (bound && i && saved.duration && Math.abs(video.duration-saved.duration)>1/clipRate)
            throw new Error('镜头时长与记录不符，请核对原文件。');
          const motion=bound && !i && shot.motion, cut=bound && i && shot.cut;
          const from=motion ? motion.startUs/1e6 : cut ? cut.startFrame/clipRate : 0;
          const end=motion ? motion.endUs/1e6 : cut ? cut.endFrame/clipRate : duration;
          if(motion && end+t.origin-video.duration>.002) throw new Error('参考录屏时长无法覆盖选段，请核对原片。');
          const to=Math.min(duration,video.duration-t.origin,end);
          t.bound=bound;
          if (to<=from) throw new Error('原片无法覆盖选段，请重新选择。');
          const guess=!original && !i && Number.isFinite(offset) && offset>0 && offset<video.duration-.01 ? offset : from;
          t.from=from; t.to=to; t.cue=guess;
          t.exclusive=!!(motion || cut || t.origin || to<video.duration-.002);
          t.grid=motion ? motion.frameRate : cut ? clipRate : undefined;
          t.file=file;
          t.summary = (bound ? (i?film?'成片 · ':'项目原片 · ':'原动作 · ') : attached ? '临时对照，项目未换片 · ' : !i && reference===file ? '本次录屏 · ' : '') + summary;
          t.info.textContent=t.summary +
            (motion || cut ? ' · 选段 '+stamp(from)+'–'+stamp(to) : '');
          t.duration = duration; t.cueButton.disabled = t.position.disabled = false;
          t.position.min = String(from); t.position.max = String(to);
          t.position.value = positionValue(guess);
          if (guess+t.origin>0) seekTrack(t,guess);
          t.cueText.textContent = (motion ? '原片切点 ' : film ? '成片入点 ' : !i && guess>0 ? '按前镜时长估算 ' : '默认 ') + stamp(guess);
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
      if (Number.isFinite(seconds)) seekTrack(t,comparePosition(seconds,{start:t.from,end:t.to,exclusive:t.exclusive},t.grid));
      t.position.value = positionValue(trackTime(t)); clock();
    });
    t.position.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); t.position.blur(); }
    });
    t.cueButton.addEventListener('click', () => {
      if (!t.video || !t.duration) return;
      stop();
      const position=trackTime(t);
      if (position<t.from-.000001 || position>t.to || t.exclusive && position>=t.to-.000001) {
        message.textContent='当前时间不在所用选段内，请在选段范围内对齐。'; return;
      }
      t.cue = Math.max(t.from,position); t.cueSet = true;
      t.cueText.textContent = '已对齐 ' + stamp(t.cue);
      align(tracks.every(item => item.cueSet));
    });
  });
  slider.addEventListener('input', () => { stop(); seek(Number(slider.value)); });
  for (const button of steps) button.addEventListener('click', () => {
    stop(); seek(cursor + Number(button.dataset.step));
  });
  rate.addEventListener('change', () => { for (const t of tracks) if (t.video) t.video.playbackRate = Number(rate.value); });
  back.addEventListener('click', () => { stop(); seek(0); });
  play.addEventListener('click', toggle);
  add.addEventListener('click', () => {
    if (!onNote || !tracks.every(t => t.duration)) return;
    stop(); clock();
    if (!note.value.trim()) { message.textContent = '请先写下看到的动作或衔接问题。'; note.focus(); return; }
    try {
      onNote(`[录屏 ${stamp(trackTime(tracks[0]))} / 本镜 ${stamp(trackTime(tracks[1]))}] ${note.value.trim()}`);
      note.value = '';
      message.textContent = '已追加到本镜备注，保存项目后归档。';
    } catch (error) { message.textContent = error.message; }
  });
  function canClose() {
    if (notes?.unsaved()) return confirm('标记暂存失败，仍要放弃这些标记并关闭？');
    return !note.value.trim() || confirm('对照备注尚未写入本镜，放弃这段文字？');
  }
  function dispose() {
    if (closed) return;
    closed = true; stop(); rhythm?.cancel(); tracks.forEach(release);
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
