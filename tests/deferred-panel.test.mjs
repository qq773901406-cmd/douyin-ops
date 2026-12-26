import test from 'node:test';
import assert from 'node:assert/strict';
import { deferredPanel } from '../public/workspace-ui.js';

test('navigation and shortcuts share a single lazily created panel, with no automatic mount',async t=>{
  const load=Promise.withResolvers();
  const panel={render:t.mock.fn(()=>'<main/>'),mount:t.mock.fn(value=>value),unmount:t.mock.fn()};
  const factory=t.mock.fn(()=>load.promise);
  const page=deferredPanel(factory);
  assert.equal(page.current,undefined);
  assert.equal(factory.mock.callCount(),0);
  const tasks=Array.from({length:20},()=>page.load());
  assert.ok(tasks.every(task=>task===tasks[0]));
  page.unmount();
  assert.equal(panel.unmount.mock.callCount(),0);
  load.resolve(panel);
  assert.ok((await Promise.all(tasks)).every(view=>view===panel));
  assert.equal(panel.mount.mock.callCount(),0);
  assert.equal(page.current,panel);
  assert.equal(page.render(),'<main/>');
  assert.equal(page.mount('item'),'item');
  page.unmount();
  assert.equal(panel.mount.mock.callCount(),1);
  assert.equal(panel.unmount.mock.callCount(),1);
  assert.equal(await page.load(),panel);
  assert.equal(factory.mock.callCount(),1);
});

test('failed optional panels do not poison the next visit or retry a user action',async t=>{
  const mount=t.mock.fn(),render=()=>'',view={mount,render};
  let n=0;
  const page=deferredPanel(()=>{
    if (++n===1) throw Error('missing module');
    if (n===2) return {mount};
    if (n===3) return {render};
    return view;
  });
  const other=deferredPanel(()=>view);
  const first=page.load();
  const calls=await Promise.allSettled([first,page.load()]);
  assert.equal(n,1);
  assert.ok(calls.every(c=>c.status==='rejected' && c.reason.message==='missing module'));
  assert.equal(await other.load(),view);
  assert.equal(page.current,undefined);
  await assert.rejects(page.load(),/组件不完整/);
  await assert.rejects(page.load(),/组件不完整/);
  assert.equal(page.current,undefined);
  assert.equal(await page.load(),view);
  assert.equal(n,4);
  assert.equal(mount.mock.callCount(),0);
  page.unmount();
});
