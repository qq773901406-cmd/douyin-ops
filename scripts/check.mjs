import { readdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { availableParallelism } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const directories = ['', 'public', 'server', 'shared', 'lib', 'scripts', 'tests', 'workbuddy/connector', 'workbuddy/connector/lib',
  'workbuddy/connector/skills/amazon-us-competition/scripts', 'integrations/dingtalk-superagent'];
const files = [];
for (const directory of directories) {
  for (const item of await readdir(resolve(root, directory), { withFileTypes: true })) {
    if (!item.isFile() || !/\.(js|mjs)$/.test(item.name)) continue;
    files.push(join(directory, item.name));
  }
}
// Limit process startup pressure on a desktop. Each file still receives its
// own Node syntax check with the correct extension and nearest package.json.
const pending = files.sort().values();
const failed = [];
async function checkNext() {
  for (const file of pending) {
    const child = spawn(process.execPath, ['--check', join(root, file)], { stdio: 'inherit', windowsHide: true });
    const [code] = await once(child, 'close');
    if (code !== 0) failed.push(file);
  }
}
await Promise.all(Array.from({ length: Math.min(4, availableParallelism(), files.length) }, checkNext));
if (failed.length) {
  console.error('语法检查失败的文件有 ' + failed.length + ' 个。\n' + failed.sort().join('\n'));
  process.exitCode = 1;
} else {
  console.log(`已通过 ${files.length} 个文件的静态语法检查。未执行功能测试。`);
}
