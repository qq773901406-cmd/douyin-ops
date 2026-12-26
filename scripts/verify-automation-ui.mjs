// Optional end-to-end check. Only an isolated, paused workbench is started.
// The browser can reach localhost fixture pages but cannot enable a publisher.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { productVideoPython } from '../server/product-video.mjs';
import { distributionHandler } from '../server/distribution-preparation.mjs';
import { BilibiliWorkflow } from '../server/bilibili-workflow.mjs';
import { defaultAutomation } from '../shared/automation-model.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { start, stop } from '../tests/workbench-http.fixture.mjs';

const temp = resolve(fileURLToPath(new URL('../.codex_tmp/', import.meta.url)));
await mkdir(temp, { recursive: true });
const folder = await mkdtemp(join(temp, 'auto-ui-'));
const inbox = join(folder, 'videos'), original = join(inbox, '01 橘猫跳舞.mp4');
const queuePath = join(folder, 'automation', 'queue.json');
const queue = async () => JSON.parse(await readFile(queuePath, 'utf8'));
const sha256 = async file => createHash('sha256').update(await readFile(file)).digest('hex');
const evidence = process.env.DOUFENG_TEST_EVIDENCE_DIR;
const intake = process.argv.includes('--intake');
const covers = process.argv.includes('--covers');
const planner = process.argv.includes('--planner') || covers;
const studio = process.argv.includes('--studio');
const clips = process.argv.includes('--clips');
const trim = process.argv.includes('--trim');
const retry = process.argv.includes('--retry');
const assembly = process.argv.includes('--assembly') || clips || trim || retry;
const secondClip = join(inbox,'05 横屏.mp4');
let child, browser, page;
const errors = [], writes = [];

async function screenshot(name) {
  if (!evidence) return;
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: join(evidence, name + '.png'), animations: 'disabled' });
}

async function verifyIntake() {
  const picker = page.locator('[data-auto=pick-files]');
  const modal = page.locator('dialog[open] .auto-import');
  const confirm = modal.locator('[data-start-import]');
  const done = modal.locator('[data-stop-import]').filter({ hasText: '完成' });
  const summary = modal.locator('[data-import-summary]');
  await picker.waitFor();
  assert.equal(await page.locator('#auto-folder').inputValue(), '');
  assert.ok(await page.locator('[data-auto=scan]').isDisabled());
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), picker.click()]);
  assert.ok(chooser.isMultiple());
  await chooser.setFiles([original, ...['02 改名后.mp4', '03 损坏.mp4', '04 复制中.mp4'].map(name => join(inbox, name))]);
  await modal.waitFor();
  assert.match(await summary.innerText(), /3 个可导入/);
  assert.match(await modal.locator('li').last().innerText(), /文件为空/);
  assert.equal(writes.length, 0);
  await screenshot('intake-preview');
  await confirm.click();
  await done.waitFor();
  assert.match(await summary.innerText(), /新增 1 条 · 已有 1 条 · 未导入或待核对 2 条/);
  assert.match(await modal.locator('li').nth(2).innerText(), /视频内容/);
  const first = await queue();
  assert.equal(first.config.folder, '');
  assert.equal(first.config.enabled, false);
  assert.equal(first.items.length, 1);
  const [row] = first.items;
  assert.equal(row.status, 'pending');
  assert.equal(row.localImport.sha256, await sha256(original));
  assert.equal(row.localImport.sha256, await sha256(row.sourcePath));
  assert.equal(dirname(row.sourcePath), join(folder, 'automation', 'inbox'));
  assert.deepEqual(await readdir(dirname(row.sourcePath)), [basename(row.sourcePath)]);
  assert.deepEqual(await modal.locator('a').evaluateAll(links => links.map(a => a.getAttribute('href'))),
    Array(2).fill('#automation?record=' + row.id));
  await page.setViewportSize({ width: 360, height: 800 });
  assert.ok(await page.locator('dialog[open]').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await screenshot('intake-result-mobile');
  await done.click();
  await modal.waitFor({ state: 'detached' });
  assert.equal(await page.locator('#auto-filter').inputValue(), 'added');
  await page.locator('.automation-item [data-auto=review]').click();
  await page.locator('.automation-asset-check').filter({ hasText: '360 × 640 · 2 秒' }).waitFor();
  const declaration = page.locator('#auto-declaration');
  assert.equal(await declaration.inputValue(), 'ai-generated');
  assert.equal(await declaration.locator('option:enabled').count(),1);
  assert.match(await page.locator('#auto-declaration-note').innerText(),/本机相同视频/);
  assert.equal(await page.locator('#automation-review [name=reviewed]').isChecked(),false);
  assert.equal(await page.locator('#automation-review .auto-copy-note').isVisible(),false);
  assert.deepEqual((await queue()).items, first.items);
  console.log('PASS · 改名导入后核对原视频的 AI 声明，保留跨平台投稿边界，不改队列和授权。');
  await screenshot('intake-review-mobile');
  await page.locator('dialog[open] [data-dialog-close]').click();
  await page.setViewportSize({ width: 1320, height: 860 });
  const holder = await page.evaluateHandle(() => Object.assign(document.createElement('input'), { type: 'file' }));
  await holder.asElement().setInputFiles(original);
  const dataTransfer = await holder.evaluateHandle(input => {
    const data = new DataTransfer();
    data.items.add(input.files[0]);
    return data;
  });
  const drop = page.locator('[data-video-drop]');
  await drop.dispatchEvent('dragover', { dataTransfer });
  assert.match(await drop.getAttribute('class'), /is-dragging/);
  await drop.dispatchEvent('drop', { dataTransfer });
  assert.doesNotMatch(await drop.getAttribute('class'), /is-dragging/);
  await confirm.click();
  await done.waitFor();
  assert.match(await summary.innerText(), /新增 0 条 · 已有 1 条/);
  await done.click();
  assert.deepEqual((await queue()).items, first.items);
  assert.deepEqual(await readdir(dirname(row.sourcePath)), [basename(row.sourcePath)]);
  assert.deepEqual(writes.map(w => w.path), Array(4).fill('/api/automation/import-video'));
  assert.equal(new Set(writes.map(w => w.requestId)).size, 4);
  await rename(row.sourcePath, join(inbox, 'moved.mp4'));
  await page.locator('#auto-video-files').setInputFiles(join(inbox, '02 改名后.mp4'));
  await confirm.click();
  await done.waitFor();
  assert.match(await summary.innerText(), /新增 0 条 · 已有 0 条 · 恢复副本 1 条/);
  await done.click();
  const after = await queue();
  assert.equal(after.items.length, 1);
  assert.equal(after.items[0].id, row.id);
  assert.equal(after.items[0].title, row.title);
  assert.equal(after.items[0].status, 'pending');
  assert.equal(after.config.enabled, false);
  assert.notEqual(after.items[0].sourcePath, row.sourcePath);
  assert.equal(await sha256(after.items[0].sourcePath), row.localImport.sha256);
  assert.equal(await sha256(join(inbox, 'moved.mp4')), row.localImport.sha256);
  await page.locator('.automation-item [data-auto=review]').click();
  await page.locator('.automation-asset-check').filter({ hasText: '视频版本已核对' }).waitFor();
  await page.locator('dialog[open] [data-dialog-close]').click();
  assert.equal(writes.length, 5);
  console.log('PASS · 本地副本移走后，重新选择相同内容即可恢复原记录，保持待审批。');
  assert.deepEqual(errors, []);
  console.log('PASS · 空目录直接选择、改名去重、损坏文件拦截、竖屏视频预览、拖放重复视频。没有批准或启用排期。');
}

async function verifyClipBatch() {
  const modal = page.locator('.studio-clips'), list = modal.locator('[data-clip-list]');
  const trigger = page.locator('[data-video=clips]'), send = modal.locator('[data-clip-apply]');
  const move = (index,op) => list.locator('[data-row="'+index+'"] [data-clip-op="'+op+'"]').click();
  await trigger.click();
  const file = modal.locator('input[type=file]');
  await file.setInputFiles([original]);
  await modal.locator('[data-clip-apply]:enabled').waitFor();
  await file.setInputFiles(Array(13).fill(original));
  await modal.getByText(/本次选择未应用/).waitFor();
  assert.equal(await send.isDisabled(),true);
  assert.equal(await list.locator('[data-row]').count(),0);
  await file.setInputFiles([secondClip,join(inbox,'03 损坏.mp4'),join(inbox,'02 改名后.mp4'),original]);
  await list.getByText('无法预览',{exact:false}).waitFor();
  assert.equal(await send.isDisabled(),true);
  assert.equal(await list.locator('[data-clip-op=preview]').first().innerText(),'01 橘猫跳舞.mp4');
  await move(2,'remove');
  await modal.locator('[data-clip-apply]:enabled').waitFor();
  await move(0,'preview');
  await page.waitForFunction(()=>document.querySelector('.studio-clips video')?.readyState>=1);
  await screenshot('batch-preview');
  await move(0,'preview');
  await modal.locator('[data-clip-ai]').check();
  await send.click();
  await modal.locator('[role=alert]').filter({hasText:'检测到重复视频'}).waitFor();
  assert.equal(await page.locator('#video-title').inputValue(),'');
  assert.equal(writes.filter(w=>w.path==='/api/uploads').length,2);
  await screenshot('batch-duplicate');
  await move(1,'remove');
  await move(1,'up');
  await page.setViewportSize({width:360,height:760});
  assert.equal(await list.locator('[data-clip-op=preview]').first().innerText(),'05 横屏.mp4');
  assert.ok(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await screenshot('batch-sorted-mobile');
  const blocked = new Promise(resolve=>{
    page.route('**/api/uploads?*', async route=>resolve(route),{times:1});
  });
  await send.click();
  const request = await blocked;
  await modal.locator('[data-clip-stop]').click();
  await request.abort().catch(()=>{});
  await modal.locator('[role=alert]').filter({hasText:'复制已停止'}).waitFor();
  assert.equal(await page.locator('[data-shot]').count(),1);
  assert.equal(await page.locator('#shot-action-0').inputValue(),'');
  assert.equal(await page.locator('#video-title').inputValue(),'');
  await send.click();
  await modal.waitFor({state:'detached'});
  assert.equal(writes.filter(w=>w.path==='/api/uploads').length,3);
  assert.equal(writes.filter(w=>w.path!=='/api/uploads').length,0);
  assert.equal(await page.locator('[data-shot]').count(),2);
  assert.equal(await page.locator('#video-title').inputValue(),'05 横屏');
  assert.equal(await page.locator('#video-ratio').inputValue(),'16:9');
  assert.equal(await page.locator('#shot-action-1').inputValue(),'01 橘猫跳舞');
  assert.equal(await page.locator('#shot-reviewStatus-0').inputValue(),'pending');
  await page.reload();
  await page.locator('[data-shot="1"]').waitFor();
  const put=page.waitForResponse(r=>r.url().endsWith('/api/state') && r.request().method()==='PUT');
  await page.locator('#video-save').click();
  assert.ok((await put).ok());
  const state=JSON.parse(await readFile(join(folder,'workbench.json'),'utf8'));
  assert.equal(state.videos.length,1);
  assert.equal(state.drafts.length,0);
  assert.equal(state.videos[0].contentDeclaration,'ai-generated');
  assert.equal(state.videos[0].shots[1].localVideo.sha256,await sha256(original));
  await page.locator('#video-search').fill('01 橘猫跳舞.mp4');
  await page.locator('.project-card').filter({hasText:'05 横屏'}).waitFor();
  assert.deepEqual((await queue()).items,[]);
  assert.deepEqual(errors,[]);
  console.log('PASS · 批量选片、坏片移除、重复拦截、排序与移动端预览，取消后保留原分镜，刷新恢复声明和素材，按镜头文件名可找回项目。');
}

async function verifyShotReview() {
  const modal=page.locator('dialog[open] .studio-review');
  const trigger=page.locator('[data-video=review-shots]'), pass=modal.locator('[data-review=approved]');
  const reject=modal.locator('[data-review=rejected]'), bar=modal.locator('[data-position] input');
  const ready=async()=>modal.locator('[data-review=approved]:enabled').waitFor();
  const proof='**/api/media?*';
  const mismatch=route=>route.request().method()==='HEAD'?route.fulfill({status:409,body:''}):route.fallback();
  await page.route(proof,mismatch);
  await trigger.click();
  await modal.locator('[role=alert]').filter({hasText:'与导入时不同'}).waitFor();
  assert.ok(await pass.isDisabled());
  await page.locator('dialog[open] [data-dialog-close]').click();
  await page.unroute(proof,mismatch);
  await trigger.click();
  await ready();
  assert.equal(await modal.locator('video').count(),1);
  assert.equal(await bar.getAttribute('min'),'12');
  assert.equal(await bar.getAttribute('max'),'35');
  await modal.locator('[data-step="1"]').click();
  assert.equal(await bar.inputValue(),'13');
  await modal.locator('[data-boundary]').click();
  assert.equal(await bar.inputValue(),'12');
  await modal.locator('[data-play=clip]').click();
  await page.waitForFunction(()=>document.querySelector('.studio-review video')?.currentTime>1.1);
  await page.waitForFunction(()=>document.querySelector('.studio-review video')?.paused);
  assert.equal(await bar.inputValue(),'35');
  await pass.click();
  await ready();
  assert.equal(await modal.locator('video').count(),2);
  const positions=()=>modal.locator('video').evaluateAll(v=>v.map(t=>Math.round(t.currentTime*24)));
  assert.deepEqual(await positions(),[35,0]);
  await screenshot('cut-review-mobile');
  assert.ok(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await modal.locator('[data-play=cut]').click();
  await page.waitForFunction(()=>document.querySelectorAll('.studio-review video')[1]?.currentTime>0.25);
  await page.waitForFunction(()=>document.querySelectorAll('.studio-review video')[1]?.paused);
  assert.deepEqual(await positions(),[35,11]);
  await modal.locator('summary').click();
  await modal.getByText('动作不符',{exact:true}).click();
  await modal.getByText('动作不符',{exact:true}).click();
  assert.equal(await modal.locator('textarea').inputValue(),'[原片 0.458 秒] 动作不符');
  await page.setViewportSize({width:1320,height:860});
  await screenshot('cut-review-notes');
  const inView=button=>button.evaluate(btn=>{
    const pos=btn.getBoundingClientRect(),outer=btn.closest('dialog').getBoundingClientRect();
    return pos.top>=outer.top && pos.bottom<=outer.bottom && pos.bottom<=innerHeight;
  });
  assert.ok(await inView(pass));
  await page.setViewportSize({width:320,height:570});
  await screenshot('cut-review-small');
  assert.ok(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  assert.ok(await inView(pass));
  await reject.click();
  await modal.waitFor({state:'detached'});
  assert.equal(await page.locator('#shot-reviewStatus-0').inputValue(),'approved');
  assert.equal(await page.locator('#shot-reviewStatus-1').inputValue(),'rejected');
  assert.match(await page.locator('#shot-reviewNotes-1').inputValue(),/动作不符/);
  await page.reload();
  await trigger.click();
  await ready();
  assert.equal(await modal.locator('video').count(),2);
  assert.match(await modal.locator('textarea').inputValue(),/动作不符/);
  await pass.click();
  await modal.waitFor({state:'detached'});
  assert.equal(await page.locator('#shot-reviewStatus-1').inputValue(),'approved');
  assert.equal(writes.filter(w=>w.path!=='/api/uploads').length,0);
  assert.deepEqual(errors,[]);
  console.log('PASS · 视频被替换时拒绝验收，按选段连看前后半秒，备注定位、退回和刷新恢复，不拼接或送审。');
}

async function verifyAssembly() {
  const trigger = page.locator('[data-video=assemble]'), file = page.locator('#finished-file');
  const modal = page.locator('dialog[open] .studio-assembly');
  const send = page.locator('#finished-video-form [type=submit]:enabled');
  const start = modal.locator('[data-assembly=start]'), draft = modal.locator('[data-assembly=draft]');
  const outcome = modal.locator('video');
  const source = async () => JSON.parse(await readFile(join(folder,'workbench.json'),'utf8'));
  const pick = async (path,name) => {
    await file.setInputFiles(path);
    await page.locator('#finished-video-form [data-file-info]').filter({hasText:name}).waitFor();
  };
  await page.locator('[data-video=add-shot]').click();
  await trigger.filter({hasText:'前往镜头 1'}).click();
  await page.locator('[data-video=attach-shot][data-index="0"]').click();
  await pick(original,'360 × 640');
  await page.locator('#finished-ai').check();
  await send.click();
  await file.waitFor({state:'detached'});
  assert.equal(await page.locator('#video-title').inputValue(),'01 橘猫跳舞');
  assert.equal(await page.locator('#shot-action-0').inputValue(),'01 橘猫跳舞');
  assert.equal(await page.locator('#shot-reviewStatus-0').inputValue(),'pending');
  await page.locator('#shot-reviewStatus-0').selectOption('approved');
  await trigger.filter({hasText:'前往镜头 2'}).click();
  await page.locator('[data-video=attach-shot][data-index="1"]').click();
  await pick(join(inbox,'02 改名后.mp4'),'360 × 640');
  await send.click();
  await page.locator('#finished-video-form [role=alert]').filter({hasText:'其他镜头'}).waitFor();
  await pick(secondClip,'400 × 240');
  await send.click();
  await file.waitFor({state:'detached'});
  assert.equal(await page.locator('#shot-reviewStatus-1').inputValue(),'pending');
  await page.locator('#shot-reviewStatus-1').selectOption('approved');
  if (trim) {
    await page.locator('[data-video=trim][data-index="0"]').click();
    const editor=page.locator('.studio-trim'), save=editor.locator('[data-save-cut]');
    await editor.locator('[data-save-cut]:enabled').waitFor();
    await editor.locator('[data-point=in]').fill('0.5');
    await editor.locator('[data-point=out]').fill('0.25');
    assert.ok(await save.isDisabled());
    await editor.locator('[data-point=out]').fill('1.5');
    await editor.locator('output').filter({hasText:'24 帧'}).waitFor();
    await editor.getByLabel('出点往后一帧').click();
    await editor.locator('output').filter({hasText:'25 帧'}).waitFor();
    await editor.getByLabel('出点往前一帧').click();
    await editor.locator('output').filter({hasText:'24 帧'}).waitFor();
    await editor.locator('[data-play-cut]').click();
    await page.waitForFunction(()=>document.querySelector('.studio-trim video')?.currentTime>0.8);
    await page.waitForFunction(()=>document.querySelector('.studio-trim video')?.paused);
    assert.ok(await editor.locator('video').evaluate(v=>v.currentTime>1.42 && v.currentTime<1.75));
    await page.setViewportSize({width:360,height:760});
    await screenshot('clip-trim-mobile');
    assert.ok(await editor.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
    await save.click();
    await page.locator('[data-selected-cut]').filter({hasText:'0.5–1.5 秒'}).waitFor();
    for (const i of [0,1]) {
      const review=page.locator('#shot-reviewStatus-'+i);
      assert.equal(await review.inputValue(),'pending');
    }
    await verifyShotReview();
    await page.setViewportSize({width:1320,height:860});
    const compare=page.locator('.compare-dialog');
    const show=async index=>{
      await page.locator('[data-video=compare-shot][data-index="'+index+'"]').click();
      await compare.locator('[data-details]').filter({hasText:'项目原片'}).waitFor();
    };
    await show(0);
    await compare.locator('[data-reuse]').check();
    await compare.locator('#compare-reference').setInputFiles(original);
    await compare.locator('[data-range]').filter({hasText:'共同范围 1.00 秒'}).waitFor();
    await compare.locator('[data-step]').filter({hasText:'＋ 1 帧'}).click();
    await compare.locator('[data-times]').filter({hasText:'0.54 秒'}).waitFor();
    await compare.locator('#compare-note').fill('核对入点');
    await compare.locator('[data-add]').click();
    await screenshot('motion-first');
    await compare.locator('[data-close]').click();
    assert.match(await page.locator('#shot-reviewNotes-0').inputValue(),/原片|本镜 0\.54 秒/);
    await show(1);
    await compare.getByText('按前镜时长估算 1.00 秒').waitFor();
    assert.ok(await compare.locator('[data-reuse]').isChecked());
    assert.equal(await compare.locator('video').count(),2);
    assert.deepEqual(await compare.locator('[data-track-name]').allTextContents(),[basename(original),basename(secondClip)]);
    await compare.locator('#compare-local').setInputFiles(original);
    await compare.getByText(/临时对照，项目未换片/).waitFor();
    await compare.locator('[data-restore-track]:visible').click();
    await compare.locator('[data-details]').filter({hasText:'项目原片'}).waitFor();
    assert.equal(await compare.locator('[data-track-name]').last().textContent(),basename(secondClip));
    await page.setViewportSize({width:360,height:760});
    await screenshot('motion-second-mobile');
    assert.ok(await compare.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await compare.locator('[data-reuse]').uncheck();
    await compare.locator('[data-close]').click();
    await show(0);
    assert.equal(await compare.locator('video').count(),1);
    await compare.locator('[data-close]').click();
    assert.equal(writes.filter(w=>w.path==='/api/uploads').length,3);
    await page.setViewportSize({width:1320,height:860});
  }
  await page.reload();
  await trigger.filter({hasText:'保存并核对'}).waitFor();
  assert.equal((await source()).drafts.length,0);
  await trigger.click();
  await start.waitFor();
  assert.match(await modal.innerText(),trim?/2\.5 秒/:/3\.5 秒/);
  assert.match(await modal.innerText(),/AI 生成声明/);
  assert.equal(await modal.locator('ol li').count(),2);
  await screenshot('assembly-order');
  await page.setViewportSize({width:360,height:760});
  await screenshot('assembly-order-mobile');
  assert.ok(await modal.evaluate(e=>e.scrollWidth <= e.clientWidth+1));
  assert.equal(writes.filter(w=>w.path==='/api/operations/assembly').length,0);
  if (retry) {
    const asset=(await source()).videos[0].shots[0].asset, moved=join(inbox,'held.mp4');
    assert.equal(dirname(asset),join(folder,'uploads'));
    await rename(asset,moved);
    await start.click();
    const repeat=modal.locator('[data-assembly=retry]');
    await repeat.waitFor({timeout:30000});
    assert.equal((await source()).drafts.length,0);
    assert.match(await modal.locator('[role=status]').innerText(),/无法读取镜头/);
    await screenshot('assembly-retry-mobile');
    assert.equal(writes.filter(w=>w.path==='/api/operations/assembly').length,1);
    await rename(moved,asset);
    await repeat.click();
    await repeat.waitFor({state:'detached'});
    console.log('PASS · 缺少素材时只保留原任务。放回原文件后明确重试，未覆盖第一次结果。');
  } else await start.click();
  await draft.or(modal.locator('[data-assembly=refresh]')).first().waitFor({timeout:60000});
  assert.ok(await draft.isVisible(),await modal.innerText());
  await page.waitForFunction(()=>document.querySelector('.studio-assembly video')?.readyState>=2);
  assert.match(await modal.innerText(),trim?/2\.5 秒 · 60 帧/:/3\.5 秒 · 84 帧/);
  assert.ok(await outcome.evaluate((v,duration)=>Math.abs(v.duration-duration)<0.04 && v.videoWidth<v.videoHeight,trim?2.5:3.5));
  await screenshot('assembly-result-mobile');
  assert.ok(await modal.evaluate(e=>e.scrollWidth <= e.clientWidth+1));
  const data = await source(), record = data.drafts[0];
  assert.equal(data.videos.length,2);
  assert.equal(data.drafts.length,1);
  assert.equal(record.status,'待检查');
  assert.equal(record.aiGenerated,true);
  assert.equal(record.contentDeclaration,'ai-generated');
  assert.equal(record.localVideo.sha256,await sha256(record.asset));
  assert.equal(data.videos.find(v=>v.id===record.sourceVideoId).asset,record.asset);
  const project = data.videos.find(v=>v.id!==record.sourceVideoId);
  assert.equal(project.asset,'');
  if (trim) {
    assert.deepEqual(project.shots[0].cut,{startFrame:12,endFrame:36,sha256:await sha256(original)});
    const video=data.videos.find(v=>v.id===record.sourceVideoId);
    assert.equal(video.editVerification.frames,60);
    assert.deepEqual(video.editVerification.shots[0].cut,{startFrame:12,endFrame:36});
  }
  assert.deepEqual(project.shots.map(s=>s.reviewStatus),['approved','approved']);
  assert.equal(project.shots[1].localVideo.sha256,await sha256(secondClip));
  await draft.click();
  await page.locator('#planner-form [data-ai-label]').waitFor();
  assert.equal(await page.locator('#plan-asset').inputValue(),record.asset);
  assert.equal(await page.locator('#plan-pubTitle').inputValue(),project.title);
  assert.equal(await page.locator('#plan-asset').isEditable(),false);
  assert.equal(await page.locator('#plan-platform').isDisabled(),true);
  await page.locator('[data-plan=materials][data-id="'+record.id+'"]').click();
  const exportBox=page.locator('dialog.materials-modal[open]');
  await exportBox.getByText('含 AI 生成内容',{exact:false}).waitFor();
  await exportBox.getByText('未附封面',{exact:false}).waitFor();
  const [exported]=await Promise.all([page.waitForEvent('download'),exportBox.locator('[data-material-download]').click()]);
  const packed=await readFile(await exported.path());
  assert.ok(packed.includes(await readFile(record.asset)));
  assert.ok(!packed.includes(record.asset));
  assert.equal((await queue()).items.length,0);
  await exportBox.locator('[data-dialog-close]').click();
  await page.goBack();
  await page.reload();
  await page.setViewportSize({width:1320,height:860});
  await page.locator('.project-card [data-video=edit][data-id="'+project.id+'"]').click();
  await trigger.click();
  await draft.waitFor();
  assert.equal(await start.count(),0);
  await screenshot('assembly-result');
  await modal.locator('[data-assembly=task]').click();
  await page.locator('article.df-located').filter({hasText:'分镜合成'}).waitFor();
  assert.ok(page.url().endsWith('#operations?record='+record.sourceMediaTaskId));
  assert.equal(writes.filter(w=>w.path==='/api/operations/assembly').length,retry?2:1);
  assert.equal(writes.filter(w=>w.path==='/api/state').length,1);
  const records=JSON.parse(await readFile(join(folder,'tasks','state.json'),'utf8'));
  const history=records.runs.filter(r=>r.kind==='media.studio');
  assert.deepEqual(history.map(r=>r.status),retry?['requires_action','completed']:['completed']);
  if (retry) assert.equal(history.at(-1).input.retryOf,history[0].taskId);
  assert.equal((await source()).drafts.length,1);
  assert.deepEqual((await queue()).items,[]);
  assert.deepEqual(errors,[]);
  console.log('PASS · 分镜导入、改名重复拦截、逐镜验收和刷新恢复。真实本机合成 ' + (trim?'60 帧（首镜截取）':'84 帧') + '，响应丢失后只读恢复，核对草稿和历史任务，未入队。');
}

async function verifyStudio() {
  const trigger = page.locator('[data-video=import-finished]');
  const modal = page.locator('#finished-video-form'), file = modal.locator('#finished-file');
  const submit = modal.locator('[type=submit]'), title = modal.locator('#finished-title');
  await trigger.click();
  await file.setInputFiles(join(inbox,'03 损坏.mp4'));
  await modal.locator('[role=alert]').filter({ hasText:'无法预览' }).waitFor();
  assert.ok(await submit.isDisabled());
  await file.setInputFiles(original);
  await modal.locator('[data-file-info]').filter({ hasText:'360 × 640 · 2 秒' }).waitFor();
  assert.equal(await title.inputValue(),'01 橘猫跳舞');
  assert.ok(await modal.locator('video').evaluate(v => v.readyState >= 2));
  await modal.locator('#finished-ai').check();
  await file.setInputFiles({ name:'错选图片.png', mimeType:'image/png', buffer:Buffer.from('not a video') });
  await modal.locator('[role=alert]').filter({hasText:'请选择 MP4'}).waitFor();
  assert.ok(await submit.isDisabled());
  assert.ok(await modal.locator('video').isHidden());
  assert.equal(await title.inputValue(),'');
  assert.equal(await modal.locator('#finished-ai').isChecked(),false);
  await file.setInputFiles(original);
  await modal.locator('[data-file-info]').filter({ hasText:'360 × 640 · 2 秒' }).waitFor();
  assert.equal(writes.length,0);
  await title.fill('橘猫和布偶的日常');
  await modal.locator('#finished-ai').check();
  await screenshot('studio-import');
  await page.setViewportSize({width:390,height:844});
  await screenshot('studio-import-mobile');
  assert.ok(await modal.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  const blocked = new Promise(resolve => {
    page.route('**/api/uploads?*', async route => { resolve(route); },{times:1});
  });
  await submit.click();
  const request = await blocked;
  await modal.locator('[data-cancel]').click();
  await request.abort().catch(()=>{});
  assert.ok(await submit.isEnabled());
  assert.equal(await modal.locator('#finished-ai').isChecked(),true);
  assert.equal(writes.length,0);
  const put = page.waitForResponse(r=>r.url().endsWith('/api/state') && r.request().method()==='PUT');
  await submit.click();
  assert.ok((await put).ok());
  await page.locator('#planner-form [data-ai-label]').waitFor();
  assert.equal(await page.locator('#plan-pubTitle').inputValue(),'橘猫和布偶的日常');
  assert.equal(await page.locator('#plan-status').inputValue(),'待检查');
  const initial = JSON.parse(await readFile(join(folder,'workbench.json'),'utf8'));
  assert.equal(initial.videos.length,1);
  assert.equal(initial.videos[0].localVideo.duration,2);
  assert.equal(initial.videos[0].shots[0].reviewStatus,'pending');
  assert.equal(initial.drafts.length,1);
  assert.equal(initial.drafts[0].contentDeclaration,'ai-generated');
  assert.equal(initial.drafts[0].localVideo.sha256,await sha256(original));
  assert.equal(initial.drafts[0].localVideo.fileName,'01 橘猫跳舞.mp4');
  await page.locator('[data-plan-row]').filter({hasText:'01 橘猫跳舞.mp4'}).waitFor();
  assert.equal(initial.drafts[0].sourceVideoId,initial.videos[0].id);
  await page.goBack();
  await trigger.click();
  await file.setInputFiles(join(inbox,'02 改名后.mp4'));
  await modal.locator('[data-file-info]').filter({ hasText:'360 × 640' }).waitFor();
  await submit.click();
  await page.locator('#planner-form [data-ai-label]').waitFor();
  assert.equal(await page.locator('#plan-pubTitle').inputValue(),'橘猫和布偶的日常');
  assert.equal((await readdir(join(folder,'uploads'))).length,1);
  assert.equal(writes.filter(w=>w.path==='/api/state').length,1);
  assert.equal((await queue()).items.length,0);
  assert.deepEqual(errors,[]);
  console.log('PASS · 制作台本地预览、拒绝坏片、取消、画幅和时长、AI 声明、同内容改名去重。只保存一次未送审。');
  await page.goBack();
  await page.setViewportSize({width:1320,height:860});
  await page.locator('#video-search').fill('橘猫跳舞.mp4');
  await page.locator('.project-card').filter({hasText:'成片 2 秒'}).waitFor();
  await page.locator('.project-card [data-video=edit]').click();
  await page.locator('#video-title').fill('刷新后保留');
  const asset = page.locator('#video-asset');
  await page.locator('#video-media-file').setInputFiles(join(inbox,'02 改名后.mp4'));
  await page.waitForFunction(prev => document.querySelector('#video-asset').value !== prev,initial.videos[0].asset);
  const replacement = await asset.inputValue();
  await page.waitForFunction(() => document.querySelector('#video-media-preview')?.readyState >= 1);
  await page.reload();
  await page.locator('#video-form').waitFor();
  assert.equal(await page.locator('#video-title').inputValue(),'刷新后保留');
  assert.equal(await asset.inputValue(),replacement);
  await page.locator('[data-studio-origin]').filter({ hasText:'02 改名后.mp4' }).waitFor();
  const saveEdit = page.waitForResponse(r=>r.url().endsWith('/api/state') && r.request().method()==='PUT');
  await page.locator('#video-save').click();
  assert.ok((await saveEdit).ok());
  const current = JSON.parse(await readFile(join(folder,'workbench.json'),'utf8'));
  assert.equal(current.videos.length,1);
  assert.equal(current.videos[0].localVideo.fileName,'02 改名后.mp4');
  assert.equal(current.videos[0].localVideo.sha256,await sha256(original));
  assert.equal(current.videos[0].localVideo.duration,2);
  assert.equal(current.videos[0].aiGenerated,true);
  assert.deepEqual(current.drafts,initial.drafts);
  assert.equal((await queue()).items.length,0);
  assert.deepEqual(errors,[]);
  console.log('PASS · 通过原文件名搜索制作项目，更换成片后刷新恢复表单与 AI 声明，保存只改当前项目。');
}

async function checkMaterialZip(download,draft,target) {
  assert.equal(download.suggestedFilename(),'doufeng-'+target+'-'+draft.localVideo.sha256.slice(0,10)+'.zip');
  const library=String.raw`import zipfile,hashlib,json,sys
with zipfile.ZipFile(sys.argv[1]) as archive:
    assert archive.testzip() is None
    names=archive.namelist()
    assert len(names)==len(set(names)) and all('/' not in n and '\\' not in n for n in names)
    print(json.dumps({n:hashlib.sha256(archive.read(n)).hexdigest() if not n.endswith('.txt') else archive.read(n).decode('utf-8-sig') for n in names}))
`;
  const entries=JSON.parse(execFileSync(productVideoPython(),['-c',library,await download.path()],
    {windowsHide:true,encoding:'utf8',timeout:15000}));
  assert.equal(entries['video.mp4'],draft.localVideo.sha256);
  for (const item of draft.localCovers.images) {
    const skip=target==='douyin' && item.ratio==='16:9' || target==='bilibili' && item.ratio==='3:4';
    assert.equal(entries['cover-'+item.ratio.replace(':','x')+'.png'],skip ? undefined : item.sha256);
  }
  assert.match(entries['投稿说明.txt'],/请勿重复投稿/);
  assert.equal(entries['B 站-标签.txt'],target==='douyin' ? undefined : '橘猫\r\n布偶\r\n');
  assert.equal(entries['抖音-文案.txt'],target==='bilibili' ? undefined : '抬爪 #橘猫\r\n\r\n#布偶\r\n');
  assert.ok(!JSON.stringify(entries).includes('仅本机测试'));
}

async function verifyMaterialExport(draft) {
  const launch=page.locator('[data-plan=materials]'), modal=page.locator('.materials-modal[open]');
  const download=modal.locator('[data-material-download]');
  await launch.click();
  await modal.locator('[data-material-target=douyin][aria-pressed=true]').waitFor();
  assert.equal(await modal.locator('[aria-label="抖音文案"]').inputValue(),'抬爪 #橘猫\n\n#布偶');
  await modal.locator('[data-material-target=both]').click();
  await modal.getByText('3 张封面',{exact:false}).waitFor();
  assert.equal(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  await screenshot('materials-mobile');
  await page.setViewportSize({width:1320,height:860});
  await screenshot('materials-desktop');
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:()=>Promise.reject(Error('disabled'))}}));
  await modal.locator('[aria-label="复制B 站标签"]').click();
  await modal.getByText('可手动复制',{exact:false}).waitFor();
  await page.evaluate(()=>{delete navigator.clipboard;});
  for (const target of ['both','douyin','bilibili']) {
    await modal.locator('[data-material-target='+target+']').click();
    const [result]=await Promise.all([page.waitForEvent('download'),download.click()]);
    await checkMaterialZip(result,draft,target);
    await modal.getByText('已交给浏览器下载',{exact:false}).waitFor();
  }
  await modal.locator('[data-dialog-close]').click();
  await page.setViewportSize({width:360,height:760});
  assert.equal(writes.filter(row=>row.path==='/api/state').length,1);
  assert.equal((await queue()).items.length,0);
  console.log('PASS · 抖音、B 站、双平台 ZIP 在浏览器下载后由独立解压器验证原片和封面哈希、文案与标签，未入队。');
}

async function verifyCovers() {
  const form=page.locator('#planner-form'), input=form.locator('#plan-video-file'), open=form.locator('[data-plan=pick-cover]');
  const box=page.locator('.cover-modal[open]'), apply=box.locator('[data-cover-apply]');
  await input.setInputFiles(original);
  await form.locator('[data-plan-info]').filter({hasText:'360 × 640'}).waitFor();
  const originalPath=await form.locator('#plan-asset').inputValue();
  await form.locator('#plan-checks summary').click();
  for (const check of await form.locator('[type=checkbox]').all()) await check.check();
  await form.locator('#plan-status').selectOption('可发布');
  await open.click();
  await box.locator('[data-cover-apply]:enabled').waitFor();
  const samples=box.locator('[data-at]');
  assert.equal(await samples.count(),5);
  assert.equal(await box.locator('.recommended[aria-pressed=true]').count(),1);
  await screenshot('cover-desktop');
  await samples.nth(2).click();
  await box.getByRole('button',{name:'向后 0.1 秒'}).click();
  await box.locator('[data-cover-apply]:enabled').waitFor();
  assert.equal(await box.locator('#cover-time').inputValue(),'1000');
  await page.setViewportSize({width:360,height:760});
  assert.equal(await box.evaluate(node=>node.scrollWidth<=node.clientWidth+1),true);
  await screenshot('cover-mobile');
  const partial='**/api/uploads?name=cover-4x3.png';
  await page.route(partial,route=>route.fulfill({status:507,contentType:'application/json',
    body:JSON.stringify({ok:false,message:'模拟空间不足'})}),{times:1});
  await apply.click();
  await box.getByText('模拟空间不足').waitFor();
  assert.equal(await form.locator('.cover-saved').count(),0);
  assert.equal(await form.locator('#plan-status').inputValue(),'可发布');
  await apply.click();
  await box.waitFor({state:'hidden'});
  assert.equal(await form.locator('#plan-status').inputValue(),'待检查');
  assert.equal(await form.locator('[name=ck1]').isChecked(),false);
  assert.equal(await form.locator('[name=ck2]').isChecked(),false);
  assert.equal(await form.locator('[name=ck3]').isChecked(),true);
  const group=form.locator('.cover-saved');
  await group.waitFor();
  await form.getByText('已核对三张本机封面').waitFor();
  assert.equal(await group.locator('canvas:visible').count(),3);
  await group.scrollIntoViewIfNeeded();
  await screenshot('cover-attached');
  assert.equal((await readdir(join(folder,'uploads'))).filter(p=>p.endsWith('.png')).length,3);
  await page.reload({waitUntil:'domcontentloaded'});
  await group.waitFor();
  const [download] = await Promise.all([page.waitForEvent('download'),form.locator('[data-plan=export-covers]').click()]);
  assert.equal(download.suggestedFilename(),'豆蜂-视频封面-1000ms.zip');
  const zip=await readFile(await download.path());
  await form.locator('#plan-caption').fill('抬爪 #橘猫');
  await form.locator('#plan-hashtags').fill('#橘猫 #布偶');
  await form.locator('button[type=submit]').click();
  await page.locator('[data-sync-message]').filter({hasText:'已同步到本地服务'}).waitFor({state:'attached'});
  const [draft]=JSON.parse(await readFile(join(folder,'workbench.json'),'utf8')).drafts;
  assert.equal(draft.localCovers.atMs,1000);
  assert.equal(draft.localCovers.videoSha256,await sha256(original));
  assert.deepEqual(draft.localCovers.images.map(row=>row.ratio),['3:4','4:3','16:9']);
  for (const file of draft.localCovers.images) {
    const png=await readFile(file.path);
    assert.equal(await sha256(file.path),file.sha256);
    assert.equal(png.length,file.size);
    assert.equal(png.readUInt32BE(16),file.width);assert.equal(png.readUInt32BE(20),file.height);
    assert.ok(zip.includes(png));
  }
  await verifyMaterialExport(draft);
  const offline=distributionHandler(folder,{read:async()=>({value:JSON.parse(await readFile(join(folder,'workbench.json'),'utf8'))})});
  const request={draftId:draft.id,platforms:['douyin','bilibili']};
  const {output}=await offline.execute(request);
  assert.equal(output.publicationSubmitted,false);
  const [dy,bili]=output.packages;
  assert.deepEqual(dy.coverFiles.map(r=>r.ratio),['3:4','4:3']);
  assert.deepEqual(bili.coverFiles.map(r=>r.ratio),['4:3','16:9']);
  assert.equal(bili.coverFrameSeconds,1);
  assert.equal((await offline.execute(request)).output.reused,true);
  // Local fixture only. The workflow takes snapshots, never contacts a platform.
  const workflow = new BilibiliWorkflow(join(folder,'bilibili-publish'));
  assert.deepEqual(await workflow.list(),[]);
  const job=await workflow.prepare({accountName:'仅本机测试', browserId:'fixture',category:'测试',tags:['测试'],
    title:bili.title,description:bili.caption,aiGenerated:false,videoPath:bili.asset,coverFrameSeconds:bili.coverFrameSeconds,
    cover43Path:bili.cover43Path,cover169Path:bili.cover169Path});
  assert.equal(job.status,'prepared'); assert.equal(job.plan.coverFrameSeconds,1);
  for(const img of draft.localCovers.images.slice(1)) assert.equal(await sha256(job.plan.covers[img.ratio].path),img.sha256);
  await page.locator('[data-plan=materials]').click();
  const kit=page.locator('.materials-modal[open]');
  await kit.getByText('B 站投稿清单已收录',{exact:false}).waitFor();
  assert.equal(await kit.locator('[data-material-target=bilibili]').isDisabled(),true);
  assert.equal(await kit.locator('[data-material-target=both]').isDisabled(),true);
  assert.equal(await kit.locator('[data-material-target=douyin]').isDisabled(),false);
  await kit.locator('[data-dialog-close]').click();
  console.log('PASS · 本机发布包按平台选择两种画幅，B 站准备清单中的两张封面与浏览器导出逐字节一致。');
  await form.locator('[data-plan=detach-covers]').click();
  assert.equal(await group.count(),0);
  await page.locator('[data-plan=materials]').click();
  await page.locator('#toast').filter({hasText:'请先保存草稿'}).waitFor();
  assert.equal(await kit.count(),0);
  await page.reload();
  await open.waitFor();
  assert.equal(await group.count(),0);
  await page.locator('[data-plan=discard-cache]').click();
  await group.waitFor();
  const image=draft.localCovers.images[0];
  const imageBody=await readFile(image.path);
  await writeFile(image.path,Buffer.alloc(imageBody.length,33));
  await page.reload();
  await page.locator('[data-plan=edit]').first().click();
  await form.getByText('3:4 封面核对失败',{exact:false}).waitFor();
  await page.locator('[data-plan=materials]').click();
  await kit.getByText('关联的封面已变化',{exact:false}).waitFor();
  assert.equal(await kit.locator('[data-material-download]').isDisabled(),true);
  await kit.locator('[data-dialog-close]').click();
  assert.equal(await group.locator('canvas:visible').count(),2);
  await form.locator('[data-plan=export-covers]').click();
  await page.locator('#toast').filter({hasText:'封面已变化'}).waitFor();
  await writeFile(image.path,imageBody);
  const body=await readFile(originalPath);
  await writeFile(originalPath,Buffer.alloc(body.length,11));
  await form.locator('[data-plan=export-covers]').click();
  await page.locator('#toast').filter({hasText:'视频与导入时不同'}).waitFor();
  await page.locator('[data-plan=materials]').click();
  await kit.locator('[data-material-download]:enabled').click();
  await kit.getByText('成片的位置或内容',{exact:false}).waitFor();
  assert.equal(await kit.locator('textarea').count(),0);
  await kit.locator('[data-dialog-close]').click();
  await writeFile(originalPath,body);
  await input.setInputFiles(secondClip);
  await form.locator('[data-plan-info]').filter({hasText:'400 × 240'}).waitFor();
  assert.equal(await group.count(),0);
  await open.click();
  await box.locator('[data-cover-apply]:enabled').waitFor();
  await page.evaluate(()=>{ location.hash='ideas'; });
  await box.waitFor({state:'hidden'});
  assert.equal((await queue()).items.length,0);
  assert.equal(writes.filter(row=>row.path==='/api/state').length,1);
  assert.deepEqual(errors,[]);
  console.log('PASS · 本机取帧推荐、微调、三种比例、存储中断后按哈希复用、刷新和下载实图。旧封面、旧片及迟到关联均已拦截。');
}

async function verifyPlanner() {
  const form = page.locator('#planner-form'), upload = form.locator('#plan-video-file');
  const title = form.locator('#plan-pubTitle'), asset = form.locator('#plan-asset');
  const save = form.locator('[type=submit]');
  const details = form.locator('[data-plan-info]');
  await upload.waitFor({ state: 'attached' });
  await upload.setInputFiles(join(inbox, '03 损坏.mp4'));
  await form.locator('.form-error').filter({ hasText: '视频内容' }).waitFor();
  assert.equal(await asset.inputValue(), '');
  assert.equal(await title.inputValue(), '');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), form.locator('[data-plan=choose-video]').click()]);
  await chooser.setFiles(original);
  await details.filter({ hasText: '360 × 640 · 2 秒' }).waitFor();
  assert.equal(await title.inputValue(), '01 橘猫跳舞');
  const firstAsset = await asset.inputValue();
  assert.equal(await sha256(original), await sha256(firstAsset));
  const copy = form.locator('#plan-copy');
  await title.fill('橘'.repeat(29) + '🐈‍⬛猫');
  assert.equal(await copy.locator('strong').innerText(),'橘'.repeat(29));
  await title.fill('橘'.repeat(29) + '🐈尾');
  assert.equal(await copy.locator('strong').innerText(),'橘'.repeat(29) + '🐈');
  await form.locator('#plan-caption').fill('笑'.repeat(997));
  await form.locator('#plan-hashtags').fill('#橘猫');
  await copy.getByText(/需再减少 2 字/).waitFor();
  await form.locator('#plan-caption').fill('保留这段');
  await copy.locator('summary').click();
  assert.equal(await copy.locator('details div').textContent(),'保留这段\n\n#橘猫');
  await form.locator('#plan-caption').fill('保留这段 #橘猫咪，＃宠物');
  await form.locator('#plan-hashtags').fill('#橘猫 #宠物 #跳舞 #跳舞');
  assert.equal(await copy.locator('details div').textContent(),'保留这段 #橘猫咪，＃宠物\n\n#橘猫 #跳舞');
  await form.locator('#plan-hashtags').fill('');
  await form.locator('#plan-caption').fill('保留这段');
  assert.equal(await copy.locator('details div').textContent(),'保留这段');
  await copy.locator('summary').click();
  await title.fill('保留我写的标题');
  await form.locator('#plan-caption').fill('预览通过后由我确认');
  await form.locator('#plan-checks summary').click();
  for (const box of await form.locator('[type=checkbox]').all()) await box.check();
  await form.locator('#plan-status').selectOption('可发布');
  await form.locator('#plan-caption').fill('保留标题和素材');
  assert.equal(await form.locator('[name=ck1]').isChecked(),true);
  assert.equal(await form.locator('[name=ck2]').isChecked(),false);
  assert.equal(await form.locator('[name=ck3]').isChecked(),true);
  assert.equal(await form.locator('#plan-status').inputValue(),'待检查');
  await form.locator('#plan-caption').fill('预览通过后由我确认');
  await form.locator('[name=ck2]').check();
  await form.locator('#plan-status').selectOption('可发布');
  await upload.setInputFiles(join(inbox, '02 改名后.mp4'));
  await details.filter({hasText:'02 改名后.mp4'}).waitFor();
  assert.equal(await asset.inputValue(),firstAsset);
  assert.equal((await readdir(join(folder,'uploads'))).filter(name=>name.endsWith('.mp4')).length,1);
  await details.filter({ hasText: '360 × 640 · 2 秒' }).waitFor();
  assert.equal(await form.locator('[type=checkbox]:checked').count(), 0);
  assert.equal(await form.locator('[data-check-count]').innerText(), '0 / 3');
  assert.equal(await form.locator('#plan-status').inputValue(), '待检查');
  assert.equal(await title.inputValue(), '保留我写的标题');
  assert.equal(await form.locator('#plan-caption').inputValue(), '预览通过后由我确认');
  assert.equal(await sha256(firstAsset), await sha256(original));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.scrollTo(0,0));
  await screenshot('planner-video-mobile');
  await form.locator('#plan-checks').scrollIntoViewIfNeeded();
  await screenshot('planner-checks-mobile');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await page.setViewportSize({ width: 1320, height: 860 });
  await page.evaluate(() => window.scrollTo(0,0));
  await screenshot('planner-video');
  await save.click();
  const send = page.locator('[data-plan=enqueue]');
  await send.click();
  assert.ok(await send.isDisabled());
  assert.equal(writes.filter(w => w.path.includes('import-draft')).length, 0);
  await page.evaluate(() => window.releaseFixtureSave());
  await page.locator('.automation-item.df-located').filter({ hasText: '保留我写的标题' }).waitFor();
  const saved = await queue();
  assert.equal(saved.items.length, 1);
  const [item] = saved.items;
  assert.ok(page.url().endsWith('#automation?record=' + item.id));
  assert.equal(saved.config.enabled, false);
  assert.equal(saved.config.folder, '');
  assert.equal(item.status,'pending');
  assert.equal(item.approval,null);
  assert.equal(item.title,'保留我写的标题');
  assert.equal(item.fileName,'02 改名后.mp4');
  const savedDraft = JSON.parse(await readFile(join(folder,'workbench.json'),'utf8')).drafts[0];
  assert.equal(savedDraft.localVideo.fileName,item.fileName);
  assert.equal(savedDraft.localVideo.duration,2);
  assert.equal(savedDraft.localVideo.sha256,item.localDraftSha256);
  assert.equal(item.caption,'预览通过后由我确认');
  assert.equal(item.localDraftSha256, await sha256(original));
  assert.equal(await sha256(item.sourcePath), item.localDraftSha256);
  assert.equal(writes.filter(w => w.path === '/api/state').length, 1);
  const requests = writes.filter(w => w.path === '/api/automation/import-draft');
  assert.equal(requests.length, 1);
  assert.match(requests[0].input.workspaceRevision, /^[a-f0-9]{64}$/);
  assert.equal(requests[0].input.draftId, item.sourceDraftId);
  await page.locator('[data-auto=review]').click();
  await page.locator('.automation-asset-check').filter({ hasText: '视频版本已核对' }).waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS · 选视频填空标题、换片不改文案并重置检查、保存进行中送审、响应中断后定位原草稿，一次送审未排期。');
  await page.locator('dialog[open] [data-dialog-close]').click();
  await page.goBack();
  const row = page.locator('[data-plan-row="' + item.sourceDraftId + '"]');
  await row.locator('.plan-queue-label').filter({ hasText:'待审批' }).waitFor();
  assert.equal(await row.locator('[data-plan=enqueue]').count(), 0);
  await row.locator('[data-plan=edit]').click();
  await form.locator('#plan-linked').filter({ hasText:'不会同步到已送审的副本' }).waitFor();
  assert.equal(await form.locator('#plan-platform').isDisabled(),true);
  assert.equal(await form.locator('#plan-format').isDisabled(),true);
  assert.equal(await form.locator('#plan-asset').isEditable(),false);
  assert.equal(await form.locator('[data-plan=choose-video]').count(),0);
  await form.locator('#plan-caption').fill('编辑后的草稿');
  await page.locator('[data-plan=refresh]').click();
  await page.locator('[data-plan=refresh]:enabled').waitFor();
  assert.equal(await form.locator('#plan-caption').inputValue(), '编辑后的草稿');
  await page.locator('#plan-query').fill('待审批 保留');
  await row.locator('[data-plan=locate]').waitFor();
  await page.evaluate(() => window.scrollTo(0,0));
  await screenshot('planner-linked');
  await page.setViewportSize({ width:390, height:844 });
  await row.scrollIntoViewIfNeeded();
  await screenshot('planner-linked-mobile');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await row.locator('[data-plan=locate]').click();
  await page.locator('.automation-item.df-located').waitFor();
  assert.ok(page.url().endsWith('#automation?record=' + item.id));
  assert.deepEqual((await queue()).items, saved.items);
  assert.equal(writes.filter(w => w.path === '/api/automation/import-draft').length, 1);
  assert.deepEqual(errors, []);
  console.log('PASS · 返回草稿定位原记录，状态刷新保留未保存文案，搜索后移动端跳转，不更改队列副本。');
  await page.goBack();
  await form.locator('#plan-linked').filter({ hasText:'已送审' }).waitFor();
  await page.reload();
  await form.locator('[data-plan=discard-cache]').waitFor();
  assert.equal(await form.locator('#plan-caption').inputValue(),'编辑后的草稿');
  await form.locator('[data-plan=discard-cache]').click();
  await form.locator('[data-plan=discard-cache]').waitFor({ state:'detached' });
  assert.equal(await form.locator('#plan-caption').inputValue(),'预览通过后由我确认');
  await form.locator('#plan-linked').filter({ hasText:'已送审' }).waitFor();
  await form.locator('[data-plan=save-new]').click();
  await page.waitForFunction(() => document.querySelector('#plan-asset')?.value === '');
  assert.equal(await form.locator('#plan-pubTitle').inputValue(),'保留我写的标题');
  assert.equal(await form.locator('#plan-status').inputValue(),'待人工准备');
  assert.equal(await page.locator('[data-plan=enqueue]').count(), 0);
  assert.deepEqual((await queue()).items, saved.items);
  assert.deepEqual(errors, []);
  console.log('PASS · 刷新恢复未保存编辑，放弃后载入当前稿件，已送审视频另存只带文案。');
}

try {
  await mkdir(inbox);
  await mkdir(dirname(queuePath));
  await writeFile(join(folder, 'workbench.json'), JSON.stringify(normalizeState({ account: '仅本机测试' })));
  const state = defaultAutomation();
  Object.assign(state.config, {
    folder: intake || planner || studio || assembly ? '' : inbox, accountId: 'local_demo', browserId: 'fixture-browser',
    verifiedAt: new Date().toISOString(), enabled: false,
    reviewSince: '2020-01-01', reviewWorkspace: '仅本机测试'
  });
  await writeFile(queuePath, JSON.stringify(state));
  const ffmpeg = process.env.DOUFENG_FFMPEG || execFileSync(productVideoPython(),
    ['-c', 'import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())'],
    { windowsHide: true, encoding: 'utf8', timeout: 15000 }).trim();
  execFileSync(ffmpeg, ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'testsrc2=duration=2:size=360x640:rate=12', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart', original], { windowsHide: true, timeout: 20000 });
  if (assembly || covers) execFileSync(ffmpeg, ['-nostdin','-loglevel','error','-f','lavfi','-i',
    'testsrc2=duration=1.5:size=400x240:rate=30','-c:v','libx264','-preset','ultrafast',
    '-pix_fmt','yuv420p','-movflags','+faststart',secondClip],{windowsHide:true,timeout:20000});
  await copyFile(original, join(inbox, '02 改名后.mp4'));
  if (intake) await writeFile(join(folder, 'workbench.json'), JSON.stringify(normalizeState({
    account:'仅本机测试',drafts:[{id:'elsewhere',platform:'bilibili',status:'已发布',asset:'original.mp4',
      aiGenerated:true,localVideo:{sha256:await sha256(original)}}]
  })));
  await writeFile(join(inbox, '03 损坏.mp4'), 'not a video');
  await writeFile(join(inbox, '04 复制中.mp4'), '');
  const app = await start('127.0.0.1', folder);
  child = app.child;
  browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: process.env.CHROME_CHANNEL || 'chrome' })
  });
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1320, height: 860 } });
  const loseResponse = process.argv.includes('--lost-response');
  await context.route('**/*', route => {
    const req = route.request(), { origin, pathname } = new URL(req.url());
    if (origin !== app.base) return route.abort();
    if (!['GET', 'HEAD'].includes(req.method())) {
      if (assembly) {
        if (req.method() === 'PUT' && pathname === '/api/state' ||
            req.method() === 'POST' && ['/api/uploads','/api/operations/assembly'].includes(pathname)) {
          writes.push({path:pathname});
          return route.continue();
        }
        errors.push('Unexpected assembly write ' + pathname);
        return route.abort();
      }
      if ((planner || studio) && (req.method() === 'PUT' && pathname === '/api/state' ||
          req.method() === 'POST' && ['/api/uploads','/api/automation/import-draft'].includes(pathname))) {
        writes.push({ path: pathname, input: pathname === '/api/uploads' ? {} : req.postDataJSON() });
        return route.continue();
      }
      if (intake && req.method() === 'POST' && pathname === '/api/automation/import-video') {
        writes.push({ path: pathname, requestId: req.headers()['x-doufeng-import-id'] });
        return route.continue();
      }
      if (req.method() !== 'POST' || !/^\/api\/automation\/(?:scan|organize|items\/[a-f0-9-]+\/(?:edit|approve))$/.test(pathname)) {
        errors.push('Unexpected write ' + pathname);
        return route.abort();
      }
      writes.push({ path: pathname, input: req.postDataJSON() });
    }
    return route.continue();
  });
  page = await context.newPage();
  if (assembly) await page.addInitScript(() => {
    const request = window.fetch.bind(window);
    window.fetch = async (url,options) => {
      const response = await request(url,options);
      if (options?.method==='POST' && url==='/api/operations/assembly' && response.ok)
        throw new TypeError('Simulated assembly receipt loss');
      return response;
    };
  });
  if (planner && !covers) await page.addInitScript(() => {
    const request = window.fetch.bind(window);
    const save = new Promise(resolve => { window.releaseFixtureSave = resolve; });
    window.fetch = async (url, options) => {
      if (options?.method === 'PUT' && url === '/api/state') await save;
      const response = await request(url, options);
      if (url === '/api/automation/import-draft' && response.ok) throw new TypeError('Simulated draft receipt loss');
      return response;
    };
  });
  // Preserve the real browser request, including origin and Fetch Metadata.
  // Simulate a lost response at the page boundary only after the server wrote it.
  if (loseResponse) await page.addInitScript(() => {
    const send = window.fetch.bind(window);
    let interruptRead = false;
    window.fetch = async (url, options) => {
      const path = new URL(url, location.href).pathname;
      if (interruptRead && path === '/api/automation' && options?.method === 'GET') {
        interruptRead = false;
        throw new TypeError('Simulated interrupted read');
      }
      const response = await send(url, options);
      if (options?.method === 'POST' && path.endsWith('/approve') && response.ok) {
        interruptRead = true;
        throw new TypeError('Simulated lost acknowledgement');
      }
      return response;
    };
  });
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', prompt => prompt.accept());
  const review = name => page.locator('.automation-item').filter({ hasText: name }).locator('[data-auto=review]').click();
  const form = page.locator('#automation-review'), approve = form.locator('[value=approve]');
  const consent = form.locator('[name=reviewed]');
  const declaration = form.locator('[name=contentDeclaration]');
  const check = page.locator('.automation-asset-check');
  const started = Date.now();
  await page.goto(app.base + (studio || assembly ? '/#video' : planner ? '/#publish' : '/#automation'), { waitUntil: 'domcontentloaded' });
  if (clips) await verifyClipBatch();
  else if (assembly) await verifyAssembly();
  else if (studio) await verifyStudio();
  else if (covers) await verifyCovers();
  else if (planner) await verifyPlanner();
  else if (intake) await verifyIntake();
  else await verifyQueue();

  async function verifyQueue() {
    await page.locator('[data-auto=scan]:enabled').waitFor();
    console.log('审批页可操作耗时（毫秒）', Date.now() - started);
    await page.locator('[data-auto=scan]').click();
    await page.locator('.automation-scan').filter({ hasText: '跳过 1 条' }).waitFor();
    assert.equal(await page.locator('#auto-filter').inputValue(), 'added');
    await page.locator('#auto-skipped summary').click();
    assert.match(await page.locator('#auto-skipped ul').innerText(), /04 复制中.mp4.*空文件/);
    await page.locator('#auto-search').fill('０１  橘猫');
    assert.equal(await page.locator('#automation-items article').count(), 1);
    await page.locator('#auto-search').fill('没有这个文件');
    await page.locator('[data-auto=clear-search]').click();
    assert.equal(await page.locator('#automation-items article').count(), 3);
    await screenshot('review-queue');
    await page.setViewportSize({ width: 360, height: 800 });
    await page.locator('#auto-skipped').scrollIntoViewIfNeeded();
    assert.ok(await page.locator('.automation-lookup').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await screenshot('review-queue-mobile');
    await page.setViewportSize({ width: 1320, height: 860 });
    await review('01 橘猫跳舞');
    await check.filter({ hasText: '视频版本已核对' }).waitFor();
    assert.match(await check.innerText(), /360 × 640 · 2 秒/);
    const preview = await page.locator('.automation-review-video').boundingBox();
    const copy = await form.boundingBox();
    assert.ok(preview.x + preview.width <= copy.x, 'desktop portrait and copy should sit side by side');
    await screenshot('review-desktop');
    await consent.check();
    await form.locator('[name=caption]').fill('本地演示 🐈');
    assert.equal(await consent.isChecked(), false);
    await consent.check();
    await form.locator('[name=title]').fill('橘猫跳舞 🐈');
    assert.equal(await consent.isChecked(), false);
    await consent.check();
    await declaration.selectOption('ai-generated');
    assert.equal(await consent.isChecked(), false);
    assert.match(await form.locator('#auto-declaration-note').innerText(), /AI 生成声明/);
    await consent.check();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('.automation-item').filter({ hasText: '文案未保存' }).waitFor();
    await review('01 橘猫跳舞');
    await check.filter({ hasText: '视频版本已核对' }).waitFor();
    assert.equal(await form.locator('[name=title]').inputValue(), '橘猫跳舞 🐈');
    assert.equal(await form.locator('[name=caption]').inputValue(), '本地演示 🐈');
    assert.equal(await declaration.inputValue(), 'ai-generated');
    assert.match(await form.locator('.auto-copy-note').innerText(), /已恢复未保存/);
    assert.equal(await consent.isChecked(), false);
    await screenshot('review-recovered');
    await approve.click();
    await form.locator('.form-error').filter({ hasText: '请先勾选' }).waitFor();
    assert.equal(writes.length, 1);
    await consent.check();
    await approve.click();
    if (loseResponse) {
      await form.locator('.auto-recheck').filter({ hasText: '暂时无法读取队列' }).waitFor();
      assert.equal(await consent.isChecked(), false);
      assert.equal(await approve.isDisabled(), true);
      assert.equal(await form.locator('[value=save]').isDisabled(), true);
      assert.equal(await form.locator('[name=caption]').isEditable(), false);
      assert.equal(await declaration.isDisabled(), true);
      assert.equal(writes.length, 2);
      await screenshot('review-lost-response');
      await form.locator('[data-check-approval]').click();
      await page.locator('#toast').filter({ hasText: '核对到原审批' }).waitFor({ state: 'attached' });
    }
    await form.waitFor({ state: 'detached' });
    const approved = (await queue()).items.filter(item => item.status === 'approved');
    assert.equal(approved.length, 1);
    const { approval } = approved[0];
    assert.equal(approval.sha256, await sha256(original));
    assert.equal(approval.sha256, await sha256(approval.asset));
    assert.equal(approval.sha256, writes[1].input.expectedSha256);
    assert.equal(approval.requestId, writes[1].input.requestId);
    assert.match(approval.requestId, /^[0-9a-f-]{36}$/);
    assert.equal(approval.title, '橘猫跳舞 🐈');
    assert.equal(approval.caption, '本地演示 🐈');
    assert.equal(approval.contentDeclaration, 'ai-generated');
    assert.equal(approved[0].contentDeclaration, 'ai-generated');
    assert.equal(approval.fromWorkbench, true);
    assert.equal(approval.reviewWorkspace, '仅本机测试');
    assert.equal(await page.evaluate(() => Object.keys(sessionStorage).some(k => k.startsWith('doufeng.review-copy.'))), false);
    await review('橘猫跳舞 🐈');
    assert.equal(await declaration.count(), 0);
    assert.match(await form.locator('.auto-locked-declaration').innerText(), /AI 生成/);
    await page.locator('dialog[open] [data-dialog-close]').click();
    await page.locator('#auto-time').fill('21:35');
    assert.match(await page.locator('.auto-settings-note').innerText(), /1 条已批准/);
    assert.equal(await page.locator('[data-auto=scan]').isDisabled(), true);
    assert.equal(await page.locator('[data-auto=toggle]').isDisabled(), true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    assert.equal(await page.locator('#auto-time').inputValue(), '21:35');
    assert.equal((await queue()).config.dailyTime, '20:00');
    await page.locator('[data-auto=discard-settings]').click();
    assert.equal(await page.locator('#auto-time').inputValue(), '20:00');
    assert.equal(await page.locator('[data-auto=scan]').isEnabled(), true);
    assert.equal(await page.locator('[data-auto=toggle]').isEnabled(), true);
    await page.setViewportSize({ width: 390, height: 844 });
    await review('02 改名后');
    await check.filter({ hasText: '已有相同视频' }).waitFor();
    assert.match(await page.locator('.automation-review-status').innerText(), /暂时无法批准/);
    const link = page.locator('.automation-match');
    assert.equal(await link.getAttribute('href'), '#automation?record=' + approved[0].id);
    const [receipt] = await Promise.all([context.waitForEvent('page'), link.click()]);
    await receipt.locator('article.df-located').filter({ hasText: '橘猫跳舞 🐈' }).waitFor({ timeout: 15000 });
    await receipt.close();
    assert.equal(await consent.isDisabled(), true);
    assert.equal(await approve.isDisabled(), true);
    await screenshot('review-duplicate-mobile');
    assert.ok(await page.locator('dialog[open]').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await form.locator('[name=caption]').fill('不保留这条编辑');
    await declaration.selectOption('external-source');
    await form.locator('[data-restore-copy]').click();
    assert.equal(await declaration.inputValue(), '');
    assert.equal(await form.locator('[name=caption]').inputValue(), '');
    assert.equal(await form.locator('.auto-copy-note').isVisible(), false);
    assert.equal(await approve.isDisabled(), true);
    await page.locator('dialog[open] [data-dialog-close]').click();
    await review('03 损坏');
    await check.filter({ hasText: '无法预览' }).waitFor();
    assert.equal(await approve.isDisabled(), true);
    await form.locator('[name=caption]').fill('稍后更换文件');
    await declaration.selectOption('external-source');
    await form.locator('[value=save]').click();
    await form.waitFor({ state: 'detached' });
    const final = await queue();
    assert.equal(final.config.enabled, false);
    assert.equal(final.items.find(item => item.fileName.startsWith('03')).caption, '稍后更换文件');
    assert.equal(final.items.find(item => item.fileName.startsWith('03')).contentDeclaration, 'external-source');
    assert.deepEqual(final.items.map(item => item.status), ['approved', 'pending', 'pending']);
    assert.deepEqual(writes.map(item => item.path.split('/').at(-1)), ['scan', 'approve', 'edit']);
    const archive = page.locator('#automation-organize');
    const organize = page.locator('.automation-toolbar [data-auto=organize]');
    const apply = archive.locator('[type=submit]');
    const options = archive.locator('input[name=ids]');
    await organize.click();
    await archive.waitFor();
    assert.equal(await options.count(), 2, 'never offer an approved item for archiving');
    assert.equal(await apply.isDisabled(), true);
    await archive.locator('[data-select-batch]').click();
    assert.equal(await archive.locator(':checked').count(), 2);
    await archive.locator('[data-clear-batch]').click();
    assert.equal(await apply.isDisabled(), true);
    await options.first().check();
    await screenshot('review-organize-mobile');
    assert.ok(await page.locator('dialog[open]').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await apply.click();
    await archive.waitFor({ state: 'detached' });
    const nowHidden = (await queue()).items.find(item => item.queueArchivedAt);
    assert.equal(nowHidden.fileName, '02 改名后.mp4');
    await page.locator('[data-auto=scan]').click();
    await page.locator('.automation-scan').filter({ hasText: '其中已归档 1 条' }).waitFor();
    assert.equal((await queue()).items.length, 3);
    const archivedLink = await context.newPage();
    await archivedLink.goto(app.base + '/#automation?record=' + nowHidden.id);
    await archivedLink.locator('.df-located').filter({ hasText: nowHidden.fileName }).waitFor({ timeout: 15000 });
    assert.equal(await archivedLink.locator('#auto-filter').inputValue(), 'archived');
    await archivedLink.close();
    await page.locator('#auto-filter').selectOption('archived');
    await review(nowHidden.fileName);
    assert.equal(await approve.count(), 0);
    await page.locator('dialog[open] [data-dialog-close]').click();
    await page.locator('article [data-auto=organize]').click();
    await apply.click();
    await archive.waitFor({ state: 'detached' });
    assert.deepEqual((await queue()).items, final.items);
    assert.deepEqual(writes.slice(-3).map(item => item.input.action || 'scan'), ['archive', 'scan', 'restore']);
    console.log('PASS · 批量归档跳过已批准排期，重新扫描不重复入队，历史链接可定位，恢复后原记录逐项一致。');
    assert.deepEqual(errors, []);
    if (loseResponse) console.log('PASS · 审批已保存，写响应及第一次读请求均断开。只核对原记录，没有第二次写入。');
    console.log('PASS · 本机扫描、跳过原因、队列搜索、预览、修改后再确认、审批副本校验、改名副本拦截、原记录定位、损坏视频仅保存文案。自动发布保持关闭。');
  }
} catch (error) {
  if (page && !page.isClosed()) {
    await screenshot('review-error');
    console.error((await page.locator('body').innerText()).slice(-1250));
  }
  console.error(errors);
  throw error;
} finally {
  await browser?.close();
  await stop(child);
  if (dirname(folder) === temp && /^auto-ui-[A-Za-z0-9]+$/.test(basename(folder)))
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}
