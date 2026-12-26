import * as T from './vendor/three.module.min.js';
import {LENGTH, BRIDGE, road} from './coast-race.js';
import {createLandKit} from './coast-land.js';
import {createCityKit} from './coast-city.js';

function randomSequence(){
  let x=783219;
  return ()=>((x=Math.imul(1664525,x)+1013904223)>>>0)/4294967296;
}
function texture(width,height,draw){
  const c=document.createElement('canvas');c.width=width;c.height=height;
  draw(c.getContext('2d'),width,height,randomSequence());
  const t=new T.CanvasTexture(c); t.colorSpace=T.SRGBColorSpace;
  t.wrapS=t.wrapT=T.RepeatWrapping;
  return t;
}
function environment(map){
  const t=texture(1024,512,(c,w,h,r)=>{
    const g=c.createLinearGradient(0,0,0,h);
    const colors=map==='rain'?['#18265e','#355481','#5175b2','#643899','#148dcb','#212445','#050b1f']:
      map==='desert'?['#4a83ce','#8dccf7','#ffedcc','#ffd38a','#ffbb6a','#bd7041','#613420']:
      ['#5082c2','#81caff','#fff7df','#ff9655','#ffe8be','#3c4254','#0a1220'];
    [0,.24,.40,.49,.51,.56,1].forEach((k,i)=>g.addColorStop(k,colors[i]));
    c.fillStyle=g;c.fillRect(0,0,w,h);
    for(let i=0;i<95;i++){
      const x=r()*w,y=185+r()*72;
      c.fillStyle=map==='desert'?'#b66741':r()<.4?'#40516d':'#142338'; c.fillRect(x,y,6+r()*28,270-y);
      c.fillStyle=map==='rain'?(r()<.5?'#ff2784':'#1effff'):r()<.55?'#ffce78':'#aeebff'; c.fillRect(x,y,map==='rain'?8:2,270-y);
    }
    c.fillStyle='#ffffff';c.fillRect(12,134,430,9);c.fillRect(550,153,340,13);
    c.fillStyle=map==='rain'?'#fc23bc':'#f8b27a';c.fillRect(20,303,980,3);
    if(map==='rain'){
      c.fillStyle='#35dcff';c.fillRect(2,165,486,22);
      c.fillStyle='#ff319c';c.fillRect(520,147,505,18);
    }
  });
  t.mapping=T.EquirectangularReflectionMapping;
  return t;
}
const glsl=`
uniform sampler2D noiseMap;
uniform vec3 sun;
uniform float time;
varying vec3 world;
float n(vec2 p) {return texture2D(noiseMap,p/256.).r;}
float fbm(vec2 p){
  float f=0.;
  mat2 m=mat2(1.81,1.05,-1.05,1.81);
  f+=n(p)*.50;p=m*p;
  f+=n(p)*.26;p=m*p;
  f+=n(p)*.13;p=m*p;
  f+=n(p)*.07;p=m*p;
  return f+n(p)*.04;
}
`;
const nightSky=glsl+`
void main(){
  vec3 d=normalize(world-cameraPosition);
  float h=max(0.,d.y);
  float moon=length(d-sun);
  float f=fbm(d.xz/(h+.08)*vec2(3.,6.)+time*.042);
  float distant=pow(max(0.,sin(.82*time+.3)),140.);
  vec3 city=mix(vec3(.72,.22,.57),vec3(.08,.49,.71),smoothstep(-.45,.76,d.x));
  vec3 color=mix(city,vec3(.026,.044,.16),smoothstep(.0,.52,h));
  color+=vec3(.21,.23,.32)*exp(-4.*moon);
  color+=vec3(.35,.43,.48)*(1.-smoothstep(.039,.042,moon));
  color=mix(color,vec3(.067,.076,.18)+.22*distant,smoothstep(.21,.72,f)*.88);
  color+=.063*distant;
  for(int j=0;j<3;j++){
    float k=float(j);
    float peak=fbm(normalize(d.xz)*vec2(7.2,8.)+k*7.)*(.62-.085*k)-.067;
    color=mix(color,mix(vec3(.047,.068,.173),city,.32-.14*k),
      (1.-smoothstep(peak-.007,peak,h))*.91);
  }
  gl_FragColor=vec4(color,1.);
}`;
const desertSky=glsl+`
void main(){
  vec3 d=normalize(world-cameraPosition);
  float h=max(d.y,0.), ds=distance(d,sun);
  vec3 color=mix(vec3(1.,.806,.532),vec3(.22,.63,.862),smoothstep(.0,.42,h));
  color=mix(color,vec3(.032,.204,.464),smoothstep(.35,1.,h));
  float wisps=fbm(d.xz/(h+.05)*vec2(1.7,11.)+time*.009);
  color=mix(color,vec3(1.,.915,.78),.83*smoothstep(.55,.728,wisps)*smoothstep(.13,.28,h));
  color+=vec3(1.,.53,.19)*(.39*exp(-2.95*ds)+.37*exp(-10.*ds));
  color=mix(color,vec3(1.,1.,.884),1.-smoothstep(.055,.057,ds));
  for(int j=0;j<3;j++){
    float k=float(j);
    float f=fbm(normalize(d.xz)*vec2(8.,5.)+5.*k);
    float peak=.32*f-.036-.02*k+smoothstep(.51,.54,f)*.061;
    vec3 m=mix(vec3(.976,.677,.399),vec3(.644,.239,.131),.28*k)+.128*f;
    color=mix(color,m,(1.-smoothstep(peak-.004,peak,h))*.96);
  }
  gl_FragColor=vec4(color,1.);
}`;
function atmosphere(scene,map){
  const noise=texture(256,256,(c,w,h,r)=>{
    const a=c.createImageData(w,h);
    for(let i=0;i<w*h*4;i+=4){a.data[i]=Math.floor(256*r());a.data[i+3]=255;}
    c.putImageData(a,0,0);
  });
  noise.colorSpace=T.NoColorSpace;noise.minFilter=T.LinearFilter;
  const sun=new T.Vector3(.47,map==='desert'?.44:map==='rain'?.36:.151,-1).normalize();
  const uniforms={sun:{value:sun},time:{value:0},noiseMap:{value:noise}};
  const vertexShader=`varying vec3 world;
    void main(){
      vec4 p=modelMatrix*vec4(position,1.);world=p.xyz;
      gl_Position=projectionMatrix*viewMatrix*p;
    }`;
  const sky=new T.Mesh(new T.SphereGeometry(760,48,24),new T.ShaderMaterial({
    side:T.BackSide,depthWrite:false,uniforms,vertexShader,
    fragmentShader:map==='rain'?nightSky:map==='desert'?desertSky:glsl+`
    void main(){
      vec3 d=normalize(world-cameraPosition);
      float h=max(0.,d.y),ds=distance(d,sun);
      vec3 col=mix(vec3(1.,.59,.40),vec3(1.,.78,.57),smoothstep(.0,.13,h));
      col=mix(col,vec3(.32,.58,.78), smoothstep(.11,.51,h));
      col=mix(col,vec3(.043,.21,.48),smoothstep(.35,.95,h));
      vec2 q=d.xz/(h+.055);
      float f=fbm(q*vec2(2.,5.4)+time*.009);
      float f2=fbm(q*vec2(3.,12.)+time*.012);
      float cover=smoothstep(.40,.63,f*.76+f2*.24)*smoothstep(.035,.16,h);
      vec3 cloud=mix(vec3(1.,.83,.70),vec3(.69,.48,.58),smoothstep(.46,.68,f));
      col=mix(col,cloud,cover*.93);
      col+=vec3(1.,.39,.11)*(.45*exp(-3.4*ds)+.42*exp(-11.*ds));
      col+=vec3(1.,.90,.49)*.60*exp(-21.*ds);
      col=mix(col,vec3(1.,1.,.87),1.-smoothstep(.057,.059,ds));
      for(int i=0;i<3;i++){
        float j=float(i);
        float ridge=fbm(normalize(d.xz)*vec2(13.,9.)+j*7.)*(.18-j*.028)-.027-j*.009;
        vec3 m=mix(vec3(.85,.50,.49),vec3(.40,.37,.53),j*.38)+.18*exp(-ds*4.);
        col=mix(col,m,(1.-smoothstep(ridge-.004,ridge,h))*.8);
      }
      gl_FragColor=vec4(col,1.);
    }`
  }));
  scene.add(sky);
  if(map==='rain'||map==='desert'){
    const ground=new T.Mesh(new T.PlaneGeometry(1180,1180),new T.MeshBasicMaterial({color:map==='rain'?0x181c38:0xd99054}));
    ground.rotation.x=-Math.PI/2;ground.position.y=-3.2;scene.add(ground);
    return (camera,time)=>{
      sky.position.copy(camera.position);
      ground.position.x=camera.position.x;ground.position.z=camera.position.z;
      uniforms.time.value=time;
    };
  }
  const sea=new T.Mesh(new T.PlaneGeometry(1270,1270),new T.ShaderMaterial({uniforms,vertexShader,
    fragmentShader:glsl+`
    void main(){
      vec3 d=normalize(world-cameraPosition);
      float dist=distance(world,cameraPosition);
      vec2 p=world.xz;
      float wave=fbm(p*vec2(.62,3.4)+vec2(time*.3,time*.8));
      float glint=abs(normalize(d.xz).x-normalize(sun.xz).x+(wave-.5)*.51);
      vec3 col=mix(vec3(.045,.33,.44),vec3(.35,.74,.77),wave);
      col=mix(col,vec3(.88,.61,.58),smoothstep(0.,150.,dist)*.80);
      col+=vec3(1.,.61,.18)*exp(-glint*4.)*.71;
      col+=vec3(1.,.99,.79)*smoothstep(.60,.72,wave)*exp(-glint*2.);
      col=mix(col,vec3(1.,.69,.51),smoothstep(130.,600.,dist));
      gl_FragColor=vec4(col,1.);
    }`}));
  sea.rotation.x=-Math.PI/2;sea.position.y=-4;scene.add(sea);
  return (camera,time)=>{
    sky.position.copy(camera.position);
    sea.position.x=camera.position.x;sea.position.z=camera.position.z;
    uniforms.time.value=time;
  };
}
function asphalt(){
  const t=texture(1024,1024,(c,w,h,r)=>{
    const img=c.createImageData(w,h);
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){
      const i=(y*w+x)*4;
      const lane=(x-64)%224;
      const rubber=(Math.exp(-(((lane-59)/17)**2))+Math.exp(-(((lane-164)/17)**2)))*11;
      const v=68+r()*38+(r()<.04?r()*62:0)+2*Math.sin(x*.15)+2*Math.cos(y*.051)-rubber;
      img.data[i]=v;img.data[i+1]=v+5;img.data[i+2]=v+13;img.data[i+3]=255;
    }
    c.putImageData(img,0,0);
    c.fillStyle='#e8edf0';
    for(const x of [54,960])c.fillRect(x,0,10,h);
    for(const x of [283,731])for(const y of [8,520])c.fillRect(x,y,10,184);
    c.fillStyle='#fdc966';
    for(const x of [499,517])c.fillRect(x,0,8,h);
    for(let i=0;i<1400;i++){
      c.fillStyle='rgba(29,32,46,'+r()*.45+')';
      c.fillRect(r()*w,r()*h,r()*3,r()*45);
    }
    for(let side=0;side<2;side++)for(let i=0;i<8;i++){
      c.fillStyle=i%2?'#e45a36':'#f4dcae';
      c.fillRect(side?1003:0,128*i,21,128);
    }
    for(let i=0;i<15000;i++){
      c.fillStyle='rgba(20,21,42,.19)';
      c.fillRect(r()*w,r()*h,1+r()*3,1+r()*5);
    }
  });
  t.anisotropy=8;return t;
}
function sandPaving(){
  const map=texture(1024,1024,(c,w,h,r)=>{
    const img=c.createImageData(w,h);
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){
      const i=(y*w+x)*4, phase=Math.floor((x+142)/252)*1.6;
      const offset=7*Math.sin(y*Math.PI/512+phase)+1.7*Math.sin(y*Math.PI/256-phase);
      const lane=(x+offset+143)%252;
      const groove=Math.min(Math.abs(lane-74),Math.abs(lane-179));
      const track=Math.exp(-((groove/8.2)**2))*(.1+.078*Math.sin(.54*y-.13*x)**2);
      const ripple=Math.sin(x*.03+.081*y+Math.sin(.015*y)*2)*.025;
      const wash=Math.abs(x-512)/512;
      const v=.852+.307*(r()-.5)-track+ripple+.094*wash**4;
      img.data[i]=245*v;img.data[i+1]=166*v;img.data[i+2]=91*v;img.data[i+3]=255;
    }
    c.putImageData(img,0,0);
    for(let i=0;i<4300;i++){
      c.fillStyle=r()<.5?'rgba(110,52,31,.32)':'rgba(255,217,131,.33)';
      const x=r()*w;
      c.fillRect(x,r()*h,1+r()*2+4*(Math.abs(x-512)/512)**6,1+r()*4);
    }
    for(const x of [15,1000])for(let i=0;i<h;i+=64){
      c.fillStyle=(i/64)%2?'#e45719':'#ffe6bb';c.fillRect(x,i,9,62);
    }
  });
  map.anisotropy=8;return map;
}
// Road-space reflections use the same repeating lamp spacing as the elevated
// strips. Distorted silhouettes and bright near-grazing highlights are evaluated
// directly on the curved road, with no second scene render on mobile.
function wetPaving(){
  const mat=new T.ShaderMaterial({
    uniforms:{paving:{value:asphalt()},time:{value:0}},
    vertexShader:`varying vec2 st; varying vec3 world;
    void main(){
      vec4 p=modelMatrix*vec4(position,1.);world=p.xyz;st=uv;
      gl_Position=projectionMatrix*viewMatrix*p;
    }`,
    fragmentShader:`uniform sampler2D paving;uniform float time;
    varying vec3 world;varying vec2 st;
    float streak(float d,float width) { return width/(width+d*d); }
    void main(){
      float dist=distance(world,cameraPosition);
      float x=st.x*2.-1.;
      float y=st.y*6.2831853;
      vec3 asphalt=pow(texture2D(paving,st).rgb,vec3(.4545));
      float grain=min(.24,texture2D(paving,st*vec2(.4,5.)+vec2(0.,time*.09)).b);
      float wet=sin(y*19.6+.4*sin(x*88.+time*4.))*grain*.22;
      float u=x+.013*sin(y*16.+time*2.)+wet;
      vec3 neons=mix(vec3(1.,.038,.48),vec3(.07,.828,1.),smoothstep(-.28,.29,x));
      vec3 base=asphalt*vec3(.34,.42,.64);
      float edge=streak(abs(u)-.944,.0043);
      float puddle=.82+.18*sin(13.*u+1.99*y+wet*9.);
      float lamp=streak(abs(u)-.659,.0024+.091*grain)*pow(.5+.5*sin(y+.93*x),3.)*puddle;
      float pool=streak(abs(.51*u+.027)-.093,.012)*pow(.5+.5*cos(y*2.+wet*4.),3.)*puddle;
      float flicker=.78+.22*cos(x*62.+wet*3.7);
      base+=neons*(edge*.89+lamp*.884)*flicker;
      base+=vec3(.32,.51,.79)*pool*(.38+grain*2.);
      base+=vec3(.84,.95,1.)*smoothstep(.42,.94,asphalt.r)*.74;
      base+=vec3(.059,.066,.15)*(1.-abs(u));
      gl_FragColor=vec4(mix(base,vec3(.155,.155,.31),smoothstep(42.,234.,dist)),1.);
    }`
  });
  mat.name='Rain-slick asphalt';
  return mat;
}
function roadSurface(scene,variant){
  const rain=variant==='rain',desert=variant==='desert';
  const paving=rain?wetPaving():new T.MeshStandardMaterial({color:0xffffff,map:desert?sandPaving():asphalt(),metalness:desert?0:.08,roughness:desert?.996:.59});
  const wall=new T.MeshLambertMaterial({color:0x938d87,side:T.DoubleSide});
  const walk=new T.MeshLambertMaterial({color:0xb69987,side:T.DoubleSide});
  const beach=new T.MeshLambertMaterial({color:0xe3b780,side:T.DoubleSide});
  const edge=new T.MeshPhongMaterial({color:0xd2dae3,side:T.DoubleSide});
  const strips=rain?[0xff177e,0x12e9fe].map(color=>new T.MeshBasicMaterial({color,side:T.DoubleSide})):[];
  if(rain){wall.color.set(0x282c50);walk.color.set(0x34375b);edge.color.set(0x5a7090);}
  const finish=texture(64,64,c=>{c.fillStyle='#191926';c.fillRect(0,0,64,64);c.fillStyle='#fcf4e4';c.fillRect(0,0,32,32);c.fillRect(32,32,32,32);});
  finish.repeat.set(10,1);
  const flag=new T.MeshBasicMaterial({map:finish});
  function strip(from,to,a,b,ay,by,material,repeat=16){
    const pos=[],uv=[],indices=[],steps=Math.ceil((to-from)/3);
    for(let i=0;i<=steps;i++){
      const s=from+(to-from)*i/steps;
      for(const [k,x,h] of [[0,a,ay],[1,b,by]]){
        const p=road(s,x);pos.push(p.x,p.y+h,p.z);uv.push(k,(s-from)/repeat);
      }
      const j=i*2;
      if(i)indices.push(j-2,j-1,j, j,j-1,j+1);
    }
    const g=new T.BufferGeometry();
    g.setAttribute('position',new T.Float32BufferAttribute(pos,3));g.setAttribute('uv',new T.Float32BufferAttribute(uv,2));
    g.setIndex(indices);g.computeVertexNormals();
    const m=new T.Mesh(g,material);m.receiveShadow=true;
    if(material===paving)m.userData.paving=true;
    scene.add(m);
  }
  for(let s=-120;s<LENGTH+300;s+=160){
    strip(s,s+160,-8,8,0,0,paving);
    for(const sign of [-1,1]){
      if(desert)continue;
      strip(s,s+160,7.98*sign,8.16*sign,0,.43,wall);
      strip(s,s+160,8.16*sign,8.44*sign,.43,.43,edge);
      strip(s,s+160,8.2*sign,8.2*sign,.64,.85,rain?strips[sign<0?0:1]:edge);
      if(rain)strip(s,s+160,7.98*sign,8.04*sign,.09,.178,strips[sign<0?0:1]);
    }
  }
  if(desert)dunes(scene);
  if(rain)for(const s of [-1,1])strip(-120,LENGTH+280,s*8.1,s*56,.13,-.72,walk);
  if(!desert&&!rain){
    for(const [a,b] of [[-120,990],[1230,LENGTH+285]]){
      strip(a,b,-8,-32,.12,-.25,walk);
      strip(a,b,-32,-50,-.25,-6,wall);
      strip(a,b,8,12,.12,.08,walk);
      strip(a,b,12,13,.08,-4.4,wall);
    }
    for(const [a,b] of [[-115,388],[650,886],[2010,2745]])strip(a,b,12,28,-2.5,-4.5,beach);
  }
  for(const d of [7,LENGTH])strip(d,d+1.5,-8,8,.022,.022,flag,1.5);
  return time=>{if(rain)paving.uniforms.time.value=time;};
}

function dunes(scene){
  const material=new T.MeshLambertMaterial({vertexColors:true,side:T.DoubleSide});
  const base=new T.Color(0xfbaf53), cap=new T.Color(0xffce7a);
  const widths=[7.96,9.1,11,14,17,20,24,28,32,37,42,48,55,61,67];
  for(const side of [-1,1])for(let start=-120;start<LENGTH+240;start+=160){
    const pos=[],indices=[],colors=[];
    for(let i=0;i<=40;i++){
      const s=start+i*4;
      for(const [k,w] of widths.entries()){
        const p=road(s,w*side);
        const wave=.5+.25*Math.sin(s*.063+w*.18*side)+.25*Math.cos(s*.042+w*.31);
        const ridge=Math.pow(wave,1.72);
        const y=k?-.102+.26*(w-8)*ridge:-.03;
        const color=base.clone().lerp(cap,ridge);
        const j=pos.length/3;
        pos.push(p.x,p.y+y,p.z);colors.push(color.r,color.g,color.b);
        if(i&&k)indices.push(j-1,j,j-widths.length,j-widths.length,j-widths.length-1,j-1);
      }
    }
    const g=new T.BufferGeometry();
    g.setAttribute('position',new T.Float32BufferAttribute(pos,3));
    g.setAttribute('color',new T.Float32BufferAttribute(colors,3));
    g.setIndex(indices);g.computeVertexNormals();
    const dune=new T.Mesh(g,material);dune.receiveShadow=true;scene.add(dune);
  }
}

function streetProps(map){
  const lamp=new T.Group(),post=new T.Group(),arrow=new T.Group();
  const metal=new T.MeshStandardMaterial({color:0x393a4a,metalness:.5,roughness:.3});
  const white=new T.MeshBasicMaterial({color:map==='rain'?0xa9faff:0xfff2bc});
  const block=(root,material,x,y,z,a,b,c)=>{
    const item=new T.Mesh(new T.BoxGeometry(a,b,c),material);item.position.set(x,y,z);root.add(item);return item;
  };
  block(lamp,metal,0,4,0,.135,8,.135);
  block(lamp,metal,1.3,8,0,2.9,.11,.14).rotation.z=.2;
  block(lamp,white,2.85,8.23,0,1.58,.12,.36);
  block(post,metal,0,.44,0,.14,.9,.15);
  block(post,new T.MeshBasicMaterial({color:map==='rain'?0xd1fbff:0xff7b35}),0,.76,.09,.16,.19,.04);
  block(arrow,metal,0,1,0,.15,2,.15);
  const sign=texture(128,128,c=>{
    c.fillStyle='#feda49';c.fillRect(0,0,128,128);
    c.beginPath();c.moveTo(21,0);c.lineTo(76,0);c.lineTo(120,64);c.lineTo(76,128);
    c.lineTo(21,128);c.lineTo(65,64);c.fillStyle='#121321';c.fill();
  });
  block(arrow,new T.MeshBasicMaterial({map:sign}),0,1.86,0,1.42,1.48,.09);
  if(map==='desert'){
    const flag=new T.Group(),post=new T.Group();
    block(post,metal,0,.56,0,.112,1.34,.112);
    block(post,new T.MeshBasicMaterial({color:0xffecbe}),0,1,.01,.156,.34,.142);
    block(post,new T.MeshBasicMaterial({color:0xff451a}),0,.94,.016,.167,.16,.157);
    block(flag,metal,0,2.85,0,.113,6.52,.113);
    const banner=texture(128,512,c=>{
      c.fillStyle='#ec4411';c.fillRect(0,0,128,512);
      c.fillStyle='#191c2b';c.fillRect(0,0,128,84);
      for(let y=0;y<3;y++)for(let x=0;x<5;x++){
        c.fillStyle=(x+y)%2?'#fef3d3':'#1f1a26';c.fillRect(26*x,26*y,26,26);
      }
      for(let y=123;y<485;y+=92){
        c.fillStyle='#ffedbc'; c.beginPath();c.moveTo(13,y+72);c.lineTo(64,y);c.lineTo(115,y+72);
        c.lineTo(64,y+43);c.closePath();c.fill();
      }
    });
    const cloth=new T.PlaneGeometry(1.16,4.67,5,12), a=cloth.attributes.position;
    for(let j=0;j<a.count;j++)a.setZ(j,.178*(a.getX(j)+.58)*Math.sin(2.7*a.getY(j)));
    const m=new T.Mesh(cloth,new T.MeshBasicMaterial({map:banner,side:T.DoubleSide}));
    m.position.set(.58,3.71,0);flag.add(m);
    return {post,flag,arrow};
  }
  if(map==='rain'){
    const signs={};
    for(const [key,primary,label,small] of [['arcade','#ff267d','夜航','NIGHT  RUN'],['metro','#36efff','山城','HILL  LINE'],['racer','#ffc055','雨速','RAIN  CLUB']]){
      const board=new T.Group();
      const ad=texture(256,768,c=>{
        c.fillStyle='#100e2e';c.fillRect(0,0,256,768);
        c.strokeStyle=primary;c.lineWidth=10;c.strokeRect(10,10,236,748);
        c.fillStyle=primary;c.fillRect(21,26,214,85);
        c.font='900 33px sans-serif';c.textAlign='center';c.fillStyle='#130829';c.fillText(small,128,81);
        c.font='900 172px sans-serif';c.shadowColor=primary;c.shadowBlur=28;c.fillStyle='#faffff';
        c.fillText(label[0],128,313);c.fillText(label[1],128,518);
        c.strokeStyle=primary;c.lineWidth=17;
        for(let y=574;y<717;y+=49){
          c.beginPath();c.moveTo(49,y+38);c.lineTo(128,y);c.lineTo(207,y+38);c.stroke();
        }
      });
      block(board,metal,0,10.84,0,4.73,14.25,.35);
      block(board,new T.MeshBasicMaterial({map:ad}),0,10.84,.232,4.58,14,.074);
      block(board,metal,0,3.4,0,.25,7.2,.25);
      signs[key]=board;
    }
    return {lamp,post,arrow,...signs};
  }
  return {lamp,post,arrow};
}
function streets(scene,map){
  const rnd=randomSequence();
  const kit={...createLandKit(T,map),...createCityKit(T,map),...streetProps(map)};
  const batches=new Map(),chunks=[];
  function place(name,s,x,scale=1,turn=0,y=0,sy=1){
    const p=road(s,x), item=new T.Object3D();
    item.position.set(p.x,p.y+y,p.z);item.rotation.y=-p.angle+turn;item.scale.set(scale,scale*sy,scale);item.updateMatrix();
    const slot=Math.floor(s/110);
    if(!batches.has(slot))batches.set(slot,new Map());
    const group=batches.get(slot);
    if(!group.has(name))group.set(name,[]);
    group.get(name).push(item.matrix);
  }
  if(map==='rain'){
    for(let s=-96;s<LENGTH+220;s+=8){
      for(const side of [-1,1])place('post',s,side*8.22);
      if(s>=966&&s<=1242){
        place('portal',s,0);
      }else if(s%16===0){
        const side=s%32===0?1:-1;
        place('lamp',s,side*8.91,1,side>0?Math.PI:0);
        place('bush',s+4,side*9.6,.89);
      }
      const curve=road(s).curve;
      if(Math.abs(curve)>.005)place('arrow',s,-8.55*Math.sign(curve),1,curve<0?Math.PI:0);
    }
    for(let s=-71,i=0;s<LENGTH+210;s+=32,i++){
      const hill=s>620&&s<950||s>1255&&s<1980;
      if(hill&&i%2===1)place('cliff',s,-39,.94,0,-3,.98+rnd()*.88);
      for(const side of [-1,1]){
        if(side<0&&hill)continue;
        const kind=['tower','hotel','shop','tower','hotel','shop','shop'][(i+side+1)%7];
        const facing=side>0?Math.PI:0;
        place(kind,s+(side>0?11:0),side*(23+rnd()*4),.93,facing,0,.88+rnd()*.58);
        if(!hill||i%3)place('tower',s-15,side*(48+rnd()*26),1.2,facing,-2,.73+rnd()*.92);
        if(i%2===(side>0?0:1))place(['metro','arcade','racer'][i%3],s+8,side*12.8,.94,-side*.28);
      }
    }
    for(const s of [56,66,76,2060,2070,2080,2610,2620,2630])place('portal',s,0);
  }else if(map==='desert'){
    for(let s=-96;s<LENGTH+220;s+=12){
      for(const side of [-1,1]){
        place('post',s,side*8.07);
        if(s%48===0)place('flag',s+4,side*9.48,.92+rnd()*.118,side*.31);
        if(rnd()<.48)place('cactus',s+2,side*(10+rnd()*5),.56+rnd()*.58,rnd()*6.28,-.13);
      }
      const turn=road(s).curve;
      if(Math.abs(turn)>.005)place('arrow',s+4,-8.4*Math.sign(turn),1.08,turn<0?Math.PI:0);
    }
    for(let s=-76,i=0;s<LENGTH+244;s+=31,i++){
      const canyon=s>595&&s<1010||s>1270&&s<2010;
      for(const side of [-1,1]){
        if(canyon||rnd()<.58)place('spire',s,side*((canyon?26:41)+rnd()*14),
          .81+rnd()*.36,.21*rnd(),-1,.68+rnd()*.85);
        if(i%3!==0)place('needle',s+9,side*(16+rnd()*7),.58+rnd()*.57,rnd()*6.28,-.76,.75+rnd()*.67);
      }
    }
    for(const s of [92,1030,1110,1190,1660,2460])place('arch',s,0);
  }else{
    for(let s=-100;s<LENGTH+220;s+=6){
      for(const side of [1,-1])place('post',s,side*8.22);
      if(Math.abs(s-BRIDGE)<122)continue;
      if((s+100)%36===0)place('lamp',s,-8.95);
      if(Math.abs(road(s).curve)>.005&&s%12===2){
        const dir=Math.sign(road(s).curve);
        place('arrow',s,-8.35*dir,1,dir<0?Math.PI:0);
      }
    }
    for(let s=-75;s<LENGTH+190;s+=15){
      if(Math.abs(s-BRIDGE)<129)continue;
      place('palm',s,-11-rnd()*2,.74+rnd()*.55,rnd()*6.28);
      place('bush',s+2,-10,.8+rnd()*.4);
      if(s<570||s>1950||s%45===0){
        place('palm',s+4,10.6,.72+rnd()*.48,rnd()*6.28);
        place('bush',s+5,11,.82);
      }
    }
    for(let s=-55,i=0;s<LENGTH+200;s+=32,i++){
      if(Math.abs(s-BRIDGE)<148)continue;
      if(s>580&&s<960||s>1260&&s<1980){
        if(i%2===0)place('cliff',s,-40,1,0,-2,.82+rnd()*.8);
      }else{
        const kind=['hotel','shop','tower','hotel','shop','shop','hotel','tower'][i%8];
        place(kind,s,-23,.89+rnd()*.17,0,0,.78+rnd()*.55);
        if(i%3!==0)place('tower',s-4,-52-rnd()*34,1+rnd()*.5,rnd()*.28,-2,.52+rnd()*.6);
      }
    }
    for(const s of [42,130,258,462,753,1010,1250,1550,1875,2050,2146,2224,2310,2450,2650,2800]){
      const offset=48+rnd()*36;place('marina',s,offset,1.3+rnd()*.7,rnd()*3,-road(s).y-4.04);
    }
    place('bridge',BRIDGE,0);
  }
  place('gantry',LENGTH,0);place('gantry',-9,0);
  for(const [slot,group] of batches){
    const chunk=new T.Group();
    chunk.userData.metres=slot*110+55;
    for(const [name,transforms] of group){
      const model=kit[name];
      model.updateMatrixWorld(true);
      model.traverse(part=>{
        if(!part.isMesh)return;
        const mesh=new T.InstancedMesh(part.geometry,part.material,transforms.length);
        for(const [i,m] of transforms.entries())mesh.setMatrixAt(i,new T.Matrix4().multiplyMatrices(m,part.matrixWorld));
        mesh.castShadow=name!=='bush'&&name!=='post'&&name!=='marina';
        mesh.receiveShadow=true;
        chunk.add(mesh);
      });
    }
    scene.add(chunk);chunks.push({chunk,at:slot*110+55});
  }
  return (s,detail)=>{
    for(const {chunk,at} of chunks){
      chunk.visible=at-s> -190&&at-s<(detail?610:430);
    }
  };
}
// Each drop travels in world space. Wrap the volume around the moving camera
// in the vertex shader so no CPU-side particle uploads are needed per frame.
function shower(scene,detail){
  const r=randomSequence(), pos=[];
  for(let i=0;i<(detail?5800:2800);i++){
    const x=r()*52,y=r()*27,z=r()*52;
    pos.push(x,y,z,x,y,z);
  }
  const geometry=new T.BufferGeometry();
  geometry.setAttribute('position',new T.Float32BufferAttribute(pos,3));
  const rain=new T.LineSegments(geometry,new T.ShaderMaterial({
    transparent:true,depthWrite:false,blending:T.AdditiveBlending,
    uniforms:{time:{value:0}},
    vertexShader:`uniform float time;varying float alpha;
      void main(){
        float t=mod(float(gl_VertexID),2.);
        vec3 size=vec3(52.,27.,52.);
        vec3 p=position+vec3(-3.6,-22.-.31*position.x,1.)*time;
        p=mod(p-cameraPosition,size)-.5*size;
        float d=length(p);
        alpha=(.055+.147*t)*smoothstep(1.4,4.,d)*(1.-smoothstep(14.,26.,d));
        p+=t*vec3(.106,.52+.006*position.z,-.025);
        gl_Position=projectionMatrix*viewMatrix*vec4(p+cameraPosition,1.);
      }`,
    fragmentShader:`varying float alpha;void main(){gl_FragColor=vec4(.72,.86,1.,alpha);}`
  }));
  rain.frustumCulled=false;rain.name='Rain';scene.add(rain);
  return time=>{rain.material.uniforms.time.value=time;};
}
export function createWorld(scene,renderer,detail,map='coast'){
  const rain=map==='rain',desert=map==='desert';
  scene.background=new T.Color(rain?0x202343:desert?0xf5ad5f:0xffa477);
  scene.fog=new T.FogExp2(rain?0x27274f:desert?0xf9ba72:0xfab698,rain?.0078:desert?.0053:detail?.00395:.0056);
  scene.environment=environment(map);
  scene.environmentIntensity=rain?.96:.54;
  const sky=atmosphere(scene,map);
  const ambient=new T.HemisphereLight(rain?0x87bcff:desert?0xe7f0ff:0xfff4ff,rain?0xff498c:desert?0xffb667:0xf1b8ad,rain?.91:1.35);
  const key=new T.DirectionalLight(rain?0x9ee5ff:desert?0xffeac2:0xffdfaa,rain?1.19:2.38);
  scene.add(ambient,key,key.target);
  const drops=rain?shower(scene,detail):null;
  const rim=rain?new T.DirectionalLight(0xfa258d,1.74):null;
  if(rim){rim.position.set(-3.4,1.8,1.3);scene.add(rim);}
  if(detail){
    renderer.shadowMap.enabled=true;
    renderer.shadowMap.type=T.PCFShadowMap;
    key.castShadow=true;key.shadow.mapSize.set(1536,1536);
    Object.assign(key.shadow.camera,{left:-31,right:31,top:24,bottom:-24,near:1,far:210});
    key.shadow.camera.updateProjectionMatrix();
    key.shadow.normalBias=.034;key.shadow.bias=-.00015;
  }
  const roadTime=roadSurface(scene,map);
  const scroll=streets(scene,map);
  return (camera,s,time)=>{
    const p=road(s+14);
    key.target.position.set(p.x,p.y,p.z);key.position.copy(key.target.position).add(new T.Vector3(52,44,-71));
    if(rain){
      drops(time);
      key.intensity=1.19+.84*Math.max(0,Math.sin(.82*time+.3))**140;
    }
    roadTime(time);sky(camera,time);scroll(s,detail);
  };
}
