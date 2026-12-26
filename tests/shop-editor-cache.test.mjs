import test from 'node:test';
import assert from 'node:assert/strict';
import { parseShopEditor, shopCacheStore, shopEditorKey, shopEditorRecord } from '../public/shop-editor-cache.js';
import { newProduct } from '../workbuddy/connector/lib/shop-products.mjs';

const values = { ...newProduct(), title:'  旅行杯  ', price:'-1', supplierUrl:'http', currency:'CNY',
  privateNotes:'不属于编辑器', id:'不应继承的编号', cards:[{ name:'内部参考', path:'path.png', usage:'research' }] };
const input = { id:null,baseline:'null',values };

test('商品暂存仅保留编辑内容，未填完的价格与链接可以恢复，其他工作区不载入',()=>{
  const raw=shopEditorRecord('甲',input);
  assert.equal(parseShopEditor(raw,'乙'),null);
  const draft=parseShopEditor(raw,'甲');
  assert.deepEqual([draft.id,draft.values.title,draft.values.price,draft.values.supplierUrl],[null,values.title,'-1','http']);
  assert.equal(draft.values.id,undefined);
  assert.equal(draft.values.privateNotes,undefined);
  assert.deepEqual(draft.values.cards,values.cards);
  for (const invalid of [{version:3},{baseline:'{}'},{id:'商品1'},{values:[]},{values:{supplierUrl:[]}},
    {values:{cards:[null]}},{values:{images:[{name:'空目录',path:''}]}},{values:{status:'无效标记'}}])
    assert.equal(parseShopEditor(JSON.stringify({...JSON.parse(raw),...invalid}),'甲'),null);
});

test('既有商品必须匹配原编辑版本，账号与旧缓存隔离，清理只匹配选中项',t=>{
  const storage = new Map([['doufeng.shop-editor.v1','旧版信息']]);
  const original=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{
    getItem:k=>storage.get(k)??null, setItem:(k,v)=>storage.set(k,v), removeItem:k=>storage.delete(k)
  }});
  t.after(()=>{if(original)Object.defineProperty(globalThis,'sessionStorage',original);else delete globalThis.sessionStorage;});
  const data=shopCacheStore(), edit={...input,id:'一号',baseline:JSON.stringify({id:'一号'})};
  data.store('账号A',edit);
  assert.equal(data.read('账号A').cache.id,'一号');
  assert.equal(data.read('账号A').legacy,true);
  assert.equal(data.read('账号B').cache,null);
  storage.set(shopEditorKey('账号B'),'不完整');
  assert.equal(data.read('账号B').invalid,true);
  assert.equal(data.backup('账号B',true),'旧版信息');
  assert.equal(data.backup('账号B',false),'不完整');
  data.clear('账号A');
  assert.deepEqual(data.read('账号A'),{cache:null,invalid:false,legacy:true});
  assert.equal(data.read('账号B').invalid,true);
  data.clear('账号B',true);
  assert.equal(data.read('账号B').legacy,false);
  assert.equal(data.read('账号B').invalid,true);
});
