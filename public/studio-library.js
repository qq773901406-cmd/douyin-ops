import { editableClip, pictureSeconds } from '../shared/local-video.mjs';
import { fileDeclaration, publicationRecorded, workspaceVideoIndex } from '../shared/publish-target.mjs';
import { sameAsReference } from '../workbuddy/connector/lib/motion-reference.mjs';
import { esc } from './workspace-ui.js';

const date=row=>Date.parse(row.updatedAt || row.createdAt) || 0;
const compareText=value=>String(value || '').normalize('NFKC').toLocaleLowerCase();
const strongest=(a,b)=>a==='ai-generated' || b==='ai-generated' ? 'ai-generated' : a || b || '';

// No disk scanning, other accounts, arbitrary links or records from trash.
// History can still require a declaration or warn of an earlier submission.
export function clipLibrary(state,project) {
  const {declarations,linkedHashes,metricDrafts}=workspaceVideoIndex(state);
  const own=row=>row && (!row.account || row.account===state.account);
  const files=new Map(),references=new Set(),rejected=new Set();
  function remember(row,parent,kind,where) {
    if (!own(row)) return;
    const file=editableClip(row.asset,row.localVideo);
    if(!file || !/^(?:[a-z]:[\\/]|\/(?!\/))/iu.test(file.path) || /[\u0000-\u001f\u007f]/u.test(file.path)) return;
    const key=file.sha256;
    if (row.reviewStatus==='rejected') rejected.add(key);
    const previous=files.get(key);
    const entry=previous || {file,labels:new Set(),kinds:new Set(),where,kind,updated:0};
    entry.kinds.add(kind);
    const declared=strongest(fileDeclaration(parent),fileDeclaration(row));
    entry.declaration=strongest(entry.declaration,strongest(declarations.get(key),declared));
    entry.submitted=!!(entry.submitted || linkedHashes.has(key) || kind==='草稿' && publicationRecorded(row,metricDrafts));
    entry.labels.add(file.fileName);entry.labels.add(where);
    if (date(parent)>entry.updated || previous && entry.updated===date(parent) && kind==='成片') {
      entry.file=file;entry.where=where;entry.kind=kind;entry.updated=date(parent);
    }
    files.set(key,entry);
  }
  for (const video of state.videos || []) {
    if(!own(video)) continue;
    if(video.motionReference?.sha256) references.add(video.motionReference.sha256);
    const title=video.title || '视频项目';
    if (video.status==='completed') remember(video,video,'成片',title);
    for(const [i,shot] of (video.shots || []).entries()) remember(shot,video,'分镜',title+' · 镜头 '+(i+1));
  }
  for (const draft of state.drafts || []) {
    if (!own(draft) || draft.format && draft.format!=='视频') continue;
    remember(draft,draft,'草稿',draft.pubTitle || draft.title || '视频草稿');
  }
  for(const entry of files.values()) {
    const {file}=entry;
    const used=project.shots.findIndex(shot=>sameAsReference(file,shot));
    entry.rejected=rejected.has(file.sha256);
    entry.reference=references.has(file.sha256);
    entry.blocked=used>=0?'本项目镜头 '+(used+1)+' 已使用':
      sameAsReference(project.motionReference,{asset:file.path,localVideo:file})?'本项目原动作参考片':'';
    entry.search=compareText([...entry.labels].join(' '));
    delete entry.labels;
  }
  return [...files.values()].sort((a,b)=>Number(!!a.blocked)-Number(!!b.blocked) || b.updated-a.updated ||
    a.file.fileName.localeCompare(b.file.fileName,'zh-CN',{numeric:true}));
}

export function libraryRow(entry) {
  const {file,declaration}=entry;
  const {fileName:name,size}=file;
  return {file:{name,size},details:file,result:file,library:true,declaration};
}

export function checkLibrary(rows,entries) {
  const files=new Map(entries.map(e=>[e.file.sha256,e]));
  for(const row of rows) {
    const latest=files.get(row.result.sha256);
    if(!latest || latest.blocked || latest.declaration!==row.declaration ||
        JSON.stringify(latest.file)!==JSON.stringify(row.result))
      throw new Error('素材或声明已变化，请关闭素材库并重新打开。');
  }
}

export function libraryPanel(panel,entries,{toggle,preview}) {
  panel.innerHTML=`<div class="library-filters">
    <input type="search" aria-label="搜索本机素材" placeholder="搜索文件名、项目名或草稿">
    <select aria-label="素材来源"><option value="">全部来源</option>
      <option>成片</option><option>分镜</option><option>草稿</option></select></div>
    <div data-library-list></div><button type="button" class="text-link" data-library-more hidden>显示更多素材</button>`;
  const search=panel.querySelector('input'),filter=panel.querySelector('select');
  const list=panel.querySelector('[data-library-list]'),more=panel.querySelector('[data-library-more]');
  let limit=25,selected=new Set(),busy=false,full=false;
  function render() {
    const query=compareText(search.value.trim());
    const matches=entries.filter(e=>(!filter.value || e.kinds.has(filter.value)) && e.search.includes(query));
    more.hidden=matches.length<=limit;
    if (!matches.length) {
      list.textContent=entries.length?'没有匹配的素材。':'暂无可复用的本机视频。请先导入成片或保存带有镜头素材的项目。';
      return;
    }
    list.innerHTML=matches.slice(0,limit).map(entry=>{
      const {file,kind,where,blocked,declaration,submitted}=entry;
      const hash=file.sha256;
      const active=selected.has(hash);
      const meta=[filter.value||kind,where,Number(pictureSeconds(file).toFixed(3))+' 秒',file.width+' × '+file.height,
        declaration==='ai-generated'?'AI 生成':declaration?'外部来源':'',submitted?'已有投稿记录':'',
        entry.rejected?'曾退回，请复核':'',entry.reference&&!blocked?'曾用于动作参考':''].filter(Boolean).join(' · ');
      return `<div class="library-item" data-library-id="${hash}">
        <div><button type="button" data-preview class="text-link" ${busy?'disabled':''}>${esc(file.fileName)}</button>
        <small>${esc(meta)}</small>${blocked?'<small class="library-blocked">'+esc(blocked)+'</small>':''}</div>
        <button type="button" class="button button-light" data-toggle aria-pressed="${active}"
          ${busy||blocked||(!active && full)?'disabled':''}>${active?'移除':'选用'}</button></div>`;
    }).join('');
  }
  list.onclick=event=>{
    const button=event.target.closest('button');
    if(!button || button.disabled || busy) return;
    const hash=button.closest('[data-library-id]').dataset.libraryId;
    const entry=entries.find(e=>e.file.sha256===hash);
    if (!entry) return;
    if(button.hasAttribute('data-preview')) preview(entry);
    else if (!entry.blocked) {
      toggle(entry);
      list.querySelector('[data-library-id="'+hash+'"] [data-toggle]')?.focus({preventScroll:true});
    }
  };
  search.oninput=filter.onchange=()=>{limit=25;list.scrollTop=0;render();};
  more.onclick=()=>{limit+=25;render();};
  return (rows,disabled,capacity)=>{
    busy=disabled;full=rows.length>=capacity;
    selected=new Set(rows.map(row=>row.result.sha256));
    search.disabled=filter.disabled=more.disabled=busy;
    render();
  };
}
