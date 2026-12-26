// Isolated editor for 15 s side stories. Distance is the common clock. Game
// speed, steering, drift and challenge progress all come from the simulation.
const width=720,height=1280,cyan='#68f9ff',yellow='#faff58',ink='#0a1021';
const scale=1.5,fps=60;
export const comparisonVideo=Object.freeze({width:width*scale,height:height*scale,fps,frames:fps*15});
const accent=[cyan,yellow],letters=['A','B'];
const cuts=[
  // In 24 fps editorial time: first frame, end (exclusive), rig, metres, lane.
  [0,48,1,1035,1174],
  [48,90,5,15,82],
  [90,132,0,82,186],
  [132,169,0,1360,1445,0],[169,192,6,1445,1496,0],
  [192,229,0,1360,1445,1],[229,252,6,1445,1496,1],
  [252,300,7,1496,1596],
  [300,336,5,866,953],[336,360,1,953,1035]
];
// The bridge used to compare locations is a straight: both modes look the
// same there. Start the gameplay comparison in a sustained slide instead.
// Positions are taken from the 120 Hz driver, including a real 40 m chain.
function modeCuts(desert){
  const hook=desert?1306:744, first=desert?315:205, slide=desert?1470:1527;
  return [
    [0,48,1,hook,hook+51],
    [48,90,7,first,first+54],[90,132,5,first+54,first+118],
    [132,169,0,2583,2686,0],[169,192,6,2686,2740,0],
    [192,229,7,slide-19,slide+32,1],[229,252,6,slide+32,slide+(desert?52:72),1],
    [252,300,7,desert?1965:1370,desert?2046:1451],
    [300,336,5,hook-127,hook-52],[336,360,1,hook-52,hook]
  ];
}
const gameplay=[modeCuts(false),modeCuts(true)];
export function comparisonShot(index,comparison){
  if(!Number.isInteger(index)||index<0||index>=comparisonVideo.frames)throw new RangeError('对照镜头帧号无效。');
  const frame=index*24/fps;
  const track=comparison.episode===3?gameplay[Number(comparison.setups[0].map==='desert')]:cuts;
  const [first,last,rig,start,end,lane]=track.find(c=>frame<c[1]);
  const pan=(frame-first)/(last-first);
  const metres=start+(end-start)*(first===48?pan*(.57+.43*pan):pan);
  const camera=comparison.episode===2&&first===0?6:rig;
  return {camera,metres,pan,width:comparisonVideo.width,height:comparisonVideo.height/(lane===undefined?2:1),lane,fps};
}

export async function prepareTrack(setup){
  // Each world owns its road spline, camera and WebGL context. No shared
  // mutable track selection across the two playbacks.
  const frame=document.createElement('iframe');
  frame.width=String(width);frame.height=String(height/2);
  frame.style.cssText='position:absolute;left:0;top:0;border:0';
  frame.src='./coast.html?'+new URLSearchParams({...setup,studio:'side'});
  await new Promise((resolve,reject)=>{
    frame.onload=resolve;frame.onerror=reject;document.body.appendChild(frame);
  });
  const drive=frame.contentWindow.renderTrack;
  if(typeof drive!=='function')throw new Error('对照赛道初始化失败。');
  return drive;
}

export async function splitScreen(comparison){
  const {soundtrack}=await import('./coast-reel.mjs');
  const {update,pcm}=soundtrack();
  const runners=await Promise.all(comparison.setups.map(prepareTrack));
  const surface=document.createElement('canvas');
  surface.width=comparisonVideo.width;surface.height=comparisonVideo.height;
  const g=surface.getContext('2d',{alpha:false});
  g.scale(scale,scale);
  const cn=' "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  const headline=['下一站，选哪条路？','换车，你挑哪辆？','拼时间，还是漂移？'][comparison.episode-1];
  const subtitle=[['穿过雨夜霓虹','冲进红岩峡谷'],['高底盘 · 拉力套件','低车身 · 霓虹尾翼'],['48 秒内冲线','连续漂移 40 米']][comparison.episode-1];
  const label=(copy,x,y,font,color,limit,align='left',lean=false)=>{
    g.save();g.translate(x,y);
    if(lean)g.transform(1,0,-.115,1,0,0);
    g.font=font;g.fillStyle=color;g.textAlign=align;
    g.shadowColor='#040720b0';g.shadowBlur=7;g.shadowOffsetY=2;
    g.fillText(copy,0,0,limit);g.restore();
  };
  const block=(x,y,w,h,color,slant=0)=>{
    g.fillStyle=color;g.beginPath();g.moveTo(x+slant,y);g.lineTo(x+w+slant,y);
    g.lineTo(x+w,y+h);g.lineTo(x,y+h);g.closePath();g.fill();
  };
  function matte(h){
    const grad=g.createLinearGradient(0,0,0,h);
    for(const [at,c] of [[0,'#02091ccb'],[.26,'#07102b21'],[.41,'#07102b00'],[.71,'#070d2400'],[1,'#03071bc2']])grad.addColorStop(at,c);
    return grad;
  }
  const splitFade=matte(height/2),soloFade=matte(height);
  function tag(lane,y,solo=false){
    const h=solo?70:55;
    block(44,y,h,h,accent[lane],10);
    label(letters[lane],49+h/2,y+h*.83,'italic 900 '+Math.round(h*.86)+'px Arial',ink,h*.86,'center');
    label(comparison.options[lane],62+h,y+h*.81,'900 '+Math.floor(h*.82)+'px'+cn,'white',353,'left',true);
  }
  function meter(lane,race,challenge,y){
    const liveDrift=comparison.episode===3&&lane===1&&race.chain>=1;
    const value=liveDrift?'连续漂移 '+Math.floor(race.chain)+' 米':
      comparison.episode===3?challenge.label:Math.round(race.v*3.6);
    if(typeof value==='number'){
      label(String(value).padStart(3,'0'),46,y,'italic 47px Impact','#fff',91);
      label('KM/H',134,y,'italic 900 18px Arial',accent[lane],66);
    }else{
      label(value,46,y,'900 33px'+cn,accent[lane],380);
      const progress=lane?Math.min(1,race.chain/40):Math.min(1,race.s/2740);
      block(47,y+12,238,6,'#ffffff51');
      block(47,y+12,238*progress,6,accent[lane]);
      if(liveDrift&&race.chain>=40)label('达标',316,y,'900 30px'+cn,'white',80);
    }
  }
  function banner(i,shot){
    const intro=i<48,exit=i>=300;
    const middle=comparison.episode===3?(i<90?'入弯路线':i<132?'出弯姿态':'同弯对比'):
      i<90?'起步超车':i<132?'第一个弯':'同弯对比';
    const text=intro?headline:exit?'选 A 还是 B？':middle;
    const h=intro||exit?128:76;
    const top=640-h/2;
    block(0,top,720,h,'#060c1bf3');
    block(0,top,720,2,cyan);block(0,top+h-2,720,2,yellow);
    for(let j=0;j<4;j++){
      block(2+14*j,633,7,16,cyan,7);
      block(662+14*j,633,7,16,yellow,7);
    }
    if(intro||exit){
      label(text,351,641,'900 54px'+cn,'white',561,'center',true);
      label(exit?'投票请到第 '+comparison.episode+' 集正片':'落日海岸   /   '+comparison.kind+'实机对比',360,683,'900 25px'+cn,exit?yellow:cyan,498,'center');
    }else{
      label(text,322,655,'900 34px'+cn,'white',245,'right',true);
      block(362,622,3,36,'#526076',6);
      label(Math.round(shot.metres)+' M',401,654,'italic 36px Impact',cyan,202);
    }
  }
  function frame(index){
    const i=index*24/fps;
    const shot=comparisonShot(index,comparison),solo=shot.lane!==undefined;
    const lanes=solo?[shot.lane]:[0,1];
    for(const lane of lanes){
      const camera=comparison.episode===3&&lane===1&&shot.camera===1?8:shot.camera;
      const {canvas,race,events,challenge,sector}=runners[lane](0,camera,shot);
      if(lane===(shot.lane??(i>=252&&i<300?1:0))){
        update(i/24,race,events,!i?'go':[132,192,252].includes(i)?'pass':'');
      }
      g.save();g.translate(0,solo?0:lane*640);
      g.drawImage(canvas,0,0,width,shot.height/scale);
      g.fillStyle=solo?soloFade:splitFade;g.fillRect(0,0,width,shot.height/scale);
      if(solo){
        tag(lane,129,true);
        label(subtitle[lane],49,261,'900 37px'+cn,accent[lane],562);
        label(sector,49,1015,'900 31px'+cn,'white',362);
        meter(lane,race,challenge,1082);
        if(comparison.episode!==3){
          block(47,1113,523,5,'#ffffff44');block(47,1113,523*((i-132)%60+1)/60,5,accent[lane]);
        }
      }else{
        tag(lane,lane?91:95);
        if(i>=48&&i<300||comparison.episode===3&&i<48)meter(lane,race,challenge,526);
      }
      g.restore();
    }
    if(!solo)banner(i,shot);
    return {frame:surface.toDataURL('image/jpeg',.955).split(',')[1],
      poster:i===12?surface.toDataURL('image/png').split(',')[1]:null};
  }
  return {frame,pcm};
}
