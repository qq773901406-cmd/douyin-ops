import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from '../public/vendor/three.module.min.js';
import { createCar } from '../public/coast-car.js';
import { createLandKit } from '../public/coast-land.js';
import { createCityKit } from '../public/coast-city.js';

function inspect(object) {
  const materials=new Map(), bounds=new T.Box3();
  object.updateMatrixWorld(true);
  object.traverse(part=>{
    if(!part.isMesh)return;
    const g=part.geometry;
    assert(g.attributes.position.array.every(Number.isFinite));
    assert(g.attributes.normal.array.every(Number.isFinite));
    if(g.index)assert(g.index.array.every(index=>index<g.attributes.position.count));
    assert(part.matrixWorld.elements.every(Number.isFinite));
    materials.set(part.material.name,part.material);
    if(!part.material.transparent)bounds.expandByObject(part);
  });
  assert(!bounds.isEmpty());
  return {materials,bounds};
}

test('the two new car silhouettes, finish and ground contact survive both detail levels',()=>{
  for(const detail of [0,1]){
    const gt=createCar(T,{detail}),rally=createCar(T,{detail,model:'rally'}),phantom=createCar(T,{detail,model:'phantom'});
    const base=inspect(gt.root),rx=inspect(rally.root),ion=inspect(phantom.root);
    assert.equal(base.materials.get('sunburst').color.getHex(),0xff5115);
    assert.equal(rx.materials.get('sunburst').color.getHex(),0xf4f7fc);
    assert.equal(ion.materials.get('sunburst').color.getHex(),0x8c36ff);
    assert(rx.materials.has('fog lamps')&&ion.materials.has('ion blue'));
    assert(rx.bounds.max.y>base.bounds.max.y+.31);
    assert(ion.bounds.max.y>base.bounds.max.y+.11);
    for(const car of [gt,rally,phantom]){
      const {bounds}=inspect(car.root);
      assert(Math.abs(bounds.min.y)<.008);
      for(let i=0;i<60;i++)car.update(.016,i,Math.sin(i),i%2,.75);
      inspect(car.root);
    }
  }
});

test('weather kits omit coastal props and keep the centre of both gates clear',()=>{
  for(const map of ['rain','desert']){
    const kit={...createLandKit(T,map),...createCityKit(T,map)};
    for(const key of ['bridge','palm','marina'])assert(!Object.hasOwn(kit,key));
    for(const group of Object.values(kit))inspect(group);
    const gate=map==='rain'?kit.portal:kit.arch;
    gate.traverse(part=>{
      if(!part.isMesh)return;
      const a=part.geometry.attributes.position;
      for(let i=0;i<a.count;i++)assert(Math.abs(a.getX(i))>8||a.getY(i)>5);
    });
    if(map==='desert'){
      assert(kit.cactus&&kit.spire&&kit.needle);
      assert(!kit.tower);
    }else assert(kit.cliff&&kit.shop&&kit.tower);
  }
});
