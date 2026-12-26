import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { moveToTrash } from '../workbuddy/connector/lib/workspace-actions.mjs';
import { compareWorkspaces, matchesWorkspace, reconcileSave } from '../public/workspace-reconcile.js';

const create=()=>normalizeState({account:'本机',
  drafts:[{id:'cat',pubTitle:'猫咪',asset:'cat.mp4',format:'视频',platform:'douyin'}],
  ideas:[{id:'x',title:'抱头'},{id:'y',title:'歪头'}],
  metrics:[{id:'m',draftId:'cat',plays:0}],
  records:[{id:'r',metricId:'m',title:'记录'}],
});
const together=(one,two)=>{
  const base=create(), local=create(), remote=create();
  one(local);two(remote);
  const before=structuredClone([base,local,remote]);
  const result=compareWorkspaces(base,local,remote);
  assert.deepEqual([base,local,remote],before);
  return result;
};
test('工作区回读忽略属性排列和省略的值，保留数组次序、状态、账号和手动证据',()=>{
  const local=create(), remote=create();
  remote.metrics[0]={plays:0,id:'m',draftId:'cat'};
  local.unknown=undefined;
  assert.equal(matchesWorkspace(local,remote),true);
  for(const act of [s=>s.account='另一个账号',s=>s.ideas.reverse(),s=>s.drafts[0].platformWorkId='123',
    s=>s.drafts[0].extra=true,s=>s.drafts[0].priorPublishedMark={},s=>s.records.push(s.records[0]),s=>delete s.metrics]) {
    const bad=create();act(bad);
    assert.equal(matchesWorkspace(local,bad),false);
  }
  assert.equal(matchesWorkspace(local,null),false);
  assert.equal(matchesWorkspace(null,remote),false);
});
test('旧响应丢失只在整份内容匹配后接纳服务端版本，其余状态不冒充成功',()=>{
  const latest=create(), attempt=create();latest.pillars='后续编辑';
  const check=(state,version='changed')=>reconcileSave({latest,attempt,revision:'a',remote:{state,revision:version}});
  assert.equal(check(latest),'saved');
  assert.equal(check(attempt),'previous-saved');
  assert.equal(check(normalizeState({}),'a'),'unchanged');
  assert.equal(check(normalizeState({})),'conflict');
  assert.equal(check(null,'missing'),'conflict');
  assert.throws(()=>check(latest,'missing'),/核对/);
  assert.throws(()=>check(null),/核对/);
  assert.throws(()=>check(latest,''),/核对/);
});
test('两边修改不同记录时合并，保留两侧添加顺序和最新发布回执，重叠的相同内容只收一份',()=>{
  const {merged,issue,changes}=together(s=>{
    s.ideas[1].title='吐舌'; s.ideas.push({id:'a'},{id:'b'});s.persona='短片';s.audience='萌宠';
  },s=>{
    s.ideas[0].title='伸爪';s.ideas.push({id:'c'},{id:'d'});s.pillars='轻松';s.audience='萌宠';
    s.drafts[0].platformWorkId='123';s.drafts[0].previousSubmission={status:'已提交'};
  });
  assert.equal(issue,'');
  assert.deepEqual(merged.ideas.map(row=>row.id),['x','y','c','d','a','b']);
  assert.deepEqual(merged.ideas.slice(0,2).map(row=>row.title),['伸爪','吐舌']);
  assert.equal(merged.persona,'短片'); assert.equal(merged.pillars,'轻松');
  assert.equal(merged.audience,'萌宠'); assert.equal(merged.drafts[0].platformWorkId,'123');
  assert.equal(merged.drafts[0].previousSubmission.status,'已提交');
  assert.equal(changes.length,9);
});
test('同条冲突、回收或跨账号不能合并，不给账号以外的内容做差异预览',()=>{
  const setTitle=s=>s.drafts[0].pubTitle='新标题';
  for (const change of [s=>s.drafts[0].caption='改正文',s=>s.drafts[0].platformWorkId='123',s=>moveToTrash(s,'drafts','cat')]) {
    const {merged,changes}=together(setTitle,change);
    assert.equal(merged,null); assert.equal(changes.find(c=>c.id==='cat').side,'both');
  }
  for(const change of [s=>s.account='其他',s=>s.account='']) {
    const {merged,changes}=together(setTitle,change);
    assert.equal(merged,null); assert.deepEqual(changes,[]);
  }
  const local=create(), remote=create();setTitle(local);
  assert.equal(compareWorkspaces(null,local,remote).merged,null);
  assert.equal(compareWorkspaces(local,local,null).merged,null);
  const {merged}=together(s=>s.pillars='本地',s=>moveToTrash(s,'drafts','cat'));
  assert.equal(merged.drafts.length,0);assert.equal(merged.trash[0].item.id,'cat');
});
test('交叉引用、同一视频的两份草稿和新增的回收操作不做猜测',()=>{
  const row={id:'new',asset:'new.mp4',format:'视频',platform:'douyin',localVideo:{sha256:'a'.repeat(64)}};
  for(const [a,b] of [
    [s=>s.drafts[0].caption='已改',s=>s.metrics[0].plays=1],
    [s=>s.metrics[0].plays=2,s=>s.records[0].title='更新复盘'],
    [s=>s.drafts.push({...row,id:'one'}),s=>s.drafts.push({...row,id:'two',asset:'renamed.mp4'})],
    [s=>moveToTrash(s,'ideas','y'),s=>s.persona='新口吻'],
    [s=>s.ideas.reverse(),s=>s.pillars='新方向'],
    [s=>s.drafts[0].status='已发布',s=>s.pillars='新方向'],
    [s=>s.records[0].account='其他',s=>s.pillars='新方向'],
  ]) assert.equal(together(a,b).merged,null);
  const valid=together(s=>s.drafts.push({...row,id:'a'}),s=>s.drafts.push({...row,id:'b',platform:'bilibili'}));
  assert.equal(valid.merged.drafts.length,3);
});
