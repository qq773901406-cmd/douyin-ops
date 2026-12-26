import { existsSync, createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { extname } from 'node:path';

// The portable archive carries the same modules as the workbench. Keep a
// single source of truth in a checkout, without requiring npm or a service.
const base = existsSync(new URL('lib/amazon-assessment.mjs', import.meta.url))
  ? new URL('lib/', import.meta.url) : new URL('../../../../../shared/', import.meta.url);
const { parseAssessment, analyzeAssessment, newAssessment, decodeAssessmentFile, maxBytes } = await import(new URL('amazon-assessment.mjs', base));
const { offerHeader, previewOfferTable, recheckTable, recheckIdsTable } = await import(new URL('amazon-offer-table.mjs', base));
const { assessmentMarkdown } = await import(new URL('amazon-markdown.mjs', base));
const { analyzeCatalog, catalogHeader, catalogMarkdown } = await import(new URL('amazon-catalog.mjs', base));
const { analyzeDemandTable, demandHeader, demandMarkdown, topTermsScope, pricingScope } = await import(new URL('amazon-demand.mjs', base));
const { readTopTerms } = await import(new URL('amazon-top-terms.mjs', base));
const { parsePricingReport, pricingRequest, decodePricingFile, maxPricingBytes } = await import(new URL('amazon-pricing-report.mjs', base));
const { maxReportBytes } = await import(new URL('amazon-report-reader.mjs', base));
const { parseQueryReport, maxQueryBytes, decodeQueryReportFile } = await import(new URL('amazon-query-report.mjs', base));
const { emptyDelivery } = await import(new URL('amazon-delivery.mjs', base));
const { emptyBuyer } = await import(new URL('amazon-buyer-value.mjs', base));
const { emptyParcel } = await import(new URL('amazon-logistics.mjs', base));
const { emptySourcing } = await import(new URL('amazon-procurement.mjs', base));
const { emptyAdvertising } = await import(new URL('amazon-advertising.mjs', base));
const { emptyLaunch } = await import(new URL('amazon-launch.mjs', base));
const { emptyAftersales } = await import(new URL('amazon-aftersales.mjs', base));
const { compareAssessments, portfolioMarkdown, maxComparisons } = await import(new URL('amazon-portfolio.mjs', base));
const help = [
  '在技能目录运行以下命令。输出文件需使用新名称，省略文件名时结果写到标准输出。',
  'node scripts/evaluate.mjs --template [input.json]',
  'node scripts/evaluate.mjs --offers-template [offers.tsv]',
  'node scripts/evaluate.mjs --recheck input.json [recheck.tsv]',
  'node scripts/evaluate.mjs --demand-template [demand.tsv]',
  'node scripts/evaluate.mjs --catalog-template [catalog.tsv]',
  'node scripts/evaluate.mjs --catalog catalog.tsv [catalog.md]',
  'node scripts/evaluate.mjs --demand demand.tsv [a.json b.json ...] [demand.md]',
  'node scripts/evaluate.mjs --demand-recheck demand.tsv a.json [b.json ...] [--batch=N] [new.tsv]',
  'node scripts/evaluate.mjs --sqp report.json [brand.md]',
  'node scripts/evaluate.mjs --pricing-request request.json a.json [b.json ...] [--batch=N]',
  'node scripts/evaluate.mjs --pricing response.json [a.json b.json ...] [prices.md]',
  'node scripts/evaluate.mjs --pricing-recheck response.json a.json [b.json ...] [--batch=N] [new.tsv]',
  'node scripts/evaluate.mjs --top-terms report.json[.gz] [demand.tsv] [a.json b.json ...] [terms.md]',
  'node scripts/evaluate.mjs --top-recheck report.json[.gz] [demand.tsv] a.json [b.json ...] [--batch=N] [new.tsv]',
  'node scripts/evaluate.mjs --preview input.json offers.tsv',
  'node scripts/evaluate.mjs --append input.json offers.tsv updated.json',
  'node scripts/evaluate.mjs --summary input.json',
  'node scripts/evaluate.mjs --compare a.json b.json [...其他测算.json] [comparison.md]',
  'node scripts/evaluate.mjs input.json [calculation.md]'
].join('\n') + '\n';

async function output(value, path, extension) {
  if (!path) { process.stdout.write(value); return; }
  if (extname(path).toLowerCase() !== extension) throw new Error('输出文件的扩展名应为 ' + extension);
  await writeFile(path, value, { flag: 'wx' });
}

async function readInput(file, extensions) {
  if (!file || !extensions.includes(extname(file).toLowerCase())) throw new Error(help);
  const info = await stat(file);
  if (!info.isFile() || info.size > maxBytes) throw new Error('请输入 512 KB 以内的文件。');
  return decodeAssessmentFile(await readFile(file));
}

async function readCandidates(paths) {
  if (paths.length > maxComparisons) throw new Error('最多对照 ' + maxComparisons + ' 份测算。');
  const candidates = [];
  for (const path of paths) {
    try { candidates.push(parseAssessment(await readInput(path, ['.json']))); }
    catch (error) { throw new Error('读取第 ' + (candidates.length + 1) + ' 份对照测算失败。' + error.message); }
  }
  return candidates;
}

function takeBatch(paths) {
  const index = paths.findIndex(p => p.startsWith('--batch'));
  if (index === -1) return undefined;
  const [flag] = paths.splice(index, 1);
  if (!/^--batch=[1-9]\d*$/.test(flag) || paths.some(p => p.startsWith('--batch'))) {
    throw new Error('请用 --batch=1 这样的正整数指定一批编号。');
  }
  return Number(flag.slice('--batch='.length));
}
function exportNewIds(report, dest, batch) {
  if (!report.additional.length) throw new Error('报告中没有待补查的新编号。');
  return output((dest ? '\uFEFF' : '') + recheckIdsTable(report.additional, batch), dest, '.tsv');
}

async function topTerms(file, paths, recheck) {
  const extension = recheck ? '.tsv' : '.md';
  const batch = recheck ? takeBatch(paths) : undefined;
  const dest = paths.at(-1)?.toLowerCase().endsWith(extension) && (!recheck || paths.length > 1) ? paths.pop() : null;
  if (!file || !/\.(json|gz)$/i.test(file)) throw new Error(help);
  const table = /\.(tsv|csv)$/i.test(paths[0] || '') ? await readInput(paths.shift(), ['.tsv','.csv']) : '';
  const scope = topTermsScope(table, await readCandidates(paths));
  if (recheck && !scope.known.size) throw new Error('导出新增编号前，请提供含候选子 ASIN 的对照测算。');
  const original = await stat(file, { bigint: true });
  if (!original.isFile() || !original.size || original.size > maxReportBytes) throw new Error('请选择 8 GiB 以内的非空 JSON 或 GZIP 文件。');
  const open = () => Readable.toWeb(createReadStream(file), {
    strategy: { highWaterMark: 512 * 1024, size: chunk => chunk.byteLength }
  });
  const report = await readTopTerms(open, scope, { gzip: /\.gz$/i.test(file) });
  const current = await stat(file, { bigint: true });
  if (['dev','ino','size','mtimeNs','ctimeNs'].some(key => original[key] !== current[key])) {
    throw new Error('文件在读取期间已变化，请重新导出并核对。');
  }
  if (recheck) return exportNewIds(report, dest, batch);
  return output(demandMarkdown(report), dest, extension);
}

async function pricing(mode, file, paths) {
  const request = mode === '--pricing-request';
  const recheck = mode === '--pricing-recheck';
  if (!file || extname(file).toLowerCase() !== '.json') throw new Error(help);
  const batch = request || recheck ? takeBatch(paths) : undefined;
  const dest = !request && paths.at(-1)?.toLowerCase().endsWith(recheck ? '.tsv' : '.md') ? paths.pop() : null;
  const scope = pricingScope(await readCandidates(paths));
  if (request) return output(pricingRequest(scope, batch), file, '.json');
  if (recheck && !scope.known.size) throw new Error('导出新增编号前，请提供含候选子 ASIN 的对照测算。');
  const info = await stat(file);
  if (!info.isFile() || !info.size || info.size > maxPricingBytes) throw new Error('请选择 4 MB 以内的非空报价 JSON。');
  const report = parsePricingReport(decodePricingFile(await readFile(file)), scope);
  if (recheck) return exportNewIds(report, dest, batch);
  return output(demandMarkdown(report), dest, '.md');
}

async function evaluate(args) {
  const [first, second, third, fourth] = args;
  if (!first || (first === '--help' && !second)) return process.stdout.write(help);
  if (['--pricing','--pricing-request','--pricing-recheck'].includes(first)) return pricing(first, second, args.slice(2));
  if (first === '--catalog-template') {
    if (args.length > 2) throw new Error(help);
    return output((second ? '\uFEFF' : '') + catalogHeader + '\r\n', second, '.tsv');
  }
  if (first === '--catalog') {
    if (args.length > 3) throw new Error(help);
    const report = analyzeCatalog(await readInput(second, ['.tsv', '.csv']));
    return output(catalogMarkdown(report), third, '.md');
  }
  if (first === '--compare') {
    const paths = args.slice(1);
    const dest = paths.at(-1)?.toLowerCase().endsWith('.md') ? paths.pop() : undefined;
    if (paths.length < 2 || paths.length > maxComparisons) throw new Error('对照需要 2 至 ' + maxComparisons + ' 份 JSON 文件。');
    const records = [];
    for (const path of paths) {
      try { records.push(parseAssessment(await readInput(path, ['.json']))); }
      catch (error) { throw new Error('第 ' + (records.length + 1) + ' 份文件读取失败。' + error.message); }
    }
    return output(portfolioMarkdown(compareAssessments(records)), dest, '.md');
  }
  if (first === '--top-terms' || first === '--top-recheck') return topTerms(second, args.slice(2), first === '--top-recheck');
  if (first === '--sqp') {
    if (!second || extname(second).toLowerCase() !== '.json' || args.length > 3) throw new Error(help);
    const info = await stat(second);
    if (!info.isFile() || info.size > maxQueryBytes) throw new Error('请选择 32 MB 以内的品牌搜索查询报告。');
    const report = parseQueryReport(decodeQueryReportFile(await readFile(second)));
    return output(demandMarkdown(report), third, '.md');
  }
  if (first === '--demand' || first === '--demand-recheck') {
    const table = await readInput(second, ['.csv', '.tsv']);
    const files = args.slice(2);
    const recheck = first === '--demand-recheck';
    const batch = recheck ? takeBatch(files) : undefined;
    const dest = files.at(-1)?.toLowerCase().endsWith(recheck ? '.tsv' : '.md') ? files.pop() : null;
    const candidates = await readCandidates(files);
    const result = analyzeDemandTable(table, candidates);
    if (recheck) {
      if (!result.metrics.distinctKnown) throw new Error('导出新增编号前，请提供含候选子 ASIN 的对照测算。');
      return exportNewIds(result, dest, batch);
    }
    return output(demandMarkdown(result), dest, '.md');
  }
  if (first === '--recheck') {
    if (args.length < 2 || args.length > 3) throw new Error(help);
    const current = parseAssessment(await readInput(second, ['.json']));
    return output((third ? '\uFEFF' : '') + recheckTable(current), third, '.tsv');
  }
  if (first === '--preview' || first === '--append') {
    if (args.length !== (first === '--preview' ? 3 : 4) || (first === '--append' && !fourth)) throw new Error(help);
    const current = parseAssessment(await readInput(second, ['.json']));
    const table = await readInput(third, ['.csv', '.tsv']);
    const { analysis, offset, lines } = previewOfferTable(current, table);
    if (first === '--append') return output(JSON.stringify(analysis.data, null, 2), fourth, '.json');
    const result = {
      existing: offset, additions: lines.length, priceGroups: analysis.priceGroups, searches: analysis.searches,
      observations: analysis.rows.map(({ asin, reason, searchReason }, i) => ({
        line: lines[i - offset] ?? null, asin, exclusion: reason || null, searchExclusion: searchReason || null
      }))
    };
    return output(JSON.stringify(result, null, 2) + '\n');
  }
  if (args.length > 2) throw new Error(help);
  if (first === '--demand-template') return output((second ? '\uFEFF' : '') + demandHeader + '\r\n', second, '.tsv');
  if (first === '--offers-template') return output((second ? '\uFEFF' : '') + offerHeader + '\r\n', second, '.tsv');
  if (first === '--template') {
    const now = new Date();
    const day = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
    const template = newAssessment(day);
    template.parcel = emptyParcel();
    template.delivery = emptyDelivery();
    template.buyer = emptyBuyer();
    template.sourcing = emptySourcing();
    template.advertising = emptyAdvertising();
    template.launch = emptyLaunch();
    template.aftersales = emptyAftersales();
    return output(JSON.stringify(template, null, 2) + '\n', second, '.json');
  }
  const summary = first === '--summary';
  const file = summary ? second : first;
  const data = parseAssessment(await readInput(file, ['.json']));
  if (!summary) return output(assessmentMarkdown(data), second, '.md');
  const { economics, comparison, rows, logistics, postage, delivery, buyer, placement, storage, sourcing, priceGroups, searches, advertising, launch, aftersales } = analyzeAssessment(data);
  const result = {
    title: data.title, asOf: data.asOf, units: { money: 'USD cents', rates: 'basis points', factoryLimitCny: 'CNY fen', stressedLimitCny: 'CNY fen' },
    economics, comparison, priceGroups, searches, logistics, postage, delivery, buyer, placement, storage, sourcing, advertising, launch, aftersales,
    observations: rows.map(({ name, asin, reason, searchReason, ceiling, factoryLimitCny }) => ({
      name, asin, exclusion: reason || null, searchExclusion: searchReason || null, ceiling, factoryLimitCny
    }))
  };
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

try { await evaluate(process.argv.slice(2)); }
catch (error) {
  console.error(error.code === 'EEXIST' ? '输出已存在，请选择新文件名。' : error.message);
  process.exitCode = 1;
}
