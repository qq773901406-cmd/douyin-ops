// Local workspace persistence only. The browser is denied all non-loopback
// requests and can write only state and backups in a new test directory.
import assert from 'node:assert/strict';
import { mkdir,mkdtemp,readFile,readdir,rename,rm,writeFile } from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
import {normalizeState} from '../workbuddy/connector/lib/workspace-model.mjs';
import {BackupStore} from '../workbuddy/connector/lib/backup-store.mjs';
import {start,stop} from '../tests/workbench-http.fixture.mjs';

const scratch=resolve(fileURLToPath(new URL('../.codex_tmp/',import.meta.url)));
await mkdir(scratch,{recursive:true});
const dir=await mkdtemp(join(scratch,'restore-ui-')), workspace=join(dir,'workbench.json');
const evidence=process.env.DOUFENG_TEST_EVIDENCE_DIR;
const key='douyinOpsWorkbench.v1';
const initial=normalizeState({account:'仅离线测试',ideas:[{id:'idea-1',title:'测试标题'}]});
const remote=async()=>JSON.parse(await readFile(workspace,'utf8'));
const writes=[],errors=[];
let app,browser,page;
async function screen(name) {
  if (!evidence) return;
  await mkdir(evidence,{recursive:true});
  await page.screenshot({path:join(evidence,name+'.png'),animations:'disabled'});
}
const status=text=>page.locator('[data-sync-message]').filter({hasText:text}).waitFor({state:'attached'});

async function checkRecords() {
  const original=normalizeState({
    account:'本地账号',ideas:[{id:'already',title:'保留的新标题'}],persona:'保留的定位',
    trash:Array.from({length:28},(_,n)=>({collection:'comments',deletedAt:'2026-10-05T12:30:00',id:'deleted-'+n,item:{id:'c-'+n,title:'回收记录 '+n,reply:'猫咪 '+n}})),
  });
  const older=normalizeState({
    account:'本地账号',ideas:[...Array.from({length:19},(_,n)=>({id:'idea-'+n,title:'备份中的选题 '+n,script:'计划内容'})),
      {id:'already',title:'以前的标题'}],
    comments:[{id:'c-1',title:'旧回复'}],drafts:[{id:'posted',title:'已投稿',status:'已发布'}],
  });
  const store=new BackupStore(join(dir,'backups'));
  await writeFile(workspace,JSON.stringify(original));
  const named=await store.create(older,'manual','带有历史选题的备份');
  for(let i=0;i<17;i++) await store.create(original,'auto','快照 '+i);
  await page.goto(app.base+'/#ideas',{waitUntil:'domcontentloaded'});
  await status('已载入本地工作区');
  await page.locator('#ideas-form [name=pain]').fill('未完成的输入');
  await page.evaluate(()=>{location.hash='data';});
  const history=page.locator('[data-history=backup]'),trash=page.locator('[data-history=trash]');
  await history.locator('.backup-row').first().waitFor();
  assert.equal(await history.locator('.backup-row').count(),8);
  assert.equal(await trash.locator('.trash-row').count(),8);
  await history.locator('[data-history-step="1"]').click();
  await history.getByText(/第 2 \/ 3 页/).waitFor();
  await trash.locator('input[type=search]').fill('猫咪 26');
  assert.equal(await trash.locator('.trash-row').count(),1);
  await history.locator('select').selectOption('manual');
  assert.equal(await history.locator('.backup-row').count(),1);
  await page.locator('[data-manual-name]').fill('整理素材前');
  await page.locator('[data-backup=create]').click();
  await history.getByText('整理素材前',{exact:true}).waitFor();
  await history.locator('input[type=search]').fill('历史选题');
  await screen('record-history');
  const find=history.locator('[data-backup=find]');
  const modal=page.locator('.recover-records'),confirm=modal.locator('[data-recovery-confirm]');
  await find.click();
  await modal.locator('[data-recovery-show]').selectOption('blocked');
  assert.equal(await modal.locator('input[type=checkbox]:disabled').count(),3);
  await modal.locator('[data-recovery-show]').selectOption('available');
  await modal.locator('input[type=checkbox]').first().check();
  await modal.locator('button[data-step="1"]').click();
  await modal.locator('input[type=checkbox]').first().check();
  await modal.locator('[data-recovery-show]').selectOption('picked');
  assert.equal(await modal.locator('input[type=checkbox]:checked').count(),2);
  await page.setViewportSize({width:375,height:745});
  assert.equal(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  await screen('record-picks-mobile');
  await page.evaluate(()=>{
    const original=window.fetch.bind(window);
    window.fetch=async(url,options)=>{
      const response=await original(url,options);
      if(url==='/api/backups/records' && response.ok) throw new TypeError('simulate lost receipt');
      return response;
    };
  });
  await confirm.click();
  await modal.waitFor({state:'hidden'});
  await status('所选记录已找回');
  const saved=await remote();
  assert.deepEqual(saved,{...original,ideas:[...original.ideas,older.ideas[0],older.ideas[8]]});
  assert.equal(writes.filter(w=>w.pathname==='/api/backups/records').length,1);
  const protection=(await store.list()).filter(b=>b.kind==='restore');
  assert.equal(protection.length,1);
  assert.deepEqual((await store.read(protection[0].id)).state,original);
  await page.setViewportSize({width:1250,height:810});
  await find.click();
  await modal.locator('input[type=checkbox]').first().check();
  const raw=JSON.parse(await readFile(store.path(named.id)));
  await writeFile(store.path(named.id),JSON.stringify({...raw,label:'changed'}));
  await confirm.click();
  await modal.locator('.form-error').filter({hasText:'备份内容已变化'}).waitFor();
  assert.equal(await confirm.isDisabled(),true);
  assert.deepEqual(await remote(),saved);
  await page.locator('.recovery-dialog [data-dialog-close]').click();
  await page.evaluate(()=>{location.hash='ideas';});
  assert.equal(await page.locator('#ideas-form [name=pain]').inputValue(),'未完成的输入');
  console.log('PASS · 备份与回收站独立筛选、命名、跨页找回、保留未提交输入、响应丢失读回和替换备份拒绝。');
}

async function checkEmpty() {
  // Put a previous profile in the browser before starting the app.
  await page.goto(app.base+'/app.css');
  await page.evaluate(({key,initial})=>localStorage.setItem(key,JSON.stringify(initial)),{key,initial});
  await page.goto(app.base+'/#ideas',{waitUntil:'domcontentloaded'});
  await status('当前数据目录没有工作区文件');
  await page.setViewportSize({width:360,height:760});
  await screen('missing-workspace');
  assert.ok(await page.locator('#view').evaluate(el=>el.inert));
  assert.equal(writes.length,0);
  await assert.rejects(readFile(workspace),{code:'ENOENT'});
  const [copy]=await Promise.all([page.waitForEvent('download'),page.locator('[data-sync=backup]').click()]);
  assert.deepEqual(JSON.parse(await readFile(await copy.path(),'utf8')),initial);
  await page.locator('[data-sync=restore-cache]').click();
  await status('已同步到本地服务');
  assert.deepEqual(await remote(),initial); assert.equal(writes.length,1);
  await rename(workspace,join(dir,'saved-fixture.json'));
  await page.reload({waitUntil:'domcontentloaded'});
  await status('当前数据目录没有工作区文件');
  await page.locator('[data-sync=start-empty]').click();
  await status('已同步到本地服务');
  const blank=await remote();
  assert.notEqual(blank.account,initial.account);
  assert.equal(blank.ideas.length,0);assert.equal(writes.length,2);
  await page.locator('[data-sync=recoveries]').click();
  const list=page.locator('#recovery-dialog');
  const [preserved]=await Promise.all([page.waitForEvent('download'),list.getByRole('button',{name:'导出 JSON'}).click()]);
  assert.deepEqual(JSON.parse(await readFile(await preserved.path(),'utf8')),initial);
  await list.getByRole('button',{name:'关闭',exact:true}).click();
  await page.setViewportSize({width:1280,height:840});
  console.log('PASS · 无工作区文件时未自动写入旧账号。恢复副本与明确新建都各写一次，新建时完整保留了旧副本。');
}

async function checkRepair() {
  const bad=Buffer.from([0x7b,0x22,0x80,0x00,0x0d,0x0a]);
  const prior=workspace+'.bak', clean=normalizeState({account:'上一版本',drafts:[{id:'saved'}]});
  const restore=page.locator('[data-repair-restore]'), entry=page.locator('[data-sync=repair]');
  const modal=page.locator('.repair-modal[open]'), confirm=modal.locator('[data-repair-confirm]');
  const before=writes.length;
  await writeFile(workspace,bad);
  await writeFile(prior,JSON.stringify(clean));
  await page.reload({waitUntil:'domcontentloaded'});
  await status('文件格式异常');
  assert.equal(await page.locator('#view').evaluate(el=>el.inert),true);
  assert.equal(await page.locator('[data-sync=start-empty]').isVisible(),false);
  await page.setViewportSize({width:360,height:720});
  await entry.click();
  await modal.locator('h3').filter({hasText:clean.account}).waitFor();
  assert.equal(await modal.evaluate(node=>node.scrollWidth<=node.clientWidth+1),true);
  assert.equal(await confirm.evaluate(el=>{
    const r=el.getBoundingClientRect(), modal=el.closest('dialog').getBoundingClientRect();
    return r.top>=modal.top && r.bottom<=modal.bottom && document.elementFromPoint(r.x+4,r.y+4)===el;
  }),true);
  assert.ok(await restore.isDisabled());
  await screen('repair-mobile');
  await modal.locator('[data-repair-browser]').click();
  await modal.locator('h3').filter({hasText:initial.account}).waitFor();
  const invalid={name:'bad.json',mimeType:'application/json',buffer:Buffer.from('{bad')};
  await modal.locator('#repair-file').setInputFiles(invalid);
  await modal.getByText('JSON 格式不完整',{exact:false}).waitFor();
  assert.ok(await restore.isDisabled());
  assert.equal(await confirm.count(),0);
  await modal.locator('#repair-sources').selectOption('previous');
  await modal.locator('h3').filter({hasText:clean.account}).waitFor();
  const [saved]=await Promise.all([page.waitForEvent('download'),modal.locator('[data-repair-export]').click()]);
  assert.deepEqual(JSON.parse(await readFile(await saved.path(),'utf8')),clean);
  assert.equal(writes.length,before);
  await confirm.check();
  await writeFile(prior,JSON.stringify(initial));
  await restore.click();
  await modal.getByText('原文件或备份已变化',{exact:false}).waitFor();
  assert.equal(await restore.isEnabled(),false);
  assert.deepEqual(await readFile(workspace),bad);
  await modal.locator('[data-dialog-close]').click();
  await page.setViewportSize({width:1280,height:840});
  await writeFile(prior,JSON.stringify(clean));
  await entry.click();
  await confirm.check();
  await screen('repair-desktop');
  await page.evaluate(()=>{
    const actual=window.fetch.bind(window);
    window.fetch=async(url,options)=>{
      const result=await actual(url,options);
      if (url==='/api/state/repair' && options?.method==='POST' && result.ok)
        throw new TypeError('fixture lost repair receipt');
      return result;
    };
  });
  await restore.click();
  await status('损坏的文件已单独留档');
  await modal.waitFor({state:'hidden'});
  assert.equal(writes.length,before+2);
  assert.equal(await page.locator('#view').evaluate(el=>el.inert),false);
  assert.deepEqual(await remote(),clean);
  assert.deepEqual(JSON.parse(await readFile(prior,'utf8')),clean);
  const copies=(await readdir(dir)).filter(s=>s.startsWith('workbench.json.invalid-'));
  assert.equal(copies.length,1);
  assert.deepEqual(await readFile(join(dir,copies[0])),bad);
  const recoveries=await page.evaluate(key=>Object.keys(localStorage).filter(k=>k.startsWith(key+'.recovery.')).map(k=>JSON.parse(localStorage[k]).state.account),key);
  assert.ok(recoveries.includes(initial.account));
  await writeFile(workspace,JSON.stringify({...clean,schemaVersion:999}));
  await page.reload({waitUntil:'domcontentloaded'});
  await status('升级工作台');
  assert.ok(!await entry.isVisible());
  assert.equal(writes.length,before+2);
  await writeFile(workspace,'{bad again');
  await page.reload({waitUntil:'domcontentloaded'});
  await status('文件格式异常');
  await entry.click();
  await confirm.waitFor();
  await modal.locator('#repair-file').setInputFiles({...invalid,buffer:Buffer.from(JSON.stringify(initial))});
  await modal.locator('h3').filter({hasText:initial.account}).waitFor();
  await confirm.check();
  await restore.click();
  await status('损坏的文件已单独留档');
  assert.deepEqual(await remote(),initial);
  assert.equal(writes.length,before+3);
  console.log('PASS · 恢复前预览与导出、切换候选、版本冲突、非法字节留档、响应中断后回读、浏览器副本保留和新版本保护。');
}

async function checkCapacity() {
  const upload=page.locator('#workspace-import');
  const open=page.locator('[data-confirm-restore]');
  const max=8*1024*1024;
  const large=normalizeState({account:'大备份',records:[{id:'note',title:'多字节备注',summary:''}]});
  large.records[0].summary='大'.repeat(Math.floor((max-Buffer.byteLength(JSON.stringify(large)))/3));
  const pretty=Buffer.from(JSON.stringify({format:'doufeng-workspace',version:1,state:large},null,2));
  assert.ok(pretty.length>max && Buffer.byteLength(JSON.stringify(large))<=max);
  const file=buffer=>({name:'workspace.json',mimeType:'application/json',buffer});
  await upload.setInputFiles(file(pretty));
  await open.click();
  await open.waitFor({state:'hidden',timeout:30000});
  const usage=page.locator('.data-usage.near-limit');
  await usage.waitFor();
  assert.match(await usage.innerText(),/知识记录/);
  assert.match(await usage.innerText(),/8.00 MB/);
  await status('离线副本');
  const oldCache=await page.evaluate(key=>localStorage.getItem(key),key);
  assert.ok(oldCache===null || JSON.parse(oldCache).account==='大备份');
  await screen('workspace-full');
  const [download]=await Promise.all([page.waitForEvent('download'),page.locator('[data-backup=export-current]').click()]);
  const bytes=await readFile(await download.path());
  assert.equal(bytes.length,Buffer.byteLength(JSON.stringify(large)));
  assert.deepEqual(JSON.parse(bytes.toString('utf8')),large);
  await upload.setInputFiles(file(bytes));
  await open.waitFor();
  await page.locator('[data-dialog-close]').click();
  const n=writes.length;
  large.records[0].summary+='多';
  await upload.setInputFiles(file(Buffer.from(JSON.stringify(large))));
  await page.locator('#toast').filter({hasText:'工作区内容超过 8 MB'}).waitFor();
  assert.equal(await open.count(),0);
  assert.equal(writes.length,n);assert.equal((await remote()).account,'大备份');
  console.log('PASS · 8 MB 边界的中文工作区从带缩进的历史备份恢复，导出后可再次预览。超限备份未发起写入。');
}

async function checkBackup() {
  await page.goto(app.base+'/#data',{waitUntil:'domcontentloaded'});
  await page.reload({waitUntil:'domcontentloaded'});
  const restore=page.locator('[data-confirm-restore]'),create=page.locator('[data-backup=create]');
  await status('已载入本地工作区');
  const blank=await remote();
  await create.click();
  const manual=page.locator('article.backup-row').filter({hasText:'手动备份'}).first();
  const inspect=manual.locator('[data-backup=preview]');
  await inspect.click(); await restore.waitFor();
  const id=await inspect.getAttribute('data-id');
  assert.match(id,/^manual-[\da-f-]+\.json$/);
  const path=join(dir,'backups',id);
  const data=JSON.parse(await readFile(path,'utf8'));
  assert.deepEqual(data.state,blank);
  await writeFile(path,JSON.stringify({...data,state:initial}));
  await restore.click();
  await page.locator('dialog .form-error').filter({hasText:'备份文件在预览后发生变化'}).waitFor();
  assert.ok(await restore.isDisabled());
  assert.deepEqual(await remote(),blank);
  assert.equal((await readdir(join(dir,'backups'))).length,1);
  await screen('backup-changed');
  await page.locator('dialog [data-dialog-close]').click();
  const reopened=page.locator('dialog[open]');
  await inspect.click(); await restore.waitFor();
  await reopened.getByText(initial.account,{exact:true}).waitFor();
  await page.evaluate(()=>{
    const actual=window.fetch.bind(window);
    let drop=true;
    window.fetch=async(url,options)=>{
      const response=await actual(url,options);
      if(drop && url==='/api/backups/restore' && response.ok) {
        drop=false; throw new TypeError('fixture lost restore response');
      }
      return response;
    };
  });
  await restore.click();
  await status('工作区已恢复');
  await reopened.waitFor({state:'hidden'});
  assert.deepEqual(await remote(),initial);
  assert.equal(writes.filter(row=>row.pathname==='/api/backups/restore').length,2);
  const protectedFiles=(await readdir(join(dir,'backups'))).filter(s=>s.startsWith('restore-'));
  assert.equal(protectedFiles.length,1);
  assert.deepEqual(JSON.parse(await readFile(join(dir,'backups',protectedFiles[0]),'utf8')).state,blank);
  console.log('PASS · 备份被替换时停止恢复，重新预览并确认后正确写入。模拟响应丢失只写一次，恢复前快照完整。');
}

try {
  app=await start('127.0.0.1',dir);
  browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?
    {executablePath:process.env.CHROME_PATH}:{channel:process.env.CHROME_CHANNEL||'chrome'})});
  const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1280,height:840}});
  await context.route('**/*',route=>{
    const req=route.request(),method=req.method(),{origin,pathname}=new URL(req.url());
    if (origin!==app.base) return route.abort();
    if (!['GET','HEAD'].includes(method)) {
      if (!(method==='PUT' && pathname==='/api/state' || method==='POST' && ['/api/backups','/api/backups/restore','/api/state/repair','/api/backups/records'].includes(pathname))) {
        errors.push('Unexpected write '+pathname);return route.abort();
      }
      writes.push({pathname,method});
    }
    return route.continue();
  });
  page=await context.newPage();page.setDefaultTimeout(12000);
  await page.addInitScript(() => {
    const original=Storage.prototype.setItem;
    Storage.prototype.setItem=function(key,value) {
      if (this===localStorage && key==='douyinOpsWorkbench.v1' && value.length>2000000)
        throw new DOMException('Test quota reached','QuotaExceededError');
      return original.call(this,key,value);
    };
  });
  page.on('pageerror',error=>errors.push(error.message));
  if(process.argv.includes('--records')) await checkRecords();
  else {
    await checkEmpty();
    await checkBackup();
    await checkRepair();
    await checkCapacity();
  }
  assert.deepEqual(errors,[]);
} catch(error) {
  if (page && !page.isClosed()) {
    await screen('recovery-error');
    console.error((await page.locator('body').innerText()).slice(-700));
  }
  console.error(errors);throw error;
} finally {
  await browser?.close();
  if (app) await stop(app.child);
  if (dirname(dir)===scratch && /^restore-ui-[A-Za-z0-9]+$/.test(basename(dir)))
    await rm(dir,{recursive:true,force:true,maxRetries:3});
}
