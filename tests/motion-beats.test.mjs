import test from 'node:test';
import assert from 'node:assert/strict';
import { suggestBeats } from '../public/motion-timeline.js';

function sample(seconds=10,rate=30) {
  const timesUs=Array.from({length:rate*seconds+1},(_,i)=>Math.round(i*1e6/rate));
  const differences=Array(rate*seconds).fill(2);
  const range=(startFrame,endFrame,frames=[])=>({startFrame,endFrame,startUs:timesUs[startFrame],endUs:timesUs[endFrame],
    beats:frames.map(frame=>({frame,note:'已有标记'}))});
  function burst(frame) {
    differences[frame]=32;
    differences[frame+Math.round(rate*.1)]=12;
    differences[frame+Math.round(rate*.16)]=9;
  }
  return {timesUs,differences,range,burst};
}

test('motion suggestions ignore isolated flashes, hard cuts and sustained constant camera movement',()=>{
  const scan=sample(),clips=[scan.range(0,150),scan.range(150,300)];
  scan.differences[11]=90;
  scan.differences[45]=scan.differences[46]=120;
  scan.burst(80);scan.differences[81]=530;
  scan.differences[148]=scan.differences[151]=90;
  scan.differences[150]=980;
  scan.differences.fill(17,198,296);
  assert.deepEqual(suggestBeats(scan,clips),[]);
});

test('motion suggestions use picture timestamps and skip manual marks, out-of-range and short segments',()=>{
  for(const fps of [15,24,30,60,120]) {
    const scan=sample(10,fps);
    for(const n of [1,3,5,7,9]) scan.burst(n*fps);
    const clips=[scan.range(2*fps,6*fps,[3*fps+1]),scan.range(6*fps,8*fps),scan.range(8*fps,8*fps+4)];
    assert.deepEqual(suggestBeats(scan,clips),[{index:0,frame:5*fps},{index:1,frame:7*fps}]);
    assert.deepEqual(clips[0].beats,[{frame:3*fps+1,note:'已有标记'}]);
  }
});

test('sparse VFR frames and irregular timestamps control burst duration and spacing',()=>{
  const scan=sample(4);
  scan.differences[30]=37;scan.differences[31]=16;
  const clips=[scan.range(0,120)];
  assert.deepEqual(suggestBeats(scan,clips),[]);
  scan.timesUs[31]=1100000;scan.timesUs[32]=1110000;scan.timesUs[33]=1120000;
  assert.deepEqual(suggestBeats(scan,clips),[{index:0,frame:30}]);
});

test('motion suggestions reserve space for every segment before adding more and respect the audit cap',()=>{
  const scan=sample(48);
  const clips=Array.from({length:12},(_,i)=>{
    scan.burst(120*i+18);scan.burst(120*i+69);
    return scan.range(120*i,120*(i+1));
  });
  assert.deepEqual(suggestBeats(scan,clips).map(row=>row.index),clips.map((_,i)=>i));
  clips[0]=scan.range(0,120,Array.from({length:11},(_,i)=>i));
  assert.equal(suggestBeats(scan,clips).length,1);
  clips[0].beats.push({frame:90});
  assert.deepEqual(suggestBeats(scan,clips),[]);
});
