// Vela S1 — local coordinates are metres. The car points towards -Z.
// Surface patches share a small number of indexed buffers, one per finish.
const { sin, cos, PI, abs, sqrt, max, min, hypot } = Math;
const tau = PI * 2;
const clamp = t => max(0, min(1, t));
const lerp = (a,b,t) => a + (b-a)*t;
const samples = (n,fn) => Array.from({length:n+1},(_,i)=>fn(i/n));
const cross = (a,b) => [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const norm = a => { const n=hypot(...a)||1;return a.map(x=>x/n); };
const sides = [-1,1];

function batch(T) {
  const pools = new Map();
  function patch(material,n,m,point) {
    if(!pools.has(material)) pools.set(material,{pos:[],idx:[]});
    const {pos,idx}=pools.get(material);
    for(let j=0;j<=m;j++)for(let i=0;i<=n;i++){
      const a=pos.length/3;
      pos.push(...point(i/n,j/m,i,j));
      if(i<n&&j<m)idx.push(a,a+1,a+n+1,a+n+1,a+1,a+n+2);
    }
  }
  function line(mat,points,radius,k=5) {
    // A parallel-transport frame avoids a twist at nearly vertical sections.
    let ref;
    const frames=points.map((p,i)=>{
      const q=points[max(i-1,0)], r=points[min(i+1,points.length-1)];
      const axis=norm(r.map((x,j)=>x-q[j]));
      ref ||= abs(axis[0])>.9?[0,1,0]:[1,0,0];
      const b=norm(cross(axis,ref)),a=cross(b,axis);
      ref=a;
      return [a,b];
    });
    patch(mat,k,points.length-1,(u,v,i,j)=>{
      const [a,b]=frames[j], t=tau*u;
      return points[j].map((x,h)=>x+radius*(a[h]*cos(t)+b[h]*sin(t)));
    });
  }
  function finish(group,name){
    for(const [mat,{pos,idx}] of pools){
      const g=new T.BufferGeometry();
      g.setAttribute('position',new T.Float32BufferAttribute(pos,3));
      g.setIndex(idx);
      g.computeVertexNormals();
      const mesh=new T.Mesh(g,mat);
      mesh.name=name+' · '+mat.name;
      group.add(mesh);
    }
    pools.clear();
  }
  return {patch,line,finish};
}

// Cubic interpolation through non-uniform design stations. It makes highlights
// run continuously over the fenders rather than breaking at every cross-section.
function loft(rows,x,i=1) {
  if(x<=rows[0][0])return rows[0][i];
  let n=1;
  while(n<rows.length-1&&rows[n][0]<x)n++;
  const a=rows[max(0,n-2)], b=rows[n-1], c=rows[n], d=rows[min(rows.length-1,n+1)];
  const h=c[0]-b[0],t=clamp((x-b[0])/h);
  return lerp(b[i],c[i],t*t*(3-2*t))+h*t*(1-t)*((1-t)*(c[i]-a[i])/(c[0]-a[0])-t*(d[i]-b[i])/(d[0]-b[0]));
}

// longitudinal station, half-beam, centre hood/deck, fender crown, belt line
const stations = [
  [-2.31,.904,.423,.517,.431],[-2.19,.951,.502,.597,.535],
  [-1.92,.991,.579,.749,.680],[-1.56,1.016,.646,.822,.792],
  [-1.32,1.015,.675,.828,.792],[-1.03,.994,.698,.796,.737],
  [-.67,.952,.724,.775,.680],[-.12,.935,.745,.765,.677],
  [.41,.952,.755,.794,.699],[.78,.996,.771,.853,.746],
  [1.17,1.032,.789,.896,.808],[1.49,1.038,.802,.896,.827],
  [1.83,1.033,.802,.876,.776],[2.13,1.008,.821,.863,.768],
  [2.31,.957,.855,.869,.795]
];
const width = z=>loft(stations,z);
const sweep = (z,t) => z - (z>0?.189:-.208)*clamp((abs(z)-1.78)/.53)**2*abs(t)**3.3;
function deck(z,t,h=0){
  const y=loft(stations,z,2), f=loft(stations,z,3), e=loft(stations,z,4);
  const edge=loft([[0,y],[.29,y-.007],[.53,y-.018],[.61,y-.013],
    [.76,lerp(y,f,.64)],[.878,f],[.962,lerp(f,e,.25)],[.996,lerp(f,e,.65)],[1,e]],abs(t));
  return [width(z)*t,edge+h,sweep(z,t)];
}
const axle = 1.403, hub=.358, arch=.396;
function hem(z) {
  const d=abs(abs(z)-axle);
  if(d<=arch)return hub+sqrt(max(0,arch*arch-d*d));
  return lerp(.137,hub,clamp(1-(d-arch)/.052)**2);
}
function flank(z,v,s,h=0){
  const y=loft(stations,z,4), floor=hem(z);
  const cut=(y-floor)*(.083*v+.061*sin(PI*v)**2);
  return [s*(width(z)+h-cut),lerp(y,floor,v),sweep(z,1)];
}

// Roof pillars follow the canopy. Window edges are evaluated on that same
// compound surface so that a moving camera never sees through a panel seam.
const canopy = [
  [-1.115,.786,.679,.702],[-.86,.808,.823,.725],[-.36,.825,1.112,.740],
  [-.12,.812,1.189,.751],[.18,.797,1.222,.765],[.50,.793,1.194,.783],
  [.81,.788,1.096,.797],[1.24,.746,.931,.817],[1.68,.677,.788,.817]
];
function cabin(z,t,h=0){
  const w=loft(canopy,z), y=loft(canopy,z,2), bottom=loft(canopy,z,3);
  const a=abs(t);
  const fall=loft([[0,0],[.42,.025],[.56,.061],[.65,.122],[.71,.213],[.86,.605],[1,1]],a);
  return [(w+h)*t,lerp(y,bottom,fall)+h,z];
}

function softMap(T,n,alpha) {
  const buf=new Uint8Array(n*n*4);
  for(let j=0,k=0;j<n;j++)for(let i=0;i<n;i++){
    const a=alpha(i/(n-1)*2-1,j/(n-1)*2-1);
    buf[k++]=255;buf[k++]=255;buf[k++]=255;buf[k++]=Math.round(255*clamp(a));
  }
  const map=new T.DataTexture(buf,n,n,T.RGBAFormat);
  map.magFilter=T.LinearFilter;
  map.minFilter=T.LinearFilter;
  map.needsUpdate=true;
  return map;
}

export function createCar(THREE,{color,detail=1,model='gt'}={}) {
  const rally=model==='rally', phantom=model==='phantom';
  color??=rally?0xf4f7fc:phantom?0x8c36ff:0xff5115;
  const T=THREE, hi=!!detail, root=new T.Group(), body=new T.Group();
  root.name=rally?'Vela RX':phantom?'Vela Phantom':'Vela S1';root.add(body);
  if(rally)body.position.y=.148;
  const standard=(name,color,metalness,roughness,envMapIntensity=1)=>new T.MeshStandardMaterial({
    name,color,metalness,roughness,envMapIntensity,side:T.DoubleSide
  });
  const luminous=(name,color)=>new T.MeshBasicMaterial({name,color,side:T.DoubleSide});
  const paint=standard('sunburst',color,.40,.194,1.04);
  if(hi)paint.emissive.set(color).multiplyScalar(.051);
  if(phantom){paint.emissive.set(color).multiplyScalar(.34);paint.roughness=.159;}
  if(rally){paint.metalness=.16;paint.roughness=.32;}
  const glass=standard('obsidian',0x142231,.84,.115,.55);
  const carbon=standard('carbon',0x20232c,.39,.38,.42);
  const dark=luminous('cavity',0x070912);
  const alloy=hi?standard('titanium',0xb2b7bd,.83,.228,.94):carbon;
  const trim=hi?standard('graphite',0x4e5057,.70,.275,.65):carbon;
  const leds=luminous('tail',0xff1238), headlight=luminous('xenon',0xedffff);
  const accent=phantom?luminous('ion blue',0x24eaff):rally?standard('ochre',0xff6614,.23,.423):paint;
  const {patch,line,finish}=batch(T);
  const n=hi?64:25;
  const lengths=samples(n,u=>lerp(-2.31,2.31,u));
  for(const s of sides){
    lengths.push(...samples(hi?22:9,t=>s*(axle+arch*cos(t*PI))),s*(axle-arch-.032),s*(axle+arch+.032));
  }
  lengths.sort((a,b)=>a-b);
  const ribs=hi?[0,.18,.29,.44,.53,.61,.69,.76,.83,.878,.92,.962,.98,.996,1]:[0,.52,.69,.875,.962,1];
  for(const s of sides){
    patch(paint,ribs.length-1,n,(u,v,i)=>deck(lerp(-2.31,2.31,v),ribs[i]*s));
    patch(paint,hi?6:2,lengths.length-1,(u,v,i,j)=>flank(lengths[j],u,s));
    patch(dark,1,lengths.length-1,(u,v,i,j)=>flank(lengths[j],1,s,-.29*u));
    // Shadowed return lip and slim, rolled edge over each wheel.
    for(const end of sides){
      const points=samples(hi?34:10,t=>flank(end*axle+arch*cos(PI*t),1,s,.002));
      line(rally?carbon:paint,points,rally?.046:.011,hi?6:3);
      if(hi) line(carbon,points.map(([x,y,z])=>[x-.009*s,y-.010,z]),.010);
    }
    // Rocker panel and a sculpted full-height cooling aperture.
    const sidePoint=(z,y,h=.002)=>flank(z,(loft(stations,z,4)-y)/(loft(stations,z,4)-hem(z)),s,h);
    patch(carbon,hi?14:4,2,(u,v)=>{
      const z=lerp(-1,1,u)-.063*v;
      return [s*(.963+.051*cos(u*tau)+.016*sin(PI*v)),.104+.068*v+.065*u**6,z];
    });
    line(accent,samples(12,u=>[s*(.964+.052*cos(u*tau)),.128+.05*u**6,lerp(-1,1,u)]),phantom?.018:.010);
    const scoop=(u,v,h)=>sidePoint(lerp(.058+.693*v,.948-.051*v,u),lerp(.616+.133*u,.202+.025*u,v),h);
    patch(dark,hi?9:3,6,(u,v)=>scoop(u,v,.011));
    patch(carbon,hi?9:3,3,(u,v)=>scoop(u,v*.24,.017));
    patch(paint,hi?12:6,5,(u,v)=>scoop(u,v*.19-.092,.003+.058*sin(v*PI)*sin(u*PI)**.62));
    if(hi){
      line(paint,samples(15,t=>scoop(.991,t,.022)),.026);
      for(let i=1;i<4;i++) line(trim,samples(7,t=>scoop(.22*i,t*.61+.215,.017)),.006);
      // Shut lines, door pull and indicator on the front cheek.
      line(dark,[...samples(10,t=>sidePoint(-.78+.15*t,.692-.472*t,.003)),
        ...samples(11,t=>sidePoint(-.595+1.072*t,.206,.004)),
        ...samples(9,t=>sidePoint(.486-.447*t,.221+.429*t,.004))],.0038,4);
      line(carbon,samples(8,u=>sidePoint(-.172+.181*u,.634+.014*u,.005)),.013);
      line(alloy,samples(8,u=>sidePoint(-.157+.148*u,.636+.012*u,.019)),.004);
      line(leds,samples(5,u=>sidePoint(-1.887-.112*u,.459-.011*u,.009)),.011);
      for(let i=0;i<3;i++){
        const at=-1.335+i*.061;
        patch(carbon,8,1,(u,v)=>deck(at-.064*u+v*.03,(.745+.181*u)*s,.005));
      }
      line(carbon,samples(24,u=>deck(-2.177+1.132*u,(.368+.225*u)*s,.005)),.004);
    }
    // Hood heat extractors and swept daytime running lights.
    patch(carbon,hi?13:4,3,(u,v)=>deck(-1.904+.669*u+.052*v,s*(.307+.136*u+v*.142*(1-.54*u)),.008));
    patch(glass,hi?12:5,hi?8:4,(u,v)=>deck(-2.307+.43*u+.069*v,s*(.549+.282*u+v*(.324-.221*u)),.009));
    line(headlight,samples(13,u=>deck(-2.237+.404*u,s*(.615+.290*u),.019)),.013);
    if(hi)for(let i=0;i<4;i++) line(headlight,samples(6,t=>deck(-2.253+.042*i+.056*t,s*(.69+.045*i+.088*t),.021)),.008);
  }
  patch(carbon,1,1,(u,v)=>[lerp(-.783,.783,u),.128,lerp(-2.08,2.08,v)]);
  // One-piece smoked roof, painted buttresses, and separate forward screen.
  patch(paint,hi?32:14,hi?36:15,(u,v)=>cabin(lerp(-1.115,1.68,v),u*2-1));
  const wind=(u,v)=>cabin(lerp(-1.079+.347*u*u,-.21+.054*u*u,v),u*lerp(.904,.635,v),.012);
  patch(glass,hi?26:10,hi?13:6,(u,v)=>wind(u*2-1,v));
  const hatch=(u,v)=>cabin(lerp(.482+.069*u*u,1.526-.128*u*u,v),u*lerp(.61,.744,v),.011);
  patch(glass,hi?18:8,hi?13:6,(u,v)=>hatch(u*2-1,v));
  for(const s of sides){
    const sideGlass=(u,v)=>cabin(lerp(-.155-.496*v,.492+.622*v,u),s*(.744+.229*v-.027*sin(PI*u)),.014);
    patch(glass,hi?22:9,hi?9:4,sideGlass);
    line(carbon,samples(hi?26:9,t=>sideGlass(t,1)),.011);
    if(hi){
      line(carbon,samples(13,t=>sideGlass(.782-.052*t,t)),.015);
      line(carbon,samples(13,t=>sideGlass(.865-.052*t,t)),.010);
      line(trim,samples(14,t=>sideGlass(t,0)),.006);
      line(carbon,samples(24,t=>wind(s,t)),.007);
      line(carbon,samples(21,t=>cabin(lerp(-.17,.532,t),s*.517,.002)),.003);
      // Stalks and the tapered painted outside mirror, with an inset glass face.
      line(carbon,[[.789*s,.817,-.514],[.913*s,.85,-.457],[.992*s,.898,-.442]],.022,8);
      const mirror=(u,v,k)=>[s*(.990+.135*u),.917+.018*u+.057*v*sqrt(max(0,1-u*u)),-.423+k*sqrt(max(0,(1-u*u)*(1-v*v)))];
      patch(paint,14,8,(u,v)=>mirror(u*2-1,v*2-1,-.116));
      patch(glass,14,8,(u,v)=>mirror(u*2-1,v*2-1,.012));
      line(carbon,samples(14,t=>mirror(t*2-1,-1,0)),.009);
    }
  }
  for(let j=0;j<(hi?6:3);j++){
    const t=.218+j*(hi?.135:.285);
    patch(carbon,hi?24:8,2,(u,v)=>{
      const [x,y,z]=hatch(u*2-1,t+.049*v);
      return [x,y+(.003+.027*v)*sin(PI*u)**.58,z];
    });
  }

  // Fascias close the fuselage along the exact swept front and rear boundaries.
  function face(t,y,d=0,end=1){
    const z=end*2.31, belt=loft(stations,z,4);
    const edge=flank(z,clamp((belt-y)/(belt-hem(z))),1)[0];
    return [t*lerp(width(z),edge,abs(t)**6),y,sweep(z,t)+end*d];
  }
  const tail=face, nose=(t,y,d)=>face(t,y,d,-1);
  for(const end of sides){
    const f=end>0?tail:nose, y=end>0?.759:.327;
    patch(carbon,n,hi?8:3,(u,v)=>f(2*u-1,lerp(.125,y,v)));
    patch(paint,n,hi?4:2,(u,v)=>f(2*u-1,lerp(y,deck(end*2.31,2*u-1)[1],v),.014*sin(v*PI)));
    patch(carbon,n,2,(u,v)=>f(2*u-1,.113+v*.03,.034*sin(v*PI)));
  }
  for(const s of sides){
    patch(dark,10,2,(u,v)=>nose(s*lerp(.55-.105*v,.876+.032*v,u),lerp(.157,.353,v),.007));
    line(paint,samples(9,u=>nose(s*(.546-.102*u),.147+.216*u,.02)),.026);
    line(paint,samples(14,u=>nose(s*(.428+.558*u),.144+.111*u**4,.024)),.019);
    line(headlight,samples(15,u=>nose(s*(.482+.407*u),.374+.048*u,.012)),.010);
    // Signature: a single rising light blade, splitting into layered slashes.
    const blade=(t,y,d)=>tail(s*t,.662+.057*t+.023*t**4+y,d);
    patch(glass,hi?27:10,3,(u,v)=>blade(u,.072*v-.057,.008));
    line(leds,samples(hi?24:11,t=>blade(t*.969,.002,.018)),.019,hi?8:4);
    line(phantom?accent:leds,samples(hi?16:7,t=>blade(.387+.523*t,-.032+.032*t**4,.021)),.008);
    if(hi){
      line(headlight,samples(26,t=>blade(t*.967,.005,.037)),.0032);
      for(let i=0;i<8;i++) {
        const at=.475+.053*i;
        patch(phantom?accent:leds,2,1,(u,v)=>blade(at+.026*u+.033*v,-.037-.031*v,.025));
      }
    }
    // Bumper returns fold around two deep mesh recesses.
    patch(paint,10,hi?12:4,(u,v)=>tail(s*(1-u*(.072+.028*v)),.146+.485*v,.038*sin(PI*u)));
    const vent=(u,v,d)=>tail(s*lerp(.314+.097*(1-v),.924-.068*(1-v),u),lerp(.306+.107*u,.566+.061*u,v),d);
    patch(dark,hi?13:6,2,(u,v)=>vent(u,v,.011));
    if(hi){
      // Small open cells read as mesh up close. Keep these off the opponent cars.
      for(let j=0;j<6;j++)for(let i=0;i<11;i++){
        const x=.047+.086*i+.037*(j%2), y=.102+.157*j;
        patch(carbon,6,1,(u,v)=>vent(x+(.039+v*.004)*cos(tau*u),y+(.081+v*.011)*sin(tau*u),.013));
      }
      for(let j=0;j<3;j++)line(carbon,samples(7,t=>vent(.824-.114*j+.06*t,t,.025)),.014);
      line(trim,samples(12,t=>vent(t,1,.021)),.007);
    }
    line(paint,samples(hi?17:8,t=>vent(t,0,.029)),.023,6);
    line(paint,samples(hi?16:8,t=>vent(t,1,.021)),.013);
    line(paint,samples(9,t=>vent(0,t,.024)),.022);
    line(leds,samples(6,t=>tail(s*(.927-.013*t),.227+.111*t,.045)),.013);
    line(accent,samples(16,t=>tail(s*(.539+.438*t),.157+.082*t**3,.013)),.013);
  }
  // Diffuser with a raised centre channel and alternate long and short fences.
  patch(dark,18,1,(u,v)=>tail((u*2-1)*(.657-.134*v),.111+.149*v,.009));
  for(let j=-4;j<=4;j++){
    const h=phantom?.275:abs(j)%2?.187:.239, reach=phantom?.207:.074;
    patch(carbon,2,1,(u,v)=>tail((j*.148)*(1-.168*v),lerp(.069+.049*u,h,v),.015+reach*(1-v)*u));
    if(hi)line(phantom&&j%2?accent:trim,samples(4,t=>tail((j*.148)*(1-.168*t),lerp(.114,h,t),.016+reach*(1-t))),.005);
  }
  // Recessed vanity plate and drawn glyphs avoid font-loading or canvas dependencies.
  patch(dark,1,1,(u,v)=>tail((u*2-1)*.303,.299+.177*v,.018));
  if(hi){
    const plate=(x,y)=>tail(x,y,.029);
    line(alloy,[plate(-.266,.327),plate(.266,.327),plate(.266,.455),plate(-.266,.455),plate(-.266,.327)],.004);
    const glyph={
      V:'004890',E:'90000898 0464',L:'000898',A:'08207098 1474',
      C:'90000898',O:'0008989000',S:'900004949808',T:'0090 4048',0:'0008989000 0890',1:'326068 3898',
      R:'08007091947404 4498',X:'0098 9008',N:'08009890',I:'0090 4048 0898'
    };
    function word(letters,w,h,y,mat,r){
      for(let i=0;i<letters.length;i++){
        const x=(i-(letters.length-1)/2)*w;
        for(const stroke of glyph[letters[i]].split(' ')){
          line(mat,stroke.match(/../g).map(([a,b])=>tail(x+(a/9-.5)*w*.698+(4-b)*h*.014,y+(4-b)/8*h,.034)),r,5);
        }
      }
    }
    word(rally?'RX01':phantom?'ION01':'COAST01',.063,.071,.391,phantom?accent:headlight,.0055);
    word('VELA',.082,.046,.558,alloy,.005);
    for(const s of sides)line(alloy,[plate(.244*s,.431),plate(.244*s,.438)],.006);
  }
  // Twin titanium exhaust bells.
  const pipes=[];
  for(const s of sides){
    const [cx,cy,cz]=tail(.728*s,.286,.042);
    pipes.push([cx,cy,cz]);
    const rings=(mat,coords)=>patch(mat,hi?32:11,coords.length-1,(u,v,i,j)=>{
      const [r,d]=coords[j];
      return [cx+cos(tau*u)*r*1.189,cy+sin(tau*u)*r,cz+d];
    });
    rings(carbon,[[.119,-.113],[.102,.008],[.084,.019]]);
    rings(alloy,[[.097,-.023],[.091,.045],[.08,.047],[.077,.018]]);
    rings(dark,[[.079,.044],[.068,.014],[0,.014]]);
    if(hi)rings(trim,[[.066,.022],[.061,.024]]);
  }
  // Gooseneck racing wing with visibly cambered upper and lower surfaces.
  if(!rally){
    const foil=(x,v,t=1)=>[x*.981,1.008+.034*x*x+.024*v+t*.018*sin(PI*v),1.856+.229*v+.068*x*x];
    for(const s of sides){
      patch(carbon,hi?14:5,hi?6:2,(u,v)=>foil(u*2-1,v,s));
      const support=(u,v)=>[s*lerp(.432,.523,v),.779+.251*v,lerp(1.779+.247*u,1.947+.136*u,v)];
      patch(carbon,1,1,support);
      if(hi)patch(carbon,1,1,(u,v)=>{
        const [x,y,z]=support(u,v);
        return [x-s*.014,y,z];
      });
      for(const j of [0,1])line(carbon,[support(j,0),support(j,1)],.017);
      patch(carbon,3,1,(u,v)=>[s*.981,.982+.114*v+.037*u,1.888+.319*u-.057*v]);
      line(paint,[[s*.981,1.096,1.831],[s*.981,1.133,2.15]],.010);
    }
    line(trim,samples(hi?22:9,u=>foil(2*u-1,1)),.009);
    line(leds,samples(9,u=>foil(.56*u-.28,1)),.012);
  }
  if(phantom){
    // High-mounted split-plane aerofoil, shoulder fins and underbody blades.
    const upper=(x,v,h)=>[x*1.137,1.26+.052*v+.114*x**4+h,1.774+.351*v+.173*x*x];
    for(const s of sides){
      patch(carbon,22,5,(u,v)=>upper(u*2-1,v,.024*s*sin(PI*v)));
      patch(carbon,2,1,(u,v)=>[s*(.51+.123*v),.834+.47*v,1.73+.228*u+.147*v]);
      patch(carbon,3,1,(u,v)=>[s*1.137,1.124+.097*u+.256*v,1.906+.413*u+.055*v]);
      line(accent,[upper(s,0,.013),upper(s,1,.012)],.011);
      patch(carbon,3,1,(u,v)=>[s*(1.01+.095*v),.143+.275*v,1.82+.292*u-.159*v]);
      for(let j=0;j<3;j++){
        patch(carbon,2,1,(u,v)=>[s*(.918+.14*v),.133+.104*v,.362+j*.174+.149*u+.193*v]);
      }
    }
    line(accent,samples(24,t=>upper(2*t-1,1,0)),.012);
    patch(carbon,28,1,(u,v)=>nose((u*2-1)*1.06,.113+.049*v,.074*(1-v)));
    line(accent,samples(23,t=>nose((2*t-1)*1.06,.111,.072)),.009);
  }
  if(rally){
    // Tubular expedition rack, roof-mounted spare secured by crossed straps,
    // raised undertray, mud flaps and a bank of four forward-facing lamps.
    for(const s of sides){
      line(carbon,[[s*.462,1.083,-.251],[s*.462,1.286,-.234],[s*.462,1.286,.694],[s*.462,1.055,.687]],.032,7);
      line(accent,[[s*.462,1.292,-.198],[s*.462,1.292,.654]],.017);
      line(carbon,[[s*.745,.121,-2.284],[s*.731,.441,-2.284],[s*.521,.53,-2.341],[0,.53,-2.364]],.036,7);
      line(carbon,[[s*.934,.163,-1.007],[s*.934,.117,-.868],[s*.934,.117,.875],[s*.934,.163,1.023]],.046,7);
      line(trim,[[s*.931,.085,-.889],[s*.931,.085,.889]],.036);
      line(carbon,[[s*.92,.147,2.18],[s*.686,.119,2.277],[s*.35,.119,2.378],[0,.138,2.378]],.032);
      patch(accent,1,1,(u,v)=>[s*(.745+.301*u),-.091+.311*v,1.928-.136*v]);
      for(let j=0;j<3;j++){
        patch(j===0?accent:carbon,4,3,(u,v)=>flank(-.531+j*.168+.103*u+.349*v,.131+.607*v,s,.012));
      }
    }
    for(let j=0;j<6;j++)line(carbon,[[-.467,1.27,-.207+j*.167],[.467,1.27,-.207+j*.167]],.021);
    const spare=(mat,r,h,k,l)=>patch(mat,hi?36:18,1,(u,v)=>{
      const radius=lerp(r,k,v);
      return [radius*cos(u*tau),1.28+lerp(h,l,v),.254+radius*sin(u*tau)];
    });
    spare(carbon,.318,.004,.333,.163);
    spare(carbon,.333,.163,.272,.186);
    spare(carbon,.272,.186,.218,.178);
    spare(alloy,.218,.178,.208,.157);
    spare(dark,.208,.157,0,.134);
    for(const s of sides){
      line(accent,[[s*.462,1.296,-.181],[s*.261,1.478,.013],[-s*.255,1.478,.504],[-s*.462,1.294,.684]],.021);
    }
    const amber=luminous('fog lamps',0xffdf83);
    for(let j=0;j<4;j++){
      const x=(j-1.5)*.244;
      patch(carbon,16,1,(u,v)=>[x+.109*cos(tau*u),.636+.109*sin(tau*u),-2.176-.157*v]);
      patch(amber,16,1,(u,v)=>[x+.095*v*cos(tau*u),.636+.095*v*sin(tau*u),-2.346+.011*v]);
      line(trim,samples(16,u=>[x+.102*cos(tau*u),.636+.102*sin(tau*u),-2.334]),.009);
      patch(dark,16,1,(u,v)=>[x+.107*v*cos(tau*u),.636+.107*v*sin(tau*u),-2.176]);
    }
  }
  finish(body,'coachwork');

  // Build one forged wheel and instance its shared geometry on the four hubs.
  const rubber=hi?standard('rubber',0x13131a,.015,.825,.25):dark;
  const wheel=batch(T), rotorTemplate=new T.Group(), wheels=[];
  const radial=(x,r,t)=>[x,r*cos(t),r*sin(t)];
  const lathe=(mat,profile,k=hi?52:16)=>wheel.patch(mat,k,profile.length-1,(u,v,i,j)=>radial(...profile[j],tau*u));
  lathe(rubber,[[-.151,0],[-.151,.31],[-.132,.35],[-.093,.357],
    [.087,.357],[.12,.35],[.144,.326],[.15,.297],[.146,.278],[.122,.269]]);
  if(rally){
    // Stepped tread blocks extend over the tyre shoulder.
    for(let i=0;i<(hi?32:17);i++){
      const angle=i*tau/(hi?32:17);
      for(const s of sides){
        wheel.patch(rubber,1,3,(u,v,j,k)=>radial(s*[.006,.106,.139,.136][k],[.361,.368,.343,.312][k],
          angle+u*(hi?.133:.238)+v*.055));
      }
    }
    lathe(accent,[[.149,.291],[.15,.299]]);
  }
  lathe(carbon,[[.125,.281],[.03,.264],[.022,0]]);
  lathe(alloy,[[.126,.278],[.151,.278],[.151,.269],[.14,.262]]);
  lathe(trim,[[.074,0],[.074,.218],[.059,.221],[.059,.036]]);
  lathe(carbon,[[.021,.069],[.125,.059],[.137,.046],[.137,0]],hi?28:10);
  if(hi){
    lathe(trim,[[.123,.263],[.143,.257],[.127,.25]]);
    lathe(alloy,[[.143,0],[.143,.029],[.136,.031]],6);
    lathe(rubber,[[.148,.305],[.154,.307],[.148,.311]]);
    for(let j=0;j<4;j++){
      const x=(j-1.5)*.047;
      lathe(dark,[[x-.005,.3575],[x+.005,.3575]]);
    }
    // Cross-drilled rotor and exposed fixed caliper behind the rotating spokes.
    for(let i=0;i<24;i++)for(let j=0;j<2;j++){
      const [x,y,z]=radial(.075,.175+j*.025,tau*(i+j*.35)/24);
      wheel.patch(dark,6,1,(u,v)=>[x,y+.005*v*cos(tau*u),z+.005*v*sin(tau*u)]);
    }
    const caliper=standard('ceramic',0xff8810,.25,.37);
    const brakeBlock=batch(T);
    brakeBlock.patch(caliper,10,10,(u,v)=>radial(.081+.021*cos(tau*v),.197+.044*sin(tau*v),1.09+u*.95));
    brakeBlock.line(carbon,[radial(.105,.198,1.36),radial(.105,.195,1.75)],.009);
    brakeBlock.finish(rotorTemplate,'calliper');
  }
  for(let i=0;i<5;i++){
    const a=tau*i/5;
    if(hi){
      wheel.line(dark,[radial(.136,.043,a),radial(.146,.043,a)],.008,6);
    }
    for(const s of hi?sides:[1]){
      const spoke=(u,v,x)=>radial(x+.048*u**2,.043+.232*u,a+.109*u+.286*s*u+(.118-.067*u)*v);
      wheel.patch(trim,hi?5:1,1,(u,v)=>spoke(u,2*v-1,.108));
      if(hi){
        wheel.patch(alloy,5,1,(u,v)=>spoke(u,.54+.46*v,.109));
        wheel.patch(carbon,5,1,(u,v)=>spoke(u,-1,.088+.02*v));
        wheel.patch(carbon,5,1,(u,v)=>spoke(u,1,.088+.02*v));
      }
    }
  }
  const rimTemplate=new T.Group();
  wheel.finish(rimTemplate,'wheel');
  const rollingRadius=rally?.415:hub;
  for(const s of sides)for(const end of sides){
    const pivot=new T.Group(), rim=rimTemplate.clone();
    pivot.add(rim,rotorTemplate.clone());
    pivot.position.set(s*(end>0?.866:.842),rollingRadius,end*axle);
    if(rally)pivot.scale.set(1.261,1.13,1.13);
    pivot.rotation.y=s<0?PI:0;
    root.add(pivot);
    wheels.push({pivot,rim,s,front:end<0});
  }

  // One texture combines a diffuse underbody pool and four darker tyre contacts.
  const shadowMap=softMap(T,hi?128:48,(u,v)=>{
    const x=abs(u)*1.65, z=abs(v)*2.92;
    const floor=(x/1.17)**5+(z/2.525)**7;
    const tyre=((x-.874)/.24)**2+((z-axle)/.417)**2;
    return .66*clamp(1.08-floor*.75)+.17*clamp(1.06-floor*2)+.54*clamp(1-tyre);
  });
  const shadow=new T.Mesh(new T.PlaneGeometry(3.30,5.84), new T.MeshBasicMaterial({
    name:'contact',map:shadowMap,color:0x090315,transparent:true,depthWrite:false,polygonOffset:true,polygonOffsetFactor:-1
  }));
  shadow.rotation.x=-PI/2;shadow.position.y=.016;
  root.add(shadow);

  let glow, halo, jets, flame;
  if(hi){
    const haloMap=softMap(T,64,(u,v)=>clamp(1-u*u-v*v)**3.5);
    glow=new T.MeshBasicMaterial({name:'brake bloom',map:haloMap,transparent:true,depthWrite:false,
      color:0xff0029,blending:T.AdditiveBlending,side:T.DoubleSide});
    halo=new T.Group();
    // Aligned quads preserve perspective even if the camera orbits the car.
    for(const x of [-.76,0,.76]){
      const p=new T.Mesh(new T.PlaneGeometry(1.56,.374),glow);
      p.position.set(...tail(x,.669+.047*abs(x),.071));
      p.rotation.y=x*.41;
      halo.add(p);
    }
    body.add(halo);
    flame=new T.MeshBasicMaterial({name:'plasma',color:0x42aaff,transparent:true,blending:T.AdditiveBlending,
      depthWrite:false,side:T.DoubleSide});
    jets=new T.Group();
    jets.position.z=pipes[0][2]+.046;
    const fire=batch(T);
    for(const [x,y] of pipes){
      for(let j=0;j<3;j++)fire.patch(flame,15,10,(u,v)=>{
        const r=(.081-.02*j)*(1-v**1.5)*(1+.115*sin(13*v));
        return [x+cos(tau*u)*r*1.14,y+sin(tau*u)*r+.048*v*v,v*(1.118-.274*j)];
      });
    }
    fire.finish(jets,'boost');
    body.add(jets);
  }
  let time=0;
  function update(dt=0,speed=0,steer=0,brake=0,nitro=0){
    time+=dt;
    const blend=1-Math.exp(-dt*9);
    body.rotation.x=lerp(body.rotation.x,-.014*brake+.009*nitro,blend);
    body.rotation.z=lerp(body.rotation.z,.017*steer*clamp(speed/22),blend);
    for(const {pivot,rim,s,front} of wheels){
      rim.rotation.x=(rim.rotation.x-speed*dt*s/rollingRadius)%tau;
      if(front)pivot.rotation.y=(s<0?PI:0)-steer*(.276-.184*clamp(speed/56));
    }
    leds.color.setRGB(1+.65*brake,.006+.041*brake,.033+.019*brake);
    if(hi){
      glow.opacity=.383+.598*brake;
      jets.visible=nitro>.023;
      jets.scale.z=.09+nitro*(.87+.126*sin(time*58)+.092*sin(time*105));
      flame.opacity=clamp(nitro*.497);
    }
  }
  update();
  return {root,update};
}
