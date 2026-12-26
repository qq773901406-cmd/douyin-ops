import {spawn} from 'node:child_process';
import {mediaEncoder} from '../lib/media-encoder.mjs';

const MiB=1024*1024;
export const compactThreshold=8*MiB;

// Transcode only the bytes checked by autopilot.file. No client paths,
// saved work files or extra media protocols are involved. Use the original
// when a complete compact copy cannot be verified in the response budget.
export async function phoneVideoPreview(bytes,signal){
  if(bytes.length<compactThreshold)return;
  const deadline=AbortSignal.timeout(15000);
  const stop=signal?AbortSignal.any([deadline,signal]):deadline;
  const encoder=await mediaEncoder({signal:stop});
  stop.throwIfAborted();
  const cap=Math.min(12*MiB,Math.floor(bytes.length*.8));
  return new Promise(resolve=>{
    const chunks=[];
    let size=0,failed=false;
    const proc=spawn(encoder,[
      '-v','error','-xerror','-nostdin','-threads','2','-protocol_whitelist','pipe',
      '-f','mov','-i','pipe:0','-map','0:v:0','-map','0:a:0?','-map_metadata','-1','-map_chapters','-1',
      '-vf','fps=30,scale=960:960:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1',
      '-c:v','libx264','-preset','veryfast','-threads','2','-crf','22','-maxrate','3200k','-bufsize','4600k',
      '-pix_fmt','yuv420p','-profile:v','main','-bf','0','-g','30',
      '-c:a','aac','-b:a','112k','-ac','2','-ar','44100',
      '-movflags','+frag_keyframe+empty_moov+default_base_moof','-f','mp4','pipe:1'
    ],{signal:stop,windowsHide:true,stdio:['pipe','pipe','ignore']});
    const stopEarly=()=>{
      failed=true;
      if(proc.pid&&!proc.killed)proc.kill();
    };
    proc.once('error',()=>{failed=true;});
    proc.stdin.on('error',stopEarly);
    proc.stdout.on('error',stopEarly);
    proc.stdout.on('data',chunk=>{
      if(failed)return;
      size+=chunk.length;
      if(size>cap)return stopEarly();
      chunks.push(chunk);
    });
    proc.once('close',code=>{
      if(failed||code!==0||stop.aborted||size<100)return resolve();
      const preview=Buffer.concat(chunks,size);
      resolve(preview.toString('ascii',4,8)==='ftyp'&&preview.includes('moof')&&
        preview.includes('mdat')?preview:undefined);
    });
    proc.stdin.end(bytes);
  });
}
