import {dialog,esc,request} from './workspace-ui.js';
import {icon} from './icons.js';

const eligible=r=>r.status==='review'&&!r.accountChanged&&r.content&&r.editor;
const button=(action,label,primary=false,disabled=false)=>`<button type="button" class="df-btn${primary?' primary':''}" data-coach="${action}" ${disabled?'disabled':''}>${label}</button>`;
const analysis=report=>{
  const checks=report?.checks||[],signals=report?.signals||[];
  return `<details class="ec-facts"><summary>预审依据 · ${checks.length} 项检查${signals.length?' · '+signals.length+' 条数据':''}</summary>
    ${checks.map(r=>`<p class="ec-check ${r.tone==='warn'?'warn':''}"><b>${esc(r.label)}</b>${esc(r.detail)}</p>`).join('')}
    ${signals.map(text=>`<p class="ec-check"><b>复盘</b>${esc(text)}</p>`).join('')}
    ${report?.next?`<p>${esc(report.next)}</p>`:''}</details>`;
};
function copyPane(content,badge,focus){
  return `<section class="ec-copy${focus?' ec-new':''}"><small>${esc(badge)}</small>
    <h3>${esc(content.title)}</h3><p>${esc(content.caption)}</p></section>`;
}
export function comparison(before,after,label='精修建议'){
  return `<div class="ec-compare">${copyPane(before,'原文',false)}${copyPane(after,label,true)}</div>`;
}
export function openEditorDesk({runs,current,account,revision,signal,submit,manual,notify}){
  const drafts=[current,...runs.filter(r=>r.id!==current.id&&eligible(r)).slice(0,2)];
  let selected=current.id,progress='',stale=false,applying=false;
  const results=new Map(),errors=new Map(),queue=[];
  const dlg=dialog('智能改稿',`<div class="df ec"><div data-list></div><div class="ec-panel" data-panel></div>
    <div class="ec-footer"><div role="status" aria-live="polite" data-progress></div><div data-actions class="ap-actions"></div></div>
    <p data-ap-error role="alert"></p></div>`,{wide:true});
  const $=sel=>dlg.querySelector(sel);
  const local=new AbortController(),stop=()=>{queue.length=0;local.abort();};
  const alive=()=>dlg.open&&!signal.aborted&&!local.signal.aborted;
  const close=()=>dlg.close();
  signal.addEventListener('abort',close,{once:true});
  dlg.addEventListener('close',()=>{stop();signal.removeEventListener('abort',close);},{once:true});
  const currentDraft=()=>drafts.find(r=>r.id===selected);
  function paint(){
    if(!alive())return;
    const old=$('.ec-facts')?.open;
    const draft=currentDraft(),result=results.get(selected),report=result?.report||draft.editor;
    const inQueue=id=>id===progress||queue.includes(id);
    const label=id=>results.has(id)?'已备好':errors.has(id)?'需核对':inQueue(id)?(id===progress?'精修中':'等待中'):'已预审';
    const task=progress||queue.length;
    const rest=drafts.filter(r=>!inQueue(r.id)&&!results.has(r.id)&&r.id!==selected);
    $('[data-list]').innerHTML=drafts.length<2?'':`<div class="ec-pick">${drafts.map((r,i)=>`<button type="button" data-draft="${i}" aria-pressed="${r.id===selected}"><small>${i+1}　${label(r.id)}</small><strong>${esc(r.content.title)}</strong></button>`).join('')}</div>`;
    $('[data-panel]').innerHTML=`<div class="ec-note">${icon('autopilot',17)}<p>${esc(result?.reason||report.note)}</p></div>
      ${result?comparison(draft.content,result.edit,result.method==='model'?'本机 AI 精修':'本地规则精修'):
        `<div class="ec-compare">${copyPane(draft.content,'原文',false)}
          <section class="ec-copy ec-new ec-placeholder"><b>${errors.has(selected)?'原稿已保留':inQueue(selected)?'正在准备精修建议…':'已完成预审'}</b>
          <p>${esc(errors.get(selected)||report.next||'只调整标题和发布文案，保持原有分镜与互动。')}</p>
          ${!inQueue(selected)&&!stale?button('one',errors.has(selected)?'重新精修':'精修这篇',true):''}</section></div>`}
      ${analysis(report)}
      ${result?`<small class="ec-notice">${esc(result.notice)}</small>`:''}`;
    if(old)$('.ec-facts').open=true;
    $('[data-progress]').textContent=stale?'稿件或工作区发生变化，关闭后请刷新。':
      task?'正在处理第 '+(drafts.findIndex(r=>r.id===progress)+1)+' 篇，关闭可停止。':
      '只制作所选一篇的待审新版，不会投稿。';
    $('[data-actions]').innerHTML=button('manual',result?'微调建议':'手动改原稿',false,stale||!!(result&&task))+
      (rest.length&&!stale?button('batch','精修其余 '+rest.length+' 篇'):'')+
      (result?button('apply','制作这篇新版 '+icon('arrow',14),true,!!task||stale):'');
  }
  async function processQueue(){
    if(progress||stale||applying)return;
    while(queue.length&&alive()){
      const id=queue.shift();
      progress=id;errors.delete(id);paint();
      try{
        const result=await request('/api/autopilot/refine',{method:'POST',headers:{'If-Match':revision},
          body:JSON.stringify({id,account}),signal:AbortSignal.any([signal,local.signal,AbortSignal.timeout(90000)])});
        if(!alive())return;
        if(result.id!==id||!result.token||!result.edit)throw Error('精修结果不完整。');
        results.set(id,result);
      }catch(e){
        if(!alive())return;
        if(e.status===409){stale=true;queue.length=0;}
        errors.set(id,e.name==='TimeoutError'?'本机模型响应超时，可保留原文或手动改稿。':e.message);
      }finally{progress='';}
    }
    paint();
  }
  function add(ids){
    for(const id of ids)if(id!==progress&&!queue.includes(id)&&!results.has(id))queue.push(id);
    if(progress)paint();else void processQueue();
  }
  dlg.addEventListener('click',async event=>{
    const target=event.target.closest('button');
    if(!target||applying||!alive())return;
    if(target.hasAttribute('data-draft')){
      selected=drafts[Number(target.dataset.draft)].id;paint();
      $('[data-draft="'+target.dataset.draft+'"]')?.focus({preventScroll:true});
      return;
    }
    if(stale)return;
    const op=target.dataset.coach;
    if(op==='one')return add([selected]);
    if(op==='batch')return add(drafts.filter(r=>r.id!==selected).map(r=>r.id));
    if(op==='manual'){stop();close();manual(currentDraft(),results.get(selected)?.edit);return;}
    if(op!=='apply'||!results.has(selected)||progress||queue.length)return;
    applying=true;
    try{
      await submit('run',{editId:selected,proposal:results.get(selected).token},'正在制作修订稿，完成后请审阅。',dlg);
    }catch(e){notify(e.message);}
    finally{applying=false;}
  });
  add([current.id]);
  return dlg;
}
