import test from 'node:test';
import assert from 'node:assert/strict';
import { road, grid, step, driver, snapshot, LENGTH, LIMIT, BRIDGE, clock, sector, settings, challenge, selectTrack } from '../public/coast-race.js';
import * as T from '../public/vendor/three.module.min.js';
import {createCar} from '../public/coast-car.js';
import {createLandKit} from '../public/coast-land.js';
import {createCityKit} from '../public/coast-city.js';

test('the whole road is continuous and the bridge is straight, flat and aligned',()=>{
  for(let s=0;s<=LENGTH;s++){
    const p=road(s),q=road(s+1),a=road(s,-8),b=road(s,8);
    assert(Math.abs(Math.hypot(p.x-q.x,p.z-q.z)-1)<1e-6);
    assert(Math.abs(Math.hypot(a.x-b.x,a.z-b.z)-16)<1e-6);
    assert(Math.abs(p.grade)<.12);
    if(Math.abs(s-BRIDGE)<=120)assert.deepEqual([p.y,p.angle],[0,0]);
  }
  assert.equal(sector(BRIDGE),'赤潮大桥');
  assert.equal(clock(60.1234),'01:00.123');
});
function simulate(input){
  const race=grid(),events=[];
  for(let i=0;i<120*100&&!race.finished;i++){
    events.push(...step(race,input(race),1/120));
    assert(Math.abs(race.x)<=LIMIT&&race.fuel>=0&&race.fuel<=100);
    assert(race.position>=1&&race.position<=6);
  }
  assert.equal(race.s,LENGTH);
  assert.deepEqual(events.filter(e=>e==='finish'),['finish']);
  const last=snapshot(race);
  assert.deepEqual(step(race,{steer:1},1/120),[]);
  assert.deepEqual(race,last);
  return {race,events};
}
test('test drive overtakes all five without collisions, recovers nitro and finishes',()=>{
  const {race,events}=simulate(driver);
  assert.equal(race.position,1);
  assert.equal(race.passed,5);
  assert(!events.some(e=>e==='bump'||e==='wall'));
  assert(race.bestDrift>25);
  assert(race.time<50);
  const idle=simulate(()=>({}));
  assert(idle.race.position>1&&idle.events.includes('wall'));
});
test('alternate maps change the course, maintain the landmark straight and have independent challenges',()=>{
  const positions=new Set([road(530).x]),keys=new Set();
  try{
    for(const map of ['rain','desert']){
      selectTrack(map);positions.add(road(530).x);
      for(let s=BRIDGE-120;s<=BRIDGE+120;s++)assert.equal(road(s).angle,0);
      const {race}=simulate(driver);
      assert.equal(challenge('sprint',race).won,true);
      assert.equal(challenge('drift',race).won,true);
      for(const mode of ['sprint','drift'])for(const car of ['rally','phantom']){
        keys.add(settings('http://localhost/coast.html?'+new URLSearchParams({map,mode,car})).recordKey);
      }
    }
    assert.equal(keys.size,8);assert.equal(positions.size,3);
    assert.equal(settings('http://localhost/coast.html?map=other&mode=custom').mode,'race');
    assert.equal(challenge('sprint',{finished:true,time:48.1}).won,false);
    assert.equal(challenge('drift',{bestDrift:39.9}).won,false);
  }finally{selectTrack('coast');}
});
test('braking, drifting and turbo change speed and charge, replay samples do not alias',()=>{
  const race=grid();
  race.v=42;
  const before=snapshot(race);
  step(race,{boost:true},.025);
  assert(race.fuel<before.fuel&&race.v>before.v);
  step(race,{drift:true,steer:1},.1);
  assert(race.fuel>before.fuel&&race.chain>0);
  step(race,{brake:true},.1);
  assert(race.v<before.v&&race.chain===0);
  assert.equal(before.cars[0].s,14);
  assert.notEqual(race.cars[0].s,before.cars[0].s);
});
test('local race models have finite geometry and consistent world scale',()=>{
  const car=createCar(T);
  car.update(.016,64,-.7,0,1);
  const bounds=o=>new T.Box3().setFromObject(o).getSize(new T.Vector3());
  assert(bounds(car.root).z>4);
  const land=createLandKit(T),city=createCityKit(T);
  assert(bounds(land.bridge).z>=240);
  assert(bounds(city.gantry).x>16);
  for(const obj of [car.root,...Object.values(land),...Object.values(city)]){
    obj.traverse(child=>{
      if(!child.geometry)return;
      assert(child.geometry.attributes.position.array.every(Number.isFinite));
    });
  }
});
