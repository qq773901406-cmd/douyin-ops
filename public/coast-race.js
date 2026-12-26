// Arc length is measured along the road, independent of the rendered frame rate.
export const LENGTH = 2740, BRIDGE = 1110, LIMIT = 6.65;
export const clamp = (x,a,b)=>Math.min(b,Math.max(a,x));
export const mix = (a,b,t)=>a+(b-a)*t;
export const rivals = [0x14c6ce,0xfcf6dc,0x984cff,0xffc007,0x3254ed];
export const zones = [[0,'棕榈大道'],[630,'珊瑚湾'],[968,'赤潮大桥'],[1300,'峭壁弯道'],[1990,'游艇港'],[2460,'落日直道']];
const mapLabels={
  rain:['霓虹大道','雾岭','虹光桥','山城峭壁','天际街区','夜幕直道'],
  desert:['金沙起点','风蚀峡谷','红岩石门','雅丹弯道','流沙丘陵','烈日直道']
};
export function sector(s,map){
  const i=Math.max(0,zones.findLastIndex(([at])=>s>=at));
  return mapLabels[map]?.[i]??zones[i][1];
}
export function settings(url){
  const q=new URL(url).searchParams;
  const pick=(key,list)=>list.includes(q.get(key))?q.get(key):list[0];
  const map=pick('map',['coast','rain','desert']),car=pick('car',['gt','rally','phantom']),mode=pick('mode',['race','sprint','drift']);
  return {map,car,mode,recordKey:'doufeng.sunset.personal-best.v1'+(map==='coast'&&car==='gt'&&mode==='race'?'':'.'+[map,car,mode].join('.'))};
}
export function challenge(mode,r){
  if(mode==='drift')return {score:Math.floor(r.bestDrift),goal:'连续漂移 40 米',label:'最长漂移 '+Math.floor(r.bestDrift)+' 米',won:r.bestDrift>=40};
  if(mode==='sprint')return {score:r.time,goal:'限时 48 秒',label:'剩余 '+Math.max(0,48-r.time).toFixed(1)+' 秒',won:r.finished&&r.time<=48};
  return {score:r.time,goal:'沿海冲刺',label:'',won:r.position===1};
}
export function clock(t){
  const ms=Math.round(t*1000);
  return [Math.floor(ms/60000),Math.floor(ms/1000)%60].map(x=>String(x).padStart(2,'0')).join(':')+'.'+String(ms%1000).padStart(3,'0');
}
const coastHeadings = [
  [-250,0],[55,0],[211,.47],[420,-.63],[617,.39],[738,.17],[885,-.27],
  [980,0],[1240,0],[1380,.48],[1590,-.66],[1720,.13],[1830,.50],[2000,-.55],
  [2170,-.1],[2280,.44],[2450,-.26],[2610,0],[3200,0]
];
// The three routes share a start grid and a straight span for the landmarks.
// Different corner radii and elevation profiles affect both scenery and tyre slip.
const routes={
  coast:coastHeadings,
  rain:[[-250,0],[55,0],[215,-.54],[353,.32],[505,-.31],[713,.73],[890,-.32],
    [980,0],[1240,0],[1360,-.38],[1510,.49],[1690,-.61],[1890,.54],[2125,-.50],
    [2245,.02],[2390,-.42],[2520,.31],[2640,0],[3200,0]],
  desert:[[-250,0],[98,0],[305,.59],[543,-.74],[781,.47],[980,0],[1240,0],[1450,-.71],
    [1660,.58],[1790,.31],[1940,.56],[2140,-.49],[2300,.29],[2430,-.43],[2590,0],[3200,0]]
};
let headings=coastHeadings;
function yaw(s){
  const i=Math.max(1,headings.findIndex(([d])=>d>=s));
  const [a,a0]=headings[i-1], [b,b0]=headings[i];
  return mix(a0,b0,.5-.5*Math.cos(Math.PI*clamp((s-a)/(b-a),0,1)));
}
function level(s){
  const hump=(a,b,h)=>s<a||s>b?0:h*Math.sin((s-a)*Math.PI/(b-a))**2;
  if(headings===routes.rain)return hump(145,938,26)+hump(1250,1710,15)+hump(1720,2440,23);
  if(headings===routes.desert)return hump(270,600,7)+hump(600,925,11)+hump(1250,2180,19)+hump(2240,2600,9);
  return hump(160,690,8)+hump(660,965,3)+hump(1260,2030,25)+hump(2130,2610,7);
}
const path = [];
export function selectTrack(map){
  headings=Object.hasOwn(routes,map)?routes[map]:coastHeadings;
  path.length=0;
  for(let s=-250,x=0,z=250;s<=3200;s++){
    path.push({x,z,y:level(s),angle:yaw(s),grade:level(s+.5)-level(s-.5),curve:yaw(s+.5)-yaw(s-.5)});
    const dir=yaw(s+.5);
    x+=Math.sin(dir);z-=Math.cos(dir);
  }
}
selectTrack('coast');
export function road(s,offset=0){
  const n=clamp(s+250,0,path.length-1.001),i=Math.floor(n),a=path[i],b=path[i+1],t=n-i;
  const angle=mix(a.angle,b.angle,t);
  return {x:mix(a.x,b.x,t)+offset*Math.cos(angle), y:mix(a.y,b.y,t),z:mix(a.z,b.z,t)+offset*Math.sin(angle),angle,
    grade:mix(a.grade,b.grade,t),curve:mix(a.curve,b.curve,t)};
}
export function grid(){
  return {s:0,x:0,v:0,lateral:0,steer:0,drift:0,boost:0,fuel:75,time:0,hit:0,
    passed:0,bestDrift:0,chain:0,finished:false,position:6,brake:0,
    cars:rivals.map((_,i)=>({s:14+i*12,x:[-3.6,2.4,-1.4,4.5,0][i],v:0,passed:false}))};
}
export function step(p,input,dt){
  if(p.finished)return [];
  const events=[];
  const steer=clamp(input.steer||0,-1,1),curve=road(p.s+3).curve;
  const sliding=!!input.drift&&p.v>22&&Math.abs(steer)>.16;
  const turbo=!!input.boost&&p.fuel>0&&p.v>8&&!input.brake;
  p.time+=dt;
  p.hit=Math.max(0,p.hit-dt);
  p.steer=mix(p.steer,steer,1-Math.exp(-dt*9));
  p.drift=mix(p.drift,sliding?Math.sign(steer):0,1-Math.exp(-dt*6));
  p.boost=mix(p.boost,turbo?1:0,1-Math.exp(-dt*9));
  p.brake=input.brake||sliding?1:0;
  const target=input.brake?0:turbo?89:sliding?48:64;
  const accel=input.brake?-28:p.v<target?(turbo?21:6+8*(1-p.v/66)):-13;
  p.v=clamp(p.v+accel*dt,0,90);
  if(p.v>target&&accel>0)p.v=target;
  if(turbo)p.fuel=Math.max(0,p.fuel-dt*31);
  if(sliding){
    p.chain+=p.v*dt;p.bestDrift=Math.max(p.bestDrift,p.chain);
    if(!turbo)p.fuel=Math.min(100,p.fuel+dt*22);
  }else p.chain=0;
  const desired=p.steer*Math.min(p.v*.48,13)+(p.drift*2.6)-curve*p.v*p.v*.245;
  p.lateral=mix(p.lateral,desired,1-Math.exp(-dt*(sliding?4.1:7.5)));
  p.x+=p.lateral*dt;
  if(Math.abs(p.x)>LIMIT){
    p.x=Math.sign(p.x)*LIMIT;
    p.lateral*=-.45;
    if(p.hit<=0){p.v*=.74;p.hit=.55;events.push('wall');}
    p.v=Math.max(0,p.v-8*dt);
  }
  p.s+=p.v*dt;
  for(const [i,c] of p.cars.entries()){
    const pursuit=clamp((p.s-c.s)/42,0,1);
    const goal=51+i*3.35-Math.abs(road(c.s+28).curve)*660+pursuit*(7+i*.62);
    c.v=Math.min(goal,c.v+dt*(8+i*.6));
    c.s+=c.v*dt;
    // Rivals choose a free side before catching up rather than ramming the player.
    const gap=p.s-c.s;
    if(gap<26&&gap>3.9&&c.v>p.v-.5&&Math.abs(c.x-p.x)<3.2){
      const safe=c.x>3?-1:c.x< -3?1:Math.sign(c.x-p.x)||1;
      c.x+=safe*dt*5.2;
    }else c.x+=Math.cos(c.s*.018+i*3)*dt*.48;
    c.x=clamp(c.x,-5.1,5.1);
    const dz=c.s-p.s,dx=p.x-c.x;
    if(Math.abs(dz)<4.4&&Math.abs(dx)<1.95){
      const side=Math.sign(dx)||1;
      p.x=clamp(c.x+side*1.96,-LIMIT,LIMIT);
      p.lateral=side*4;
      if(!c.contact&&p.hit<=0){p.hit=.38;p.v*=.86;events.push('bump');}
      c.contact=true;
    }else if(Math.abs(dz)>5.4||Math.abs(dx)>2.5)c.contact=false;
    if(dz<0&&!c.passed){
      c.passed=true;p.passed++;
      const close=Math.abs(dx)<3.6&&p.hit<=0;
      p.fuel=Math.min(100,p.fuel+(close?30:12));events.push(close?'close':'pass');
    }
  }
  p.position=1+p.cars.filter(c=>c.s>p.s).length;
  if(p.s>=LENGTH){p.time-=(p.s-LENGTH)/p.v;p.finished=true;p.s=LENGTH;events.push('finish');}
  return events;
}
// A deterministic driver powers the attract reel. Demo runs never enter the leaderboard.
export function driver(p,mode='race'){
  const c=p.cars.find(c=>c.s>p.s-12&&c.s-p.s<42&&Math.abs(c.x)<2.8);
  const goal=p.s<33?0:p.s<175?-4.3:c?(c.x>0?-3.4:3.4):0;
  const bend=road(p.s+p.v*.17).curve;
  const steer=clamp((goal-p.x)*.19-p.lateral*.019+bend*p.v*p.v*.019,-1,1);
  const drift=mode==='drift'?Math.abs(bend)>.0044&&Math.abs(steer)>.26:
    mode!=='sprint'&&Math.abs(bend)>.0068&&Math.abs(steer)>.35;
  return {steer,drift,boost:p.fuel>1&&Math.abs(bend)<.002&&(p.s<155||p.s>964&&p.s<1230||p.s>2060)};
}
export function snapshot(p){
  return {...p,cars:p.cars.map(c=>({...c}))};
}
