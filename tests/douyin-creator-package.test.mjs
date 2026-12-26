import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { storedZip } from '../shared/stored-zip.mjs';
import { video } from './coast-desk.fixture.mjs';
import { setup } from './creator-package.fixture.mjs';
import { unpackStored } from './stored-zip.fixture.mjs';

test('package contains only the verified local cut, cover, saved copy and declaration, with no new approval',async t=>{
  const {get,root,ap,queue,workspace,first,dir,item,state}=await setup(t);
  await queue.edit(item.id,{title:'已保存的标题',caption:'第一段\n#草稿'},state.revision);
  const snapshot=()=>Promise.all([queue.store.read(),workspace.read(),ap.store.read()]);
  const before=await snapshot();
  const {headers,code,body}=await get();
  assert.equal(code,200);
  assert.equal(headers['Content-Length'],body.length);
  assert.match(headers['Cache-Control'],/no-store/);
  assert.equal(headers['Content-Type'],'application/zip');
  const files=await unpackStored(new Blob([body]));
  assert.deepEqual([...files.keys()],['成片.mp4','封面.png','标题.txt','正文与话题.txt','发布前请读.txt']);
  assert.deepEqual(files.get('成片.mp4'),video);
  assert.deepEqual(files.get('封面.png'),await readFile(join(dir(first.id),'poster.png')));
  assert.equal(files.get('标题.txt').toString().trim(),'已保存的标题');
  assert.equal(files.get('正文与话题.txt').toString().trim(),'第一段\r\n#草稿');
  assert.match(files.get('发布前请读.txt').toString(),/未批准、未排期、未投稿[\s\S]*AI 生成/);
  assert.match(files.get('发布前请读.txt').toString(),/标题无法匹配[\s\S]*A 雨夜山城 \/ B 沙漠拉力/);
  for (const privateValue of [root,item.id,item.sourceDraftId,item.sourcePath,'account-id-not-for-export',before[1].value.account])
    assert.ok(!body.includes(privateValue));
  assert.deepEqual((await get()).body,body);
  assert.deepEqual(await snapshot(),before);
});

test('saved-copy view rechecks the exact pending edition and exposes no local identifiers',async t=>{
  const {get,item,queue,workspace,ap,state}=await setup(t);
  const before=await Promise.all([queue.store.read(),workspace.read(),ap.store.read()]);
  const {code,headers,body}=await get({},true);
  assert.equal(code,200);
  assert.match(headers['Content-Type'],/^application\/json/);
  assert.match(headers['Cache-Control'],/no-store/);
  const {title,caption,note,...other}=JSON.parse(body);
  assert.deepEqual(other,{});
  assert.equal(title,item.title);
  assert.equal(caption,item.caption);
  assert.match(note.heading,/第 1 集 正片/);
  assert.match(note.comment,/A 雨夜山城 \/ B 沙漠拉力/);
  const files=await unpackStored(new Blob([(await get()).body]));
  assert.ok(files.get('发布前请读.txt').toString().includes(note.comment));
  assert.deepEqual(await Promise.all([queue.store.read(),workspace.read(),ap.store.read()]),before);
  for(const k of [item.id,item.sourcePath,item.sourceDraftId,state.value.config.accountId,state.value.config.openApiWorkspace])
    assert.ok(!body.includes(k));
  await assert.rejects(get({'x-doufeng-package':''},true),{status:403});
  await assert.rejects(get({'sec-fetch-site':'cross-site'},true),{status:403});
  await queue.edit(item.id,{title,caption:'A：沙漠拉力，B：雨夜山城'},state.revision);
  await assert.rejects(get({'if-match':state.revision},true),{status:409});
  const revised=JSON.parse((await get({},true)).body);
  assert.equal(revised.note.comment,undefined);
  assert.match(revised.note.warning,/顺序/);
  assert.equal(revised.caption,'A：沙漠拉力，B：雨夜山城');
});

test('reject missing or cross-origin requests, old revisions, another workspace and non-pending items',async t=>{
  const {get,queue,workspace,state}=await setup(t);
  for (const headers of [{'sec-fetch-site':'cross-site'},{'sec-fetch-site':'none'},{'x-doufeng-package':''}])
    await assert.rejects(get(headers),{status:403});
  await assert.rejects(get({'if-match':''}),{status:428});
  await assert.rejects(get({'if-match':'other'}),{status:409});
  for (const fields of [{status:'cancelled'},{status:'failed'},{observedSubmission:{}},{submitStartedAt:'earlier'},
    {browserUpload:{startedAt:'earlier'}},{approval:{}},{aiGenerated:false},{publishedUrl:'https://www.douyin.com/video/2'}]){
    await queue.store.update(s=>{s.items=[{...state.value.items[0],...fields}];});
    await assert.rejects(get(),{status:409});
  }
  await queue.store.update(s=>{s.items=structuredClone(state.value.items);});
  await workspace.update(s=>{s.account='另一个工作区';});
  await assert.rejects(get(),{status:409});
});

for (const source of ['queue','poster','draft','video']) {
  test('refuse damaged '+source+' even when the file size is unchanged',async t=>{
    const {get,queue,item,dir,workspace,first}=await setup(t);
    const path=source==='draft'?(await workspace.read()).value.drafts[0].asset:source==='queue'?item.sourcePath:
      join(dir(first.id),source==='poster'?'poster.png':'video.mp4');
    const bytes=await readFile(path);
    bytes[bytes.length-1]^=1;
    await writeFile(path,bytes);
    await assert.rejects(get(),err=>err.status>=400 && err.status<500 && !err.message.includes(path));
    assert.equal((await queue.store.read()).value.items[0].status,'pending');
  });
}

test('a queue edit or a second download during verification cannot mix editions',async t=>{
  const {ap,get,queue}=await setup(t);
  const original=ap.file.bind(ap);
  t.mock.method(ap,'file',async(...args)=>{
    const result=await original(...args);
    if(args[1]==='poster'){
      await assert.rejects(get(),{status:429});
      await queue.store.update(s=>{s.items[0].caption='新的内容';});
    }
    return result;
  });
  await assert.rejects(get(),/整理期间/);
});

test('portable ZIP implementation rejects untrusted member paths and preserves byte arrays',async()=>{
  const bytes=Uint8Array.from([0,255,1,22,99]);
  for(const name of ['../a','a\\b','b.','a:1','/f','NUL.txt','LPT1','a\n',''])
    assert.throws(()=>storedZip([[name,bytes]]));
  assert.throws(()=>storedZip([['Title.txt',bytes],['title.TXT',bytes]]));
  const {parts,length}=storedZip([['原图.png',bytes]]);
  const blob=new Blob(parts);
  assert.equal(blob.size,length);
  assert.deepEqual((await unpackStored(blob)).get('原图.png'),Buffer.from(bytes));
});
