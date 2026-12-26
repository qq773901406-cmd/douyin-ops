import { createHash } from 'node:crypto';
import { isBskId, partialReply } from './bsk-status.mjs';

// Inspect local observations only. Even a single enabled-looking entry can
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

// Target control issues a new action observation ID even when the page tree
// has its own capture ID. Bind distinct IDs only for a complete fresh capture
// whose serialized tree matches the digest supplied by BrowserSkill.
function matchesCapture(record, tree) {
  const origin = record.observation_origin;
  const digest = origin?.payload_sha256;
  if (digest !== undefined && (typeof digest !== 'string' ||
      createHash('sha256').update(JSON.stringify(tree)).digest('hex') !== digest)) return false;
  if (record.observation_id === undefined || record.observation_id === tree.observation_id) return true;
  return record.control_policy === 'target' && record.history_complete === true &&
    origin?.kind === 'capture' && digest !== undefined && origin.capture_context_id === record.context_id;
}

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
        record.observation_id !== undefined && !isBskId(record.observation_id) ||
        origin?.kind === 'capture' && origin.capture_context_id !== record.context_id) return incomplete();
    if (record.kind === 'unchanged' || origin?.kind === 'reused' || record.cache_reuse)
      return failure('cached', '这份观察复用了上次页面树。请用新采集的完整观察核对当前控件。');
    if (!['baseline', 'full'].includes(record.kind) || !matchesCapture(record, tree)) return incomplete();
  }
  return { tree, session: sessions[0] };
}

const modelName = /^(?:即梦 )?Seedance\s*2\.0 Fast$/i;
const modelCombo = /^combobox "模型(?: \[has-submenu\])?"\s*=\s*"(?:即梦 )?Seedance\s*2\.0 Fast"(?: \[has-submenu\])?$/i;
function matchesModelRead(read, snapshot, session, ref) {
  if (!object(read) || unavailable(read) || read.truncated !== false || read.scope !== 'current_dom' ||
      read.error || read.ok === false || read.cache_reuse || read.kind === 'unchanged' ||
      !isBskId(read.frame_id) || typeof read.captured_at !== 'string' || !Number.isFinite(Date.parse(read.captured_at)) ||
      read.session_id !== undefined && read.session_id !== session ||
      snapshot.frame_id !== undefined && read.frame_id !== snapshot.frame_id ||
      snapshot.page_url !== undefined && read.page_url !== snapshot.page_url ||
      read.tab_id !== snapshot.tab_id || typeof read.page_url !== 'string' || read.page_url !== read.frame_url ||
      !/^https:\/\/jimeng\.jianying\.com\/ai-tool\/(?:generate|home)(?:[?#]|$)/.test(read.page_url) ||
      !Array.isArray(read.items) || read.items.length !== 1) return false;
  const item = read.items[0];
  return item?.ref === '@' + ref && !item.error && !partialReply(item) && Array.isArray(item.redacted) && !item.redacted.length &&
    typeof item.values?.text === 'string' && modelName.test(item.values.text.trim());
}

function parse(record, modelRead) {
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
    const parentRef = parents.at(-1)?.ref;
    parents.push({ depth, blocked, ref });
    if (!blocked && (/^(?:dialog|alertdialog|menu|menuitem|listbox|option)(?:\s|$)/i.test(description) ||
        /\[(?:aria-)?expanded(?:=true)?\]/i.test(description)))
      return failure('overlay', '观察中有展开的菜单或对话框，请先确认遮挡并重新观察。');
    if (area.test(line)) {
      editor = { depth, blocked };
      regions.push(editor);
    } else if (editor && (ref || /^(button|textbox|combobox)(?:\s|$)/.test(description))) {
      controls.push({ ref, description, blocked, parentRef, level:depth - editor.depth });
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
  const models = matches(/^(?:combobox|button) "模型(?: |")/);
  const model = models[0];
  const separateModel = model?.description === 'button "模型"';
  const checkRead = separateModel || modelRead !== undefined;
  if (models.length !== 1 || !model.ref || model.blocked ||
      !separateModel && !modelCombo.test(model.description) ||
      checkRead && !matchesModelRead(modelRead, snapshot, session, model.ref))
    return failure('settings', '无法确认唯一的模型设置。若模型仅显示为按钮，请提供本次同一标签、同一控件的完整只读记录。');
  const settings = [
    [/^textbox "提示词"(?:\s|$)/],
    [/^combobox "创作类型(?: |")/, /^combobox "创作类型(?: \[has-submenu\])?"\s*=\s*"视频生成"(?: \[has-submenu\])?$/],
    [/^combobox "首尾帧(?: |")/, /^combobox "首尾帧(?: \[has-submenu\])?"\s*=\s*"首尾帧"(?: \[has-submenu\])?$/],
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
  const prices = matches(/^button (?:\[[^\]]+\] )*"\d+(?:\.\d+)?"(?:\s|$)/);
  // The price wrapper and its direct child can expose the same accessible
  // name. Two siblings, conflicting values or a hidden child are ambiguous.
  const nestedPrice = prices.length === 2 && prices[1].parentRef === prices[0].ref &&
    prices[0].description === prices[1].description && /^button "\d+" \[ctx: 生成\]$/.test(prices[0].description);
  if ((prices.length !== 1 && !nestedPrice) || prices.some(price => price.blocked || !price.ref || !/^button "\d+"/.test(price.description)))
    return failure('quote', '本轮显示的报价控件不唯一或不可用，请核实赠送积分及实际费用。');
  return { tab: snapshot.tab_id, session, separateModel, nestedPrice, modelPage: modelRead?.page_url,
    modelFrame: modelRead?.frame_id, modelTime: modelRead && Date.parse(modelRead.captured_at),
    layout: controls.map(({ ref, description, level }) => [ref, level, description.split(' [ctx:')[0]]),
    autoRatio: matches(/^button "自动匹配 720P"/i).length === 1,
    geometryGap: lines.some(line => /^@warning .*geometry incomplete/i.test(line)) };
}

// A hit test is supporting evidence only. A focused button can be behind a
// foreground overlay or in a background document, even with non-zero bounds.
function checkBounds(record, current) {
  const value = record?.value, viewport = value?.viewport;
  if (!object(record) || unavailable(record) || record.ok !== true || record.tab_id !== current.tab ||
      record.session_id !== undefined && record.session_id !== current.session ||
      !object(value) || unavailable(value) || !Array.isArray(value.buttons) ||
      !value.buttons.every(item => object(item) && typeof item.shown === 'boolean') ||
      !Array.isArray(viewport) || viewport.length !== 2 || !viewport.every(x => Number.isFinite(x) && x > 0))
    return [failure('bounds', '视口记录缺失、格式不完整或与当前页面不符，请重新观察。')];
  const findings = [];
  if (value.visible !== 'visible')
    findings.push(failure('background', '记录无法确认标签页在前台可见，请在可见窗口重新核对。'));
  const shown = value.buttons.filter(item => item.shown);
  const entry = shown[0];
  if (shown.length !== 1 || entry.disabled !== false || entry.visibility !== 'visible' ||
      entry.display === 'none' || entry.pointer === 'none' || !(Number(entry.opacity) > 0) ||
      ![entry.x, entry.y, entry.w, entry.h].every(Number.isFinite) || entry.w <= 0 || entry.h <= 0 ||
      entry.x < 0 || entry.y < 0 || entry.x+entry.w > viewport[0] || entry.y+entry.h > viewport[1]) {
    findings.push(failure('bounds', '视口内没有唯一、完整显示且可用的生成按钮。'));
  } else if (entry.hitTarget !== true ||
      entry.stack !== undefined && !['self', 'child'].includes(entry.stack?.[0]?.[2])) {
    findings.push(failure('occluded', '命中测试未落在生成按钮或其子元素上。即使聚焦成功也应先核实遮挡和重绘。'));
  }
  return findings;
}

export function inspectComposer(snapshot, previous, { modelRead, previousModelRead, bounds } = {}) {
  const result = { readOnly: true, live: false, visibilityVerified: false, findings: [] };
  const current = parse(snapshot, modelRead);
  if (current.code) return { ...result, status:'blocked', findings:[current] };
  if (previous !== undefined) {
    const prior = parse(previous, previousModelRead);
    if (prior.code || !current.session || current.tab !== prior.tab || current.session !== prior.session ||
        prior.modelPage !== current.modelPage || prior.modelFrame !== current.modelFrame ||
        prior.modelTime > current.modelTime || JSON.stringify(current.layout) !== JSON.stringify(prior.layout)) {
      result.findings.push(failure('changed', '前后观察的标签、生成区域或控件引用不一致，原引用已不能用于本轮操作。'));
    }
  }
  if (bounds !== undefined) result.findings.push(...checkBounds(bounds, current));
  result.status = result.findings.length ? 'blocked' : 'needs-visual-check';
  if (current.separateModel) result.findings.push(failure('model', '模型名称来自另存的控件记录，请核对当前工作区、采集时间、可见模型与首帧。'));
  if (current.nestedPrice) result.findings.push(failure('nested-price', '报价包含同值的父子控件，请核对画面中只有一笔实际报价，并检查赠送积分明细。'));
  if (current.autoRatio) result.findings.push(failure('ratio', '显示自动匹配，请在画幅菜单核对实际选中 9:16 和 720P，收起后重新观察。'));
  if (current.geometryGap) result.findings.push(failure('geometry', '页面报告部分元素缺少坐标，无法从该警告判断具体受影响的元素。'));
  result.findings.push(failure('viewport', '请用普通视口截图核对生成箭头和遮挡，单元素截图可能引发滚动。还需核实首帧、完整提示词、任务、意图和赠送积分。'));
  return result;
}
