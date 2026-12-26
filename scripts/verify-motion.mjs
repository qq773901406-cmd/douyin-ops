import { motionAudit } from '../server/motion-audit.mjs';
import { isMotionGuide } from '../server/motion-guide.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { mediaEncoder } from '../lib/media-encoder.mjs';
import { scanMotion } from '../server/motion-scan.mjs';
import { motionScan, suggestCuts } from '../public/motion-timeline.js';
import { renderMotionClip } from '../server/motion-clip.mjs';
import { hashFile } from '../lib/fs-utils.mjs';

const ffmpeg=await mediaEncoder(),temp=await realpath(tmpdir());
const directory=await mkdtemp(join(temp,'motion-scan-'));
const tool=args=>execFileSync(ffmpeg,['-nostdin','-hide_banner','-v','error',...args],{
  windowsHide:true,cwd:directory,maxBuffer:16*1024*1024,timeout:45000,stdio:'pipe',
});
const encoder=async()=>ffmpeg;
try {
  const path=join(directory,'source.mp4');
  tool(['-f','lavfi','-i','color=red:size=144x256:rate=30:duration=8.5',
    '-f','lavfi','-i','color=blue:size=144x256:rate=30:duration=7.233333',
    '-f','lavfi','-i','color=white:size=144x256:rate=30:duration=2.266666',
    '-f','lavfi','-i','color=yellow:size=144x256:rate=30:duration=1.566666',
    '-f','lavfi','-i','color=black:size=144x256:rate=30:duration=2.033333',
    '-filter_complex','[0:v][1:v][2:v][3:v][4:v]concat=n=5:v=1:a=0[v]',
    '-map','[v]','-c:v','libx264','-pix_fmt','yuv420p','-r','30',path]);
  const sha256=await hashFile(path);
  const result=await scanMotion(path,{encoder});
  const scan=motionScan({path:'finished-'+sha256+'.mp4',fileName:'reference.mp4',size:100,sha256},{sha256,...result});
  const cuts=suggestCuts(scan);
  console.log('frames',scan.reference.frames,'length',scan.timesUs.at(-1),'cut frames',cuts,'us',cuts.map(i=>scan.timesUs[i]));
  assert.equal(scan.reference.frames,648);
  assert.equal(scan.timesUs.at(-1),21600000);
  assert.deepEqual(cuts,[255,472,540,587]);
  assert.deepEqual(cuts.map(i=>scan.timesUs[i]),[8500000,15733333,18000000,19566667]);
  const vfr=join(directory,'var.mp4');
  tool(['-f','lavfi','-i','testsrc2=size=160x100:rate=60:duration=3',
    '-vf',"select='lt(n,30)+not(mod(n,3))'",'-fps_mode','vfr','-c:v','libx264','-bf','0',vfr]);
  const second=await scanMotion(vfr,{encoder});
  console.log('variable',second.timesUs.length-1,second.timesUs.slice(28,32),second.timesUs.at(-1),'estimated',second.estimatedEnd);
  assert.equal(second.timesUs[30],500000);
  assert.equal(second.timesUs[31],550000);
  assert.equal(second.timesUs.length,81);
  async function check(inputPath,timesUs,startFrame,endFrame) {
    const hash=await hashFile(inputPath);
    const file={sha256:hash};
    const range={...file,startFrame,endFrame,startUs:timesUs[startFrame],endUs:timesUs[endFrame]};
    const target=join(directory,'clip-'+startFrame+'-'+endFrame+'.mp4');
    const source={path:inputPath,async confirm(){assert.equal(await hashFile(inputPath),hash);}};
    const clip=await renderMotionClip(source,{file,range},target,{encoder});
    console.log('clip',startFrame,endFrame,clip.frames,clip.durationUs,'µs');
    assert.equal(await isMotionGuide(target),true);
    assert.equal(clip.sha256,await hashFile(target));
    assert.equal(clip.frames,endFrame-startFrame);
    const decoded=await scanMotion(target,{encoder});
    assert.equal(decoded.timesUs.length,clip.frames+1);
    assert.equal(decoded.estimatedEnd,false);
    assert.ok(Math.abs(decoded.timesUs.at(-1)-(range.endUs-range.startUs))<=2);
    assert.throws(()=>tool(['-i',target,'-map','0:a:0','-f','null','-']),/matches no streams/i);
    return decoded;
  }
  for(const [from,to] of [[0,255],[255,472],[472,648]]) {
    const clip=await check(path,scan.timesUs,from,to);
    assert.deepEqual(suggestCuts(clip),cuts.filter(n=>n>from&&n<to).map(n=>n-from));
  }
  for (const [from,to] of [[2,30],[14,55],[30,80],[47,48],[79,80]]) await check(vfr,second.timesUs,from,to);
  const named=path=>({path,async confirm(){},async unchanged(){}});
  const vhash=await hashFile(vfr);
  const query={file:{sha256},result:{sha256:vhash},range:{sha256,startFrame:255,endFrame:472,startUs:8500000,
    endUs:15733333,beats:[{us:10000000,frame:300},{us:15000000,frame:450}]}};
  const report=await motionAudit(named(path),named(vfr),query);
  assert.equal(report.rows.find(row=>row.beat===1).result,null);
  const row=report.rows.find(row=>row.beat===0);
  assert.equal(row.source.frame,300);
  assert.equal(row.result.frame,50);
  const image=Buffer.from(report.source.images[row.source.frame],'base64');
  assert.equal(image.readUInt32BE(16),216);
  assert.equal(image.readUInt32BE(20),384);
  const view=join(directory,'source.png');
  await writeFile(view,image);
  const rgb=tool(['-i',view,'-vf','scale=1:1,format=rgb24','-f','rawvideo','pipe:1']);
  assert.ok(rgb[2]>245 && rgb[1]<8 && rgb[0]<8);
  assert.equal(Object.keys(report.source.images).length,new Set(report.rows.map(r=>r.source.frame)).size);
  const stale={...query,result:{sha256:vhash},cut:{sha256:vhash,startFrame:1,endFrame:68,frameRate:20}};
  const shifted=await motionAudit(named(path),named(vfr),stale);
  assert.equal(shifted.rows.find(r=>r.beat===0).result.frame,51);
  assert.equal(shifted.result.to,second.timesUs.at(-1));
  assert.equal(shifted.requestedEndUs,3400000);
  const abort=new AbortController();abort.abort();
  await assert.rejects(motionAudit(named(path),named(vfr),query,abort.signal),{name:'AbortError'});
  console.log('PASS audited absolute source frame 300, shifted VFR frame 51 and missing late action. PNG color and dimensions checked.');
  const bad=join(directory,'bad.mp4');
  await writeFile(bad,'0000ftyp0000');
  await assert.rejects(scanMotion(bad,{encoder}),/解码/);
  assert.equal(await hashFile(path),sha256);
} finally {
  if (dirname(directory)===temp && /^motion-scan-[A-Za-z0-9]+$/.test(basename(directory))) await rm(directory,{recursive:true,force:true,maxRetries:3});
}
