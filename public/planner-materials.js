import { dialog, esc } from './workspace-ui.js';
import { materialImages, materialPlatforms } from '../shared/draft-materials.mjs';

const names={douyin:'抖音',bilibili:'B 站',both:'两个平台'};
const sizeLabel=bytes=>bytes>=1024**3 ? (bytes/1024**3).toFixed(2)+' GB' :
  bytes>=1024**2 ? (bytes/1024**2).toFixed(1)+' MB' : Math.max(1,Math.round(bytes/1024))+' KB';
const info='只下载到本机，不会上传、排期或发布。请在投稿前核对实际账号和平台记录。';

function panel(key,copy) {
  const fields=[['标题',copy.title],[key==='douyin'?'文案':'简介',copy.body],['标签',copy.tags?.join('\n')]];
  const rows=fields.filter(([,text])=>text).map(([label,text])=>{
    const count=label==='标签' ? copy.tags.length+' 个' : [...text].length+' 字';
    return '<div class="material-field"><div><span>'+label+' · '+count+'</span>'+
      '<button type="button" class="text-link" data-material-copy aria-label="复制'+names[key]+label+'">复制</button></div>'+
      '<textarea readonly rows="'+(label==='标题'?2:3)+'" aria-label="'+names[key]+label+'">'+esc(text)+'</textarea></div>';
  });
  return '<section data-material-platform="'+key+'"><h3>'+names[key]+'</h3>'+rows.join('')+
    copy.notes.map(note=>'<p class="material-alert">'+esc(note)+'</p>').join('')+'</section>';
}

async function download(response,signal,received) {
  const bytes=Number(response.headers.get('content-length'));
  if (!response.body || !Number.isSafeInteger(bytes) || bytes<=0 || response.headers.get('content-type')!=='application/zip')
    throw new Error('资料包响应异常，请刷新后核对。');
  let total=0;
  const stream=response.body.pipeThrough(new TransformStream({
    transform(chunk,out) { total+=chunk.byteLength; received(total,bytes); out.enqueue(chunk); }
  }),{signal});
  const blob=await new Response(stream,{headers:{'Content-Type':'application/zip'}}).blob();
  if (blob.size!==bytes) throw new Error('传输不完整，请重新核对成片和发布记录。');
  return blob;
}

export function showDraftMaterials({draft,savedRevision,current}) {
  const controller=new AbortController(), signal=controller.signal;
  const modal=dialog('导出投稿资料',
    '<div class="materials-body"><p class="materials-help">'+info+'</p>'+
    '<div data-material-main></div>'+
    '<footer><div><p role="status" aria-live="polite">正在核对草稿、封面和投稿记录…</p>'+
    '<progress hidden aria-label="下载进度"></progress></div>'+
    '<button type="button" class="button button-green" data-material-download disabled>下载 ZIP</button></footer></div>',
    {wide:true});
  modal.classList.add('materials-modal');
  const el=key=>modal.querySelector(key);
  const main=el('[data-material-main]'), button=el('[data-material-download]');
  const status=el('[role=status]'), progress=el('progress');
  let revision, preview, target, working=false;
  function check() {
    signal.throwIfAborted();
    if (!modal.open || !current()) throw new Error('草稿或工作区已更改，请重新打开。');
  }
  function message(text,error=false) {
    status.textContent=text;
    status.classList.toggle('material-alert',error);
  }
  function failure(error) {
    if (signal.aborted) return;
    message(error instanceof TypeError ? '传输中断，请检查本机文件和投稿记录，再重新打开。' : error.message,true);
    button.disabled=true;
    main.replaceChildren();
  }
  async function request(key) {
    check();
    const params=new URLSearchParams({draft:draft.id});
    if (key) params.set('target',key);
    const response=await fetch('/api/state/materials?'+params,{headers:{'If-Match':revision,'X-Doufeng-Materials':'1'},
      signal,cache:'no-store',redirect:'error'});
    if (!response.ok) {
      const details=await response.json().catch(()=>null);
      throw new Error(details?.message || '整理失败，请重新打开后核对。');
    }
    check();
    return response;
  }
  function change(key) {
    const keys=materialPlatforms(key);
    if (working || keys.some(k=>!preview.copies[k])) return;
    target=key;
    for (const option of modal.querySelectorAll('[data-material-target]'))
      option.setAttribute('aria-pressed',String(option.dataset.materialTarget===target));
    el('[data-material-panels]').innerHTML=keys.map(k=>panel(k,preview.copies[k])).join('');
    const files=materialImages(preview.images,target);
    el('[data-material-files]').textContent=keys.length ? '1 份原片 · '+sizeLabel(preview.bytes)+' · '+
      (files.length ? files.length+' 张封面（'+files.map(img=>img.ratio).join('、')+'）' : '未附封面，可在草稿中选帧') : '';
    button.disabled=!keys.length;
    message(!keys.length ? Object.keys(preview.copies).length ? '请选择本次需要的平台。' : '请先核对已有记录，未导出。'
      : keys.length===2 ? '原片和共用的封面只打包一份。' : '下载时会再次校验视频内容。');
  }
  async function load() {
    revision=await savedRevision();
    const response=await request();
    preview=await response.json();
    check();
    if (preview.sha256!==draft.localVideo.sha256 || preview.bytes!==draft.localVideo.size)
      throw new Error('视频与当前草稿不符，请先刷新工作台。');
    main.innerHTML='<div role="group" aria-label="导出平台" class="material-targets">'+Object.entries(names).map(([key,label])=>
      '<button type="button" data-material-target="'+key+'" aria-pressed="false" '+
      (materialPlatforms(key).every(k=>preview.copies[k])?'':'disabled')+'>'+label+'</button>').join('')+'</div>'+
      Object.entries(preview.blocked).map(([k,v])=>'<p class="material-alert">'+esc(names[k])+' · '+esc(v)+'</p>').join('')+
      '<div class="material-files"><b data-material-files></b><p>'+esc(preview.disclosure)+'</p></div>'+
      '<div data-material-panels></div>';
    const initial=draft.platform || 'douyin';
    change(preview.copies[initial] ? initial : '');
  }
  async function save() {
    if (working || !target || button.disabled) return;
    working=button.disabled=true;
    progress.hidden=false;
    progress.removeAttribute('value');
    const controls=main.querySelectorAll('button:not(:disabled)');
    controls.forEach(control=>control.disabled=true);
    button.textContent='正在整理…';
    message('校验原片中，关闭即可取消。');
    try {
      if (revision!==await savedRevision()) throw new Error('工作区版本已变化，请重新打开。');
      const response=await request(target);
      let last=-1;
      const blob=await download(response,signal,(done,bytes)=>{
        const percent=Math.floor(done*100/bytes);
        if (percent===last) return;
        progress.max=100; progress.value=last=percent;
        message('整理资料中 · '+percent+'%');
      });
      if (revision!==await savedRevision()) throw new Error('工作区已变更，请重新打开。');
      check();
      const link=document.createElement('a');
      link.href=URL.createObjectURL(blob);
      link.download='doufeng-'+target+'-'+preview.sha256.slice(0,10)+'.zip';
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),60000);
      message('已交给浏览器下载。解压后查看「投稿说明」。');
      button.disabled=false;
      controls.forEach(control=>control.disabled=false);
    } catch (error) { failure(error); }
    finally { working=false; progress.hidden=true; button.textContent='下载 ZIP'; }
  }
  modal.addEventListener('click',async event=>{
    const option=event.target.closest('[data-material-target]');
    if (option && !option.disabled) change(option.dataset.materialTarget);
    const copy=event.target.closest('[data-material-copy]');
    if (!copy || working) return;
    const input=copy.closest('.material-field').querySelector('textarea');
    try {
      check();
      await navigator.clipboard.writeText(input.value);
      if (input.isConnected && !working) message(input.getAttribute('aria-label')+'已复制。');
    } catch {
      if (!input.isConnected || working || !current()) return;
      input.focus(); input.select(); message('已选中文字，可手动复制。');
    }
  });
  button.onclick=save;
  modal.addEventListener('close',()=>controller.abort(),{once:true});
  void load().catch(failure);
  return {close(){controller.abort(); modal.close();}};
}
