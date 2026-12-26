import { dialog, dateTime, download, esc, request } from './workspace-ui.js';
import { collectionLabels } from '../workbuddy/connector/lib/workspace-actions.mjs';
import { checkedImport, formatWorkspaceSize, workspaceBytes, readBackupFile } from '../shared/workspace-backup.mjs';

const endpoint='/api/state/repair';
const kinds={previous:'上次保存前 · .bak',auto:'自动快照',manual:'手动备份',restore:'恢复前快照'};
const isHash=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const headers={'X-Doufeng-Repair':'1'};
const summary=state=>Object.entries({...collectionLabels,trash:'回收站'}).map(([key,title])=>
  '<div><dt>'+title+'</dt><dd>'+state[key].length+'</dd></div>').join('');

export function reviewRepair({browserCopy,dirty,onRestore}) {
  let working=false,sequence=0,overview,choice;
  const modal=dialog('检查工作区备份',
    '<div class="workspace-repair"><p class="repair-intro" role="status">正在核对原文件与可用备份…</p>'+
    '<div data-repair-options hidden><label for="repair-sources">选择要预览的副本</label>'+
    '<select id="repair-sources"></select><div class="repair-actions">'+
    (browserCopy ? '<button type="button" class="button button-light" data-repair-browser>预览本页副本</button>' : '')+
    '<button type="button" class="button button-light" data-repair-file>选择备份 JSON</button>'+
    '<input id="repair-file" type="file" accept=".json,application/json" hidden></div></div>'+
    '<div data-repair-preview></div>'+
    '<footer><p class="form-error" role="alert"></p><div data-repair-agree></div>'+
    '<button type="button" class="button button-light" data-repair-export disabled>导出这份副本</button>'+
    '<button type="button" class="button button-green" data-repair-restore disabled>确认恢复工作区</button></footer></div>',
    {wide:true,guard:()=>!working});
  modal.classList.add('repair-modal');
  const find=selector=>modal.querySelector(selector);
  const controller=new AbortController();
  const options=find('[data-repair-options]'),source=find('#repair-sources'),file=find('#repair-file');
  const intro=find('.repair-intro'), preview=find('[data-repair-preview]'), error=find('[role=alert]');
  const save=find('[data-repair-export]'), restore=find('[data-repair-restore]'), close=find('[data-dialog-close]');
  const agreement=find('[data-repair-agree]');
  modal.addEventListener('close',()=>controller.abort(),{once:true});

  async function read(path,extra) {
    const data=await request(path,{headers:{...headers,...extra},cache:'no-store',mode:'same-origin',
      signal:AbortSignal.any([controller.signal,AbortSignal.timeout(30000)])});
    if (data?.ok!==true) throw new Error('无法读取备份。请重启本地服务后重试。');
    return data;
  }
  function clear() {
    preview.replaceChildren(); agreement.replaceChildren(); choice=null; error.textContent='';
    save.disabled=restore.disabled=true;
    return ++sequence;
  }
  async function inspect(label,load) {
    const id=clear();
    if (!load) return;
    preview.textContent='正在读取副本…';
    try {
      const result=await load();
      if (id!==sequence || !modal.open) return;
      const state=checkedImport(structuredClone(result.state));
      choice={id:result.id,state,backupRevision:result.backupRevision};
      const size=formatWorkspaceSize(workspaceBytes(state));
      preview.innerHTML='<section class="repair-card"><small>'+esc(label)+'</small>'+
        '<h3>'+esc(state.account || '未命名工作区')+'<span>'+size+'</span></h3>'+
        '<dl>'+summary(state)+'</dl></section>'+
        '<p class="repair-help">恢复只替换工作区数据。损坏的原文件会单独留档，素材、发布队列和平台回执保持原样。恢复后请核对最新投稿记录。</p>'+
        (dirty ? '<p class="repair-help">本页还有未同步内容。若与选中版本不同，会在恢复前保留副本。</p>' : '');
      agreement.innerHTML='<label class="repair-confirm"><input type="checkbox" data-repair-confirm>已核对账号和条目，使用这份副本恢复</label>';
      agreement.inert=preview.inert=false;
      save.disabled=false;
      const confirm=find('[data-repair-confirm]');
      confirm.onchange=()=>{restore.disabled=!confirm.checked || working;};
    } catch(cause) {
      if (id!==sequence || !modal.open) return;
      preview.replaceChildren();
      error.textContent=cause.message;
    }
  }
  function inspectSource() {
    const id=source.value;
    if (!id) { clear(); return; }
    void inspect(source.selectedOptions[0].textContent,async()=>{
      const data=await read(endpoint+'?id='+encodeURIComponent(id),{'If-Match':overview.revision,'X-Doufeng-Stamp':overview.stamp});
      if (!isHash(data.backupRevision)) throw new Error('无法核对副本版本。');
      return {id,state:data.state,backupRevision:data.backupRevision};
    });
  }
  source.onchange=inspectSource;
  const local=find('[data-repair-browser]');
  if (local) local.onclick=()=>{
    source.value='';
    void inspect(dirty?'本页未同步副本':'本页浏览器副本',()=>({id:'local',state:browserCopy}));
  };
  find('[data-repair-file]').onclick=()=>file.click();
  file.onchange=()=>{
    const selected=file.files[0];
    if (!selected) return;
    file.value='';source.value='';
    void inspect(selected.name,async()=>{
      return {id:'local',state:await readBackupFile(selected)};
    });
  };
  save.onclick=()=>{ if (choice && !working) download(choice.state,'doufeng-preview-'+Date.now()+'.json'); };

  restore.onclick=async()=>{
    if (!choice || working || restore.disabled || !find('[data-repair-confirm]')?.checked) return;
    working=true;
    options.inert=preview.inert=agreement.inert=true;
    save.disabled=restore.disabled=close.disabled=true;
    error.textContent='';
    restore.textContent='正在留档并恢复…';
    const {id,state,backupRevision}=choice;
    const input={id,stamp:overview.stamp,confirmed:true,...(id==='local' ? {state} : {backupRevision})};
    try {
      await onRestore(state,()=>request(endpoint,{method:'POST',mode:'same-origin',redirect:'error',
        headers:{...headers,'If-Match':overview.revision},body:JSON.stringify(input),signal:AbortSignal.timeout(30000)}));
      modal.close();
    } catch (cause) {
      error.textContent=cause.message;
      // Keep the preview downloadable. A new confirmation always requires
      // a fresh inspection, even after an ambiguous network response.
      options.inert=false;
      source.value='';
      agreement.replaceChildren();
      save.disabled=close.disabled=false;
      restore.textContent='确认恢复工作区';
      working=false;
    }
  };
  void (async()=>{
    try {
      overview=await read(endpoint);
      if (!isHash(overview.revision) || !isHash(overview.stamp) || !Array.isArray(overview.candidates))
        throw new Error('原文件版本未确认，请检查本机服务。');
      const valid=overview.candidates.filter(row=>row.available);
      const unavailable=overview.candidates.length-valid.length;
      intro.textContent='原文件 · '+formatWorkspaceSize(overview.bytes)+' · '+dateTime(overview.modifiedAt)+
        '。找到 '+valid.length+' 份可预览的本机备份。'+(unavailable ? '已跳过 '+unavailable+' 份缺失或异常副本。' : '')+
        (overview.issue || '');
      source.add(new Option(valid.length ? '请选择一份备份' : '没有可用的本机备份',''));
      for (const row of valid) {
        const label=[kinds[row.kind] || '备份',dateTime(row.createdAt),row.kind!=='previous' && row.label].filter(Boolean).join(' · ');
        source.add(new Option(label,row.id));
      }
      options.hidden=false;
      source.disabled=!valid.length;
      if (valid.length) {
        source.value=valid[0].id;
        inspectSource();
      }
    } catch(cause) {
      intro.textContent='未更改原文件。';
      error.textContent=cause.message;
    }
  })();
  return modal;
}
