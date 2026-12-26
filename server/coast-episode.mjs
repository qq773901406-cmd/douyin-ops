// Browser-side, mounted only by the isolated recorder. The two previews use
// independent game worlds and the same ballot as the on-screen copy.
import {mount} from './coast.js';
import * as simulation from './coast-race.js';
import {soundtrack} from './coast-reel.mjs';
import {prepareTrack} from './coast-splitscreen.mjs';
import {trial,episodeVideo,edit,episodeShot,choiceShot} from './coast-episode-cut.mjs';

const acid='#edff59',ice='#81fcff',white='#fffdf6',night='#071929';
const name=' "Microsoft YaHei","Noto Sans CJK SC",sans-serif';
const {width,height,fps}=episodeVideo;
const place={coast:'落日海岸',rain:'雨夜山城',desert:'沙漠拉力'};
const car={gt:'红色跑车',rally:'雪白拉力车',phantom:'紫电超跑'};
const east=913,west=68;
const seconds=time=>time.toFixed(2)+' s';
const gradientStops=[[0,'#030d19b8'],[.18,'#09112694'],[.38,'#11182700'],[.53,'#11182700'],
  [.67,'#08122887'],[.81,'#081125aa'],[1,'#061324ed']];

export async function episodeFilm({episode,coast,setups}){
  const {map,mode,car:model}=coast.setup;
  const drive=mount(true);
  const run=trial(simulation,mode);
  const previews=await Promise.all(setups.map(prepareTrack));
  const surface=document.createElement('canvas');
  surface.width=width;surface.height=height;
  const g=surface.getContext('2d',{alpha:false});
  const {pcm,update}=soundtrack();
  const tint=g.createLinearGradient(0,0,0,height);
  gradientStops.forEach(([at,c])=>tint.addColorStop(at,c));
  const previous=coast.history.at(-1),finale=episode===4;
  const first=run.firstAt,fast=first!==undefined&&first<=5;
  function text(value,x,y,size,color=white,font='cn',max=east-west,align='left'){
    g.save();
    g.font=font==='cn'?'900 '+size+'px'+name:font==='wide'?'italic 900 '+size+'px Arial':'italic '+size+'px Impact,Arial';
    g.fillStyle=color;g.textAlign=align;
    g.shadowColor='rgba(0,9,26,.72)';g.shadowBlur=size*.13;g.shadowOffsetY=size*.035;
    g.fillText(value,x,y,max);
    g.restore();
  }
  function box(x,y,w,h,color,r=0){
    g.beginPath();g.roundRect(x,y,w,h,r);g.fillStyle=color;g.fill();
  }
  function series(){
    box(west,155,292,60,night+'cb',12);
    box(west,155,10,60,acid,4);
    text('落日海岸',west+24,198,36);
    text('EP 0'+episode,west+188,197,29,acid,'wide',86);
    text('DF  /  MOTOR CLUB',east-8,199,27,white,'wide',324,'right');
  }
  function speed(race){
    text(String(Math.round(race.v*3.6)).padStart(3,'0'),west,1362,143,white,'digits',322);
    text('KM/H',355,1356,31,acid,'wide',135);
    box(west+7,1393,361,12,'#09203ab5',6);
    box(west+7,1393,361*race.fuel/100,12,acid,6);
    text('NITRO',west+4,1448,25,white,'wide');
  }
  function title(a,b,accent=acid){
    text(a,west,328,65);
    text(b,west-5,466,119,accent);
  }
  function hero(){
    if(!previous){
      title('从最后一名出发','5 秒能登顶吗？');
      text('SUNSET  /  COAST',west+6,1370,68,white,'digits',666);
      text('实机试跑     2.74 KM     /     6 辆车',west+6,1441,34,acid);
    }else{
      title('上集你们选了',previous.winner);
      const result=previous.options.map((v,i)=>v+'  '+previous.counts[i]+' 票').join('   /   ');
      text(result,west,549,38);
      text(finale?run.result.goal:place[map]+'  /  '+car[model],west+1,1362,57);
      text(finale?'三次投票，今天跑完全程':'评论区的选择，今天开给你看',west+1,1439,37,acid);
    }
  }
  function overtake(race,t){
    const passed=run.passes.findLast(p=>p.time<=t);
    const glow=passed?Math.max(0,1-(t-passed.time)/.26):0;
    const done=first!==undefined&&t>=first;
    const rank=passed?.position||6;
    text(done?'首次领跑':finale?run.result.goal:'开局 5 秒挑战',west,316,53);
    text(seconds(done?first:t),west,475,148,done&&fast?acid:white,'digits',540);
    if(!done){
      box(west+8,508,600,10,night+'b5',5);
      box(west+8,508,600*Math.min(1,t/5),10,acid,5);
    }
    text('P'+rank,east-10,1352,113+glow*13,glow>0||done?acid:white,'digits',230,'right');
    for(let k=0;k<6;k++)box(east-226+k*36,1390,28,16,k===rank-1?acid:'#fffaff82',3);
    speed(race);
  }
  function onTrack(shot,{race,sector,challenge}){
    if(shot.section==='car'){
      text(place[map],west,328,75);
      text(car[model],west,429,70,acid);
    }else{
      const finish=shot.section==='finish';
      text(finish?'最后冲刺':sector,west,307,60);
      if(mode==='sprint'){
        text(challenge.label,west,411,71,acid);
      }else if(!finish){
        text('最长漂移  '+Math.floor(race.bestDrift)+' 米',west,407,68,ice);
      }else{
        text('还剩  '+Math.ceil(simulation.LENGTH-race.s)+' 米',west,407,68,acid);
      }
      box(west+4,451,820,11,'#081833aa',6);
      box(west+4,451,820*race.s/simulation.LENGTH,11,acid,6);
    }
    speed(race);
  }
  function choice(index){
    if(finale){
      title(run.result.goal,run.result.won?'挑战达成':'挑战未达成');
      text(mode==='drift'?'最长连续漂移  '+run.result.score+' 米':'冲线用时  '+seconds(run.result.score),west,562,53);
      text(place[map]+'  ×  '+car[model],west,1340,48,acid);
      text(coast.question,west,1433,53);
      return;
    }
    text('下一集的'+coast.kind+'，你来定',west,332,65);
    text(coast.question,west-3,451,94,acid);
    for(let i=0;i<2;i++){
      const x=west+i*431,y=1104,color=i?acid:ice;
      const shot=choiceShot(index,i,episode,map);
      const {canvas}=previews[i](0,shot.camera,shot);
      box(x-3,y-3,420,309,night+'ec',18);
      g.save();
      g.beginPath();g.roundRect(x,y,414,225,[15,15,0,0]);g.clip();
      g.drawImage(canvas,x,y,414,225);
      g.restore();
      box(x,y+225,414,6,color);
      text(i?'B':'A',x+17,y+287,54,color,'wide',58);
      text(coast.options[i],x+88,y+286,45,white,'cn',307);
    }
    text('在这条视频下留 A 或 B · 每人一票',west,1479,40);
  }
  function frame(i){
    const shot=episodeShot(i,run,map);
    const state=drive(0,shot.camera,shot);
    update(i/fps,state.race,state.events,i===edit.start?'go':i===edit.ballot?'pass':'');
    g.drawImage(state.canvas,0,0,width,height);
    g.fillStyle=tint;g.fillRect(0,0,width,height);
    series();
    if(shot.section==='intro')hero();
    else if(shot.section==='choice')choice(i);
    else if(shot.section==='start')overtake(state.race,shot.elapsed);
    else onTrack(shot,state);
    return {frame:surface.toDataURL('image/jpeg',.955).split(',')[1],
      poster:i===30?surface.toDataURL('image/png').split(',')[1]:null};
  }
  const result={gridSize:6,firstLeadSeconds:first??null,finishSeconds:run.time,finishPosition:run.position,
    longestDriftMetres:run.drift,challenge:run.result.goal,won:run.result.won};
  return {frame,pcm,result};
}
