import { scanFilm } from './motion-io.js';
import { checkScan } from './motion-timeline.js';
import { activity, normalized } from './motion-offset.js';

const seconds=(frame,rate)=>Number((frame/rate).toFixed(3))+' 秒';

// A well-correlated beginning and end can mask a held pose in the middle.
// Require several distinct instants of source motion well inside a quiet
// run. Neither a flash nor a few duplicated cadence-conversion frames qualify.
export function heldIntervals(a,b,rate,lag=0) {
  const length=Math.min(a.length,b.length);
  const margin=Math.ceil(.1*rate), minimum=Math.ceil(.6*rate);
  const intervals=[];
  let from=margin;
  for(let i=margin;i<=length-margin;i++) {
    if(i<length-margin && b[i]<.85) continue;
    if(i-from>=minimum) {
      let first=-1,last=-1,count=0,peak=0,frame=0;
      for(let j=from+margin;j<i-margin;j++) {
        const k=j-lag;
        if(k<margin || k>=length-margin || a[k]<1.5) continue;
        if(first<0) first=j;
        last=j;
        count++;
        if(a[k]>peak) {peak=a[k];frame=j;}
      }
      if(count>=Math.max(3,Math.ceil(.1*rate)) && last-first>=.2*rate)
        intervals.push({from,to:i,frame});
    }
    from=i+1;
  }
  return intervals;
}

// Compare the timing of changes, never the subject or identity. Lag is
// positive when a change in the finished movie occurs later than in the
// reference. For every candidate use exactly the same frames of the source.
export function rhythmCue(a,b,rate) {
  const length=Math.min(a.length,b.length);
  const margin=Math.max(2,Math.round(rate*.08));
  const radius=Math.min(Math.floor(rate*.65),Math.floor(length*.22));
  const start=margin+radius, end=length-start;
  const strongest=values=>{
    let peak=0,at=0;
    for (let i=margin;i<length-margin;i++) {
      if (values[i]>peak) {peak=values[i];at=i;}
    }
    return {peak,at};
  };
  const left=strongest(a), right=strongest(b);
  const result=(kind,label,frame=left.at || right.at)=>({kind,label,frame});
  if (length<rate || end-start<15) return result('short','片段较短，请核对首尾');
  if (left.peak<1 && right.peak<1) return result('quiet','两边画面变化都很少',Math.floor(length/2));
  if (right.peak<1) return result('still','原片有变化，成片几乎静止');
  if (left.peak<1) return result('extra','原片几乎静止，成片有变化',right.at);
  const scores=[];
  for (let lag=-radius;lag<=radius;lag++) scores.push({lag,score:normalized(a,b,lag,start,end)});
  scores.sort((x,y)=>y.score-x.score || Math.abs(x.lag)-Math.abs(y.lag));
  const {lag,score}=scores[0];
  const near=Math.max(1,Math.round(rate*.05));
  let support=0;
  for (let part=0;part<3;part++) {
    const edge=i=>start+Math.round((end-start)*i/3);
    if (normalized(a,b,lag,edge(part),edge(part+1))>=.5) support++;
  }
  // Locate an actual high-contrast discrepancy for manual review even
  // when the signals are too ambiguous to name a lead or delay.
  let at=left.at, largest=0;
  for (let i=margin;i<length-margin;i++) {
    const gap=Math.abs(a[i]/left.peak-b[i]/right.peak);
    if (gap>largest) {largest=gap;at=i;}
  }
  if (score<.62) return result('different','没找到稳定的共同变化，请核对节奏',at);
  if (support<2 || scores.slice(1).some(other=>score-other.score<(Math.abs(other.lag-lag)>near ? .1 : .015)))
    return result('ambiguous','变化较集中或重复，无法估算偏移',at);
  const late=lag>0;
  const cue=result(Math.abs(lag)>1?'offset':'close',Math.abs(lag)>1?
    '成片的画面变化可能'+(late?'晚':'早')+'约 '+seconds(Math.abs(lag),rate):'共同变化相差约 1 帧以内',
    Math.abs(lag)>1 ? at : left.at);
  if (cue.kind==='offset') {
    // Compare near a strong shared change, not the largest mismatch. The
    // latter may be at a boundary where the other track has no such frame.
    let best=0;
    for (let i=start;i<end;i++) {
      const strength=Math.min(a[i]/left.peak,b[i+lag]/right.peak);
      if (strength>best) { best=strength;cue.pair=[i,i+lag]; }
    }
    if (best<.25) delete cue.pair;
  }
  return {...cue,lag};
}

export function filmRhythm(film,report) {
  const {original,movie}=report, rate=film.rate;
  const a=checkScan(film.original,original), b=checkScan(film.file,movie);
  const fail=()=>{throw new Error('本次帧时间与切点不符，请重新核对原片和成片。');};
  if ((film.original.videoStartUs||0)!==(original.videoStartUs||0) || a.differences.length!==film.original.frames ||
      a.timesUs.at(-1)!==film.original.durationUs || movie.videoStartUs || b.differences.length!==film.segments.at(-1).cut.endFrame ||
      b.timesUs.some((t,i)=>Math.abs(t-Math.round(i*1000000/rate))>1)) fail();
  return film.segments.map(({motion,cut,index})=>{
    if (a.timesUs[motion.startFrame]!==motion.startUs || a.timesUs[motion.endFrame]!==motion.endUs) fail();
    const count=Math.round((motion.endUs-motion.startUs)*rate/1e6);
    const frames=cut.endFrame-cut.startFrame;
    const left=activity(a,motion.startUs,motion.endUs,count,rate);
    const right=activity(b,b.timesUs[cut.startFrame],b.timesUs[cut.endFrame],frames,rate);
    const cue=rhythmCue(left,right,rate);
    const delta=frames-count;
    const holds=['still','quiet','extra','short'].includes(cue.kind)?[]:heldIntervals(left,right,rate,cue.lag);
    return {...cue,index,delta,holds,offset:cue.frame/rate,
      label:cue.label+(delta?' · 成片'+(delta>0?'多':'少')+Math.abs(delta)+' 帧':'')};
  });
}

// No verdict or change of review state. The record lives only in the open
// dialog. Close or cancel the dialog to interrupt both local decoders.
export function filmRhythmPanel(container,{film,stop,locate,busy}) {
  const find=key=>container.querySelector(key);
  container.innerHTML='<button class="button button-light" type="button" data-check-rhythm disabled>检查全片节奏</button>'+
    '<span role="status"></span><div data-pace-list></div>';
  const button=find('button'),status=find('[role=status]'),list=find('[data-pace-list]');
  let checking, done=false;
  function cancel() {
    checking?.abort();
    checking=undefined;
  }
  const render=rows=>{
    const note=document.createElement('p');
    note.textContent='按各镜入点比较明暗和颜色变化。运镜、闪光也会影响估算，姿势与角色需回看确认。';
    list.replaceChildren(note);
    for (const row of rows) {
      const line=document.createElement('div'),label=document.createElement('span'),play=document.createElement('button');
      label.textContent='镜头 '+(row.index+1)+' · '+row.label;
      line.dataset.rhythm=row.kind;
      if (row.delta || ['still','extra','offset','different'].includes(row.kind)) line.className='attention';
      play.type='button';play.className='text-link';
      play.textContent='回看 '+seconds(row.frame,film.rate);
      play.setAttribute('aria-label','回看镜头 '+(row.index+1)+' 的第 '+seconds(row.frame,film.rate));
      play.onclick=()=>locate(row);
      line.append(label,play);
      if (row.pair) {
        const trial=document.createElement('button');
        trial.type='button'; trial.className='text-link';
        trial.textContent='试对齐';
        trial.dataset.trial=String(row.index);
        trial.setAttribute('aria-label','按估算时间试对齐镜头 '+(row.index+1));
        trial.onclick=()=>locate(row,row.pair);
        line.append(trial);
      }
      list.append(line);
      for(const {from,to,frame} of row.holds) {
        const hold=document.createElement('div'),jump=document.createElement('button'),info=document.createElement('span');
        hold.dataset.hold=String(row.index);
        info.textContent='本镜 '+Number((from/film.rate).toFixed(3))+'–'+seconds(to,film.rate)+' 成片几乎静止，原片有变化';
        jump.type='button';jump.className='text-link';
        jump.textContent='检查停顿';
        jump.setAttribute('aria-label','检查第 '+(row.index+1)+' 镜 '+seconds(from,film.rate)+' 起的停顿');
        jump.onclick=()=>locate({...row,frame,offset:frame/film.rate});
        hold.append(info,jump);list.append(hold);
      }
    }
  };
  button.onclick=async()=>{
    if (checking) {
      cancel();busy(false);
      button.textContent='检查全片节奏';
      status.textContent='已停止检查。';return;
    }
    if (done) {
      list.hidden=!list.hidden;
      button.textContent=list.hidden?'展开节奏检查':'收起节奏检查';return;
    }
    stop();
    checking=new AbortController();
    const {signal}=checking;
    button.textContent='停止检查';
    status.textContent='正在本机逐帧分析原片和成片…';
    busy(true);
    try {
      const report=await scanFilm(film,signal);
      signal.throwIfAborted();
      const rows=filmRhythm(film,report);
      render(rows);done=true;
      const total=rows.reduce((n,row)=>n+row.holds.length,0);
      status.textContent='已核对 '+rows.length+' 镜的画面变化'+(total?'，有 '+total+' 处停顿值得回看':'');
      button.textContent='收起节奏检查';
    } catch (error) {
      if (signal.aborted) return;
      status.textContent=error.message;
      button.textContent='重试节奏检查';
    } finally {
      if (!signal.aborted) { checking=undefined; busy(false); }
    }
  };
  return {cancel,ready(enabled) {
    button.disabled=!checking && !enabled;
    for (const play of list.querySelectorAll('button')) play.disabled=!enabled;
  }};
}
