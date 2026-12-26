import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { start, stop } from '../tests/workbench-http.fixture.mjs';

const scratch=resolve(fileURLToPath(new URL('../.codex_tmp/',import.meta.url)));
await mkdir(scratch,{recursive:true});
const dir=await mkdtemp(join(scratch,'startup-ui-')),source=join(dir,'workbench.json');
const evidence=process.env.DOUFENG_TEST_EVIDENCE_DIR;
let app,browser,page;
const errors=[], requests=[];
async function screen(name) {
  if(!evidence || !page || page.isClosed()) return;
  await mkdir(evidence,{recursive:true});
  await page.screenshot({path:join(evidence,name+'.png')});
}
try {
  const baseline=JSON.stringify(normalizeState({account:'本地启动测试',products:[{id:'fixture',title:'雨后青山印花杯'}]}));
  await writeFile(source,baseline);
  app=await start('127.0.0.1',dir);
  browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?
    {executablePath:process.env.CHROME_PATH}:{channel:process.env.CHROME_CHANNEL||'chrome'})});
  const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1130,height:790}});
  await context.route('**/*',route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.origin!==app.base) return route.abort();
    if(!['GET','HEAD'].includes(req.method())) {errors.push('Unexpected write '+req.method()+' '+url.pathname);return route.abort();}
    requests.push(url.pathname); return route.continue();
  });
  page=await context.newPage();page.setDefaultTimeout(11000);
  page.on('pageerror',error=>errors.push(error.message));
  const goto=hash=>page.goto(app.base+'/#'+hash,{waitUntil:'domcontentloaded'});
  const loaded=()=>page.waitForFunction(()=>!document.querySelector('[data-startup],[data-boot],#view[inert]') &&
    document.querySelector('#view')?.childElementCount>0);
  const missing=route=>route.fulfill({status:404,body:'missing local module'});
  await page.route('**/shop-image-picker.js',missing,{times:1});
  await goto('home');await loaded();
  const initialModules=requests.filter(path=>/\.m?js$/.test(path));
  assert.ok(!initialModules.includes('/shop-workspace.js')&&!initialModules.includes('/shop-import.js'));
  await page.evaluate(()=>{location.hash='shop';});
  await page.locator('[data-action="reload-panel"]').waitFor();
  await screen('panel-only');
  await page.locator('#view [data-go="home"]').click();await loaded();
  await page.evaluate(()=>{location.hash='video';});
  await page.locator('#view form').first().waitFor();
  assert.equal(await page.locator('#view [role="alert"]').filter({hasText:'暂时无法打开'}).count(),0);
  // A failed browser module stays failed for the life of this document.
  await page.route('**/state-sync.js',missing,{times:1});
  await page.reload({waitUntil:'domcontentloaded'});
  await page.locator('[data-startup][role=alert]').waitFor();
  await screen('core-unavailable');
  await page.locator('[data-startup-reload]').click();
  await page.locator('#view form').first().waitFor();
  assert.equal(new URL(page.url()).hash,'#video');
  await loaded();
  // A late editor request must not cover a newer page selected by the user.
  let started,release;
  const requested=new Promise(done=>{started=done;}),wait=new Promise(done=>{release=done;});
  await page.route('**/shop-workspace.js',async route=>{started();await wait;await route.continue();},{times:1});
  const search=async()=>{
    await page.locator('.global-search[data-open-search]').click();
    await page.locator('#global-query').fill('雨后青山印花杯');
    await page.locator('[data-result]').filter({hasText:'雨后青山印花杯'}).first().click();
  };
  await search(); await requested;
  await page.evaluate(()=>{location.hash='data';});
  await page.locator('#backup-list').waitFor();
  release();
  await page.evaluate(()=>import('/shop-workspace.js').then(()=>undefined));
  assert.equal(await page.locator('#shop-editor').count(),0);
  await search();
  await page.locator('#shop-editor').waitFor();
  assert.equal(await page.locator('#product-title').inputValue(),'雨后青山印花杯');
  assert.equal(await readFile(source,'utf8'),baseline);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({homeModules:initialModules.length,optionalFailureContained:true,coreFailureRecovered:true,routePreserved:true,lazySearch:true,interruptedEditorIgnored:true}));
} catch(error) {
  await screen('startup-error');
  if(page&&!page.isClosed())console.error((await page.locator('body').innerText()).slice(-640));
  console.error(errors);throw error;
} finally {
  await browser?.close();
  if(app) await stop(app.child);
  if(dirname(dir)===scratch && /^startup-ui-[A-Za-z0-9]+$/.test(basename(dir)))
    await rm(dir,{recursive:true,force:true,maxRetries:3});
}
