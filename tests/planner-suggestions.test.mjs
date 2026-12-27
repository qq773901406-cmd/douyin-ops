import assert from 'node:assert/strict';
import test from 'node:test';
import { suggestVideoCopy, untouchedCopy } from '../public/planner-suggestions.js';
import { reviewSuggestion } from '../public/review-draft-copy.js';
import { blank, changedChecks, declarationInfo, editDraft, saveDraft } from '../public/planner-model.js';
import { plannerCache, readPlannerCache } from '../public/planner-cache.js';
import { workspaceVideoIndex } from '../shared/publish-target.mjs';

const source = { ...blank(), pubTitle:'两只猫一起跳舞', asset:'local.mp4',
  localVideo:{ path:'local.mp4',fileName:'新名字.mp4',size:1530,sha256:'a'.repeat(64) } };
const suggest = (fields, variant=0)=>suggestVideoCopy({...source,...fields},variant);

test('直导视频按标题给出文案和话题，已有正文只追加缺失话题，平台长度限制计入换行',()=>{
  const title='橘猫和布偶猫跳舞';
  const option=reviewSuggestion({title,caption:''});
  assert.match(option.next,/谁更踩点/);
  assert.match(option.next,/#布偶猫/);
  assert.ok(option.alternate);
  assert.notEqual(reviewSuggestion({title,caption:''},1).next,option.next);
  const caption=' 前后空格和换行保留  \n＃猫咪、#萌宠 #萌宠跳舞\n';
  assert.deepEqual(reviewSuggestion({title,caption}),{next:caption+'\n#橘猫 #布偶猫',label:'补充话题',alternate:false});
  assert.equal(reviewSuggestion({title,caption:option.next}),undefined);
  assert.equal(reviewSuggestion({title:'导出001',caption:''}),undefined);
  assert.equal(reviewSuggestion({title:'',caption:'橘猫'}),undefined);
  const suffix=reviewSuggestion({title,caption:'文'}).next.length-1;
  const full={title,caption:'文'.repeat(1000-suffix)};
  assert.equal(reviewSuggestion(full).next.length,1000);
  assert.equal(reviewSuggestion(full,0,true),undefined);
  assert.equal(reviewSuggestion({...full,caption:full.caption+' '}),undefined);
});

test('本机建议只填写认识的主题和空白项，保留手写内容，不使用路径、内部笔记或网络地址',()=>{
  assert.match(suggest({}).caption,/谁更踩点/);
  assert.match(suggest({pubTitle:'orange-cat + ragdoll dance'}).hashtags,/#橘猫 #布偶猫/);
  assert.match(suggest({pubTitle:'橘猫和布偶 跳舞'}).caption,/左边/);
  assert.deepEqual(suggest({pubTitle:'001',asset:'小猫.mp4',notes:'小猫跳舞'}),{});
  assert.deepEqual(suggest({pubTitle:'https://example.com/小猫'}),{});
  assert.deepEqual(suggest({pubTitle:'C:\\private\\橘猫.mp4'}),{});
  const fields = {caption:'保留原文',hashtags:'我自己的话题'};
  assert.deepEqual(suggest(fields),{});
  for (const blocked of [{format:'图文'},{sourceProductId:'1'},{sourceProductIds:['sku']},{sourceEditionId:'prod'},{sourceProductionId:'1'}])
    assert.deepEqual(suggest(blocked),{});
  for(const pubTitle of ['狗狗歪头','小猫睡觉','旅途','晚霞','美食','工具教程','每日生活记录','舞蹈','两只猫']){
    const patch=suggest({pubTitle});
    assert.ok(patch.caption && patch.hashtags && !patch.pubTitle,pubTitle);
  }
  assert.equal(suggest({pubTitle:'',caption:'橘猫和布偶一起跳舞'}).pubTitle,'橘猫和布偶猫的舞步');
  assert.deepEqual(suggest({caption:'文'.repeat(999)}),{});
});

test('补齐和送审使用相同话题边界，换句和撤销不会覆盖之后的手改字段',()=>{
  const body={caption:'＃猫咪、#萌宠跳舞 #萌宠'};
  assert.deepEqual(suggest(body),{});
  assert.deepEqual(suggest({caption:'＃猫咪，#萌宠跳舞'}),{hashtags:'#萌宠'});
  const applied=suggest({});
  assert.notEqual(suggest({},1).caption,applied.caption);
  assert.deepEqual(untouchedCopy({...source,...applied,caption:'人工修改'},{applied,before:source}),{hashtags:''});
  assert.deepEqual(untouchedCopy(source,{applied,before:source}),{});
});

const save = (values,options)=>saveDraft({id:'draft',now:'2026-01-05T08:00:00Z',values,...options});
test('声明随本机文件摘要保留，跨平台重新导入和回收站同片延续，不能由草稿或缓存降级',()=>{
  const wb = {account:'甲',drafts:[],trash:[{collection:'videos',item:{...source,account:'甲',aiGenerated:true}}]};
  const {declarations}=workspaceVideoIndex(wb);
  const result=save(source,{declarations});
  assert.equal(result.contentDeclaration,'ai-generated');
  assert.equal(result.aiGenerated,true);
  assert.equal(save({...source,aiGenerated:true,contentDeclaration:'external-source'}).contentDeclaration,undefined);
  assert.throws(()=>save({...source,proposedDeclaration:'external-source'},{declarations}),/冲突/);
  assert.throws(()=>save({...source,proposedDeclaration:'invalid'}),/无效/);
  assert.equal(save({...source,asset:'不同.mp4'},{declarations}).contentDeclaration,undefined);
  assert.equal(save({...source,format:'图文'},{declarations}).contentDeclaration,undefined);
  const external=save({...source,proposedDeclaration:'external-source'});
  assert.equal(external.contentDeclaration,'external-source');
  assert.equal(external.aiGenerated,undefined);
  assert.equal(external.proposedDeclaration,undefined);
  assert.throws(()=>save({...editDraft(external),proposedDeclaration:'ai-generated'},{current:external}),/冲突/);
  assert.equal(declarationInfo({...source,proposedDeclaration:'ai-generated'}).effective,'ai-generated');
  const current={...source,id:'1'};
  assert.equal(save({...source,proposedDeclaration:'ai-generated'},{current,queued:true}).aiGenerated,undefined);
  assert.deepEqual(changedChecks(source,{...source,proposedDeclaration:'external-source'}),['ck1','ck2']);
});

test('暂存只保留所属视频的待保存声明，读取时复核文件身份和枚举值',()=>{
  const state={account:'甲',drafts:[{...source,id:'demo'}]};
  const raw=plannerCache('甲','demo',JSON.stringify(state.drafts[0]),{...source,proposedDeclaration:'ai-generated'});
  const stored=JSON.parse(raw), read=()=>readPlannerCache(state,{getItem:()=>JSON.stringify(stored)});
  assert.equal(read().values.proposedDeclaration,'ai-generated');
  assert.ok(!('aiGenerated' in read().values));
  stored.values.proposedDeclaration='wrong';
  assert.ok(read().problem);
  stored.values.proposedDeclaration='external-source';
  stored.values.localVideo.sha256='b'.repeat(64);
  assert.ok(read().problem);
})
