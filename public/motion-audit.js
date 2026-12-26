import { compareMotion, download } from './motion-io.js';
import { storedZip } from '../shared/stored-zip.mjs';

const time=us=>String(Math.round(us)/1e6)+' 秒';
const labels={start:'开头',last:'原动作末帧','source-peak':'原片变化较大','result-peak':'结果变化较大',extra:'时长差异'};
const title=(row,beats)=>row.beat!=null ? beats[row.beat].note || '动作标记' :
  row.reasons.map(reason=>labels[reason]).filter(Boolean).join(' · ') || '等时取样';
const name=(key,frame)=>key+'-'+String(frame).padStart(5,'0')+'.png';

export function comparisonZip(report,beats) {
  const entries=[];
  const {ok,source,result,...summary}=report;
  const {images:left,...a}=source,{images:right,...b}=result;
  const pairs=summary.rows.map(row=>({...row,label:title(row,beats)}));
  const record={unit:'microseconds',frameBase:0,source:a,result:b,requestedEndUs:summary.requestedEndUs,rows:pairs};
  const utf8=new TextEncoder();
  entries.push(['comparison.json',utf8.encode(JSON.stringify(record,null,2))]);
  const lines=['原动作与本镜对照（从各自入点起算，帧号从 0 开始）','仅供人工核对方向、时机、身体与遮挡。',''];
  for(const row of pairs) {
    lines.push('片内 '+time(row.offsetUs)+' · '+row.label,
      ...['source','result'].map((key,i)=>(i?'结果 ':'原片 ')+(row[key]?
        name(key,row[key].frame)+'  '+time(row[key].us):'无画面')),'');
  }
  entries.push(['对照表.txt',utf8.encode('\uFEFF'+lines.join('\r\n'))]);
  for(const [key,images] of [['source',left],['result',right]]) {
    for(const [frame,image] of Object.entries(images))
      entries.push([name(key,frame),Uint8Array.from(atob(image),c=>c.charCodeAt(0))]);
  }
  return new Blob(storedZip(entries).parts,{type:'application/zip'});
}

function node(tag,content) {
  const el=document.createElement(tag);
  if(content!==undefined) el.textContent=content;
  return el;
}

function view(row,report,beats) {
  const block=node('section');
  const header=node('h4',time(row.offsetUs)+' · '+title(row,beats));
  block.append(header);
  for(const [key,label] of [['source','原片'],['result','结果']]) {
    const side=row[key],figure=node('figure');
    if(side) {
      const image=node('img');
      image.alt=label+' · 第 '+(side.frame+1)+' 帧';
      image.src='data:image/png;base64,'+report[key].images[side.frame];
      figure.append(image,node('figcaption',label+' '+time(side.us)));
    } else {
      figure.className='missing';
      figure.append(node('strong','无对应画面'),node('figcaption',label+'已结束'));
    }
    block.append(figure);
  }
  return block;
}

export async function showAudit(panel,{source,result,shot,index,signal}) {
  const report=await compareMotion(source,result,shot.motion,shot.cut,signal);
  signal.throwIfAborted();
  const {rows,source:left,result:right}=report;
  const beats=shot.motion.beats;
  const delta=right.durationUs-left.durationUs;
  const summary=node('p',rows.length+' 组画面 · '+
    (Math.abs(delta)<1000?'时长相符':('本镜'+(delta>0?'多':'少')+' '+time(Math.abs(delta))))+
    (left.estimatedEnd||right.estimatedEnd?' · 末帧时长含估算':'')+
    (right.to<report.requestedEndUs?' · 选段超出可解码画面':''));
  const details=node('p','从原片 '+time(left.from)+' 和本镜 '+time(right.from)+' 开始。按分镜入点取帧，忽略临时对齐点。请人工核对姿势、方向与节奏。');
  const pairs=node('div');pairs.className='motion-audit-pairs';
  for(const row of rows) pairs.append(view(row,report,beats));
  const save=node('button','下载对照图与时间表');
  save.type='button';save.className='button button-light';save.dataset.auditSave='';
  save.addEventListener('click',()=>{
    try { download(comparisonZip(report,beats),'镜头-'+(index+1)+'-'+result.sha256.slice(0,8)+'-动作对照.zip'); }
    catch { details.textContent='对照图打包失败，请检查浏览器可用内存并重试。'; }
  });
  panel.replaceChildren(summary,details,save,pairs);
}
