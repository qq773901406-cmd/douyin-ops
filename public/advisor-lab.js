import {esc,dialog,download,csv} from './workspace-ui.js';
import {icon} from './icons.js';
import {growthReport} from './growth-report.js';

const planDay=s=>s.booking?.next??'明天';
const groups=['A','B'];
const num=value=>Number.isFinite(value)?value.toLocaleString('zh-CN',{maximumFractionDigits:2}):'—';
const date=at=>new Date(Date.parse(at)+8*3600000).toISOString().slice(0,10);
const button=(action,label,id='',primary=false,arm='')=>`<button type="button" class="df-btn${primary?' primary':''}" data-adv="lab" data-action="${action}" data-key="${esc(id)}" data-arm="${arm}">${label}</button>`;
const tab=(key,title)=>`<button type="button" class="ad-link" data-adv="tab" data-key="${key}">${title} ${icon('arrow',14)}</button>`;
const active=s=>(s.experiments||[]).filter(e=>e.status==='active');
export function labInsight(s){
  const rows=active(s),e=rows.find(r=>r.winner)||rows[0];
  if(!e&&!s.experimentDraft)return '';
  return `<section class="df-card ad-card"><header class="ad-row"><h3>${e?.winner?'胜出开场可复测':'开场 A/B 实验'}</h3>${tab('experiments',e?'查看对照':'试试两种写法')}</header>
    <h4>${esc(e?.topic||s.experimentDraft.topic)}</h4><p>${esc(e?.reason||s.experimentDraft.hypothesis)}</p>
    ${e?.winner&&planDay(s)?`<div class="ad-actions">${button('plan','用 '+e.winner+' 组排'+planDay(s),e.id,true,'winner')}</div>`:''}</section>`;
}

function variants(e,day){
  return `<div class="lab-split">${groups.map(g=>`<section class="lab-variant lab-${g}">
    <div class="ad-row"><span class="lab-label"><i>${g}</i> ${e.winner===g?'72 小时领先':'开场文案'}</span>
    ${button('copy',icon('copy',14)+' 复制',e.id,false,g)}</div>
    <h3>${esc(e['hook'+g])}</h3>
    ${e.id&&e.status==='active'?`<div class="ad-row"><small>已分组 ${e['h72'][g].assigned} 条</small>${day?button('plan','用 '+g+' 排'+day,e.id,false,g):''}</div>`:''}
    </section>`).join('')}</div>`;
}
function windowResult(e,h){
  const row=e['h'+h],max=Math.max(row.A.perK||0,row.B.perK||0);
  return `<section class="lab-chart"><div class="ad-row"><h4>${h} 小时 · ${h===24?'早期信号':'主要指标'}</h4><small>每千播放吸粉</small></div>
    ${groups.map(g=>{
      const t=row[g],width=max&&t.perK!=null?Math.max(0,100*t.perK/max):0;
      return `<div class="lab-meter lab-${g}"><b>${g}</b><div><div class="lab-track"><i style="width:${width}%"></i></div>
        <small>${t.complete}/${t.assigned} 条有效 · 播放 ${num(t.plays)} · 吸粉 ${num(t.followers)}${t.manual?' · 补录 '+t.manual+' 条':''}</small></div>
        <strong>${num(t.perK)}</strong></div>`;
    }).join('')}<small>${esc(row.reason)}</small></section>`;
}
function experimentCard(e,day){
  const live=e.status==='active';
  return `<section class="df-card ad-card lab-card"><div class="ad-row">
    <small>${esc(date(e.createdAt))} 建立　/　${esc(e.series||'不限栏目')}</small><span class="ad-tag">${!live?'已归档':e.winner?'可复测':'收集样本中'}</span></div>
    <div><h3>${esc(e.topic)}</h3><p>${esc(e.hypothesis)}</p></div>
    ${variants(e,day)}<div class="lab-split">${windowResult(e,24)}${windowResult(e,72)}</div>
    <div class="lab-callout"><div><b>${!live?'归档时的结论':e.winner?'下轮用 '+e.winner+' 组复测':'下一条建议试 '+e.nextGroup+' 组'}</b><p>${esc(e.reason)}</p></div>
    ${live?`<div class="ad-actions">${!day?tab('plans','查看已有计划'):e.winner?button('plan','用胜出开场排'+day,e.id,true,'winner'):''}${button('group',icon('layers',15)+' 分组作品',e.id,!e.winner)}</div>`:''}</div>
    <div class="ad-row"><details class="lab-list"><summary>样本明细 · ${e.assignments.length} 条</summary>
    ${e.assignments.map(a=>`<p>${a.group} 组　${esc(a.title||a.workId)}　${esc(a.issue||'')}</p>`).join('')||'<p>同步作品后，按实际使用的开场分组。</p>'}</details>
    ${live?`<div class="ad-actions">${tab('reviews','补充复盘数据')}${button('archive','归档',e.id)}</div>`:''}</div></section>`;
}
export function labMarkup(s){
  const experiments=active(s),archive=(s.experiments||[]).filter(e=>e.status==='archived');
  const draft=s.experimentDraft;
  return `<section class="df-card ad-card lab-card">
    <div class="ad-row"><div><div class="lab-eyebrow">${icon('advisor',17)} 开场 A/B 实验　/　${experiments.length} 组进行中</div>
      <h2>哪一句更能让人关注？</h2></div>
      ${button('create',icon('plus',16)+(experiments.length?' 新建实验':' 编辑并创建实验'),'',true)}</div>
    ${experiments.length?'':`<div class="lab-intro"><small>根据今日决策拟定　·　尚未创建</small>
      <h4>${esc(draft.topic)}</h4><p>${esc(draft.hypothesis)}</p></div>${variants(draft)}`}
    <div class="lab-steps"><div><b>01　只换开场</b><p>选题、片长和时段尽量接近，分不同作品交替测试。</p></div>
      <div><b>02　按实分组</b><p>同步作品，按实际使用的文案分组，每组至少 3 条。</p></div>
      <div><b>03　看 72 小时吸粉</b><p>24 小时看趋势，72 小时看每千播放带来几个关注。</p></div></div>
    <details class="lab-list"><summary>怎么算胜出？</summary><p>两组需各有至少 3 条作品和 1,500 次播放，合计至少 10 人关注。所有已分组作品都要有该窗口的同期数据。领先至少 25% 且每千播放多吸粉至少 1 人，中位数方向一致，单篇播放占比不超过 60%，去掉任一篇仍须领先。若 24 小时已达标且方向相反，继续复测。不同作品的自然流量会受选题等因素影响，结果只用于安排复测。</p></details>
    </section>${experiments.map(e=>experimentCard(e,planDay(s))).join('')}
    ${archive.length?`<details class="lab-list"><summary>已归档 · ${archive.length} 组</summary>${archive.map(e=>experimentCard(e)).join('')}</details>`:''}`;
}

function missing(works){
  return works.flatMap(w=>[24,72].filter(h=>w['status'+h]!=='pending'&&w['h'+h]?.followers==null).map(h=>({w,h})));
}
export function reviewTemplate(works){
  return [['作品ID','标题','复盘窗口','采集时间','播放量','单篇吸粉','栏目'],
    ...missing(works).map(({w,h})=>['https://www.douyin.com/video/'+w.workId,w.title,h,'','','',w.series||''])];
}
export function importBar(s){
  const count=missing(s.works).length;
  return `<div class="lab-callout"><div><b>${count?count+' 个窗口可补充历史数据':'批量补录作品数据'}</b>
    <p>${s.lastImport?'上次 '+date(s.lastImport.at)+' 写入 '+s.lastImport.ready+' 行。':''}从创作者中心的原始记录补录，先校验再写入。</p></div>
    <div class="ad-actions">${button('template',icon('download',15)+' 下载模板')}${button('import','批量导入','',true)}</div></div>`;
}
const template=s=>csv(reviewTemplate(s.works),'豆蜂-复盘缺口-'+s.day+'.csv');
const previewRows=({summary,rows})=>`<div class="ad-row"><b>可导入 ${summary.ready}　跳过 ${summary.skip}　异常 ${summary.error}</b><small>共 ${summary.total} 行</small></div>
  <div class="lab-table"><table><thead><tr><th>行</th><th>作品</th><th>窗口</th><th>播放</th><th>吸粉</th><th>核对结果</th></tr></thead>
  <tbody>${rows.map(r=>`<tr class="lab-${r.status}"><td>${r.line}</td><td>${esc(r.title||r.workId||'—')}${r.series?`<small> · ${esc(r.series)}</small>`:''}</td>
    <td>${r.window?r.window+'h':r.status==='error'?'—':'累计'}</td><td>${num(r.plays)}</td><td>${num(r.followers)}</td>
    <td>${esc(r.reason)}</td></tr>`).join('')}</tbody></table></div>`;


function importDialog(s,post,save){
  const dlg=dialog('批量导入复盘数据',`<form class="df ad-modal lab-form">
    <div class="ad-row"><b>1　粘贴表格或选择文件</b>${button('template',icon('download',14)+' 下载缺口模板')}</div>
    <p>只接收当前账号已同步作品。填写同次记录的累计播放和单篇吸粉，两列都留空会跳过。只有真实的 24 / 72 小时历史快照才能省略采集时间。其他记录请填北京时间，窗口外只更新最新累计数据。</p>
    <label>CSV / TSV 文件 · 最多 1 MiB，1,000 行<input type="file" accept=".csv,.tsv,.txt" name="source"></label>
    <textarea name="sheet" rows="5" required aria-label="粘贴含表头的数据" placeholder="从 Excel 复制完整表格，包含作品ID、复盘窗口或采集时间、播放量、单篇吸粉等表头。"></textarea>
    <div class="ad-row"><b>2　核对数据</b><button type="button" class="df-btn" data-preview>预览并校验</button></div>
    <div data-results></div><div role="status" aria-live="polite"></div>
    <button type="submit" class="df-btn primary" disabled>确认导入</button>
  </form>`,{wide:true,guard:true});
  const form=dlg.querySelector('form'),{sheet,source}=form.elements,preview=dlg.querySelector('[data-preview]');
  const submit=dlg.querySelector('[type=submit]'),results=dlg.querySelector('[data-results]'),status=dlg.querySelector('[role=status]');
  let generation=0,checked;
  function invalidate(){
    checked=null;submit.disabled=true;preview.disabled=false;results.replaceChildren();status.textContent='';
    return ++generation;
  }
  dlg.querySelector('[data-action=template]').onclick=()=>template(s);
  sheet.oninput=()=>{invalidate();source.value='';};
  source.onchange=async()=>{
    const file=source.files[0],id=invalidate();
    if(!file)return;
    sheet.value='';preview.disabled=true;
    try{
      if(file.size>1024*1024)throw Error('文件超过 1 MiB，请拆分后导入。');
      const bytes=await file.arrayBuffer();
      if(generation!==id)return;
      for(const encoding of ['utf-8','gb18030']){
        try{sheet.value=new TextDecoder(encoding,{fatal:true}).decode(bytes);return;}catch{}
      }
      throw Error('无法识别编码，请导出 UTF-8 或 GB18030 文件。');
    }catch(e){if(generation===id)status.textContent=e.message;}
    finally{if(generation===id)preview.disabled=false;}
  };
  preview.onclick=async()=>{
    if(!sheet.reportValidity())return;
    const id=invalidate(),text=sheet.value;
    preview.disabled=true;status.textContent='正在本机核对作品、时间和历史记录…';
    try{
      const {preview:batch}=await post(s,{action:'previewCreator',text});
      if(id!==generation||!dlg.open)return;
      results.innerHTML=previewRows(batch);
      if(batch.summary.error)status.textContent='请修正异常行后重新预览，整批尚未写入。';
      else if(!batch.summary.ready)status.textContent='没有需要新增的数据。';
      else{
        checked={action:'importCreator',text,digest:batch.digest};
        status.textContent='只写入可导入行。完整窗口一经确认不能重复覆盖。';
        submit.disabled=false;
      }
      results.scrollIntoView({block:'nearest'});
    }catch(e){if(generation===id)status.textContent=e.message;}
    finally{if(generation===id)preview.disabled=false;}
  };
  form.onsubmit=async event=>{
    event.preventDefault();event.stopPropagation();
    if(!checked||checked.text!==sheet.value||submit.disabled)return;
    sheet.readOnly=preview.disabled=source.disabled=true;
    try{await save(checked,dlg);}
    finally{sheet.readOnly=preview.disabled=source.disabled=false;}
  };
}

function edit(title,body,build,save,label='保存'){
  const dlg=dialog(title,`<form class="df ad-modal lab-form">${body}<p role="status"></p>
    <button class="df-btn primary" type="submit">${label}</button></form>`,{wide:true,guard:true});
  dlg.querySelector('form').onsubmit=event=>{
    event.preventDefault();event.stopPropagation();
    void save({action:'experiment',change:build(new FormData(event.target))},dlg);
  };
  return dlg;
}
function create(d,save){
  const field=(name,title,max,required=true)=>`<label>${title}<input type="text" name="${name}" maxlength="${max}" value="${esc(d[name])}" ${required?'required':''}></label>`;
  edit('设计开场实验',`<p>已按今天的优先事项起草。可以改成其他题材。创建实验只保存两组文案，不会投稿或改动已有成片。</p>
    <div class="lab-split">${field('topic','选题',80)}${field('series','限定栏目 · 可留空',32,false)}</div>
    ${field('hookA','A 组开场',96)}${field('hookB','B 组开场',96)}
    <label>这次要验证什么<textarea name="hypothesis" maxlength="160" rows="3" required>${esc(d.hypothesis)}</textarea></label>`,
    form=>({op:'create',...Object.fromEntries(form)}),save,'创建实验');
}
function groupDialog(s,e,save){
  const used=new Set(active(s).filter(x=>x.id!==e.id).flatMap(x=>x.assignments.map(a=>a.workId)));
  const assigned=new Map(e.assignments.map(a=>[a.workId,a]));
  const candidates=s.works.filter(w=>!assigned.has(w.workId)&&!used.has(w.workId)&&(!e.series||e.series===w.series));
  const items=[...e.assignments,...candidates];
  const rows=items.map(w=>`<label class="lab-group"><span>${esc(w.title||w.workId)}<small>${esc(w.issue||((w.publishedAt?date(w.publishedAt)+' · ':'')+w.workId))}</small></span>
    <select name="${esc(w.workId)}"><option value="">不参与</option>${groups.map(g=>`<option value="${g}" ${assigned.get(w.workId)?.group===g?'selected':''}>${g} 组</option>`).join('')}</select></label>`);
  const dlg=edit('按实际开场分组',`<p>A　${esc(e.hookA)}<br>B　${esc(e.hookB)}</p>
    <p>${e.series?'仅限「'+esc(e.series)+'」。':''}同一作品只能参加一个进行中的实验。每组最多 30 条。移出分组会保留作品复盘数据。</p>
    ${rows.length?`<input type="search" placeholder="按标题或作品 ID 查找" aria-label="查找作品"><div class="lab-assign">${rows.join('')}</div><b data-count></b>`:
    '<p>还没有符合条件的作品。请先同步本人作品，并在复盘页核对栏目标签。</p>'}`,
    form=>({op:'group',id:e.id,assignments:[...form].filter(([,group])=>group).map(([workId,group])=>({workId,group}))}),save,'保存分组');
  if(!items.length){dlg.querySelector('[type=submit]').disabled=true;return;}
  const search=dlg.querySelector('[type=search]'),list=[...dlg.querySelectorAll('.lab-group')];
  search.oninput=()=>list.forEach((node,i)=>{node.hidden=![items[i].title,items[i].workId].join(' ').toLowerCase().includes(search.value.trim().toLowerCase());});
  const counts=()=>{dlg.querySelector('[data-count]').textContent=groups.map(g=>g+' 组 '+list.filter(n=>n.querySelector('select').value===g).length+' 条').join('　/　');};
  dlg.addEventListener('change',counts);counts();
}
export function handleLab(s,{action,key:id,arm},save,post,notify){
  const e=id?s.experiments.find(x=>x.id===id):s.experimentDraft;
  switch(action){
    case 'report':return download(growthReport(s),'豆蜂-涨粉周报-'+s.day+'.html','text/html;charset=utf-8');
    case 'template':return template(s);
    case 'import':return importDialog(s,post,save);
    case 'create':return create(s.experimentDraft,save);
    case 'group':return groupDialog(s,e,save);
    case 'copy':{
      const value=e['hook'+arm];
      const fallback=()=>dialog('复制开场',`<p>${esc(value)}</p>`);
      if(!navigator.clipboard)return fallback();
      return navigator.clipboard.writeText(value).then(()=>notify('开场已复制'),fallback);
    }
    case 'plan':return save({action:'plan',experimentId:id,arm,text:'安排'+planDay(s)+'的内容'});
    case 'archive':if(confirm('归档实验并冻结当前结果？已创建的计划会保留。'))return save({action:'experiment',change:{op:'archive',id}});
  }
}
