import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { inspectComposer } from '../lib/jimeng-composer.mjs';

const tree = [
  'region "历史"',
  '  @e1 button "生成"',
  '  @e2 button "重新生成"',
  '  StaticText "private previous prompt"',
  'region "生成"',
  '  @e3 button "移除 · 参考内容"',
  '  @e4 button "尾帧"',
  '  @e5 textbox "提示词" [default] placeholder="private editor text"',
  '  @e6 combobox "创作类型 [has-submenu]" ="视频生成"',
  '  @e7 combobox "模型 [has-submenu]" ="即梦 Seedance 2.0 Fast"',
  '  @e8 combobox "首尾帧 [has-submenu]" ="首尾帧"',
  '  @e9 button "9:16 720P"',
  '  @e10 button "5s"',
  '  @e11 button "25" [ctx: private text]',
  '  @e12 button "生成"',
  '@e13 button "客服中心"'
].join('\n');
const snapshot = (text = tree) => ({ text, truncated: false, tab_id: 12345678,
  ref_count: [...text.matchAll(/^ *@e\d+ /gm)].length, observation_origin: { session_id:'private-session' } });
const codes = result => result.findings.map(issue => issue.code);

test('只检查生成区域，输出不包含可执行引用、标识、余额或编辑器文字', () => {
  const result = inspectComposer(snapshot(), snapshot());
  assert.equal(result.status, 'needs-visual-check');
  assert.equal(result.readOnly, true);
  assert.equal(result.live, false);
  assert.equal(result.visibilityVerified, false);
  assert.deepEqual(codes(result), ['viewport']);
  assert.doesNotMatch(JSON.stringify(result), /@e|private|12345678|25/);
});

test('自动画幅与不完整坐标是两个独立提示，不推断具体按钮可见或被遮挡', () => {
  const src = tree.replace('9:16', '自动匹配') + '\n@warning geometry incomplete: page content';
  const result = inspectComposer(snapshot(src));
  assert.equal(result.status, 'needs-visual-check');
  assert.deepEqual(codes(result), ['ratio','geometry','viewport']);
});

test('页面切换、重绘和报价更新均不能沿用旧观察', () => {
  for (const previous of [snapshot(tree.replace('@e12', '@e43')), snapshot(tree.replace('"25"', '"24"')),
    {...snapshot(),tab_id:123456}, {...snapshot(),observation_origin:{session_id:'other'}}, {...snapshot(), truncated:true}]) {
    const result = inspectComposer(snapshot(), previous);
    assert.equal(result.status,'blocked');
    assert.ok(codes(result).includes('changed'));
  }
});

test('旧卡片、禁用控件、折叠副本、菜单和缺失配置都不会通过', () => {
  for (const [from, to, reason] of [
    ['@e12 button "生成"', '@e12 button "重新生成"', 'ambiguous'],
    ['@e12 button "生成"', '@e12 button "生成" [disabled]', 'disabled'],
    ['@e12 button "生成"', '@e12 button "生成" [aria-hidden=true]', 'disabled'],
    ['@e12 button "生成"', '@e12 button "生成"\n  @e28 button "生成" [hidden]', 'ambiguous'],
    ['@e12 button "生成"', '@e12 button "生成"\n  @e28 button "40"', 'quote'],
    ['region "生成"', 'region "生成"\nregion "生成"', 'editor'],
    ['@e12', '@e1', 'duplicate-reference'],
    ['即梦 Seedance 2.0 Fast','即梦 Seedance 2.0 mini','settings'],
    ['视频生成','图片生成','settings'],
    ['5s','10s','settings'],
    ['9:16 720P','16:9 720P','settings'],
    ['9:16 720P','9:16 1080P','settings'],
    ['"25"', '"VIP"', 'quote'],
    ['textbox "提示词"', 'textbox "搜索"', 'settings'],
  ]) {
    const result = inspectComposer(snapshot(tree.replace(from,to)));
    assert.equal(result.status, 'blocked', to);
    assert.deepEqual(codes(result), [reason], to);
  }
});

function envelope() {
  return { kind: 'baseline', tab_id:12345678, context_id:'private-context',
    history_complete:true, settle:{outcome:'synchronized'}, activity:[], control_policy:'strict',
    state:{mode:'ready',editing:false}, observation_origin:{kind:'capture',session_id:'private-session',capture_context_id:'private-context'},
    observation:{...snapshot(),observation_id:'private-observation'} };
}

test('保存的完整同步必须核对外层人工活动、会话、标签、观察和协作状态', () => {
  const current = envelope();
  assert.equal(inspectComposer(current).status,'needs-visual-check');
  assert.equal(inspectComposer({...current, control_policy:'target', observation_id:'private-observation'}).status,'needs-visual-check');
  for (const fields of [
    { activity:[{event:'private-action'}] }, { activity:null }, { state:{mode:'manual_hold'} }, { stopped:true },
    { reason:'user_aborted' }, { tab_id:1 }, { session_id:'another' }, { context_id:'another' },
    { history_complete:false }, { settle:{outcome:'timeout'} }, { observation_id:'another' },
    { observation_origin:{} }, { control_policy:'target' }, { control_policy:'unrecognized' },
    { text:tree }, { kind:'delta' }, { kind:'unchanged' }, { cache_reuse:true },
    { observation:{...current.observation,tab_id:9} }, { observation:{...current.observation,partial:true} },
    { observation:{...current.observation,session_id:'different'} }, { observation:null }
  ]) {
    const result=inspectComposer({...current,...fields});
    assert.equal(result.status,'blocked',Object.keys(fields).join(','));
    assert.doesNotMatch(JSON.stringify(result), /private|another|12345678|@e\d/);
  }
  assert.match(inspectComposer({...current, activity:[{}]}).findings[0].message, /人工操作/);
  assert.deepEqual(codes(inspectComposer({...current, kind:'unchanged'})), ['cached']);
  assert.equal(inspectComposer(snapshot(),current).status,'needs-visual-check');
  const anonymous={...snapshot(),observation_origin:undefined};
  assert.equal(inspectComposer(anonymous,anonymous).status,'blocked');
});

test('重复设置、祖先禁用、额外帧、遮挡层和无引用的按钮均阻止误选', () => {
  const check = (text, code) => {
    const result = inspectComposer(snapshot(text));
    assert.equal(result.status,'blocked');
    assert.deepEqual(codes(result),[code]);
  };
  for (const alternative of ['combobox "模型" ="VIP"', 'combobox "创作类型" ="图片生成"',
    'combobox "首尾帧" ="全能参考"', 'button "10s"', 'button "1:1 1080P"'])
    check(tree.replace('  @e10','  @e88 '+alternative+'\n  @e10'),'settings');
  for (const overlay of ['menu','dialog','alertdialog','listbox','menuitem','option','combobox "画幅" [expanded]'])
    check(tree+'\n@e14 '+overlay,'overlay');
  check(tree.replace('@e12 button "生成"', 'button "生成"'),'ambiguous');
  check(tree.replace('  @e12','  group [aria-hidden="true"]\n    @e12'),'disabled');
  check(tree.replace('  @e12','  button "生成"\n  @e12'),'ambiguous');
  check(tree.replace('region "生成"','region "生成" [inert]'),'editor');
  check(tree.replace('button "尾帧"', 'button "移除 · 参考内容"'),'frames');
  check(tree.replace('button "移除 · 参考内容"', 'button "首帧"'),'frames');
  assert.equal(inspectComposer(snapshot(),snapshot(tree.replace('  @e12','    @e12'))).status,'blocked');
});

test('命令行复核本地整份观察，参数歧义、会话变化和无效文件不能静默回退', async t => {
  const base = resolve('.codex_tmp');
  await mkdir(base,{recursive:true});
  const dir = await mkdtemp(join(base,'composer-'));
  assert.equal(dirname(dir),base);
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:5}));
  const path = join(dir,'current.json'), old = join(dir,'previous.json');
  await writeFile(path,'\uFEFF'+JSON.stringify(envelope()));
  await writeFile(old,JSON.stringify({...envelope(),activity:[{}]}));
  const cli = (...args) => spawnSync(process.execPath,['scripts/jimeng-status.mjs',...args],{encoding:'utf8',timeout:15000,windowsHide:true});
  const ok = cli('--composer',path);
  assert.equal(ok.status,0,ok.stderr);
  assert.equal(JSON.parse(ok.stdout).status,'needs-visual-check');
  assert.doesNotMatch(ok.stdout,/private|12345678|@e\d/);
  const changed = cli('--composer',path,'--previous',old);
  assert.equal(changed.status,2);
  assert.equal(JSON.parse(changed.stdout).status,'blocked');
  for (const args of [['--composer'],['--previous',path],['--composer',path,'--previous='],
    ['--composer',path,'--composer',path],['--runtime',dir,'--composer',path],['--composer',join(dir,'missing.json')]]) {
    const reject=cli(...args);
    assert.equal(reject.status,2);
    assert.equal(reject.stdout.trim(),'');
    assert.doesNotMatch(reject.stderr,/private|12345678|\.codex_tmp/);
  }
});

test('拒绝增量、截断、协作暂停和含人工活动的观察', () => {
  for (const fields of [{kind:'delta'}, {truncated:true}, {complete:false}, {partial:true}, {ref_count:99},
    {tab_id:'12345678'}, {stopped:true}, {ready:false}, {activity:[{}]}, {state:{mode:'user_aborted'}},
    {state:{mode:'ready',editing:true}}, {text:' '}, {text:' '.repeat(2000001)}]) {
    const result = inspectComposer({...snapshot(),...fields});
    assert.equal(result.status,'blocked');
    assert.deepEqual(codes(result),['incomplete']);
  }
});
