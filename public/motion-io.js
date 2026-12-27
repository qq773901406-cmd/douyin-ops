import { motionScan } from './motion-timeline.js';
import { characterForShot } from '../workbuddy/connector/lib/character-image.mjs';

function localFile({path,sha256,size}) {
  return {name:path.split(/[\\/]/u).at(-1),sha256,size};
}

async function request(action,body,signal) {
  const response=await fetch('/api/motion/'+action,{
    method:'POST',cache:'no-store',signal,
    headers:{'Content-Type':'application/json','X-Doufeng-Motion':'1'},
    body:JSON.stringify(body)
  });
  if(!response.ok) {
    const problem=await response.json().catch(()=>({}));
    throw new Error(problem.message || '本机服务没有完成处理，请检查服务版本与连接。');
  }
  return response;
}

export async function analyzeMotion(file,signal) {
  const response=await request('scan',{file:localFile(file)},signal);
  const data=await response.json();
  if(!data.ok) throw new Error('未取得完整的解码结果。');
  return motionScan(file,data);
}

export async function scanFilm(film,signal) {
  const {sha256,size}=film.file;
  const response=await request('rhythm',{file:localFile(film.original),result:{...film.archive,sha256,size}},signal);
  const data=await response.json();
  if (!data.ok) throw new Error('未取得完整的解码结果。');
  return data;
}

export async function compareMotion(file,result,motion,cut,signal,archive,prior) {
  const {startFrame,endFrame,startUs,endUs,sha256}=motion;
  const beats=motion.beats.map(({frame,us})=>({frame,us}));
  const range={startFrame,endFrame,startUs,endUs,sha256,beats};
  const target=archive ? {videoId:archive.videoId,taskId:archive.taskId,sha256:result.sha256,size:result.size} : localFile(result);
  const version=prior && {draftId:prior.draftId,previousId:prior.previous.draftId,index:prior.index,
    sha256:prior.previous.file.sha256};
  const response=await request('audit',{file:localFile(file),result:target,range,cut,version},signal);
  const report=await response.json();
  if(!report.ok || report.source?.sha256!==file.sha256 || report.result?.sha256!==result.sha256 ||
      !Array.isArray(report.rows) || report.rows.length<1 || report.rows.length>(prior?27:20) ||
      report.source.from!==startUs || report.source.to!==endUs ||
      archive && (report.result.from!==Math.round(cut.startFrame*1e6/cut.frameRate) ||
        report.result.to!==Math.round(cut.endFrame*1e6/cut.frameRate)) ||
      beats.some(({us},index)=>!report.rows.some(row=>row.beat===index && row.offsetUs===us-startUs)))
    throw new Error('本次画面与镜头记录不符，请重新核对原片和结果。');
  if (prior) {
    const old=prior.previous.segments[prior.index]?.cut;
    const expected=prior.previous.marks[prior.index].slice(0,6);
    const observed=report.rows.filter(row=>row.review).map(row=>({offsetUs:row.offsetUs,flags:row.review}));
    if (!old || report.previous?.sha256!==old.sha256 ||
        JSON.stringify(expected)!==JSON.stringify(observed) ||
        report.previous.from!==Math.round(old.startFrame*1e6/old.frameRate) ||
        report.previous.to!==Math.round(old.endFrame*1e6/old.frameRate) ||
        report.rows.some(row=>row.previous===undefined || row.previous &&
          (row.previous.frame<old.startFrame || row.previous.frame>=old.endFrame || !report.previous.images?.[row.previous.frame])))
      throw new Error('上一版文件或切点已变化，请重新打开草稿。');
  }
  return report;
}

export function download(blob,name) {
  const url=URL.createObjectURL(blob);
  const link=document.createElement('a');
  link.href=url;link.download=name;
  document.body.append(link);
  try { link.click(); }
  finally { link.remove();setTimeout(()=>URL.revokeObjectURL(url),60000); }
}

export async function saveMotionClip(file,{startFrame,endFrame,startUs,endUs,sha256},index,signal) {
  const response=await request('clip',{file:localFile(file),range:{startFrame,endFrame,startUs,endUs,sha256}},signal);
  const size=Number(response.headers.get('content-length'));
  const hash=response.headers.get('x-doufeng-motion-sha256');
  if (response.headers.get('content-type')!=='video/mp4' || !Number.isSafeInteger(size) || size<=0 || size>=512*1024*1024 ||
      Number(response.headers.get('x-doufeng-motion-frames'))!==endFrame-startFrame ||
      Number(response.headers.get('x-doufeng-motion-duration'))!==endUs-startUs || !/^[a-f0-9]{64}$/u.test(hash))
    throw new Error('未取得帧数和时长核验结果，未保存片段。');
  const blob=await response.blob();
  signal.throwIfAborted();
  if(blob.size!==size) throw new Error('片段传输不完整，请重新导出。');
  const name='原动作-'+String(index+1).padStart(2,'0')+'-f'+startFrame+'-'+endFrame+'-'+hash.slice(0,8)+'.mp4';
  download(blob,name);
  return {name,hash};
}

export async function saveMotionPack(project,signal,includeImages=false,selection) {
  const {motionReference:file,subject,visualIdentity}=project;
  const shots=project.shots.map((shot,index)=>{
    const {motion,action,camera,startState,endState}=shot;
    if (selection && !selection.some(row=>row.index===index)) return {motion:{...motion,beats:[]}};
    const character=includeImages?characterForShot(project,shot)?.name:undefined;
    return {motion,action,camera,startState,endState,character};
  });
  const response=await request('pack',{file:localFile(file),subject,visualIdentity,shots,selection},signal);
  const size=Number(response.headers.get('content-length'));
  if(response.headers.get('content-type')!=='application/zip' || !Number.isSafeInteger(size) ||
      size<22 || size>512*1024*1024 || Number(response.headers.get('x-doufeng-motion-shots'))!==(selection?.length ?? shots.length))
    throw new Error('分镜包清单不完整，下载已停止。');
  const blob=await response.blob();
  signal.throwIfAborted();
  if(blob.size!==size) throw new Error('分镜包传输不完整，请重新导出。');
  const name=selection ? '原动作返工-'+file.sha256.slice(0,8)+'-'+selection.map(row=>String(row.index+1).padStart(2,'0')).join('-')+'.zip'
    : '原动作-'+file.sha256.slice(0,8)+'-'+shots.length+'段.zip';
  download(blob,name);
  return name;
}
