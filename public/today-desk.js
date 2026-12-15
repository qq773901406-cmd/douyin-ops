import {esc,request,dialog} from './workspace-ui.js';
import {icon} from './icons.js';

const safeId=id=>/^[a-f0-9-]{36}$/.test(id);
const media=(id,type='poster')=>'/api/autopilot/media/'+id+'/'+type;
const details=(id,label)=>`<button type="button" class="td-link" data-go="autopilot" data-run="${esc(id)}">${label} ${icon('right',14)}</button>`;

function report(t,r){
  const summary=t.summary;
  const notes=[r?.source&&'本期选题来自'+r.source+'。',r?.preflight?.note,r?.suggestion,...r?.signals||[],...r?.flags||[]].filter(Boolean);
  const sample=summary?.at24||summary?.at72?`已采到 ${summary.at24||0} 条 24 小时记录、${summary.at72||0} 条 72 小时记录。`:
    '还没有可用的 24 或 72 小时记录，当前推荐依据内容和互动设计。';
  return `<details class="td-report">
    <summary>${icon('operations',16)} 预审与复盘 ${icon('down',14)}</summary>
    ${notes.map(s=>`<p>${esc(s)}</p>`).join('')}
    ${r.preflight?.original?`<details><summary>查看自动修改前的文案</summary><p>${esc(r.preflight.original.title)}</p><p>${esc(r.preflight.original.caption)}</p></details>`:''}
    <p>${sample}${t.needsCheck?'最近一次同步需核对。':''}</p>
    <button type="button" class="td-link" data-go="advisor" data-section="reviews">查看复盘 ${icon('right',14)}</button>
  </details>`;
}
function pickCard(t,selected){
  const choices=t.choices, r=choices.find(c=>c.id===selected)||choices[0];
  if(!r||!choices.every(c=>safeId(c.id)))return '';
  const i=choices.indexOf(r),poster=media(r.id);
  const mediaButton=`<button class="td-watch" type="button" data-today="watch" aria-label="${r.video?'播放成片':'放大图文'}">
    <img src="${poster}" alt="${esc(r.title)}" decoding="async">
    <span>${r.video?'<svg width="15" height="15" viewBox="0 0 18 18" aria-hidden="true"><path d="M4 2v14L16 9Z" fill="currentColor"/></svg> 播放成片':'放大图文'}</span></button>`;
  const blocked=t.failed===r.id;
  const paragraphs=r.caption.split(/(\n{2,})/).map((p,i)=>i%2?p:'<span>'+esc(p)+'</span>').join('');
  const long=[...r.caption].length>155||r.caption.split('\n').filter(Boolean).length>7;
  const hint=blocked?'上一版制作未完成，原稿已保留。':r.canQueue?'仅送入本机待审批队列，审批前不会投稿。':'只保存到本机，未加入发布队列。';
  return `<section class="td-stage" aria-labelledby="td-title" data-current="${r.id}">
    <div class="td-preview" data-player>${mediaButton}</div>
    <div class="td-copy">
      <div class="td-heading"><span>${icon('autopilot',16)} ${i?'备选 '+i:'今日首选'}</span>
        ${r.series?`<small>${esc(r.series)}${r.episode?' · 第 '+esc(r.episode)+' 集':''}</small>`:''}
        ${r.edition?`<small>${r.edition==='model'?'本机 AI 改稿':'本地规则改稿'}</small>`:''}
      </div>
      <h2 id="td-title">${esc(r.title)}</h2>
      <p class="td-reason">${esc(r.reason)}</p>
      <div class="td-caption" id="td-caption" aria-label="发布正文" data-short="${long}">${paragraphs}</div>
      ${long?'<button type="button" class="td-link" aria-controls="td-caption" aria-expanded="false" data-today="more">展开完整文案</button>':''}
      <div class="td-links">
        ${report(t,r)}
        ${details(r.id,r.previous?'对比上一版':'完整审稿')}
      </div>
      ${r.caution?`<p class="td-warning">${icon('shield',16)} ${esc(r.caution)}</p>`:''}
      <div class="td-act">
        <button type="button" class="td-yes" data-today="${r.canQueue?'queue':'draft'}">${icon('check',18)} ${r.canQueue?'满意，送审':'满意，收至本地'}</button>
        ${r.canRevise?`<button type="button" class="td-no" data-today="revise">${icon('refresh',16)} 不满意，改文案</button>`:''}
      </div>
      <small role="status" data-today-status>${hint}</small>
    </div>
    ${choices.length>1?`<div class="td-options" role="group" aria-label="选择今日稿件">${choices.map((entry,index)=>`<button type="button" data-today="pick" data-pick="${entry.id}" aria-pressed="${entry.id===r.id}">
      <img src="${media(entry.id)}" alt=""><span><small>${index?'备选 '+index:'今日首选'}</small><strong>${esc(entry.title)}</strong></span>${entry.id===r.id?icon('check',16):''}</button>`).join('')}</div>`:''}
  </section>`;
}
function doneCard(t,ap){
  const r=t.done;
  if(!r||!safeId(r.id))return '';
  const status={pending:'已送审，等待发布审批。',approved:'已审批，请在发布队列核对排期。',running:'发布执行中，请勿重复提交。',submitted:'已提交平台，等待核实。',published:'平台发布已确认。',uncertain:'发布结果待核实，请勿重复提交。'}[r.status];
  const detail=r.entryId?status||'请检查原发布队列的状态。':r.needsCheck?'草稿状态有变化，请核对原记录。':r.draftId?'已保存到本机视频草稿和图文库。':'已保存到本机图文库。';
  const bind=ap.coast?.stage==='bind'&&ap.coast.runId===r.id;
  return `<section class="td-done">
    ${r.poster?`<img src="${media(r.id)}" alt="">`:''}
    <div><span>${icon('check',17)} 今天已选定</span><h2>${esc(r.title)}</h2><p>${detail}${bind?' 核实发布后再绑定作品计票。':''}</p>
    <div class="td-links">${r.entryId?`<button class="td-link" data-go="automation" data-record="${esc(r.entryId)}">查看审批队列 ${icon('right',15)}</button>`:''}
    ${details(r.id,'查看原稿')}${bind?'<button class="td-link" data-go="growth">连载投票</button>':''}</div></div>
  </section>`;
}

export function todayPanel(ap,t,selected,publication){
  if(!t||t.account!==ap?.account||t.revision!==ap.revision)return '';
  const body=t.stage==='review'?pickCard(t,selected):t.stage==='done'?doneCard(t,ap):'';
  if(!body)return '';
  const daily=t.daily?'每日 '+esc(t.time)+' 创作':'每日创作已暂停';
  const review=t.needsCheck?'复盘需核对':t.review?'自动复盘已开':'自动复盘未开';
  return `<div class="td-shell df-card">
    ${body}
    <div class="td-rail">
      <span>${icon('autopilot',16)} ${daily}</span><span>${review}</span><span>${esc(publication)}</span>
      ${ap.week&&Number.isFinite(ap.week.net)?`<button type="button" data-go="growth" data-section="account" title="截至 ${esc(ap.week.end)}">七日净增粉丝 <b>${ap.week.net>0?'+':''}${ap.week.net}</b> ${icon('growth',16)}</button>`:''}
    </div>
  </div>`;
}

export function playToday(host,entry,signal){
  const player=host.querySelector('[data-player]');
  if(!player||!entry||!safeId(entry.id))return;
  if(!entry.video){
    const d=dialog('图文预览',`<img src="${media(entry.id)}" style="display:block;max-height:72vh;max-width:100%;margin:auto" alt="${esc(entry.title)}">`);
    const close=()=>d.close();
    signal.addEventListener('abort',close,{once:true});
    d.addEventListener('close',()=>signal.removeEventListener('abort',close),{once:true});
    return;
  }
  const video=document.createElement('video');
  video.controls=true;video.playsInline=true;video.poster=media(entry.id);
  video.src=media(entry.id,'video');
  video.addEventListener('error',()=>{
    const status=host.querySelector('[data-today-status]');
    if(!video.isConnected||!status)return;
    status.textContent='成片读取失败，请到完整审稿页核对文件。';
    const accept=host.querySelector('.td-yes');
    if(accept)accept.disabled=true;
  });
  player.replaceChildren(video);
  video.play().catch(()=>{});
}

export async function decideToday(t,r,action,signal){
  const body={account:t.account,day:t.day,id:r.id,action};
  if(action==='queue')body.queueRevision=t.queueRevision;
  return request('/api/autopilot/today',{method:'POST',body:JSON.stringify(body),
    headers:{'If-Match':t.revision},signal:AbortSignal.any([signal,AbortSignal.timeout(105000)])});
}
