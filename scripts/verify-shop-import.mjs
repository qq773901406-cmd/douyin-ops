// Only local File objects, synthetic colour blocks and mocked upload responses.
import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function verifyShopImageImport(page, output) {
  const modal = page.locator('.shop-import-dialog');
  const submit = modal.locator('[data-confirm-import]');
  const skip = modal.locator('[data-import-skip-images]');
  const image = i => modal.locator('[data-picture-index="' + i + '"]');
  const preview = i => modal.locator('[data-picture-preview="' + i + '"]');
  const state = () => page.evaluate(() => ({
    calls:window.qaLocalImport.calls, saves:window.qaLocalImport.saves, aborted:window.qaLocalImport.aborted,
    notice:window.qaLocalImport.notice, items:window.qaLocalImport.state.products.map(p => [p.title,p.images.map(i=>i.name)])
  }));
  const start = async mode => {
    await page.evaluate(async mode => {
      const {importShopFolder} = await import('/shop-import.js');
      const prefix = 'output/2025-12-26/小样泵/';
      const mock = window.qaLocalImport = {
        state:{account:'模拟账号',products:[],trash:[]}, calls:[], saves:0, aborted:0, notice:''
      };
      const files = [];
      const add = (name,body,sub='06_素材/images/',type='image/png') => {
        const f = new File([body],name,{type});
        Object.defineProperty(f,'webkitRelativePath',{value:prefix+sub+name});
        files.push(f);
      };
      add('01_全链路分析.md','仅测试导入界面','','text/markdown');
      const canvas = document.createElement('canvas');
      canvas.width=96;
      canvas.height=58;
      for(const [name,color] of [['A.png','#689384'],['B.png','#ba632d'],['C-<local>- & 3.png','#6486ae']]){
        const ctx = canvas.getContext('2d');
        ctx.fillStyle=color;
        ctx.fillRect(0,0,96,58);
        add(name,await new Promise(resolve=>canvas.toBlob(resolve)));
      }
      add('D.png','');
      add('00.png','ignore','06_素材/images/备份/');
      const original = window.fetch;
      mock.restore = () => { window.fetch=original; };
      window.fetch = async(input,init) => {
        const url = new URL(input,location.href);
        if (url.pathname !== '/api/uploads') throw new Error('Unexpected request');
        const name = url.searchParams.get('name');
        mock.calls.push(name);
        if (mode==='skip' && mock.calls.length===2) {
          await new Promise((resolve,reject) => {
            init.signal.addEventListener('abort', () => {
              mock.aborted++;
              reject(init.signal.reason);
            },{once:true});
          });
        }
        return Response.json({path:'runtime/mock/' + name});
      };
      await importShopFolder(files,{getState:()=>mock.state,save(){mock.saves++},render(){},
        notify:t=>{mock.notice=t}});
    },mode);
    await submit.waitFor();
  };
  const finish = async () => {
    await modal.waitFor({state:'detached'});
    const result = await state();
    await page.evaluate(()=>{window.qaLocalImport.restore();delete window.qaLocalImport});
    return result;
  };
  await start('only');
  await modal.locator('[data-import-text-only]').check();
  assert.equal(await modal.locator('[data-picture-group]').isVisible(),false);
  assert.match(await modal.locator('[data-import-picture-count]').innerText(),/本次不上传/);
  await submit.click();
  let result = await finish();
  assert.deepEqual(result.calls,[]);
  assert.deepEqual(result.items,[['小样泵',[]]]);
  assert.equal(result.saves,1);

  await start('choose');
  const section = modal.locator('[data-picture-group]');
  await section.locator('summary').click();
  await image(0).waitFor();
  assert.equal(await modal.locator('[data-picture-index]').count(),4);
  assert.equal(await image(2).isDisabled(),true);
  assert.equal(await image(3).isDisabled(),true);
  assert.equal(await modal.locator('local').count(),0);
  await image(0).uncheck();
  await image(2).check();
  await preview(2).click();
  const shot = modal.locator('.shop-picture-preview');
  await shot.evaluate(n => n.decode());
  assert.equal(await shot.getAttribute('alt'),'C-<local>- & 3.png');
  assert.match(await section.locator('summary').innerText(),/首图 B\.png/);
  assert.deepEqual((await state()).calls,[]);
  for(const width of [1366,820,390,320]) {
    await page.setViewportSize({width,height:width>600?860:730});
    await shot.evaluate(n=>n.scrollIntoView({block:'nearest'}));
    assert.ok(await modal.evaluate(el=> el.scrollWidth<=el.clientWidth+1 &&
      [...el.querySelectorAll('.shop-import-list,.shop-picture-row')].every(x=>x.scrollWidth<=x.clientWidth+1)));
    assert.ok(await submit.evaluate(b=>b.getBoundingClientRect().bottom<=window.innerHeight));
    await page.screenshot({path:join(output,'shop-picture-'+width+'.png')});
  }
  await modal.locator('[data-import-index]').uncheck();
  assert.equal(await shot.count(),0);
  assert.equal(await submit.isDisabled(),true);
  await modal.locator('[data-import-index]').check();
  await modal.locator('[data-import-text-only]').check();
  await modal.locator('[data-import-text-only]').uncheck();
  assert.equal(await image(2).isChecked(),true);
  await submit.click();
  result = await finish();
  assert.deepEqual(result.calls,['B.png','C-<local>- & 3.png']);
  assert.deepEqual(result.items,[['小样泵',result.calls]]);
  assert.equal(result.saves,1);

  await start('skip');
  await submit.click();
  await page.waitForFunction(()=>window.qaLocalImport.calls.length===2);
  assert.equal(await submit.isDisabled(),true);
  await skip.click();
  result=await finish();
  assert.deepEqual(result.calls,['A.png','B.png']);
  assert.deepEqual(result.items,[['小样泵',['A.png']]]);
  assert.equal(result.saves,1);
  assert.equal(result.aborted,1);
  assert.match(result.notice,/已跳过 1 张图片/);
  await page.setViewportSize({width:1200,height:800});
  console.log('已核对只导入报告、图片本地预览、选择顺序和跳过剩余上传。');
}
