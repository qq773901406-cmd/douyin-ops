import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join,relative} from 'node:path';
import {mkdir,lstat,realpath,readFile,open,unlink,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolveMediaPython} from '../lib/python-runtime.mjs';

const root=fileURLToPath(new URL('../',import.meta.url)),exec=promisify(execFile);
const assets=new Set(['coast.html','coast.css','coast.js','coast-world.js','coast-car.js','coast-race.js','coast-land.js',
  'coast-city.js','coast-sound.js','vendor/three.module.min.js','coast-reel.mjs']);
const origin='https://studio.invalid';

async function directory(runtimeDir,id){
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))throw new Error('赛车稿件编号无效。');
  let dir=await realpath(runtimeDir);
  if(relative(runtimeDir,dir))throw new Error('请检查运行目录。');
  for(const piece of ['autopilot','media',id]){
    dir=join(dir,piece);
    try{await mkdir(dir);}catch(err){if(err.code!=='EEXIST'||piece===id)throw err;}
    const info=await lstat(dir);
    if(!info.isDirectory()||info.isSymbolicLink()||relative(dir,await realpath(dir)))throw new Error('无法安全写入实机视频。');
  }
  return dir;
}
async function openBrowser(){
  const {chromium}=await import('playwright-core');
  for(const channel of ['chrome','msedge',undefined]){
    try{return await chromium.launch({channel,headless:true,timeout:14000,args:['--ignore-gpu-blocklist','--enable-unsafe-swiftshader']});}
    catch{/* Try another installed browser. Never download a browser here. */}
  }
  throw new Error('未找到支持 WebGL 2 的本机 Chrome 或 Edge。');
}
async function capture(dir,episode,signal){
  const browser=await openBrowser();
  const abort=()=>{void browser.close().catch(()=>{});};
  signal.addEventListener('abort',abort,{once:true});
  try{
    signal.throwIfAborted();
    const page=await browser.newPage({viewport:{width:720,height:1280},serviceWorkers:'block'});
    // No local API, user browser data or external network is available to this page.
    await page.route('**/*',async route=>{
      const url=new URL(route.request().url()),name=url.pathname.slice(1);
      if(url.origin!==origin||!assets.has(name))return route.abort();
      const file=join(root,name==='coast-reel.mjs'?'server':'public',name);
      const contentType=name.endsWith('html')?'text/html':name.endsWith('css')?'text/css':'text/javascript';
      let body=await readFile(file,'utf8');
      if(name==='coast.html')body=body.replace('<body ','<body data-studio ');
      return route.fulfill({contentType:contentType+'; charset=utf-8',body});
    });
    await page.goto(origin+'/coast.html?'+new URLSearchParams(episode.coast.setup));
    await page.evaluate(async data=>{
      const {reel}=await import('./coast-reel.mjs');
      window.recorder=reel(data);
    },{episode:episode.episode,coast:episode.coast});
    const frames=await open(join(dir,'frames.mjpeg'),'wx');
    try{
      for(let i=0;i<360;i++){
        signal.throwIfAborted();
        const {frame,poster}=await page.evaluate(n=>window.recorder.frame(n),i);
        if(poster)await writeFile(join(dir,'poster.png'),Buffer.from(poster,'base64'),{flag:'wx'});
        await frames.writeFile(Buffer.from(frame,'base64'));
      }
    }finally{await frames.close();}
    const pcm=await page.evaluate(()=>window.recorder.pcm());
    await writeFile(join(dir,'audio.pcm'),Buffer.from(pcm,'base64'),{flag:'wx'});
  }finally{
    signal.removeEventListener('abort',abort);
    await browser.close().catch(()=>{});
  }
}
export async function renderCoast({runtimeDir,runId,episode,signal=AbortSignal.timeout(360000)}){
  signal.throwIfAborted();
  const dir=await directory(runtimeDir,runId);
  const opts={windowsHide:true,signal,cwd:dir,maxBuffer:128*1024,timeout:100000};
  let encoder=process.env.DOUFENG_FFMPEG||'ffmpeg';
  if(!process.env.DOUFENG_FFMPEG){
    try{
      const py=resolveMediaPython({projectRoot:root});
      encoder=(await exec(py,['-c','import imageio_ffmpeg as f;print(f.get_ffmpeg_exe())'],opts)).stdout.trim();
    }catch{signal.throwIfAborted();}
  }
  try{
    await exec(encoder,['-version'],opts).catch(()=>{throw new Error('实机视频需要本机 FFmpeg 编码器。');});
    await capture(dir,episode,signal);
    await exec(encoder,['-v','error','-n','-framerate','24','-f','mjpeg','-i','frames.mjpeg',
      '-f','s16le','-ar','44100','-ac','2','-i','audio.pcm','-af','loudnorm=I=-16:TP=-1.7:LRA=9',
      '-c:v','libx264','-pix_fmt','yuv420p','-crf','18','-preset','fast','-movflags','+faststart',
      '-c:a','aac','-b:a','192k','-ar','44100','video.mp4'],opts).catch(()=>{throw new Error('实机视频合成失败，请检查本机 FFmpeg。');});
    await writeFile(join(dir,'render-receipt.json'),JSON.stringify({
      runId,episode:episode.episode,setup:episode.coast.setup,frames:360,fps:24,width:720,height:1280,
      audio:'stereo',durationSeconds:15,aiGenerated:true,method:'threejs-gameplay',renderedAt:new Date().toISOString()
    },null,2),{flag:'wx'});
  }finally{
    for(const file of ['frames.mjpeg','audio.pcm'])await unlink(join(dir,file)).catch(()=>{});
  }
}
