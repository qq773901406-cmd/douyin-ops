import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, symlink, rm, realpath } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { MediaAutomation } from '../server/media-automation.mjs';

test('普通上传、日报素材及错误归档路径无需读制作台账',async()=>{
  const runtime = resolve('.codex_tmp','archive-check');
  const m = new MediaAutomation(runtime);
  m.store.read = async()=>{ throw new Error('不应读取归档'); };
  const jobs = join(m.directory,'jobs');
  for (const path of ['video.mp4',null,{},join(runtime,'uploads','video.mp4'),join(runtime,'daily-production','video.mp4'),
    join(jobs,'other','wrong.mp4'),join(jobs,'a','temp','video.mp4'),join(jobs,'b','wan','more','video.mp4'),
    join(m.directory,'jobs-backup','abc','video.mp4'),join(m.directory,'video.mp4'),join(jobs,'a','a'.repeat(5000),'video.mp4')])
    assert.equal(await m.mediaByPath(path),null);
});

test('预览只读取对应任务的正式成片，损坏、重复及跨目录回执不会放行',async t=>{
  const tmp = await mkdtemp(join(tmpdir(),'doufeng-archive-test-'));
  t.after(async()=>{ if (dirname(tmp) === tmpdir()) await rm(tmp,{recursive:true,force:true}); });
  const m = new MediaAutomation(tmp), id = '123456', directory = join(m.directory,'jobs',id);
  await mkdir(directory,{recursive:true});
  const asset=join(directory,'video.mp4'), sha256=createHash('sha256').update('ok').digest('hex');
  const record={id,directory,asset,kind:'edit',media:{sha256,bytes:2}, status:'completed'};
  const jobs=[{id:'bad',get asset(){throw new Error('不应查询无关的过期记录');},status:'completed'},record];
  m.store.read=async()=>({value:{jobs}});
  await writeFile(asset,'ok');
  assert.equal((await m.mediaByPath({path:asset})).path,await realpath(asset));
  assert.equal(await m.archivedMedia(join(directory,'wan','video.mp4')),null);
  jobs.push(record);
  await assert.rejects(m.mediaByPath(asset),/记录不一致/);
  jobs.pop();
  record.directory=tmp;
  await assert.rejects(m.mediaByPath(asset),/记录不一致/);
  record.directory=directory;
  record.status='rendering';
  assert.equal(await m.archivedMedia(asset),null);
  record.status='completed';await writeFile(asset,'no');
  await assert.rejects(m.mediaByPath(asset),/校验不一致/);
  const alias=join(m.directory,'jobs','alias');
  await symlink(directory,alias,process.platform==='win32'?'junction':'dir');
  jobs.push({...record,id:'alias',directory:alias,asset:join(alias,'video.mp4')});
  await assert.rejects(m.archivedMedia(join(alias,'video.mp4')),/位置发生变化/);
});
