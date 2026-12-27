import {test} from 'node:test';
import assert from 'node:assert/strict';
import {pictureTiming} from '../server/video-timing.mjs';
import {clipFrames,pictureInterval,pictureSeconds,selectedDuration,videoAttachment} from '../shared/local-video.mjs';
import {finishedVideo,projectDetails} from '../public/studio-import.js';
import {decoderTime} from '../public/local-video.js';
import {reviewWindow} from '../public/studio-review.js';

test('解码定位落在帧内，不跨出点，微秒舍入不会回退到上一帧',()=>{
  for(const fps of [20,24,25,30,48,50,60]) for(const start of [0,.3,.5]) {
    const cut=Math.round(15.733333*fps);
    for(let i=cut;i<fps*18;i++) {
      const target=start+Math.round(cut*1e6/fps)/1e6+(i-cut)/fps;
      const next=start+(i+1)/fps;
      const at=decoderTime(target,next);
      assert.ok(at>start+i/fps && at<next);
      assert.ok(at-target<.000005);
    }
  }
  assert.equal(decoderTime(0,3),0);
  assert.equal(decoderTime(3,3),3);
  assert.ok(decoderTime(2.999999,3)<3);
});

const frameReport=(frames)=>['#tb 0: 1/15360','#media_type 0: video',...frames.map((pts,i)=>
  '0, '+(i*512)+', '+pts+', 512, 42, 0xabcdef')].join('\n')+'\n';
const frames=Array.from({length:60},(_,i)=>7680+i*512);
const timing={videoStartUs:500000,videoDurationUs:2000000};

test('按显示顺序找出首尾视频帧，解码重排序与先有音频不改变画面时长',()=>{
  const order=[...frames.slice(0,57),frames[59],frames[57],frames[58]];
  assert.deepEqual(pictureTiming(frameReport(order)),timing);
  assert.deepEqual(pictureTiming(frameReport(order).replaceAll('\n','\r\n')),timing);
  assert.deepEqual(pictureInterval(3,timing),timing);
  assert.deepEqual(pictureInterval(2.49,timing),{});
  assert.deepEqual(pictureInterval(2,{videoStartUs:0,videoDurationUs:2000010}),{});
  assert.deepEqual(pictureInterval(3,{...timing,videoStartUs:-1}),{});
  assert.deepEqual(pictureInterval(3,{...timing,videoStartUs:NaN}),{});
  assert.deepEqual(pictureInterval(3,{...timing,videoDurationUs:1.2}),{});
  assert.deepEqual(pictureInterval(3,{...timing,videoDurationUs:0}),{});
});

test('缺少时间基准、重复或异常数据不参与修正',()=>{
  for(const input of ['',frameReport([]),frameReport([1,1]),frameReport([-1,99]),frameReport([0,9999999]),
    frameReport([1]).replace('1/15360','1/0'),frameReport([1])+'garbage',frameReport([1]).replace('512','0')])
    assert.equal(pictureTiming(input),undefined);
});

test('保留原草稿的容器总长和校验记录，所有剪辑及验收使用视频画面时长',()=>{
  const result={path:'D:/test/clip.mp4',fileName:'clip.mp4',size:1400,sha256:'a'.repeat(64),timing};
  const details=projectDetails({videoWidth:640,videoHeight:360,duration:3});
  const {project,draft}=finishedVideo({result,details,title:'录屏'});
  const shot=project.shots[0],file=videoAttachment(shot.asset,shot.localVideo);
  assert.equal(draft.localVideo.duration,3);
  assert.equal(file.duration,3);
  assert.equal(file.videoStartUs,500000);
  assert.equal(clipFrames(file),48);
  assert.equal(pictureSeconds(file),2);
  assert.equal(shot.seconds,2);
  assert.equal(selectedDuration(shot),2);
  assert.equal(reviewWindow(shot).end,48);
  const cut={sha256:file.sha256,startFrame:4,endFrame:16};
  assert.equal(selectedDuration({...shot,cut}),.5);
  assert.throws(()=>reviewWindow({...shot,cut:{...cut,endFrame:49}}),/截取/);
});
