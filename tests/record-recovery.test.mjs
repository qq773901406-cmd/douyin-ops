import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { newVideo } from '../workbuddy/connector/lib/video-projects.mjs';
import { historyPage } from '../public/data-history.js';
import { recoveryCatalog,recoverRecords } from '../shared/record-recovery.mjs';
import { restoreRecords } from '../server/record-recovery.mjs';

const state=normalizeState({
  account:'自己的账号',audience:'原有受众',custom:{kept:true},ideas:[{id:'same',title:'最新版'}],
  drafts:[{id:'sent',sourceVideoId:'linked',platformWorkId:'111'}],
  trash:[{id:'trash',collection:'ideas',item:{id:'bin',title:'已删除'}}],
});
const backup=normalizeState({
  account:state.account,audience:'旧受众',ideas:[{id:'same',title:'标题旧版'},{id:'bin'},{id:'missing',title:'找回的选题',extra:true},
    {id:'other',account:'别人'},{id:'connected'}],
  records:[{id:'notes',title:'笔记',summary:'原笔记'},{id:'link',sourceIdeaId:'connected'}],
  products:[{id:'cup',title:'杯子',sourceKey:'one'}],
  comments:[{id:'reply',reply:'答复'}],
  videos:[{...newVideo(),title:'计划',id:'project',shots:[{seconds:4,action:'示意一'}]},
    {...newVideo(),title:'有关联',id:'linked',shots:[{seconds:5,action:'示意二'}]}],
  drafts:[{id:'draft',pubTitle:'未提交草稿',status:'待人工准备'},{id:'asset',asset:'1.mp4'},
    {id:'delivered',publishedAt:'2025-06-06'},{id:'pending',scheduledAt:'2025-06-08'},
    {id:'checked',ck1:true},{id:'task',sourceMediaTaskId:'task-1'}],
  metrics:[{id:'metric-1',plays:3}],
});
const pick=(collection,id)=>({collection,id});
const selected=[pick('records','notes'),pick('ideas','missing')];

test('追加缺失项只取原内容，现有记录、顺序、设置、回收站和未知字段均不变',()=>{
  const before=structuredClone(state);
  const next=recoverRecords(state,backup,selected);
  assert.deepEqual(next,{...before,records:[backup.records[0]],ideas:[...before.ideas,backup.ideas[2]]});
  assert.deepEqual(state,before);
  next.ideas[1].title='modified';
  assert.equal(backup.ideas[2].title,'找回的选题');
  const preview=recoveryCatalog(state,backup);
  assert.deepEqual(preview.entries.filter(e=>!e.reason).map(e=>e.id).sort(),['cup','draft','missing','notes','project','reply']);
});

test('拦截跨账号、同编号、双向关联、回执、检查清单、排期和素材项，选择中一条冲突就不保存',()=>{
  for(const item of recoveryCatalog(state,backup).entries.filter(e=>e.reason))
    assert.throws(()=>recoverRecords(state,backup,[...selected,pick(item.collection,item.id)]),{status:409});
  assert.throws(()=>recoverRecords(state,{...backup,account:'不同'},selected),/账号不同/);
  assert.throws(()=>recoverRecords(state,backup,[...selected,selected[0]]),/重复/);
  assert.throws(()=>recoverRecords(state,backup,[{...selected[0],title:'overwrite'}]),{status:400});
  assert.throws(()=>recoverRecords(state,backup,[pick('ideas','does-not-exist')]),/不在/);
  assert.throws(()=>recoverRecords(state,backup,[pick('__proto__','1')]),{status:400});
  assert.throws(()=>recoverRecords(state,backup,Array(101).fill(selected[0])),{status:400});
  assert.throws(()=>recoverRecords({...state,extra:'字'.repeat(3000000)},backup,selected),{status:413});
  assert.throws(()=>recoverRecords({...state,products:[{id:'different',sourceKey:'one'}]},backup,[pick('products','cup')]),/相同来源/);
});

async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'find-records-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const stateStore=new JsonStore(join(dir,'wb.json'),normalizeState(),normalizeState,{snapshots:true});
  const {revision}=await stateStore.replace(state);
  const backups=stateStore.backups;
  const {id}=await backups.create(backup,'manual','用户命名');
  const {backupRevision}=await backups.snapshot(id);
  const context={stateStore,backups,
    automation:{store:{read:async()=>({value:{items:[{sourceDraftId:'draft'}]}})}},
    operations:{runner:{snapshot:async()=>({tasks:[{input:{projectId:'project'}}],runs:[{output:{productId:'cup'}}]})}}};
  return {context,revision,body:{id,backupRevision,picks:selected}};
}

test('服务在工作区写锁内核对版本，保留恢复前备份，无法凭旧请求再追加',async t=>{
  const {context,revision,body}=await fixture(t);
  const saved=await restoreRecords(context,revision,body);
  assert.equal(saved.count,2);
  assert.deepEqual(saved.state,recoverRecords(state,backup,selected));
  assert.deepEqual((await context.stateStore.read()).value,saved.state);
  await assert.rejects(restoreRecords(context,revision,body),{status:409});
  const protections=(await context.backups.list()).filter(b=>b.kind==='restore');
  assert.equal(protections.length,1);
  assert.deepEqual((await context.backups.read(protections[0].id)).state,state);
});

test('拒绝被替换的备份和与队列、录制或商品任务关联的条目，不留误导性的恢复回执',async t=>{
  const {context,revision,body}=await fixture(t);
  const apply=parts=>restoreRecords(context,revision,{...body,...parts});
  await assert.rejects(apply({picks:[pick('drafts','draft')]}),/发布队列/);
  for(const row of [pick('videos','project'),pick('products','cup')])
    await assert.rejects(apply({picks:[...selected,row]}),/运营任务/);
  await assert.rejects(apply({state}),{status:400});
  await assert.rejects(apply({backupRevision:''}),{status:428});
  await writeFile(context.backups.path(body.id),JSON.stringify({...await context.backups.read(body.id),label:'new'}));
  await assert.rejects(apply({}),/备份内容已变化/);
  assert.equal((await context.stateStore.read()).revision,revision);
  assert.equal((await context.backups.list()).length,1);
});

test('备份和回收站搜索支持组合关键字、中文日期、半角、类型及页码回退',()=>{
  const a=Array.from({length:23},(_,i)=>({id:String(i),account:'账号Ａ',kind:i%2?'manual':'auto',label:'标题 '+i,createdAt:'2026-12-24T10:30:00',available:true}));
  a.push({id:'bad',kind:'manual',available:false});
  assert.equal(historyPage(a,{kind:'unreadable'}).rows[0].id,'bad');
  assert.equal(historyPage(a,{query:'账号a  标题',kind:'auto',date:'2026-12-24'}).total,12);
  assert.equal(historyPage(a,{query:'标题',page:19}).rows.length,7);
  assert.equal(historyPage(a,{query:'标题',page:19}).page,3);
  assert.equal(historyPage(a,{date:'2026-12-23'}).total,0);
  assert.equal(historyPage([{item:{title:'一号',reply:'一场雨'},collection:'comments'}],{query:'一场雨',kind:'comments'}).total,1);
  const trash=[26,27].map(n=>({id:'history-'+n,collection:'comments',deletedAt:'2026-10-05T12:30:00',item:{reply:'猫咪 '+n}}));
  assert.equal(historyPage(trash,{query:'猫咪 26'}).total,1);
  assert.equal(historyPage(a,{query:'2026-12-24'}).total,23);
});
