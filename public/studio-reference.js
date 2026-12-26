import { dialog, esc } from './workspace-ui.js';
import { characterFile, characterLibrary, maxCharacterBytes, maxCharacterSide } from '../workbuddy/connector/lib/character-image.mjs';

const digest=async bytes=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
const media=path=>'/api/media?path='+encodeURIComponent(path);

async function readImage(path,signal) {
  const file=characterFile(path);
  if(!file)throw new Error('请从本机选择图片。');
  const response=await fetch(media(path),{signal,cache:'no-store'});
  const size=Number(response.headers.get('content-length'));
  if(!response.ok || response.headers.get('content-type')!=='image/png' ||
      !Number.isSafeInteger(size) || size<45 || size>maxCharacterBytes) throw new Error('角色图已移动或无法读取，请重新选择。');
  const blob=await response.blob();
  if(blob.size!==size || await digest(await blob.arrayBuffer())!==file.sha256)
    throw new Error('角色图与保存时不一致，请重新选择原图。');
  signal.throwIfAborted();
  return blob;
}

export function imageSize(width,height,limit=maxCharacterSide) {
  if(![width,height].every(n=>Number.isSafeInteger(n)&&n>0) || width*height>64*1024*1024)
    throw new Error('图片过大或尺寸异常，请使用 6400 万像素以内的图片。');
  const factor=Math.min(1,limit/width,limit/height);
  return [Math.max(1,Math.round(width*factor)),Math.max(1,Math.round(height*factor))];
}

async function normalized(file,signal) {
  if(!file.size || file.size>maxCharacterBytes || !['image/jpeg','image/png','image/webp'].includes(file.type))
    throw new Error('请选择不超过 20 MB 的 PNG、JPG 或 WebP。');
  const image=await createImageBitmap(file).catch(()=>{throw new Error('无法读取图片内容，请重新选择。');});
  try {
    signal.throwIfAborted();
    const canvas=document.createElement('canvas');
    const [width,height]=imageSize(image.width,image.height);
    canvas.width=width;canvas.height=height;
    const context=canvas.getContext('2d');
    if(!context)throw new Error('当前浏览器无法准备图片。');
    context.imageSmoothingQuality='high';
    context.drawImage(image,0,0,width,height);
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
    if(!blob || blob.size>maxCharacterBytes) throw new Error('生成的 PNG 超过 20 MB，请先缩小图片。');
    signal.throwIfAborted();
    return {blob,width,height,resized:image.width!==width || image.height!==height};
  } finally { image.close(); }
}

async function storeImage({blob,width,height},signal) {
  const sha256=await digest(await blob.arrayBuffer());
  const res=await fetch('/api/uploads?name=character.png',{method:'POST',body:blob,signal,headers:{
    'Content-Type':'image/png','X-Doufeng-Character':'1'
  }});
  const info=await res.json();
  if(!res.ok || !info.ok) throw new Error(info.message || '本机未能保存角色图。');
  if(characterFile(info.path)?.sha256!==sha256 || info.sha256!==sha256 || info.size!==blob.size ||
      info.width!==width || info.height!==height)throw new Error('未收到完整的图片校验信息，原参考图未改动。');
  return info.path;
}

export function openCharacterImage({index,project,getState,isCurrent,apply}) {
  const single=Number.isInteger(index);
  const own=single?project.shots[index].referenceImage:project.characterReference;
  const existing=own?.trim() || project.characterReference?.trim();
  const options=characterLibrary([project,...getState().videos],getState().account);
  const title=single?'镜头 '+(index+1)+' 参考图':'全片角色参考图';
  const modal=dialog(title,`<section class="character-select">
    <div class="character-drop" tabindex="0">
      <button type="button" class="button button-light" data-character-select>选择图片</button>
      <input hidden type="file" accept="image/png,image/jpeg,image/webp">
      <span>也可拖放或粘贴图片 · 最大 20 MB</span>
    </div>
    <figure hidden><img alt="当前选择的参考图"><figcaption></figcaption></figure>
    <p role="status">选图后只保存在本机。按原比例保留完整画面，长边超过 4096 像素时缩小。</p>
    <div role="alert" class="form-error"></div>
    ${options.length?`<details open><summary>复用项目中的角色图 · ${options.length}</summary>
      <div data-character-gallery>${options.map(({path,title},i)=>`<button type="button" data-character-use="${i}" title="${esc(title)}">
        <img src="${esc(media(path))}" alt="" loading="lazy"><span>${esc(title)}</span></button>`).join('')}</div></details>`:''}
    <div class="form-actions">
      ${own?.trim()?'<button type="button" class="text-link" data-character-reset>'+(single?'使用全片设置':'取消关联')+'</button>':''}
      <button type="button" class="button button-green" disabled data-character-apply>使用这张图</button>
    </div>
    <small>${single?'本镜使用独立图片，其余镜头不变。':'没有单独选图的镜头将使用这张图。'}图片变更后请重新验收。</small>
  </section>`);
  modal.setAttribute('aria-label',title);
  const $=selector=>modal.querySelector(selector);
  const input=$('input'),choose=$('[data-character-select]'),ok=$('[data-character-apply]');
  const reset=$('[data-character-reset]'),area=$('.character-drop'),problem=$('[role=alert]'),status=$('[role=status]');
  const figure=$('figure'),image=$('figure img');
  let reading,saving,selection,url;
  const alive=signal=>modal.open && !signal.aborted && isCurrent();
  const clear=()=>{
    selection=undefined;ok.disabled=true;image.removeAttribute('src');figure.hidden=true;
    if(url)URL.revokeObjectURL(url);
    url=undefined;
  };
  async function show(file,path,label) {
    if(!modal.open || saving || (!file && !path))return;
    reading?.abort();clear();problem.textContent='';
    reading=new AbortController();
    const {signal}=reading;
    status.textContent=path?'正在核对本机图片…':'正在生成本机预览…';
    try {
      const next=path?{blob:await readImage(path,signal),path}:await normalized(file,signal);
      if(!alive(signal))return;
      url=URL.createObjectURL(next.blob);image.src=url;
      await image.decode();
      if(!alive(signal))return;
      if(next.width && (image.naturalWidth!==next.width || image.naturalHeight!==next.height)) throw new Error('图片预览尺寸不符。');
      $('figcaption').textContent=(label || file?.name || '本机角色图')+' · '+image.naturalWidth+' × '+image.naturalHeight;
      figure.hidden=false;selection=next;ok.disabled=false;
      status.textContent=path?'图片校验通过。复用图片无需再复制一份。':
        (next.resized?'已等比缩小到长边 4096 像素。':'')+'确认后仅保存 PNG 副本，原文件不变。';
    } catch(error) {
      if(alive(signal)) {clear();problem.textContent=error.message;status.textContent='';}
    }
  }
  const select=files=>{
    if(saving || !files?.length)return;
    if(files.length!==1){reading?.abort();clear();status.textContent='';problem.textContent='一次请选择一张图片。';return;}
    void show(files[0]);
  };
  const paste=event=>{
    if(!modal.open || saving || !event.clipboardData?.files?.length)return;
    event.preventDefault();select(event.clipboardData.files);
  };
  modal.addEventListener('paste',paste);
  modal.addEventListener('dragover',event=>{event.preventDefault();area.classList.add('active');});
  modal.addEventListener('dragleave',()=>area.classList.remove('active'));
  modal.addEventListener('drop',event=>{event.preventDefault();area.classList.remove('active');select(event.dataTransfer?.files);});
  modal.addEventListener('click',event=>{
    const option=event.target.closest('[data-character-use]');
    if(option) {
      const item=options[Number(option.dataset.characterUse)];
      if(item) void show(null,item.path,item.title);
    }
  });
  choose.onclick=()=>input.click();
  input.onchange=()=>{select(input.files);input.value='';};
  if(reset)reset.onclick=()=>{
    if(!saving)try {apply('');modal.close();} catch(error) {problem.textContent=error.message;}
  };
  ok.onclick=async()=>{
    if(!selection || saving || !modal.open) return;
    if(!isCurrent()) {problem.textContent='工作区或项目已变化，请重新打开。';return;}
    saving=new AbortController();
    const {signal}=saving;
    problem.textContent='';
    ok.disabled=choose.disabled=true;if(reset)reset.disabled=true;
    modal.querySelectorAll('[data-character-use]').forEach(btn=>{btn.disabled=true;});
    status.textContent='正在核对并应用图片…';
    try {
      let path=selection.path;
      if(path)await readImage(path,signal);
      else path=await storeImage(selection,signal);
      if(!modal.open || signal.aborted)return;
      if(!isCurrent())throw new Error('工作区或项目已变化，未关联图片。');
      apply(path);modal.close();
    } catch(error) {
      if(modal.open && !signal.aborted) {problem.textContent=error.message;status.textContent='';}
    } finally {
      saving=undefined;
      ok.disabled=!selection;choose.disabled=false;if(reset)reset.disabled=false;
      modal.querySelectorAll('[data-character-use]').forEach(btn=>{btn.disabled=false;});
    }
  };
  modal.addEventListener('close',()=>{reading?.abort();saving?.abort();clear();},{once:true});
  if(characterFile(existing)) void show(null,existing,own?.trim()?'当前参考图':'沿用全片参考图');
  return modal;
}
