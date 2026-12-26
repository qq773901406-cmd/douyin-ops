// Only imported by the isolated WebGL recorder. These passes use the same
// camera, instanced scenery, track spline and moving car as the finished game.
const clamp=x=>Math.max(0,Math.min(1,x));
const ease=x=>{x=clamp(x);return x*x*(3-2*x);};

function drawing(T,road){
  const group=new T.Group();
  const paper=new T.GridHelper(840,140,0x4388a1,0x296184);
  group.add(paper);
  const tracks=[];
  function line(offset,width,color,dashed,height=.08){
    const points=[],centre=[],indices=[];
    for(let i=0;i<=2810;i++){
      const s=i-24,origin=road(s);
      for(const side of [-1,1]){
        const p=road(s,offset+width*.5*side);
        points.push(p.x,p.y+height,p.z);
        centre.push(origin.x,origin.y+height,origin.z);
      }
      if(i&&(!dashed||i%8<4)){
        const k=i*2;indices.push(k-2,k-1,k,k,k-1,k+1);
      }
    }
    const ribbon=new T.BufferGeometry();
    ribbon.setAttribute('position',new T.Float32BufferAttribute(points,3));ribbon.setIndex(indices);
    const mesh=new T.Mesh(ribbon,new T.MeshBasicMaterial({color,side:T.DoubleSide}));
    mesh.frustumCulled=false;group.add(mesh);
    if(offset||width>1)tracks.push({mesh,points,centre,position:ribbon.getAttribute('position')});
  }
  line(0,16,0x19506a,false,0);
  line(0,.52,0xffc453,false);
  const stations=new T.InstancedMesh(new T.RingGeometry(.47,.83,24),new T.MeshBasicMaterial({color:0xffde81,
    side:T.DoubleSide}),140);
  for(let i=0;i<stations.count;i++){
    const p=road(i*20);
    const matrix=new T.Matrix4().makeRotationX(-Math.PI/2);
    matrix.setPosition(p.x,p.y+.12,p.z);stations.setMatrixAt(i,matrix);
  }
  group.add(stations);
  for(const sign of [1,-1]){
    line(sign*7.94,.23,0x86f2ff,false);
    line(sign*4,.15,0x64c5db,true);
  }
  group.visible=false;
  return {group,place(s,pan){
    const point=road(s);
    paper.position.set(Math.round(point.x/6)*6,point.y-12,Math.round(point.z/6)*6);
    for(const {mesh,position,centre,points} of tracks){
      // A sliding station along the centreline controls the actual width of
      // each cross section. The finished ribbon matches the in-game road.
      mesh.visible=pan>.07;
      if(!mesh.visible)continue;
      for(let i=0;i<position.array.length;i+=6){
        const width=ease((pan-.12)*3.1-(i/6-24-s)/100);
        for(let j=i;j<i+6;j++)position.array[j]=centre[j]+(points[j]-centre[j])*width;
      }
      position.needsUpdate=true;
    }
  }};
}

function setup({T,scene,car,road}){
  const hero=new Set();
  car.traverse(o=>hero.add(o));
  const chunks=scene.children.filter(o=>Number.isFinite(o.userData.metres));
  const solid=(color,extra)=>new T.MeshBasicMaterial({color,side:T.DoubleSide,...extra});
  const clay=color=>new T.MeshLambertMaterial({color,side:T.DoubleSide});
  const base=color=>solid(color,{polygonOffset:true,polygonOffsetUnits:2,polygonOffsetFactor:2});
  const grid=color=>solid(color,{wireframe:true});
  const blank=base(0x0b2940),body=base(0x643023),paving=base(0x13334d);
  const lines=grid(0x57cddb),carLines=grid(0xffc864),roadLines=grid(0x3c809e);
  const porcelain=clay(0xe2decd),tyre=clay(0x282e3e),asphalt=clay(0x81949d),model=clay(0xfa4c1c);
  const plan=drawing(T,road);
  scene.add(plan.group);
  const palette={
    paper:new T.Color(0x081d32),haze:new T.FogExp2(0x0c2e45,.0098),
    studio:new T.Color(0xdbe2dd),mist:new T.FogExp2(0xdbe2dd,.009)
  };
  return ({scene,renderer,camera,race,shot})=>{
    const {pass,pan}=shot,blue=pass!=='clay',route=pass==='plan';
    const state={background:scene.background,fog:scene.fog,environment:scene.environment};
    const shadows=renderer.shadowMap.enabled,clear=renderer.autoClear;
    const changed=[],hidden=[],raised=[],lights=[];
    try{
      for(const chunk of chunks){
        if(!chunk.visible)continue;
        if(route){hidden.push(chunk);chunk.visible=false;continue;}
        if(shot.build){
          const distance=chunk.userData.metres-race.s;
          const size=ease(.13+1.5*pan-clamp(distance/260)*.6);
          raised.push(chunk);
          chunk.position.y=-44*(1-size);
        }
      }
      scene.traverseVisible(o=>{
        if(!blue&&o.isLight){
          lights.push([o,o.color.clone(),o.intensity,o.groundColor?.clone()]);
          o.color.set(o.isHemisphereLight?0xd8edff:0xffebd6);
          o.groundColor?.set(0xd2c8bb);
          o.intensity=o.isHemisphereLight?1.7:o.castShadow?2.1:.45;
        }
        if(!o.material)return;
        const surface=o.userData.paving,carPart=hero.has(o);
        if(!o.isMesh||o.material.transparent||o.material.isShaderMaterial&&!surface||
          o.geometry.type==='PlaneGeometry'&&!carPart||route&&!carPart){
          o.visible=false;hidden.push(o);return;
        }
        const dark=o.material.color?.getHex()<0x303030;
        changed.push([o,o.material,carPart?carLines:surface?roadLines:lines]);
        o.material=blue?(carPart?body:surface?paving:blank):(carPart?(dark?tyre:model):surface?asphalt:porcelain);
      });
      scene.background=blue?palette.paper:palette.studio;
      scene.fog=blue?palette.haze:palette.mist;
      scene.environment=null;
      renderer.shadowMap.enabled=!blue&&shadows;
      if(route){plan.place(race.s,pan);plan.group.visible=true;}
      renderer.render(scene,camera);
      if(blue){
        // Depth from the opaque pass hides all edges behind visible faces.
        plan.group.visible=false;renderer.autoClear=false;scene.background=null;
        for(const [mesh,,wire] of changed)mesh.material=wire;
        renderer.render(scene,camera);
      }
    }finally{
      for(const [mesh,material] of changed)mesh.material=material;
      for(const object of hidden)object.visible=true;
      for(const group of raised)group.position.y=0;
      for(const [light,color,intensity,ground] of lights){
        light.color.copy(color);light.intensity=intensity;
        if(ground)light.groundColor.copy(ground);
      }
      plan.group.visible=false;
      Object.assign(scene,state);
      renderer.shadowMap.enabled=shadows;renderer.autoClear=clear;
    }
  };
}

export function modelPass(){
  let draw;
  return frame=>{
    const {scene,renderer,camera,shot}=frame;
    if(shot.pass==='game')return renderer.render(scene,camera);
    draw??=setup(frame);
    const cut=Math.round(shot.width*shot.cut);
    if(cut>=shot.width)return draw(frame);
    if(cut<=0)return renderer.render(scene,camera);
    // Render each side at the same physical instant. No image warping,
    // second simulation step or interpolation between the two worlds.
    renderer.setScissorTest(true);
    try{
      renderer.setScissor(0,0,cut,shot.height);
      draw(frame);
      renderer.setScissor(cut,0,shot.width-cut,shot.height);
      renderer.render(scene,camera);
    }finally{
      renderer.setScissorTest(false);
    }
  };
}
