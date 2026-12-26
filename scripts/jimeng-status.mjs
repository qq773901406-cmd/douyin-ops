import { parseArgs } from 'node:util';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectJimengWorkflow } from '../lib/jimeng-workflow-status.mjs';
import { inspectComposer } from '../lib/jimeng-composer.mjs';

async function observation(path) {
  const target = resolve(path);
  if (/^[\\/]{2}/.test(path) || target.startsWith('\\\\') || !/\.json$/i.test(target)) throw new Error();
  const details = await stat(target);
  if (!details.isFile() || details.size > 2 * 1024 * 1024) throw new Error();
  return JSON.parse((await readFile(target, 'utf8')).replace(/^\uFEFF/, ''));
}

try {
  const { values, tokens } = parseArgs({ tokens: true, options: { runtime: { type: 'string' }, help: { type: 'boolean' },
    composer: { type: 'string' }, previous: { type: 'string' } } });
  const options = tokens.filter(token => token.kind === 'option');
  if (new Set(options.map(token => token.name)).size !== options.length ||
      options.some(token => token.value !== undefined && !token.value.trim())) throw new Error();
  if (values.help) {
    console.log('node scripts/jimeng-status.mjs [--runtime <数据目录>]\n只读核对本机即梦索引、逐镜头原片和交接记录。不会启动浏览器、生成或发布。');
    console.log('node scripts/jimeng-status.mjs --composer <本轮完整观察.json> [--previous <此前观察.json>]\n仅检查已保存的生成区控件和变化，不能判断真实可见性或授予提交权限。');
  } else if (values.composer && !values.runtime) {
    const data = await observation(values.composer);
    const previous = values.previous ? await observation(values.previous) : undefined;
    const result = inspectComposer(data, previous);
    console.log(JSON.stringify(result, null, 2));
    if (result.status === 'blocked') process.exitCode = 2;
  } else if (values.previous !== undefined || values.composer !== undefined) {
    throw new Error();
  } else {
    const directory = values.runtime || process.env.DOUFENG_DATA_DIR || fileURLToPath(new URL('../runtime', import.meta.url));
    const status = await inspectJimengWorkflow(directory);
    console.log(JSON.stringify(status, null, 2));
    if (status.issue || status.publicationIssue || status.shots?.some(row => row.issue)) process.exitCode = 2;
  }
} catch {
  console.error('参数不正确或无法读取本地观察文件。运行 node scripts/jimeng-status.mjs --help 查看用法。');
  process.exitCode = 2;
}
