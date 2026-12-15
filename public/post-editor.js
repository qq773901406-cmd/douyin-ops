import { esc, request, dialog } from './workspace-ui.js';
import { icon } from './icons.js';
import { postState, beijing, nextSlot, displayTime, dayOf, fields, formatCount } from './editorial-model.js';
import { exportPost } from './post-pack.js';

export function openEditor({post, snapshot, account, date, onSaved}) {
  const fresh = !post, locked = !fresh && (!post.editable || post.submitted);
  const [,label,tone] = postState(post||{editable:true,imageAvailable:true});
  const originalTime = post?.proposedAt;
  const formDate = date ? date+'T20:00' : originalTime && new Date(originalTime)>new Date() ? beijing(originalTime) : '';
  const box = dialog(fresh?'新建图文':locked?'查看作品':'编辑图文',`
    <form class="df-editor df">
      <div class="df-edit-body"><div>
        <div class="df-art" data-art>${fresh?`<label>${icon('image',32)}<strong>选择一张图片</strong><small>JPG、PNG、WebP · 20 MB 以内</small>
          <input name="file" type="file" required accept="image/png,image/jpeg,image/webp"></label>`:
        post.imageAvailable?`<img src="${esc(post.coverUrl)}" alt="${esc(post.title)}">`:'图片不可用'}</div>
        ${fresh?'<div class="df-footnote">只会将图片保存在本机工作区。</div>':`<div class="df-between"><span class="df-tag ${tone}">${label}</span><span>${esc(post.account||'未标注账号')}</span></div>`}
        ${post?.metrics?`<div class="df-readouts">${Object.entries(fields).map(([key,label])=>`<div>${label}<strong>${formatCount(post.metrics[key])}</strong></div>`).join('')}</div><small>核实于 ${displayTime(post.verifiedAt)}</small>`:''}
      </div>
      <div class="df-fields">
        <label>作品标题 <small data-length="heading"></small><input name="heading" required maxlength="20" placeholder="写一个清楚、有记忆点的标题" value="${esc(post?.title)}" ${locked?'readonly':''}></label>
        <label>正文 <small data-length="caption"></small><textarea name="caption" rows="6" required maxlength="1000" placeholder="说说图片背后的故事，也可以加上 #话题" ${locked?'readonly':''}>${esc(post?.caption)}</textarea></label>
        ${locked?'':`<label>本地计划 <small>北京时间 · 可留空</small><input type="datetime-local" name="plan" value="${esc(formDate)}"></label>
          <div class="df-inline"><button type="button" data-next>${icon('automation',15)}下个空闲晚间</button><button type="button" data-clear>清空时间</button></div>
          <div data-conflict role="status"></div>`}
        ${fresh?`<label class="df-checkbox"><input type="checkbox" name="ai">包含 AI 生成内容</label><small>归属工作区 · ${esc(account)}</small>`:post.aiGenerated?'<small>包含 AI 生成内容，投稿时请勾选相应声明。</small>':''}
        ${fresh?'':`<div class="df-inline"><button type="button" data-clip>${icon('copy',15)}复制文案</button>
        ${post.imageAvailable?`<button type="button" data-export>${icon('download',15)}导出素材包</button>`:''}
        ${locked?'':`<a href="https://creator.douyin.com/creator-micro/content/upload?default-tab=3" target="_blank" rel="noopener noreferrer">打开创作服务平台 ${icon('external',14)}</a>`}</div>`}
        <div role="status" data-result></div>
      </div></div>
      <footer>${locked?'已提交或状态待核实，内容已锁定。':'仅保存到本地，不会自动投稿。'}<div class="df-inline">
        ${post?.modified && !locked?'<button type="button" data-reset>还原原稿</button>':''}
        ${locked?'<button class="df-btn primary" type="button" data-dismiss>完成</button>':'<button class="df-btn primary" type="submit">保存图文</button>'}
      </div></footer>
    </form>`,{wide:true,guard:!locked});
  box.classList.add('df-modal');
  const $ = s=>box.querySelector(s), form = $('form'), {heading,caption,plan,file,ai} = form.elements;
  const message = (text,error=false)=>{ $('[data-result]').textContent=text; $('[data-result]').className=error?'df-alert':'df-ok'; };
  let url, assetName, busy=false;
  box.addEventListener('close',()=>{if(url)URL.revokeObjectURL(url);});
  box.addEventListener('cancel',e=>{ if(busy){e.preventDefault();e.stopImmediatePropagation();} },true);
  function update() {
    for (const field of [heading,caption]) $('[data-length="'+field.name+'"]').textContent=field.value.length+' / '+field.maxLength;
    if(!plan) return;
    const collisions = plan.value && snapshot.posts.filter(p=>p.key!==post?.key && p.status!=='published' && dayOf(p.proposedAt)===plan.value.slice(0,10));
    const expired = plan.value && plan.value<=beijing();
    plan.setCustomValidity(expired?'请选择将来的时间，或清空计划':'');
    $('[data-conflict]').textContent = expired?'该时间已过，请重新选择。':collisions?.length?'同日还有 '+collisions.length+' 条图文计划，首条为「'+collisions[0].title+'」。':!plan.value && originalTime?'原计划为 '+displayTime(originalTime)+'，保存时将清空。':'';
  }
  update();
  form.oninput=update;
  function suggest(value) {plan.value=value;plan.dispatchEvent(new Event('input',{bubbles:true}));}
  if (!locked) {
    $('[data-next]').onclick=()=>suggest(nextSlot(snapshot.posts,post?.key));
    $('[data-clear]').onclick=()=>suggest('');
  } else $('[data-dismiss]').onclick=()=>box.close();
  if(file) file.onchange=()=>{
    const image = file.files[0];
    if(url) URL.revokeObjectURL(url);
    assetName=null;
    $('[data-art] img')?.remove();
    if(!image) return;
    if(image.size>20*1024*1024 || !['image/jpeg','image/png','image/webp'].includes(image.type)) {
      file.value=''; message('请选择 20 MB 以内的 JPG、PNG 或 WebP 图片。',true);return;
    }
    message('');
    const preview = new Image();
    preview.alt='已选图片预览';
    preview.onerror=()=>{ if(preview.isConnected){file.value='';preview.remove();message('无法解码这张图片。',true);} };
    url=URL.createObjectURL(image);preview.src=url;$('[data-art]').prepend(preview);
  };
  const values=()=>({title:heading.value.trim(),caption:caption.value.trim(),proposedAt:plan?.value?plan.value+':00+08:00':locked?originalTime:''});
  if(!fresh) {
    $('[data-clip]').onclick=async()=>{
      try{await navigator.clipboard.writeText(heading.value+'\n\n'+caption.value);message('标题与正文已复制');}
      catch{message('无法访问剪贴板，请选中文案复制。',true);}
    };
    if(post.imageAvailable) $('[data-export]').onclick=async()=>{
      try{ await exportPost({...post,...values()});message('已生成图片、文案与说明的 ZIP 文件。'); }
      catch(error){message(error.message,true);}
    };
  }
  async function save(reset=false) {
    if(locked || busy) return;
    if(reset && !confirm('还原到原始文案与计划时间？已保存的编辑将被清除。')) return;
    busy=true;
    const controls=[...box.querySelectorAll('button,input,textarea')];
    controls.forEach(el=>el.disabled=true);
    try {
      message('正在保存…');
      const body=reset?{key:post.key,reset:true}:{...values()};
      if(fresh) {
        if(!assetName) {
          const image=file.files[0];
          const result=await request('/api/uploads?name='+encodeURIComponent(image.name),{method:'POST',body:image,headers:{'Content-Type':'application/octet-stream'},signal:AbortSignal.timeout(60000)});
          assetName=result.path.split(/[\\/]/).at(-1);
        }
        Object.assign(body,{assetName,account,aiGenerated:ai.checked});
      } else body.key=post.key;
      const saved=await request('/api/original-posts',{method:fresh?'POST':'PUT',body:JSON.stringify(body),headers:{'If-Match':snapshot.revision}});
      box.close();
      onSaved(saved,reset?'已还原原稿':'图文已保存到本地');
    } catch(error) {
      message(error.status===409?'图文版本已更新。请先复制文案，关闭编辑器并刷新后再试。':error.message,true);
    } finally {busy=false;controls.forEach(el=>el.disabled=false);}
  }
  form.onsubmit=e=>{e.preventDefault();e.stopPropagation();update();if(form.reportValidity())void save();};
  if($('[data-reset]')) $('[data-reset]').onclick=()=>save(true);
}
