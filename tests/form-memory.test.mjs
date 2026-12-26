import test from 'node:test';
import assert from 'node:assert/strict';
import { draftKey, formChanges, readChanges, createFormMemory } from '../public/form-memory.js';

const id='ideas-form', account='我的工作区', target='';
const scope={account,id,target};
const raw = changes => JSON.stringify({version:2, ...scope, changes});

test('workspaces, forms and linked posts cannot collide even with punctuation in names',()=>{
  const names=['A','A.B','A.","B','A.','', 'A:工作区','["稿件"]'];
  const all=names.flatMap(a=>names.flatMap(b=>names.map(c=>draftKey(a,b,c))));
  assert.equal(new Set(all).size, all.length);
});

test('remember only edits, rebase defaults, surface both versions when both changed',()=>{
  const changes=formChanges({tone:'自然',duration:'15秒',cta:'可选',flag:true},
    {tone:'轻松',duration:'15秒',cta:'',flag:false,account:'额外'});
  assert.deepEqual(changes,{tone:{from:'自然',to:'轻松'},cta:{from:'可选',to:''},flag:{from:true,to:false}});
  const restored=readChanges(raw(changes),scope,{tone:'自然',duration:'30秒',cta:'提醒',flag:false});
  assert.deepEqual([...restored.restored],[['tone','轻松']]);
  assert.deepEqual([...restored.conflicts],[['cta','']]);
});

test('unknown controls, malformed values and mismatched records are never injected',()=>{
  const base={tone:'自然'}, body=raw({tone:{from:'自然',to:'下一步'}});
  for(const changed of [{account:'其他人'},{target:'其他内容'},{id:'settings-form'}])
    assert.equal(readChanges(body,{...scope,...changed},base),null);
  for(const edits of [null,[],{tone:1},{tone:{from:'',to:1}},{token:{from:'',to:''}},{constructor:{from:'',to:'x'}}])
    assert.equal(readChanges(raw(edits), scope,base),null);
});

function fixture(t,{blocked=false}={}) {
  const original = Object.getOwnPropertyDescriptors(globalThis);
  const form={id,elements:[{name:'tone',type:'text',value:'原始'},{name:'secret',type:'password',value:'隐私'},
    {name:'image',type:'file',value:'未保存的图片'},{name:'extra',type:'hidden',value:'隐藏字段'},
    {name:'operator',type:'text',value:'只读',readOnly:true}],querySelectorAll:()=>[]};
  let state={account},events={},notices=[];
  const storage = Object.assign(Object.create({
    getItem(key){if (blocked) throw new Error();return this[key]??null;},
    setItem(key,value){if (blocked) throw new Error();this[key]=value;},
    removeItem(key){delete this[key];}
  }),{ other:'keep' });
  for(const [name,value] of Object.entries({document:{addEventListener(type,handle){events[type]=handle;},querySelectorAll:()=>[form]},sessionStorage:storage})){
    Object.defineProperty(globalThis, name,{value,configurable:true});
    t.after(()=>{ if (original[name]) Object.defineProperty(globalThis,name,original[name]); else delete globalThis[name]; });
  }
  const memory=createFormMemory(()=>state,msg=>notices.push(msg));
  memory.restore();
  return {form,memory,storage,state,notices,edit(value){form.elements[0].value=value;events.input({target:{closest:()=>form}});}};
}

test('switching account cannot capture or clear the other account, and never stores private controls',t=>{
  const {form,memory,storage,state,edit}=fixture(t);
  const first=draftKey(account,id), second=draftKey('B',id);
  storage[second]='已有输入';
  edit('新内容');
  assert.deepEqual(JSON.parse(storage[first]).changes,{tone:{from:'原始',to:'新内容'}});
  state.persona='后台更新';
  assert.equal(memory.current(form),false);
  delete state.persona;
  assert.equal(memory.current(form),true);
  state.account='B';edit('意外编辑');
  assert.equal(memory.current(form),false);
  assert.equal(storage[second],'已有输入');
  assert.equal(JSON.parse(storage[first]).changes.tone.to,'新内容');
  memory.clear(form);
  assert.equal(storage[first],undefined);
  assert.equal(storage[second],'已有输入');
  storage[draftKey('B','metrics-form','123')]='待录入';
  storage[draftKey('B.','metrics-form','123')]='其他工作区';
  memory.reset('B');
  assert.equal(storage[second],undefined);
  assert.equal(storage[draftKey('B','metrics-form','123')],undefined);
  assert.equal(storage[draftKey('B.','metrics-form','123')],'其他工作区');
  assert.equal(storage.other,'keep');
});

test('blocked browser storage degrades to an in-page copy and a single warning',t=>{
  const {edit,notices}=fixture(t,{blocked:true}); edit('内容'); edit('新内容');
  assert.equal(notices.length,1);
});
