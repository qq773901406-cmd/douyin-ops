import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Writable } from 'node:stream';
import { crc32, storedZip, storedZipWithFile } from '../shared/stored-zip.mjs';
import { materialCopies, materialTags, canExportMaterials } from '../shared/draft-materials.mjs';
import { serveDraftMaterials } from '../server/draft-materials.mjs';
import { coverSizes } from '../shared/video-covers.mjs';
import { samplePng } from './cover.fixture.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const revision='1'.repeat(64), content=Buffer.from('source video');
const sha256=digest(content);

test('投稿资料按平台整理标题、话题和分行，保留原草稿与 B 站长标题',()=>{
  const draft={pubTitle:'这是一个很长的标题'.repeat(5),caption:'第一段\r\n第二段 #开心',tags:['开心','开花','＃开心','我的 猫']};
  const before=structuredClone(draft);
  const {douyin,bilibili}=materialCopies(draft);
  assert.equal(douyin.title,[...draft.pubTitle].slice(0,30).join(''));
  assert.match(douyin.notes[0],/缩短/);
  assert.equal(bilibili.title,draft.pubTitle);
  assert.equal(bilibili.body,'第一段\n第二段 #开心');
  assert.deepEqual(bilibili.tags,['开心','开花','我的 猫']);
  assert.deepEqual(draft,before);
  assert.equal(materialCopies({title:'我的猫',caption:'看看 #开心',hashtags:'＃开心，#可爱'}).douyin.body,'看看 #开心\n\n#可爱');
  assert.deepEqual(materialTags({caption:'https://example.org/#ABC 你好#开心，＃猫咪！#开心'}),['开心','猫咪']);
  assert.deepEqual(materialTags({hashtags:'＃APPLE, #apple、猫,狗 #小狗'}),['APPLE','猫','狗','小狗']);
  assert.equal(materialCopies({title:'1'.repeat(81),caption:'2'.repeat(2001)}).bilibili.notes.length,3);
  assert.throws(()=>materialCopies({title:{},caption:null}),/格式/);
});

test('分块校验与 ZIP32 一致，大视频使用 ZIP64 长度和目录偏移，无需分配大文件',()=>{
  const body=Buffer.from('123456789'), text=[['标题.txt',Buffer.from('猫')]];
  assert.equal(crc32(body.subarray(3),crc32(body.subarray(0,3))),0xcbf43926);
  const small=storedZipWithFile(text,{name:'video.mp4',length:body.length,crc:crc32(body)});
  const normal=storedZip([...text,['video.mp4',body]]);
  assert.equal(normal.length,small.length);
  assert.deepEqual(Buffer.concat([...small.before,body,...small.after]),Buffer.concat(normal.parts));
  for (const length of [0xffffffff-3,0xffffffff,2**32]) {
    const archive=storedZipWithFile([],{name:'video.mp4',length,crc:1});
    const local=Buffer.concat(archive.before), tail=Buffer.concat(archive.after);
    assert.equal(archive.length,local.length+tail.length+length);
    assert.equal(local.readUInt32LE(18),Math.min(length,0xffffffff));
    assert.equal(tail.readUInt32LE(20),Math.min(length,0xffffffff));
    if (length>=0xffffffff) {
      assert.equal(local.readBigUInt64LE(30+9+4),BigInt(length));
      assert.equal(tail.readBigUInt64LE(46+9+4),BigInt(length));
    }
    const end=tail.length-22-20-56;
    assert.equal(tail.readUInt32LE(end),0x06064b50);
    assert.equal(tail.readBigUInt64LE(end+48),BigInt(local.length+length));
    assert.equal(tail.readBigUInt64LE(end+64),BigInt(local.length+length+end));
  }
  for (const length of [0,-1,2**32+1,0.5]) assert.throws(()=>storedZipWithFile([],{name:'x',length,crc:1}));
  assert.throws(()=>storedZipWithFile(text,{name:'标题.txt',length:3,crc:1}));
  assert.throws(()=>storedZipWithFile([],{name:'../x',length:3,crc:1}));
  assert.throws(()=>storedZipWithFile([],{name:'x',length:3,crc:-1}));
});

function files(bytes) {
  let p=0;
  const result=new Map();
  while (bytes.readUInt32LE(p)===0x04034b50) {
    const size=bytes.readUInt32LE(p+18),n=bytes.readUInt16LE(p+26),name=bytes.subarray(p+30,p+30+n).toString();
    const data=bytes.subarray(p+30+n,p+30+n+size);
    assert.equal(crc32(data),bytes.readUInt32LE(p+14));
    assert.ok(!result.has(name));
    result.set(name,data);
    p+=30+n+size;
  }
  assert.equal(bytes.readUInt32LE(p),0x02014b50);
  assert.equal(bytes.readUInt32LE(bytes.length-22),0x06054b50);
  assert.equal(bytes.readUInt16LE(bytes.length-12),result.size);
  return result;
}
async function fixture(t,{covers=false}={}) {
  const runtimeDir=await realpath(await mkdtemp(join(tmpdir(),'doufeng-materials-')));
  t.after(()=>rm(runtimeDir,{recursive:true,force:true}));
  const directory=join(runtimeDir,'uploads'), asset=join(directory,'finished-'+sha256+'.mp4');
  await mkdir(directory);
  await writeFile(asset,content);
  const draft={id:'draft-1',platform:'douyin',format:'视频',asset,title:'两只猫',caption:'抬爪',hashtags:'#橘猫 #布偶',
    localVideo:{path:asset,fileName:'secret-file-name.mp4',sha256,size:content.length}};
  if (covers) {
    const images=[];
    for (const spec of coverSizes) {
      const img=samplePng(spec.ratio), hash=digest(img), path=join(directory,'cover-'+hash+'.png');
      await writeFile(path,img);
      images.push({...spec,sha256:hash,size:img.length,path});
    }
    draft.localCovers={version:1,atMs:1200,durationMs:2000,videoSha256:sha256,images};
  }
  const state={account:'private-account',drafts:[draft],videos:[],metrics:[],trash:[]};
  const queue={config:{},items:[]}, jobs=[];
  const ctx={runtimeDir,workspace:{read:async()=>({value:state,revision})},
    automation:{store:{read:async()=>({value:queue})}},bilibili:{workflow:{list:async()=>jobs}}};
  const run=async(target='',extra={})=>{
    const req={headers:{'if-match':revision,'x-doufeng-materials':'1','sec-fetch-site':'same-origin',...extra}};
    const url=new URL('http://localhost/api/state/materials?draft=draft-1'+(target?'&target='+target:''));
    const parts=[];
    const res=new Writable({write(bytes,enc,cb){parts.push(bytes); cb();}});
    res.writeHead=(status,headers)=>{res.status=status;res.headers=headers;};
    await serveDraftMaterials(ctx,req,res,url);
    const body=Buffer.concat(parts);
    assert.equal(res.status,200);
    assert.equal(res.headers['Content-Length'],body.length);
    assert.match(res.headers['Cache-Control'],/no-store/);
    assert.ok(!body.includes(runtimeDir));
    assert.ok(!body.includes('private-account'));
    assert.ok(!body.includes(draft.localVideo.fileName));
    return target ? files(body) : JSON.parse(body);
  };
  return {ctx,draft,run,queue,jobs,state,asset};
}

test('本机整理一次含一份原片、三张封面和两份文案，按平台挑选比例，保留内容声明，不变更记录',async t=>{
  const {state,draft,queue,jobs,run}=await fixture(t,{covers:true});
  state.trash.push({collection:'videos',item:{...draft,id:'original',aiGenerated:true}});
  const original=structuredClone({state,queue,jobs});
  const summary=await run();
  assert.equal(summary.images.length,3);
  assert.match(summary.disclosure,/AI 生成/);
  const both=await run('both');
  assert.deepEqual(both.get('video.mp4'),content);
  assert.ok(both.has('cover-3x4.png') && both.has('cover-4x3.png') && both.has('cover-16x9.png'));
  assert.match(both.get('B 站-标签.txt').toString(),/橘猫\r\n布偶/);
  assert.match(both.get('抖音-文案.txt').toString(),/抬爪\r\n\r\n#橘猫 #布偶/);
  assert.match(both.get('投稿说明.txt').toString(),/AI 生成/);
  const bili=await run('bilibili'), douyin=await run('douyin');
  assert.ok(!bili.has('cover-3x4.png') && !bili.has('抖音-标题.txt'));
  assert.ok(!douyin.has('cover-16x9.png') && !douyin.has('B 站-标题.txt'));
  assert.deepEqual({state,queue,jobs},original);
  await unlink(draft.localCovers.images[0].path);
  await assert.rejects(run('both'),/封面/);
});

test('工作区历史、回收站、抖音队列和 B 站清单分别拦截同片，两平台不互相代认',async t=>{
  const {state,draft,queue,jobs,run}=await fixture(t);
  const job={video:{sha256},status:'uncertain'};
  jobs.push(job);
  assert.deepEqual(Object.keys((await run()).copies),['douyin']);
  await assert.rejects(run('both'),/清单/);
  await run('douyin');
  Object.assign(job,{status:'abandoned',receipt:{url:'https://www.bilibili.com/video/BV1ab411c7EF/'}});
  await assert.rejects(run('bilibili'),/清单/);
  jobs.pop();
  queue.items.push({id:'origin',localImport:{sha256},status:'pending',queueArchivedAt:'2026'});
  await assert.rejects(run('douyin'),/队列/);
  await run('bilibili');
  queue.items[0]={status:'failed',sourceDraftId:draft.id};
  await assert.rejects(run('both'),/队列/);
  queue.items.pop();
  state.trash.push({collection:'drafts',item:{...draft,id:'copy',platform:'bilibili',status:'已发布'}});
  await assert.rejects(run('bilibili'),/记录/);
  await run('douyin');
  state.trash=[];
  state.metrics.push({draftId:draft.id,platformWorkId:'1'});
  await assert.rejects(run('douyin'),/作品/);
  await run('bilibili');
  state.metrics=[];
  state.videos.push({...draft,id:'managed',sourceEditionId:'id'});
  await assert.rejects(run('both'),/原任务/);
});

test('导出只接受本机同源和已保存版本、导入文件与核对后的原任务，篡改路径或视频均中止',async t=>{
  const {draft,asset,ctx,run}=await fixture(t);
  for (const key of ['sourceEditionId','sourceProductionId','handoffManifestId'])
    assert.equal(canExportMaterials({...draft,[key]:'locked'}),false);
  await assert.rejects(run('both',{'sec-fetch-site':'same-site'}),{status:403});
  await assert.rejects(run('both',{'if-match':'2'.repeat(64)}),/变化/);
  await assert.rejects(run('both&path=test'),{status:400});
  const copy=join(ctx.runtimeDir,'other.mp4');
  const setPath=path=>{ draft.asset=path; draft.localVideo.path=path; };
  await rename(asset,copy);
  setPath(copy);
  await assert.rejects(run('both'),/位置/);
  setPath(join(ctx.runtimeDir,'uploads',randomUUID()+'.mp4'));
  await rename(copy,draft.asset);
  assert.match((await run('both')).get('投稿说明.txt').toString(),/未附封面/);
  draft.sourceMediaTaskId='job-1';
  ctx.media={archivedMedia:async(path,options)=>{
    assert.deepEqual(options,{taskId:'job-1',account:'private-account'});
    return {path,sha256,size:content.length};
  }};
  await run('douyin');
  await writeFile(draft.asset,Buffer.alloc(content.length));
  await assert.rejects(run('both'),/内容/);
});

test('队列临时不可读时仅阻止该平台，导出期间新回执和版本变更均停止交付',async t=>{
  const {run,ctx,jobs,state}=await fixture(t);
  ctx.automation.store.read=async()=>{throw new Error('private-account');};
  assert.deepEqual(Object.keys((await run()).copies),['bilibili']);
  await assert.rejects(run('both'),/队列/);
  let reads=0;
  ctx.bilibili.workflow.list=async()=>++reads===3 ? [{video:{sha256},status:'submitted'}] : jobs;
  await assert.rejects(run('bilibili'),/变化/);
  let revisionReads=0;
  ctx.workspace.read=async()=>({value:state,revision:++revisionReads===1 ? revision:'0'.repeat(64)});
  await assert.rejects(run('bilibili'),/变化/);
});
