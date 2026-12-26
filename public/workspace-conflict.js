import { dialog, esc, download } from './workspace-ui.js';
import { collectionLabels } from '../workbuddy/connector/lib/workspace-actions.mjs';
import { compareWorkspaces } from './workspace-reconcile.js';

const groupLabels={...collectionLabels,settings:'账号资料',trash:'回收站'};
const sides={local:'本页',remote:'最新工作区',both:'两边都改过',unknown:'版本待核实'};

function valueText(value) {
  if (value===undefined) return '此版本没有这条记录';
  if (value==='') return '未填写';
  return typeof value==='string'?value:JSON.stringify(value,null,2);
}

function summary(row) {
  const title=row.name.length>72?row.name.slice(0,72)+'…':row.name;
  return '<span class="sync-diff-label">'+esc(row.reason||sides[row.side])+'</span>'+
    '<span>'+esc(groupLabels[row.group])+' · '+esc(title)+'</span>';
}

// A conflict can affect thousands of entries. Create a short list initially,
// rendering the full (potentially long) values only on explicit expansion.
function renderList(container,changes) {
  const list=document.createElement('div');
  list.className='sync-diff-list';
  const more=document.createElement('button');
  more.type='button';more.className='text-link';
  let index=0;
  const rows=[...changes].sort((x,y)=>Number(!!y.reason)-Number(!!x.reason));
  function append() {
    for (let stop=Math.min(index+20,rows.length); index<stop; index++) {
      const row=rows[index];
      const details=document.createElement('details');
      if (row.reason) details.className='requires-review';
      details.innerHTML='<summary>'+summary(row)+'</summary>';
      details.addEventListener('toggle',()=>{
        if (!details.open) { details.querySelector('.sync-diff-columns')?.remove(); return; }
        if (details.querySelector('.sync-diff-columns')) return;
        const columns=document.createElement('div'); columns.className='sync-diff-columns';
        for (const key of ['local','remote']) {
          const block=document.createElement('div');
          const title=document.createElement('b'); title.textContent=sides[key];
          const value=document.createElement('pre'); value.textContent=valueText(row[key]);
          block.append(title,value); columns.append(block);
        }
        details.append(columns);
      });
      list.append(details);
    }
    more.hidden=index===rows.length;
    more.textContent='继续显示，剩余 '+(rows.length-index)+' 项';
  }
  more.onclick=append;
  append();container.append(list,more);
}

export async function reviewWorkspaceConflict({local,load,apply}) {
  const el=dialog('核对两边的修改','<div class="sync-diff-body"><p role="status">正在读取本地版本…</p></div>');
  el.classList.add('sync-diff');
  const body=el.querySelector('.sync-diff-body');
  const controller=new AbortController();
  let busy=false;
  el.addEventListener('cancel',event=>{if (busy) event.preventDefault();});
  el.addEventListener('close',()=>controller.abort(),{once:true});
  const close=el.querySelector('[data-dialog-close]');
  try {
    const {base,remote}=await load(controller.signal);
    if (!el.open) return;
    const {changes,merged,issue}=compareWorkspaces(base,local,remote.state);
    const mine=changes.filter(row=>row.side==='local').length;
    const theirs=changes.filter(row=>row.side==='remote').length;
    const stats=base && remote.state?.account===local.account
      ? '本页改动 '+mine+' 项，最新工作区改动 '+theirs+' 项'+
        (changes.length>mine+theirs?'，两边都改过 '+(changes.length-mine-theirs)+' 项':'')
      : '共 '+changes.length+' 项差异';
    body.innerHTML='<p class="sync-diff-count">'+esc(local.account)+' · '+stats+'</p>'+
      (issue?'<p class="sync-diff-problem" role="alert">'+esc(issue)+'</p>':
        '<p>可将各自的修改合到一起。保存前会核对版本，原工作区会自动留存快照。不会发布或更改排期。</p>')+
      (changes.length?'<p>展开任意一项查看两边的内容。</p>':'')+
      '<div data-diff-rows></div><div class="form-error" role="alert"></div>'+
      '<footer><button type="button" class="button button-light" data-diff-export>导出本页备份</button>'+
      (merged?'<button type="button" class="button button-green" data-diff-apply>'+
        (mine?'合并并保存':'使用已核对的最新版本')+'</button>':'')+'</footer>';
    renderList(body.querySelector('[data-diff-rows]'),changes);
    body.querySelector('[data-diff-export]').onclick=()=>download(JSON.stringify(local),'doufeng-before-merge-'+Date.now()+'.json');
    if (!merged) return;
    const button=body.querySelector('[data-diff-apply]');
    button.onclick=async()=>{
      if (busy) return;
      busy=true; close.disabled=true; button.disabled=true; button.textContent='正在核对版本…';
      try {
        await apply(merged,remote);
        el.close();
      } catch(error) {
        body.querySelector('.form-error').textContent=error.message;
        button.textContent='请关闭后重新核对';
      } finally { close.disabled=false; busy=false; }
    };
  } catch(error) {
    if (el.open) body.querySelector('[role=status]').textContent='核对失败，'+error.message;
  }
}
