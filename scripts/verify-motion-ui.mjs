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
const source=join(folder,'参考 01.mp4'),render=join(folder,'02 结果.mp4');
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
  async function seek(value,frame) {
    await seconds.fill(String(value));await seconds.press('Enter');
    await page.waitForFunction(f=>Number(document.querySelector('[data-motion-slider]').value)===f,frame);
    await page.waitForFunction(()=>!document.querySelector('.motion-dialog video').seeking);
    assert.equal(await timeline.inputValue(),String(frame));
  }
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
  await modal.locator('[data-quick-note="抱头"]').click();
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
  const position=i=>compare.locator('video').nth(i).evaluate(v=>v.currentTime);
  assert.equal(await position(0),8.5);
  await compare.locator('[data-beats] button').first().click();
  assert.equal(await position(0),10);
  assert.equal(await position(1),1.5);
  await screenshot('motion-compare');
  const audit=compare.locator('[data-motion-audit]');
  await audit.locator('[data-audit]').click();
  await audit.locator('[data-audit-save]').waitFor({timeout:45000});
  await audit.getByText('无对应画面',{exact:true}).first().waitFor();
  const pair=audit.locator('section').filter({hasText:'抱头'});
  assert.match(await pair.innerText(),/原片 10 秒/);
  assert.match(await pair.innerText(),/结果 1.5 秒/);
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
  assert.equal(await position(0),10);
  await screenshot('motion-aligned');
  await audit.locator('[data-audit]').click();
  await audit.locator('[data-audit-save]').waitFor({timeout:45000});
  assert.match(await pair.innerText(),/结果 1.6 秒/);
  assert.equal(await audit.locator('figure.missing').count(),0);
  await audit.locator('[data-audit]').click();
  await compare.locator('[data-close]').click();
  await page.locator('#shot-reviewStatus-1').selectOption('approved');
  await editor.click();await modal.locator('[data-motion-progress]').filter({hasText:'已核对原片'}).waitFor();
  await seek(11,330);await modal.locator('[data-quick-note="歪头"]').click();
  await control('apply').click();await modal.waitFor({state:'hidden'});
  assert.equal(await page.locator('#shot-reviewStatus-1').inputValue(),'pending');
  await save();
  const saved=await state();
  assert.equal(saved.videos.length,1);
  assert.equal(saved.videos[0].shots[1].localVideo.sha256,await hashFile(render));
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
  await page.setViewportSize({width:1320,height:900});
  const last=await batch([takes[2],takes[0]]);
  assert.deepEqual(await last.locator('select').evaluateAll(arr=>arr.map(el=>el.value)),['0','3']);
  await last.locator('[data-clip-apply]').click();
  await last.waitFor({state:'hidden'});
  for (let i=0;i<5;i++) {
    const details=page.locator('[data-shot="'+i+'"] [data-shot-details]');
    if(!await details.evaluate(el=>el.open)) await details.locator('summary').click();
    await page.locator('#shot-reviewStatus-'+i).selectOption('approved');
  }
  await page.locator('[data-video=assemble]').filter({hasText:'保存并核对'}).click();
  const assembly=page.locator('.studio-assembly');
  await assembly.locator('[data-assembly=start]').waitFor();
  assert.match(await assembly.innerText(),/30 帧\/秒/);
  await screenshot('motion-assembly');
  await assembly.locator('[data-assembly=start]').click();
  await assembly.locator('[data-assembly=draft]').waitFor({timeout:90000});
  await screenshot('motion-output');
  const final=await state();
  assert.equal(final.drafts.length,1);
  assert.equal(final.drafts[0].status,'待检查');
  assert.equal(final.drafts[0].aiGenerated,true);
  const movie=final.videos.find(v=>v.id===final.drafts[0].sourceVideoId);
  assert.equal(movie.editVerification.frameRate,30);
  assert.equal(movie.editVerification.frames,648);
  assert.equal(movie.localVideo.duration,21.6);
  assert.deepEqual(movie.editVerification.shots.map(s=>s.startFrame),[0,255,472,540,587]);
  const checked=await scanMotion(movie.asset);
  assert.equal(checked.timesUs.length,649);assert.equal(checked.timesUs.at(-1),21600000);
  assert.deepEqual(checked.timesUs,Array.from({length:649},(_,i)=>Math.round(i*1e6/30)));
  assert.equal(writes.filter(item=>item==='/api/operations/assembly').length,1);
  assert.equal(JSON.parse(await readFile(queuePath,'utf8')).items.length,0);
  assert.deepEqual(errors,[]);
  console.log('PASS sparse batch → 5 verified output clips at 30 fps, 648 frames, one AI draft only.');
}

try {
  await mkdir(dirname(queuePath));
  await writeFile(workspace,JSON.stringify(normalizeState({account:'本机分镜验证'})));
  const queue=defaultAutomation();queue.config.enabled=false;queue.config.folder='';
  await writeFile(queuePath,JSON.stringify(queue));
  const ffmpeg=await mediaEncoder();
  const encode=args=>execFileSync(ffmpeg,['-nostdin','-v','error',...args],{windowsHide:true,timeout:30000});
  encode(['-f','lavfi','-i','color=red:size=216x384:rate=30:duration=8.5',
    '-f','lavfi','-i','color=blue:size=216x384:rate=30:duration=7.233333',
    '-f','lavfi','-i','color=white:size=216x384:rate=30:duration=2.266666',
    '-f','lavfi','-i','color=yellow:size=216x384:rate=30:duration=1.566666',
    '-f','lavfi','-i','color=black:size=216x384:rate=30:duration=2.033333',
    '-filter_complex','[0:v][1:v][2:v][3:v][4:v]concat=n=5:v=1:a=0[v]','-map','[v]',
    '-c:v','libx264','-pix_fmt','yuv420p','-r','30',source]);
  encode(['-f','lavfi','-i','testsrc2=size=216x384:rate=30:duration=7.5','-c:v','libx264','-pix_fmt','yuv420p',render]);
  for (const [index,frames] of [255,68,47,61].entries())
    encode(['-f','lavfi','-i','color='+['cyan','purple','orange','gray'][index]+':size=216x384:rate=30',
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
          req.method()==='POST' && ['/api/uploads','/api/motion/scan','/api/motion/audit','/api/motion/clip','/api/motion/pack','/api/operations/assembly'].includes(pathname))writes.push(pathname);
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
