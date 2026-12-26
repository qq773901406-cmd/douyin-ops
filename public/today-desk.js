import {esc,request,dialog} from './workspace-ui.js';
import {icon} from './icons.js';
import {creationState,dayOf,declarationName,editionLabel} from './editorial-model.js';

const safeId=id=>/^[a-f0-9-]{36}$/.test(id);
function filmLabel(run){
  if(run?.status!=='running'||run.accountChanged)return null;
  const {phase,frames,total}=run.film||{};
  if(!Number.isSafeInteger(total)||total<=0||!Number.isSafeInteger(frames)||frames<0||frames>total)return null;
  const label=({prepare:'准备实机画面',frames:'实机录制',audio:'合成引擎声',mux:'合成音画'})[phase];
  return typeof label==='string'?{text:label+' · '+frames+' / '+total+' 帧',frames,total}:null;
}
export function filmMeter(run){
  if(run?.status!=='running'||run.accountChanged||!safeId(run.id))return '';
  const f=filmLabel(run);
  return `<div class="td-film" data-film="${run.id}" ${f?'':'hidden'}><span>${f?.text||''}</span>
    <progress aria-label="实机录制进度" max="${f?.total||1}" value="${f?.frames||0}"></progress></div>`;
}
export function updateFilmMeter(root,runs){
  for(const node of root.querySelectorAll('[data-film]')){
    const f=filmLabel(runs?.find(r=>r.id===node.dataset.film));
    node.hidden=!f;
    if(!f)continue;
    node.querySelector('span').textContent=f.text;
    const bar=node.querySelector('progress');
    bar.max=f.total;bar.value=f.frames;
  }
}
const media=(id,type='poster')=>'/api/autopilot/media/'+id+'/'+type;
const details=(id,label)=>`<button type="button" class="td-link" data-go="autopilot" data-run="${esc(id)}">${label} ${icon('right',14)}</button>`;

function report(t,r){
  const summary=t.summary;
  const notes=[r?.source&&'本期选题来自'+r.source+'。',r?.preflight?.note,r?.suggestion,...r?.signals||[],...r?.flags||[]].filter(Boolean);
  const paired=Number.isInteger(summary?.paired24)&&Number.isInteger(summary?.paired72);
  const sample=!summary?.at24&&!summary?.at72?'还没有可用的 24 或 72 小时记录，当前推荐依据内容和互动设计。':
    paired?`24 小时有 ${summary.paired24} / ${summary.at24} 条、72 小时有 ${summary.paired72} / ${summary.at72} 条记录可计算吸粉效率。`+
      (!summary.paired24&&!summary.paired72?'暂时只参考播放和互动。':''):
      `已采到 ${summary.at24||0} 条 24 小时记录、${summary.at72||0} 条 72 小时记录。`;
  return `<details class="td-report">
    <summary>${icon('operations',16)} 预审与复盘 ${icon('down',14)}</summary>
    ${r.reason?`<p class="td-why">${esc(r.reason)}</p>`:''}
    ${notes.map(s=>`<p>${esc(s)}</p>`).join('')}
    ${r.preflight?.original?`<details><summary>查看自动修改前的文案</summary><p>${esc(r.preflight.original.title)}</p><p>${esc(r.preflight.original.caption)}</p></details>`:''}
    <p>${esc(sample)}${t.needsCheck?'最近一次同步需核对。':''}</p>
    <button type="button" class="td-link" data-go="advisor" data-section="reviews">查看复盘 ${icon('right',14)}</button>
  </details>`;
}
export function canCompare(ap,t){
  const coast=ap?.coast;
  return !!(ap?.account&&t&&t.account===ap.account&&t.revision===ap.revision&&['review','idle'].includes(t.stage)&&
    coast&&['bind','voting'].includes(coast.stage)&&!coast.canClose&&safeId(t.comparisonFor)&&
    t.comparisonFor===coast.runId&&coast.comparisonOptions?.length===2);
}
function pickCard(t,selected,ap,official){
  const choices=t.choices, r=choices.find(c=>c.id===selected)||choices[0];
  if(!r||!choices.every(c=>safeId(c.id)))return '';
  const label=(row,index)=>{
    const start=ap.runs?.find(item=>item.id===row.id)?.startedAt;
    return editionLabel({producedDay:row.producedDay||(start&&dayOf(start))},t.day,index);
  };
  const i=choices.indexOf(r),poster=media(r.id);
  const compare=choices.length<3&&canCompare(ap,t);
  const mediaButton=`<button class="td-watch" type="button" data-today="watch" aria-label="${r.video?'播放成片':'放大图文'}">
    <img src="${poster}" alt="${esc(r.title)}" decoding="async">
    <span>${r.video?'<svg width="15" height="15" viewBox="0 0 18 18" aria-hidden="true"><path d="M4 2v14L16 9Z" fill="currentColor"/></svg> 播放成片':'放大图文'}</span></button>`;
  const blocked=t.failed===r.id;
  const paragraphs=r.caption.split(/(\n{2,})/).map((p,i)=>i%2?p:'<span>'+esc(p)+'</span>').join('');
  const long=[...r.caption].length>155||r.caption.split('\n').filter(Boolean).length>7;
  const declaration=declarationName(r)||'AI 生成';
  const hint=blocked?'上一版制作未完成，原稿已保留。':!r.canQueue?(r.queueIssue?esc(r.queueIssue)+'。':'')+'只保存到本机，未加入发布队列。':
    official?'送审只存入本机队列。须保留'+declaration+'声明，当前无法自动投稿。':'仅送入本机待审批队列，审批前不会投稿。';
  return `<section class="td-stage" aria-labelledby="td-title" data-current="${r.id}">
    <div class="td-preview" data-player>${mediaButton}</div>
    <div class="td-copy">
      <div class="td-summary">
      <div class="td-heading"><span>${icon('autopilot',16)} ${label(r,i)}</span>
        ${r.series?`<small>${esc(r.series)}${r.episode?' · 第 '+esc(r.episode)+' 集':''}</small>`:''}
        ${r.edition?`<small>${r.edition==='model'?'本机 AI 改稿':'本地规则改稿'}</small>`:''}
      </div>
      <h2 id="td-title">${esc(r.title)}</h2>
      <p class="td-reason">${esc(r.reason)}</p>
      </div>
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
    ${choices.length>1||compare?`<div class="td-options" role="group" aria-label="选择待审稿件">${choices.map((entry,index)=>`<button type="button" data-today="pick" data-pick="${entry.id}" aria-pressed="${entry.id===r.id}">
      <img src="${media(entry.id)}" alt=""><span><small>${label(entry,index)}</small><strong>${esc(entry.title)}</strong></span>${entry.id===r.id?icon('check',16):''}</button>`).join('')}
      ${compare?`<button type="button" data-today="compare" title="${esc(ap.coast.comparisonOptions.join(' / '))} · 只制作本机待审稿">
        ${icon('plus',18)}<span><small>落日海岸</small><strong>制作对比番外</strong></span></button>`:''}</div>`:''}
  </section>`;
}
function doneCard(t,ap,handoff){
  const r=t.done;
  if(!r||!safeId(r.id))return '';
  const status={archived:'已归档，需要继续审批时请恢复原队列记录。',pending:'已送审，等待发布审批。',approved:'已审批，请在发布队列核对排期。',running:'发布执行中，请勿重复提交。',submitted:'已提交平台，等待核实。',published:'平台发布已确认。',uncertain:'发布结果待核实，请勿重复提交。'}[r.status];
  const detail=r.sourceIssue?esc(r.sourceIssue):r.entryId?status||'请检查原发布队列的状态。':r.needsCheck?'草稿状态有变化，请核对原记录。':r.draftId?'已保存到本机视频草稿和图文库。':'已保存到本机图文库。';
  const bind=ap.coast?.stage==='bind'&&ap.coast.runId===r.id;
  const related=ap.coast?.runId===r.id&&handoff;
  return `<section class="td-done">
    ${r.poster?`<img src="${media(r.id)}" alt="">`:''}
    <div><span>${icon('check',17)} 今天已选定</span><h2>${esc(r.title)}</h2><p>${related?esc(related.detail):detail+(bind?' 核实发布后再绑定作品计票。':'')}</p>
    <div class="td-links">${related?`<button type="button" class="td-link" ${actionRoute(related)}>${esc(related.label)} ${icon('right',15)}</button>`:r.entryId?`<button class="td-link" data-go="automation" data-record="${esc(r.entryId)}">查看审批队列 ${icon('right',15)}</button>`:''}
    ${related?.page==='autopilot'?'':details(r.id,'查看原稿')}${bind&&!related?'<button class="td-link" data-go="growth">连载投票</button>':''}</div></div>
  </section>`;
}

function actionRoute(item){
  const target=item.automationId?` data-record="${esc(item.automationId)}"`:item.runId?` data-run="${esc(item.runId)}"`:'';
  const preview=item.previewRevision?` data-preview-revision="${esc(item.previewRevision)}"`:'';
  return `data-go="${esc(item.page)}"${target}${preview}`;
}

function seriesNotice(item){
  if(!item)return '';
  return `<button type="button" class="td-episode" ${actionRoute(item)}>
    <span><strong>${esc(item.title)}</strong> ${esc(item.detail)}</span>
    <b>${esc(item.label)} ${icon('right',15)}</b>
  </button>`;
}

export function todayPanel(ap,t,selected,publication,{handoff,official=false}={}){
  if(!t||t.account!==ap?.account||t.revision!==ap.revision)return '';
  const body=t.stage==='review'?pickCard(t,selected,ap,official):t.stage==='done'?doneCard(t,ap,handoff):'';
  if(!body)return '';
  const daily=creationState(ap,t);
  const review=t.needsCheck?'复盘需核对':t.review?'自动复盘已开':'自动复盘未开';
  return `<div class="td-shell df-card">
    ${t.stage==='done'&&t.done?.id===ap.coast?.runId?'':seriesNotice(handoff)}
    ${body}
    <div class="td-rail">
      <button type="button" data-go="${ap.coast?'growth':'autopilot'}">${icon('autopilot',16)} ${esc(daily)}</button>
      <button type="button" data-go="advisor" data-section="reviews">${review}</button>
      <button type="button" data-go="automation">${esc(publication)} ${icon('right',14)}</button>
      ${ap.week&&Number.isFinite(ap.week.net)?`<button type="button" class="td-week" data-go="growth" data-section="account" title="截至 ${esc(ap.week.end)}">七日净增粉丝 <b>${ap.week.net>0?'+':''}${ap.week.net}</b> ${icon('growth',16)}</button>`:''}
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
