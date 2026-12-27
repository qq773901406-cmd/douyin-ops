import { esc } from './workspace-ui.js';
import { suggestVideoCopy } from './planner-suggestions.js';
import { draftPublishCopy } from '../shared/automation-model.mjs';

const fields=['title','caption'];
const names={title:'标题',caption:'文案与话题'};

// Folder scans and direct imports have no upstream draft to sync. Reuse
// the planner's local templates, preserving every character of hand-written
// body text. Do not read production notes, paths or account information.
export function reviewSuggestion({title,caption},variant=0,viaApi=false) {
  if (!title.trim() || [...title.trim()].length>30) return;
  const patch=suggestVideoCopy({format:'视频',pubTitle:title,caption},variant);
  if (!patch.caption && !patch.hashtags) return;
  const separator=caption.endsWith('\n\n')?'':caption.endsWith('\n')?'\n':'\n\n';
  const next=patch.caption ? draftPublishCopy(patch).caption : caption+separator+patch.hashtags;
  if ([...next].length>1000 || viaApi && [...title.trim()+'\n'+next.trim()].length>1000) return;
  return {next,label:patch.caption?'补文案和话题':'补充话题',alternate:!!patch.caption};
}

export function localCopyPanel(panel,{form,viaApi,valid,changed}) {
  if (!panel) return;
  const {title,caption}=form.elements;
  panel.innerHTML='<button type="button" class="text-link" data-suggest-caption></button>'+
    '<button type="button" class="text-link" data-undo-caption hidden>撤销建议</button>'+
    '<span>按当前标题和文案在本机建议，请对照画面核实。</span>';
  const take=panel.querySelector('[data-suggest-caption]'),undo=panel.querySelector('[data-undo-caption]');
  const current=()=>({title:title.value,caption:caption.value});
  let applied;
  const options=()=>{
    const values=current();
    if(applied && values.caption!==applied.next) applied=undefined;
    if(!applied) return reviewSuggestion(values,0,viaApi);
    if(applied.alternate && applied.before.title===values.title)
      return reviewSuggestion(applied.before,applied.variant+1,viaApi);
  };
  function update() {
    const option=options();
    panel.hidden=!option && !applied;
    take.hidden=!option;
    undo.hidden=!applied;
    take.textContent=applied?'换一句':option?.label || '';
  }
  take.onclick=()=>{
    if(!valid()) return;
    const option=options();
    if(!option) return update();
    applied={...option,before:applied?.before || current(),variant:applied ? applied.variant+1 : 0};
    caption.value=option.next;
    changed();
    if(take.hidden) undo.focus({preventScroll:true});
  };
  undo.onclick=()=>{
    if(!valid()) return;
    if(!applied || caption.value!==applied.next) return update();
    caption.value=applied.before.caption;
    applied=undefined;
    changed();
    (take.hidden?caption:take).focus({preventScroll:true});
  };
  update();
  return update;
}

export function reviewFields(review,base,current) {
  const available=[],protectedFields=[];
  for (const key of fields) {
    if (typeof review?.[key]!=='string' || review[key]===current[key]) continue;
    if (current[key]!==base[key]) protectedFields.push(key);
    else available.push(key);
  }
  return {available,protectedFields};
}

export function reviewCopyMarkup(review) {
  if (!review) return '';
  const differences=fields.filter(key=>typeof review[key]==='string');
  return (review.notice?'<p class="auto-version-notice">'+esc(review.notice)+'</p>':'')+
    (review.issue?'<p>'+esc(review.issue)+'</p>':'')+
    (differences.length?'<details><summary>发布计划与队列的'+differences.map(key=>names[key]).join('、')+'不同</summary>'+
    differences.map(key=>'<p><b>原稿'+names[key]+(key==='title' && review.shortened?'（按送审长度截取）':'')+'</b>'+
      '<span>'+esc(review[key] || '（已清空）')+'</span></p>').join('')+
    '<p>只带入未手改的部分。核对后再保存队列文案。</p></details>'+
    '<button type="button" class="text-link" data-load-copy></button>'+
    '<button type="button" class="text-link" data-undo-copy hidden>撤销带入</button>'+
    '<p role="status" data-copy-result></p>':'');
}

// Only update the form. The existing preview, validation, session cache,
// declaration and explicit approval paths remain in control.
export function reviewCopyPanel(panel,review,{base,form,changed,valid}) {
  if (!panel) return;
  panel.innerHTML=reviewCopyMarkup(review);
  panel.hidden=!panel.innerHTML;
  const take=panel.querySelector('[data-load-copy]');
  if (!take) return;
  const cancel=panel.querySelector('[data-undo-copy]'),status=panel.querySelector('[data-copy-result]');
  const current=()=>Object.fromEntries(fields.map(k=>[k,form.elements[k].value]));
  let applied=[];
  function update() {
    const now=current();
    applied=applied.filter(k=>now[k]===review[k]);
    const {available,protectedFields}=reviewFields(review,base,now);
    take.hidden=available.length===0;
    cancel.hidden=applied.length===0;
    take.textContent='带入'+available.map(k=>names[k]).join('和');
    status.textContent=protectedFields.length?'保留了手写的'+protectedFields.map(k=>names[k]).join('和')+'。':
      applied.length?'已带入草稿文字。请核对后再保存。':'';
  }
  take.onclick=()=>{
    if (!valid()) return;
    const now=current();
    const {available}=reviewFields(review,base,now);
    if (!available.length) { update();return; }
    for (const key of available) form.elements[key].value=review[key];
    applied=[...new Set([...applied,...available])];
    changed();
    if (!cancel.hidden) cancel.focus({preventScroll:true});
  };
  cancel.onclick=()=>{
    if (!valid()) return;
    const keys=applied.filter(k=>form.elements[k].value===review[k]);
    applied=[];
    for (const key of keys) form.elements[key].value=base[key];
    if (keys.length) changed();
    else update();
    if (!take.hidden) take.focus({preventScroll:true});
  };
  update();
  return update;
}
