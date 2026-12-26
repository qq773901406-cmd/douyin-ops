import { esc, request, dialog, dateTime } from './workspace-ui.js';
import { collections } from '../workbuddy/connector/lib/workspace-model.mjs';
import { collectionLabels } from '../workbuddy/connector/lib/workspace-actions.mjs';
import { maxRecoveryRows, recoveryCatalog, recoverRecords } from '../shared/record-recovery.mjs';

const fold=value=>String(value || '').normalize('NFKC').toLocaleLowerCase('zh-CN').trim();
const pageSize=8;
export function openRecordRecovery({current,sync,revision,backup,backupRevision,id,onSaved}) {
  if (!/^[a-f0-9]{64}$/.test(backupRevision || '') || !/^[a-f0-9]{64}$/.test(revision || ''))
    throw new Error('请先载入已保存的工作区和备份。');
  const incoming=backup.state;
  const {issue,entries}=recoveryCatalog(current,incoming);
  const available=entries.filter(row=>!row.reason).length;
  const selected=new Map();
  let page=1,busy=false,locked=false,view=[];
  const modal=dialog('从备份找回记录',`<section class="recover-records">
    <div class="recovery-origin"><b>${esc(backup.label || '工作区备份')}</b>
      <span>${esc(incoming.account)} · ${esc(dateTime(backup.createdAt))}</span></div>
    ${issue ? `<p role="alert" class="notice orange">${esc(issue)} 当前账号为 ${esc(current.account)}。</p>`
      : `<p>只补回缺失的记录，保留现有内容和账号设置。不会添加发布任务或复制媒体文件。</p>
      <div class="recovery-filter">
        <input type="search" data-recovery-query placeholder="搜索标题或正文" aria-label="搜索备份记录">
        <select data-recovery-kind aria-label="找回记录类型"><option value="">全部类型</option>
          ${collections.filter(key=>incoming[key].length).map(key=>`<option value="${key}">${collectionLabels[key]}</option>`).join('')}
        </select>
        <select data-recovery-show aria-label="可选状态">
          <option value="available" ${available?'selected':''}>可找回 (${available})</option>
          <option value="all" ${available?'':'selected'}>全部 (${entries.length})</option>
          <option value="blocked">仅查看 (${entries.length-available})</option>
          <option value="picked">已选</option>
        </select>
      </div>
      <div class="recovery-info">
        <span data-recovery-count role="status"></span>
        <button class="text-link" data-recovery-page>选择本页</button>
        <button class="text-link" data-recovery-clear>清空已选</button>
      </div>
      <div data-recovery-items></div>
      <div class="pagination" data-recovery-pager><button class="button button-light" data-step="-1">上一页</button>
        <span></span><button class="button button-light" data-step="1">下一页</button></div>
      <div class="recovery-bottom">
        <p class="form-error" role="alert"></p>
        <div class="recovery-confirm">
          <span>保存前会自动备份当前工作区。</span>
          <button class="button button-green" data-recovery-confirm disabled>找回已选记录</button>
        </div>
      </div>`}
    </section>`,{wide:true});
  modal.classList.add('recovery-dialog');
  if (issue) return;
  const find=selector=>modal.querySelector(selector);
  const search=find('[data-recovery-query]'),kind=find('[data-recovery-kind]'),show=find('[data-recovery-show]');
  const items=find('[data-recovery-items]'),pager=find('[data-recovery-pager]');
  const pickPage=find('[data-recovery-page]'),clear=find('[data-recovery-clear]');
  const submit=find('[data-recovery-confirm]'),message=find('.form-error');
  const searchable=new WeakMap();
  function update() {
    clear.disabled=!selected.size || busy || locked;
    submit.disabled=!selected.size || busy || locked;
    pickPage.disabled=busy || locked || selected.size>=maxRecoveryRows || !view.some(row=>!row.reason&&!selected.has(row.key));
    submit.textContent=busy?'正在保存…':locked?'请关闭后重新核对':selected.size?'找回已选的 '+selected.size+' 条记录':'请先选择记录';
  }
  function render() {
    const query=fold(search.value);
    const all=entries.filter(item=>{
      if ((kind.value && item.collection!==kind.value) || (show.value==='available' && item.reason)
          || (show.value==='blocked' && !item.reason) || (show.value==='picked' && !selected.has(item.key))) return false;
      if (!query) return true;
      let text=searchable.get(item);
      if (!text) {
        text=fold([item.title,JSON.stringify(item.row)].join(' '));
        searchable.set(item,text);
      }
      return text.includes(query);
    });
    const pages=Math.max(1,Math.ceil(all.length/pageSize));
    page=Math.max(1,Math.min(page,pages));
    view=all.slice((page-1)*pageSize,page*pageSize);
    find('[data-recovery-count]').textContent=all.length+' 条匹配';
    items.innerHTML=view.map(({row,title,reason,collection,key},i)=>{
      const hint=String(row.summary||row.script||row.reply||row.takeaway||row.caption||row.notes||row.subject||row.category||'').slice(0,150);
      return `<label class="recover-item${reason?' read-only':''}">
        <input type="checkbox" data-recover-index="${i}" ${reason || busy || locked ? 'disabled':''} ${selected.has(key)?'checked':''}>
        <span><b>${esc(title)}</b><small>${collectionLabels[collection]}${row.date?' · '+esc(row.date):''}</small>
        ${hint?`<span class="recovery-snippet">${esc(hint)}</span>`:''}
        ${reason?`<span class="recovery-reason">${esc(reason)}</span>`:''}</span></label>`;
    }).join('')||'<div class="empty">没有符合条件的记录，请更换筛选条件。</div>';
    pager.hidden=pages===1;
    pager.querySelector('span').textContent=page+' / '+pages;
    pager.firstElementChild.disabled=page===1;pager.lastElementChild.disabled=page===pages;
    update();
  }
  const filter=event=>{ if (!event.isComposing) {page=1;render();} };
  search.oninput=filter;search.oncompositionend=filter;kind.onchange=filter;show.onchange=filter;
  pager.onclick=event=>{
    const step=event.target.closest('[data-step]');
    if(step && !step.disabled) {page+=Number(step.dataset.step);render();items.scrollTop=0;}
  };
  function toggle(item,checked) {
    if (busy || locked || !item || item.reason) return;
    message.textContent='';
    if (!checked) selected.delete(item.key);
    else if (selected.size>=maxRecoveryRows) message.textContent='每次最多找回 '+maxRecoveryRows+' 条。';
    else selected.set(item.key,{collection:item.collection,id:item.id});
  }
  items.onchange=event=>{
    const box=event.target, item=view[Number(box.dataset.recoverIndex)];
    if (!item) return;
    toggle(item,box.checked);box.checked=selected.has(item.key);
    if(show.value==='picked') render(); else update();
  };
  pickPage.onclick=()=>{ for (const item of view) if(!selected.has(item.key)) toggle(item,true);render(); };
  clear.onclick=()=>{selected.clear();message.textContent='';render();};
  modal.addEventListener('cancel',event=>{if(busy) event.preventDefault();});
  submit.onclick=async()=>{
    if(busy || locked || !selected.size) return;
    const picks=[...selected.values()];
    const close=find('[data-dialog-close]');
    let next;
    try { next=recoverRecords(current,incoming,picks); }
    catch(error) { message.textContent=error.message;return; }
    busy=true;close.disabled=true;message.textContent='';render();
    try {
      if(sync.inspect().revision!==revision) throw new Error('工作区在选择后已变化，请重新打开备份。');
      await sync.transaction(version=>request('/api/backups/records',{
        method:'POST',headers:{'If-Match':version},body:JSON.stringify({id,backupRevision,picks}),
      }),next,{append:true});
      modal.close();
      onSaved(picks.length);
    } catch(error) {locked=true;message.textContent=error.message;}
    finally {busy=false;close.disabled=false;if(modal.open) render();}
  };
  render();
}
