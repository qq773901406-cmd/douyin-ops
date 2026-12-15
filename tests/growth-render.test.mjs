import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { inspectRenderer, renderEdition } from '../server/autopilot-render.mjs';

const series = { name: '橘猫的日常', episode: 1, nextTitle: '新猫窝到了，谁睡在纸箱里？', variant:'A' };
test('only the game series renders the original pixel court and its animated episode', {timeout:180000}, async t=>{
  const args=await sample(t), env=await inspectRenderer(args);
  if(!env.poster){t.skip(env.message);return;}
  const game={...content,title:'给小球加一道瞄准线',hook:'这一下能打中吗？',caption:'小球沿虚线撞墙反弹。',
    beats:['找准方向','借墙反弹','击碎亮砖'],cta:'你会往哪边打？',
    series:{...series,name:'下班后做个小游戏',nextTitle:'最后一块砖，为什么最难打'}};
  const result=await renderEdition({...args,content:game,format:env.video?'both':'post'});
  assert.equal(result.illustration,'starlight-rebound');
  assert.equal(result.theme,'ultraviolet-orbit');
  if(env.video)assert.equal(result.video.durationSeconds,15);
  const other=await renderEdition({...args,runId:randomUUID(),content:{...game,series:{...game.series,name:'其他小游戏'}}});
  assert.notEqual(other.illustration,result.illustration);
});
const content = {
  title: '下班时谁在等我', hook: '钥匙还没转动，门后响起了小爪子的声音。',
  beats: ['我看见玄关多了双鞋','它蹲在沙发上等我','新纸箱被它当作了床'],
  caption: '下班回家，小橘猫正等在门口。', cta:'你家猫也在门边等你吗？',
  method:'rules', tags:['猫咪'], notice:'内部核验结果', series,
};
async function sample(t) {
  const root=resolve('.codex_tmp');
  await mkdir(root,{recursive:true});
  const scratch=await mkdtemp(join(root,'growth-render-'));
  t.after(async()=>{
    const part=relative(root,scratch);
    assert(part && !part.startsWith('..') && !isAbsolute(part));
    await rm(scratch,{recursive:true,force:true});
  });
  return {runtimeDir:join(scratch,'runtime'),runId:randomUUID(),content,day:'2026-12-15',topic:{id:'demo',title:'橘猫日常'}};
}

test('invalid series inputs fail before rendering or creating media',async t=>{
  const args=await sample(t);
  for(const bad of [null,{}, {...series,episode:0}, {...series,episode:'3'}, {...series,name:''}, {...series,nextTitle:''}, {...series,variant:'C'}]){
    await assert.rejects(renderEdition({...args,content:{...content,series:bad}}),{code:'RENDER_INVALID_INPUT'});
  }
  await assert.rejects(stat(args.runtimeDir),{code:'ENOENT'});
});

test('episode poster and video use a public teaser, not attribution metadata', {timeout:180000}, async t=>{
  const args=await sample(t), env=await inspectRenderer(args);
  if(!env.poster){t.skip(env.message);return;}
  const first=await renderEdition({...args,format:env.video?'both':'post'});
  assert.equal(first.illustration,'orange-cat');
  assert.equal(first.poster.width,1080);
  if(env.video)assert.equal(first.video.durationSeconds,15);
  const input=JSON.parse(await readFile(join(args.runtimeDir,'autopilot','media',args.runId,'render-input.json')));
  assert.deepEqual(input.content.series,{name:series.name,episode:series.episode,nextTitle:series.nextTitle});
  const second=await renderEdition({...args,runId:randomUUID(),content:{...content,series:{...series,variant:'B'},notice:'另一条诊断'}});
  assert.equal(first.poster.sha256,second.poster.sha256);
  const third=await renderEdition({...args,runId:randomUUID(),content:{...content,series:{...series,nextTitle:'为什么总等在门口？'}}});
  assert.notEqual(first.poster.sha256,third.poster.sha256);
});

test('series fit bounded mobile copy, including long headers, questions and previews', {timeout:180000}, async t=>{
  const args=await sample(t), env=await inspectRenderer(args);
  if(!env.poster){t.skip(env.message);return;}
  const dense={...content,caption:'每周一起读书',title:'读书'.repeat(10),hook:'想法'.repeat(48),beats:['一'.repeat(32),'二'.repeat(32),'三'.repeat(32)],cta:'你会'.repeat(48),
    series:{...series,name:'节目'.repeat(48),episode:999999,nextTitle:'下次'.repeat(100)}};
  const result=await renderEdition({...args,format:env.video?'both':'post',content:dense});
  assert.equal(result.illustration,'knowledge');
  assert.equal(result.poster.height,1440);
  if(env.video)assert.equal(result.video.height,1280);
});

test('sofa art ignores the next cardboard box episode in both teaser formats and internal planning',async t=>{
  const args=await sample(t), env=await inspectRenderer(args);
  if(!env.poster){t.skip(env.message);return;}
  const base={...content,title:'橘猫占了沙发',caption:'橘猫坐在沙发上。',hook:'我可以坐这里吗？',
    beats:['左边留给你','右边留给我','中间归谁呢'],series:{...series,episode:2,nextTitle:'黑猫的纸箱搬家'}};
  const reference=await renderEdition({...args,content:base});
  for(const suffix of ['\n下集《黑猫的纸箱搬家》','\n\n下集见 · 黑猫的纸箱搬家']){
    const result=await renderEdition({...args,runId:randomUUID(),topic:{...args.topic,angle:'纸箱搬家'},content:{...base,caption:base.caption+suffix}});
    assert.equal(result.poster.sha256,reference.poster.sha256);
  }
});
