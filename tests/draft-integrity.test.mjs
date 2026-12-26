import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { guardDraftEdits } from '../server/draft-integrity.mjs';

const original={id:'v1',platform:'bilibili',asset:'original.mp4',submittedAt:'2025-05-06'};
const recycled={id:'bin-1',collection:'drafts',item:{id:'v1',asset:'other.mp4'}};
const legacy=()=>normalizeState({drafts:[original],trash:[recycled]});
const offline={store:{read:()=>{throw new Error('unrelated queue read');}}};

test('已有重复的回收站记录时允许其他写入和移除多余历史行，不把两份草稿当作同一份',async()=>{
  const state=legacy();
  for(const after of [
    {...state,ideas:[{id:'a'}]},
    {...state,trash:[]},
    {...state,drafts:[]},
    {...state,trash:[{...recycled,deletedAt:'updated'}]},
  ]) await guardDraftEdits(state,normalizeState(after),offline);
  for(const after of [
    {...state,drafts:[{...original,asset:'new.mp4'}]},
    {...state,drafts:[recycled.item],trash:[]},
    {...state,trash:[{...recycled,id:'changed-slot'}]},
    {...state,trash:[],drafts:[{...original,platform:'douyin'}]},
    {...state,drafts:[],trash:[{...recycled,item:original}]},
  ]) await assert.rejects(guardDraftEdits(state,normalizeState(after),offline),/编号重复/);
});

test('拒绝引入活动稿与回收站或两条回收站记录的重复编号，包含空工作区首写',async()=>{
  const active=normalizeState({drafts:[original]});
  await assert.rejects(guardDraftEdits(active,legacy(),offline),/编号重复/);
  await assert.rejects(guardDraftEdits(normalizeState(),legacy(),offline),/编号重复/);
  await assert.rejects(guardDraftEdits(normalizeState(),normalizeState({trash:[recycled,{...recycled,id:'other'}]}),offline),/编号重复/);
  await guardDraftEdits(active,normalizeState({trash:[{...recycled,item:original}]}),offline);
});

test('非冲突草稿仍受回执和送审限制，封面或标题编辑不依赖无关的队列',async()=>{
  const fresh={id:'fresh',asset:'ready.mp4',platform:'douyin'};
  const current=normalizeState({...legacy(),drafts:[original,fresh]});
  const edit=patch=>normalizeState({...current,drafts:[original,{...fresh,...patch}]});
  await guardDraftEdits(current,edit({title:'说明'}),offline);
  let reads=0;
  const queue={store:{read:async()=>{reads++;return {value:{items:[{sourceDraftId:'fresh'}]}};}}};
  await assert.rejects(guardDraftEdits(current,edit({asset:'changed.mp4'}),queue),/已送审/);
  assert.equal(reads,1);
});
