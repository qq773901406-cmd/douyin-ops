import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, symlink, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publicAssets } from '../server/public-assets.mjs';

test('替换同名、同长度、同修改时间的文件时立即更新，删除或换成目录链接时不回退旧缓存',async t=>{
  const base=await mkdtemp(join(tmpdir(),'assets-fixture-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const root=join(base,'root'), dir=join(root,'ui'), file=join(dir,'fixture.js');
  const date=new Date('2020-03-20T00:00:00Z');
  await mkdir(dir,{recursive:true});
  await writeFile(file,'one');
  await utimes(file,date,date);
  const serve=await publicAssets(root,new Map([['fixture.js',file]]),{'.js':'text/javascript'});
  async function get(tag,path='/fixture.js') {
    const result={writeHead(status,headers){this.status=status;this.headers=headers;return this;},end(body){this.body=body?.toString();}};
    await serve({method:'GET',headers:{'if-none-match':tag}},result,path);
    return result;
  }
  const first=await get();
  assert.equal(first.body,'one');
  const tag=first.headers.ETag;
  assert.equal((await get(tag)).status,304);
  assert.equal((await get(tag,'/ui/fixture.js')).status,404);
  await writeFile(file+'.new','two');
  await utimes(file+'.new',date,date);
  await rename(file+'.new',file);
  const second=await get(tag);
  assert.equal(second.body,'two');
  assert.notEqual(second.headers.ETag,tag);
  await rename(dir,join(base,'old'));
  assert.equal((await get(second.headers.ETag)).status,404);
  await symlink(join(base,'old'),dir,'junction');
  assert.equal((await get(tag)).status,404);
  await assert.rejects(publicAssets(root,new Map([['bad',join(base,'old','fixture.js')]]),{}),/Invalid/);
});
