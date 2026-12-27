import { compareMotion, download } from './motion-io.js';
import { storedZip } from '../shared/stored-zip.mjs';
import { dialog } from './workspace-ui.js';

const time=us=>String(Math.round(us)/1e6)+' 秒';
const labels={start:'开头',last:'原动作末帧','source-peak':'原片变化较大','result-peak':'结果变化较大',extra:'时长差异'};
const title=(row,beats)=>{
  const caption=row.beat!=null ? beats[row.beat].note || '动作标记' :
    row.reasons.map(reason=>labels[reason]).filter(Boolean).join(' · ');
  const review=row.review?.length?'返工记录 · '+row.review.join('、'):'';
  return [caption,review].filter(Boolean).join(' · ') || '等时取样';
};
const name=(key,frame)=>key+'-'+String(frame).padStart(5,'0')+'.png';
const columns=report=>report.previous ? [['source','原片'],['previous','上一版'],['result','当前版']] :
  [['source','原片'],['result','结果']];

export function comparisonZip(report,beats) {
  const entries=[];
  const {ok,source,result,previous,...summary}=report;
  const {images:left,...a}=source,{images:right,...b}=result;
  const {images:before,...c}=previous || {};
  const pairs=summary.rows.map(row=>({...row,label:title(row,beats)}));
  const record={unit:'microseconds',frameBase:0,source:a,result:b,...(previous?{previous:c}:{}),requestedEndUs:summary.requestedEndUs,rows:pairs};
  const utf8=new TextEncoder();
  entries.push(['comparison.json',utf8.encode(JSON.stringify(record,null,2))]);
  const lines=[(previous?'原片、上一版与当前版':'原动作与本镜')+'对照（从各自入点起算，帧号从 0 开始）','仅供人工核对方向、时机、身体与遮挡。',''];
  for(const row of pairs) {
    lines.push('片内 '+time(row.offsetUs)+' · '+row.label,
      ...columns(report).map(([key,label])=>label+' '+(row[key]?
        name(key,row[key].frame)+'  '+time(row[key].us):'无画面')),'');
  }
  entries.push(['对照表.txt',utf8.encode('\uFEFF'+lines.join('\r\n'))]);
  for(const [key,images] of [['source',left],['result',right],['previous',before]]) {
    if (!images) continue;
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

// All rows share a time scale but each has its own peak. Absolute pixel
// differences cannot be compared reliably across different subjects or fps.
export function activityProfile(track,total) {
  const values=track.activity;
  if (!Array.isArray(values) || values.length!==48 || values.some(x=>!Number.isSafeInteger(x)||x<0) ||
    !Number.isSafeInteger(total) || !Number.isSafeInteger(track.durationUs) ||
    track.durationUs<=0 || total<track.durationUs) return null;
  const peak=Math.max(...values),coverage=track.durationUs/total;
  return {coverage,heights:values.map(value=>peak ? Math.sqrt(value/peak) : 0)};
}

function activityChart(report) {
  const {source,result,previous}=report;
  const total=Math.max(source.durationUs,result.durationUs,previous?.durationUs || 0);
  const box=node('div');
  box.className='audit-activity';
  for (const [key,label] of columns(report)) {
    const track=report[key];
    const profile=activityProfile(track,total);
    if(!profile) return null;
    const line=node('div'),chart=node('div');
    line.dataset.activity=key;
    chart.setAttribute('aria-hidden','true');
    chart.style.setProperty('--extent',profile.coverage*100+'%');
    for(const height of profile.heights) {
      const bar=node('i');
      bar.style.height=(height*100).toFixed(2)+'%';
      chart.append(bar);
    }
    line.append(node('b',label),chart,node('span',time(track.durationUs)));
    box.append(line);
  }
  box.append(node('p','各行从入点同时起算，灰色表示已结束。柱高表示各自的画面变化，镜头移动和闪光也会产生峰值。'));
  return box;
}

// Compare on a shared viewport. Keep the scale and centre when switching
// tracks, including on a phone. Changing the sample does not seek the video.
function inspectFrame({row,key,report,beats,signal,locate,stop}) {
  if(signal.aborted) return;
  stop?.();
  const tracks=columns(report), rows=report.rows;
  let position=rows.indexOf(row),selected=tracks.findIndex(([k])=>k===key),zoom=1;
  const modal=dialog('对照画面',`<div class="audit-frame">
    <nav aria-label="切换画面来源"></nav>
    <div data-view><img alt="" draggable="false"><span hidden>本段已结束，没有对应画面</span></div>
    <output aria-live="polite"></output>
    <div data-controls>
      <button type="button" data-back-sample>上一组</button>
      <button type="button" data-forward-sample>下一组</button>
      <button type="button" data-zoom aria-pressed="false">放大 2 倍</button>
      <button type="button" data-play-sample>回到视频</button>
    </div>
    <small>左右键切换来源，上下键切换取样。放大后可拖动画面。预览图长边 384 像素。</small>
  </div>`,{wide:true});
  modal.classList.add('audit-magnifier');
  modal.setAttribute('aria-label','对照画面');
  const $=selector=>modal.querySelector(selector);
  const area=$('[data-view]'),image=$('img'),missing=$('[data-view] span');
  const prev=$('[data-back-sample]'),next=$('[data-forward-sample]'),play=$('[data-play-sample]'),scale=$('[data-zoom]');
  const buttons=tracks.map(([,label],i)=>{
    const button=node('button',label);
    button.type='button';
    button.onclick=()=>{selected=i;render();};
    $('nav').append(button);
    return button;
  });
  let x=0,y=0,drag;
  const clamp=v=>Math.max(-.5,Math.min(.5,v));
  function transform(){
    image.style.transform='translate('+x*100+'%,'+y*100+'%) scale('+zoom+')';
  }
  function render(){
    const sample=rows[position],[name,label]=tracks[selected],side=sample[name];
    for(const [i,button] of buttons.entries()) button.setAttribute('aria-pressed',String(i===selected));
    prev.disabled=position===0;next.disabled=position===rows.length-1;
    play.disabled=!locate || !sample.source || !sample.result;
    image.hidden=!side;missing.hidden=!!side;
    if(side) {
      image.src='data:image/png;base64,'+report[name].images[side.frame];
      image.alt=label+' · 第 '+(side.frame+1)+' 帧';
    } else image.removeAttribute('src');
    $('output').textContent=(position+1)+' / '+rows.length+' · 片内 '+time(sample.offsetUs)+' · '+
      title(sample,beats)+' · '+label+(side?' '+time(side.us):'无画面');
    transform();
  }
  prev.onclick=()=>{position--;render();};
  next.onclick=()=>{position++;render();};
  scale.onclick=()=>{
    zoom=zoom===1?2:1;x=y=0;drag=null;
    scale.textContent=zoom===1?'放大 2 倍':'恢复大小';
    scale.setAttribute('aria-pressed',String(zoom===2));
    area.classList.toggle('zoomed',zoom===2);
    transform();
  };
  area.onpointerdown=e=>{
    if(zoom!==2 || image.hidden || !e.isPrimary || e.button!==0) return;
    drag={id:e.pointerId,px:e.clientX,py:e.clientY,x,y};
    area.setPointerCapture(e.pointerId);
  };
  area.onpointermove=e=>{
    if(e.pointerId!==drag?.id) return;
    x=clamp(drag.x+(e.clientX-drag.px)/area.clientWidth);
    y=clamp(drag.y+(e.clientY-drag.py)/area.clientHeight);transform();
  };
  area.onlostpointercapture=()=>{drag=null;};
  play.onclick=()=>{modal.close();locate(rows[position].offsetUs);};
  modal.addEventListener('keydown',event=>{
    if(event.altKey || event.ctrlKey || event.metaKey) return;
    if(event.key==='ArrowLeft') selected=(selected+tracks.length-1)%tracks.length;
    else if(event.key==='ArrowRight') selected=(selected+1)%tracks.length;
    else if(event.key==='ArrowDown') position=Math.min(rows.length-1,position+1);
    else if(event.key==='ArrowUp') position=Math.max(0,position-1);
    else return;
    event.preventDefault();render();buttons[selected].focus({preventScroll:true});
  });
  const close=()=>modal.close();
  signal.addEventListener('abort',close,{once:true});
  modal.addEventListener('close',()=>signal.removeEventListener('abort',close),{once:true});
  render();
  buttons[selected].focus();
}

function view(row,report,beats,locate,inspect) {
  const block=node('section');
  if (row.review) block.dataset.recheck='';
  const header=node('h4',time(row.offsetUs)+' · '+title(row,beats));
  if (row.source && row.result && locate) {
    const jump=node('button','按入点回看');
    jump.type='button';jump.className='text-link';
    jump.title='恢复按分镜入点对齐，定位到这组画面';
    jump.setAttribute('aria-label','按入点回看 '+header.textContent);
    jump.addEventListener('click',()=>locate(row.offsetUs));
    header.append(jump);
  }
  block.append(header);
  for(const [key,label] of columns(report)) {
    const side=row[key],figure=node('figure');
    if(side) {
      const image=node('img'),button=node('button');
      image.alt=label+' · 第 '+(side.frame+1)+' 帧';
      image.src='data:image/png;base64,'+report[key].images[side.frame];
      button.type='button';button.dataset.magnify=key;
      button.setAttribute('aria-label','放大查看'+image.alt);
      button.onclick=()=>inspect(row,key);
      button.append(image);
      figure.append(button,node('figcaption',label+' '+time(side.us)));
    } else {
      figure.className='missing';
      figure.append(node('strong','无对应画面'),node('figcaption',label+'已结束'));
    }
    block.append(figure);
  }
  return block;
}

export async function showAudit(panel,{source,result,shot,index,signal,locate,archive,prior,stop}) {
  const report=await compareMotion(source,result,shot.motion,shot.cut,signal,archive,prior);
  signal.throwIfAborted();
  const {rows,source:left,result:right}=report;
  const beats=shot.motion.beats;
  const delta=right.durationUs-left.durationUs;
  const summary=node('p',rows.length+' 组画面 · '+(prior?'当前版与原片':'')+
    (Math.abs(delta)<=1000?'时长相符':('本镜'+(delta>0?'多':'少')+' '+time(Math.abs(delta))))+
    (left.estimatedEnd||right.estimatedEnd?' · 末帧时长含估算':'')+
    (right.to<report.requestedEndUs?' · 选段超出可解码画面':''));
  const details=node('p','从原片 '+time(left.from)+(prior?'、上一版 '+time(report.previous.from)+' 和当前版 ':archive?' 和成片 ':' 和本镜 ')+time(right.from)+' 开始。按分镜入点取帧，忽略临时对齐点。请人工核对姿势、方向与节奏。');
  const marks=prior?.previous.marks[index] || [];
  if(marks.length) details.append(' 已包含'+(marks.length>6?'前 6':marks.length)+' 处返工记录，按原参考时间定位。');
  const pairs=node('div');pairs.className='motion-audit-pairs';
  if(prior) pairs.classList.add('three');
  const inspect=(row,key)=>inspectFrame({row,key,report,beats,signal,locate,stop});
  for(const row of [...rows].sort((a,b)=>Number(!!b.review)-Number(!!a.review)))
    pairs.append(view(row,report,beats,locate,inspect));
  const save=node('button','下载对照图与时间表');
  save.type='button';save.className='button button-light';save.dataset.auditSave='';
  save.addEventListener('click',()=>{
    try { download(comparisonZip(report,beats),(index===-1?'完整成片':(archive?'成片-':'')+'镜头-'+(index+1))+'-'+result.sha256.slice(0,8)+(prior?'-含上一版':'')+'-动作对照.zip'); }
    catch { details.textContent='对照图打包失败，请检查浏览器可用内存并重试。'; }
  });
  const chart=activityChart(report);
  panel.replaceChildren(summary,details,...(chart?[chart]:[]),save,pairs);
}
