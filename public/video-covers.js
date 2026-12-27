import { dialog } from './workspace-ui.js';
import { videoAttachment } from '../shared/local-video.mjs';
import { verifyLocalVideo } from './local-video.js';
import { storedZip } from '../shared/stored-zip.mjs';
import { coverName, coverSizes, coverSpan, coverPosition, frameChoices, frameFit, frameQuality, linkedCovers, maxCoverSize } from '../shared/video-covers.mjs';

const stamp = ms => Number((ms/1000).toFixed(3)) + ' 秒';
const mediaUrl = path => '/api/media?path=' + encodeURIComponent(path);
const hint = ratio => ratio==='3:4'?'抖音竖版':ratio==='4:3'?'抖音横版 · B 站':'B 站宽版';
const sha256 = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))]
  .map(n=>n.toString(16).padStart(2,'0')).join('');

export function coverPanel(draft,editable) {
  if (draft.format!=='视频') return '';
  const group=linkedCovers(draft);
  const available = !!videoAttachment(draft.asset,draft.localVideo);
  if ((!available || !editable) && !draft.localCovers) return '';
  const caption = draft.platform === 'douyin'
    ? '抖音自动发布沿用平台选帧。要使用这组封面，请下载后在投稿页设置。'
    : draft.platform === 'bilibili'
      ? 'B 站投稿时请检查 4:3 和 16:9 两张封面。'
      : '手动投稿时请检查平台封面。';
  return '<section class="plan-covers" aria-label="本机封面"><div>' +
    (editable && available ? '<button class="button button-light" type="button" data-plan="pick-cover">' +
      (group?'重新选帧':'从视频选封面')+'</button>' : '') +
    (editable && available ? '<button class="text-link" type="button" data-plan="cover-now">用预览画面选封面</button>' : '') +
    (group ? '<button class="text-link" type="button" data-plan="export-covers">下载三张封面</button>' : '') +
    (draft.localCovers && editable ? '<button type="button" class="text-link" data-plan="detach-covers">取消关联</button>' : '') +
    '</div>' + (group ? '<div class="cover-saved" aria-busy="true">' +
      group.images.map(file=>'<figure><canvas width="'+file.width/5+'" height="'+file.height/5+'" role="img" aria-label="'+file.ratio+' 本机封面"></canvas><figcaption>'+file.ratio+'</figcaption></figure>').join('') +
      '</div><small data-cover-check role="status">正在核对本机封面…</small><small>取帧 · '+stamp(group.atMs)+' · '+caption+'</small>'
      : draft.localCovers ? '<small role="alert">封面与原片不匹配，请重新选择或取消关联。</small>'
      : '<small>自动推荐视频画面，准备 3:4、4:3 和 16:9 三张 PNG。</small>') + '</section>';
}

function paint(canvas,video,width,height) {
  canvas.width=width; canvas.height=height;
  const ctx=canvas.getContext('2d',{alpha:false});
  if (!ctx) throw new Error('当前浏览器无法绘制封面。');
  const srcW=video.videoWidth,srcH=video.videoHeight;
  const fit=frameFit(srcW,srcH,width,height);
  if (fit.width<width || fit.height<height) {
    const scale=1.25*Math.max(width/srcW,height/srcH);
    ctx.filter='blur('+Math.round(Math.min(width,height)*0.043)+'px)';
    ctx.drawImage(video,(width-srcW*scale)/2,(height-srcH*scale)/2,srcW*scale,srcH*scale);
    ctx.filter='none';
    ctx.fillStyle='rgba(10,17,24,.28)'; ctx.fillRect(0,0,width,height);
  }
  ctx.imageSmoothingQuality='high';
  ctx.drawImage(video,fit.x,fit.y,fit.width,fit.height);
}

function sample(video) {
  const {width,height}=frameFit(video.videoWidth,video.videoHeight,144,144);
  const canvas=document.createElement('canvas');
  canvas.width=width; canvas.height=height;
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  ctx.drawImage(video,0,0,width,height);
  return {canvas,score:frameQuality(ctx.getImageData(0,0,width,height).data,width,height)};
}

function ready(video,event,signal,action) {
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const dispose=()=>{
      clearTimeout(timer); video.removeEventListener('error',failed);
      video.removeEventListener(event,success); signal.removeEventListener('abort',abort);
    };
    const success=()=>{ dispose(); resolve(); };
    const failed=()=>{ dispose(); reject(new Error('视频画面读取失败，请检查本机视频。')); };
    const abort=()=>{ dispose(); reject(signal.reason); };
    const timer=setTimeout(failed,30000);
    signal.addEventListener('abort',abort,{once:true});
    video.addEventListener(event,success,{once:true});
    video.addEventListener('error',failed,{once:true});
    try { action(); } catch (error) { dispose(); reject(error); }
  });
}
async function seek(video,ms,signal) {
  const at=ms/1000;
  if (Math.abs(video.currentTime-at)>0.0001 || video.seeking)
    await ready(video,'seeked',signal,()=>{ video.currentTime=at; });
  if (video.readyState<2 || video.seeking || Math.abs(video.currentTime-at)>0.045)
    throw new Error('未能定位画面，请重新选择时间点。');
}

async function saveFrame(canvas,spec,signal) {
  const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
  if (!blob?.size || blob.size>maxCoverSize) throw new Error('封面图片生成失败，请换一帧重试。');
  const digest=await sha256(await blob.arrayBuffer());
  signal.throwIfAborted();
  const response=await fetch('/api/uploads?name='+coverName(spec.ratio),{
    method:'POST',body:blob,mode:'same-origin',redirect:'error',
    headers:{'Content-Type':'application/octet-stream','X-Doufeng-Cover':spec.ratio},
    signal:AbortSignal.any([signal,AbortSignal.timeout(30000)])
  });
  const record=await response.json();
  if (!response.ok) throw new Error(record.message || '封面未能保存到本机。');
  if (!record.ok || !record.path || record.size!==blob.size || record.sha256!==digest ||
    record.width!==spec.width || record.height!==spec.height) throw new Error('封面保存结果不完整，请重新核对。');
  return {...spec,path:record.path,sha256:digest,size:blob.size};
}

async function coverBytes({ratio,path,size,sha256:hash},signal) {
  const response=await fetch(mediaUrl(path),{cache:'no-store',mode:'same-origin',redirect:'error',signal});
  if (!response.ok || response.headers.get('content-type')!=='image/png' ||
      Number(response.headers.get('content-length'))!==size)
    throw new Error(ratio+' 封面不可用，请从原片重新选帧。');
  const bytes=new Uint8Array(await response.arrayBuffer());
  if (bytes.length!==size || await sha256(bytes)!==hash)
    throw new Error(ratio+' 封面已变化，请重新选帧。');
  return bytes;
}

// Paint only the exact bytes we verified. A second <img src=path> request
// could see a different file, even when it has the same size and name.
export async function previewCovers(panel,draft,signal) {
  const group=linkedCovers(draft), grid=panel.querySelector('.cover-saved');
  if (!group || !grid) return;
  const status=panel.querySelector('[data-cover-check]');
  const canvases=grid.querySelectorAll('canvas');
  const pending=AbortSignal.any([signal,AbortSignal.timeout(30000)]);
  const results=await Promise.allSettled(group.images.map(async (file,i)=>{
    const bytes=await coverBytes(file,pending);
    pending.throwIfAborted();
    const bitmap=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
    try {
      if (bitmap.width!==file.width || bitmap.height!==file.height) throw new Error('封面尺寸已变化。');
      if (!pending.aborted && grid.isConnected) {
        const canvas=canvases[i];
        canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);
      }
      pending.throwIfAborted();
    } finally { bitmap.close(); }
  }));
  if (signal.aborted || !grid.isConnected) return;
  const invalid=[];
  results.forEach((result,i)=>{
    if (result.status==='rejected') {
      invalid.push(group.images[i].ratio);
      canvases[i].hidden=true;
      canvases[i].nextElementSibling.textContent+=' · 不可用';
    }
  });
  grid.setAttribute('aria-busy','false');
  if (invalid.length) {
    status.setAttribute('role','alert');
    status.textContent=invalid.join('、')+' 封面核对失败。请检查本机文件，或重新选帧。';
  } else status.textContent='已核对三张本机封面';
}

export async function exportCovers(draft,signal) {
  const group=linkedCovers(draft);
  if (!group) throw new Error('请先为当前视频选择封面。');
  const file=videoAttachment(draft.asset,draft.localVideo);
  await verifyLocalVideo(file,mediaUrl(file.path),signal);
  const entries=[];
  for (const image of group.images) entries.push([coverName(image.ratio),await coverBytes(image,signal)]);
  signal.throwIfAborted();
  const link=document.createElement('a');
  link.download='豆蜂-视频封面-'+group.atMs+'ms.zip';
  link.href=URL.createObjectURL(new Blob(storedZip(entries).parts,{type:'application/zip'}));
  try { link.click(); } finally { setTimeout(()=>URL.revokeObjectURL(link.href),30000); }
}

export function pickCovers(draft, { signal, current, apply, position }) {
  const file=videoAttachment(draft.asset,draft.localVideo), old=linkedCovers(draft);
  if (!file) throw new Error('请重新选择本机视频，核对后再选封面。');
  signal.throwIfAborted();
  const url=mediaUrl(file.path);
  const modal=dialog('从视频选封面',
    '<section class="cover-editor"><p>选择一帧，三种画幅会一起更新。补边保留完整画面。</p>' +
    '<div class="cover-frames" aria-label="候选画面"></div>' +
    '<div class="cover-scrub"><label for="cover-time">取帧位置</label><output for="cover-time"></output>'+
    '<button type="button" data-step="-100" aria-label="向前 0.1 秒">−0.1</button>' +
    '<input id="cover-time" type="range" min="0" step="1" value="0" disabled>' +
    '<button type="button" data-step="100" aria-label="向后 0.1 秒">+0.1</button></div>' +
    '<div class="cover-recall" hidden><button class="text-link" type="button" data-current-frame disabled></button>'+
    '<button class="text-link" type="button" data-old-frame hidden disabled></button></div>'+
    '<div class="cover-preview">'+coverSizes.map(({ratio})=>'<figure><canvas aria-label="'+ratio+' 封面预览"></canvas>'+
      '<figcaption><b>'+ratio+'</b> '+hint(ratio)+'</figcaption></figure>').join('')+'</div>' +
    '<footer><p role="status" aria-live="polite">正在核对本机视频…</p>'+
      '<button type="button" class="button button-green" data-cover-apply disabled>使用这帧</button></footer></section>',
    {wide:true});
  modal.classList.add('cover-modal');
  const find=key=>modal.querySelector(key);
  const samples=find('.cover-frames'), previews=[...modal.querySelectorAll('.cover-preview canvas')];
  const applyButton=find('[data-cover-apply]'), status=find('[role=status]'), slider=find('input'), output=find('output');
  const video=document.createElement('video');
  video.muted=true; video.playsInline=true; video.preload='auto';
  const stop=new AbortController(), active=stop.signal;
  let drawing=false, busy=false, at=-1, durationMs=0, selected=-1, canSeek=false;
  const available=()=>modal.open && !signal.aborted && !active.aborted && current();
  const close=()=>{if (modal.open) modal.close();};
  signal.addEventListener('abort',close,{once:true});
  modal.addEventListener('close',()=>{
    stop.abort(); signal.removeEventListener('abort',close);
    video.pause(); video.removeAttribute('src'); video.load();
    for (const canvas of previews) canvas.width=canvas.height=0;
  },{once:true});
  const update=()=>{
    slider.disabled=busy || !canSeek;
    for(const button of modal.querySelectorAll('[data-at],[data-step],[data-current-frame],[data-old-frame]')) {
      button.disabled=busy || !canSeek;
      if (button.dataset.at) button.setAttribute('aria-pressed',String(Number(button.dataset.at)===selected));
    }
    applyButton.disabled=busy || !canSeek || drawing || at!==selected || at<0 || !available();
  };
  const fail=error=>{
    if(!modal.open || active.aborted) return;
    status.textContent=error.name==='TimeoutError'?'核对超时，请检查文件后再试。':
      error.message || '未能处理视频画面，请重新打开。';
    status.classList.add('warning');
    update();
  };
  async function draw() {
    if (drawing || busy || !canSeek) return;
    drawing=true; update();
    try {
      while (selected!==at && available()) {
        const target=selected;
        await seek(video,target,active);
        if (!available()) return;
        if (target!==selected) continue;
        for (const [i,spec] of coverSizes.entries()) paint(previews[i],video,spec.width,spec.height);
        at=target;
        modal.classList.add('ready');
        status.classList.remove('warning');
        status.textContent='请检查主体、动作和文字。选好后保存草稿，封面只保存在本机。';
      }
    } catch (error) { fail(error); }
    finally { drawing=false; update(); }
  }
  function choose(ms) {
    if (!canSeek || busy) return;
    selected=Math.max(Number(slider.min),Math.min(Number(slider.max),Math.round(ms)));
    slider.value=String(selected);
    slider.setAttribute('aria-valuetext',stamp(selected));
    output.textContent=stamp(selected)+' / '+stamp(durationMs);
    update(); void draw();
  }
  slider.oninput=()=>choose(Number(slider.value));
  for (const step of modal.querySelectorAll('[data-step]')) step.onclick=()=>choose(selected+Number(step.dataset.step));
  async function load() {
    update();
    await Promise.all([
      ready(video,'loadeddata',active,()=>{ video.src=url; }),
      verifyLocalVideo(file,url,AbortSignal.any([active,AbortSignal.timeout(120000)]))
    ]);
    if (!available()) return;
    durationMs=Math.round(video.duration*1000);
    const positions=frameChoices(durationMs,file);
    if (!positions.length || file.duration && Math.abs(Math.round(file.duration*1000)-durationMs)>100)
      throw new Error('时长与视频记录不一致，请重新选择视频。');
    const {start,end}=coverSpan(durationMs,file);
    slider.min=String(start);
    slider.max=String(end-1);
    if (start || end<durationMs)
      find('.cover-editor > p').textContent='已跳过仅有声音的部分。画面范围 '+stamp(start)+' 至 '+stamp(end)+'，按原文件时间选帧。';
    const chosen=position && coverPosition(position.seconds,durationMs,file,position.rate);
    if (position && chosen==null) throw new Error('当前位置没有可用画面，请先暂停在视频有效范围内。');
    const previous=old?.atMs>=start && old.atMs<end ? old.atMs : undefined;
    if (position || previous!==undefined) {
      find('.cover-recall').hidden=false;
      const recall=find('[data-current-frame]');
      recall.hidden=!position;
      if (position) {
        recall.textContent=(position.comparison?'回到对照画面':'回到预览画面')+' · '+stamp(chosen);
        recall.onclick=()=>choose(chosen);
      }
      const restore=find('[data-old-frame]');
      if (previous!==undefined) {
        restore.hidden=false;
        restore.textContent='回到原封面 · '+stamp(previous);
        restore.onclick=()=>choose(previous);
      }
    }
    let best;
    for (const [i,ms] of positions.entries()) {
      status.textContent='正在比较候选画面 '+(i+1)+' / '+positions.length;
      await seek(video,ms,active);
      if (!available()) return;
      const {score,canvas}=sample(video);
      const button=document.createElement('button');
      button.type='button'; button.dataset.at=String(ms);button.disabled=true;
      const label=document.createElement('span'); label.textContent=stamp(ms);
      button.append(canvas,label); samples.append(button);
      button.onclick=()=>choose(ms);
      if (!best || score>best.score) best={score,button,ms};
    }
    best.button.classList.add('recommended');
    const badge=document.createElement('small'); badge.textContent='推荐'; best.button.append(badge);
    canSeek=true; choose(chosen ?? previous ?? best.ms);
  }
  applyButton.onclick=async()=>{
    if (applyButton.disabled || !available()) return;
    busy=true; update(); status.classList.remove('warning');
    try {
      status.textContent='正在复核选帧来源…';
      await verifyLocalVideo(file,url,AbortSignal.any([active,AbortSignal.timeout(120000)]));
      const images=[];
      for (const [i,spec] of coverSizes.entries()) {
        if (!available()) throw new Error('草稿已变化，请在原视频上重新选帧。');
        status.textContent='保存本机封面 '+(i+1)+' / '+coverSizes.length;
        images.push(await saveFrame(previews[i],spec,active));
      }
      const group=linkedCovers({...draft,localCovers:{version:1,videoSha256:file.sha256,durationMs,atMs:at,images}});
      if (!group || !available()) throw new Error('视频或工作区已变化，未关联封面。');
      apply(group); close();
    } catch(error) { fail(error); }
    finally { busy=false; update(); }
  };
  void load().catch(fail);
  return modal;
}
