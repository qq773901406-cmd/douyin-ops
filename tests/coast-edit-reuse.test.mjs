import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { reuseCoastMedia } from '../server/coast-edit-reuse.mjs';
import { desk, video } from './coast-desk.fixture.mjs';

const changedVideo = Buffer.concat([video, Buffer.from('changed')]);
const copy = ({id,content:{title,caption,hook,beats,tags,cta}}) => ({
  editId:id, edit:{title,caption:'这条路的下一站，由你来选。\n'+caption,hook,beats,tags,cta}
});

test('caption revisions reuse checked gameplay as independent files and preserve the vote and review history',async t=>{
  const {ap,first,produce,dir,renders,source} = await desk(t);
  const result = await produce(copy(first)), [revision,old] = result.runs;
  assert.equal(revision.status,'review',revision.error);
  assert.equal(result.counts.review,1);
  assert.equal(old.supersededBy,revision.id);
  assert.equal(revision.editedFrom,old.id);
  assert.deepEqual(revision.episode,first.episode);
  assert.equal(result.growth.coast.runId,revision.id);
  assert.deepEqual(result.growth.coast.history,[]);
  assert.deepEqual(renders,[first.id]);
  const receipt = JSON.parse(await readFile(join(dir(revision.id),'render-receipt.json'),'utf8'));
  assert.equal(receipt.sourceRunId,first.id);
  assert.equal(receipt.runId,revision.id);
  assert.equal(receipt.method,'threejs-gameplay-reuse');
  assert.deepEqual(receipt.checksums,source.checksums);
  for(const kind of ['poster','video']){
    const a = await ap.media(first.id,kind), b = await ap.media(revision.id,kind);
    assert.notEqual(a.path,b.path);
    assert.equal((await lstat(b.path)).nlink,1);
    assert.deepEqual(b.bytes,a.bytes);
  }
  await writeFile(join(dir(revision.id),'video.mp4'),changedVideo);
  assert.deepEqual((await ap.media(first.id,'video')).bytes,video);
  await assert.rejects(ap.media(revision.id,'video'),{status:409});
});

test('a different source, account, approval, format, episode or poll is never reused',async t=>{
  const {source,ap} = await desk(t);
  const current = {...source, id:randomUUID(), editedFrom:source.id}, {episode} = source;
  const abort = new AbortController();
  const unreadable = {file:assert.fail};
  for(const patch of [
    {id:randomUUID()}, {account:'其他空间'}, {status:'accepted'}, {format:'post'}, {checksums:{}},
    {episode:{...episode,seriesId:'other'}}, {episode:{...episode,episode:2}},
    {episode:{...episode,coast:{...episode.coast,options:episode.coast.options.toReversed()}}},
    {episode:{...episode,coast:{...episode.coast,setup:{...episode.coast.setup,map:'rain'}}}}
  ])assert.equal(await reuseCoastMedia(unreadable,current,{...source,...patch},abort.signal),null);
  abort.abort();
  await assert.rejects(reuseCoastMedia(ap,current,source,abort.signal),{name:'AbortError'});
});

test('failed source and destination verification both leave the original review in place',async t=>{
  const {ap,first,dir,produce,renders} = await desk(t);
  await writeFile(join(dir(first.id),'video.mp4'),changedVideo);
  const verify = result=>{
    const parent = result.runs.find(r=>r.id===first.id);
    assert.equal(result.runs[0].status,'failed');
    assert.match(result.runs[0].error,/版本不一致/);
    assert.equal(parent.status,'review');
    assert.equal(parent.supersededBy,undefined);
    assert.equal(result.growth.coast.runId,parent.id);
  };
  verify(await produce(copy(first)));
  await writeFile(join(dir(first.id),'video.mp4'),video);
  const read = ap.file.bind(ap);
  ap.file = async (id,kind,sha)=>{
    if(id!==first.id && kind==='video')await writeFile(join(dir(id),'video.mp4'),changedVideo);
    return read(id,kind,sha);
  };
  verify(await produce(copy(first)));
  assert.deepEqual((await ap.media(first.id,'video')).bytes,video);
  assert.deepEqual(renders,[first.id]);
});

test('an existing destination is never overwritten and an account change stops copying',async t=>{
  const {source,workspace,ap,dir} = await desk(t);
  const run = {...source, id:randomUUID(), editedFrom:source.id};
  const reuse = ()=>reuseCoastMedia(ap,run,source,new AbortController().signal);
  await mkdir(dir(run.id));
  const protectedPath=join(dir(run.id),'poster.png');
  await writeFile(protectedPath,'reserved');
  await assert.rejects(reuse(),{code:'EEXIST'});
  assert.equal(await readFile(protectedPath,'utf8'),'reserved');
  run.id=randomUUID();
  await workspace.update(wb=>{wb.account='不同空间';});
  await assert.rejects(reuse(),/账号已变化/);
  await assert.rejects(lstat(dir(run.id)),{code:'ENOENT'});
});

test('stopping a revision during source verification never replaces the original',async t=>{
  const {ap,first,dir} = await desk(t);
  const read=ap.file.bind(ap);
  let opened,release;
  const entered=new Promise(resolve=>{opened=resolve;});
  const resume=new Promise(resolve=>{release=resolve;});
  ap.file=async (...args)=>{
    const result=await read(...args);
    if(args[0]===first.id&&args[1]==='poster'){
      opened();
      await resume;
    }
    return result;
  };
  await ap.run(copy(first),(await ap.snapshot()).revision);
  const work=ap.inFlight;
  try{
    await Promise.race([entered,work.done]);
    await ap.cancel({id:work.id},(await ap.snapshot()).revision);
  }finally{release();await work.done;}
  const result=await ap.snapshot();
  assert.equal(result.runs[0].status,'cancelled');
  assert.equal(result.runs[1].status,'review');
  await assert.rejects(lstat(dir(work.id)),{code:'ENOENT'});
});
