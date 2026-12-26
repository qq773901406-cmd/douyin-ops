import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { basename,dirname,join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp,readFile,readdir,realpath,rm,writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { samplePng,pngChunk } from './cover.fixture.mjs';
import { receiveMedia } from '../server/media-service.mjs';
import { verifyCharacterPng } from '../server/cover-image.mjs';
import { readCharacterCopy } from '../server/motion-pack.mjs';
import { characterFile, characterName, characterForShot, characterLibrary } from '../workbuddy/connector/lib/character-image.mjs';
import { imageSize } from '../public/studio-reference.js';
const data=samplePng('4:3',{alpha:true});
const sha256=createHash('sha256').update(data).digest('hex');
const name='character-'+sha256+'.png';
const request=(image=data)=>{
  const req=Readable.from([image]);
  req.headers={'content-length':String(image.length)};
  return req;
};
async function folder(t) {
  const root=await realpath(tmpdir()),dir=await mkdtemp(join(root,'character-image-'));
  t.after(async()=>{
    if(dirname(dir)===root && /^character-image-[a-zA-Z0-9]+$/.test(basename(dir)))await rm(dir,{recursive:true,force:true,maxRetries:3});
  });
  return dir;
}

test('single images stay within canvas limits and reject invalid chunks before a role can be linked',async()=>{
  assert.deepEqual(imageSize(5000,2500),[4096,2048]);assert.deepEqual(imageSize(3333,2000),[3333,2000]);
  assert.deepEqual(imageSize(1,8192),[1,4096]);
  for(const dims of [[0,1],[12.5,72],[50000,50000]])assert.throws(()=>imageSize(...dims));
  assert.deepEqual(await verifyCharacterPng(data),{width:1200,height:900});
  const huge=Buffer.from(data);huge.writeUInt32BE(0xfffffff0,16);
  for(const invalid of [Buffer.alloc(0),huge,samplePng('3:4',{filter:5}),samplePng('3:4',{aux:[pngChunk('acTL')]}),data.subarray(0,-1)])
    await assert.rejects(verifyCharacterPng(invalid),{status:400});
});

test('character copies dedupe without colliding with covers and never replace a damaged prior file',async t=>{
  const dir=await folder(t),store=()=>receiveMedia(request(),dir,'picture.png',{character:true});
  const first=await store(),again=await store();
  assert.equal(first.sha256,sha256);assert.equal(basename(first.path),name);assert.equal(first.width,1200);
  assert.equal(again.reused,true);assert.equal(first.path,again.path);
  const cover=await receiveMedia(request(),dir,'cover.png',{coverRatio:'4:3'});
  assert.notEqual(first.path,cover.path);
  assert.deepEqual(await readCharacterCopy(dir,name),data);
  const bad=Buffer.alloc(data.length,8);
  await writeFile(first.path,bad);
  await assert.rejects(store(),{status:409});
  await assert.rejects(readCharacterCopy(dir,name),{status:409});
  assert.deepEqual(await readFile(first.path),bad);
  assert.deepEqual((await readdir(dir)).sort(),[name,basename(cover.path)].sort());
  for(const opts of [{coverRatio:'4:3'},{inspectVideo:true},{finishedVideo:true}])
    await assert.rejects(receiveMedia(request(),dir,'x.png',{character:true,...opts}),{status:400});
  await assert.rejects(receiveMedia(request(),dir,'x.jpeg',{character:true}),{status:400});
});

test('without hard links a new hash-labelled copy remains verifiable on disk',async t=>{
  const dir=await folder(t);
  const result=await receiveMedia(request(),dir,'fallback.png',{character:true,linkFile:async()=>{
    throw Object.assign(new Error('test'),{code:'EOPNOTSUPP'});
  }});
  assert.equal(characterFile(result.path).sha256,sha256);
  assert.deepEqual(await readCharacterCopy(dir,basename(result.path)),data);
  for(const unsafe of ['../'+name,'https://example.test/'+name,'some/path','cover-'+sha256+'.png','bad.png']){
    assert.equal(characterName(unsafe),undefined);
    await assert.rejects(readCharacterCopy(dir,unsafe),{status:409});
  }
});

test('manual and external references stay notes, single shot overrides global and gallery only offers current local references',()=>{
  const path=join(tmpdir(),name),other=path.replace(sha256,'d'.repeat(64));
  const project={title:'本机项目',characterReference:path,shots:[{referenceImage:path},{referenceImage:other}]};
  assert.equal(characterForShot(project,{}).sha256,sha256);
  assert.equal(characterForShot(project,project.shots[1]).sha256,'d'.repeat(64));
  for(const url of ['https://site.invalid/'+name,'file:///'+name,'C:/tmp/../'+name,'x.png','//files/'+name])
    assert.equal(characterForShot(project,{referenceImage:url}),undefined);
  const library=characterLibrary([project,{...project,account:'other',characterReference:path.replace(sha256,'b'.repeat(64))}],'current');
  assert.equal(library.length,2);assert.equal(library[1].title,'本机项目 · 镜头 2');
});
