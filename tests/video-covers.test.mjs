import test from 'node:test';
import assert from 'node:assert/strict';
import { coverSizes, coverPosition, coverSpan, frameChoices, frameQuality, frameFit, linkedCovers, maxCoverSize } from '../shared/video-covers.mjs';
import { blank, editDraft, saveDraft } from '../public/planner-model.js';
import { plannerCache, plannerKey, readPlannerCache } from '../public/planner-cache.js';
import { verifyCoverPng } from '../server/cover-image.mjs';
import { samplePng, pngChunk } from './cover.fixture.mjs';

test('从对照画面选封面落在实际帧内，不退一帧或越过视频尾部',()=>{
  const lag={videoStartUs:500000,videoDurationUs:1500000};
  assert.equal(coverPosition(0,2500,lag),null);
  assert.equal(coverPosition(.5,2500,lag),500);
  assert.equal(coverPosition(2,2500,lag),null);
  assert.equal(coverPosition(2.45,2500,lag),null);
  assert.equal(coverPosition(1.9999,2500,lag),1999);
  assert.equal(coverPosition(.533333,2500,lag,30),534);
  assert.equal(coverPosition(8.533333,21600,{},30),8534);
  assert.equal(coverPosition(10,21600,{},30),10000);
  assert.equal(coverPosition(21.6,21600,{},30),21567);
  for(const rate of [20,24,25,30,48,50,60]) {
    for (let i=0;i<rate*8;i++) {
      const at=coverPosition(Math.round(i*1e6/rate)/1e6,8000,{},rate);
      assert.equal(Math.floor(at*rate/1000),i);
    }
  }
  for (const value of [NaN,-1,Infinity,21.8]) assert.equal(coverPosition(value,21600,{}),null);
});

test('有音频头尾时封面只在可见帧区间内选点，时间仍从原文件开头算起',()=>{
  const timing={videoStartUs:500000,videoDurationUs:1500000};
  assert.deepEqual(coverSpan(2500,timing),{start:500,end:2000});
  assert.deepEqual(frameChoices(2500,timing),[620,890,1175,1460,1790]);
  assert.deepEqual(coverSpan(2500,{videoStartUs:12,videoDurationUs:1000}),{start:1,end:2});
  assert.deepEqual(frameChoices(2500,{videoStartUs:12,videoDurationUs:1000}),[1]);
  assert.deepEqual(frameChoices(1000,timing),frameChoices(1000));
  assert.equal(coverSpan(1500,{videoStartUs:999,videoDurationUs:1}),null);
});

test('PNG 按比例校验单帧、CRC、解压行数和过滤器，不信任扩展名或多余压缩数据',async()=>{
  for(const {ratio,width,height} of coverSizes) {
    const valid=samplePng(ratio,{alpha:true,aux:[pngChunk('sRGB',Buffer.from([0]))]});
    assert.deepEqual(await verifyCoverPng(valid,ratio),{width,height});
    const damaged=Buffer.from(valid); damaged[40]^=1;
    for(const data of [valid.subarray(0,-1),damaged,Buffer.concat([valid,Buffer.alloc(1)])])
      await assert.rejects(verifyCoverPng(data,ratio),{status:400});
  }
  await assert.rejects(verifyCoverPng(samplePng(),'16:9'),{status:400});
  for(const options of [{delta:1},{delta:-1},{filter:5},{tail:Buffer.from('discard')},
    {aux:[pngChunk('acTL')]},{aux:[pngChunk('gAMA'),pngChunk('gAMA')]}])
    await assert.rejects(verifyCoverPng(samplePng('3:4',options),'3:4'),{status:400});
});

function video() {
  const asset = '/uploads/paws.mp4', sha256 = 'a'.repeat(64);
  return { ...blank(), id:'clip', asset, pubTitle:'小猫',
    localVideo:{path:asset,sha256,fileName:'小猫.mp4',width:640,height:360,size:2048,duration:8.5},
    localCovers:{version:1,atMs:1820,durationMs:8500,videoSha256:sha256,
      images:coverSizes.map((spec,i)=>({...spec,path:'/uploads/'+i+'.png',size:1000+i,sha256:String(i).repeat(64)}))} };
}

test('整帧等比装入三种封面，保留边缘，奇数留边相差至多一像素',()=>{
  for (const [w,h] of [[1080,1920],[1920,1080],[1280,1280],[720,1286],[3,5000]]) {
    for (const {width,height} of coverSizes) {
      const rect=frameFit(w,h,width,height);
      assert.ok(rect.width>0 && rect.width<=width && rect.height>0 && rect.height<=height);
      assert.ok(rect.width===width || rect.height===height);
      assert.ok(Math.abs(width-rect.width-2*rect.x)<=1 && Math.abs(height-rect.height-2*rect.y)<=1);
      assert.ok(Math.abs(rect.height*w-rect.width*h)<=Math.max(w,h));
    }
  }
  for (const bad of [NaN,0,-1,1.5,Infinity]) assert.throws(()=>frameFit(bad,100,900,1200),/画幅/);
});

test('按实际时长取五个候选点，极短视频去重且无越界，细节帧优先于纯色过渡',()=>{
  assert.deepEqual(frameChoices(2000),[160,520,900,1280,1720]);
  for (const ms of [1,3,17,21871,86400000]) {
    const choices=frameChoices(ms);
    assert.ok(choices.length>0 && choices.every((n,i)=>Number.isInteger(n) && n<ms && n>(choices[i-1]??-1)));
  }
  for(const bad of [0,1.7,Infinity,86400001]) assert.deepEqual(frameChoices(bad),[]);
  const score=levels=>frameQuality(new Uint8Array(levels.flatMap(x=>[x,x,x,255])),2,2);
  for(const value of [0,255,128]) assert.ok(score([65,191,210,45])>score(Array(4).fill(value)));
  assert.equal(frameQuality(new Uint8Array(2),2,2),0);
});

test('只接受同一条视频时间范围内的一组三张不同封面，清理无关字段并按比例排序',()=>{
  const original=video(), changed=video();
  changed.localCovers.images.reverse();
  changed.localCovers.images[1].status='已发布';
  changed.localCovers.token='ignore';
  assert.deepEqual(linkedCovers(changed),original.localCovers);
  for (const mutate of [
    d=>d.asset+='x', d=>d.format='图文', d=>delete d.localVideo, d=>d.localCovers.version=2,
    d=>d.localCovers.atMs=-1, d=>d.localCovers.atMs=8500, d=>d.localCovers.durationMs=9800,
    d=>d.localCovers.images.pop(), d=>d.localCovers.images[0].ratio='4:3',
    d=>d.localCovers.images[1].path=d.localCovers.images[0].path,
    d=>d.localCovers.images[1].sha256=d.localCovers.images[0].sha256,
    d=>d.localCovers.images[2].size=maxCoverSize+1, d=>d.localCovers.images[2].width++,
    d=>d.localCovers.images[0].path='https://example.com/avatar.png'
  ]) {
    const d=video(); mutate(d); assert.equal(linkedCovers(d),null,String(mutate));
  }
});

test('保存、普通另存和暂存恢复保留封面，已送审另存与切到图文清除关联',()=>{
  const current=video(), values=editDraft(current);
  const save=opts=>saveDraft({current,values,metrics:[],id:'next',now:1700000000000,...opts});
  for (const opts of [{},{current:null},{asNew:true}]) assert.deepEqual(linkedCovers(save(opts)),current.localCovers);
  for (const opts of [{asNew:true,queued:true},{asNew:true,current:{...current,status:'已发布'}},
    {values:{...values,format:'图文'}}]) {
    assert.equal(save(opts).localVideo,undefined); assert.equal(save(opts).localCovers,undefined);
  }
  const account='工作区', base=JSON.stringify(current);
  let raw=plannerCache(account,current.id,base,values);
  const load=()=>readPlannerCache({account,drafts:[current]},{getItem:key=>key===plannerKey(account)?raw:null});
  assert.deepEqual(load().values.localCovers,current.localCovers);
  const wrong=JSON.parse(raw);
  wrong.values.localCovers.videoSha256='f'.repeat(64);
  raw=JSON.stringify(wrong); assert.ok(load().problem);
  delete values.localCovers;
  raw=plannerCache(account,current.id,base,values);
  assert.equal(load().values.localCovers,undefined);
  assert.equal(save({}).localCovers,undefined);
  values.localCovers=wrong.values.localCovers;
  assert.throws(()=>save({}),/封面/);
  assert.throws(()=>plannerCache(account,current.id,base,values),/封面/);
  assert.deepEqual(current,video());
});
