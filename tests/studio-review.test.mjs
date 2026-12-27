import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewStart, reviewWindow, reviewNote, reviewPlan } from '../public/studio-review.js';

const file={path:'a.mp4',fileName:'左摆.mp4',sha256:'d'.repeat(64),size:1024,width:720,height:1280,duration:9};
const item={asset:file.path,localVideo:file};
const cut=(startFrame,endFrame)=>({...item,cut:{startFrame,endFrame,sha256:file.sha256}});

test('开头、结尾和切点只落在真实选段中，短段不会越界取帧',()=>{
  assert.deepEqual(reviewWindow(item),{file,start:0,end:216,tail:204,head:12});
  assert.deepEqual(reviewWindow(cut(12,36)),{file,start:12,end:36,tail:24,head:24});
  assert.deepEqual(reviewWindow(cut(201,202)),{file,start:201,end:202,tail:201,head:202});
  assert.deepEqual(reviewWindow(cut(12,17)),{file,start:12,end:17,tail:12,head:17});
  assert.equal(reviewWindow({...item,asset:'other.mp4'}),null);
  assert.equal(reviewWindow({...item,localVideo:{...file,duration:0}}),null);
  assert.throws(()=>reviewWindow(cut(0,217)),/截取/);
  assert.throws(()=>reviewWindow({...cut(0,1),localVideo:{...file,sha256:'a'.repeat(64)}}),/校验/);
});

test('从当前首个未通过的有效镜头继续，全部通过时可回看，无素材不打开',()=>{
  const approved={...item,reviewStatus:'approved'};
  assert.equal(reviewStart([{asset:''}]),-1);
  assert.equal(reviewStart([approved,{asset:'plain'},item]),2);
  assert.equal(reviewStart([approved,{...item,reviewStatus:'rejected'},item]),1);
  assert.equal(reviewStart([approved,approved]),0);
});

test('跳过空位与失效选段，不跨镜验收，补片后自动提示未核对过的衔接',()=>{
  const checked={...item,reviewStatus:'clipChecked'},passed={...item,reviewStatus:'approved'};
  const shots=[null,checked,item,cut(0,217),item,passed];
  assert.deepEqual(reviewPlan(shots),[
    {missing:true,standalone:false,pending:false},
    {missing:false,standalone:true,pending:false},
    {missing:false,standalone:false,pending:true},
    {missing:true,standalone:false,pending:false},
    {missing:false,standalone:true,pending:true},
    {missing:false,standalone:false,pending:false}
  ]);
  assert.equal(reviewStart(shots),2);
  assert.equal(reviewStart([passed,...shots.slice(1)]),1);
  assert.equal(reviewStart([checked,passed]),0);
});

test('问题标签使用原片时间，保护原备注和字数限制，相同时间相同问题只记一次',()=>{
  const one=reviewNote('第一条备注','动作不符',204);
  assert.equal(one,'第一条备注\n[原片 8.5 秒] 动作不符');
  assert.equal(reviewNote(one,'动作不符',204),one);
  assert.equal(reviewNote('','画面停滞',240,30),'[原片 8 秒] 画面停滞');
  assert.equal(reviewNote('','节奏偏移',150,30),'[原片 5 秒] 节奏偏移');
  assert.match(reviewNote(one,'声音异常',205),/8\.542 秒/);
  assert.throws(()=>reviewNote('a'.repeat(5000),'动作不符',0),/已满/);
  for (const frame of [0.5,-1,NaN]) assert.throws(()=>reviewNote('','动作不符',frame),/时间点/);
});
