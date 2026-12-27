import test from 'node:test';
import assert from 'node:assert/strict';
import {applyLengths,motionLengths} from '../public/studio-lengths.js';
import {motionScan,projectFromMotion} from '../public/motion-timeline.js';
import {validateVideo} from '../workbuddy/connector/lib/video-projects.mjs';

test('估算建议核对双边摘要，拒绝覆盖手动入点、过期记录或改变目标帧数',()=>{
  const item=project(),shot=item.shots[0];
  const estimate={first:2,last:32,sha256:shot.localVideo.sha256,source:sha256};
  const apply=(cut=estimate,i=0)=>applyLengths(item,[i],new Map([[i,cut]]));
  assert.deepEqual(apply().project.shots[0].cut,{startFrame:2,endFrame:32,sha256:shot.localVideo.sha256,frameRate:30});
  for(const patch of [{first:3},{sha256},{source:'a'.repeat(64)},{first:-1,last:29},{first:5,last:35}])
    assert.throws(()=>apply({...estimate,...patch}));
  assert.throws(()=>apply({...estimate,sha256:item.shots[2].localVideo.sha256},2),/估算/);
  assert.equal(shot.cut,undefined);
});

const sha256='f'.repeat(64);
function project() {
  const file={path:'/uploads/finished-'+sha256+'.mp4',sha256,size:800041,fileName:'原片.mp4'};
  const scan=motionScan(file,{sha256,width:720,height:1280,timesUs:Array.from({length:151},(_,i)=>Math.round(i*1e6/30)),differences:Array(150).fill(0)});
  const project=projectFromMotion({scan,points:[0,30,60,90,120,150],notes:[]});
  for(const [i,shot] of project.shots.entries()) {
    const asset='/uploads/'+i+'.mp4';
    shot.asset=asset;shot.reviewNotes='原有备注 '+i;
    shot.localVideo={path:asset,fileName:'片段'+i+'.mp4',sha256:String(i).repeat(64),size:100,width:720,height:1280,duration:[1.1,1,1.5,1.5,.8][i]};
    shot.reviewStatus=['pending','approved','pending','rejected','pending'][i];
  }
  const shot=project.shots[2];
  shot.cut={startFrame:7,endFrame:45,frameRate:30,sha256:shot.localVideo.sha256};
  return validateVideo(project);
}

test('只默认选择未验收且未手动截取的长镜头，保留每个起点，不伸展短片段',()=>{
  const original=project(),before=structuredClone(original);
  const plan=motionLengths(original);
  assert.deepEqual(plan.map(row=>row.delta),[3,0,8,15,-6]);
  assert.deepEqual(plan.filter(row=>row.suggested).map(row=>row.index),[0]);
  assert.deepEqual(plan.filter(row=>row.next).map(row=>row.index),[0,2]);
  assert.match(plan[3].reason,/退回/);
  assert.match(plan[4].reason,/少 6 帧/);
  const {project:next,affected}=applyLengths(original,[0,2]);
  assert.deepEqual(affected,[0,1,2]);
  assert.deepEqual(next.shots.map(s=>s.reviewStatus),['pending','pending','pending','rejected','pending']);
  assert.equal(next.shots[0].cut.endFrame,30);
  assert.equal(next.shots[2].cut.startFrame,7);
  assert.equal(next.shots[2].cut.endFrame,37);
  assert.equal(next.shots[2].reviewNotes,'原有备注 2');
  assert.equal(next.shots[2].cut.frameRate,30);
  assert.deepEqual(original,before);
  assert.deepEqual(validateVideo(next),next);
  for(const selected of [[],[0,4],[0,3],[0,9],[1],['0']]) assert.throws(()=>applyLengths(original,selected));
});

test('缺失文件、原片复用、无法复核的剪辑和已经通过的镜头都不会默认勾选',()=>{
  const obj=project();
  obj.shots[0].reviewStatus='approved';
  obj.shots[1].asset='';
  obj.shots[2].cut.sha256='0'.repeat(64);
  obj.shots[3].localVideo.sha256=sha256;
  const plan=motionLengths(obj);
  assert.equal(plan[0].suggested,false);
  assert.match(plan[1].reason,/缺/);
  assert.match(plan[2].reason,/失效/);
  assert.match(plan[3].reason,/参考|生成结果/);
  assert.equal(plan.filter(row=>row.suggested).length,0);
  obj.shots.reverse();
  assert.throws(()=>motionLengths(obj),/顺序/);
});
