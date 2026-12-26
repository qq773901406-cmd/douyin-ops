import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile, rename } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { TaskRunner } from '../server/task-runner.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { runtimeBackupHandler } from '../server/runtime-backup.mjs';
import { start, stop } from '../tests/workbench-http.fixture.mjs';

const scratch=resolve(fileURLToPath(new URL('../.codex_tmp/',import.meta.url)));
await mkdir(scratch,{recursive:true});
const base=await mkdtemp(join(scratch,'backup-ui-')),runtime=join(base,'runtime'),backupDir=join(base,'copies');
const evidence=process.env.DOUFENG_TEST_EVIDENCE_DIR;
let browser,app,page,runner;
const errors=[];
async function screen(name) {
  if (!evidence || !page || page.isClosed()) return;
  await mkdir(evidence,{recursive:true});
  await page.screenshot({path:join(evidence,name+'.png')});
}
try {
  await mkdir(join(runtime,'uploads'),{recursive:true});
  await writeFile(join(runtime,'workbench.json'),JSON.stringify(normalizeState({account:'本地核对测试'})));
  await writeFile(join(runtime,'uploads','sample.mp4'),Buffer.alloc(8*1024*1024+7,0x61));
  await writeFile(join(runtime,'uploads','keep.txt'),'a');
  const kind='backup.full';
  runner=new TaskRunner(runtime,{handlers:{[kind]:runtimeBackupHandler(runtime)}});
  await runner.initialize();
  const {tasks}=await runner.create({kind,input:{backupDir},name:'本地素材与回执备份',schedule:{type:'once',at:new Date().toISOString()},enabled:false});
  const result=await runner.runNow(tasks[0].id);
  assert.equal(result.status,'completed');
  const output=result.output;
  const run=(await runner.snapshot()).runs[0];
  await runner.stop();runner=null;
  app=await start('127.0.0.1',runtime);
  const ledger=join(runtime,'tasks','state.json');
  const before=await readFile(ledger), original=await readFile(join(runtime,'workbench.json'));
  const route=app.base+'/api/operations/backup-check?run='+run.id;
  const headers={'If-Match':output.manifestSha256,'Sec-Fetch-Site':'same-origin','X-Doufeng-Backup-Check':'1'};
  for (const [suffix,options,status] of [
    ['',{},403],['',{headers:{...headers,'Sec-Fetch-Site':'cross-site'}},403],
    ['&path=other',{headers},400],['',{headers:{...headers,'If-Match':'a'.repeat(64)}},412],
  ]) {
    const response=await fetch(route+suffix,options);
    assert.equal(response.status,status,JSON.stringify(await response.json()));
  }
  browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?
    {executablePath:process.env.CHROME_PATH}:{channel:process.env.CHROME_CHANNEL||'chrome'})});
  const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1240,height:820}});
  await context.route('**/*',route=>{
    const req=route.request();
    if(new URL(req.url()).origin!==app.base) return route.abort();
    if(!['GET','HEAD'].includes(req.method())) { errors.push('Unexpected write '+req.method()+' '+req.url()); return route.abort(); }
    return route.continue();
  });
  page=await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror',error=>errors.push(error.message));
  page.on('response',response=>{
    if(response.status()>=400 && !response.url().includes('/api/operations/backup-check')) console.warn(response.status(),response.url());
  });
  page.on('console',msg=>{if(msg.type()==='error')console.warn(msg.text().slice(0,250));});
  page.on('requestfailed',request=>{
    if(request.url()!==route) console.warn('Failed request',request.url(),request.failure()?.errorText);
  });
  await page.goto(app.base+'/#operations',{waitUntil:'domcontentloaded'});
  await page.locator('[data-ops="details"][data-id="'+tasks[0].id+'"]').click();
  const modal=page.locator('.backup-review'), button=modal.locator('[data-check]');
  await button.click();
  await modal.locator('[data-check-status="verified"]').waitFor();
  const [download]=await Promise.all([page.waitForEvent('download'),modal.locator('[data-check-download]').click()]);
  const report=JSON.parse(await readFile(await download.path()));
  assert.equal(report.runId,run.id);
  assert.equal(report.status,'verified');
  assert.equal(report.totalBytes,output.totalBytes);
  assert.ok(!JSON.stringify(report).includes(output.backupId+'/data/'));
  await screen('backup-verified');
  // Exercise cancellation and responses truncated after the progress header.
  let release,arrived;
  const hold=new Promise(done=>{release=done;}), waiting=new Promise(done=>{arrived=done;});
  await page.route(route,async handler=>{
    arrived();await hold;await handler.abort().catch(()=>{});
  },{times:1});
  await button.click();await waiting;
  assert.equal(await button.isDisabled(),true);
  await modal.locator('[data-stop]').click();release();
  await modal.getByText(/核对已停止/).waitFor();
  await page.route(route,handler=>handler.fulfill({status:200,contentType:'application/x-ndjson',body:'{"type":"progress","stage":"listing"}\n'}),{times:1});
  await button.click();await modal.getByText(/报告不完整/).waitFor();
  assert.equal(await modal.locator('[data-check-download]').count(),0);
  await writeFile(join(output.directory,'data','uploads','keep.txt'),'b');
  await page.setViewportSize({width:375,height:745});
  await button.click();
  await modal.locator('[data-check-status="requires_action"]').waitFor();
  assert.match(await modal.innerText(),/keep.txt/);
  assert.match(await modal.innerText(),/文件内容与备份时不符/);
  await modal.locator('.backup-location summary').click();
  assert.equal(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  await modal.locator('.backup-location summary').click();
  await screen('backup-changed-mobile');
  await rename(output.manifestPath,output.manifestPath+'.saved');
  await writeFile(output.manifestPath,'{}');
  await button.click();await modal.getByText(/与原回执不一致/).waitFor();
  assert.equal(await modal.locator('[data-check-download]').count(),0);
  assert.deepEqual(await readFile(ledger),before);
  assert.deepEqual(await readFile(join(runtime,'workbench.json')),original);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({verifiedFiles:report.verifiedFiles,totalBytes:report.totalBytes,download:true,aborted:true,truncated:true,modified:true,ledgerUnchanged:true}));
} catch(error) {
  await screen('backup-error');
  console.error(errors);
  if(page && !page.isClosed()) console.error((await page.locator('body').innerText()).slice(-640));
  throw error;
} finally {
  await browser?.close();
  if (app) await stop(app.child);
  if (runner) await runner.stop();
  if(dirname(base)===scratch && /^backup-ui-[A-Za-z0-9]+$/.test(basename(base)))
    await rm(base,{recursive:true,force:true,maxRetries:3});
}
