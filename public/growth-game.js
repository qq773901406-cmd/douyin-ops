(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const canvas = $('sky'), g = canvas.getContext('2d');
  const result = document.querySelector('.result');
  const width = 390, height = 500, left = 8, right = 382, top = 8, floor = 478;
  const radius = 6, start = { x:195, y:439 }, epsilon = 1e-6;
  const levels = [
    ['..111..','.2...2.','2..3..2','.4...4.','..111..'],
    ['1..2..1','.1.2.1.','..3.3..','.4...4.','...2...','11...11'],
    ['..1.1..','.2.3.2.','2..3..2','..444..','1.....1','.3...3.','..222..'],
  ];
  const palettes = [null, ['#67fff1','#128bb8'], ['#ff98dc','#d12d93'], ['#ffe698','#e97a30'], ['#b59aff','#7240e2']];
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  g.scale(2,2);
  const sky = g.createLinearGradient(0,0,0,height);
  sky.addColorStop(0,'#100e3a'); sky.addColorStop(.57,'#171444'); sky.addColorStop(1,'#090c26');
  const haze = g.createRadialGradient(324,295,0,324,295,240);
  haze.addColorStop(0,'#6640be45'); haze.addColorStop(1,'#6640be00');
  let seed = 39;
  const rand = () => (seed = seed*16807 % 2147483647)/2147483647;
  const stars = Array.from({length:100},()=>[rand()*width,rand()*height,rand()*6]);
  let level=0, enabled=true, angle, bricks, total, remaining, shots, ball, pointer, prediction;
  let phase, sparks, trail, last, cleared;
  function stats(){
    $('stage').textContent=String(level+1).padStart(2,'0')+' / 03';
    $('shots').textContent=shots;
    $('cleared').textContent=cleared+' / '+total;
    $('guide').disabled=phase!=='aim';
    $('shoot').disabled=phase!=='aim';
    $('hint').textContent=phase==='aim'?'拖动瞄准，松手发射 · 每发有一次底部反弹':phase==='flight'?
      (ball.shield?'底部星盾可反弹一次':'星盾已消耗，落底后换下一发'):'击碎全部星砖即可过关';
  }
  function reset(index){
    level=index;pointer=null;shots=[10,11,12][index];cleared=0;
    bricks=[];sparks=[];trail=[];
    levels[level].forEach((row,y)=>[...row].forEach((cell,x)=>{
      if(cell!=='.')bricks.push({x:24+x*50,y:57+y*31,w:42,h:20,color:palettes[+cell]});
    }));
    total=remaining=bricks.length;
    result.hidden=true;
    aim(.29);
  }
  function finish(won){
    phase='done';pointer=null;
    const all=won && level===levels.length-1;
    $('medal').textContent=all?'✦ ✦ ✦':won?'✦':'✧';
    result.querySelector('h2').textContent=all?'星海全亮了':won?'星门已开启':'差一点点';
    $('summary').textContent=`击碎 ${cleared} / ${total} 块星砖 · 余 ${shots} 发`;
    $('next').textContent=all?'再玩一轮':won?'进入下一关':'重试本关';
    result.hidden=false;stats();
    $('next').focus({preventScroll:true});
  }
  // Continuous collision detection. Flat faces and corner arcs together
  // form the exact rectangle expanded by the moving circle's radius.
  function impact(b, targets){
    let hit = {distance:Infinity};
    const {x,y,dx,dy}=b;
    function consider(distance,nx,ny,brick,edge){
      if(distance < -epsilon || distance > hit.distance+epsilon || dx*nx+dy*ny>=-epsilon)return;
      if(Math.abs(distance-hit.distance)<=epsilon && edge && hit.edge && edge!=='exit' && hit.edge!=='exit'){
        // A simultaneous impact with two perpendicular walls flips both components.
        hit.corner=true;if(edge==='shield')hit.edge=edge;
        return;
      }
      hit={distance:Math.max(0,distance),nx,ny,brick,edge};
    }
    if(dx>epsilon)consider((right-radius-x)/dx,-1,0,null,'right');
    if(dx<-epsilon)consider((left+radius-x)/dx,1,0,null,'left');
    if(dy<-epsilon)consider((top+radius-y)/dy,0,1,null,'top');
    if(dy>epsilon)consider(((b.shield?floor-radius:height+radius)-y)/dy,0,-1,null,b.shield?'shield':'exit');
    for(const r of targets){
      const x0=r.x,x1=r.x+r.w,y0=r.y,y1=r.y+r.h;
      if(Math.abs(dx)>epsilon){
        const nx=dx>0?-1:1, t=((dx>0?x0:x1)+nx*radius-x)/dx, p=y+t*dy;
        if(p>=y0 && p<=y1)consider(t,nx,0,r);
      }
      if(Math.abs(dy)>epsilon){
        const ny=dy>0?-1:1, t=((dy>0?y0:y1)+ny*radius-y)/dy, p=x+t*dx;
        if(p>=x0 && p<=x1)consider(t,0,ny,r);
      }
      for(const sx of [-1,1])for(const sy of [-1,1]){
        const u=x-(sx<0?x0:x1),v=y-(sy<0?y0:y1);
        const d=u*dx+v*dy, disc=d*d-(u*u+v*v-radius*radius);
        if(disc<0)continue;
        const t=-d-Math.sqrt(disc), nx=(u+t*dx)/radius,ny=(v+t*dy)/radius;
        if(nx*sx>=0 && ny*sy>=0)consider(t,nx,ny,r);
      }
    }
    return hit;
  }
  function reflect(b,hit){
    if(hit.edge==='shield')b.shield=false;
    const dot=b.dx*hit.nx+b.dy*hit.ny;
    b.dx=hit.corner?-b.dx:b.dx-2*dot*hit.nx;
    b.dy=hit.corner?-b.dy:b.dy-2*dot*hit.ny;
    const length=Math.hypot(b.dx,b.dy);
    b.dx/=length;b.dy/=length;
  }
  function move(b,d){b.x+=b.dx*d;b.y+=b.dy*d;}
  function predict(){
    const b={...ball}, targets=new Set(bricks), path=[];
    for(let n=0;n<5 && targets.size;n++){
      const hit=impact(b,targets);
      move(b,hit.distance);path.push({x:b.x,y:b.y,brick:!!hit.brick});
      if(hit.edge==='exit')break;
      if(hit.brick)targets.delete(hit.brick);
      reflect(b,hit);
    }
    prediction=path;
  }
  function aim(a){
    angle=Math.max(-1.18,Math.min(1.18,a));
    phase='aim';ball={...start,dx:Math.sin(angle),dy:-Math.cos(angle),shield:true,age:0};
    trail=[];predict();stats();
  }
  function fire(){
    if(phase!=='aim')return;
    pointer=null;phase='flight';shots--;stats();
  }
  function flash(x,y,color){
    if(reduce)return;
    for(let i=0;i<13;i++){
      const a=rand()*Math.PI*2, speed=40+rand()*130;
      sparks.push({x,y,vx:Math.cos(a)*speed,vy:Math.sin(a)*speed,color,life:.18+rand()*.25});
    }
  }
  function update(dt){
    for(const s of sparks){s.life-=dt;s.x+=dt*s.vx;s.y+=dt*s.vy;s.vy+=dt*215;}
    sparks=sparks.filter(s=>s.life>0);
    if(phase!=='flight')return;
    ball.age+=dt;
    let distance=dt*460;
    for(let i=0;i<10 && distance>epsilon;i++){
      const hit=impact(ball,bricks);
      if(hit.distance>distance){move(ball,distance);break;}
      move(ball,hit.distance);distance-=hit.distance;
      if(hit.edge==='exit'){if(shots)aim(angle);else finish(false);return;}
      reflect(ball,hit);
      if(hit.brick){
        const r=hit.brick;
        bricks.splice(bricks.indexOf(r),1);cleared++;remaining--;
        flash(r.x+r.w/2,r.y+r.h/2,r.color[0]);stats();
        if(!remaining){finish(true);return;}
      }else if(hit.edge==='shield'){flash(ball.x,ball.y,'#62ffdb');stats();}
    }
    trail.push({x:ball.x,y:ball.y});if(trail.length>13)trail.shift();
    // Near-horizontal reflections can otherwise stay between side walls forever.
    if(ball.age>9){if(shots)aim(angle);else finish(false);}
  }
  function line(x,y,u,v,color,size=1){
    g.strokeStyle=color;g.lineWidth=size;g.beginPath();g.moveTo(x,y);g.lineTo(u,v);g.stroke();
  }
  function dot(x,y,r,color){
    g.fillStyle=color;g.beginPath();g.arc(x,y,r,0,Math.PI*2);g.fill();
  }
  function star(x,y,r,color){
    g.fillStyle=color;
    g.fillRect(x-r,y-r*.15,r*2,r*.3);g.fillRect(x-r*.15,y-r,r*.3,r*2);
    g.fillRect(x-r*.35,y-r*.35,r*.7,r*.7);
  }
  function glow(color,blur){g.shadowColor=color;g.shadowBlur=blur;}
  function background(t){
    g.fillStyle=sky;g.fillRect(0,0,width,height);
    g.fillStyle=haze;g.fillRect(0,0,width,height);
    for(const [x,y,phase] of stars){
      g.globalAlpha=.52+.28*Math.sin(t*1.8+phase);
      if(phase>5.5)star(x,y,3,'#cbbaff');
      else{g.fillStyle='#9cb9ff';g.fillRect(x,y,1.6,1.6);}
    }
    g.globalAlpha=1;
    g.save();g.translate(312,301);g.rotate(-.38);
    const planet=g.createLinearGradient(-15,-42,15,34);
    planet.addColorStop(0,'#7251ba');planet.addColorStop(.65,'#3c2b7d');planet.addColorStop(1,'#272153');
    g.globalAlpha=.52;dot(0,0,41,planet);
    g.strokeStyle='#9b85d1';g.lineWidth=3;
    g.beginPath();g.ellipse(0,0,65,12,0,-.82,Math.PI+.82);g.stroke();
    g.restore();
    for(let i=-7;i<=7;i++)line(195+i*18,365,195+i*59,500,'#48479156');
    for(const y of [365,374,388,408,436,474])line(8,y,382,y,'#48479166');
    line(left,top,right,top,'#777bca',1.5);
    for(const x of [left,right]){
      line(x,top,x,floor,'#7976d0',1.5);
      for(let i=0;i<5;i++)line(x,23+i*99,x,51+i*99,'#70ebff',3);
    }
    if(ball.shield){
      glow('#4cf5e3',12);line(11,floor,379,floor,'#69faea',2);glow('transparent',0);
      for(let i=0;i<13;i++)line(18+i*28,483,34+i*28,483,'#2c9ba8',2);
    }
    g.fillStyle='#9da3de';g.textAlign='center';g.font='bold 11px monospace';
    g.fillText('✦   S T A R   /   0'+(level+1)+'   ✦',195,31);
  }
  function brick(r){
    const {x,y,w,h,color:[hi,lo]}=r;
    glow(lo,12);g.fillStyle=lo;g.fillRect(x+3,y,w-6,h);g.fillRect(x,y+3,w,h-6);glow('transparent',0);
    g.fillStyle=hi;g.fillRect(x+3,y,w-6,h-5);g.fillRect(x,y+3,w,h-10);
    g.fillStyle='#ffffffc0';g.fillRect(x+4,y+1,w-9,2);g.fillRect(x+4,y+4,5,2);
    g.fillStyle='#ffffff4d';g.fillRect(x+11,y+3,4,11);
    star(x+25,y+9,5,lo);
  }
  function render(t){
    background(t);
    bricks.forEach(brick);
    if(phase==='aim'){
      if(enabled){
        let p=start;
        prediction.forEach((next,i)=>{
          g.globalAlpha=1-i*.16;g.setLineDash([4,6]);g.lineDashOffset=-t*14;
          line(p.x,p.y,next.x,next.y,'#83ffe7',1.9);
          g.setLineDash([]);dot(next.x,next.y,4,next.brick?'#ffda71':'#92ffff');
          dot(next.x,next.y,2,'#1b2451');p=next;
        });
        g.globalAlpha=1;
      }
      g.save();g.translate(start.x,start.y);g.rotate(angle);
      g.fillStyle='#f6ffff';g.beginPath();g.moveTo(0,-33);g.lineTo(6,-20);g.lineTo(0,-23);g.lineTo(-6,-20);g.fill();
      g.fillStyle='#7f6dff';g.fillRect(-15,6,30,8);g.fillRect(-8,14,16,4);
      g.fillStyle='#68fff1';g.fillRect(-15,4,6,5);g.fillRect(9,4,6,5);
      g.restore();
    }
    for(const [i,p] of trail.entries()){g.globalAlpha=(i+1)/20;dot(p.x,p.y,(i+1)*.42,'#62fff6');}
    g.globalAlpha=1;
    glow('#85f5ff',20);dot(ball.x,ball.y,radius,'#fff');glow('transparent',0);
    for(const s of sparks){g.globalAlpha=Math.min(1,4*s.life);g.fillStyle=s.color;g.fillRect(s.x,s.y,4,4);}
    g.globalAlpha=1;
  }
  function point(e){
    const box=canvas.getBoundingClientRect();
    const x=(e.clientX-box.left)*width/box.width, y=(e.clientY-box.top)*height/box.height;
    aim(Math.atan2(x-start.x,Math.max(55,start.y-y)));
  }
  canvas.addEventListener('pointerdown',e=>{
    if(phase!=='aim'||pointer!==null||e.button!==0)return;
    pointer=e.pointerId;canvas.setPointerCapture(pointer);point(e);
  });
  canvas.addEventListener('pointermove',e=>{if(e.pointerId===pointer)point(e);});
  canvas.addEventListener('pointerup',e=>{if(e.pointerId===pointer){point(e);fire();}});
  canvas.addEventListener('pointercancel',()=>{pointer=null;});
  canvas.addEventListener('lostpointercapture',()=>{pointer=null;});
  canvas.addEventListener('keydown',e=>{
    if(phase!=='aim'||!['ArrowLeft','ArrowRight',' ','Enter'].includes(e.key))return;
    e.preventDefault();
    if(e.key.startsWith('Arrow'))aim(angle+(e.key==='ArrowLeft'?-1:1)*(e.shiftKey?.01:.045));
    else fire();
  });
  $('guide').onclick=()=>{
    enabled=!enabled;$('guide').setAttribute('aria-pressed',String(enabled));
    $('guide').querySelector('b').textContent=enabled?'开':'关';
  };
  $('retry').onclick=()=>reset(level);
  $('shoot').onclick=fire;
  $('next').onclick=()=>reset(remaining?level:(level+1)%levels.length);
  function frame(now){
    const dt=Math.min(.05,(now-(last??now))/1000);
    last=now;update(dt);render(reduce?0:now/1000);requestAnimationFrame(frame);
  }
  reset(0);requestAnimationFrame(frame);
})();
