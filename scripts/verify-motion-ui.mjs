// Only synthetic clips in a private, paused workbench. No outside network.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { mediaEncoder } from '../lib/media-encoder.mjs';
import { productVideoPython } from '../server/product-video.mjs';
import { hashFile } from '../lib/fs-utils.mjs';
import { scanMotion } from '../server/motion-scan.mjs';
import { defaultAutomation } from '../shared/automation-model.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { samplePng } from '../tests/cover.fixture.mjs';
import { start, stop } from '../tests/workbench-http.fixture.mjs';

const temp=resolve(fileURLToPath(new URL('../.codex_tmp/',import.meta.url)));
await mkdir(temp,{recursive:true});
const folder=await mkdtemp(join(temp,'motion-ui-'));
const delayed=process.argv.includes('--delayed');
const originalLag=delayed ? .5:0,takeLag=delayed ? .3:0;
const pictureShift=delayed?4:-4;
const source=join(folder,'参考 01.mp4'),render=join(folder,'02 结果.mp4');
const revised=join(folder,'shot-02-revised.mp4');
const takes=[1,3,4,5].map(n=>join(folder,'shot-0'+n+'-review.mp4'));
const queuePath=join(folder,'automation','queue.json'),workspace=join(folder,'workbench.json');
const evidence=process.env.DOUFENG_TEST_EVIDENCE_DIR;
const state=async()=>JSON.parse(await readFile(workspace,'utf8'));
const errors=[],writes=[];
let browser,child,page;
async function screenshot(name) {
  if(!evidence) return;
  await mkdir(evidence,{recursive:true});
  await page.screenshot({path:join(evidence,name+'.png'),animations:'disabled'});
}

async function verify() {
  const modal=page.locator('.motion-dialog[open]');
  const editor=page.locator('.motion-entry [data-video=motion]');
  const control=key=>modal.locator('[data-motion="'+key+'"]');
  const timeline=modal.locator('[data-motion-slider]'), seconds=modal.locator('[data-motion-seconds]');
  const clips=modal.locator('[data-motion-ranges] section');
  async function seek(value,frame,beforeEnter) {
    await seconds.fill(String(value));
    await beforeEnter?.();
    await seconds.press('Enter');
    await page.waitForFunction(f=>Number(document.querySelector('[data-motion-slider]').value)===f,frame);
    await page.waitForFunction(()=>!document.querySelector('.motion-dialog video').seeking);
    assert.equal(await timeline.inputValue(),String(frame));
  }
  async function home() {
    await page.evaluate(()=>{location.hash='home';});
    await page.locator('.pulse-home').waitFor();
  }
  const resume=page.locator('.studio-resume [data-studio-resume]').first();
  async function save() {
    const response=page.waitForResponse(r=>r.url().endsWith('/api/state') && r.request().method()==='PUT');
    await page.locator('#video-save').click();
    const result=await response;
    assert.equal(result.status(),200,await result.text());
  }
  await page.locator('#video-title').fill('已填写的动作项目');
  await page.locator('#video-notes').fill('开头先停一拍');
  const character=page.locator('dialog[open] .character-select');
  const gallery=page.locator('[data-character-panel=all] button');
  await gallery.click();
  const input=character.locator('input[type=file]');
  await input.setInputFiles({name:'broken.png',mimeType:'image/png',buffer:Buffer.from('invalid')});
  await character.getByText('无法读取图片内容',{exact:false}).waitFor();
  assert.ok(await character.locator('[data-character-apply]').isDisabled());
  await input.setInputFiles({name:'image <one>.png',mimeType:'image/png',buffer:samplePng()});
  await character.locator('[data-character-apply]:enabled').click();
  await character.waitFor({state:'hidden'});
  const imagePath=await page.locator('#video-characterReference').inputValue();
  assert.equal(dirname(imagePath),join(folder,'uploads'));
  assert.equal(basename(imagePath),'character-'+await hashFile(imagePath)+'.png');
  assert.equal(writes.length,1);
  await gallery.click();
  await character.locator('[data-character-use]').first().click();
  await character.locator('[role=status]').filter({hasText:'校验通过'}).waitFor();
  await screenshot('motion-character');
  await character.locator('[data-character-apply]:enabled').click();
  assert.equal(writes.length,1);
  await editor.click();
  const [chooser]=await Promise.all([page.waitForEvent('filechooser'),control('choose').click()]);
  await chooser.setFiles(source);
  await modal.locator('[data-motion-total]').filter({hasText:'5 段'}).waitFor();
  await page.waitForFunction(()=>document.querySelector('.motion-dialog video')?.readyState>=2);
  assert.equal(await clips.count(),5);
  await control('duet').click();
  assert.ok(await modal.locator('[data-pack-characters] input').isChecked());
  assert.match(await modal.locator('[data-pack-characters]').innerText(),/1 张，覆盖 5 段/);
  await seek(10,300);
  assert.ok(Math.abs(await modal.locator('video').evaluate(v=>v.currentTime)-10-originalLag)<.002);
  await modal.locator('[data-quick-note="抱头"]').click();
  const hints=modal.locator('[data-motion-hints] button'), advice=modal.locator('[data-motion-advice]');
  await advice.click();
  assert.ok(await hints.count()>=2);
  const firstFrame=Number(await hints.first().getAttribute('data-jump'));
  await hints.first().click();
  await page.waitForFunction(()=>!document.querySelector('.motion-dialog video').seeking);
  assert.equal(await timeline.inputValue(),String(firstFrame));
  assert.ok(Math.abs(await modal.locator('video').evaluate(v=>v.currentTime)-firstFrame/30-originalLag)<.002);
  await screenshot('motion-hints');
  await control('accept').click();
  await modal.locator('[data-prompt="0"]').click();
  assert.match(await modal.locator('[data-motion-copy] textarea').inputValue(),/匹配原片此时的姿势和运动方向。/);
  await modal.locator('[data-quick-note="歪头"]').click();
  await control('undo').click();
  assert.deepEqual(await modal.locator('[data-motion-marks] [data-jump]').evaluateAll(els=>els.map(el=>+el.dataset.jump)),[firstFrame,300]);
  await modal.locator('[data-unmark="'+firstFrame+'"]').click();
  await advice.click();
  await seek(10,300);
  await control('prev').click();
  assert.equal(await timeline.inputValue(),'299');
  await control('next').click();
  await seek(11,330);await control('cut').click();
  assert.equal(await clips.count(),6);
  await control('cut').click();
  assert.equal(await clips.count(),5);
  await control('start').click();
  await modal.locator('[data-motion-error]').filter({hasText:'选段之外'}).waitFor();
  await seek(12,360);
  await modal.locator('[data-motion-note]').fill('伸爪 <右侧>');await control('mark').click();
  await modal.locator('[data-prompt="1"]').click();
  const text=await modal.locator('[data-motion-copy] textarea').inputValue();
  assert.match(text,/片段内 1.5 秒，抱头。/);
  assert.match(text,/片段内 3.5 秒，伸爪 <右侧>。/);
  assert.match(text,/7\.233333 秒/);
  assert.ok(!text.includes(basename(source)));
  await screenshot('motion-desktop');
  const [download]=await Promise.all([page.waitForEvent('download'),modal.locator('[data-export="1"]').click()]);
  assert.match(download.suggestedFilename(),/^原动作-02-f255-472-/);
  const downloaded=await scanMotion(await download.path());
  assert.equal(downloaded.timesUs.length,218);
  assert.ok(Math.abs(downloaded.timesUs.at(-1)-7233333)<=2);
  const [kit]=await Promise.all([page.waitForEvent('download',{timeout:60000}),control('pack').click()]);
  assert.match(kit.suggestedFilename(),/-5段.zip$/);
  const verifyZip=`import hashlib,sys,json,zipfile
with zipfile.ZipFile(sys.argv[1]) as f:
    assert f.testzip() is None and len(f.namelist())==13
    d=json.loads(f.read('timeline.json'))
    assert d['sourceSha256']==sys.argv[2] and len(d['shots'])==5
    assert sum(shot['durationUs'] for shot in d['shots'])==21600000
    assert sum(shot['frames'] for shot in d['shots'])==648
    for shot in d['shots']:
        assert hashlib.sha256(f.read(shot['video'])).hexdigest()==shot['sha256']
        assert shot['image']=='character-01.png'
        assert hashlib.sha256(f.read(shot['image'])).hexdigest()==shot['imageSha256']==sys.argv[5]
        assert '编辑参考视频' in f.read(shot['guide']).decode('utf-8-sig')
    assert '片段内 1.5 秒，抱头。' in f.read('shot-02.txt').decode('utf-8-sig')
    assert d['shots'][1]['beats'][0]['offsetUs']==1500000
    assert d['shots'][1]['sha256']==sys.argv[3]
    assert sys.argv[4].encode() not in f.read('timeline.json')`;
  execFileSync(productVideoPython(),['-c',verifyZip,await kit.path(),await hashFile(source),await hashFile(await download.path()),folder,await hashFile(imagePath)],{windowsHide:true,timeout:10000});
  console.log('PASS ZIP checked by Python. 5 silent clips, 5 prompts, a reused local character and two timelines.');
  await page.setViewportSize({width:360,height:800});
  await modal.evaluate(el=>{el.scrollTop=0;});
  assert.ok(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await screenshot('motion-mobile');
  let dialogMessage='';
  const unexpected=async dialog=>{dialogMessage=dialog.message();await dialog.accept();};
  page.on('dialog',unexpected);
  await control('apply').click();await modal.waitFor({state:'hidden'});
  await page.setViewportSize({width:1320,height:900});
  page.off('dialog',unexpected);
  assert.equal(dialogMessage,'');
  await page.locator('#video-duration').filter({hasText:'21.6 秒'}).waitFor();
  await save();
  const project=(await state()).videos[0];
  assert.equal(project.title,'已填写的动作项目');
  assert.equal(project.notes,'开头先停一拍');
  assert.equal(project.characterReference,imagePath);
  assert.equal(project.motionReference.sha256,await hashFile(source));
  assert.equal(project.motionReference.videoStartUs||0,originalLag*1e6);
  assert.equal(project.shots[1].motion.beats[0].frame,300);
  assert.equal(project.shots[1].motion.endUs,15733333);
  assert.equal(project.shots[1].motion.beats.length,2);
  assert.equal(project.contentDeclaration,'ai-generated');
  console.log('PASS 648 frames → 5 shots, 7.233333s silent export, marks and project saved.');
  await page.reload({waitUntil:'domcontentloaded'});
  await page.locator('[data-video=edit]').first().click();
  await page.locator('[data-video=motion][data-index="1"]').click();
  await modal.locator('[data-motion-progress]').filter({hasText:'已核对原片'}).waitFor();
  assert.equal(await timeline.inputValue(),'255');
  await modal.locator('[data-dialog-close]').click();
  await page.locator('[data-shot="1"] [data-shot-details] summary').click();
  await page.locator('[data-character-panel="1"] button').click();
  await input.setInputFiles({name:'second.png',mimeType:'image/png',buffer:samplePng('4:3',{paint:60})});
  await character.locator('figcaption').filter({hasText:'second.png'}).waitFor();
  await character.locator('[data-character-apply]:enabled').click();
  await character.waitFor({state:'hidden'});
  const alternate=await page.locator('#shot-referenceImage-1').inputValue();
  assert.ok(alternate);
  assert.notEqual(alternate,imagePath);
  assert.equal(await page.locator('#shot-referenceImage-0').inputValue(),'');
  await page.locator('[data-character-panel="1"] button').click();
  await character.locator('[data-character-reset]').click();
  assert.equal(await page.locator('#shot-referenceImage-1').inputValue(),'');
  assert.equal(await hashFile(alternate),basename(alternate).slice(10,-4));
  await page.locator('[data-video=attach-shot][data-index="1"]').click();
  const attach=page.locator('#finished-video-form'), file=attach.locator('input[type=file]'),send=attach.locator('[type=submit]:enabled');
  await file.setInputFiles(source);await send.click();
  await attach.locator('[role=alert]').filter({hasText:'原动作参考片'}).waitFor();
  await file.setInputFiles({name:'新的成片.mp4',mimeType:'video/mp4',buffer:await readFile(await download.path())});
  await send.click();
  await attach.locator('[role=alert]').filter({hasText:'静音动作参考片'}).waitFor();
  await file.setInputFiles(render);await send.click();
  await attach.waitFor({state:'detached'});
  await page.locator('[data-video=compare-shot][data-index="1"]').click();
  const compare=page.locator('.compare-dialog');
  await compare.locator('[data-details]').filter({hasText:'原动作'}).waitFor();
  await compare.locator('[data-motion-match]').filter({hasText:'长 0.267 秒'}).waitFor();
  const position=async i=>Number((await compare.locator('video').nth(i).evaluate(v=>v.currentTime)-(i?takeLag:originalLag)).toFixed(6));
  assert.ok(Math.abs(await position(0)-8.5)<.000006);
  await compare.locator('[data-beats] button').first().click();
  assert.ok(Math.abs(await position(0)-10)<.000006);
  assert.ok(Math.abs(await position(1)-1.5)<.000006);
  await screenshot('motion-compare');
  const audit=compare.locator('[data-motion-audit]');
  await audit.locator('[data-audit]').click();
  await audit.locator('[data-audit-save]').waitFor({timeout:45000});
  await audit.getByText('无对应画面',{exact:true}).first().waitFor();
  const pair=audit.locator('section').filter({hasText:'抱头'});
  assert.match(await pair.innerText(),/原片 10 秒/);
  assert.match(await pair.innerText(),/结果 1.5 秒/);
  assert.equal(await audit.locator('[data-activity] i').count(),96);
  const noMatch=audit.locator('section').filter({hasText:'无对应画面'});
  assert.equal(await noMatch.locator('h4 button').count(),0);
  const magnifier=page.locator('dialog.audit-magnifier[open]');
  await noMatch.first().locator('[data-magnify]').click();
  assert.ok(await magnifier.locator('[data-play-sample]').isDisabled());
  await page.keyboard.press('ArrowRight');
  assert.ok(await magnifier.locator('img').isHidden());
  assert.ok(await magnifier.getByText('本段已结束，没有对应画面').isVisible());
  await page.keyboard.press('Escape');
  await magnifier.waitFor({state:'hidden'});
  assert.ok(await compare.isVisible());
  await page.setViewportSize({width:360,height:780});
  await audit.locator('.audit-activity').scrollIntoViewIfNeeded();
  await screenshot('motion-activity');
  assert.ok(await compare.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
  await page.setViewportSize({width:1320,height:900});
  await compare.locator('[data-back]').click();
  await compare.locator('[data-position]').first().fill('9.5');
  await compare.locator('[data-cue]').first().click();
  await pair.getByRole('button',{name:/按入点回看/}).click();
  assert.ok(Math.abs(await position(0)-10)<.000006);
  assert.ok(Math.abs(await position(1)-1.5)<.000006);
  const [sheet]=await Promise.all([page.waitForEvent('download'),audit.locator('[data-audit-save]').click()]);
  execFileSync(productVideoPython(),['-c',`import sys,zipfile,json
with zipfile.ZipFile(sys.argv[1]) as z:
    assert z.testzip() is None
    d=json.loads(z.read("comparison.json"))
    assert sys.argv[2].encode() not in z.read("comparison.json")
    point=next(i for i in d["rows"] if "beat" in i)
    assert point["source"]["frame"]==300 and point["result"]["frame"]==45
    assert z.read("source-00300.png")[1:4]==b"PNG"
    assert any(i["source"] is None for i in d["rows"])`,await sheet.path(),folder],{windowsHide:true});
  await pair.scrollIntoViewIfNeeded();
  await screenshot('motion-checked');
  console.log('PASS comparison ZIP and missing-frame labels.');
  await compare.locator('#compare-reference').setInputFiles(render);
  await audit.waitFor({state:'hidden'});
  await compare.locator('[data-restore-track]:visible').click();
  await compare.locator('[data-motion-match]').filter({hasText:'长 0.267 秒'}).waitFor();
  await compare.locator('[data-close]').click();
  await page.locator('[data-video=trim][data-index="1"]').click();
  const trim=page.locator('.studio-trim');
  await trim.locator('[data-trim-match]:enabled').waitFor();
  await trim.getByText(/比目标多8 帧/).waitFor();
  await trim.locator('[data-estimate]:enabled').click();
  await trim.locator('[data-offset-status]').filter({hasText:'请手动核对'}).waitFor();
  assert.equal(await trim.locator('[data-offset-use]:visible').count(),0);
  assert.equal(await trim.locator('[data-point=in]').inputValue(),'0');
  await trim.locator('[data-point=in]').fill('1');
  await trim.locator('[data-trim-match]').click();
  await trim.locator('[role=alert]').filter({hasText:'没有足够画面'}).waitFor();
  await trim.locator('[data-point=in]').fill('0.1');
  await trim.locator('[data-trim-match]').click();
  assert.match(await trim.locator('output').innerText(),/217 帧/);
  await screenshot('motion-match');
  await trim.locator('[data-save-cut]').click();
  await trim.waitFor({state:'hidden'});
  await page.locator('[data-video=compare-shot][data-index="1"]').click();
  await compare.locator('[data-motion-match]').filter({hasText:'两段时长相符'}).waitFor();
  await compare.locator('[data-beats] button').first().click();
  await page.waitForFunction(()=>[...document.querySelectorAll('.compare-dialog video')].every(v=>v.readyState>=2&&!v.seeking));
  assert.ok(Math.abs(await position(1)-1.6)<0.0001);
  assert.ok(Math.abs(await position(0)-10)<.000006);
  await screenshot('motion-aligned');
  const bar=compare.locator('input[type=range]');
  await bar.press('End');
  assert.ok(Math.abs(await position(0)-15.7)<.00001);
  assert.ok(Math.abs(await position(1)-7.3)<.00001);
  // Repeated stepping must not accumulate 1 ms slider rounding error.
  await compare.locator('[data-back]').click();
  await compare.locator('[data-step]').nth(2).evaluate(b=>{for(let i=0;i<180;i++) b.click();});
  assert.ok(Math.abs(await position(0)-14.5)<.00001);
  assert.ok(Math.abs(await position(1)-6.1)<.00001);
  await compare.locator('[data-beats] button').first().click();
  await audit.locator('[data-audit]').click();
  await audit.locator('[data-audit-save]').waitFor({timeout:45000});
  assert.match(await pair.innerText(),/结果 1.6 秒/);
  assert.equal(await audit.locator('figure.missing').count(),0);
  await audit.locator('[data-audit]').click();
  await compare.locator('[data-close]').click();
  await page.locator('#shot-reviewStatus-1').selectOption('approved');
  // The scan may finish before the browser receives the first media bytes.
  // Type while the preview is pending and let metadata arrive before Enter.
  const previewUrl=url=>url.pathname==='/api/media' && url.searchParams.get('path')===project.motionReference.path;
  let release;
  const pending=new Promise(resolve=>{release=resolve;});
  const slowPreview=async route=>{
    if(route.request().resourceType()==='media') await pending;
    await route.fallback();
  };
  await page.route(previewUrl,slowPreview);
  try {
    await editor.click();await modal.locator('[data-motion-progress]').filter({hasText:'已核对原片'}).waitFor();
    await seek(11,330,async()=>{
      assert.equal(await modal.locator('video').evaluate(v=>v.readyState),0);
      release();
      await page.waitForFunction(()=>document.querySelector('.motion-dialog video')?.readyState>=2);
      assert.equal(await seconds.inputValue(),'11','预览加载完成不应覆盖正在输入的秒数');
    });
  } finally {
    release();
    await page.unroute(previewUrl,slowPreview);
  }
  assert.ok(Math.abs(await modal.locator('video').evaluate(v=>v.currentTime)-11-originalLag)<.002);
  console.log('PASS · 输入到一半预览才加载，回车准确定位到第 11 秒。');
  await modal.locator('[data-quick-note="歪头"]').click();
  await control('apply').click();await modal.waitFor({state:'hidden'});
  assert.equal(await page.locator('#shot-reviewStatus-1').inputValue(),'pending');
  await save();
  const saved=await state();
  assert.equal(saved.videos.length,1);
  assert.equal(saved.videos[0].shots[1].localVideo.sha256,await hashFile(render));
  if (delayed) {
    const receipt=saved.videos[0].shots[1].localVideo;
    assert.equal(receipt.videoStartUs,300000);
    assert.equal(receipt.videoDurationUs,7500000);
    assert.equal(receipt.duration,8.5);
    console.log('PASS audio-only heads and tails retained in source, picture-relative trim and audit.');
  }
  assert.equal(saved.videos[0].shots[1].motion.beats.length,3);
  assert.equal(saved.videos[0].shots[1].cut.frameRate,30);
  assert.equal(saved.videos[0].shots[1].cut.startFrame,3);
  assert.equal(saved.videos[0].shots[1].cut.endFrame,220);
  assert.equal(saved.drafts.length,0);
  assert.equal(JSON.parse(await readFile(queuePath,'utf8')).items.length,0);
  assert.deepEqual(errors,[]);
  console.log('PASS original rejected, 8.5s exact seek, 1.5s beat, mismatch warning, revised marks retain render.',writes);
  async function batch(files) {
    await page.locator('[data-video=clips]').click();
    const modal=page.locator('dialog[open] .studio-clips');
    await modal.locator('input[type=file]').setInputFiles(files);
    await modal.locator('[data-clip-apply]:enabled').waitFor();
    return modal;
  }
  const sparse=await batch([takes[3],takes[1]]);
  assert.deepEqual(await sparse.locator('select').evaluateAll(arr=>arr.map(el=>el.value)),['2','4']);
  await sparse.locator('select').first().selectOption('4');
  await sparse.getByText(/多个文件指向同一镜头/).waitFor();
  assert.ok(await sparse.locator('[data-clip-apply]').isDisabled());
  await sparse.locator('select').first().selectOption('2');
  await page.setViewportSize({width:360,height:780});
  await screenshot('motion-batch');
  assert.ok(await sparse.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await sparse.locator('[data-clip-apply]').click();
  await sparse.waitFor({state:'hidden'});
  const review=page.locator('dialog[open] .studio-review');
  async function approveShot(i,count) {
    await review.locator('[data-index="'+i+'"][aria-current="step"]').waitFor();
    const accept=review.locator('[data-review=approved]:enabled');
    await accept.waitFor();
    assert.equal(await review.locator('video').count(),count);
    if(i && count===1) {
      assert.match(await accept.innerText(),/本镜已看/);
      assert.equal(await review.locator('[data-play=cut]').isVisible(),false);
    }
    await accept.click();
  }
  const beforeResume=writes.length;
  await home();
  assert.equal(await resume.innerText(),'验收第 2 镜');
  assert.equal(await resume.getAttribute('data-studio-draft'),'true');
  await resume.scrollIntoViewIfNeeded();
  await screenshot('resume-mobile');
  assert.ok((await resume.boundingBox()).height>=40);
  assert.ok(await page.locator('.studio-resume').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await resume.click();
  await review.locator('[data-index="1"][aria-current="step"]').waitFor();
  for(const i of [0,3]) assert.ok(await review.locator('[data-index="'+i+'"]').isDisabled());
  await review.locator('[data-review=approved]:enabled').waitFor();
  assert.ok(Math.abs(await review.locator('video').first().evaluate(v=>v.currentTime)-takeLag-.1)<.0001);
  await screenshot('motion-sparse-review');
  await approveShot(1,1);
  await approveShot(2,2);
  await approveShot(4,1);
  await review.waitFor({state:'hidden'});
  for(const i of [1,4]) assert.equal(await page.locator('#shot-reviewStatus-'+i).inputValue(),'clipChecked');
  assert.match(await page.locator('#video-quality-summary').innerText(),/待核衔接 2/);
  assert.equal(await page.locator('#shot-reviewStatus-2').inputValue(),'approved');
  await page.setViewportSize({width:1320,height:900});
  await home();
  await page.reload();
  await resume.waitFor();
  assert.equal(await resume.innerText(),'补第 1 镜');
  await resume.scrollIntoViewIfNeeded();
  await screenshot('resume-desktop');
  await resume.click();
  await page.locator('#video-form [data-shot="0"] [data-shot-details][open]').waitFor();
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.video),'attach-shot');
  assert.equal(await page.locator('#shot-reviewStatus-1').inputValue(),'clipChecked');
  assert.equal(writes.length,beforeResume);
  const last=await batch([takes[2],takes[0]]);
  assert.deepEqual(await last.locator('select').evaluateAll(arr=>arr.map(el=>el.value)),['0','3']);
  await last.locator('[data-clip-apply]').click();
  await last.waitFor({state:'hidden'});
  await page.locator('[data-video=trim][data-index="0"]').click();
  await trim.locator('[data-estimate]:enabled').click();
  await trim.locator('[data-offset-status]').filter({hasText:'去掉开头 2 帧、结尾 1 帧'}).waitFor();
  const tryOffset=trim.locator('[data-offset-use]');
  await tryOffset.click();
  assert.equal(await trim.locator('[data-point=in]').inputValue(),'0.067');
  assert.match(await trim.locator('output').innerText(),/255 帧/);
  await screenshot('motion-estimate');
  await tryOffset.click();
  assert.equal(await trim.locator('[data-point=in]').inputValue(),'0');
  assert.match(await trim.locator('output').innerText(),/258 帧/);
  await trim.locator('xpath=ancestor::dialog').locator('[data-dialog-close]').click();
  console.log('PASS · 画面节奏建议识别开头 2 帧和结尾 1 帧，撤销恢复，静止画面不建议。');
  await page.locator('[data-video=lengths]').click();
  const lengths=page.locator('dialog[open] .motion-lengths');
  await lengths.locator('[data-length-apply]:enabled').waitFor();
  assert.equal(await lengths.locator('input:checked').count(),2);
  assert.match(await lengths.locator('[data-length-row="1"]').innerText(),/已对齐/);
  assert.match(await lengths.locator('[data-length-row="3"]').innerText(),/去掉结尾 6 帧/);
  await page.setViewportSize({width:360,height:780});
  await screenshot('motion-lengths');
  const scans=()=>writes.filter(w=>w==='/api/motion/scan').length;
  const priorScans=scans();
  await lengths.locator('[data-length-estimate]').click();
  await lengths.locator('[data-length-restore]:visible').waitFor({timeout:30000});
  assert.equal(scans()-priorScans,3);
  assert.equal(await lengths.locator('input:checked').count(),1);
  assert.match(await lengths.locator('[data-length-row="0"]').innerText(),/去头 2 帧、去尾 1 帧/);
  assert.match(await lengths.locator('[data-length-row="3"]').innerText(),/暂未勾选/);
  await screenshot('motion-estimate-many');
  await lengths.locator('[data-length-restore]').click();
  assert.equal(await lengths.locator('input:checked').count(),2);
  assert.match(await lengths.locator('[data-length-row="0"]').innerText(),/去掉结尾 3 帧/);
  await lengths.locator('[data-length-estimate]').click();
  await lengths.locator('[data-length-restore]:visible').waitFor({timeout:30000});
  await lengths.locator('[data-length-select="3"]').check();
  assert.ok(await lengths.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await lengths.locator('[data-length-apply]').click();
  await lengths.waitFor({state:'hidden'});
  await page.setViewportSize({width:1320,height:900});
  await page.locator('[data-video=review-shots]').click();
  for(const i of [0,1,3,4]) await approveShot(i,i?2:1);
  await review.waitFor({state:'hidden'});
  for(let i=0;i<5;i++) assert.equal(await page.locator('#shot-reviewStatus-'+i).inputValue(),'approved');
  await page.locator('[data-video=assemble]').filter({hasText:'保存并核对'}).click();
  const assembly=page.locator('.studio-assembly');
  await assembly.locator('[data-assembly=start]').waitFor();
  assert.match(await assembly.innerText(),/30 帧\/秒/);
  await screenshot('motion-assembly');
  await assembly.locator('[data-assembly=start]').click();
  await assembly.locator('[data-assembly=draft]').waitFor({timeout:90000});
  await screenshot('motion-output');
  let final=await state();
  assert.equal(final.drafts.length,1);
  assert.equal(final.drafts[0].status,'待检查');
  assert.equal(final.drafts[0].aiGenerated,true);
  const movie=final.videos.find(v=>v.id===final.drafts[0].sourceVideoId);
  assert.equal(movie.editVerification.frameRate,30);
  assert.equal(movie.editVerification.frames,648);
  assert.equal(movie.localVideo.duration,21.6);
  assert.deepEqual(movie.editVerification.shots.map(s=>s.startFrame),[0,255,472,540,587]);
  assert.deepEqual(movie.editVerification.shots[0].cut,{startFrame:2,endFrame:257});
  const checked=await scanMotion(movie.asset);
  assert.equal(checked.timesUs.length,649);assert.equal(checked.timesUs.at(-1),21600000);
  assert.deepEqual(checked.timesUs,Array.from({length:649},(_,i)=>Math.round(i*1e6/30)));
  assert.equal(movie.editVerification.sourceTimeline.sha256,project.motionReference.sha256);
  assert.deepEqual(movie.editVerification.sourceTimeline.ranges[1],[255,472,8500000,15733333]);
  await assembly.locator('[data-assembly=draft]').click();
  const compareFilm=page.locator('#planner-form [data-plan=compare-film]');
  await compareFilm.waitFor();
  const planner=page.locator('#planner-form');
  const saveText=async()=>{
    const response=page.waitForResponse(r=>r.url().endsWith('/api/state') && r.request().method()==='PUT');
    await planner.locator('button[type=submit]').click();
    const saved=await response;
    assert.ok(saved.ok(),await saved.text());
  };
  await planner.locator('#plan-pubTitle').fill('听到脚步声的两只猫');
  await planner.locator('#plan-caption').fill('看看哪只先伸了爪子');
  await planner.locator('#plan-hashtags').fill('#双猫');
  await saveText();
  final=await state();
  const priorWrites=writes.length;
  await home();
  assert.equal(await resume.count(),0);
  await page.goBack();
  await compareFilm.click();
  const range=compare.locator('[data-film-range]');
  await compare.locator('[data-film-range]:enabled').waitFor();
  const jumpShot=compare.locator('[data-film-shot]');
  assert.equal(await jumpShot.innerText(),'回到分镜 1');
  assert.equal(await range.inputValue(),'-1');
  assert.equal(await range.locator('option').count(),6);
  assert.match(await compare.locator('[data-film-summary]').innerText(),/各镜起点对齐/);
  const filmTime=async()=>Number((await compare.locator('video').last().evaluate(v=>v.currentTime)).toFixed(6));
  await bar.press('End');
  assert.ok(Math.abs(await filmTime()-647/30)<.00001);
  assert.equal(await jumpShot.innerText(),'回到分镜 5');
  await range.selectOption('1');
  assert.ok(Math.abs(await position(0)-8.5)<.000006);
  assert.ok(Math.abs(await filmTime()-8.5)<.000006);
  assert.equal(await jumpShot.innerText(),'回到分镜 2');
  await compare.locator('[data-beats] button').first().click();
  assert.ok(Math.abs(await position(0)-10)<.000006);
  assert.ok(Math.abs(await filmTime()-10)<.000006);
  await page.waitForFunction(()=>[...document.querySelectorAll('.compare-dialog video')].every(v=>v.readyState>=2&&!v.seeking));
  await screenshot('final-film-comparison');
  const resultProof=page.waitForResponse(r=>r.url().endsWith('/api/motion/audit'),{timeout:45000});
  await audit.locator('[data-audit]').click();
  const response=await resultProof;
  const report=await response.json();
  assert.equal(response.status(),200,report.message);
  await audit.locator('[data-audit-save]').waitFor();
  assert.match(await pair.innerText(),/结果 10 秒/);
  assert.equal(report.rows.find(r=>r.beat===0).result.frame,300);
  assert.equal(report.result.sha256,movie.localVideo.sha256);
  assert.equal(report.result.from,8500000);
  assert.equal(report.result.to,15733333);
  await range.selectOption('4');
  assert.equal(await audit.locator('[data-audit-save]').count(),0);
  assert.ok(Math.abs(await filmTime()-587/30)<.00001);
  await page.setViewportSize({width:360,height:780});
  await screenshot('final-film-mobile');
  const pace=compare.locator('.film-rhythm');
  const checkPace=pace.locator('[data-check-rhythm]');
  const checkedPace=page.waitForResponse(r=>r.url().endsWith('/api/motion/rhythm'),{timeout:45000});
  await checkPace.click();
  const paceResult=await checkedPace;
  assert.equal(paceResult.status(),200,await paceResult.text());
  await pace.locator('[data-rhythm]').first().waitFor();
  assert.equal(await pace.locator('[data-rhythm]').count(),5);
  assert.equal(await pace.locator('[data-rhythm]').first().getAttribute('data-rhythm'),'close');
  assert.ok(await pace.locator('[data-rhythm=quiet]').count()>=1);
  const trial=pace.locator('[data-trial="2"]');
  assert.equal(await trial.count(),1,await pace.innerText());
  await trial.click();
  const shifted=compare.locator('[data-compare-shift]');
  await shifted.waitFor();
  assert.ok((await shifted.innerText()).includes((pictureShift>0?'晚':'早')+'4 帧'));
  const sourceTime=async()=>await compare.locator('video').first().evaluate(v=>v.currentTime)-originalLag;
  const kept=await sourceTime();
  assert.equal(await range.inputValue(),'2');
  assert.ok(Math.abs((await filmTime()-kept)*30-pictureShift)<.001);
  await page.waitForFunction(()=>[...document.querySelectorAll('.compare-dialog video')].every(v=>v.readyState>=2&&!v.seeking));
  const sample=await compare.locator('video').evaluateAll(videos=>videos.map(video=>{
    const canvas=document.createElement('canvas');
    canvas.width=216;canvas.height=384;
    const ctx=canvas.getContext('2d');
    ctx.drawImage(video,0,0,216,384);
    return {time:video.currentTime,rgb:[...ctx.getImageData(78,82,1,1).data.slice(0,3)]};
  }));
  const refFrame=Math.round(kept*30)-472;
  const dark=[[7,10],[16,23],[28,30],[35,39],[46,51],[54,59]].some(([a,b])=>refFrame>=a&&refFrame<b);
  for(const {rgb} of sample) assert.equal(Math.max(...rgb)<45,dark,JSON.stringify({refFrame,dark,sample}));
  console.log('对齐画面核对',JSON.stringify({refFrame,dark,sample}));
  await shifted.scrollIntoViewIfNeeded();
  await screenshot('rhythm-offset-mobile');
  await shifted.locator('button').click();
  assert.ok(await shifted.isHidden());
  assert.ok(Math.abs(await sourceTime()-kept)<.00001);
  assert.ok(Math.abs(await filmTime()-kept)<.00001);
  assert.equal(await compare.locator('.film-notes li').count(),0);
  console.log('PASS · 原片和成片相差 '+pictureShift+' 帧，临时对齐后按入点恢复，原片位置不变。');
  const hold=pace.locator('[data-hold="4"] button');
  assert.equal(await hold.count(),1);
  await hold.scrollIntoViewIfNeeded();
  await screenshot('film-rhythm-mobile');
  await hold.click();
  assert.equal(await range.inputValue(),'4');
  assert.ok((await filmTime())>20 && (await filmTime())<21.1);
  assert.equal(await compare.locator('.film-notes li').count(),0);
  await pace.locator('[data-rhythm]').nth(2).locator('button').first().click();
  assert.equal(await range.inputValue(),'2');
  assert.ok((await filmTime())>15.733 && (await filmTime())<18);
  await checkPace.click();
  await checkPace.click();
  assert.equal(writes.filter(w=>w==='/api/motion/rhythm').length,1);
  await range.selectOption('4');
  console.log('PASS · 一次本机请求核对整片 5 镜的节奏，跳过切点变化，回看第 5 镜中途停顿，未自动退回。');
  assert.ok(await compare.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
  await jumpShot.click();
  await compare.waitFor({state:'hidden'});
  await page.locator('#video-form [data-shot="4"] [data-shot-details][open]').waitFor();
  assert.equal(await page.evaluate(()=>document.activeElement.closest('[data-shot]')?.dataset.shot),'4');
  await screenshot('final-return-to-shot');
  await page.locator('#shot-reviewNotes-4').fill('保留没有保存的手写内容');
  await page.goBack();
  await compareFilm.click();
  await compare.locator('[data-film-range]:enabled').waitFor();
  const notes=compare.locator('.film-notes');
  await notes.locator('summary').click();
  const flags=notes.locator('.film-note-flags');
  const settled=()=>page.waitForFunction(()=>[...document.querySelectorAll('.compare-dialog video')].every(v=>v.readyState>=2&&!v.seeking));
  await settled();
  await flags.getByText('角色变化').click();
  await flags.getByText('角色变化').click();
  assert.equal(await notes.locator('li').count(),1);
  assert.match(await notes.locator('li').innerText(),/本镜素材 0\.066667 秒/);
  await range.selectOption('1');
  await compare.locator('[data-beats] button').first().click();
  await settled();
  await flags.getByText('衔接跳变').click();
  await flags.getByText('节奏偏移').click();
  assert.equal(await notes.locator('li').count(),3);
  await notes.locator('li [data-remove]').last().click();
  await compare.locator('[data-close]').click();
  await compare.waitFor({state:'hidden'});
  const reminder=page.locator('[data-plan-row="'+final.drafts[0].id+'"]');
  const reviewShortcut=reminder.locator('[data-plan=resume-review]');
  await reviewShortcut.waitFor();
  assert.match(await planner.locator('[data-film-pending]').innerText(),/2 处返工标记/);
  const dismissReview=async text=>{
    const popup=page.waitForEvent('dialog');
    const action=reminder.locator('[data-plan=enqueue]').click();
    const warning=await popup;
    assert.match(warning.message(),text);
    await warning.dismiss();await action;
    await reminder.locator('[data-plan=enqueue]:enabled').waitFor();
  };
  await dismissReview(/2 处返工标记/);
  await page.reload();
  await page.locator('#plan-results [data-plan=refresh]').filter({hasText:'·'}).waitFor();
  const sameControl=await reviewShortcut.elementHandle();
  const refreshQueue=page.locator('#plan-results [data-plan=refresh]');
  await refreshQueue.click();
  await page.locator('#plan-results [data-plan=refresh]:enabled').waitFor();
  assert.ok(await sameControl.evaluate(button=>button.isConnected),'queue refresh discarded an unchanged review button');
  await sameControl.dispose();
  await reviewShortcut.scrollIntoViewIfNeeded();
  await screenshot('pending-review-mobile');
  await reviewShortcut.click();
  await compare.locator('[data-film-range]:enabled').waitFor();
  await notes.locator('[role=status]').filter({hasText:'已恢复'}).waitFor();
  assert.equal(await notes.locator('li').count(),2);
  await notes.locator('li [data-replay]').last().click();
  await settled();
  assert.ok(Math.abs(await filmTime()-10)<.00001);
  assert.ok(Math.abs(await compare.locator('video').first().evaluate(v=>v.currentTime)-10-originalLag)<.00001);
  await notes.locator('li [data-replay]').first().click();
  await settled();
  assert.ok(await filmTime()<.00001);
  console.log('PASS · 在本标签页刷新恢复两处返工标记，回看准确定位成片与参考原片，第 0 和第 300 帧。');
  await jumpShot.click();
  await notes.locator('[data-transfer]:focus').waitFor();
  await screenshot('film-notes-mobile');
  assert.ok(await compare.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
  assert.equal(await notes.locator('li').count(),2);
  await notes.locator('[data-transfer]').click();
  await compare.waitFor({state:'hidden'});
  assert.equal(await page.evaluate(()=>Object.keys(sessionStorage).filter(k=>k.startsWith('doufeng.film-notes.')).length),0);
  assert.equal(await page.locator('#shot-reviewStatus-0').inputValue(),'rejected');
  assert.equal(await page.locator('#shot-reviewStatus-1').inputValue(),'rejected');
  assert.equal(await page.locator('#shot-reviewStatus-2').inputValue(),'approved');
  assert.equal(await page.locator('#shot-reviewNotes-4').inputValue(),'保留没有保存的手写内容');
  assert.match(await page.locator('#shot-reviewNotes-1').inputValue(),/成片 10 秒.*参考 10 秒.*本镜素材 1\.6 秒.*衔接跳变/);
  assert.doesNotMatch(await page.locator('#shot-reviewNotes-1').inputValue(),/节奏偏移/);
  await page.reload();
  assert.equal(await page.locator('#shot-reviewStatus-1').inputValue(),'rejected');
  assert.equal(await page.locator('#shot-reviewNotes-4').inputValue(),'保留没有保存的手写内容');
  await page.goBack();
  const resumeRework=reminder.locator('[data-plan=resume-rework]');
  await resumeRework.waitFor();
  assert.equal(await reviewShortcut.count(),0);
  await dismissReview(/2 镜返工修改未保存/);
  await resumeRework.click();
  await page.locator('#video-form [data-shot="0"] [data-shot-details][open]').waitFor();
  assert.equal(await page.locator('#shot-reviewStatus-1').inputValue(),'rejected');
  assert.equal(await page.locator('#shot-reviewNotes-4').inputValue(),'保留没有保存的手写内容');
  assert.deepEqual((await state()).videos,final.videos);
  console.log('PASS · 整片时间定位、手机端标记与撤销、批量带回原分镜。保留未保存修改，刷新后可继续。');
  assert.deepEqual(writes.slice(priorWrites),['/api/motion/audit','/api/motion/rhythm']);
  assert.deepEqual((await state()).drafts,final.drafts);
  console.log('PASS · 成片与原片联播、切点和标记跳转，归档原件核对与实际第 300 帧对照，无草稿和队列写入。');
  await page.locator('[data-video=rework-pack]').click();
  const pack=page.locator('dialog[open] .studio-rework');
  await pack.locator('[data-rework-row="0"] [data-include]').uncheck();
  const fix=pack.locator('[data-rework-row="1"]');
  await fix.locator('summary').click();
  assert.match(await fix.locator('details p').innerText(),/片段内 1.5 秒，严格复现首尾帧/);
  await fix.locator('[data-fix]').uncheck();
  assert.doesNotMatch(await fix.locator('details p').innerText(),/严格复现首尾帧/);
  await fix.locator('[data-fix]').check();
  await fix.locator('summary').click();
  assert.ok(await pack.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
  await screenshot('film-rework-mobile');
  const [rework]=await Promise.all([page.waitForEvent('download',{timeout:60000}),pack.locator('[data-save-pack]').click()]);
  assert.match(rework.suggestedFilename(),/^原动作返工-.*-02\.zip$/);
  const checkRework=`import hashlib,sys,json,zipfile
with zipfile.ZipFile(sys.argv[1]) as f:
    assert f.testzip() is None
    assert set(f.namelist())=={'shot-02.mp4','shot-02.txt','分镜表.txt','timeline.json','character-01.png'}
    timeline=json.loads(f.read('timeline.json'))
    one,=timeline['shots']
    assert timeline['totalShots']==5 and one['shotNumber']==2
    assert one['frames']==217 and one['durationUs']==7233333
    assert one['fixes']==[{'flag':'衔接跳变','offsetUs':1500000}]
    assert one['sha256']==hashlib.sha256(f.read(one['video'])).hexdigest()==sys.argv[2]
    prompt=f.read(one['guide']).decode('utf-8-sig')
    assert '片段内 1.5 秒，严格复现首尾帧' in prompt
    assert '手写内容' not in prompt and '本镜素材' not in prompt and sys.argv[3] not in prompt`;
  execFileSync(productVideoPython(),['-c',checkRework,await rework.path(),await hashFile(await download.path()),folder],{windowsHide:true,timeout:10000});
  await pack.locator('[data-close-pack]').click();
  assert.deepEqual(writes.slice(priorWrites),['/api/motion/audit','/api/motion/rhythm','/api/motion/pack']);
  console.log('PASS · 仅导出第 2 镜和局部修正要求，原动作 217 帧及哈希不变。');
  await page.locator('[data-video=rework-clips]').click();
  const replace=page.locator('dialog[open] .studio-clips');
  const pickReplacement=replace.locator('input[type=file]');
  await pickReplacement.setInputFiles(takes[3]);
  await replace.locator('[role=status]').filter({hasText:'需返工'}).waitFor();
  assert.ok(await replace.locator('[data-clip-apply]').isDisabled());
  await pickReplacement.setInputFiles(revised);
  await replace.locator('[data-clip-apply]:enabled').waitFor();
  assert.equal(await replace.locator('select').inputValue(),'1');
  assert.ok(await replace.locator('[data-clip-ai]').isChecked());
  assert.ok(await replace.locator('[data-clip-ai]').isDisabled());
  await screenshot('film-replace-mobile');
  assert.ok(await replace.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
  await replace.locator('[data-clip-apply]').click();
  await replace.waitFor({state:'hidden'});
  assert.match(await page.locator('#video-title').inputValue(),/修订 2/);
  await save();
  const updated=await state();
  assert.equal(updated.videos.length,final.videos.length+1);
  for (const old of final.videos) assert.deepEqual(updated.videos.find(v=>v.id===old.id),old);
  assert.deepEqual(updated.drafts,final.drafts);
  const revision=updated.videos.find(v=>v.title.endsWith('（修订 2）'));
  assert.equal(revision.aiGenerated,true);
  assert.equal(revision.shots[1].localVideo.sha256,await hashFile(revised));
  assert.deepEqual(revision.shots.map(s=>s.reviewStatus),['rejected','pending','pending','approved','approved']);
  assert.match(revision.shots[1].reviewNotes,/衔接跳变/);
  assert.equal(revision.shots[1].cut,undefined);
  assert.equal(revision.shots[0].cut.startFrame,2);
  assert.equal(revision.shots[4].reviewNotes,'保留没有保存的手写内容');
  await home();
  assert.equal(await resume.innerText(),'返工第 1 镜');
  assert.equal(await resume.getAttribute('data-studio-draft'),'false');
  assert.equal(await resume.getAttribute('data-project'),revision.id);
  await resume.click();
  await page.locator('#shot-reviewStatus-0:focus').waitFor();
  assert.equal(await page.locator('#video-title').inputValue(),revision.title);
  console.log('PASS · 首页从暂存接着验收、按缺口补片、合成后停止提醒，保存修订后回到退回镜头。');
  console.log('PASS · 批量换入返工结果，旧分镜、旧成片和草稿不变，已通过的独立片段保留。');
  assert.equal(writes.filter(item=>item==='/api/operations/assembly').length,1);
  assert.equal(revision.revisionOf,project.id);
  await page.setViewportSize({width:1320,height:900});
  await page.locator('[data-video=review-shots]').click();
  for(const i of [0,1,2]) await approveShot(i,i?2:1);
  await review.waitFor({state:'hidden'});
  await page.locator('[data-video=assemble]').filter({hasText:'保存并核对'}).click();
  await assembly.locator('[data-assembly=start]').click();
  await assembly.locator('[data-assembly=draft]').click({timeout:90000});
  await planner.locator('#plan-version [data-version="修订版"]').waitFor();
  await compareFilm.waitFor();
  const latest=await state();
  assert.equal(latest.drafts.length,2);
  const original=latest.drafts.find(d=>d.id===final.drafts[0].id);
  const current=latest.drafts.find(d=>d.id!==original.id);
  assert.deepEqual(original,final.drafts[0]);
  assert.equal(current.pubTitle,project.title);
  assert.notEqual(current.localVideo.sha256,original.localVideo.sha256);
  assert.equal(current.localVideo.duration,21.6);
  assert.equal(current.aiGenerated,true);
  assert.equal(current.status,'待检查');
  await screenshot('studio-version');
  const oldRow=page.locator('[data-plan-row="'+original.id+'"]');
  await oldRow.getByText('旧版').waitFor();
  const warning=page.waitForEvent('dialog');
  const enqueueOld=oldRow.locator('[data-plan=enqueue]');
  const pendingClick=enqueueOld.click();
  const popup=await warning;
  assert.match(popup.message(),/已有后续成片/);
  await popup.dismiss();
  await pendingClick;
  await enqueueOld.waitFor();
  await planner.locator('#plan-version [data-plan=edit]').click();
  await planner.locator('[data-version="旧版"]').waitFor();
  assert.equal(await planner.locator('#plan-pubTitle').inputValue(),original.pubTitle);
  await planner.locator('#plan-version [data-plan=edit]').click();
  const reuseCopy=planner.locator('[data-plan=revision-copy]');
  await reuseCopy.click();
  assert.equal(await planner.locator('#plan-pubTitle').inputValue(),original.pubTitle);
  assert.equal(await planner.locator('#plan-caption').inputValue(),original.caption);
  assert.equal(await planner.locator('#plan-hashtags').inputValue(),original.hashtags);
  await planner.locator('#plan-caption').fill('修订后写的文案');
  await planner.locator('[data-plan=undo-copy]').click();
  assert.equal(await planner.locator('#plan-caption').inputValue(),'修订后写的文案');
  assert.equal(await planner.locator('#plan-pubTitle').inputValue(),project.title);
  await reuseCopy.click();
  await compareFilm.click();
  await compare.locator('[data-film-range]:enabled').waitFor();
  await compare.locator('[data-previous-cuts]').filter({hasText:'有变动的镜头 2'}).waitFor();
  const includeOld=compare.locator('[data-with-previous]');
  assert.ok(await includeOld.isHidden());
  await range.selectOption('1');
  const returnMark=compare.locator('[data-review-times] button').filter({hasText:'衔接跳变'});
  await returnMark.click();
  await settled();
  assert.ok(Math.abs(await filmTime()-10)<.00001);
  await includeOld.check();
  const [reply]=await Promise.all([
    page.waitForResponse(r=>r.url().endsWith('/api/motion/audit'),{timeout:60000}),
    audit.locator('[data-audit]').click()
  ]);
  if (!reply.ok()) throw new Error(await reply.text());
  const triple=await reply.json();
  assert.equal(triple.previous.sha256,original.localVideo.sha256);
  assert.equal(triple.result.sha256,current.localVideo.sha256);
  const matched=triple.rows.find(row=>row.offsetUs===1500000);
  assert.deepEqual(matched.review,['衔接跳变']);
  assert.deepEqual([matched.source.frame,matched.previous.frame,matched.result.frame],[300,300,300]);
  await audit.locator('[data-audit-save]').waitFor();
  assert.equal(await audit.locator('[data-activity]').count(),3);
  const comparison=audit.locator('.motion-audit-pairs section').filter({hasText:'1.5 秒 ·'}).first();
  assert.equal(await comparison.locator('img').count(),3);
  assert.match(await comparison.innerText(),/上一版 10 秒/);
  assert.match(await audit.locator('.motion-audit-pairs section').first().innerText(),/返工记录 · 衔接跳变/);
  await comparison.scrollIntoViewIfNeeded();
  await screenshot('film-versions');
  await page.setViewportSize({width:360,height:760});
  await comparison.scrollIntoViewIfNeeded();
  assert.ok(await compare.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await screenshot('film-versions-mobile');
  const readsBeforeZoom=writes.length;
  await comparison.locator('[data-magnify=previous]').click();
  assert.match(await magnifier.locator('output').innerText(),/上一版 10 秒/);
  await magnifier.locator('[data-zoom]').click();
  const area=await magnifier.locator('[data-view]').boundingBox();
  const x=area.x+area.width/2,y=area.y+area.height/2;
  await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+55,y-32);await page.mouse.up();
  const transform=()=>magnifier.locator('img').evaluate(el=>el.style.transform);
  const moved=await transform();
  assert.match(moved,/scale\(2\)/);
  assert.doesNotMatch(moved,/translate\(0%/);
  await page.keyboard.press('ArrowRight');
  assert.match(await magnifier.locator('output').innerText(),/当前版 10 秒/);
  assert.equal(await transform(),moved);
  await page.keyboard.press('ArrowDown');
  assert.doesNotMatch(await magnifier.locator('output').innerText(),/当前版 10 秒/);
  await page.keyboard.press('ArrowUp');
  await magnifier.getByRole('button',{name:'上一版',exact:true}).click();
  assert.ok(await magnifier.evaluate(el=>el.clientWidth+1>=el.scrollWidth));
  await screenshot('film-magnify-mobile');
  await magnifier.locator('[data-play-sample]').click();
  await magnifier.waitFor({state:'hidden'});
  await settled();
  assert.ok(Math.abs(await filmTime()-10)<.00001);
  assert.equal(writes.length,readsBeforeZoom);
  const [zip3]=await Promise.all([page.waitForEvent('download'),audit.locator('[data-audit-save]').click()]);
  execFileSync(productVideoPython(),['-X','utf8','-c',`import json,sys,zipfile
with zipfile.ZipFile(sys.argv[1]) as f:
    assert f.testzip() is None
    info=json.loads(f.read('comparison.json'))
    assert [(row['offsetUs'],row['review']) for row in info['rows'] if 'review' in row]==[(1500000,['衔接跳变'])]
    assert '手写内容' not in f.read('comparison.json').decode('utf-8')
    assert info['previous']['sha256']==sys.argv[2] and info['result']['sha256']==sys.argv[3]
    for key in ('source','previous','result'):
        assert 'images' not in info[key] and 'path' not in info[key]
        assert f.read(key+'-00300.png')[1:4]==b'PNG'
    assert f.read('previous-00300.png')!=f.read('result-00300.png')`,await zip3.path(),
    original.localVideo.sha256,current.localVideo.sha256],{windowsHide:true,timeout:10000});
  await includeOld.uncheck();
  assert.equal(await audit.locator('.motion-audit-pairs').count(),0);
  await page.setViewportSize({width:1320,height:900});
  console.log('PASS · 原片、上一版和当前版在各自镜内 1.5 秒取到第 300 帧。三个 PNG 与独立时间表正确，手机无横向溢出。');
  await compare.locator('[data-beats] button').first().click();
  await settled();
  assert.ok(Math.abs(await filmTime()-10)<.00001);
  const filmCover=compare.locator('[data-film-cover]');
  const covers=page.locator('.cover-modal[open]'), at=covers.locator('#cover-time');
  await filmCover.click();
  await covers.locator('[data-cover-apply]:enabled').waitFor();
  assert.equal(await at.inputValue(),'10000');
  await covers.locator('[data-dialog-close]').click();
  await covers.waitFor({state:'hidden'});
  assert.equal(await planner.locator('.cover-saved').count(),0);
  assert.equal(await range.inputValue(),'1');
  await filmCover.click();
  await covers.locator('[data-cover-apply]:enabled').waitFor();
  await covers.locator('[data-at]').last().click();
  await covers.locator('[data-current-frame]').click();
  assert.equal(await at.inputValue(),'10000');
  const started=Date.now(),receipts=[];
  const coverReceipt=async response=>{
    const url=new URL(response.url()), name=url.searchParams.get('name');
    if (url.pathname!=='/api/uploads' || !name?.startsWith('cover-')) return;
    receipts.push({name,status:response.status(),elapsedMs:Date.now()-started});
  };
  page.on('response',coverReceipt);
  await covers.locator('[data-cover-apply]:enabled').click();
  try {
    await page.waitForFunction(()=>{
      const dialog=document.querySelector('.cover-modal[open]');
      return !dialog || dialog.querySelector('[role=status].warning');
    },null,{timeout:45000});
    assert.ok(await covers.isHidden(),await page.locator('.cover-modal[open] [role=status]').allTextContents());
    assert.equal(receipts.length,3);
    assert.ok(receipts.every(r=>r.status===201));
  } finally {
    page.off('response',coverReceipt);
    console.log('封面回执',JSON.stringify(receipts));
  }
  await compare.locator('[data-close]').click();
  await planner.getByText('已核对三张本机封面').waitFor();
  await saveText();
  const afterCopy=await state();
  assert.deepEqual(afterCopy.drafts.find(d=>d.id===original.id),original);
  const savedCopy=afterCopy.drafts.find(d=>d.id===current.id);
  assert.equal(savedCopy.pubTitle,original.pubTitle);
  assert.equal(savedCopy.caption,'修订后写的文案');
  assert.equal(savedCopy.asset,current.asset);
  assert.equal(savedCopy.localCovers.atMs,10000);
  assert.equal(savedCopy.localCovers.images.length,3);
  assert.equal(savedCopy.localCovers.videoSha256,current.localVideo.sha256);
  console.log('PASS · 动作对照内选用成片第 300 帧，取消后保留原状态，确认后只在修订稿关联三种画幅。');
  assert.equal(savedCopy.localVideo.sha256,current.localVideo.sha256);
  assert.equal(savedCopy.ck1 || savedCopy.ck2 || savedCopy.ck3,false);
  assert.equal(writes.filter(item=>item==='/api/operations/assembly').length,2);
  assert.equal(JSON.parse(await readFile(queuePath,'utf8')).items.length,0);
  console.log('PASS · 两次独立合成各自 648 帧、草稿互查、修订标记不进入投稿标题。沿用和撤销文案保留手写内容，旧版送审先提示。');
  assert.deepEqual(errors,[]);
  console.log('PASS sparse batch → 5 distinct clips, 30 fps, 648 frames per version and one AI draft each.');
}

try {
  await mkdir(dirname(queuePath));
  await writeFile(workspace,JSON.stringify(normalizeState({account:'本机分镜验证'})));
  const queue=defaultAutomation();queue.config.enabled=false;queue.config.folder='';
  await writeFile(queuePath,JSON.stringify(queue));
  const ffmpeg=await mediaEncoder();
  const encode=args=>execFileSync(ffmpeg,['-nostdin','-v','error',...args],{windowsHide:true,timeout:30000});
  const videoSource=delayed?join(folder,'source-visual.mp4'):source;
  const videoTake=delayed?join(folder,'take-visual.mp4'):render;
  const finalMotion=held=>",drawbox=x=24:y=50:w=68:h=71:c=white:t=fill:enable='"+
    (held?[4,46]:[4,18,32,46]).map(n=>'between(n,'+n+','+(n+6)+')').join('+')+"'";
  const pulses=offset=>",drawbox=x=35:y=60:w=100:h=90:c=black:t=fill:enable='"+
    [9,20,35,57,76,95,119,131,159,176,203,237].map(n=>'between(n,'+(n+offset)+','+(n+offset+4)+')').join('+')+"'";
  const shiftedChanges=offset=>",drawbox=x=45:y=60:w=75:h=80:c=black:t=fill:enable='"+
    [[7,10],[16,23],[28,30],[35,39],[46,51],[54,59]].map(([a,b])=>'between(n,'+(a+offset)+','+(b+offset-1)+')').join('+')+"'";
  encode(['-f','lavfi','-i','color=red:size=216x384:rate=30:duration=8.5'+pulses(0),
    '-f','lavfi','-i','color=blue:size=216x384:rate=30:duration=7.233333',
    '-f','lavfi','-i','color=white:size=216x384:rate=30:duration=2.266666'+shiftedChanges(0),
    '-f','lavfi','-i','color=yellow:size=216x384:rate=30:duration=1.566666',
    '-f','lavfi','-i','color=black:size=216x384:rate=30:duration=2.033333'+finalMotion(false),
    '-filter_complex','[0:v][1:v][2:v][3:v][4:v]concat=n=5:v=1:a=0[v]','-map','[v]',
    '-c:v','libx264','-pix_fmt','yuv420p','-r','30',videoSource]);
  encode(['-f','lavfi','-i','testsrc2=size=216x384:rate=30:duration=7.5','-c:v','libx264','-pix_fmt','yuv420p',videoTake]);
  encode(['-f','lavfi','-i','color=green:size=216x384:rate=30','-frames:v','217','-c:v','libx264','-pix_fmt','yuv420p',revised]);
  if(delayed) {
    for(const [input,lag,duration,path] of [[videoSource,originalLag,'22.5',source],[videoTake,takeLag,'8.5',render]])
      encode(['-itsoffset',String(lag),'-i',input,'-f','lavfi','-i','anullsrc=r=48000:cl=stereo:d='+duration,
        '-map','0:v','-map','1:a','-c:v','copy','-c:a','aac',path]);
  }
  for (const [index,frames] of [258,68,53,61].entries())
    encode(['-f','lavfi','-i','color='+['cyan','purple','orange','gray'][index]+':size=216x384:rate=30'+(index===0?pulses(2):index===1?shiftedChanges(pictureShift):index===3?finalMotion(true):''),
      '-frames:v',String(frames),'-c:v','libx264','-pix_fmt','yuv420p',takes[index]]);
  const app=await start('127.0.0.1',folder);child=app.child;
  browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} :
    {channel:process.env.CHROME_CHANNEL||'chrome'})});
  const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1320,height:900},permissions:['clipboard-write']});
  await context.route('**/*',route=>{
    const req=route.request(), {origin,pathname}=new URL(req.url());
    if(origin!==app.base)return route.abort();
    if(!['GET','HEAD'].includes(req.method())){
      if(req.method()==='PUT' && pathname==='/api/state' ||
          req.method()==='POST' && ['/api/uploads','/api/motion/scan','/api/motion/audit','/api/motion/rhythm','/api/motion/clip','/api/motion/pack','/api/operations/assembly'].includes(pathname))writes.push(pathname);
      else {errors.push('Unplanned write '+pathname);return route.abort();}
    }
    return route.continue();
  });
  page=await context.newPage();page.setDefaultTimeout(13000);
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(app.base+'/#video',{waitUntil:'domcontentloaded'});
  await verify();
} catch(error) {
  if(page && !page.isClosed()) {
    await screenshot('failure').catch(()=>{});
    console.error((await page.locator('body').innerText()).slice(-900));
  }
  console.error(errors,writes);
  throw error;
} finally {
  await browser?.close();await stop(child);
  if(dirname(folder)===temp && /^motion-ui-[A-Za-z0-9]+$/.test(basename(folder)))
    await rm(folder,{recursive:true,force:true,maxRetries:3});
}
