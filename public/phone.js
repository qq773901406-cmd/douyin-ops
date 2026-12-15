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
  main.innerHTML=`<section class="intro"><span>连接已结束</span><h1>${esc(reason)}</h1><p>如需继续，请在电脑端重新开启「手机审稿」。</p></section>`;
}
async function post(path,body={},media=false){
  const headers={'Content-Type':'application/json'};
  if(token)headers.Authorization='Bearer '+token;
  const response=await fetch('/'+path,{method:'POST',headers,body:JSON.stringify(body),credentials:'omit',
    cache:'no-store',redirect:'error',signal:media?controller.signal:undefined});
  if(!response.ok){
    const data=await response.json();
    if(response.status===403)end('此连接已失效');
    throw Object.assign(new Error(data.message||'请刷新后核对。'),{status:response.status});
  }
  return media?response.blob():response.json();
}
function welcome(){
  main.innerHTML=`<div class="intro">
    <span>豆蜂 · 移动工作台</span>
    <h1>在手机上<br>看完这一稿<span>。</span></h1>
    <p>连接电脑上的豆蜂，查看成片、审核文案，了解这一周的涨粉情况。</p>
    <form id="pair">${key?'<strong>已读取电脑上的临时二维码</strong>':`<label for="pin">电脑端的 8 位配对码</label>
      <input id="pin" inputmode="numeric" maxlength="8" required pattern="[0-9]{8}" placeholder="0000 0000" autocomplete="off">`}
      <button class="primary">连接工作台 <span>→</span></button>
      <small role="alert"></small>
    </form>
  </div><p class="hint">仅在可信私人网络中使用，局域网 HTTP 传输未加密。连接有效期 15 分钟。请保留当前页面，不要刷新浏览器。</p>`;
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
    end('已退出审稿台');
    await leaving;
  }
};
function show(s){
  if(ended)return;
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
  catch{if(!ended)end('暂时无法读取待审稿');}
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
    ${r.video&&r.poster?'<button class="switch" data-action="switch">查看海报</button>':''}
    <h2>发布文案</h2><p class="copy">${esc(r.caption)}</p>
    <div class="tags">${r.tags.filter(t=>!r.caption.includes('#'+t.replace(/^#/,''))).map(t=>'#'+esc(t.replace(/^#/,''))).join(' ')}</div>
    ${r.flags.map(t=>`<p class="flag">${esc(t)}</p>`).join('')}
  </section>
  <footer><div class="actions"><button data-action="reject">退回</button><button data-action="accept" class="primary" disabled>收至本地草稿</button></div></footer>`;
}
let displayed;
async function media(kind){
  clearMedia();
  displayed=kind;
  const step=mediaVersion,box=$('#media'),r=snapshot.runs[selected];
  const accept=$('[data-action=accept]');
  accept.disabled=true;
  box.innerHTML='<p>正在读取成品…</p>';
  controller=new AbortController();
  try{
    const asset=await post('media',{id:r.id,revision:snapshot.revision,kind},true);
    if(step!==mediaVersion)return;
    const url=URL.createObjectURL(asset);
    blobs.push(url);
    const img=document.createElement(kind==='video'?'video':'img');
    if(kind==='video'){img.controls=true;img.playsInline=true;img.preload='metadata';}
    else img.alt='本稿海报';
    img.addEventListener('error',()=>{accept.disabled=true;box.innerHTML='<p>设备不支持这个格式，请到电脑端核对。</p>';});
    img.addEventListener(kind==='video'?'loadedmetadata':'load',()=>{if(step===mediaVersion)accept.disabled=false;});
    img.src=url;
    box.replaceChildren(img);
  }catch(e){
    if(step!==mediaVersion)return;
    box.textContent=e.status?e.message:'暂时无法读取成品，请刷新重试。';
  }
}
function render(){
  clearMedia();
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
    btn.textContent=next==='poster'?'查看视频':'查看海报';
    return void media(next);
  }
  if(action==='accept'||action==='reject'){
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
