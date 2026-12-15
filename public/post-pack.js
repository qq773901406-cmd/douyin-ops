// Standard ZIP, stored entries. PNG and JPEG are already compressed.
const encoder = new TextEncoder();
const table = Array.from({length:256},(_,i)=>{
  for(let bit=0;bit<8;bit++) i = (i>>>1)^((i&1) ? 0xedb88320 : 0);
  return i;
});
function crc32(bytes) {
  let sum = 0xffffffff;
  for (const byte of bytes) sum = (sum>>>8)^table[(sum^byte)&255];
  return (sum^0xffffffff)>>>0;
}
function header(...pairs) {
  const bytes = new Uint8Array(pairs.reduce((n,[size])=>n+size,0)), view = new DataView(bytes.buffer);
  let offset = 0;
  for(const [size,value] of pairs) {
    if(size===4) view.setUint32(offset,value,true);
    else view.setUint16(offset,value,true);
    offset+=size;
  }
  return bytes;
}
export function packPost(post,bytes,type) {
  const ext = {'image/png':'png','image/jpeg':'jpg','image/webp':'webp'}[type];
  if (!ext || !bytes?.length) throw new Error('没有可导出的图片');
  const entries = [
    ['图片.'+ext,bytes],
    ['文案.txt',encoder.encode('\ufeff'+post.title+'\r\n\r\n'+post.caption)],
    ['说明.txt',encoder.encode('\ufeff'+[post.aiGenerated?'包含 AI 生成内容，投稿时请勾选相应声明。':'请在投稿前核对内容声明。',post.proposedAt?'计划时间 '+post.proposedAt:'暂无计划时间','此文件仅为素材备份，不代表投稿结果。'].join('\r\n'))],
  ];
  const files = [], directory = [];
  let offset = 0;
  for (const [name,data] of entries) {
    const filename = encoder.encode(name);
    const common = [[2,20],[2,0x800],[2,0],[2,0],[2,33],[4,crc32(data)],[4,data.length],[4,data.length],[2,filename.length],[2,0]];
    const local = header([4,0x04034b50],...common);
    files.push(local,filename,data);
    directory.push(header([4,0x02014b50],[2,20],...common,[2,0],[2,0],[2,0],[4,0],[4,offset]),filename);
    offset+=local.length+filename.length+data.length;
  }
  const size = directory.reduce((total,bytes)=>total+bytes.length,0);
  const end = header([4,0x06054b50],[2,0],[2,0],[2,entries.length],[2,entries.length],[4,size],[4,offset],[2,0]);
  return new Blob([...files,...directory,end],{type:'application/zip'});
}
export async function exportPost(post) {
  const response = await fetch(post.coverUrl,{signal:AbortSignal.timeout(20000)});
  if (!response.ok) throw new Error('图片暂时不可读取，请刷新作品');
  const blob = packPost(post,new Uint8Array(await response.arrayBuffer()),response.headers.get('Content-Type'));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (post.title.replace(/[\\/:*?"<>|\x00-\x1f]/g,'_')||'图文')+'.zip';
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),30000);
}
