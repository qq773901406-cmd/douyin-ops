import {comparisonVideo} from './coast-splitscreen.mjs';
import {modelPass} from './coast-model-pass.mjs';

const {width,height,fps,frames}=comparisonVideo;
const ease=n=>{const u=Math.max(0,Math.min(n,1));return u*u*(3-2*u);};
// Camera, track distance, modelling pass and movement share one film clock.
// The tail and opening meet at the same metre with the same camera velocity.
export function makingShot(index,setup){
  if(!Number.isInteger(index)||index<0||index>=frames)throw new RangeError('幕后镜头帧号无效。');
  const base={width,height,fps,cut:1};
  if(index<108||index>=750){
    const offset=index<108?index:index-frames;
    const cut=offset<0?.5*ease((offset+66)/66):.5+.5*ease((offset-37)/71);
    return {...base,camera:setup.map==='desert'?11:5,metres:1040+offset*.92,pan:(offset+150)/258,
      pass:cut===0?'game':'mesh',cut,section:offset<0?'vote':'intro'};
  }
  if(index<282){
    const pan=(index-108)/174;
    const start=setup.map==='desert'?291:192;
    return {...base,camera:9,metres:start+158*pan,pan,pass:'plan',section:'line'};
  }
  if(index<468){
    const pan=(index-282)/186;
    // In the desert the rock spires cluster in the canyon after 595 metres.
    const start=setup.map==='desert'?568:102;
    return {...base,camera:10,metres:start+pan*166,pan,pass:'clay',build:true,section:'model'};
  }
  if(index<630){
    const pan=(index-468)/162;
    return {...base,camera:6,metres:268+pan*161,pan,pass:'clay',cut:1-ease((pan-.12)/.72),section:'light'};
  }
  const pan=(index-630)/120;
  return {...base,camera:1,metres:setup.map==='desert'?450+pan*115:490+pan*117,pan,pass:'game',section:'run'};
}

const maps={
  coast:['落日海岸','海边升起一座城','把落日放进车漆'],
  rain:['雨夜山城','在山坡上搭起楼群','点亮雨夜的霓虹'],
  desert:['沙漠拉力','在沙丘间立起红岩','给岩壁染上夕阳']
};
const cyan='#90f5eb',amber='#ffcb65',paper='#fffaf0',ink='#081e31';
const cn=' "Microsoft YaHei","Noto Sans CJK SC",sans-serif';
function artwork(g,plan){
  const [name,model,light]=maps[plan.setups[0].map];
  const chapters={
    intro:['一条线，能开多远？','从线框到实机',0],
    line:['先画出弯道','沿中心线铺出 16 米宽的路面',1],
    model:[model,'先看体积，再看远近',2],
    light:[light,'同一台车，同一个镜头',3],
    run:['现在，跑一圈','切回游戏实机',4],
    vote:['下一集，由你来选','去第 '+plan.episode+' 集正片选'+plan.kind,5]
  };
  const fade=g.createLinearGradient(0,0,0,1280);
  for(const [y,color] of [[0,'#031425ea'],[.21,'#08192db8'],[.37,'#07142700'],[.66,'#07142700'],[.84,'#07142791'],[1,'#071427e9']])
    fade.addColorStop(y,color);
  const text=(copy,x,y,font,color,max)=>{
    g.save();g.font=font;g.fillStyle=color;
    g.shadowColor='#001223aa';g.shadowBlur=8;g.shadowOffsetY=3;
    g.fillText(copy,x,y,max);g.restore();
  };
  function overlay(frame,shot){
    const [title,line,phase]=chapters[shot.section];
    const split=shot.cut>0&&shot.cut<1;
    if(split){
      const x=Math.round(720*shot.cut);
      g.save();g.shadowColor='#77ffe2';g.shadowBlur=15;g.fillStyle='#e5ffff';
      g.fillRect(x-1,0,2,1280);g.restore();
    }
    g.fillStyle=fade;g.fillRect(0,0,720,1280);
    const color=phase===2||phase===3?amber:cyan;
    g.fillStyle=color;g.fillRect(48,100,30,6);
    text('落日海岸   /   制作手记',92,113,'bold 24px'+cn,paper,366);
    text('0'+plan.episode,547,114,'italic bold 32px Arial',color,77);
    text(title,46,207,'900 63px'+cn,paper,577);
    text(line,49,260,'bold 32px'+cn,color,572);
    if(phase===0&&shot.cut<.69){
      for(const [i,tag] of ['线框','实机'].entries()){
        const x=i?483:139;
        g.fillStyle=ink;g.fillRect(x-16,909,99,44);
        text(tag,x,941,'bold 26px'+cn,i?amber:cyan,77);
      }
    }
    if(phase>0&&phase<5){
      g.fillStyle=ink;g.fillRect(48,1000,74,48);
      text('0'+phase,61,1036,'italic bold 31px Arial',color,55);
      text(name,138,1035,'bold 28px'+cn,paper,257);
      text('2.74 KM',463,1035,'italic bold 29px Arial',paper,145);
      for(let i=0;i<4;i++){
        const x=48+i*142;
        g.fillStyle=i<phase?color:'#ffffff55';g.fillRect(x,1071,132,5);
      }
    }else if(phase===5){
      const [a,b]=plan.options;
      text('A  '+a,48,1012,'900 37px'+cn,cyan,264);
      text('B  '+b,349,1012,'900 37px'+cn,amber,265);
      text('本条不计票',48,1076,'bold 26px'+cn,paper,440);
    }
  }
  return overlay;
}

export async function makingFilm(plan){
  const {mount}=await import('./coast.js');
  const {soundtrack}=await import('./coast-reel.mjs');
  const drive=mount(true,modelPass()),sound=soundtrack();
  const surface=document.createElement('canvas');
  surface.width=width;surface.height=height;
  const g=surface.getContext('2d',{alpha:false});
  g.scale(width/720,height/1280);
  const overlay=artwork(g,plan);
  return {pcm:sound.pcm,frame(index){
    const shot=makingShot(index,plan.setups[0]);
    const {canvas,race,events}=drive(0,shot.camera,shot);
    const cue=index===0?'go':[108,282,468,630].includes(index)?'pass':'';
    sound.update(index/fps,race,events,cue);
    g.drawImage(canvas,0,0,720,1280);
    overlay(index,shot);
    return {frame:surface.toDataURL('image/jpeg',.955).split(',')[1],
      poster:index===24?surface.toDataURL('image/png').split(',')[1]:null};
  }};
}
