import test from 'node:test';
import assert from 'node:assert/strict';
import {estimateOffset,activity} from '../public/motion-offset.js';
import {rhythmCue,heldIntervals} from '../public/film-rhythm.js';

function fixture({rate=30,lead=5,tail=8,kind='move',span=6}={}) {
  const count=rate*span,prefix=rate;
  const times=i=>Math.round(i*1e6/rate);
  function scan(sha256,differences) {
    const frames=differences.length;
    return {reference:{sha256,durationUs:times(frames),frames,frameRate:rate},differences,
      timesUs:Array.from({length:frames+1},(_,i)=>times(i))};
  }
  const trace=Array.from({length:count},(_,i)=>kind==='still'?0:kind==='repeat'? (i%5===0?25:0) :
    kind==='flash'?(i===rate?260:0):(i*113+i*i*31+7)%109);
  const source=scan('a'.repeat(64),[...Array(prefix).fill(0),...trace,0,1]);
  const take=scan('b'.repeat(64),[...Array(lead).fill(0),...trace.map((v,i)=>Math.round(v*.6+i%3)),...Array(tail).fill(0)]);
  const shot={motion:{sha256:source.reference.sha256,startFrame:prefix,endFrame:prefix+count,startUs:times(prefix),
    endUs:times(prefix+count),frameRate:rate,beats:[]},localVideo:{sha256:take.reference.sha256,duration:take.reference.durationUs/1e6}};
  return {source,take,shot};
}
const result=({source,take,shot})=>estimateOffset(source,take,shot);

test('按多处画面变化找原动作入点，不受片段绝对音画起点或变化强度比例影响',()=>{
  for(const rate of [20,24,25,30,48,50,60]) for(const lead of [0,1,7,12]) {
    const input=fixture({rate,lead});
    input.take.reference.videoStartUs=input.shot.localVideo.videoStartUs=340000;
    const before=structuredClone(input);
    const suggestion=result(input);
    assert.equal(suggestion.first,lead);
    assert.equal(suggestion.last,lead+6*rate);
    assert.equal(suggestion.tail,8);
    assert.deepEqual(input,before);
  }
});

test('单个闪光、重复节拍、静止、过短或没有裁剪余量不提供猜测',()=>{
  for(const config of [{kind:'still'},{kind:'flash'},{kind:'repeat'},{span:.5},{lead:0,tail:0}])
    assert.ok(result(fixture(config)).issue,JSON.stringify(config));
});

test('整片回看定位早或晚的画面变化，不把一次闪光、静止、重复节奏判断为跟随动作',()=>{
  const grid=(kind,lag,rate)=>{
    const {source,take,shot}=fixture({kind,rate,lead:Math.max(0,lag),tail:Math.max(0,-lag),span:4});
    const n=4*rate;
    const a=activity(source,shot.motion.startUs,shot.motion.endUs,n,rate);
    const shift=Math.max(0,-lag)*1e6/rate;
    const b=activity(take,shift,shift+4000000,n,rate);
    return rhythmCue(a,b,rate);
  };
  for (const rate of [20,24,25,30,48,50,60]) {
    for (const lag of [-7,0,1,7]) {
      const cue=grid('move',lag,rate);
      assert.equal(cue.lag,lag,JSON.stringify({rate,lag,cue}));
      assert.equal(cue.kind,Math.abs(lag)>1?'offset':'close');
      if (Math.abs(lag)>1) {
        assert.equal(cue.pair[1]-cue.pair[0],lag);
        assert.ok(cue.pair.every(n=>n>0 && n<4*rate));
      } else assert.equal(cue.pair,undefined);
      assert.ok(cue.frame>=0 && cue.frame<4*rate);
      if (lag) assert.ok(lag===1 || cue.label.includes(lag>0?'晚':'早'));
    }
    assert.equal(grid('still',0,rate).kind,'quiet');
    for (const kind of ['repeat','flash']) {
      assert.equal(grid(kind,5,rate).lag,undefined);
      assert.equal(grid(kind,5,rate).pair,undefined);
    }
    const still=Array(3*rate).fill(0);
    const moving=still.map((v,i)=>i%6);
    assert.equal(rhythmCue(still,moving,rate).kind,'extra');
    assert.equal(rhythmCue(moving,still,rate).kind,'still');
    assert.equal(rhythmCue(moving.slice(0,9),still,rate).kind,'short');
  }
});

test('逐镜检查发现中途停顿与复动，忽略短暂重复帧、共同停顿和单次闪光',()=>{
  for (const rate of [20,24,25,30,48,50,60]) {
    const a=Array(6*rate).fill(0).map((_,i)=>2+i%7);
    const b=a.slice();
    for(const start of [1,3]) b.fill(.35,start*rate,(start+1)*rate);
    b.fill(0,rate*5,rate*5+Math.ceil(rate*.24));
    const holds=heldIntervals(a,b,rate);
    assert.equal(holds.length,2);
    assert.deepEqual(holds.map(h=>[h.from,h.to]),[[rate,rate*2],[rate*3,rate*4]]);
    for(const {from,to,frame} of holds) assert.ok(frame>from && frame<to);
    assert.deepEqual(heldIntervals(b,b,rate),[]);
    const flash=a.map(()=>0);
    flash.fill(5,rate+6,rate+9);
    assert.deepEqual(heldIntervals(flash,b,rate),[]);
    const lag=Math.round(.4*rate), delayed=Array(lag).fill(1).concat(b);
    assert.deepEqual(heldIntervals(b,delayed,rate,lag),[]);
  }
});

test('参考片切点、结果摘要或时长变更后不继续估算',()=>{
  for(const change of [f=>f.shot.motion.startUs++,f=>f.take.reference.sha256='c'.repeat(64),
    f=>f.shot.localVideo.duration++,f=>f.take.reference.videoStartUs=10000]) {
    const f=fixture();change(f);
    assert.throws(()=>result(f));
  }
});
