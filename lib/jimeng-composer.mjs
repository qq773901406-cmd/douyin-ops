import { isBskId, partialReply } from './bsk-status.mjs';

// Inspect the accessible tree only. Even a single enabled-looking entry can
// have no screen bounds. Never output executable references or page content.
const refLine = /^(\s*)@(e\d+)\s+(.+)$/;
const button = /^button "生成"(?:\s.*)?$/;
const area = /^( *)(?:@e\d+ )?region "生成"(?:\s.*)?$/;
const flags = /\[(?:disabled|hidden|inert|aria-disabled|aria-hidden)(?:\s*=\s*"?true"?)?\]/i;
const failure = (code, message) => ({ code, message });

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unavailable = value => partialReply(value) || value.stopped || value.ready === false ||
  value.reason === 'user_aborted' || value.kind === 'delta' || value.history_complete === false ||
  value.activity !== undefined && (!Array.isArray(value.activity) || value.activity.length) ||
  value.state !== undefined && (!object(value.state) || value.state.mode !== 'ready' || value.state.editing);
const incomplete = () => failure('incomplete', '观察不完整或页面处于人工操作状态，请保留现场并重新核实。');

// A full cooperate --save-full file has a control envelope around the tree.
// Never discard a user hold or a tab change by reading only its inner tree.
function savedTree(record) {
  if (Array.isArray(record?.activity) && record.activity.length)
    return failure('incomplete', '这份观察记录了人工操作。请先核实页面上的任务和积分变化，再重新观察。');
  if (!object(record) || unavailable(record)) return incomplete();
  const wrapped = Object.hasOwn(record, 'observation');
  const tree = wrapped ? record.observation : record;
  if (!object(tree) || unavailable(tree) || typeof tree.text !== 'string' || !tree.text.trim() ||
      tree.text.length > 2_000_000 || !Number.isSafeInteger(tree.tab_id) || tree.tab_id < 0 ||
      tree.truncated !== false) return incomplete();
  const sessions = [record.session_id, record.observation_origin?.session_id,
    tree.session_id, tree.observation_origin?.session_id].filter(id => id !== undefined);
  if (sessions.some(id => !isBskId(id) || id !== sessions[0])) return incomplete();
  if (wrapped) {
    const origin = record.observation_origin;
    if (record.text !== undefined || record.state?.mode !== 'ready' || !Array.isArray(record.activity) ||
        record.tab_id !== tree.tab_id || !isBskId(record.context_id) || !isBskId(tree.observation_id) || !isBskId(origin?.session_id) ||
        record.settle && record.settle.outcome !== 'synchronized' ||
        record.control_policy !== undefined && !['strict', 'target'].includes(record.control_policy) ||
        record.control_policy === 'target' && !isBskId(record.observation_id) ||
        record.observation_id !== undefined && (!isBskId(record.observation_id) || record.observation_id !== tree.observation_id) ||
        origin?.kind === 'capture' && origin.capture_context_id !== record.context_id) return incomplete();
    if (record.kind === 'unchanged' || origin?.kind === 'reused' || record.cache_reuse)
      return failure('cached', '这份观察复用了上次页面树。请用新采集的完整观察核对当前控件。');
    if (!['baseline', 'full'].includes(record.kind)) return incomplete();
  }
  return { tree, session: sessions[0] };
}

function parse(record) {
  const saved = savedTree(record);
  if (saved.code) return saved;
  const { tree:snapshot, session } = saved;
  const lines = snapshot.text.split(/\r?\n/);
  const refs = new Set(), regions = [], controls = [], parents = [];
  let editor = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    if (line.includes('\t')) return failure('format', '无法确认页面树的层级。');
    const hit = refLine.exec(line), ref = hit?.[2], depth = line.search(/\S/);
    if (ref && refs.has(ref)) return failure('duplicate-reference', '同一个引用对应多个元素，请重新观察。');
    if (ref) refs.add(ref);
    const description = hit?.[3] || line.trim();
    while (parents.length && parents.at(-1).depth >= depth) parents.pop();
    if (editor && depth <= editor.depth) editor = null;
    const blocked = !!parents.at(-1)?.blocked || flags.test(description);
    parents.push({ depth, blocked });
    if (!blocked && (/^(?:dialog|alertdialog|menu|menuitem|listbox|option)(?:\s|$)/i.test(description) ||
        /\[(?:aria-)?expanded(?:=true)?\]/i.test(description)))
      return failure('overlay', '观察中有展开的菜单或对话框，请先确认遮挡并重新观察。');
    if (area.test(line)) {
      editor = { depth, blocked };
      regions.push(editor);
    } else if (editor && (ref || /^(button|textbox|combobox)(?:\s|$)/.test(description))) {
      controls.push({ ref, description, blocked, level:depth - editor.depth });
    }
  }
  if (!refs.size || snapshot.ref_count !== refs.size) return incomplete();
  if (regions.length !== 1 || regions[0].blocked)
    return failure('editor', '当前观察中没有唯一可用的生成区域，不能从历史卡片选取按钮。');
  const matches = pattern => controls.filter(row => pattern.test(row.description));
  const targets = matches(button);
  if (targets.length !== 1 || !targets[0].ref)
    return failure('ambiguous', '生成区域中缺少独立的生成按钮，或存在同名副本。请检查当前布局。');
  if (targets[0].blocked)
    return failure('disabled', '本次观察中的生成按钮已禁用或隐藏。');

  // Match the field before checking the chosen value. Looking for only the
  // desired value would overlook another copy set to a different model.
  const settings = [
    [/^textbox "提示词"(?:\s|$)/],
    [/^combobox "创作类型(?: |")/, /^combobox "创作类型(?: \[has-submenu\])?"\s*=\s*"视频生成"$/],
    [/^combobox "模型(?: |")/, /^combobox "模型(?: \[has-submenu\])?"\s*=\s*"(?:即梦 )?Seedance\s*2\.0 Fast"$/i],
    [/^combobox "首尾帧(?: |")/, /^combobox "首尾帧(?: \[has-submenu\])?"\s*=\s*"首尾帧"$/],
    [/^button "\d+(?:\.\d+)?\s*(?:s|秒)"/i, /^button "5(?:s|秒)"(?:\s|$)/i],
    [/^button "(?:\d+:\d+|自动匹配)\s+\d+[pk]"/i, /^button "(?:9:16|自动匹配) 720P"(?:\s|$)/i]
  ];
  for (const [field, expected = field] of settings) {
    const found = matches(field);
    if (found.length !== 1 || !found[0].ref || found[0].blocked || !expected.test(found[0].description))
      return failure('settings', '无法确认唯一的提示词框、视频模式、模型、首尾帧、5 秒时长或 720P 设置。');
  }
  for (const field of [/^button "移除 · 参考内容"/, /^button "尾帧"/]) {
    const found = matches(field);
    if (found.length !== 1 || !found[0].ref || found[0].blocked)
      return failure('frames', '未找到单独的参考图控件与尾帧空位。请先核对首帧，避免带入旧图或额外尾帧。');
  }
  const prices = matches(/^button "\d+"(?:\s|$)/);
  if (prices.length !== 1 || prices[0].blocked || !prices[0].ref)
    return failure('quote', '本轮显示的报价控件不唯一或不可用，请核实赠送积分及实际费用。');
  return { tab: snapshot.tab_id, session,
    layout: controls.map(({ ref, description, level }) => [ref, level, description.split(' [ctx:')[0]]),
    autoRatio: matches(/^button "自动匹配 720P"/i).length === 1,
    geometryGap: lines.some(line => /^@warning .*geometry incomplete/i.test(line)) };
}

export function inspectComposer(snapshot, previous) {
  const result = { readOnly: true, live: false, visibilityVerified: false, findings: [] };
  const current = parse(snapshot);
  if (current.code) return { ...result, status:'blocked', findings:[current] };
  if (previous !== undefined) {
    const prior = parse(previous);
    if (prior.code || !current.session || current.tab !== prior.tab || current.session !== prior.session ||
        JSON.stringify(current.layout) !== JSON.stringify(prior.layout)) {
      result.findings.push(failure('changed', '前后观察的标签、生成区域或控件引用不一致，原引用已不能用于本轮操作。'));
    }
  }
  if (current.autoRatio) result.findings.push(failure('ratio', '显示自动匹配，请在画幅菜单核对实际选中 9:16 和 720P，收起后重新观察。'));
  if (current.geometryGap) result.findings.push(failure('geometry', '页面报告部分元素缺少坐标，无法从该警告判断具体受影响的元素。'));
  result.status = result.findings.some(issue => issue.code === 'changed') ? 'blocked' : 'needs-visual-check';
  result.findings.push(failure('viewport', '请用普通视口截图核对生成箭头和遮挡，单元素截图可能引发滚动。还需核实首帧、完整提示词、任务、意图和赠送积分。'));
  return result;
}
