import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {join,relative} from 'node:path';
import {mkdir,lstat,realpath,readFile,unlink,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {mediaEncoder} from '../lib/media-encoder.mjs';
import {comparisonVideo} from './coast-splitscreen.mjs';
import {episodeVideo} from './coast-episode-cut.mjs';
import {coastFilmData} from './coast-series.mjs';

const root=fileURLToPath(new URL('../',import.meta.url)),exec=promisify(execFile);
const assets=new Set(['coast.html','coast.css','coast.js','coast-world.js','coast-car.js','coast-race.js','coast-land.js',
  'coast-city.js','coast-sound.js','vendor/three.module.min.js','coast-reel.mjs','coast-splitscreen.mjs',
  'coast-making.mjs','coast-model-pass.mjs','coast-episode-cut.mjs','coast-episode.mjs']);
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
// A 60 fps reel can exceed half a gigabyte of JPEG frames. Encode as frames
// arrive, respecting the pipe's backpressure, then mux the exact offline mix.
function videoPipe(encoder,dir,profile,signal){
  const failed=()=>new Error('实机画面编码中断，请检查本机 FFmpeg。');
  const child=spawn(encoder,['-v','error','-n','-framerate',String(profile.fps),'-f','mjpeg','-i','pipe:0',
    '-vf','scale=in_range=pc:out_range=tv:in_color_matrix=bt601:out_color_matrix=bt709,format=yuv420p,setsar=1',
    '-color_range','tv','-colorspace','bt709','-color_primaries','bt709','-color_trc','bt709',
    '-maxrate','36M','-bufsize','54M','-threads','4','-c:v','libx264','-pix_fmt','yuv420p','-crf','18',
    '-x264-params','colorprim=bt709:transfer=bt709:colormatrix=bt709','-preset','fast','picture.mp4'],
    {cwd:dir,windowsHide:true,signal,stdio:['pipe','ignore','ignore']});
  let error=false;
  child.once('error',()=>{error=true;});
  child.stdin.on('error',()=>{error=true;});
  const closed=new Promise(resolve=>child.once('close',code=>resolve(!error&&code===0)));
  return {
    async write(bytes){
      signal.throwIfAborted();
      if(error||!child.stdin.writable)throw failed();
      await new Promise((resolve,reject)=>child.stdin.write(bytes,e=>e?reject(failed()):resolve()));
    },
    async finish(){
      child.stdin.end();
      if(!await closed)throw failed();
    },
    async close(){
      if(child.exitCode===null&&!child.killed)child.kill();
      await closed;
    }
  };
}
async function capture(dir,episode,comparison,profile,signal,video,progress){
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
      const file=join(root,name.endsWith('.mjs')?'server':'public',name);
      const contentType=name.endsWith('html')?'text/html':name.endsWith('css')?'text/css':'text/javascript';
      let body=await readFile(file,'utf8');
      if(name==='coast.html'){
        body=body.replace('<body ','<body data-studio ');
        if(url.searchParams.get('studio')==='side'){
          body=body.replace('</body>','<script type="module">import {mount} from "./coast.js";window.renderTrack=mount(true);</script></body>');
        }
      }
      return route.fulfill({contentType:contentType+'; charset=utf-8',body});
    });
    const making=comparison?.cut==='making';
    await page.goto(origin+'/coast.html?'+new URLSearchParams(making?comparison.setups[0]:comparison?{}:episode.coast.setup));
    if(making){
      await page.evaluate(async data=>{
        const {makingFilm}=await import('./coast-making.mjs');
        window.recorder=await makingFilm(data);
      },comparison);
    }else if(comparison){
      await page.evaluate(async data=>{
        const {splitScreen}=await import('./coast-splitscreen.mjs');
        window.recorder=await splitScreen(data);
      },comparison);
    }else{
      await page.evaluate(async data=>{
        const {episodeFilm}=await import('./coast-episode.mjs');
        window.recorder=await episodeFilm(data);
      },episode);
    }
    for(let i=0;i<profile.frames;i++){
      signal.throwIfAborted();
      const {frame,poster}=await page.evaluate(n=>window.recorder.frame(n),i);
      if(poster)await writeFile(join(dir,'poster.png'),Buffer.from(poster,'base64'),{flag:'wx'});
      await video.write(Buffer.from(frame,'base64'));
      progress('frames',i+1);
    }
    progress('audio',profile.frames);
    const pcm=await page.evaluate(()=>window.recorder.pcm());
    await video.finish();
    await writeFile(join(dir,'audio.pcm'),Buffer.from(pcm,'base64'),{flag:'wx'});
    if(episode)return await page.evaluate(()=>window.recorder.result);
  }finally{
    signal.removeEventListener('abort',abort);
    await browser.close().catch(()=>{});
  }
}
export async function renderCoast({runtimeDir,runId,episode,comparison,onProgress,signal=AbortSignal.timeout(360000)}){
  signal.throwIfAborted();
  if(!!episode===!!comparison)throw new Error('请指定一份实机视频方案。');
  const scene=episode?coastFilmData(episode):undefined;
  const dir=await directory(runtimeDir,runId);
  const profile=comparison?comparisonVideo:episodeVideo;
  const progress=(phase,frames)=>onProgress?.({phase,frames,total:profile.frames});
  progress('prepare',0);
  const opts={windowsHide:true,signal,cwd:dir,maxBuffer:128*1024,timeout:100000};
  const encoder=await mediaEncoder({signal,timeout:10000});
  let video;
  try{
    await exec(encoder,['-version'],opts).catch(()=>{throw new Error('实机视频需要本机 FFmpeg 编码器。');});
    video=videoPipe(encoder,dir,profile,signal);
    const result=await capture(dir,scene,comparison,profile,signal,video,progress);
    progress('mux',profile.frames);
    await exec(encoder,['-v','error','-n','-i','picture.mp4',
      '-f','s16le','-ar','44100','-ac','2','-i','audio.pcm','-af','loudnorm=I=-16:TP=-1.7:LRA=9',
      '-map','0:v:0','-map','1:a:0','-c:v','copy','-movflags','+faststart',
      '-c:a','aac','-b:a','192k','-ar','44100','video.mp4'],opts).catch(()=>{throw new Error('实机视频合成失败，请检查本机 FFmpeg。');});
    await writeFile(join(dir,'render-receipt.json'),JSON.stringify({
      runId,...(comparison?{comparison}:{episode:scene.episode,setup:scene.coast.setup,result}),...profile,
      audio:'stereo',durationSeconds:15,aiGenerated:true,
      method:comparison?.cut==='making'?'threejs-making':comparison?'threejs-comparison':'threejs-gameplay',renderedAt:new Date().toISOString()
    },null,2),{flag:'wx'});
  }finally{
    await video?.close();
    for(const file of ['picture.mp4','audio.pcm'])await unlink(join(dir,file)).catch(()=>{});
  }
}
