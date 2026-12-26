import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { join,resolve,dirname,basename } from 'node:path';
import { mkdir,mkdtemp,readFile,readdir,rm,writeFile,rename,symlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { repairList, previewRepair, repairWorkspace, handleRepair } from '../server/workspace-repair.mjs';

const root=resolve(fileURLToPath(new URL('../.codex_tmp/',import.meta.url)));
const hash=data=>createHash('sha256').update(data).digest('hex');
const state=normalizeState({account:'修复测试',drafts:[{id:'one',title:'原片'}],ideas:[{id:'test'}]});
const broken=Buffer.concat([Buffer.from('{"account":"'),Buffer.from([255]),Buffer.from('"}')]);
async function fixture(t) {
  await mkdir(root,{recursive:true});
  const dir=await mkdtemp(join(root,'repair-test-')), file=join(dir,'workbench.json'), prior=file+'.bak';
  t.after(async()=>{
    assert.equal(dirname(dir),root); assert.match(basename(dir),/^repair-test-[a-zA-Z0-9]+$/);
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  const store=new JsonStore(file,normalizeState(),normalizeState,{snapshots:true});
  await writeFile(file,broken);
  await writeFile(prior,JSON.stringify(state));
  const preview=async(id='previous')=>{
    const {revision,stamp,bytes}=await repairList(store);
    const {backupRevision}=await previewRepair(store,revision,stamp,id);
    return {revision,bytes,input:{id,stamp,backupRevision,confirmed:true}};
  };
  const copies=async()=> (await readdir(dir)).filter(v=>v.includes('.invalid-'));
  return {store,file,dir,prior,preview,copies};
}

test('Windows BOM 只在解析时移除，保留原摘要与原字节备份，更高版本不允许修复覆盖',async t=>{
  const {store,file,prior,copies}=await fixture(t);
  const bytes=Buffer.from('\uFEFF'+JSON.stringify(state,null,2));
  await writeFile(file,bytes);
  const saved=await store.read();
  assert.equal(hash(bytes),saved.revision);
  assert.deepEqual(saved.value,state);
  await assert.rejects(repairList(store),{status:409});
  await store.update(current=>{current.account='下一版';},saved.revision);
  assert.deepEqual(await readFile(prior),bytes);
  assert.deepEqual(await store.previousSnapshot(saved.revision),state);
  const future=Buffer.from('\uFEFF'+JSON.stringify({...state,schemaVersion:999}));
  await writeFile(file,future);
  await assert.rejects(store.read(),{code:'WORKSPACE_NEWER'});
  await assert.rejects(repairList(store),/请先升级/);
  assert.deepEqual(await readFile(file),future);
  assert.deepEqual(await copies(),[]);
});

test('存盘快照类型须与文件相符，缺少必要集合的备份不会被当作空工作区',async t=>{
  const {store,preview}=await fixture(t);
  const {id}=await store.backups.create(state,'manual');
  const path=store.backups.path(id);
  const original=JSON.parse(await readFile(path));
  await writeFile(path,'\uFEFF'+JSON.stringify(original));
  assert.equal((await store.backups.snapshot(id)).backupRevision,hash(await readFile(path)));
  await preview(id);
  for (const data of [{...original,kind:'auto'},{...original,state:{}}]){
    await writeFile(path,JSON.stringify(data));
    assert.equal((await store.backups.list())[0].available,false);
    await assert.rejects(store.backups.snapshot(id),/不匹配/);
    await assert.rejects(preview(id));
  }
});

test('主文件含非法 UTF-8 时拒绝普通保存，确认后逐字节留档并保留 .bak，重复请求不写第二次',async t=>{
  const {store,file,prior,preview,copies,dir}=await fixture(t);
  await assert.rejects(store.read(),{code:'WORKSPACE_INVALID'});
  await assert.rejects(store.replace(state),/原数据未覆盖/);
  const {input,revision,bytes}=await preview();
  assert.equal(revision,hash(broken));
  assert.equal(bytes,broken.length);
  assert.deepEqual(await copies(),[]);
  assert.deepEqual(await readFile(file),broken);
  // Both calls read the original before requesting the writer slot. Either
  // read may finish first. Exactly one write may win for this revision.
  const attempts=await Promise.allSettled([repairWorkspace(store,revision,input),repairWorkspace(store,revision,input)]);
  assert.deepEqual(attempts.map(result=>result.status).sort(),['fulfilled','rejected']);
  assert.equal(attempts.find(result=>result.status==='rejected').reason.status,409);
  const out=attempts.find(result=>result.status==='fulfilled').value;
  assert.deepEqual(out.state,state);
  assert.equal(out.revision,hash(await readFile(file)));
  assert.deepEqual(await copies(),[out.retained]);
  assert.deepEqual(await readFile(join(dir,out.retained)),broken);
  assert.equal(await readFile(prior,'utf8'),JSON.stringify(state));
  assert.deepEqual((await store.read()).value,state);
  await assert.rejects(repairList(store),{status:409});
  await assert.rejects(repairWorkspace(store,revision,input),{status:409});
});

test('保留有效、更高版本与缺失工作区，拒绝未确认、额外路径、旧版本和并发更新',async t=>{
  const {store,file,preview,copies,prior}=await fixture(t);
  const {input,revision}=await preview();
  await assert.rejects(repairWorkspace(store,revision,{...input,confirmed:false}),{status:400});
  await assert.rejects(repairWorkspace(store,revision,{...input,path:file}),{status:400});
  await assert.rejects(repairWorkspace(store,null,input),{status:428});
  await assert.rejects(repairWorkspace(store,revision,{...input,stamp:'1'.repeat(64)}),{status:409});
  await assert.rejects(repairWorkspace(store,revision,{...input,id:'../workbench.json'}),{status:400});
  await assert.rejects(repairWorkspace(store,revision,{...input,state}),{status:400});
  await writeFile(prior,JSON.stringify({...state,account:'其他版本'}));
  await assert.rejects(repairWorkspace(store,revision,input),/已变化/);
  await writeFile(file,'{other');
  await assert.rejects(repairWorkspace(store,revision,input),{status:409});
  assert.equal(await readFile(file,'utf8'),'{other');
  await writeFile(file,JSON.stringify({...state,schemaVersion:999}));
  await assert.rejects(store.read(),{code:'WORKSPACE_NEWER'});
  await assert.rejects(repairList(store),/升级/);
  await writeFile(file,JSON.stringify(state));
  await assert.rejects(repairList(store),{status:409});
  await rename(file,file+'.elsewhere');
  await assert.rejects(repairList(store),{status:409});
  assert.deepEqual(await copies(),[]);
});

test('手动、自动快照和本地 JSON 均须通过校验，损坏的候选不影响其他正常副本',async t=>{
  const {store,file,prior,preview}=await fixture(t);
  await writeFile(prior,'bad');
  const invalid=await store.backups.create(state,'auto');
  await writeFile(store.backups.path(invalid.id),'{"format":null}');
  const good=await store.backups.create(state,'manual','这份完好');
  const list=await repairList(store);
  assert.equal(list.candidates.filter(r=>r.available).length,1);
  assert.equal(list.candidates.find(row=>row.available).id,good.id);
  await assert.rejects(preview(invalid.id),/不可用/);
  const {input,revision}=await preview(good.id);
  const params={stamp:list.stamp,id:'local',confirmed:true};
  await assert.rejects(repairWorkspace(store,revision,{...params,state:{}}),{status:400});
  await assert.rejects(repairWorkspace(store,revision,{...params,state:{...state,schemaVersion:999}}),{status:400});
  assert.deepEqual((await repairWorkspace(store,revision,input)).state,state);
  assert.equal(await readFile(prior,'utf8'),'bad');
  await writeFile(file,'invalid');
  const second=await repairList(store);
  const local={...state,account:'从导出文件恢复'};
  const result=await repairWorkspace(store,second.revision,{...params,stamp:second.stamp,state:local});
  assert.deepEqual(result.state,local);
});

test('备份被替换或写锁内原文件被外部修复时停止，磁盘不足不修改原件和 .bak',async t=>{
  for (const failure of ['original','source','quota']) await t.test(failure,async sub=>{
    const {store,file,prior,preview}=await fixture(sub);
    const {input,revision}=await preview();
    const other=JSON.stringify({...state,account:'外部修改'});
    const atomic=store.atomicWrite.bind(store);
    store.atomicWrite=async(...args)=>{
      if (failure==='quota') throw Object.assign(new Error('disk full'),{code:'ENOSPC'});
      await writeFile(failure==='source'?prior:file,other);
      return atomic(...args);
    };
    await assert.rejects(repairWorkspace(store,revision,input));
    assert.deepEqual(await readFile(file),failure==='original'?Buffer.from(other):broken);
    assert.equal(await readFile(prior,'utf8'),failure==='source'?other:JSON.stringify(state));
  });
});

test('恢复请求拒绝非同源、缺少专用标记和 URL 中的任意路径',async t=>{
  const {store}=await fixture(t);
  const headers={'x-doufeng-repair':'1','sec-fetch-site':'same-origin'};
  const url=new URL('http://localhost/api/state/repair');
  const check=(method,values,endpoint=url)=>handleRepair(store,{method,headers:values},endpoint);
  for (const values of [{},{...headers,'sec-fetch-site':'same-site'},{...headers,'x-doufeng-repair':''}])
    await assert.rejects(check('GET',values),{status:403});
  await assert.rejects(check('POST',headers),{status:403});
  await assert.rejects(check('GET',headers,new URL(url.href+'?path=backup')),{status:400});
  assert.equal((await check('GET',headers)).revision,hash(broken));
});

test('多次读取历史列表复用摘要，不缓存正文或失败，候选被改动时重新读取',async t=>{
  const {store}=await fixture(t);
  const original=await store.backups.create(state,'manual','正常');
  const snapshot=store.backups.snapshot.bind(store.backups);
  let reads=0;
  store.backups.snapshot=async(...args)=>{reads++;return snapshot(...args);};
  const first=await store.backups.list();
  first[0].counts.ideas=99;
  assert.equal((await store.backups.list())[0].counts.ideas,1);
  assert.equal(reads,1);
  const path=store.backups.path(original.id), body=await readFile(path,'utf8');
  await writeFile(path,body.replace('正常','改动'));
  assert.equal((await store.backups.list())[0].label,'改动');
  assert.equal(reads,2);
  await writeFile(path,'bad');
  assert.equal((await store.backups.list())[0].available,false);
  await writeFile(path,body);
  assert.equal((await store.backups.list())[0].available,true);
  assert.equal(reads,4);
});

test('恢复不读取指向其他目录的备份目录或文件',async t=>{
  const {store,dir,file,prior}=await fixture(t);
  const target=join(dir,'other');
  await mkdir(target);
  await symlink(target,store.backups.directory,process.platform==='win32'?'junction':'dir');
  await assert.rejects(store.backups.create(state),/目录/);
  await assert.rejects(store.backups.list(),/目录/);
  await assert.rejects(store.backups.stateAt('a'.repeat(64)),/目录/);
  assert.deepEqual(await readdir(target),[]);
  if (process.platform!=='win32') {
    await rename(prior,prior+'.saved');
    await symlink(prior+'.saved',prior);
    assert.equal((await repairList(store)).candidates[0].available,false);
    await rename(file,file+'.saved');
    await symlink(file+'.saved',file);
    await assert.rejects(repairList(store),{status:409});
  }
});
