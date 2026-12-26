import * as T from './vendor/three.module.min.js';
import {createCar} from './coast-car.js';
import {createWorld} from './coast-world.js';
import {LENGTH,rivals,grid,road,sector,clock,step,driver,snapshot,settings,challenge,selectTrack} from './coast-race.js';
import {createSound} from './coast-sound.js';

const $=id=>document.getElementById(id);
const status=document.body.dataset;
const {map:track,car:model,mode:gameMode,recordKey}=settings(location.href);
export function mount(studio=false, renderPass){
  const canvas=$('scene'),mobile=matchMedia('(pointer:coarse)').matches;
  const renderer=new T.WebGLRenderer({canvas,antialias:true,powerPreference:'high-performance',alpha:false});
  const gpu=renderer.getContext(),info=gpu.getExtension('WEBGL_debug_renderer_info');
  const soft=info&&/swiftshader|software|llvmpipe|basic render/i.test(gpu.getParameter(info.UNMASKED_RENDERER_WEBGL));
  const detail=!mobile;
  const scene=new T.Scene(),camera=new T.PerspectiveCamera(52,1,.075,880);
  selectTrack(track);
  const world=createWorld(scene,renderer,detail,track);
  const car=createCar(T,{model}),ai=rivals.map(color=>createCar(T,{color,detail:0}));
  const variant=({rain:'雨夜山城',desert:'沙漠拉力'})[track];
  if(variant){
    document.querySelector('#hero h2').textContent=variant;
    document.querySelector('#hero .eyebrow').innerHTML='<span>'+(gameMode!=='race'?'04':model==='gt'?'02':'03')+'</span> '+(gameMode==='race'?'赛道挑战':challenge(gameMode,grid()).goal)+'<span class="divider"></span>2.74 KM';
    document.querySelector('#spec').textContent=({rally:'雪白拉力车',phantom:'紫电超跑',gt:'R / 06 GT'})[model];
    document.title='落日海岸 · '+variant;
  }
  scene.add(car.root,...ai.map(a=>a.root));
  const audio=createSound();
  let sound=false,view=0,ratio=soft?1:mobile?1.05:1.55,aspect=1;
  let race=grid(),best=0,t=0,wait=0,rewind=0,mark=0,flash=0,noticeTime=0;
  let slow=0,acc=0,was='run',history=[],lastTime=0;
  const keys=new Set(),pointers=new Map();
  const point=new T.Vector3(),focus=new T.Vector3(),smoke=[];
  const map=$('map').getContext('2d');
  const route=document.querySelector('.route span');
  try{best=Number(localStorage.getItem(recordKey))||0;}catch{}
  function size(){
    aspect=innerWidth/innerHeight;
    camera.aspect=aspect;camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(devicePixelRatio,ratio,Math.sqrt(2700000/(innerWidth*innerHeight))));
    renderer.setSize(innerWidth,innerHeight,false);
  }
  size();addEventListener('resize',size);
  function clear(){
    keys.clear();pointers.clear();
    document.querySelectorAll('.pressed').forEach(b=>b.classList.remove('pressed'));
  }
  function mode(v){
    clear();status.mode=v;lastTime=0;acc=0;
    $('count').textContent='';$('notice').textContent='';
    audio.update(race,false);
  }
  function menu(){
    mode('menu');race=grid();mark=t;wait=0;flash=0;
    $('record').textContent=best?'个人最佳  '+(gameMode==='drift'?best+' 米':clock(best)):'';
    smoke.forEach(o=>o.sprite.visible=false);
  }
  function start(demo=false){
    mode(demo?'demo':'count');race=grid();history=[];view=0;flash=0;
    wait=demo?0:2.7;noticeTime=0;
    if(!demo){$('count').textContent='3';audio.event('tick');}
    document.querySelector('#watch span').textContent='实机试驾';
  }
  function replay(){
    mode('replay');rewind=0;view=0;
    document.querySelector('#watch span').textContent='冲线回放';
  }
  function done(){
    const demo=status.mode==='demo';mode('end');
    const {score,won}=challenge(gameMode,race);
    const newBest=!demo&&score>0&&(!best||(gameMode==='drift'?score>best:score<best));
    if(newBest){best=score;try{localStorage.setItem(recordKey,String(best));}catch{}}
    $('badge').textContent=demo?'TEST DRIVE':newBest?'PERSONAL BEST':'FINISH';
    $('result-title').textContent=demo?'试驾结束':gameMode!=='race'?(won?'挑战达成':'挑战未达成'):race.position===1?'冠军冲线':'第 '+race.position+' 名';
    $('details').textContent=clock(race.time)+'  ·  最高连续漂移 '+Math.round(race.bestDrift)+' 米';
    $('again').textContent=demo?'我来挑战':'再跑一次';
    $('replay').hidden=demo;
    if(!demo)audio.event('finish');
  }
  function pause(){
    if(['count','run'].includes(status.mode)){was=status.mode;mode('paused');}
    else if(status.mode==='paused')mode(was);
    else if(['demo','replay'].includes(status.mode))menu();
  }
  function toggleSound(){
    sound=audio.enable(!sound);$('sound').setAttribute('aria-pressed',String(sound));
  }
  function cycle(){view=(view+1)%3;}
  for(const [key,fn] of Object.entries({go:()=>start(),again:()=>start(),demo:()=>start(true),replay,
    pause,resume:pause,leave:menu,home:menu,restart:()=>start(),exit:menu,view:cycle,sound:toggleSound})){
    $(key).onclick=()=>{$(key).blur();fn();};
  }
  if(!document.fullscreenEnabled)$('full').hidden=true;
  $('full').onclick=async()=>{
    try{if(document.fullscreenElement)await document.exitFullscreen();else await document.documentElement.requestFullscreen();}
    catch{$('full').hidden=true;}
  };
  for(const button of document.querySelectorAll('[data-control]')){
    button.onpointerdown=e=>{
      e.preventDefault();button.setPointerCapture(e.pointerId);pointers.set(e.pointerId,button.dataset.control);button.classList.add('pressed');
    };
    button.onlostpointercapture=button.onpointerup=button.onpointercancel=e=>{
      pointers.delete(e.pointerId);button.classList.remove('pressed');
    };
  }
  const bindings={ArrowLeft:'left',KeyA:'left',ArrowRight:'right',KeyD:'right',KeyS:'brake',
    ArrowDown:'brake',Space:'drift',ShiftLeft:'boost',ShiftRight:'boost',ArrowUp:'boost',KeyW:'boost'};
  addEventListener('keydown',e=>{
    if(e.ctrlKey||e.metaKey||e.altKey||e.repeat)return;
    if(e.code==='Escape'||e.code==='KeyP')pause();
    else if(e.code==='KeyM')toggleSound();
    else if(e.code==='KeyC')cycle();
    else if(e.code==='Enter'&&document.activeElement.tagName!=='BUTTON'){
      if(['end','menu'].includes(status.mode))start();else if(status.mode==='paused')pause();
    }else if(bindings[e.code]&&['run','count'].includes(status.mode)){e.preventDefault();keys.add(e.code);}
  });
  addEventListener('keyup',e=>keys.delete(e.code));
  addEventListener('blur',()=>{clear();if(['run','count'].includes(status.mode))pause();});
  document.addEventListener('visibilitychange',()=>{if(document.hidden){clear();if(['run','count'].includes(status.mode))pause();audio.update(race,false);}});
  canvas.addEventListener('webglcontextlost',e=>{e.preventDefault();mode('load');$('load-text').textContent='图形设备连接中断，正在等待恢复…';});
  canvas.addEventListener('webglcontextrestored',menu);
  function controls(){
    const k=new Set([...Array.from(keys,c=>bindings[c]),...pointers.values()]);
    return {steer:Number(k.has('right'))-Number(k.has('left')),brake:k.has('brake'),drift:k.has('drift'),boost:k.has('boost')};
  }
  function announce(e){
    if(e==='finish')return;
    audio.event(e);
    $('notice').textContent={wall:'擦碰护栏',bump:'发生碰撞',close:'贴身超车   +30 氮气',pass:'超车   +12 氮气'}[e];
    if(e==='wall'||e==='bump')flash=.27;
    noticeTime=t+1.1;
  }
  function advance(dt){
    if(status.mode==='count'){
      const last=Math.ceil(wait);
      wait-=dt;
      if(wait<=0){
        status.mode='run';$('count').textContent='GO!';audio.event('go');
      }else{
        $('count').textContent=Math.ceil(wait);
        if(Math.ceil(wait)!==last)audio.event('tick');
      }
    }
    if(status.mode==='replay'){
      rewind+=dt*21;
      if(rewind>=history.length){mode('end');return;}
      race=history[Math.floor(rewind)];return;
    }
    if(!['run','demo'].includes(status.mode))return;
    const demo=status.mode==='demo',input=controls();
    acc+=dt;
    const tick=1/120;
    while(acc>=tick&&!race.finished){
      for(const e of step(race,demo?driver(race):input,tick))announce(e);
      acc-=tick;
      if(!demo&&race.s>LENGTH-650&&(Math.round(race.time*120)%4===0||race.finished)){
        history.push(snapshot(race));
        if(history.length>210)history.shift();
      }
    }
    if(race.time>.58)$('count').textContent='';
    if(race.finished)done();
  }
  function minimap(){
    const m=map,r=race;
    m.clearRect(0,0,360,440);
    const p=road(r.s),cs=Math.cos(p.angle),sn=Math.sin(p.angle);
    const coord=(s,x)=>{
      const a=road(s,x);
      return [180+((a.x-p.x)*cs+(a.z-p.z)*sn)*1.72,347+((a.z-p.z)*cs-(a.x-p.x)*sn)*1.72];
    };
    m.beginPath();m.lineJoin='round';m.lineCap='round';
    for(let s=r.s-38;s<=r.s+192;s+=4)m.lineTo(...coord(s,0));
    m.lineWidth=31;m.strokeStyle='#071226a8';m.stroke();
    m.lineWidth=5;m.strokeStyle='#ffffff90';m.stroke();
    for(const c of r.cars){
      if(c.s<r.s-36||c.s>r.s+183)continue;
      m.beginPath();m.arc(...coord(c.s,c.x),7,0,Math.PI*2);m.fillStyle='#ff8149';m.fill();
    }
    const [x,y]=coord(r.s,r.x);
    m.beginPath();m.moveTo(x,y-20);m.lineTo(x-15,y+15);m.lineTo(x,y+10);m.lineTo(x+15,y+15);
    m.closePath();m.fillStyle='#eaff38';m.fill();
  }
  function hud(){
    if(!['demo','run','count'].includes(status.mode))return;
    $('speed').textContent=String(Math.round(race.v*3.6)).padStart(3,'0');
    $('gear').textContent=1+[18,30,44,59,75].filter(limit=>race.v>limit).length;
    $('clock').textContent=clock(race.time);$('rank').textContent=race.position;
    $('zone').textContent=sector(race.s,track)+'  ·  '+(challenge(gameMode,race).label||Math.floor(100*race.s/LENGTH)+'%');
    $('percent').textContent=Math.round(race.fuel)+'%';$('fuel').style.transform='scaleX('+race.fuel/100+')';
    route.style.transform='scaleX('+race.s/LENGTH+')';
    if(t>noticeTime)$('notice').textContent=race.chain>2?'漂移  '+Math.round(race.chain)+' M':race.boost>.8?'NITRO':'';
    minimap();
  }
  function particles(){
    const c=document.createElement('canvas');c.width=c.height=64;
    const cx=c.getContext('2d'),g=cx.createRadialGradient(32,32,0,32,32,32);
    g.addColorStop(0,'#fff');g.addColorStop(1,'#ffffff00');cx.fillStyle=g;cx.fillRect(0,0,64,64);
    const texture=new T.CanvasTexture(c);
    for(let i=0;i<32;i++){
      const sprite=new T.Sprite(new T.SpriteMaterial({map:texture,transparent:true,depthWrite:false}));
      sprite.visible=false;scene.add(sprite);smoke.push({sprite,life:0});
    }
  }
  particles();
  function trails(dt){
    let spawned=0;
    for(const o of smoke){
      const a=o.sprite;
      o.life-=dt;
      if(o.life<=0){
        a.visible=false;
        if(spawned>=2||race.v<5||Math.abs(race.drift)<.24&&flash<=0)continue;
        const spark=flash>0,p=road(race.s-1.6,race.x+(spawned?-.82:.82));
        o.life=.50;o.spark=spark;
        a.position.set(p.x,p.y+.17,p.z);a.material.color.set(spark?0xffb642:0xe6e4ef);
        a.visible=true;spawned++;
      }
      a.material.opacity=.9*o.life;
      a.position.y+=dt*(o.spark?4:1.7);
      a.scale.setScalar(o.spark?.58:3.6-o.life*6);
    }
  }
  const set=(v,s,x,y)=>{
    const p=road(s,x);v.set(p.x,p.y+y,p.z);
  };
  function pose(dt,pan=0){
    const r=race,p=road(r.s,r.x),menuView=status.mode==='menu',narrow=aspect<.84;
    const replaying=status.mode==='replay';
    const reel=status.mode==='demo';
    const style=replaying?rewind<65?3:rewind<130?4:0:reel?r.s<26?3:r.s>420&&r.s<645?4:r.s>1005&&r.s<1190?3:r.s>1580&&r.s<1810?1:r.s>2130&&r.s<2390?4:0:view;
    car.root.position.set(p.x,p.y+.018,p.z);
    car.root.rotation.set(p.grade,-p.angle-r.steer*.088-r.drift*.23,0,'YXZ');
    car.update(dt,r.v,r.steer,r.brake,r.boost);
    car.root.visible=style!==2||menuView;
    ai.forEach((a,i)=>{
      const c=r.cars[i];
      a.root.visible=!menuView&&c.s-r.s<315&&c.s-r.s>-26;
      if(!a.root.visible)return;
      const j=road(c.s,c.x);a.root.position.set(j.x,j.y+.025,j.z);a.root.rotation.set(j.grade,-j.angle,0,'YXZ');
      a.update(dt,c.v,0,0,0);
    });
    let fov=58+r.boost*9+r.v*.072;
    if(menuView){
      const sweep=Math.sin((t-mark)*.21);
      fov=narrow?57:Math.max(31,Math.min(49,68/aspect));
      if(narrow){set(point,-7.65,-3.58,1.02);set(focus,0,.28,2.17);}
      else{set(point,-5.8,-4.13+sweep*.48,1.27+sweep*.14);set(focus,-.11,-1.39,.83);}
    }else if(studio&&(style===5||style===11)){
      // Tracking rig. Keep the chassis in shot while the lens swings behind it.
      const pack=r.s<90,arc=(pack?.55-.48*pan:.68-.51*pan)*(style===11?-1:1);
      const dist=narrow?8.6:pack?7.1:6.9;
      set(point,r.s-Math.cos(arc)*dist,r.x-Math.sin(arc)*dist,pack?3.75-1.68*pan:1.24+pan*.42);
      set(focus,r.s+.14,r.x+(style===11?-.29:.29),pack?1.04:.91);fov=pack?48:43;
    }else if(studio&&style===6){
      set(point,r.s+(narrow?9.1:6.8),r.x+3.7-1.72*pan,.86+pan*.35);
      set(focus,r.s-.11,r.x+.25,.88);fov=41;
    }else if(studio&&style===7){
      set(point,r.s-7.8,r.x+3.4-5*pan,7.1-3.4*pan);
      set(focus,r.s+3.8,r.x,.55);fov=55;
    }else if(studio&&style===8){
      // Film the outside rear tyre. The sign of this bend is the same in
      // both maps, so the lens can stay on one side across the loop.
      set(point,r.s-5.6,r.x-3.18,1.34);
      set(focus,r.s+.32,r.x+.21,.8);fov=46;
    }else if(studio&&style===9){
      // A descending crane follows the real road spline through a corner.
      set(point,r.s-11-4*pan,18-19*pan,112-pan*77);
      set(focus,r.s+19-pan*11,.5,0);fov=50;
    }else if(studio&&style===10){
      set(point,r.s-23+pan*14,8*(1-pan)+r.x*pan,19-16*pan);
      set(focus,r.s+4,-7*(1-pan)+r.x*pan,.6);fov=51;
    }else if(style===3){
      set(point,r.s-(narrow?7:5.6),r.x-3,1.09);set(focus,r.s+.25,r.x+(narrow?.46:0),.83);fov=45;
    }else if(style===4){
      set(point,r.s+(narrow?7.25:5.65),r.x+2.6,.93);set(focus,r.s-.65,r.x-(narrow?.55:0),.79);fov=41;
    }else if(style===2){
      set(point,r.s+1.2,r.x,1.08);set(focus,r.s+16,r.x+.8*r.steer,1.04);fov+=6;
    }else{
      const near=style===1;
      const dist=(near?5.35:7.35)+(narrow?1.85:0);
      set(point,r.s-dist,r.x-r.steer*.61-r.drift*.58,near?1.32:2.76);
      set(focus,r.s+6,r.x+r.steer*.86,near?.68:.8);
      if(near)fov-=6;
    }
    if(!menuView&&narrow)fov+=11;
    if(flash>0){
      point.x+=Math.sin(t*79)*flash*.5;point.y+=Math.cos(t*107)*flash*.4;flash=Math.max(0,flash-dt);
    }
    camera.position.copy(point);camera.lookAt(focus);
    if(!menuView)camera.rotateZ(-r.steer*.026-r.drift*.045);
    camera.fov=fov;camera.updateProjectionMatrix();
    world(camera,r.s,t);trails(dt);hud();
    audio.update(r,['demo','run','replay','count'].includes(status.mode));
  }
  function render(now){
    const elapsed=lastTime?(now-lastTime)*.001:0;
    lastTime=now;
    if(elapsed>.052&&status.mode!=='paused')slow++;else slow=Math.max(0,slow-1);
    if(slow>25){
      if(ratio>.78){ratio=Math.max(.77,ratio*.78);size();}
      else if(renderer.shadowMap.enabled)renderer.shadowMap.enabled=false;
      else if(ratio>.63){ratio=.62;size();}
      slow=0;
    }
    const dt=Math.min(.10,elapsed);
    if(!['paused','end'].includes(status.mode))t+=dt;
    advance(dt);pose(dt);renderer.render(scene,camera);
    requestAnimationFrame(render);
  }
  if(studio){
    start(true);
    status.mode='run';
    return (time,cam,shot)=>{
      const events=[];
      let nextTick;
      if(shot){
        // A/B reels match the distance on two different roads. Re-simulate from
        // the grid on a backward cut, without carrying smoke or sound across it.
        if(race.s>shot.metres||shot.metres-race.s>8){
          for(const o of smoke){o.life=0;o.sprite.visible=false;}
          if(race.s>shot.metres)race=grid();
        }
        if(canvas.height!==shot.height||canvas.width!==shot.width){
          renderer.setPixelRatio(1);renderer.setSize(shot.width,shot.height,false);
          camera.aspect=aspect=shot.width/shot.height;
        }
        // Shift the sensor framing, keeping the full 3D projection and the
        // car clear of the timing graphics and the two vote previews.
        if(shot.rise)camera.setViewOffset(shot.width,shot.height,0,shot.height*shot.rise,shot.width,shot.height);
        else if(camera.view?.enabled)camera.clearViewOffset();
        let prev;
        while(race.s<shot.metres&&!race.finished){
          if(shot.metres-race.s<1)prev=snapshot(race);
          const add=step(race,driver(race,gameMode),1/120);
          if(shot.metres-race.s<2.6)events.push(...add);
        }
        // Draw between fixed 120 Hz ticks. Never feed a smoothed frame back
        // into the physics or let a sub-frame change the next driver's input.
        if(prev&&race.s>prev.s){
          nextTick=race;
          const fraction=(shot.metres-prev.s)/(race.s-prev.s);
          for(const k of ['s','x','v','time','steer','drift','boost','fuel','bestDrift','chain']){
            prev[k]+=(race[k]-prev[k])*fraction;
          }
          prev.cars.forEach((c,i)=>{
            for(const k of ['s','x','v'])c[k]+=(race.cars[i][k]-c[k])*fraction;
          });
          race=prev;
        }
        time=race.time;
      }else while(race.time<time&&!race.finished){
        const add=step(race,driver(race),1/120);
        if(race.time>=time-.05)events.push(...add);
      }
      if(gpu.isContextLost())throw new Error('实机录制中断，请检查图形设备。');
      t=time;view=cam;pose(1/(shot?.fps||24),shot?.pan);
      if(renderPass)renderPass({T,scene,renderer,camera,car:car.root,road,race,shot});
      else renderer.render(scene,camera);
      const result={canvas,race,events,sector:sector(race.s,track),challenge:challenge(gameMode,race)};
      if(nextTick)race=nextTick;
      return result;
    };
  }
  menu();requestAnimationFrame(render);
}
if(!document.body.hasAttribute('data-studio'))try{mount();}catch(error){
  console.error(error);
  $('load-text').textContent='场景加载失败。请用开启硬件加速的 Chrome 或 Edge 打开，并确认 WebGL 2 可用。';
}
