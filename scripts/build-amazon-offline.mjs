// Package the same UI and model without a server, network or extra dependency.
// node scripts/build-amazon-offline.mjs output.html [assessment.json ...]
import { readFile, writeFile, stat } from 'node:fs/promises';
import { resolve, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { maxBytes, parseAssessment, decodeAssessmentFile, analyzeAssessment } from '../shared/amazon-assessment.mjs';
import { demandPlan } from '../shared/amazon-demand.mjs';
import { catalogPlan } from '../shared/amazon-catalog.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = path => readFile(resolve(root, path), 'utf8');
const modules = [
  'public/workspace-ui.js', 'shared/amazon-economics.mjs', 'shared/amazon-logistics.mjs', 'shared/amazon-postal-rates.mjs', 'shared/amazon-postage.mjs', 'shared/amazon-delivery.mjs', 'shared/amazon-buyer-value.mjs', 'shared/amazon-storage.mjs', 'shared/amazon-placement.mjs', 'shared/amazon-procurement.mjs', 'shared/amazon-advertising.mjs', 'shared/amazon-launch.mjs', 'shared/amazon-aftersales.mjs', 'shared/amazon-observations.mjs', 'shared/delimited-text.mjs', 'shared/amazon-offer-table.mjs', 'shared/amazon-assessment.mjs',
  'shared/amazon-markdown.mjs', 'shared/amazon-price-history.mjs', 'shared/amazon-portfolio.mjs', 'shared/amazon-query-report.mjs', 'shared/amazon-report-reader.mjs', 'shared/amazon-top-terms.mjs', 'shared/amazon-pricing-report.mjs', 'shared/amazon-demand.mjs', 'public/amazon-results.js',
  'public/amazon-demand.js', 'shared/amazon-catalog.mjs', 'public/amazon-catalog.js', 'public/amazon-workspace.js'
];
const alias = file => 'local/' + file;
function bundleSource(file, source) {
  return source.replace(/from '(\.\.?\/[^']+)'/g, (_, specifier) => {
    const dependency = resolve(root, dirname(file), specifier);
    const candidate = modules.find(entry => resolve(root, entry) === dependency);
    if (!candidate) throw new Error('离线页面缺少依赖 ' + specifier);
    return "from '" + alias(candidate) + "'";
  });
}
async function build(files, plan, catalog) {
  const imports = {};
  for (const file of modules) {
    const source = bundleSource(file, await read(file));
    imports[alias(file)] = 'data:text/javascript;charset=utf-8;base64,' + Buffer.from(source).toString('base64');
  }
  const scenarios = [];
  for (const file of files) {
    const info = await stat(file);
    if (extname(file).toLowerCase() !== '.json' || !info.isFile() || info.size > maxBytes) throw new Error('只接受 512 KB 以内的 JSON 文件。');
    scenarios.push(analyzeAssessment(parseAssessment(decodeAssessmentFile(await readFile(file)))).data);
  }
  const css = (await Promise.all(['public/app.css', 'public/product.css', 'public/amazon-workspace.css'].map(read))).join('\n');
  const serialize = value => JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
  const data = serialize(scenarios);
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'">
<title>亚马逊美国站竞争力测算 · 本地版</title>
<style>
${css}
body { display:block; margin:0; color:#183327; background:#f2f5ee; overflow:auto; }
#offline { max-width:1080px; margin:0 auto; padding:48px 26px 64px; }
#offline h1 { margin:12px 0; font-size:clamp(25px,4.3vw,43px); letter-spacing:-.035em; line-height:1.25; }
#offline p { margin:0; font-size:14px; line-height:1.8; color:#536559; }
#offline .brand { font-size:12px; color:#3e643d; font-weight:700; letter-spacing:.14em; }
#offline .intro { max-width:720px; }
#offline .controls { display:flex; flex-wrap:wrap; gap:10px; margin-top:20px; }
#offline h2 { margin:34px 0 10px; font-size:17px; }
#offline .tiles { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(295px,100%),1fr)); gap:16px; }
#offline .tile { color:inherit; background:white; display:flex; flex-direction:column; gap:9px; padding:22px; text-align:left; border:1px solid #d7e1d3; border-radius:16px; font:inherit; cursor:pointer; box-shadow:0 4px 6px #36542c05; transition:border-color .15s,box-shadow .15s; overflow-wrap:anywhere; }
#offline .tile:focus-visible,#offline .tile:hover { border-color:#749f5a; box-shadow:0 6px 20px #314a2814; }
#offline .tile strong { font-size:17px; line-height:1.4; }
#offline .tile small { color:#516859; font-size:12px; }
#offline .tile>span { font-size:13px; line-height:1.65; color:#5e6f64; }
#offline .tile .price { width:100%; display:flex; justify-content:space-between; align-items:center; padding:14px 0 0; margin-top:auto; border-top:1px solid #ebf0e8; }
#offline .tile b { display:block; color:#234d31; font-size:21px; font-variant-numeric:tabular-nums; }
#offline .tile .link { font-size:12px; color:#34682e; font-weight:700; }
#offline .footnote { font-size:12px; margin-top:24px; }
#offline .warning { color:#903710; margin-top:12px; }
@media(max-width:540px){#offline{padding:32px 16px}}
</style></head><body>
<main id="offline">
<div class="brand">豆蜂 &nbsp; / &nbsp; AMAZON US &nbsp; · &nbsp; 离线版</div>
<h1>亚马逊美国站竞争力测算</h1>
<p class="intro">核对竞品规格，反推每件商品的到仓成本上限。输入供应商报价后，检查降价、广告和履约费上涨对利润的影响。</p>
<div class="controls"><button class="button button-green" data-start-blank>新建测算</button>
<button class="button button-light" data-open-file>打开本地 JSON</button><input hidden type="file" accept=".json,application/json" id="json">
<button class="button button-light" data-compare-all>多款对照</button>
<button class="button button-light" data-open-demand>搜索需求核查</button>
<button class="button button-light" data-open-catalog>商品建档核查</button></div>
<p id="warning" role="alert" class="warning"></p>
<section hidden id="library"><h2>选择一份试算</h2><div class="tiles"></div></section>
<p class="footnote">单件美元计价。文件在本机处理，页面不会联网刷新价格。各项假设可改，重新打开前请另存 JSON。样本数据仅供验证，未核实的成本请留空。</p>
<noscript>请使用支持 JavaScript 的现代浏览器打开此文件。</noscript>
</main>
<script type="importmap">${JSON.stringify({ imports })}</script>
<script type="module">
import { openAmazonAssessment } from 'local/public/amazon-workspace.js';
import { openAmazonPortfolio } from 'local/public/amazon-results.js';
import { openAmazonDemand } from 'local/public/amazon-demand.js';
import { openAmazonCatalog } from 'local/public/amazon-catalog.js';
const catalog = ${serialize(catalog)};
import { analyzeAssessment, parseAssessment, decodeAssessmentFile, maxBytes } from 'local/shared/amazon-assessment.mjs';
import { money, ceilingText } from 'local/shared/amazon-economics.mjs';
import { esc } from 'local/public/workspace-ui.js';
const scenarios = ${data};
const warning = document.querySelector('#warning');
function start(initial) {
  warning.textContent = '';
  try { openAmazonAssessment({ initial, catalog }); }
  catch (error) { warning.textContent = error.message; }
}
document.querySelector('[data-start-blank]').onclick = () => start();
const compare = document.querySelector('[data-compare-all]');
if (scenarios.length >= 2) compare.textContent = '对照全部 ' + scenarios.length + ' 份试算';
compare.onclick = () => {
  warning.textContent = '';
  try { openAmazonPortfolio(scenarios); }
  catch (error) { warning.textContent = error.message; }
};
document.querySelector('[data-open-catalog]').onclick = () => {
  warning.textContent = '';
  try { openAmazonCatalog(catalog); }
  catch (error) { warning.textContent = error.message; }
};
document.querySelector('[data-open-demand]').onclick = () => {
  warning.textContent = '';
  try { openAmazonDemand(scenarios, ${serialize(plan)}); }
  catch (error) { warning.textContent = error.message; }
};
document.querySelector('[data-open-file]').onclick = () => document.querySelector('#json').click();
document.querySelector('#json').onchange = async event => {
  const file = event.target.files[0]; event.target.value = '';
  const main = document.querySelector('#offline');
  if (!file || main.inert) return;
  main.inert = true;
  try {
    if (file.size > maxBytes) throw new Error('请导入 512 KB 以内的分析文件。');
    const data = parseAssessment(decodeAssessmentFile(await file.arrayBuffer()));
    main.inert = false;
    start(data);
  } catch (error) { warning.textContent = error.message; }
  finally { main.inert = false; }
};
for (const scenario of scenarios) {
  const { data, economics, comparison, priceGroups } = analyzeAssessment(scenario);
  const samples = comparison.split ? '按 ' + priceGroups.length + ' 组分别核价' : '同日可比 ' + comparison.count + ' 条';
  const tile = document.createElement('button');
  tile.className = 'tile';
  tile.innerHTML = '<small>' + data.asOf + ' · ' + samples + '</small><strong>' +
    esc(data.title || '未命名商品') + '</strong><span>' + esc(data.variant || '待补规格') +
    '</span><span class="price"><span>试算售价<b>' + money(economics.amounts.price) + '</b></span><span>到仓成本上限<b>' +
    ceilingText(economics.base?.ceiling) + '</b></span></span><span class="link">查看报价与压力测试 →</span>';
  tile.onclick = () => start(data);
  document.querySelector('.tiles').append(tile);
}
document.querySelector('#library').hidden = !scenarios.length;
</script></body></html>`;
}

const [out, ...files] = process.argv.slice(2);
async function readPlan(option, label, parse) {
  const index = files.indexOf(option);
  if (index < 0) return '';
  const [flag, path] = files.splice(index, 2);
  if (files.includes(option) || !path || extname(path).toLowerCase() !== '.tsv') {
    throw new Error(flag + ' 后请指定一份' + label + ' TSV。');
  }
  const info = await stat(path);
  if (!info.isFile() || info.size > maxBytes) throw new Error('请选择 512 KB 以内的' + label + '。');
  return parse(decodeAssessmentFile(await readFile(path)));
}
const plan = await readPlan('--plan', '待查词表', demandPlan);
const catalog = await readPlan('--catalog', '建档计划', catalogPlan);
if (!out || extname(out).toLowerCase() !== '.html' || files.length > 30) {
  throw new Error('用法为 node scripts/build-amazon-offline.mjs 输出.html [--plan 待查词.tsv] [--catalog 建档.tsv] [最多 30 份测算.json]');
}
const html = await build(files, plan, catalog);
await writeFile(out, html, { flag: 'wx' });
console.log('已生成单文件离线测算页，内含 ' + files.length + ' 份试算。');
