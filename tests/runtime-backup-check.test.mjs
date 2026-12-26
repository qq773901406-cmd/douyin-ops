import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, symlink, link, rename, rm } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRuntimeBackup } from '../server/runtime-backup.mjs';
import { verifyRuntimeBackup } from '../server/runtime-backup-check.mjs';

async function fixture(t, options) {
  const root = await mkdtemp(join(tmpdir(), 'backup-recheck-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = join(root, 'runtime'), backupDir = join(root, 'backups');
  await mkdir(join(runtime,'素材'), { recursive: true });
  await writeFile(join(runtime,'素材','final.mp4'),Buffer.alloc(3*1024*1024+1,17));
  await writeFile(join(runtime,'state.json'),'foo');
  await writeFile(join(runtime,'archive.json'),'z');
  const result = await createRuntimeBackup(runtime, { backupDir, ...options });
  const run = { id: randomUUID(), kind:'backup.full', input:{backupDir}, readOnly:true, ...result };
  const expected = result.output.manifestSha256;
  const data = join(result.output.directory,'data');
  return { root, runtime, run, data, expected, check: options => verifyRuntimeBackup(run,expected,options) };
}

test('独立复核只读取备份副本，源目录已移动或变更也能完成，按字节汇报进度', async t => {
  const { runtime,root,run,check } = await fixture(t);
  await rename(runtime,join(root,'moved'));
  const updates=[];
  const checked=await check({progress: data=>updates.push(data)});
  assert.equal(checked.status,'verified');
  assert.equal(checked.fileCount,3);
  assert.equal(checked.verifiedFiles,3);
  assert.equal(checked.bytesRead,run.output.totalBytes);
  assert.equal(checked.originalStable,true);
  assert.ok(updates.some(p=>p.bytesRead>0 && p.bytesRead<p.totalBytes));
  assert.equal(updates.at(-1).stage,'finishing');
  assert.ok(!JSON.stringify(checked).includes(root));
});

test('复核遇到同长度替换、截短、丢失或额外临时文件分别提示，不修复或改写原件', async t => {
  const { data,root,check } = await fixture(t);
  await writeFile(join(data,'state.json'),'bar');
  await writeFile(join(data,'素材','final.mp4'),'x');
  await rename(join(data,'archive.json'),join(root,'gone'));
  await writeFile(join(data,'extra.tmp'),'x');
  const result=await check();
  assert.equal(result.status,'requires_action');
  assert.equal(result.verifiedFiles,0);
  assert.deepEqual(result.issues.map(issue=>issue.code).sort(),['digest','extra','missing','size']);
  assert.equal(await readFile(join(data,'state.json'),'utf8'),'bar');
  assert.equal(await readFile(join(data,'extra.tmp'),'utf8'),'x');
});

test('离线复核不会把备份当时的不完整来源升级成通过', async t => {
  const {check}=await fixture(t,{beforeCopy:async ({index,source})=>{ if(!index) await writeFile(source,'new contents'); }});
  const result=await check();
  assert.equal(result.verifiedFiles,result.fileCount);
  assert.equal(result.issueCount,0);
  assert.equal(result.originalStable,false);
  assert.equal(result.status,'requires_action');
});

test('旧回执、非备份任务、路径不一致、回执或清单摘要变化时停止', async t => {
  const {run,expected,check}=await fixture(t);
  await assert.rejects(verifyRuntimeBackup({...run,kind:'media.studio'},expected),/完整备份回执/);
  await assert.rejects(verifyRuntimeBackup({...run,output:{...run.output,manifestSha256:null}},expected),/旧版回执/);
  await assert.rejects(verifyRuntimeBackup({...run,output:{...run.output,directory:run.input.backupDir}},expected),/目录和原回执/);
  await assert.rejects(verifyRuntimeBackup(run,'0'.repeat(64)),{status:412});
  await writeFile(run.output.manifestPath,'{}');
  await assert.rejects(check(),/与原回执不一致/);
});

test('即使摘要能匹配也拒绝带相对上级、绝对路径、Windows 数据流或重复记录的清单', async t => {
  const {run}=await fixture(t);
  const manifest=JSON.parse(await readFile(run.output.manifestPath));
  for(const name of ['../outside','/etc/passwd','file:stream','..\\private','C:/data',manifest.files[0].path]){
    const copy=structuredClone(manifest);
    copy.files[1].path=name;
    const raw=JSON.stringify(copy);
    await writeFile(run.output.manifestPath,raw);
    run.output.manifestSha256=createHash('sha256').update(raw).digest('hex');
    await assert.rejects(verifyRuntimeBackup(run,run.output.manifestSha256),/异常路径/);
  }
});

test('副本目录的联接、额外硬链接和清单文件的替换均阻止通过', async t => {
  const {data,root,check,run}=await fixture(t);
  const external=join(root,'outside');
  await rename(join(data,'素材'),external);
  await symlink(external,join(data,'素材'),'junction');
  await link(join(data,'state.json'),join(root,'linked'));
  const result=await check();
  assert.equal(result.status,'requires_action');
  assert.equal(result.verifiedFiles,1);
  assert.ok(result.issues.some(row=>row.code==='unsafe'&&row.path==='素材'));
  assert.ok(result.issues.some(row=>row.code==='unsafe'&&row.path==='state.json'));
  const bytes=await readFile(run.output.manifestPath);
  await assert.rejects(check({progress:async p=>{
    if(p.stage==='finishing') {
      await rename(run.output.manifestPath,join(root,'old.json'));
      await writeFile(run.output.manifestPath,bytes);
    }
  }}),/清单有变化/);
});

test('最后扫描发现复核完成前的改动，中途取消未结束的文件不返回通过', async t => {
  const {data,check}=await fixture(t);
  const result=await check({progress:async p=>{
    if(p.stage==='finishing') await writeFile(join(data,'state.json'),'changed');
  }});
  assert.equal(result.status,'requires_action');
  assert.ok(result.issues.some(row=>row.code==='changed'&&row.path==='state.json'));
  const controller=new AbortController();
  await assert.rejects(check({signal:controller.signal,progress:p=>{
    if(p.bytesRead>=1024*1024) controller.abort(new Error('stop now'));
  }}),/stop now/);
});
