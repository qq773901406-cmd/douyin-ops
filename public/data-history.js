import { dateTime, esc, localDay } from './workspace-ui.js';
import { formatWorkspaceSize } from '../shared/workspace-backup.mjs';
import { collectionLabels, recordTitle } from '../workbuddy/connector/lib/workspace-actions.mjs';

export const kinds={auto:'自动快照', manual:'手动备份', restore:'恢复前保护'};
const fold=value=>String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase('zh-CN');
const day=date=>Number.isFinite(Date.parse(date)) ? localDay(new Date(date)) : '';
const textByItem=new WeakMap();
const terms=value=>fold(value).split(/\s+/).filter(Boolean);
export function historyPage(list, filter, size=8) {
  const query=terms(filter.query);
  const matches=list.filter(row=>{
    if (filter.kind && (filter.kind==='unreadable' ? row.available!==false : filter.kind!==(row.collection || row.kind))) return false;
    if (!query.length && !filter.date) return true;
    let cached=textByItem.get(row);
    if (!cached) {
      const date=row.deletedAt || row.createdAt;
      const body=row.item || {};
      const title=row.item ? recordTitle(body) : row.label;
      const content=[title,row.account,kinds[row.kind],collectionLabels[row.collection],
        body.script,body.summary,body.caption,body.notes,body.reply,body.takeaway,body.category,body.hook].filter(Boolean);
      cached={date:day(date),dateText:fold(day(date)+' '+dateTime(date)),text:fold(content.join(' '))};
      textByItem.set(row,cached);
    }
    return (!filter.date || filter.date===cached.date) && query.every(word=>cached.text.includes(word) ||
      !row.item && (/^\d{4}(?:$|[-/])/.test(word) && cached.dateText.includes(word)
        || word.length>=8 && fold(row.id).includes(word)));
  });
  const pages=Math.max(1,Math.ceil(matches.length/size));
  const page=Math.max(1,Math.min(pages,filter.page || 1));
  return { page,pages,total:matches.length,rows:matches.slice((page-1)*size,page*size) };
}

const labelFor=type=>type==='backup'?'备份':'回收站';
const blank=()=>({query:'',kind:'',date:'',page:1});
function rowHtml(row) {
  if (row.item) return `<article class="trash-row"><div>
    <b>${esc(recordTitle(row.item))}</b><small>${esc(collectionLabels[row.collection])} · ${esc(dateTime(row.deletedAt))}</small>
  </div><div class="row-actions"><button class="button button-light" data-trash="restore" data-id="${esc(row.id)}">恢复</button>
    <button class="text-link danger-text" data-trash="purge" data-id="${esc(row.id)}">永久删除</button></div></article>`;
  const details=Object.entries(row.counts || {}).filter(([,count])=>count).map(([key,n])=>collectionLabels[key]+' '+n);
  if (row.trashed) details.push('回收站 '+row.trashed);
  const name=row.label && row.label!==kinds[row.kind] ? row.label : row.account || '工作区备份';
  const key=esc(row.id);
  return `<article class="backup-row">
    <div><span class="pill">${esc(kinds[row.kind] || '待检查')}</span><b>${esc(name)}</b>
      <small>${esc([row.account && name!==row.account ? row.account : '',dateTime(row.createdAt),
        row.available ? formatWorkspaceSize(row.bytes) : row.id].filter(Boolean).join(' · '))}</small>
      ${row.available ? `<small>${esc(details.join('　') || '仅有账号资料')}</small>` : ''}
    </div>${row.available ? `<div class="row-actions">
      <button class="button button-light" data-backup="find" data-id="${key}">找回记录</button>
      <button class="button button-light" data-backup="preview" data-id="${key}">查看 / 恢复</button>
      <button class="text-link" data-backup="download" data-id="${key}">导出</button>
    </div>` : '<span class="pill orange">需检查原文件</span>'}
  </article>`;
}

export function createHistory(type, getRows) {
  const backup=type==='backup', label=labelFor(type), listId=type+'-list';
  const options=backup ? {...kinds,unreadable:'需检查原件'} : collectionLabels;
  let filter=blank();
  function results() {
    const all=getRows();
    const { rows,total,page,pages }=historyPage(all,filter);
    filter.page=page;
    const message=all.length ? '没有匹配的记录。' : backup ?
      '尚无备份。保存修改时会自动保留上一版，也可以手动创建。' : '回收站为空。删除业务记录后，可在这里恢复。';
    return `<div class="history-count" role="status">匹配 ${total} / ${all.length} 条${pages>1?'　·　第 '+page+' / '+pages+' 页':''}</div>
      ${rows.map(rowHtml).join('') || `<div class="empty">${message}</div>`}
      ${pages>1?`<div class="pagination"><button class="button button-light" data-history-step="-1" ${page<=1?'disabled':''}>上一页</button>
      <span>${page} / ${pages}</span><button class="button button-light" data-history-step="1" ${page>=pages?'disabled':''}>下一页</button></div>`:''}`;
  }
  function render() {
    return `<div class="data-history" data-history="${type}">
      <div class="history-filter">
        <input type="search" data-history-field="query" value="${esc(filter.query)}" aria-label="搜索${label}" placeholder="${backup?'搜索备份名、账号或日期':'搜索标题或正文'}">
        <select aria-label="${label}类型" data-history-field="kind"><option value="">全部类型</option>
          ${Object.entries(options).map(([key,name])=>`<option value="${key}" ${filter.kind===key?'selected':''}>${name}</option>`).join('')}</select>
        <input aria-label="${label}日期" type="date" data-history-field="date" value="${esc(filter.date)}">
        <button class="text-link" data-history-reset>清空筛选</button>
      </div>
      <div id="${listId}">${results()}</div>
    </div>`;
  }
  function update(message='') {
    const list=document.getElementById(listId);
    if (list) list.innerHTML=message || results();
  }
  function reset() {
    filter=blank();
    for (const control of document.querySelectorAll('[data-history="'+type+'"] [data-history-field]')) control.value='';
    update();
  }
  function handle(event) {
    const input=event.target, root=input.closest('[data-history]');
    if (!root || root.dataset.history!==type || event.isComposing) return;
    if (event.type==='click') {
      if (input.closest('[data-history-reset]')) { reset(); root.querySelector('input').focus(); }
      const step=input.closest('[data-history-step]');
      if (step && !step.disabled) {
        filter.page+=Number(step.dataset.historyStep);update();
        root.scrollIntoView({block:'nearest'});
        const first=root.querySelector('article button:not(:disabled)');
        if(first) first.focus({preventScroll:false});
      }
      return;
    }
    const name=input.dataset.historyField;
    if (!['query','kind','date'].includes(name) || filter[name]===input.value) return;
    filter={...filter,[name]:input.value,page:1}; update();
  }
  for (const event of ['input','compositionend','change','click']) document.addEventListener(event,handle);
  return { render,update,reset };
}
