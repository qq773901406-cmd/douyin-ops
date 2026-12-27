import { spawn } from 'node:child_process';
import { mediaEncoder } from '../lib/media-encoder.mjs';
import { localInput } from './local-edit.mjs';

const pixels=64*48, bytesPerFrame=pixels*3/2;
const maxFrames=120*120, maxUs=120*1000000;
const fail=(message,status=400)=>Object.assign(new Error(message),{status,motion:true});

// Low-resolution YUV is used only to measure changes. Do not decode a second
// preview, detect faces, infer an action name or persist any of the pixels.
export function frameDifference(a,b) {
  let luma=0, chroma=0, active=0;
  for (let i=0;i<pixels;i++) {
    const delta=Math.abs(a[i]-b[i]);
    luma+=delta;
    if(delta>=16) active++;
  }
  for (let i=pixels;i<bytesPerFrame;i++) chroma+=Math.abs(a[i]-b[i]);
  return Math.round(1000*Math.min(1,(luma+1.6*chroma)/(pixels*255)+0.12*active/pixels));
}

export function frameTimeline(lines, differences) {
  if (!lines.length || lines.length!==differences.length) throw fail('解码帧数和时间戳不一致，请重新导出原片。');
  const {num,den,pts}=lines[0];
  const us=value=>Math.round(value*num*1000000/den);
  if (!(num>0 && den>0) || !Number.isSafeInteger(pts)) throw fail('读不到原片时间基准。');
  const timesUs=lines.map((row,index)=>{
    if(row.index!==index || row.num!==num || row.den!==den || !Number.isSafeInteger(row.pts) ||
        index>0 && row.pts<=lines[index-1].pts) throw fail('原片时间戳不连续，请检查录屏或重新导出。');
    return us(row.pts-pts);
  });
  const last=lines.at(-1);
  let duration=last.duration, estimatedEnd=false;
  if (!Number.isSafeInteger(duration) || duration<=0) {
    if (lines.length===1) throw fail('文件只有一帧，无法估计动作时长。');
    duration=last.pts-lines.at(-2).pts;estimatedEnd=true;
  }
  timesUs.push(us(last.pts-pts+duration));
  if (timesUs.some((value,i)=>!Number.isSafeInteger(value)||i>0 && value<=timesUs[i-1]))
    throw fail('原片时间基准异常，无法逐帧选择。');
  if (timesUs.at(-1)>maxUs || lines.length>maxFrames) throw fail('参考片最长 120 秒，最多 14400 帧。',413);
  const {width,height}=lines[0];
  const videoStartUs=Math.max(0,us(pts));
  if (!Number.isSafeInteger(videoStartUs) || videoStartUs>maxUs) throw fail('参考片的音画起点相差过大，请先检查录屏。');
  return {timesUs,differences,estimatedEnd,width,height,...(videoStartUs?{videoStartUs}:{})};
}

export async function scanMotion(path,{signal,encoder=mediaEncoder}={}) {
  signal?.throwIfAborted();
  const ffmpeg=await encoder({signal});
  signal?.throwIfAborted();
  // showinfo must run before filters that can reset duration or time base.
  const args=['-nostdin','-hide_banner','-nostats','-v','info','-xerror','-threads','2',
    ...localInput,'-i',path,'-map','0:V:0','-an','-sn','-dn','-vf',
    'showinfo=checksum=0,scale=64:48:flags=area,format=yuv420p',
    '-fps_mode','passthrough','-threads','1','-frames:v',String(maxFrames+1),'-f','rawvideo','pipe:1'];
  return new Promise((resolve,reject)=>{
    const child=spawn(ffmpeg,args,{windowsHide:true,stdio:['ignore','pipe','pipe']});
    const times=[],differences=[];
    let stopped,previous,frame=Buffer.allocUnsafe(bytesPerFrame),filled=0,num,den,left='';
    function stop(error) {
      if(stopped) return;
      stopped=error;child.kill('SIGKILL');
    }
    const abort=()=>stop(fail('已停止分析参考视频。',409));
    const timer=setTimeout(()=>stop(fail('分析超过两分钟，请尝试较短或较小的参考片。',408)),120000);
    signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted) abort();
    child.on('error',()=>{ stopped ||= fail('未找到本机 FFmpeg，请先检查制作环境。',503); });
    child.stdout.on('data',chunk=>{
      if(stopped) return;
      let offset=0;
      while(offset<chunk.length) {
        const n=Math.min(chunk.length-offset,bytesPerFrame-filled);
        chunk.copy(frame,filled,offset,offset+n);offset+=n;filled+=n;
        if(filled<bytesPerFrame) continue;
        differences.push(previous?frameDifference(previous,frame):0);
        const swap=previous;previous=frame;frame=swap||Buffer.allocUnsafe(bytesPerFrame);filled=0;
        if(differences.length>maxFrames) return stop(fail('参考片超过 14400 帧。',413));
      }
    });
    function parse(line) {
      if(!/^\[Parsed_showinfo_\d+ @ [^\]]+\]/u.test(line)) return;
      const config=line.match(/config in time_base:\s*(\d+)\/(\d+)/u);
      if(config) {num=Number(config[1]);den=Number(config[2]);return;}
      const match=line.match(/\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:/u);
      if(!match) return;
      const dimensions=line.match(/\bs:(\d+)x(\d+)/u);
      const duration=line.match(/\bduration:\s*(\d+)/u);
      const row={index:Number(match[1]),pts:Number(match[2]),num,den,duration:Number(duration?.[1]),
        width:Number(dimensions?.[1]),height:Number(dimensions?.[2])};
      if (!Number.isSafeInteger(row.width) || !Number.isSafeInteger(row.height) || !(row.width>0 && row.height>0)
          || row.width*row.height>3840*2160 || row.index!==times.length)
        return stop(fail('参考片分辨率过大或画幅不连续，请使用不超过 4K 的原片。'));
      if (times.length && (row.width!==times[0].width || row.height!==times[0].height))
        return stop(fail('原片中途改变画幅，请先分段。'));
      if (times.length && (row.pts-times[0].pts)*num>120*den) return stop(fail('参考片超过 120 秒。',413));
      times.push(row);
    }
    child.stderr.setEncoding('utf8');
    child.stderr.on('data',chunk=>{
      if(stopped) return;
      const lines=(left+chunk).split(/\r?\n/u);left=lines.pop();
      if(left.length>16384) return stop(fail('无法读取原片时间戳。'));
      for(const line of lines) if(!stopped) parse(line);
    });
    child.once('close',code=>{
      clearTimeout(timer);signal?.removeEventListener('abort',abort);
      if(stopped) return reject(stopped);
      if(code!==0 || filled) return reject(fail('原片未能完整解码，请选择可播放的 MP4、MOV 或 WebM。'));
      try {
        if(left) parse(left);
        if(stopped) throw stopped;
        resolve(frameTimeline(times,differences));
      } catch(error) { reject(error); }
    });
  });
}
