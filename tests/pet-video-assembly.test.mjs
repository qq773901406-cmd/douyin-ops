import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { productVideoPython } from '../server/product-video.mjs';
import { probeMedia } from '../lib/jimeng-publish-handoff.mjs';
import { checkAssemblyFiles, verifiedAudio, verifiedEdit, verifiedVideo } from '../lib/pet-video-quality.mjs';
import { hashFile } from '../lib/fs-utils.mjs';

const execute = promisify(execFile);
const script = fileURLToPath(new URL('../tools/pet_video/assemble.py', import.meta.url));
const code = `import importlib.util,json,sys
from pathlib import Path
import imageio_ffmpeg
spec=importlib.util.spec_from_file_location('pet_assembly',sys.argv[1]);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
root=Path(sys.argv[2]);ffmpeg=Path(imageio_ffmpeg.get_ffmpeg_exe())
static=root/'static.mp4'
module.run(ffmpeg,['-v','error','-f','lavfi','-i','color=c=orange:s=480x832:r=16:d=5','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p',static])
static_motion=module.measure_motion(ffmpeg,static)
assert static_motion['passed'] is False
clips=[]
for i in range(4):
 path=root/f'moving-{i}.mp4'
 module.run(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=s=480x832:r=16:d=5','-vf',f'hue=h={i*35},drawbox=x=0:y=0:w=4:h=ih:c=red:t=fill,drawbox=x=iw-4:y=0:w=4:h=ih:c=blue:t=fill','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p',path])
 clips.append(str(path))
config={'clips':clips,'output':str(root/'video.mp4'),'duration':20,'seed':42}
receipt=module.assemble(config,ffmpeg)
assert receipt['seconds']==20
assert receipt['audioVerification']['nonSilent'] is True
assert receipt['motionVerification']['passed'] is True
assert receipt['fit']=='cover'
contained=root/'contained';contained.mkdir()
contained_receipt=module.assemble({**config,'output':str(contained/'video.mp4'),'fit':'contain'},ffmpeg)
assert contained_receipt['fit']=='contain'
assert contained_receipt['audioVerification']['passed']
assert contained_receipt['editVerification']['passed']
assert contained_receipt['editVerification']['comparedFrames']==320
assert all(row['sampleCount']==80 for row in contained_receipt['motionVerification']['shots'])
assert contained_receipt['video']['timing']['passed']
assert contained_receipt['video']['timing']['checkedFrames']==320
assert [row['nearestSourceShot'] for row in contained_receipt['editVerification']['shots']]==[1,2,3,4]
pixels=module.run(ffmpeg,['-v','error','-i',contained/'video.mp4','-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','-'],binary=True).stdout
left=tuple(pixels[(416*468+1)*3:(416*468+1)*3+3]);right=tuple(pixels[(416*468+466)*3:(416*468+466)*3+3])
assert left[0]>150 and left[1]<100 and left[2]<100,('left edge was cropped',left)
assert right[2]>150 and right[0]<100 and right[1]<100,('right edge was cropped',right)
try:
 module.assemble({**config,'fit':'stretch'},ffmpeg)
 raise AssertionError('invalid fit must fail')
except ValueError as e:
 assert 'fit must' in str(e)
try:
 module.assemble(config,ffmpeg)
 raise AssertionError('must not overwrite existing media')
except ValueError as e:
 assert 'overwrite' in str(e)
try:
 module.assemble({'clips':[clips[0]]*4,'output':str(root/'duplicate.mp4'),'duration':20},ffmpeg)
 raise AssertionError('must not repeat clips')
except ValueError as e:
 assert 'Repeated' in str(e)
silent=root/'silent.wav'
module.run(ffmpeg,['-v','error','-f','lavfi','-i','anullsrc=r=48000:cl=mono','-t','20',silent])
assert module.measure_audio(ffmpeg,silent)['nonSilent'] is False
gap=root/'gap.wav'
module.run(ffmpeg,['-v','error','-i',root/'original-music.wav','-af',"volume=0:enable='between(t,6,9)'",gap])
gap_check=module.measure_audio(ffmpeg,gap)
assert gap_check['nonSilent'] and not gap_check['passed'] and 7 in gap_check['silentSeconds']
print(json.dumps({'staticRejected':not static_motion['passed'],'receipt':receipt,'silentRejected':True,'containedEdgesPreserved':True,'ffmpeg':str(ffmpeg),'clips':clips}))`;

test('真实FFmpeg组装四镜二十秒，检查可听音轨与运动，并拒绝静帧、静音、重复及覆盖', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pet-assembly-'));
  t.after(async () => { const actual = resolve(directory); assert.ok(actual.startsWith(resolve(tmpdir()) + sep)); await rm(actual, { recursive: true, force: true }); });
  let result;
  try { result = await execute(productVideoPython(), ['-c', code, script, directory], { windowsHide: true, timeout: 110000, maxBuffer: 1024 * 1024, env: { ...process.env, PYTHONUTF8: '1' } }); }
  catch (error) { if (error.code === 'ENOENT') { t.skip('本机未安装 Python。'); return; } throw error; }
  const verified = JSON.parse(result.stdout);
  assert.equal(verified.staticRejected, true); assert.equal(verified.silentRejected, true);
  assert.equal(verified.containedEdgesPreserved, true);
  assert.equal(verified.receipt.video.frames, 320); assert.equal(verified.receipt.motionVerification.shots.length, 4);
  assert.ok(verified.receipt.audioVerification.rmsDb > -45); assert.ok(verified.receipt.audioVerification.seconds >= 19.9);
  const asset = join(directory, 'contained', 'video.mp4');
  const manifest = { asset, tools: { python: productVideoPython(), ffmpeg: verified.ffmpeg }, sources: verified.clips.map(path => ({ path })) };
  const rechecked = await probeMedia(manifest);
  assert.equal(rechecked.edit.passed, true);
  assert.equal(rechecked.audio.passed, true);
  assert.equal(rechecked.video.fps, 16);
  const report = JSON.parse(await readFile(join(directory, 'contained', 'assembly-verification.json'), 'utf8'));
  assert.deepEqual(rechecked.edit, report.editVerification);
  assert.equal(verifiedVideo(rechecked.video, true), true);
  assert.equal(verifiedAudio(rechecked.audio), true);
  assert.equal(verifiedEdit(rechecked.edit), true);
  const files = await checkAssemblyFiles(join(directory, 'contained'),
    verified.clips.map((asset, i) => ({ asset, sha256: report.sourceHashes[i] })), report);
  assert.equal(files.assetSha256, await hashFile(asset));
  assert.equal(files.assemblyReport.sha256, await hashFile(files.assemblyReport.path));
  [manifest.sources[0], manifest.sources[1]] = [manifest.sources[1], manifest.sources[0]];
  await assert.rejects(probeMedia(manifest), /Output shot 1/);
});

const controlCode = `import importlib.util,json,sys
from pathlib import Path
import imageio_ffmpeg
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('pet_assembly',sys.argv[1]);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
root=Path(sys.argv[2]);ffmpeg=Path(imageio_ffmpeg.get_ffmpeg_exe())
def render(name, filters):
 path=root/(name+'.mp4')
 module.run(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=s=480x832:r=16:d=5','-vf',filters,'-c:v','libx264','-preset','veryfast','-pix_fmt','yuv420p',path])
 return path
def frames(path): return module.samples(ffmpeg,path,fit='contain')
q=module.quality
def slow(offset):
 return [bytes([60+offset+f//3]*(q.PLANE//2)+[170+offset-f//3]*(q.PLANE//2)+[128+offset]*q.PLANE*2) for f in range(q.SHOT_FRAMES)]
similar=[slow(i) for i in (0,1,10,25)]
assert q.motion(similar[0])['passed']
swapped=q.compare_edit(similar,sum([similar[1],similar[0],*similar[2:]],[]))
assert not swapped['passed']
assert [r['nearestSourceShot'] for r in swapped['shots']]==[2,1,3,4]
assert [r['matchesSource'] for r in swapped['shots']]==[False,False,True,True]
try: q.compare(similar[0],[b'']*q.SHOT_FRAMES)
except ValueError: pass
else: raise AssertionError('invalid dimensions must fail')
uniform=root/'uniform.mp4';shifted=root/'shifted.mp4'
module.run(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=s=480x832:r=16:d=5','-c:v','libx264','-preset','ultrafast','-bf','0','-video_track_timescale','16384',uniform])
module.run(ffmpeg,['-v','error','-i',uniform,'-c:v','copy','-bsf:v',"setts=pts='PTS+512*eq(N,20)':dts='DTS+512*eq(N,20)'",shifted])
meta=module.probe_video(ffmpeg,shifted)
assert meta['fps']==16 and meta['seconds']==5 and meta['frames']==80,meta
assert meta['timing']['worstFrame']==20 and meta['timing']['maxDriftMs']==31.25,meta
try: module.require_shot_video(meta,'Shot 1')
except ValueError as e: assert 'frame 20' in str(e)
else: raise AssertionError('uneven timestamps at correct average rate must fail')
a,b,c,d=[render('source'+str(i),'hue=h='+str(i*40)) for i in range(4)]
for name,filters,reason in [
 ('hold','trim=end_frame=48,tpad=stop_mode=clone:stop=32','long-freeze'),
 ('cycle','trim=end_frame=40,loop=1:size=40:start=0','repeated-loop'),
 ('light','trim=end_frame=1,tpad=stop_mode=clone:stop=79,eq=brightness=0.03*t:eval=frame','insufficient-local-motion')
]:
 result=q.motion(frames(render(name,filters)))
 assert not result['passed'] and reason in result['reasons'],(name,result)
 if name=='hold': assert result['longestStillSeconds']>=1.9
 if name=='cycle': assert result['loopPeriodFrames']==40
repack=root/'repack.mp4'
module.run(ffmpeg,['-v','error','-i',a,'-c:v','libx264','-crf','21','-preset','fast',repack])
assert module.sha256(a)!=module.sha256(repack)
assert q.compare(frames(a),frames(repack))['nearlyIdentical']
shots=[frames(p) for p in [a,b,c,d]]
assert q.inspect_shots(shots)['passed']
assert q.inspect_shots([*shots[:3],frames(repack)])['nearDuplicatePairs']==[[1,4]]
movie=sum(shots,[]);movie[120]=bytes(q.FRAME_BYTES)
check=q.compare_edit(shots,movie)
assert not check['passed'] and check['shots'][1]['worstFrame']==40
config={'clips':[a,b,c,d],'output':root/'film.mp4','duration':20,'fit':'contain'}
def fail(*args):
 args[2].write_bytes(b'partial test render')
 raise ValueError('simulated local encoder failure')
with patch.object(module,'compose_music',side_effect=lambda path, seed:path.write_bytes(b'test')), patch.object(module,'render',side_effect=fail):
 try: module.assemble(config,ffmpeg)
 except ValueError as error: assert 'simulated local encoder failure' in str(error)
 else: raise AssertionError('simulated failure expected')
assert not any((root/name).exists() for name in ['film.mp4','original-music.wav','assembly-verification.json'])
assert not list(root.glob('.pet-assembly-*'))
report=root/'assembly-verification.json';report.write_text('prior evidence')
try: module.assemble(config,ffmpeg)
except ValueError as error: assert 'overwrite' in str(error)
else: raise AssertionError('report must not be overwritten')
assert report.read_text()=='prior evidence'
print('verified')`;

test('真实帧检测拒绝定格、循环、只变亮度、重编码重复、单帧错片，合成失败保留已有记录', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pet-motion-'));
  t.after(async () => { const actual = resolve(directory); assert.ok(actual.startsWith(resolve(tmpdir()) + sep)); await rm(actual, { recursive: true, force: true }); });
  try {
    const result = await execute(productVideoPython(), ['-B', '-X', 'utf8', '-c', controlCode, script, directory], { windowsHide: true, timeout: 110000 });
    assert.equal(result.stdout.trim(), 'verified');
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('本机未安装 Python。');
    throw error;
  }
});
