// Package the local race as one offline file. Module identifiers are remapped
// to data URLs so even a file:// launch needs no CORS exceptions or local server.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../',import.meta.url));
const read = name => readFile(join(root,'public',name),'utf8');
const output = join(root,'runtime','exports','coast');
const modules = ['vendor/three.module.min.js','coast-world.js','coast-race.js','coast-car.js',
  'coast-land.js','coast-city.js','coast-sound.js','coast.js'];
const imports = {};
for (const file of modules) {
  const code = (await read(file)).replace(/from '\.\/([^']+)'/g, "from 'race/$1'");
  imports['race/'+file]='data:text/javascript;base64,'+Buffer.from(code).toString('base64');
}
const css=await read('coast.css');
const license=await read('vendor/three-LICENSE.txt');
const page=(await read('coast.html'))
  .replace('<link rel="stylesheet" href="./coast.css">',()=>`<style>${css}</style>`)
  .replace('<script type="module" src="./coast.js"></script>',()=>
    `<!-- Three.js r170\n${license}\n-->\n<script type="importmap">${JSON.stringify({imports})}</script>\n<script type="module">import 'race/coast.js';</script>`);
await mkdir(output,{recursive:true});
await writeFile(join(output,'Sunset-Coast.html'),page);
console.log('已导出落日海岸离线版 · runtime/exports/coast/Sunset-Coast.html');
