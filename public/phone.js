'use strict';
const $=q=>document.querySelector(q);
const main=$('#main'),dlg=$('dialog');
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const num=v=>Number.isFinite(v)?v.toLocaleString('zh-CN'):'—';
let key=location.hash.slice(1);
if(location.hash)history.replaceState(null,'','/');
if(!/^[A-Za-z0-9_-]{22}$/.test(key))key='';
let token='',expires=0,clock,poll,noticeTimer,view='review',snapshot,selected=0,decision,
  busy=false,mediaVersion=0,controller=null,ended=false;
const blobs=[];
function notify(text){
  clearTimeout(noticeTimer);
  $('#notice').textContent=text;
  noticeTimer=setTimeout(()=>{$('#notice').textContent='';},4200);
}
function clearMedia(){
  controller?.abort();
  controller=null;
  mediaVersion++;
  const player=$('#media video, .pickup video');
  if(player){player.pause();player.removeAttribute('src');player.load();}
  for(const url of blobs)URL.revokeObjectURL(url);
  blobs.length=0;
}
function end(reason){
  ended=true;
  clearInterval(clock);
  clearInterval(poll);
  clearMedia();
  if(dlg.open)dlg.close();
  $('#note').value=$('#draft-title').textContent='';
  snapshot=null;token=key='';
  $('#session').hidden=true;
  $('#account').textContent='手机审稿';
  main.innerHTML=`<section class="intro"><span>连接已结束</span><h1>${esc(reason)}</h1><p>如需继续，请在电脑端重新配对。</p></section>`;
}
async function post(path,body={},media=false){
  const headers={'Content-Type':'application/json'};
  if(media?.compact)headers['X-Doufeng-Preview']='compact';
  if(token)headers.Authorization='Bearer '+token;
  const response=await fetch('/'+path,{method:'POST',headers,body:JSON.stringify(body),credentials:'omit',
    cache:'no-store',redirect:'error',signal:media?controller.signal:undefined});
  if(!response.ok){
    const data=await response.json();
    if(response.status===403)end('此连接已失效');
    throw Object.assign(new Error(data.message||'请刷新后核对。'),{status:response.status});
  }
  if(!media)return response.json();
  const compact=response.headers.get('X-Doufeng-Preview')==='compact';
  const original=Number(response.headers.get('X-Doufeng-Original-Size'));
  const total=Number(response.headers.get('Content-Length'));
  if(!media.progress||!response.body?.getReader||!total)return {blob:await response.blob(),compact,original};
  const reader=response.body.getReader(),chunks=[];
  let length=0,previous=-1;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      chunks.push(value);
      length+=value.byteLength;
      const percent=Math.floor(100*length/total);
      if(percent!==previous)media.progress(percent,total,compact);
      previous=percent;
    }
  }finally{reader.releaseLock();}
  if(length!==total)throw Error('未完整接收成片');
  return {blob:new Blob(chunks,{type:response.headers.get('Content-Type')}),compact,original};
}
function welcome(){
  main.innerHTML=`<div class="intro">
    <span>豆蜂 · 移动工作台</span>
    <h1>在手机上<br>看完这一稿<span>。</span></h1>
    <p>连接电脑上的豆蜂，按本次授权审稿、查看数据或领取单条作品。</p>
    <form id="pair">${key?'<strong>已读取电脑上的临时二维码</strong>':`<label for="pin">电脑端的 8 位配对码</label>
      <input id="pin" inputmode="numeric" maxlength="8" required pattern="[0-9]{8}" placeholder="0000 0000" autocomplete="off">`}
      <button class="primary">连接工作台 <span>→</span></button>
      <small role="alert"></small>
    </form>
  </div><p class="hint">仅在可信私人网络中使用，局域网 HTTP 传输未加密。审稿有效期 15 分钟，单条取件 5 分钟。请保留当前页面，不要刷新浏览器。</p>`;
  $('#pair').onsubmit=async event=>{
    event.preventDefault();
    const btn=$('#pair button'),message=$('[role=alert]');
    if(btn.disabled)return;
    btn.disabled=true;
    message.textContent='';
    try{
      const result=await post('pair',{code:key||$('#pin').value.trim()});
      token=result.token;key='';
      $('#session').hidden=false;
      expires=Date.now()+result.ttl;
      tick();clock=setInterval(tick,1000);
      poll=setInterval(heartbeat,10_000);
      await reload();
    }catch(e){
      if(!ended)message.textContent=e.status?e.message:'连接失败，请核对电脑配对状态与当前网络。';
      btn.disabled=false;
    }
  };
}
function tick(){
  const left=Math.ceil((expires-Date.now())/1000);
  if(left<=0)return end('临时授权已到期');
  $('time').textContent=String(Math.floor(left/60)).padStart(2,'0')+':'+String(left%60).padStart(2,'0');
}
let checking=false;
async function heartbeat(){
  if(!token||ended||checking)return;
  if(Date.now()>=expires)return end('临时授权已到期');
  checking=true;
  try{const s=await post('ping');expires=Math.min(expires,Date.now()+s.ttl);}
  catch{if(!ended)end('与电脑的连接已断开');}
  finally{checking=false;}
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden)void heartbeat();});
window.addEventListener('pagehide',()=>{if(token)end('已退出当前页面');});
$('#exit').onclick=async()=>{
  if(!busy&&confirm('断开后需在电脑端重新配对。确定断开吗？')){
    const leaving=post('leave').catch(()=>{});
    end('已断开连接');
    await leaving;
  }
};
function show(s){
  if(ended)return;
  if(s.pickup){
    snapshot=s;
    $('#account').textContent='单条取件';
    document.title='豆蜂 · 单条取件';
    return pickupScreen(s.pickup);
  }
  const prev=snapshot?.runs[selected]?.id;
  snapshot=s;
  selected=Math.max(0,s.runs.findIndex(r=>r.id===prev));
  $('#account').textContent=s.account;
  render();
}
async function reload(){
  if(busy)return;
  busy=true;
  try{show(await post('inbox'));}
  catch{if(!ended)end('暂时无法读取当前稿件');}
  finally{busy=false;}
}
function metrics(){
  const w=snapshot.week,d=snapshot.advice;
  const status={pending:'还未到点',due:'等待采集',missed:'已错过窗口'};
  return `<section class="stats">
    <span>七日净增粉丝</span><strong>${w?.net>0?'+':''}${num(w?.net)}</strong>
    <p>${w?'截至 '+esc(w.end)+' · 含取关':'请先在电脑端记录七日数据'}</p>
    <div><div><small>播放量</small><b>${num(w?.plays)}</b></div><div><small>主页访问</small><b>${num(w?.visits)}</b></div></div>
    </section>
    <section class="advice"><span>今日建议</span>
    <h2>${esc(d?.title||'等待更多数据')}</h2><p>${esc(d?.reason||'连接电脑端的运营决策后，在这里查看建议。')}</p>
    ${d?.hook?`<blockquote>${esc(d.hook)}</blockquote>`:''}</section>
    ${snapshot.works.length?`<section class="reports">
      <h2>最近作品复盘</h2>
      <p>各时点的单篇累计数据。「—」表示未获取或无法计算。</p>
      ${snapshot.works.map(row=>`<table><caption>${esc(row.title)}</caption>
        <thead><tr><th>发布后</th><th>播放</th><th>吸粉</th><th>每千播放吸粉</th></tr></thead>
        <tbody>${row.windows.map(sample=>`<tr><th>${sample.hour} 小时</th>${sample.status==='captured'?
          `<td>${num(sample.plays)}</td><td>${num(sample.followers)}</td><td>${num(sample.perK)}</td>`:
          `<td colspan="3">${status[sample.status]||'暂无数据'}</td>`}</tr>`).join('')}</tbody>
      </table>`).join('')}
      </section>`:''}`;
}
function review(){
  const runs=snapshot.runs,r=runs[selected];
  if(!r)return `<section class="empty"><span>✓</span><h2>待审稿都看完了</h2><p>电脑端有新成品时，点「刷新」查看。<br>收稿只保存到本机草稿，后续投稿请回电脑端操作。</p></section>`;
  return `<section class="paper">
    <div class="pager">
      <span>${r.video?'视频':'图文'} · 待审 ${selected+1} / ${runs.length}</span>
      ${runs.length>1?`<div><button data-action="prev" aria-label="上一篇" ${selected?'':'disabled'}>‹</button>
      <button data-action="next" aria-label="下一篇" ${selected===runs.length-1?'disabled':''}>›</button></div>`:''}
    </div>
    <h1>${esc(r.title)}</h1>
    <div id="media"><p>正在读取${r.video?'视频':'海报'}…</p></div>
    <div class="media-tools"><small id="media-state" role="status"></small>
      ${r.video?'<button class="switch" data-action="quality" hidden>看原片</button>':''}
      ${r.video&&r.poster?'<button class="switch" data-action="switch">看海报</button>':''}
    </div>
    <h2>发布文案</h2><p class="copy">${esc(r.caption)}</p>
    <div class="tags">${r.tags.filter(t=>!r.caption.includes('#'+t.replace(/^#/,''))).map(t=>'#'+esc(t.replace(/^#/,''))).join(' ')}</div>
    ${r.flags.map(t=>`<p class="flag">${esc(t)}</p>`).join('')}
  </section>
  <footer><div class="actions"><button data-action="reject">退回</button><button data-action="accept" class="primary" disabled>收至本地草稿</button></div></footer>`;
}
let displayed,preferOriginal=false,videoReady=false;
const mb=size=>(size/1e6).toFixed(1)+'\u00a0MB';
function pickupScreen(info){
  clearMedia();
  const {title,caption,note,videoSize,posterSize}=info;
  const field=(name,label,text)=>text?`<section class="take-copy">
    <div><h2>${label}</h2><button data-field="${name}" type="button">复制${label}</button></div>
    <p>${esc(text)}</p></section>`:'';
  main.innerHTML=`<div class="pickup">
    <section class="take-head">
      <small>${esc(note?.heading||'本机送审稿')} · 未投稿</small>
      <h1>${esc(title)}</h1>
      <p>请核对目标账号、草稿箱及发布记录。发布时请保留 AI 生成声明。手机取件不会审批或投稿。</p>
    </section>
    ${note?.warning?`<p class="take-warning" role="alert">${esc(note.warning)}</p>`:''}
    <div class="take-files">
      <button type="button" data-take="video" class="primary">接收原片<small>${mb(videoSize)}</small></button>
      <button type="button" data-take="poster">接收封面<small>${mb(posterSize)}</small></button>
    </div>
    <p role="status" class="take-progress">接收后可预览和保存。请在倒计时结束前保存到手机。</p>
    <div class="take-assets"></div>
    ${field('title','标题',title)}
    ${field('caption','正文',caption)}
    ${note?.detail?`<p class="take-context">${esc(note.detail)}</p>`:''}
    ${field('comment','评论提示',note?.comment)}
    <p class="hint">此连接只提供这一稿。断开后，已下载到手机的文件会保留。</p>
  </div>`;
  for(const b of main.querySelectorAll('[data-take]'))b.onclick=()=>void takeAsset(b,info);
  for(const b of main.querySelectorAll('[data-field]'))b.onclick=async()=>{
    if(!token||ended||Date.now()>=expires)return;
    const section=b.closest('section');
    const text=b.dataset.field==='comment'?note.comment:info[b.dataset.field];
    try{
      await navigator.clipboard.writeText(text);
      if(!ended)notify('已'+b.textContent+'，未发送。');
    }catch{
      if(ended)return;
      let area=section.querySelector('textarea');
      if(!area){
        area=document.createElement('textarea');
        area.readOnly=true;
        area.rows=4;
        area.setAttribute('aria-label','手动'+b.textContent);
        area.value=text;
        section.querySelector('p').replaceWith(area);
      }
      area.focus();area.select();area.setSelectionRange(0,text.length);
      notify('已选中文字，可长按复制。');
    }
  };
}
async function takeAsset(button,info){
  if(controller||button.disabled||!token||ended||Date.now()>=expires)return;
  const kind=button.dataset.take,video=kind==='video',label=video?'原片':'封面';
  const expected=video?info.videoSize:info.posterSize;
  const state=$('.take-progress');
  const guard=controller=new AbortController();
  const live=()=>guard===controller&&!guard.signal.aborted&&!ended&&Date.now()<expires;
  const refresh=()=>{for(const el of main.querySelectorAll('[data-take]'))el.disabled=!!controller;};
  refresh();
  state.textContent='正在核对已保存的'+label+'…';
  try{
    const {blob}=await post('take',{kind},{progress:p=>{
      if(live())state.textContent='接收'+label+' · '+p+'%';
    }});
    if(!live())return;
    if(blob.size!==expected||blob.type!==(video?'video/mp4':'image/png'))throw Error('文件接收不完整');
    const url=URL.createObjectURL(blob);
    blobs.push(url);
    const asset=document.createElement(video?'video':'img');
    if(video){asset.controls=true;asset.playsInline=true;asset.preload='metadata';}
    else asset.alt='已接收的作品封面';
    asset.src=url;
    if(video)$('.take-assets').prepend(asset);
    else $('.take-assets').append(asset);
    const link=document.createElement('a');
    link.download='豆蜂-'+info.title.replace(/[\\/:*?"<>|\x00-\x1f]/g,'_')+(video?'-原片.mp4':'-封面.png');
    link.href=url;
    link.textContent='保存'+label;
    link.className=video?'primary':'';
    button.replaceWith(link);
    state.textContent=($('.take-assets').children.length===2?'原片和封面':label)+'已接收。请点保存按钮。如浏览器打开预览，请在预览中存储文件。';
  }catch(error){
    if(live()){
      if(error.status===409)return end('取件内容有变化，请在电脑重新核对');
      state.textContent='未完整接收'+label+'，请检查连接后重试。';
    }
  }finally{
    if(guard===controller){controller=null;refresh();}
  }
}
async function media(kind){
  clearMedia();
  displayed=kind;
  const step=mediaVersion,box=$('#media'),r=snapshot.runs[selected];
  const accept=$('[data-action=accept]'),state=$('#media-state'),quality=$('[data-action=quality]');
  const video=kind==='video',compact=video&&!preferOriginal;
  if(video)videoReady=false;
  if(quality)quality.hidden=true;
  accept.disabled=true;
  box.innerHTML='<div class="media-loading"><p>正在读取成品…</p><progress aria-label="加载进度"></progress></div>';
  state.textContent=compact?'正在准备手机预览…':video?'正在读取原片…':'正在读取海报…';
  controller=new AbortController();
  const info={id:r.id,revision:snapshot.revision};
  const current=()=>step===mediaVersion;
  const source=asset=>{const url=URL.createObjectURL(asset);blobs.push(url);return url;};
  const loading=box.querySelector('.media-loading');
  if(video&&r.poster)void post('media',{...info,kind:'poster'},true).then(({blob})=>{
    if(!current()||!loading.isConnected)return;
    const cover=new Image();cover.alt='';cover.src=source(blob);
    cover.onerror=()=>cover.remove();
    loading.prepend(cover);
  }).catch(()=>{});
  function progress(percent,total,small){
    if(!current())return;
    const bar=loading.querySelector('progress');
    bar.max=100;bar.value=percent;
    loading.querySelector('p').textContent=(small?'手机预览':'原片')+' · '+mb(total)+' · '+percent+'%';
  }
  function qualitySwitch(show,small){
    if(!quality||!video)return;
    quality.hidden=!show;
    quality.textContent=small?'看原片':'看预览';
  }
  try{
    const {blob,compact:small,original}=await post('media',{...info,kind},{compact,progress:video&&progress});
    if(!current())return;
    const img=document.createElement(video?'video':'img');
    if(video){
      img.controls=true;img.playsInline=true;img.preload='auto';
      const cover=loading.querySelector('img');
      if(cover?.src)img.poster=cover.src;
    }
    else img.alt='本稿海报';
    state.textContent=video?'加载成片后可收稿':'正在读取海报…';
    qualitySwitch(small||preferOriginal,small);
    img.addEventListener('error',()=>{
      if(!current())return;
      if(video)videoReady=false;
      accept.disabled=true;state.textContent='请先核对成片';
      box.innerHTML=small?'<p>预览无法播放，请试试原片。</p>':'<p>设备不支持这个格式，请到电脑端核对。</p>';
    });
    img.addEventListener(video?'loadeddata':'load',()=>{
      if(!current()||img.error)return;
      if(video)videoReady=img.videoWidth>0&&img.videoHeight>0;
      accept.disabled=r.video&&!videoReady;
      state.textContent=video?(small?'预览 '+(blob.size/1e6).toFixed(1)+' · 原片 '+mb(original):'原片 '+mb(blob.size)):
        r.video&&!videoReady?'请先加载视频再收稿':'原稿海报';
    });
    img.src=source(blob);
    box.replaceChildren(img);
  }catch(e){
    if(!current())return;
    qualitySwitch(compact&&!e.status,true);
    state.textContent='加载未完成';
    box.textContent=e.status?e.message:'暂时无法读取成品，请刷新重试。';
  }
}
function render(){
  clearMedia();
  videoReady=preferOriginal=false;
  main.innerHTML=`<div class="nav">
    <nav aria-label="审稿台"><button data-action="review" aria-pressed="${view==='review'}">待审 ${snapshot.runs.length}</button><button data-action="metrics" aria-pressed="${view==='metrics'}">数据</button></nav>
    <button data-action="refresh">↻ 刷新</button>
    </div>${view==='review'?review():metrics()}`;
  window.scrollTo(0,0);
  if(view==='review'&&snapshot.runs.length)void media(snapshot.runs[selected].video?'video':'poster');
}
main.onclick=event=>{
  const btn=event.target.closest('[data-action]');
  if(!btn||busy||btn.disabled)return;
  const action=btn.dataset.action;
  if(action==='refresh')return void reload();
  if(action==='review'||action==='metrics'){view=action;render();return;}
  if(action==='prev'||action==='next'){selected+=action==='prev'?-1:1;render();return;}
  if(action==='switch'){
    const next=displayed==='video'?'poster':'video';
    btn.textContent=next==='poster'?'看视频':'看海报';
    return void media(next);
  }
  if(action==='quality'){
    preferOriginal=!preferOriginal;
    return void media('video');
  }
  if(action==='accept'||action==='reject'){
    if(action==='accept'&&snapshot.runs[selected].video&&!videoReady)return;
    decision=action;
    $('#media video')?.pause();
    $('#confirm-title').textContent=decision==='accept'?'收至本地草稿？':'退回这份稿件？';
    $('#draft-title').textContent=snapshot.runs[selected].title;
    $('#explain').textContent=decision==='accept'?'将成品保存在电脑上，后续送审和投稿需在电脑端操作。':'退回后可在电脑的创作记录中查看原稿和意见。';
    $('#note').value='';
    $('#submit').textContent=decision==='accept'?'确认收稿':'确认退回';
    dlg.showModal();
  }
};
$('#cancel').onclick=()=>dlg.close();
dlg.oncancel=e=>{if(busy)e.preventDefault();};
dlg.querySelector('form').onsubmit=async event=>{
  event.preventDefault();
  if(busy)return;
  busy=true;
  $('#submit').disabled=$('#cancel').disabled=true;
  try{
    show(await post('review',{id:snapshot.runs[selected].id,decision,note:$('#note').value.trim(),revision:snapshot.revision}));
    if(!ended)notify(decision==='accept'?'已存到电脑，尚未投稿':'已退回，意见已保存');
  }catch(e){
    if(!ended){
      clearMedia();
      main.innerHTML='<section class="empty"><p role="alert"></p><button data-action="refresh">重新读取待审稿</button></section>';
      $('[role=alert]').textContent=e.status?e.message:'连接中断，请先在电脑端核对结果，勿重复提交。';
    }
  }finally{
    if(dlg.open)dlg.close();
    $('#submit').disabled=$('#cancel').disabled=busy=false;
  }
};
welcome();
