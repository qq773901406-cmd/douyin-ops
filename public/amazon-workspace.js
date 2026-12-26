import { dialog, download, localDay, esc } from './workspace-ui.js';
import { table, metric, openAmazonPortfolio } from './amazon-results.js';
import { openAmazonDemand } from './amazon-demand.js';
import { openAmazonCatalog } from './amazon-catalog.js';
import { exampleInputs, fields, isRate, money, percent, ceilingText, decisionText } from '../shared/amazon-economics.mjs';
import { analyzeAssessment, newAssessment, emptyOffer, parseAssessment, decodeAssessmentFile, sources, relations, maxOffers, maxBytes } from '../shared/amazon-assessment.mjs';
import { assessmentMarkdown, adBound, comparisonText, priceBound } from '../shared/amazon-markdown.mjs';
import { availability, placements, sampleNotice, brandSummary, hasSearchPosition, emptyObservation } from '../shared/amazon-observations.mjs';
import { offerHeader, previewOfferTable, recheckEntries, recheckDraft, recheckTable } from '../shared/amazon-offer-table.mjs';
import {
  adFields, adPlanNote, adReviewNote, adSummary, adRows, adMetrics, adHeaders, adPressureNote, adObservedNote, adTrialNotes, emptyAdvertising
} from '../shared/amazon-advertising.mjs';
import {
  emptyLaunch, launchFields, launchNote, launchBasis, launchSaleNote, launchSummary, launchMetrics, launchHeaders, launchRows, launchDetails
} from '../shared/amazon-launch.mjs';
import {
  emptyAftersales, serviceBasis, serviceFields, serviceScope, serviceCosts, serviceMethod, serviceProjection,
  serviceAllowance, serviceMetrics, serviceRows, serviceSummary
} from '../shared/amazon-aftersales.mjs';
import {
  cny, emptySourcing, sourcingFields, sourcingModes, sourcingMessage, sourcingNote
} from '../shared/amazon-procurement.mjs';
import {
  emptyParcel, parcelBasis, parcelFields, parcelHeaders, parcelRows, parcelDescription, parcelNote, parcelWarning
} from '../shared/amazon-logistics.mjs';
import {
  postageSummary, postageTable, postageBudget, postageNote, postageMethod, postageUrls, postageDateWarning
} from '../shared/amazon-postage.mjs';
import {
  deliveryFields, deliveryHeaders, deliveryMethods, deliveryNote, deliveryRows, deliverySummary, deliveryZones, emptyDelivery
} from '../shared/amazon-delivery.mjs';
import {
  buyerBasis, buyerFields, buyerAssumptions, buyerCaution, buyerHeaders, buyerNote,
  buyerPerformance, buyerRows, buyerStatus, buyerSummary, emptyBuyer,
  buyerPriceHeaders, buyerPriceRows, buyerPriceSummary, buyerPriceNote
} from '../shared/amazon-buyer-value.mjs';
import {
  emptyStorage, storageFields, storageHeaders, storageRows, storageNote, storageMethod, storageSummary, storageBudget,
  monthHeaders, monthRows
} from '../shared/amazon-storage.mjs';
import {
  emptyPlacement, placementFields, placementHeaders, placementRange, placementRows,
  placementMethod, placementNote, placementSummary, placementCompare
} from '../shared/amazon-placement.mjs';

const options = (labels, value) => Object.entries(labels).map(([key, label]) =>
  `<option value="${key}" ${key === value ? 'selected' : ''}>${esc(label)}</option>`).join('');
const field = (key, label, row, { type = 'text', length = 200, hint = '', choices, rows = 0 } = {}) => {
  const name = `data-us-key="${key}"`;
  const value = esc(row[key]);
  let element = '';
  if (choices) element = `<select ${name}>${options(choices, row[key])}</select>`;
  else if (rows) element = `<textarea ${name} rows="${rows}" maxlength="${length}" placeholder="${esc(hint)}">${value}</textarea>`;
  else element = `<input ${name} ${type === 'decimal' ? 'inputmode="decimal" type="text"' : 'type="' + type + '"'} value="${value}" maxlength="${length}" placeholder="${esc(hint)}">`;
  return `<label class="field us-field us-${key}"><span>${label}</span>${element}</label>`;
};
const collect = root => Object.fromEntries([...root.querySelectorAll('[data-us-key]')].map(el => [el.dataset.usKey, el.value]));
const usd = (key, values) => field(key, fields[key] + (isRate(key) ? ' (%)' : ' ($)'), values, { type: 'decimal', length: 24, hint: key === 'landed' ? '可暂留空' : '待填写' });
const button = (action, label, style = 'button button-light') => `<button type="button" class="${style}" data-us-action="${action}">${label}</button>`;

function recheckRows(items, full) {
  return items.map(item => {
    const resume = item.pending != null;
    const label = resume ? '继续填写' : item.logged ? '再核一次' : '新建核价';
    return `<li class="us-recheck-row" data-us-asin="${esc(item.asin)}">
      <div><a href="${esc(item.url)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"
        aria-label="在新标签页打开 Amazon.com 商品 ${esc(item.asin)}">${esc(item.asin)} ↗</a>
        <span>${esc(item.name || '商品名待核实')}</span></div>
      <div><span>${item.logged ? '当日留证 ' + item.logged + ' 条' : '当日未留证'}</span>
        ${button('original', '查看原记录', 'text-link')}</div>
      <button class="button button-light" type="button" data-us-action="recheck"
        aria-label="${label} ${esc(item.asin)}" ${full && !resume ? 'disabled' : ''}>${label}</button>
    </li>`;
  }).join('');
}

function offerCard(row, open = false) {
  return `<details class="us-offer" ${open ? 'open' : ''}>
    <summary><span data-us-summary></span><span data-us-reason></span></summary>
    <div class="us-offer-grid">
      ${field('name', '品牌与型号', row, { hint: '选中的实际型号' })}
      ${field('source', '证据来源', row, { choices: sources })}
      ${field('relation', '与目标规格比较', row, { choices: relations })}
      ${field('price', '税前单价含运费 ($)', row, { type: 'decimal', length: 24, hint: '缺报价请留空' })}
      ${field('asin', '子 ASIN 或商品链接', row, { length: 2048, hint: 'Amazon.com' })}
      ${field('parent', '父 ASIN（如已知）', row, { length: 2048 })}
      ${field('observed', '核价日期', row, { type: 'date' })}
      ${field('url', '证据链接', row, { length: 2048, hint: '网址，已填站内 ASIN 可省略' })}
      ${field('availability', '购买条件', row, { choices: availability })}
      ${field('zip', '美国邮编', row, { length: 12, hint: '五位，保留前导 0' })}
      ${field('round', '采样批次', row, { length: 48, hint: '如 10 AM ET 未登录' })}
      ${field('brand', '品牌', row, { length: 80, hint: '按页面填写' })}
      ${field('evidence', '规格与证据', row, { rows: 2, length: 800, hint: '记录材质、包装数量、配送地区、折扣条件或不一致之处' })}
    </div>
    <details class="us-position" ${hasSearchPosition(row) || row.ratings ? 'open' : ''}>
      <summary>关键词与搜索位置（可选）<span data-us-position-status></span></summary>
      <div class="us-search-grid">
        ${field('keyword', '关键词', row, { length: 160, hint: '保留原词' })}
        ${field('page', '页码', row, { length: 10 })}
        ${field('position', '页内序号', row, { length: 10 })}
        ${field('placement', '结果类型', row, { choices: placements })}
        ${field('ratings', '评分数', row, { length: 12, hint: '非评论数' })}
      </div>
    </details>
    <div class="us-line"><span data-us-ceiling></span>
      <button type="button" data-us-action="back-to-list" class="text-link" hidden>返回核价清单</button>
      ${button('remove', '移除这条报价', 'text-link')}</div>
  </details>`;
}

function adPanel(data) {
  const values = data.advertising || emptyAdvertising();
  const entry = key => field(key, adFields[key], values, {
    type: 'decimal', length: 24, hint: key === 'paidShare' ? '留空先看全付费' : '可留空'
  });
  return `<details class="us-ads" ${data.advertising ? 'open' : ''}>
    <summary>平均点击成本上限与广告复盘 <span data-us-ads-badge></span></summary>
    <div data-us-advertising>
      <p class="us-help">${adPlanNote}</p>
      <div class="us-inputs">${['conversionRate', 'paidShare', 'expectedCpc', 'spendLimit'].map(entry).join('')}</div>
      <div data-us-plan></div>
      <h4>同款投放记录（可选）</h4>
      <p class="us-help">${adReviewNote} 观察区间和归因口径请写入下方的待验证项。</p>
      <div class="us-inputs">${['clicks', 'promotedOrders', 'spend', 'promotedSales', 'haloSales', 'totalSales'].map(entry).join('')}</div>
      <div data-us-ad-review></div>
      <div data-us-ad-trial></div>
    </div>
  </details>`;
}

function buyerPanel(data) {
  const values = data.buyer || emptyBuyer();
  return `<details class="us-buyer" ${data.buyer ? 'open' : ''}>
    <summary>买家能否收回泵的差价 <span data-us-buyer-badge></span></summary>
    <p class="us-help">${esc(buyerNote)} 在备注里注明对照款、工况和测量来源。未知条件留空。</p>
    <div class="us-inputs" data-us-buyer>
      ${Object.entries(buyerFields).map(([key,name])=>field(key,name,values,
        key === 'basis' ? {choices:buyerBasis} : {type:'decimal',length:18,hint:'待填写'})).join('')}
    </div>
    <p class="us-help">SCFM 为每分钟标准立方英尺。对照前统一气量的标准条件。时间差能换成实际节省时才计入人工。气费明确不计时填 0。</p>
    <div data-us-buyer-output></div>
  </details>`;
}

function renderBuyer(find, result) {
  const badge = find('[data-us-buyer-badge]');
  const output = find('[data-us-buyer-output]');
  const caution = result && (result.issue || result.selected?.reached===false || result.selected?.status==='unrecovered');
  badge.textContent = result ? ' · ' + buyerBasis[result.input.basis] + ' · ' + buyerStatus(result.selected) : '';
  badge.classList.toggle('is-warning',!!caution);
  const judgment = result && buyerPriceSummary(result);
  const showPrices = judgment || result?.rows[0]?.feasibility.equalPrice!=null;
  const priceWarning = ['apart','nonpositive','impossible','large'].includes(result?.selected?.feasibility.state);
  output.innerHTML = result ? `
    <p class="us-help">${esc(buyerAssumptions(result))}</p>
    ${table('两款泵单次对照',['单次对照','本款','对照款'],buyerPerformance(result))}
    <p class="${caution ? 'us-feedback':'us-help'}">${esc(buyerSummary(result))}</p>
    ${result.rows.length ? table('可利用时间占比与累计节省',buyerHeaders,buyerRows(result)) : ''}
    <p class="us-help">${esc(buyerCaution)}</p>
    ${showPrices ? `<h4>买家与卖家的两条价格线</h4><p class="us-help">${esc(buyerPriceNote)}</p>
      ${judgment ? `<p class="${priceWarning ? 'us-feedback':'us-help'}">${esc(judgment)}</p>` : ''}
      ${result.rows.length ? table('差价与卖家达标底价',buyerPriceHeaders,buyerPriceRows(result)) : ''}` : ''}` : '';
}

function deliveryPanel(data) {
  const values = data.delivery || emptyDelivery();
  const cost = key => field(key, deliveryFields[key], values, { type:'decimal', length:18, hint:'待填写' });
  return `<details class="us-delivery" ${data.delivery ? 'open' : ''}>
    <summary>按各区件数算自发货成本 <span data-us-delivery-badge></span></summary>
    <p class="us-help">填写同款单件包裹的件数或模拟分布。未填件数的邮区不参与。选「手填分区面单价」可使用自己的报价，不需要填写外箱。</p>
    <div data-us-delivery>
      <div class="us-inputs">
        ${field('postalMethod', deliveryFields.postalMethod, values, { choices:deliveryMethods })}
        ${cost('handling')}${cost('shipCost')}
      </div>
      <div class="us-zone-grid">
        ${deliveryZones.map(n => `<div class="us-zone-pair">
          ${field('zone' + n, deliveryFields['zone' + n], values, { type:'decimal', length:7, hint:'留空不计' })}
          <div data-us-quote hidden>${cost('quote' + n)}</div>
        </div>`).join('')}
      </div>
    </div>
    <p class="us-help">${esc(deliveryNote)}</p>
    <div data-us-delivery-output></div>
  </details>`;
}

function renderDelivery(find, delivery, draft) {
  const quotes = draft.postalMethod === 'quoted' || deliveryZones.some(n => draft['quote' + n].trim());
  const root = find('[data-us-delivery]');
  root.classList.toggle('us-with-quotes', !!quotes);
  for (const node of root.querySelectorAll('[data-us-quote]')) node.hidden = !quotes;
  const badge = find('[data-us-delivery-badge]');
  const warning = delivery && (delivery.atRisk.length || delivery.budgetGap < 0 || delivery.gap < 0 ||
    delivery.issue || delivery.historical || delivery.checkCubic || delivery.skipped.length);
  badge.textContent = delivery?.fixed != null ? ' · 每单 ' + money(delivery.fixed) : delivery ? ' · 待补充' : '';
  badge.classList.toggle('is-warning', Boolean(warning));
  find('[data-us-delivery-output]').innerHTML = delivery ? `
    <p class="${warning ? 'us-feedback' : 'us-help'}">${esc(deliverySummary(delivery))}</p>
    ${delivery.rows.length ? table('按邮区核对实际费用', deliveryHeaders, deliveryRows(delivery)) : ''}` : '';
}

function placementPanel(data) {
  const values = data.placement || emptyPlacement();
  const render = key => field(key, placementFields[key], values, {
    type: 'decimal', length: 20,
    hint: key === 'count' ? '单款件数' : key === 'perBox' ? '优化方案等量装箱'
      : key.endsWith('Fee') ? '留空用费表' : '未知留空'
  });
  return `<details class="us-placement" ${data.placement ? 'open' : ''}>
    <summary>FBA 入库配置费与分仓 <span data-us-placement-badge></span></summary>
    <p class="us-help">上方填单件销售包装。下方金额全按整批美元填，运杂费和配置费分开。确认无该项费用时填 0。每箱件数只用于优化方案的初筛。</p>
    <div data-us-placement>
      <div class="us-inputs">${['count','perBox','optimizedFreight'].map(render).join('')}</div>
      <div class="us-inputs">${['minimalFreight','minimalFee','partialFreight','partialFee'].map(render).join('')}</div>
    </div>
    <div data-us-placement-output></div>
  </details>`;
}

function placementView(result) {
  const summary = `<p class="us-help">${esc(placementSummary(result))}</p>`;
  if (!result?.plans) return summary;
  const columns = result.input ? placementHeaders.length : 2;
  return summary + table('整批入库成本与分仓比较', placementHeaders.slice(0, columns), placementRows(result).map(row => row.slice(0, columns)))
    + (result.input ? `<p class="us-help">${esc(placementCompare)} ${esc(placementMethod)}</p>` : '')
    + `<p class="us-help">${esc(placementNote)}</p>`;
}

function storagePanel(data) {
  const values = data.storage || emptyStorage();
  return `<details class="us-storage" ${data.storage ? 'open' : ''}>
    <summary>FBA 仓储与库龄 <span data-us-storage-badge></span></summary>
    <p class="us-help">先在上方填写包装。下列四项可留空，填齐后按同一批库存不增不减试算。起始日从 2026-10-15 起，最多 730 天。</p>
    <div class="us-inputs" data-us-storage>
      ${Object.entries(storageFields).map(([key, label]) => field(key, label, values, key === 'start'
        ? { type: 'date' } : { type: 'decimal', length: 10, hint: key === 'age' ? '新品从 0 开始' : '填整数' })).join('')}
    </div>
    <div data-us-storage-output></div>
  </details>`;
}

function storageView(result) {
  const summary = `<p class="us-help">${esc(storageSummary(result))}</p>`;
  if (!result?.tiers) return summary;
  const plan = result.plan;
  const budget = plan ? `<p class="${plan.gap < 0 ? 'us-feedback' : 'us-help'}">${esc(storageBudget(plan))}</p>` : '';
  const projection = plan ? table('逐月库龄与在库费用', monthHeaders, monthRows(plan)) : '';
  return summary + budget + (result.input ? `<p class="us-help">${esc(storageMethod)}</p>` : '') + projection
    + `<p class="us-help">${esc(storageNote)}</p>` + table('各库龄单件整月费用', storageHeaders, storageRows(result));
}

function launchPanel(data) {
  const values = data.launch || emptyLaunch();
  return `<details class="us-launch" ${data.launch ? 'open' : ''}>
    <summary>首批试单与资金风险 <span data-us-launch-badge></span></summary>
    <p class="us-help">${launchNote}</p>
    <div class="us-inputs" data-us-launch>
      ${Object.entries(launchFields).map(([key, label]) => field(key, label, values, {
        type: 'decimal', length: 24, hint: key === 'quantity' || key === 'minimumUnits' ? '正整数' : '无此项填 0'
      })).join('')}
      <div class="us-round-budget">
        <span data-us-launch-budget></span>
        ${button('go-to-budget', '填写或调整广告上限', 'text-link')}
      </div>
    </div>
    <p class="us-help">${launchBasis}</p>
    <div data-us-launch-output></div>
  </details>`;
}

function servicePanel(data) {
  const values = data.aftersales || emptyAftersales();
  const group = keys => '<div class="us-inputs">' + keys.map(key => field(key, serviceFields[key], values,
    key === 'basis' ? { choices: serviceBasis } : key === 'month' ? { hint: 'YYYY-MM', length: 16 } :
      { type: 'decimal', length: 24, hint: key === 'orders' ? '正整数' : '待填写' })).join('') + '</div>';
  return `<details class="us-aftersales" ${data.aftersales ? 'open' : ''}>
    <summary>退款、备件与售后损耗 <span data-us-service-badge></span></summary>
    <p class="us-help">${serviceScope}</p>
    <div data-us-aftersales>
      ${group(['basis', 'month', 'orders', 'affected'])}
      ${group(['gross', 'refunds', 'returnCosts', 'replacements'])}
      ${group(['feeCredits', 'reimbursements', 'recovery'])}
    </div>
    <p class="us-help">${serviceCosts}</p>
    <div data-us-service-output></div>
  </details>`;
}

function editor(data, product) {
  const parcel = data.parcel || emptyParcel();
  const sourcing = data.sourcing || emptySourcing();
  const hint = product?.currency && product.currency !== 'USD'
    ? '原记录为 ' + esc(product.currency) + '，请另填美元报价。'
    : product ? '仅带入名称和有效美元售价。采购价与到仓成本口径可能不同。' : '';
  return `<div class="us-tools us-line">
    <p><b>US · USD</b> ${hint}测算独立保存，不会修改商品。导出 JSON 后可继续编辑。</p>
    ${button('compare', '多款对照')}
    ${button('demand', '搜索需求核查')}
    ${button('catalog', '商品建档核查')}
    ${button('import', '导入 JSON')}
    <input type="file" hidden data-us-file accept=".json,application/json">
  </div>
  <div data-us-meta class="us-meta">
    ${field('title', '商品名称', data, { length: 160, hint: '品牌及系列' })}
    ${field('variant', '目标规格与销售单位', data, { length: 300, hint: '材质、型号、接口、每套数量等' })}
    ${field('asOf', '分析日期', data, { type: 'date' })}
  </div>
  <div class="us-line us-heading"><h3>单件成本与定价</h3>${button('example', '填入示例参数', 'text-link')}</div>
  <div data-us-inputs class="us-inputs">${Object.keys(fields).map(k => usd(k, data.inputs)).join('')}</div>
  <p class="us-help">到仓成本含采购、包装、头程、税费与入仓分摊。履约费按单独的一次配送填写。广告费除以总销售额。没有费用请填 0。</p>
  <div class="us-feedback" data-us-error role="alert"></div>
  <div data-us-output role="status" aria-live="polite"></div>
  <details class="us-sourcing" ${sourcing.mode === 'batch' ? 'open' : ''}>
    <summary>人民币出厂价与批次分摊 <span data-us-sourcing-badge></span></summary>
    <div class="us-inputs" data-us-sourcing>
      ${field('mode', '测算采用的到仓成本', sourcing, { choices: sourcingModes })}
      ${Object.entries(sourcingFields).map(([key, label]) => field(key, label, sourcing, {
        type: 'decimal', length: 24, hint: key === 'factoryCny' ? '可先反推出厂价上限' : key === 'units' ? '正整数' : '待填写'
      })).join('')}
    </div>
    <p class="us-help">${sourcingNote}</p>
    <div data-us-procurement></div>
  </details>
  <details class="us-stress"><summary>压力测试与费用明细</summary><div data-us-scenarios></div></details>
  ${adPanel(data)}
  ${launchPanel(data)}
  <details class="us-stress us-parcel"><summary>单件包装与 FBA 配送费试算 <span data-us-parcel-badge></span></summary>
    <div class="us-parcel-inputs" data-us-parcel>
      ${field('basis', '包装依据', parcel, { choices: parcelBasis })}
      ${Object.entries(parcelFields).map(([key, label]) => field(key, label, parcel, { type: 'decimal', length: 20 })).join('')}
    </div>
    <div data-us-rates></div>
  </details>
  <p data-us-fee-warning class="us-feedback"></p>
  <details class="us-postage" ${data.delivery ? 'open' : ''}>
    <summary>美国自发货邮费与固定费余量 <span data-us-postage-badge></span></summary>
    ${deliveryPanel(data)}
    <div data-us-postage-output></div>
  </details>
  ${placementPanel(data)}
  ${storagePanel(data)}
  ${servicePanel(data)}
  ${buyerPanel(data)}
  <div class="us-line us-heading"><h3>竞品报价 <span data-us-count></span></h3>${button('add', '＋ 添加报价')}</div>
  <p class="us-help">只统计当日已核实规格、销售单位和普通购买条件的 Amazon.com 含运价。请填美国邮编和采样批次。同批次保持时段和登录条件一致。按子 ASIN 和已知父体去重。优惠价可补充父体关系，价格单列。同一子体有多个普通价时请先核实。</p>
  <details class="us-recheck" hidden>
    <summary>按 ASIN 逐一核价 <span data-us-check-count></span></summary>
    <p class="us-help">点击编号会在新标签页打开 Amazon.com。新建时只沿用名称和子 ASIN，请核对实际变体。留证需填写当日日期、型号、邮编、批次、购买条件、规格依据和价格，缺货可不填价格。留证数包含非同规格记录。</p>
    <div class="us-line">
      ${button('recheck-tsv', '下载本款核价表 TSV', 'text-link')}
      <span data-us-check-capacity></span>
    </div>
    <ul data-us-check-list></ul>
  </details>
  <details class="us-import-table">
    <summary>从 Excel 批量添加报价</summary>
    <div class="us-line">
      ${button('template', '下载表头 TSV', 'text-link')}
      ${button('choose-sheet', '打开 CSV / TSV')}
      <input type="file" hidden data-us-sheet-file accept=".csv,.tsv,text/csv,text/tab-separated-values">
    </div>
    <p class="us-help">可复制含表头的区域，也可打开 UTF-8 文本。证据来源填「站内」「官网」等，可比程度填「同规格」「相邻」或「参考」。购买条件填「可购」「有条件」或「缺货」。价格用美元，日期用 YYYY-MM-DD，邮编按文本保存。</p>
    <label class="field us-field"><span>粘贴报价表（最多 ${maxOffers} 条，含现有记录）</span>
      <textarea data-us-sheet rows="4" wrap="off" spellcheck="false" placeholder="${esc(offerHeader)}"></textarea>
    </label>
    <div class="us-line">${button('preview', '检查并预览')}${button('discard', '清空待添加内容', 'text-link')}</div>
    <div class="us-feedback" data-us-sheet-error role="alert"></div>
    <div data-us-preview></div>
    <div class="us-add-actions" hidden>${button('append', '确认添加', 'button button-green')}</div>
  </details>
  <p class="us-comparison" data-us-comparison></p>
  <div data-us-groups></div>
  <div data-us-searches></div>
  <div data-us-offers>${data.offers.map(row => offerCard(row)).join('')}</div>
  <div data-us-notes>
    ${field('assumptions', '费用依据与待验证项', data, { rows: 3, length: 4000, hint: '费用有效期、包装尺寸与毛重、关键词表现、售后问题等' })}
  </div>
  <div class="us-footer us-line">
    <span data-us-status role="status"></span>
    ${button('json', '保存 JSON')}
    ${button('markdown', '导出 Markdown', 'button button-green')}
  </div>`;
}


function adPlanView(a) {
  if (!a) return '';
  return `<div class="us-ad-output">
    <p>${esc(adSummary(a))}</p>
    <p class="us-help">计划单均广告费 ${money(a.plannedBudget)} · 保留目标贡献的单均广告承受额 ${money(a.targetBudget)}</p>
    ${a.input.conversionRate != null || a.input.expectedCpc != null
      ? table('按成交来源估算平均点击成本', adHeaders, adRows(a)) + '<p class="us-help">' + adPressureNote + '</p>' : ''}
  </div>`;
}
function adReviewView(review) {
  if (!review) return '';
  return `<div class="us-ad-output">
    <div class="us-metrics">${adMetrics(review).map(([name, value]) => metric(name, value)).join('')}</div>
    ${review.notes.length ? '<p class="us-feedback">' + esc(review.notes.join('')) + '</p>' : ''}
    <p class="us-help">${adObservedNote}</p>
  </div>`;
}

function launchView(model) {
  if (!model) return '';
  return `<div class="us-results${(model.blocked || model.reviewOverrun) ? ' warning' : model.complete ? ' pass' : ''}">
      <div class="us-metrics">${launchMetrics(model).map(([name, value]) => metric(name, value)).join('')}</div>
      <p>${esc(launchSummary(model))}</p>
    </div>
    ${table('首批试单的三项限制', launchHeaders, launchRows(model))}
    <p class="us-launch-detail">${esc(launchDetails(model).join(''))}</p>
    <p class="us-help">${launchSaleNote}</p>`;
}

function renderService(find, analysis, invalid) {
  const badge = find('[data-us-service-badge]');
  const output = find('[data-us-service-output]');
  const model = analysis?.aftersales;
  const budget = analysis && serviceAllowance(analysis.economics.amounts);
  const warning = invalid || ['credit', 'excess'].includes(model?.status) || model?.remaining < 0 || model?.trialGap < 0;
  badge.classList.toggle('is-warning', warning);
  const cap = budget?.maximum == null ? '' : budget.maximum < 0 ? '零损耗仍不达标' : '达标上限 ' + money(budget.maximum);
  const plan = budget?.reserve == null ? '' : '每单预留 ' + money(budget.reserve);
  badge.textContent = invalid ? '请修正输入' : warning ? '需核对损耗' :
    model?.status === 'pending' ? '观察中' : [plan, cap].filter(Boolean).join(' · ');
  output.innerHTML = model ? `<div class="us-results${warning ? ' warning' : ''}">
      <div class="us-metrics">${serviceMetrics(model).map(([label, value]) => metric(label, value)).join('')}</div>
      <p>${esc(serviceSummary(model))}</p>
    </div>
    ${table('售后支出与成本上限', ['指标', '结果'], serviceRows(model))}
    <p class="us-help">${serviceMethod}${serviceProjection}</p>` : '';
}

function priceGroupView(groups) {
  if (!groups?.length) return '';
  return groups.map(g => `<p class="us-group">${groups.length === 1 ? '本次核价 ' : ''}<b>${esc(g.zip)} · ${esc(g.round)}</b> ${groups.length === 1 ? '' : esc(comparisonText(g.comparison))}</p>`).join('');
}
function searchView(groups) {
  if (!groups?.length) return '';
  return `<section class="us-samples">
    <h4>本次记录的搜索位置</h4>
    ${table('按关键词和页码分组', ['关键词与页码', '邮编与批次', '位置数', '自然 / 广告 / 不明', '记录的 ASIN 数', '品牌出现次数', '重复记录 / 冲突位置'],
    groups.map(g => [g.keyword + ' · 第 ' + g.page + ' 页', g.zip + ' · ' + g.round, g.slots,
      [g.organic, g.ad, g.unknown].join(' / '), g.asins, brandSummary(g), g.duplicates + ' / ' + g.conflicts]))}
    <p class="us-help">${sampleNotice}</p></section>`;
}
function previewView({ analysis, lines, offset }, previous) {
  const { rows, comparison, priceGroups, searches } = analysis;
  const touched = rows.slice(0, offset).filter((row, i) => row.reason !== previous.rows[i].reason || row.searchReason !== previous.rows[i].searchReason);
  const incoming = rows.slice(offset);
  const label = '将添加 ' + incoming.length + ' 条，添加后共 ' + rows.length + ' 条。' +
    (touched.length ? '有 ' + touched.length + ' 条原记录的统计处理会改变，已列在下表。' : '');
  const values = [...touched, ...incoming].map(row => {
    const i = rows.indexOf(row);
    return [i < offset ? '原记录 ' + (i + 1) : '表格行 ' + lines[i - offset], row.name || row.asin || '待核实', row.asin || '—',
      money(row.cents), row.reason || '纳入', hasSearchPosition(row) ? row.searchReason || '计入' : '—'];
  });
  return `<p class="us-help" role="status">${label}</p>
    ${table('待添加与受影响的报价', ['行号', '商品', 'ASIN', '单价', '价格统计', '位置统计'], values)}
    <p class="us-help">添加后将得到以下结果。${esc(comparisonText(comparison))}</p>${priceGroupView(priceGroups)}${searchView(searches)}`;
}

function outputs(model, sourcing) {
  const { base } = model;
  const decision = base?.ceiling < 0 || base?.gap < 0 ? 'warning' : base?.gap >= 0 && base?.gap != null ? 'pass' : '';
  return `<div class="us-results ${decision}">
    <div class="us-metrics">
      ${metric('到仓成本上限', ceilingText(base?.ceiling), 'us-main')}
      ${metric('目标最低售价', priceBound(model, 'minimumPrice'))}
      ${metric('每件贡献', money(base?.contribution))}
      ${metric('估算贡献率', percent(base?.margin))}
    </div><p>${sourcing?.mode === 'batch' ? '采用批次分摊 ' + money(sourcing.landed) + '。' : ''}${esc(decisionText(model))}</p>
  </div>`;
}

function procurementView(estimate) {
  if (!estimate) return '';
  return `<div class="us-estimate">
    <div class="us-metrics">
      ${metric('分摊到仓成本', money(estimate.landed))}
      ${metric('基准出厂价上限', cny(estimate.factoryLimitCny))}
      ${metric('组合压力出厂价上限', cny(estimate.stressedLimitCny))}
    </div>
    <p>${esc(sourcingMessage(estimate))}</p>
    <p class="us-help">到仓成本合计向上取到美分，人民币上限向下取到分。负上限表示即使零出厂价也未达标。</p>
  </div>`;
}

function postageView(result) {
  const summary = `<p class="us-help">${esc(postageSummary(result))}</p>`;
  if (!result) return summary;
  const links = Object.entries(postageUrls).map(([label,url]) =>
    `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${esc(label)}</a>`).join(' · ');
  const grid = postageTable(result);
  return `<p class="us-help">${esc(postageNote)}</p>${summary}
    ${result.outsidePeriod ? '<p class="us-feedback">' + esc(postageDateWarning) + '</p>' : ''}
    ${result.rows ? '<p class="us-help">' + esc(postageBudget(result)) + '</p>' +
      table('USPS Ground Advantage 分区费率', grid.headers, grid.rows) + '<p class="us-help">' + esc(postageMethod) + '</p>' : ''}
    <p class="us-help">USPS · ${links}</p>`;
}

function parcelView(result) {
  const description = `<p class="us-help">${esc(parcelDescription(result))}</p>`;
  if (!result?.quotes.length) return description;
  return description + `<div class="us-table" role="region" aria-label="配送费试算" tabindex="0"><table>
    <thead><tr>${parcelHeaders.map(header => `<th scope="col">${header}</th>`).join('')}</tr></thead>
    <tbody>${parcelRows(result).map(row => `<tr><th scope="row">${row[0]}</th>${row.slice(1).map(value => `<td>${esc(value)}</td>`).join('')}</tr>`).join('')}</tbody>
    </table></div><p class="us-help">${parcelNote}</p>`;
}

function scenarios(model) {
  if (!model.base) return '<p class="us-help">补齐费用与售价后显示压力测试。</p>';
  const { base } = model;
  return `<p class="us-help">保本价 ${priceBound(model, 'breakEven')} · 达标广告占比上限 ${adBound(base)} ${base.minFeeApplied ? '· 已触发最低佣金' : ''}</p>
    <div class="us-table" role="region" aria-label="成本压力测试" tabindex="0"><table>
    <thead><tr><th scope="col">情景</th><th scope="col">售价</th><th scope="col">广告占比</th><th scope="col">固定费</th><th scope="col">成本上限</th><th scope="col">达标余量</th></tr></thead>
    <tbody>${model.scenarios.map(row => `<tr><th scope="row">${row.label}</th><td>${money(row.price)}</td><td>${percent(row.adRate)}</td><td>${money(row.fulfillment)}</td><td>${ceilingText(row.ceiling)}</td><td class="${row.gap < 0 ? 'danger-text' : ''}">${money(row.gap)}</td></tr>`).join('')}</tbody>
    </table></div><p class="us-help">达标余量为上限减去已填到仓成本。未列明的经营开支和所得税尚未扣除。</p>`;
}

export function openAmazonAssessment({ product, initial, catalog = '' } = {}) {
  const start = initial ? analyzeAssessment(initial).data : newAssessment(localDay(), product);
  let dirty = false, reading = false, preview = null, checks = [];
  const canClose = () => !reading && (!hasChanges() || confirm('测算或待添加的报价尚未另存。要放弃本次更改吗？'));
  const el = dialog('亚马逊美国站竞争力测算', '<section class="us-lab"></section>', { wide: true, guard: canClose });
  el.classList.add('us-dialog');
  const root = el.querySelector('.us-lab');
  const find = selector => root.querySelector(selector);
  const cards = () => [...root.querySelectorAll('.us-offer')];
  const tell = value => { find('[data-us-status]').textContent = value; };
  const showError = message => { find('[data-us-error]').textContent = message; };
  const sheet = () => find('[data-us-sheet]');
  const hasPending = () => Boolean(sheet()?.value.trim());
  const hasChanges = () => dirty || hasPending();
  function resetPreview(message = '') {
    preview = null;
    find('[data-us-preview]').replaceChildren();
    find('.us-add-actions').hidden = true;
    find('[data-us-sheet-error]').textContent = message;
  }
  function showSheetError(message) {
    resetPreview(message);
    find('.us-import-table').open = true;
    const line = message.match(/第 (\d+) 行/);
    if (line) {
      const parts = sheet().value.split('\n');
      const index = Number(line[1]) - 1;
      if (parts[index] != null) {
        const start = parts.slice(0, index).reduce((sum, text) => sum + text.length + 1, 0);
        sheet().focus({ preventScroll: true });
        sheet().setSelectionRange(start, start + parts[index].length);
      }
    }
    find('[data-us-sheet-error]').scrollIntoView({ block: 'center' });
  }
  function processTable(append) {
    try {
      const current = analyzeAssessment(read());
      const text = sheet().value;
      const result = previewOfferTable(current.data, text);
      const snapshot = JSON.stringify(result.analysis.data);
      if (!append) {
        resetPreview();
        preview = { snapshot, text };
        find('[data-us-preview]').innerHTML = previewView(result, current);
        find('.us-add-actions').hidden = false;
        find('[data-us-preview]').scrollIntoView({ block: 'nearest' });
        return;
      }
      if (!preview || preview.text !== text || preview.snapshot !== snapshot) throw new Error('数据有变化，请重新预览。');
      const entries = result.additions.map(offer => offerCard(offer)).join('');
      find('[data-us-offers]').insertAdjacentHTML('beforeend', entries);
      sheet().value = '';
      resetPreview();
      find('.us-import-table').open = false;
      changed();
      tell('已添加 ' + result.additions.length + ' 条报价，请另存 JSON');
      find('[data-us-comparison]').scrollIntoView({ block: 'center' });
    } catch (error) { showSheetError(error.message); }
  }
  function read() {
    return {
      ...newAssessment(localDay()), ...collect(find('[data-us-meta]')), ...collect(find('[data-us-notes]')),
      inputs: collect(find('[data-us-inputs]')), sourcing: collect(find('[data-us-sourcing]')),
      parcel: collect(find('[data-us-parcel]')), advertising: collect(find('[data-us-advertising]')),
      delivery: collect(find('[data-us-delivery]')),
      buyer: collect(find('[data-us-buyer]')),
      placement: collect(find('[data-us-placement]')), storage: collect(find('[data-us-storage]')),
      launch: collect(find('[data-us-launch]')), aftersales: collect(find('[data-us-aftersales]')), offers: cards().map(collect)
    };
  }
  function markError(error, entries) {
    const area = error.area === 'offers' ? entries[error.offerIndex] :
      ['sourcing', 'parcel', 'delivery', 'buyer', 'placement', 'storage', 'inputs', 'meta', 'advertising', 'launch', 'aftersales'].includes(error.area) ? find('[data-us-' + error.area + ']') : null;
    const invalid = area && [...area.querySelectorAll('[data-us-key]')].find(input => input.dataset.usKey === error.field);
    if (!invalid) return;
    const note = document.createElement('small');
    note.className = 'us-invalid-note';
    note.id = 'us-' + error.area + '-' + error.field + '-error';
    note.textContent = error.message;
    invalid.disabled = false;
    invalid.setAttribute('aria-invalid', 'true');
    invalid.setAttribute('aria-describedby', note.id);
    invalid.after(note);
  }
  function renderChecks(data) {
    checks = data ? recheckEntries(data) : [];
    const panel = find('.us-recheck');
    panel.hidden = !checks.length;
    const list = find('[data-us-check-list]');
    if (!checks.length) { list.replaceChildren(); return; }
    const room = maxOffers - data.offers.length;
    const logged = checks.filter(item => item.logged).length;
    find('[data-us-check-count]').textContent = '当日已留证 ' + logged + ' / ' + checks.length + ' 个编号';
    find('[data-us-check-capacity]').textContent = room
      ? '当前还可添加 ' + room + ' 条报价'
      : '已达 ' + maxOffers + ' 条上限。请另存后按日期拆分。';
    list.innerHTML = recheckRows(checks, !room);
  }
  function refresh() {
    const entries = cards();
    find('.us-invalid-note')?.remove();
    const previous = find('[data-us-key][aria-invalid="true"]');
    previous?.removeAttribute('aria-invalid');
    previous?.removeAttribute('aria-describedby');
    const batch = find('[data-us-sourcing] [data-us-key="mode"]').value === 'batch';
    const manual = find('[data-us-inputs] [data-us-key="landed"]');
    manual.disabled = batch;
    manual.closest('label').querySelector('span').textContent = batch ? '手填到仓成本（未用）' : fields.landed + ' ($)';
    const quantity = find('[data-us-launch] [data-us-key="quantity"]');
    quantity.disabled = batch;
    quantity.closest('label').querySelector('span').textContent = batch ? '手填件数（未用）' : launchFields.quantity;
    find('[data-us-sourcing-badge]').textContent = batch ? '正在使用分摊' : '当前使用手填成本';
    find('[data-us-count]').textContent = entries.length || '';
    find('[data-us-action="add"]').disabled = entries.length >= maxOffers;
    const draft = read();
    let analysis, invalidArea;
    try { analysis = analyzeAssessment(draft); showError(''); }
    catch (error) {
      showError(error.message);
      markError(error, entries);
      invalidArea = error.area || 'unknown';
      // Keep independent calculations visible, but block both exports until
      // the entire original input validates. Never fall back to a stale cost.
      try {
        if (invalidArea === 'offers') analysis = analyzeAssessment({ ...draft, offers: [] });
        if (invalidArea === 'parcel') analysis = analyzeAssessment({ ...draft, parcel: undefined });
        if (invalidArea === 'delivery') analysis = analyzeAssessment({ ...draft, delivery: undefined });
        if (invalidArea === 'buyer') analysis = analyzeAssessment({ ...draft, buyer: undefined });
        if (invalidArea === 'placement') analysis = analyzeAssessment({ ...draft, placement: undefined });
        if (invalidArea === 'storage') analysis = analyzeAssessment({ ...draft, storage: undefined });
        if (invalidArea === 'advertising') analysis = analyzeAssessment({ ...draft, advertising: undefined });
        if (invalidArea === 'launch') analysis = analyzeAssessment({ ...draft, launch: undefined });
        if (invalidArea === 'aftersales') analysis = analyzeAssessment({ ...draft, aftersales: undefined });
        if (invalidArea === 'sourcing') analysis = analyzeAssessment({
          ...draft, sourcing: batch ? { ...emptySourcing(), mode: 'batch' } : undefined
        });
      } catch { /* more than one invalid section */ }
    }
    find('[data-us-output]').innerHTML = analysis ? outputs(analysis.economics, analysis.sourcing) : '';
    find('[data-us-procurement]').innerHTML = invalidArea === 'sourcing' ? '' : procurementView(analysis?.sourcing);
    find('[data-us-scenarios]').innerHTML = analysis ? scenarios(analysis.economics) : '';
    const ads = analysis?.advertising;
    find('[data-us-plan]').innerHTML = adPlanView(ads);
    find('[data-us-ad-review]').innerHTML = adReviewView(ads?.review);
    const trial = ads ? adTrialNotes(ads) : [];
    find('[data-us-ad-trial]').innerHTML = trial.length ? '<p class="' +
      (ads.trial.remaining != null && ads.trial.remaining <= 0 ? 'us-feedback' : 'us-help') + '">' + esc(trial.join('')) + '</p>' : '';
    const cap = ads?.caps[0].ceiling;
    find('[data-us-ads-badge]').textContent = cap == null ? '' : '全付费 CPC 上限 ' + money(cap);
    const launch = analysis?.launch;
    const badge = find('[data-us-launch-badge]');
    badge.textContent = launch?.reviewOverrun ? '广告支出待核对' : launch?.blocked ? '有条件未满足' : launch?.complete ? '售完可达标' : launch ? '待补齐' : '';
    badge.classList.toggle('is-warning', Boolean(launch?.blocked || launch?.reviewOverrun));
    const units = batch && analysis?.data.sourcing?.units;
    find('[data-us-launch-budget]').textContent = (batch ? '分摊件数 ' + (units || '待补充') + ' · ' : '') +
      '广告上限 ' + money(ads?.input.spendLimit);
    find('[data-us-launch-output]').innerHTML = launchView(launch);
    renderService(find, analysis, invalidArea === 'aftersales');
    renderBuyer(find, analysis?.buyer);
    const parcel = analysis?.logistics;
    find('[data-us-parcel-badge]').textContent = parcel ? ' · ' + parcelBasis[parcel.parcel.basis] : '';
    find('[data-us-rates]').innerHTML = analysis && invalidArea !== 'parcel' ? parcelView(parcel) : '';
    find('[data-us-fee-warning]').textContent = parcelWarning(parcel, analysis?.economics.amounts.fulfillment);
    const postage = analysis && invalidArea !== 'parcel' ? analysis.postage : null;
    renderDelivery(find, analysis?.delivery, draft.delivery);
    find('[data-us-postage-badge]').textContent = postage?.label
      ? ' · ' + postage.label + (postage.tier ? ' / ' + (postage.tier / 10).toFixed(2) + ' ft³' : '')
      : postage?.issue ? ' · 待核对' : '';
    find('[data-us-postage-output]').innerHTML = analysis && invalidArea !== 'parcel' ? postageView(postage) : '';
    const validPlacement = analysis && invalidArea !== 'parcel' && invalidArea !== 'placement';
    const placement = validPlacement ? analysis.placement : null;
    const shippingLabel = find('[data-us-placement-badge]');
    shippingLabel.textContent = placement?.plans ? '单点每件 ' + placementRange(placement.plans[0].rate)
      : placement?.issue ? '待核对' : '';
    find('[data-us-placement-output]').innerHTML = validPlacement ? placementView(placement) : '';
    const validStorage = analysis && invalidArea !== 'parcel' && invalidArea !== 'storage';
    const storage = validStorage ? analysis.storage : null;
    const costLabel = find('[data-us-storage-badge]');
    costLabel.textContent = storage?.plan ? '整批 ' + money(storage.plan.total)
      : storage?.issue ? '待核对' : storage?.tiers ? '0–180 天，非旺季每件每月 ' + money(storage.tiers[0].normal) : '';
    costLabel.classList.toggle('is-warning', storage?.plan?.gap < 0);
    find('[data-us-storage-output]').innerHTML = validStorage ? storageView(storage) : '';
    find('[data-us-comparison]').textContent = analysis && invalidArea !== 'offers' ? comparisonText(analysis.comparison) : '请修正输入后重新测算。';
    find('[data-us-groups]').innerHTML = priceGroupView(analysis?.priceGroups);
    find('[data-us-searches]').innerHTML = searchView(analysis?.searches);
    renderChecks(invalidArea ? null : analysis?.data);
    entries.forEach((card, index) => {
      const row = analysis?.rows[index];
      card.querySelector('[data-us-action="back-to-list"]').hidden = !checks.length || !row?.asin;
      const name = row?.name || card.querySelector('[data-us-key="name"]').value || '报价 ' + (index + 1);
      card.querySelector('[data-us-summary]').textContent = name + (row?.asin ? ' · ' + row.asin : '') + (row?.cents ? ' · ' + money(row.cents) : '');
      card.querySelector('[data-us-reason]').textContent = row ? row.reason || '纳入统计' : '待检查';
      card.querySelector('[data-us-position-status]').textContent = row && hasSearchPosition(row) ? row.searchReason || '计入位置' : '';
      card.querySelector('[data-us-ceiling]').textContent = row?.ceiling == null ? '待补齐价格和费用' :
        '按此售价的到仓成本上限为 ' + ceilingText(row.ceiling) + (row.factoryLimitCny == null ? '' : '，出厂价上限为 ' + cny(row.factoryLimitCny));
    });
    return invalidArea ? undefined : analysis;
  }
  function render(data, fromProduct) {
    root.innerHTML = editor(data, fromProduct);
    resetPreview();
    refresh();
    dirty = false;
    tell('仅在本机处理');
  }
  function changed() {
    if (preview) resetPreview('原测算已修改，请重新预览待添加的报价。');
    dirty = true;
    tell('更改尚未另存');
    refresh();
  }
  function showOffer(card, price = false) {
    card.open = true;
    const input = card.querySelector(price ? '[data-us-key="price"]' : '[data-us-key="name"]');
    input.focus({ preventScroll: true });
    input.scrollIntoView({ block: 'center' });
  }
  function addOffer(row, price = false) {
    if (cards().length >= maxOffers) return;
    find('[data-us-offers]').insertAdjacentHTML('beforeend', offerCard(row, true));
    changed();
    showOffer(cards().at(-1), price);
  }
  function beforeUnload(event) { if (hasChanges()) { event.preventDefault(); event.returnValue = ''; } }
  window.addEventListener('beforeunload', beforeUnload);
  el.addEventListener('close', () => window.removeEventListener('beforeunload', beforeUnload), { once: true });
  el.setAttribute('aria-label', '亚马逊美国站竞争力测算');
  const update = event => {
    if (event.isComposing) return;
    if (event.target.matches('[data-us-key]')) changed();
    if (event.target.matches('[data-us-sheet]') && event.type !== 'change') {
      resetPreview();
      tell(hasPending() ? '有报价待预览' : dirty ? '更改尚未另存' : '仅在本机处理');
    }
  };
  root.addEventListener('input', update);
  root.addEventListener('compositionend', update);
  root.addEventListener('change', async event => {
    const asTable = event.target.matches('[data-us-sheet-file]');
    if (!asTable && !event.target.matches('[data-us-file]')) { update(event); return; }
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || reading) return;
    try {
      if (file.size > maxBytes) throw new Error('请选择不超过 512 KB 的文件。');
      reading = true;
      root.inert = true;
      const content = decodeAssessmentFile(await file.arrayBuffer());
      if (asTable) {
        if (!/\.(?:csv|tsv)$/i.test(file.name)) throw new Error('请打开 CSV 或 TSV 文本文件，Excel 可直接复制单元格。');
        if (hasPending() && !confirm('打开文件会替换未添加的表格。确定继续吗？')) return;
        sheet().value = content;
        resetPreview();
        tell('已读取报价表，确认添加后才参与测算');
        processTable(false);
        return;
      }
      const data = analyzeAssessment(parseAssessment(content)).data;
      if (hasChanges() && !confirm('导入会替换本窗口未另存的内容。确定继续吗？')) return;
      render(data);
      tell('已读取本地 JSON');
      el.scrollTop = 0;
    } catch (error) {
      if (asTable) { showSheetError('读取报价表失败。' + error.message); return; }
      showError('导入失败。' + error.message + ' 原测算已保留。');
      find('[data-us-error]').scrollIntoView({ block: 'nearest' });
    } finally { root.inert = false; reading = false; }
  });
  root.addEventListener('click', event => {
    const target = event.target.closest('[data-us-action]');
    if (!target || reading) return;
    const action = target.dataset.usAction;
    if (action === 'catalog') { openAmazonCatalog(catalog); return; }
    if (action === 'import') { find('[data-us-file]').click(); return; }
    if (action === 'go-to-budget') {
      find('.us-ads').open = true;
      const budget = find('[data-us-key="spendLimit"]');
      budget.focus({ preventScroll: true });
      budget.scrollIntoView({ block: 'center' });
      return;
    }
    if (action === 'template') {
      try { download('\uFEFF' + offerHeader + '\r\n', '美国站竞品采样表.tsv', 'text/tab-separated-values;charset=utf-8'); }
      catch (error) { showSheetError('模板下载失败。' + error.message); }
      return;
    }
    if (action === 'choose-sheet') { find('[data-us-sheet-file]').click(); return; }
    if (action === 'preview' || action === 'append') { processTable(action === 'append'); return; }
    if (action === 'discard') {
      if (hasPending() && !confirm('清空尚未添加的表格？已添加的报价会保留。')) return;
      sheet().value = '';
      resetPreview();
      tell(dirty ? '更改尚未另存' : '仅在本机处理');
      return;
    }
    if (action === 'example') {
      const area = find('[data-us-inputs]');
      if (Object.values(collect(area)).some(Boolean) && !confirm('示例会替换试算中的售价和费率，保留已填到仓成本及竞品。确定继续吗？')) return;
      for (const node of area.querySelectorAll('[data-us-key]')) {
        if (node.dataset.usKey !== 'landed') node.value = exampleInputs[node.dataset.usKey];
      }
      const notes = find('[data-us-key="assumptions"]');
      const note = '曾载入示例售价及费用，实际类目、物流和广告费待核实。';
      if (!notes.value.includes(note)) notes.value = [note, notes.value].filter(Boolean).join('\n');
      changed();
      return;
    }
    if (action === 'add') { addOffer(emptyOffer()); return; }
    if (action === 'recheck-tsv') {
      try {
        download('\uFEFF' + recheckTable(read()), '美国站逐款核价.tsv', 'text/tab-separated-values;charset=utf-8');
        tell('已请求下载核价表。仅预填商品链接、站内来源和相邻规格。');
      } catch (error) { tell('核价表下载失败。' + error.message); }
      return;
    }
    if (action === 'original' || action === 'recheck') {
      const id = target.closest('[data-us-asin]')?.dataset.usAsin;
      const item = checks.find(entry => entry.asin === id);
      if (!item) return;
      if (action === 'original') showOffer(cards()[item.original]);
      else if (item.pending != null) showOffer(cards()[item.pending], true);
      else addOffer(recheckDraft(item), true);
      return;
    }
    if (action === 'back-to-list') {
      const index = cards().indexOf(target.closest('.us-offer'));
      const data = refresh()?.data;
      const asin = data?.offers[index]?.asin;
      if (!asin) return;
      find('.us-recheck').open = true;
      const line = [...root.querySelectorAll('[data-us-asin]')].find(row => row.dataset.usAsin === asin);
      const control = line?.querySelector('a') || find('.us-recheck summary');
      control.focus({ preventScroll: true });
      control.scrollIntoView({ block: 'center' });
      return;
    }
    if (action === 'remove') {
      const card = target.closest('.us-offer');
      const row = collect(card);
      const defaults = { ...emptyOffer(), ...emptyObservation() };
      if (Object.entries(defaults).some(([key, init]) => row[key] !== init) && !confirm('移除当前的竞品报价？')) return;
      card.remove(); changed();
      find('[data-us-action="add"]').focus({ preventScroll: true });
      return;
    }
    if (!['json', 'markdown', 'compare', 'demand'].includes(action)) return;
    if (hasPending()) {
      find('.us-import-table').open = true;
      tell('有未添加的报价，请先确认添加或清空待添加内容');
      const control = preview ? find('[data-us-action="append"]') : sheet();
      control.focus({ preventScroll: true });
      control.scrollIntoView({ block: 'center' });
      return;
    }
    const result = refresh();
    if (!result) {
      const invalid = find('[data-us-key][aria-invalid="true"]');
      for (let panel = invalid?.closest('details'); panel; panel = panel.parentElement?.closest('details')) panel.open = true;
      invalid?.focus({ preventScroll: true });
      (invalid || find('[data-us-error]')).scrollIntoView({ block: 'center' });
      tell('请修正输入后再导出');
      return;
    }
    const data = result.data;
    if (action === 'demand') {
      openAmazonDemand(data.offers.some(row => row.asin) ? [data] : []);
      return;
    }
    if (action === 'compare') {
      const hasData = data.title || data.variant || data.offers.length || data.sourcing || data.parcel || data.delivery || data.buyer ||
        data.advertising || data.launch || data.aftersales || data.storage || data.placement || data.assumptions || Object.values(data.inputs).some(Boolean);
      openAmazonPortfolio(hasData ? [data] : []);
      return;
    }
    const name = (data.title || '亚马逊竞争力').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').slice(0, 60) + '-US-' + data.asOf;
    try {
      if (action === 'json') { download(data, name + '.json'); tell('已请求下载 JSON'); }
      else { download(assessmentMarkdown(data), name + '.md', 'text/markdown;charset=utf-8'); tell('已请求下载报告，可另存 JSON 继续编辑'); }
      if (action === 'json') dirty = false;
    } catch (error) { tell('下载失败。' + error.message); }
  });
  render(start, initial ? undefined : product);
  find('[data-us-key="title"]').focus({ preventScroll: true });
  return el;
}
