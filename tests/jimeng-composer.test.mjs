import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

const nested = '  @e11 button "25" [ctx: 生成]\n    @e14 button "25" [ctx: 生成]';
const compactTree = tree
  .replace('combobox "模型 [has-submenu]" ="即梦 Seedance 2.0 Fast"', 'button "模型"')
  .replaceAll(/ \[has-submenu\]" ="([^"]+)"/g, '" ="$1" [has-submenu]')
  .replace('  @e11 button "25" [ctx: private text]', nested);
function capture(text = compactTree) {
  const record = { ...envelope(), control_policy:'target', observation_id:'private-action' };
  record.observation = { ...snapshot(text), observation_id:'private-tree' };
  record.observation_origin.payload_sha256 = createHash('sha256').update(JSON.stringify(record.observation)).digest('hex');
  return record;
}
function modelEvidence(model = '即梦 Seedance 2.0 Fast', ref = '@e7') {
  const url = 'https://jimeng.jianying.com/ai-tool/generate?workspace=private';
  return { tab_id:12345678, page_url:url, frame_url:url, truncated:false, scope:'current_dom',
    frame_id:'private-frame', captured_at:'2026-04-08T13:15:16.501Z',
    items:[{ ref, values:{text:model}, redacted:[] }] };
}

test('目标控制的操作编号与采集编号可以不同，但必须有完整历史和本次页面树的摘要', () => {
  const valid = capture(tree);
  assert.equal(inspectComposer(valid).status, 'needs-visual-check');
  for (const change of [{ control_policy:'strict' }, { history_complete:undefined },
    { observation_origin:{...valid.observation_origin, payload_sha256:undefined} },
    { observation_origin:{...valid.observation_origin, kind:'reused'} },
    { observation_origin:{...valid.observation_origin, capture_context_id:'other'} },
    { observation:{...valid.observation, observation_id:'changed'} },
    { observation:{...valid.observation, text:tree.replace('"25"','"27"')} }]) {
    assert.equal(inspectComposer({...valid,...change}).status, 'blocked');
  }
});

test('模型按钮需要单独的当前标签同一控件记录，同值父子报价仅进入可视复核', () => {
  const modelRead=modelEvidence();
  const check=(read,text=compactTree)=>inspectComposer(capture(text),undefined,{modelRead:read});
  const result=check(modelRead);
  assert.equal(result.status,'needs-visual-check');
  assert.deepEqual(codes(result),['model','nested-price','viewport']);
  assert.equal(result.visibilityVerified,false);
  assert.doesNotMatch(JSON.stringify(result),/private|12345678|@e|25|workspace/);
  for (const bad of [undefined, null, modelEvidence('Seedance 2.0 mini'), modelEvidence('Seedance 2.0 Fast','@e6'),
    {...modelRead,tab_id:3}, {...modelRead,scope:'cached'}, {...modelRead,items:[]}, {...modelRead,frame_url:'about:blank'},
    {...modelRead,session_id:'other'}, {...modelRead,frame_id:''}, {...modelRead,captured_at:'invalid'},
    {...modelRead,error:'private error'}, {...modelRead,cache_reuse:true}, {...modelRead,kind:'unchanged'},
    {...modelRead,items:[{...modelRead.items[0],truncated:true}]},
    {...modelRead,items:[{...modelRead.items[0],error:'private error'}]},
    {...modelRead,truncated:true}, {...modelRead,items:[...modelRead.items,...modelRead.items]},
    {...modelRead,items:[{...modelRead.items[0],redacted:['text']}]}]) assert.equal(check(bad).status,'blocked');
  assert.equal(check(modelEvidence('Seedance 2.0 mini'),tree).status,'blocked');
  for (const field of ['frame_id','page_url']) {
    const record = {...snapshot(compactTree), [field]:'other'};
    assert.equal(inspectComposer(record,undefined,{modelRead}).status,'blocked');
  }
  for (const bad of [compactTree.replace('    @e14','  @e14'), compactTree.replace('@e14 button "25"','@e14 button "35"'),
    compactTree.replace('@e14 button "25"','@e14 button "25.5"'), compactTree.replace('@e14 button','@e14 button [hidden]'),
    compactTree.replace('@e14 button "25"','@e14 button "25" [hidden]'),
    compactTree.replace('    @e14', '    group\n      @e14'), compactTree.replace('    @e14', '    @e17 button "25"\n    @e14'),
    compactTree.replace('  @e7','  @e15 combobox "模型" ="VIP"\n  @e7')]) assert.equal(check(modelRead,bad).status,'blocked');
});

test('前后两份生成区观察须独立核对模型和工作区', () => {
  const modelRead = modelEvidence(), previousModelRead=modelEvidence();
  const inspect = () => inspectComposer(capture(),capture(),{modelRead,previousModelRead});
  assert.equal(inspect().status,'needs-visual-check');
  assert.equal(inspectComposer(capture(),capture(),{modelRead}).status,'blocked');
  for (const changed of [{frame_id:'other-frame'},{captured_at:'2026-04-08T13:15:17.001Z'}]) {
    const previous = {...previousModelRead,...changed};
    assert.equal(inspectComposer(capture(),capture(),{modelRead,previousModelRead:previous}).status,'blocked');
  }
  previousModelRead.frame_url=previousModelRead.page_url+='-other';
  assert.equal(inspect().status,'blocked');
});

function deviceBounds(change = {}) {
  const button = { shown:true, disabled:false, visibility:'visible', display:'flex', pointer:'auto',
    opacity:'1', x:350, y:300, w:32, h:32, focused:true, hitTarget:true,
    stack:[['svg',null,'child','auto'],['BUTTON','生成','self','auto']], ...change };
  return {ok:true,tab_id:12345678,value:{visible:'visible', viewport:[420,640], buttons:[{shown:false},button]}};
}

test('生成按钮即使已聚焦也可能在后台、视口外或被浮层覆盖', () => {
  const check = bounds => inspectComposer(snapshot(),undefined,{bounds});
  const ok=check(deviceBounds());
  assert.equal(ok.status,'needs-visual-check');
  assert.equal(ok.visibilityVerified,false);
  const behind=deviceBounds({hitTarget:false,stack:[['PRIVATE-OVERLAY',null,'other','auto']]});
  behind.value.visible='hidden';
  const hidden=check(behind);
  assert.equal(hidden.status,'blocked');
  assert.deepEqual(codes(hidden),['background','occluded','viewport']);
  assert.doesNotMatch(JSON.stringify(hidden),/PRIVATE|12345678|@e\d|350|300/);
  const conflict=deviceBounds();
  conflict.value.buttons[0]={...conflict.value.buttons[1]};
  for (const invalid of [null, {}, {...deviceBounds(),ok:false}, {...deviceBounds(),tab_id:987}, conflict,
    {...deviceBounds(),session_id:'another'}, {...deviceBounds(),truncated:true},
    deviceBounds({hitTarget:false}), deviceBounds({stack:[['DIV',null,'other']]}),
    deviceBounds({h:0}), deviceBounds({y:620}), deviceBounds({disabled:true}),
    deviceBounds({opacity:'0'}), deviceBounds({pointer:'none'}), deviceBounds({shown:false})]) {
    assert.equal(check(invalid).status,'blocked');
  }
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
  const compact = join(dir,'compact.json'), model = join(dir,'model.json'), before = join(dir,'previous-model.json');
  await writeFile(compact,JSON.stringify(capture()));
  await writeFile(model,JSON.stringify(modelEvidence()));
  await writeFile(before,JSON.stringify({...modelEvidence(),captured_at:'2026-04-08T13:15:11.002Z'}));
  const pair = ['--composer',compact,'--model-read',model,'--previous',compact];
  assert.equal(cli('--composer',compact).status,2);
  assert.equal(cli(...pair).status,2);
  const checked = cli(...pair,'--previous-model-read',before);
  assert.equal(checked.status,0,checked.stderr);
  assert.equal(JSON.parse(checked.stdout).status,'needs-visual-check');
  assert.doesNotMatch(checked.stdout,/private|12345678|@e\d|workspace|captured_at|2026-/);
  const bounds = join(dir,'bounds.json');
  await writeFile(bounds,JSON.stringify(deviceBounds({hitTarget:false})));
  const obstructed = cli('--composer',compact,'--model-read',model,'--bounds',bounds);
  assert.equal(obstructed.status,2);
  assert.ok(codes(JSON.parse(obstructed.stdout)).includes('occluded'));
  for (const args of [['--composer'],['--previous',path],['--composer',path,'--previous='],
    ['--bounds',bounds],['--composer',path,'--bounds',bounds,'--bounds',bounds],
    ['--model-read',model],['--composer',compact,'--previous-model-read',before],
    ['--composer',compact,'--model-read',model,'--model-read',model],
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
