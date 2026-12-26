import { storedZip } from '../shared/stored-zip.mjs';

const encoder = new TextEncoder();
export function packPost(post,bytes,type) {
  const ext = {'image/png':'png','image/jpeg':'jpg','image/webp':'webp'}[type];
  if (!ext || !bytes?.length) throw new Error('没有可导出的图片');
  const entries = [
    ['图片.'+ext,bytes],
    ['文案.txt',encoder.encode('\ufeff'+post.title+'\r\n\r\n'+post.caption)],
    ['说明.txt',encoder.encode('\ufeff'+[post.aiGenerated?'包含 AI 生成内容，投稿时请勾选相应声明。':'请在投稿前核对内容声明。',post.proposedAt?'计划时间 '+post.proposedAt:'暂无计划时间','此文件仅为素材备份，不代表投稿结果。'].join('\r\n'))],
  ];
  return new Blob(storedZip(entries).parts,{type:'application/zip'});
}
export async function exportPost(post) {
  const response = await fetch(post.coverUrl,{signal:AbortSignal.timeout(20000)});
  if (!response.ok) throw new Error('图片暂时不可读取，请刷新作品');
  const blob = packPost(post,new Uint8Array(await response.arrayBuffer()),response.headers.get('Content-Type'));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (post.title.replace(/[\\/:*?"<>|\x00-\x1f]/g,'_')||'图文')+'.zip';
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),30000);
}

// A package is a read-only, revision-bound copy. Never use a DOM-provided
// path, media URL or unsaved form contents as the source of a download.
async function packageResponse(item, revision, signal, notes=false) {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(item?.id) || !revision)
    throw new Error('请重新打开送审稿。');
  const response=await fetch('/api/automation/items/'+item.id+(notes?'/package-notes':'/package'),{
    method:'GET',cache:'no-store',redirect:'error',mode:'same-origin',
    headers:{'If-Match':revision,'X-Doufeng-Package':'1'},
    signal:AbortSignal.any([signal,AbortSignal.timeout(120000)])
  });
  if (!response.ok) {
    const payload=await response.json().catch(()=>null);
    throw new Error(payload?.message||'无法整理素材包，请刷新队列后再试。');
  }
  return response;
}

export async function downloadCreatorPackage(item, revision, signal) {
  const response=await packageResponse(item,revision,signal);
  if (response.headers.get('content-type')!=='application/zip') throw new Error('素材包响应异常，请刷新工作台。');
  const blob=await response.blob(), bytes=Number(response.headers.get('content-length'));
  if (!blob.size||blob.size!==bytes) throw new Error('素材包传输不完整，请重新核对本机文件。');
  signal.throwIfAborted();
  const a=document.createElement('a');
  a.download='豆蜂-'+item.title.replace(/[\\/:*?"<>|\x00-\x1f]/g,'_')+'-素材.zip';
  a.href=URL.createObjectURL(blob);
  try { a.click(); } finally { setTimeout(()=>URL.revokeObjectURL(a.href),30000); }
}

export async function savedCopy(item,revision,signal) {
  const response=await packageResponse(item,revision,signal,true);
  if(!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')||''))throw new Error('无法核对已保存文案。');
  const {title,caption,note}=await response.json();
  signal.throwIfAborted();
  if(!title||title!==item.title||caption!==item.caption)throw new Error('文案已有变化，请重新打开本期送审稿。');
  return {title,caption,note};
}

// A closed panel, editing the copy or a changed revision invalidates cached
// suggestions. Recheck on each copy action, including after ballot closure.
export function attachPackageNotes(dialog,item,revision,blocked) {
  const panel=dialog.querySelector('[data-package-notes]');
  const status=panel.querySelector('[role=status]'),body=panel.querySelector('[data-saved-copy]');
  const zip=dialog.querySelector('[data-creator-package]');
  let current;
  function line(text,kind='p') {
    const el=document.createElement(kind);
    el.textContent=text;
    body.append(el);
    return el;
  }
  function reset(){
    current?.abort();
    current=null;
    body.replaceChildren();
    status.textContent='';
    zip.disabled=blocked();
  }
  function show({title,caption,note}){
    if(note?.heading)line(note.heading,'strong');
    if(note?.detail)line(note.detail);
    if(note?.warning)line(note.warning).className='kit-attention';
    if(note?.comment)line(note.comment,'blockquote');
    const buttons=line('','div');
    buttons.className='kit-copy-buttons';
    const action=(label,field,value)=>{
      if(!value)return;
      const button=document.createElement('button');
      button.type='button';
      button.textContent=label;
      button.onclick=()=>void check({field,value,label});
      buttons.append(button);
    };
    action('复制标题','title',title);
    action('复制正文','caption',caption);
    action('复制评论提示','comment',note?.comment);
  }
  async function check(request){
    if(blocked()||current||!panel.open)return;
    const controller=current=new AbortController();
    const active=()=>!controller.signal.aborted&&!blocked()&&dialog.isConnected&&panel.open;
    status.textContent='正在核对本机已保存版本…';
    zip.disabled=true;
    body.querySelectorAll('button').forEach(b=>b.disabled=true);
    try{
      const copy=await savedCopy(item,revision,controller.signal);
      if(!active())return;
      body.replaceChildren();
      show(copy);
      status.textContent='发布时请保留 AI 生成声明。复制不会投稿。';
      if(!request)return;
      const text=request.field==='comment'?copy.note?.comment:copy[request.field];
      if(!text||text!==request.value){
        status.textContent='提示已变化，请重新核对。未复制。';
        return;
      }
      try {
        await navigator.clipboard.writeText(text);
        if(active())status.textContent='已'+request.label+'。未投稿，未发送评论。';
      }catch{
        if(!active())return;
        const field=line('','textarea');
        field.readOnly=true;
        field.value=text;
        field.setAttribute('aria-label','手动'+request.label);
        field.focus();field.select();
        status.textContent='浏览器未允许复制，已选中文字，可手动复制。';
      }
    }catch(error){
      if(!active())return;
      body.replaceChildren();
      status.textContent=error.message||'无法核对文案，请重新打开。';
    }finally{
      if(current===controller){
        current=null;
        zip.disabled=blocked();
      }
    }
  }
  panel.ontoggle=()=>{if(panel.open)void check();else reset();};
  dialog.addEventListener('close',reset,{once:true});
  return ()=>{
    panel.hidden=blocked();
    if(panel.hidden){panel.open=false;reset();}
  };
}
