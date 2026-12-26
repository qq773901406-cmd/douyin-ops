// This module runs only in the isolated render page. Compose the exact game
// simulation and the in-game audio graph on a deterministic 24 fps timeline.
import {mount} from './coast.js';
import {buildMixer} from './coast-sound.js';
import {LENGTH,grid,step,driver} from './coast-race.js';

function shotList(){
  const race=grid();
  let bridgeTime,driftTime;
  while(!race.finished&&race.time<90){
    step(race,driver(race),1/120);
    if(race.s>=990&&!bridgeTime)bridgeTime=race.time;
    if(race.bestDrift>0&&race.bestDrift===race.chain)driftTime=race.time;
  }
  if(!race.finished||!bridgeTime)throw new Error('试驾未能冲线。');
  return [
    [0,.12,3,.86],[1.75,1.66,0,.96],[4.5,7.4,4,.85],[6.5,bridgeTime-.43,1,1],
    [8.55,bridgeTime+1.7,3,.7],[10.25,driftTime-1.35,0,.76],[12.75,race.time-1.96,0,.99]
  ];
}
export function soundtrack(){
  const sound=new OfflineAudioContext(2,44100*15,44100);
  let second=0,lastEvent='';
  const audio=buildMixer(sound,()=>second);
  audio.mute(false);
  function update(time,race,events,cue){
    second=time;
    if(cue)audio.event(cue);
    for(const event of events)if(lastEvent!==event+race.passed){
      audio.event(event);lastEvent=event+race.passed;
    }
    audio.update(race,true);
  }
  async function pcm(){
    second=14.91;audio.mute(true);
    const samples=await sound.startRendering(),left=samples.getChannelData(0),right=samples.getChannelData(1);
    const out=new Int16Array(left.length*2);
    for(let i=0;i<left.length;i++){
      out[2*i]=Math.min(1,Math.max(-1,left[i]))*32767;
      out[2*i+1]=Math.min(1,Math.max(-1,right[i]))*32767;
    }
    const bytes=new Uint8Array(out.buffer);
    let binary='';
    for(let j=0;j<bytes.length;j+=8192)binary+=String.fromCharCode(...bytes.subarray(j,j+8192));
    return btoa(binary);
  }
  return {update,pcm};
}

export function reel({episode,coast}){
  const drive=mount(true);
  const cuts=shotList();
  const surface=document.createElement('canvas');
  surface.width=720;surface.height=1280;
  const g=surface.getContext('2d');
  const {update,pcm}=soundtrack();
  const hi='#eaff46',previous=coast.history.at(-1);
  function label(text,x,y,font,color='#fff',align='left',max=620){
    g.save();g.shadowColor='#10132bd6';g.shadowBlur=9;g.font=font;g.textAlign=align;
    g.fillStyle=color;g.fillText(text,x,y,max);g.restore();
  }
  const gradient=g.createLinearGradient(0,0,0,1280);
  for(const [f,color] of [[0,'#0c132892'],[.32,'#120c2000'],[.67,'#120c2000'],[1,'#060819ee']])gradient.addColorStop(f,color);
  function frame(i){
    const second=i/24;
    const [from,at,camera,rate]=cuts.findLast(row=>row[0]<=second);
    const {canvas,race,events,sector,challenge}=drive(at+(second-from)*rate,camera);
    update(second,race,events,i===0?'go':'');
    g.drawImage(canvas,0,0,720,1280);
    g.fillStyle=gradient;g.fillRect(0,0,720,1280);
    label('DF   /   MOTOR CLUB     •     EP. 0'+episode,44,85,'italic 900 24px Arial',hi);
    if(second<2.25){
      if(!previous){
        label('SUNSET',43,195,'italic 116px Impact');
        label('COAST',43,301,'italic 128px Impact',hi);
        label('落 日 海 岸',50,362,'italic 900 41px Microsoft YaHei');
      }else{
        label('上期你们选了',43,169,'900 43px Microsoft YaHei');
        label(previous.winner,41,273,'italic 900 92px Microsoft YaHei',hi);
        label(previous.options.map((o,j)=>o+' '+previous.counts[j]+' 票').join('   /   '),44,344,'900 29px Microsoft YaHei');
      }
    }else{
      label(sector,44,147,'900 38px Microsoft YaHei');
      label(Math.floor(race.s/LENGTH*100)+'%',655,146,'italic 40px Impact','#fff','right');
      g.fillStyle='#14172e66';g.fillRect(44,170,610,6);
      g.fillStyle=hi;g.fillRect(44,170,610*race.s/LENGTH,6);
      if(episode>1){
        const line=coast.history.map(v=>v.winner).join('  ×  ');
        label(line,44,231,'900 31px Microsoft YaHei',hi);
        if(challenge.label)label(challenge.label,44,283,'900 32px Microsoft YaHei');
      }
    }
    if(second<12.25){
      label(String(Math.round(race.v*3.6)).padStart(3,'0'),45,1050,'italic 112px Impact','#fff','left',181);
      label('KM/H',239,1048,'italic 900 24px Arial',hi);
      g.fillStyle='#14172e66';g.fillRect(48,1075,242,10);
      g.fillStyle=hi;g.fillRect(48,1075,242*race.fuel/100,10);
      label('NITRO',46,1120,'italic 900 20px Arial');
      label(race.position+' / 6',595,1050,'italic 48px Impact','#fff','right');
    }else{
      label(coast.question,349,987,'900 46px Microsoft YaHei','#fff','center',591);
      if(coast.options.length){
        label('A  '+coast.options[0]+'    /    B  '+coast.options[1],349,1063,'900 41px Microsoft YaHei',hi,'center',590);
        label('评论区留 A 或 B，下一集见',349,1120,'900 30px Microsoft YaHei','#fff','center');
      }else{
        label(challenge.goal+'  ·  '+(race.finished?(challenge.won?'挑战达成':'再来一次'):challenge.label),348,1065,'900 39px Microsoft YaHei',hi,'center');
      }
    }
    return {frame:surface.toDataURL('image/jpeg',.955).split(',')[1],
      poster:i===36?surface.toDataURL('image/png').split(',')[1]:null};
  }
  return {frame,pcm};
}
