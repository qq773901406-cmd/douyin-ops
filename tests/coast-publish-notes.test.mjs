import test from 'node:test';
import assert from 'node:assert/strict';
import {coastCopy,coastView,coastEpisode,coastComparison,coastSeries,matchesTitle} from '../server/coast-series.mjs';
import {comparisonCopy} from '../server/coast-side-story.mjs';
import {coastPublishNotes,notesForFile} from '../server/coast-publish-notes.mjs';

function desk(n){
  const growth={account:'test',enabled:true,series:coastSeries,coast:{selected:true,history:[]}};
  const state={runs:[],growth:[growth]};
  for(let i=0;i<n-1;i++){
    const {options}=coastView(state,growth);
    growth.coast.history.push({options,winner:options[1],counts:[2,3]});
  }
  const episode=coastEpisode(coastView(state,growth),'coast');
  const r={account:growth.account,id:'original',episode,status:'accepted'};
  state.runs.push(r);
  return {state,r,view:coastView(state,growth),growth};
}
for(const n of [1,2,3]){
  test('only the current episode can solicit votes, round '+n,()=>{
    const {state,r,view}=desk(n);
    const copy=coastCopy(r.episode),[a,b]=view.options;
    const notes=(patch={})=>coastPublishNotes(state,r,{...copy,...patch});
    assert.ok(notes().comment.includes('A '+a+' / B '+b));
    assert.equal(notes().warning,undefined);
    assert.match(notes({title:'新标题'}).warning,/标题/);
    assert.ok(notes({title:'新标题'}).warning.includes(copy.title));
    assert.equal(notes({title:'新标题'}).comment,undefined);
    for(const line of ['Ａ：'+b,'B 是 '+a,'B\u200b、'+a,'a · '+b]){
      assert.match(notes({caption:copy.caption+'\n'+line}).warning,/顺序/);
      assert.ok(!matchesTitle(copy.title+' '+line,view));
    }
    assert.ok(!matchesTitle(copy.title+'番\u200b外',view));
    assert.equal(notes({caption:copy.caption.replace('A ','Ａ　')}).warning,undefined);
    r.account='other';
    assert.match(notes().warning,/轮次/);
  });
  for(const cut of ['compare','making'])test(cut+' never opens its own poll, round '+n,()=>{
    const {state,view,growth}=desk(n);
    const comparison=coastComparison(view,cut),copy=comparisonCopy(comparison);
    const run={id:'other',account:growth.account,comparison};
    const notes=(patch={})=>coastPublishNotes(state,run,{...copy,...patch});
    assert.match(notes().detail,/先确认正片/);
    assert.equal(notes().comment,undefined);
    growth.coast.poll={runId:'original',workId:'123456',total:0,counts:[0,0]};
    assert.equal(notes().comment,copy.cta);
    assert.match(notes({title:'普通正片'}).warning,/番外/);
    assert.match(notes({caption:copy.caption.replace(copy.cta,'投我')}).warning,/番外/);
    assert.equal(notes({caption:copy.caption+'\nB：'+view.options[0]}).comment,undefined);
    growth.coast.history.push({options:view.options,winner:view.options[0],counts:[4,3]});
    assert.match(notes().warning,/轮次/);
    assert.equal(notes().comment,undefined);
  });
}
test('finale contains a question without a ballot, unrelated videos have no series notes',()=>{
  const {state,r}=desk(4);
  const copy=coastCopy(r.episode),note=coastPublishNotes(state,r,copy);
  assert.match(note.heading,/收官/);
  assert.doesNotMatch(notesForFile(note).join(''),/每人一票|A 或 B/);
  assert.equal(coastPublishNotes(state,{},{title:'落日海岸番外',caption:''}),null);
  assert.deepEqual(notesForFile(null),[]);
});
