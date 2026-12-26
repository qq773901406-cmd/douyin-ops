// Stored ZIP32 entries for already-compressed local media. Return the original
// byte arrays as segments so the server can stream without joining large files.
const encoder = new TextEncoder();
const table = Array.from({length:256},(_,i)=>{
  for(let bit=0;bit<8;bit++) i = (i>>>1)^((i&1) ? 0xedb88320 : 0);
  return i;
});
export function crc32(bytes, previous=0) {
  let sum = previous ^ 0xffffffff;
  for (const byte of bytes) sum = (sum>>>8)^table[(sum^byte)&255];
  return (sum^0xffffffff)>>>0;
}
function header(...pairs) {
  const bytes = new Uint8Array(pairs.reduce((n,[size])=>n+size,0)), view = new DataView(bytes.buffer);
  let offset = 0;
  for(const [size,value] of pairs) {
    if(size===8) view.setBigUint64(offset,BigInt(value),true);
    else if(size===4) view.setUint32(offset,value,true);
    else view.setUint16(offset,value,true);
    offset+=size;
  }
  return bytes;
}

const badName = /[\\/:*?"<>|\x00-\x1f\x7f]|[. ]$|^(?:con|prn|aux|nul|(?:com|lpt)[1-9])(?:\.|$)/i;
export function storedZip(entries, checksum=crc32) {
  const { before,after,length } = layout(entries,checksum);
  return {parts:[...before,...after],length};
}

// A single large, already verified file goes last. Write its bytes between
// before and after. Withhold the directory if the second pass fails.
export function storedZipWithFile(entries, file, checksum=crc32) {
  const {before,after,length}=storedZipWithFiles(entries,[file],checksum);
  return {before:before.slice(0,-1),after,length};
}

// Headers and names are bytes. A file object is a placeholder for its verified
// byte stream. Keep multi-file archives below the ZIP32 offset boundary.
export function storedZipWithFiles(entries,files,checksum=crc32) {
  if(!Array.isArray(files) || !files.length || files.some(file=>!file || !Number.isSafeInteger(file.length) ||
      file.length<1 || file.length>2**32 || !Number.isInteger(file.crc) || file.crc<0 || file.crc>0xffffffff))
    throw new Error('请先核对成片大小和校验值。');
  return layout(entries,checksum,files);
}

function layout(entries,checksum,streams=[]) {
  const count = entries?.length + streams.length;
  if (!Array.isArray(entries) || !count || count >= 65535) throw new Error('请检查素材包文件数量。');
  const names = new Set();
  const files = [], directory = [];
  let offset = 0;
  for (let index=0;index<count;index++) {
    const file=streams[index-entries.length];
    const [name,data]=file ? [file.name,file] : entries[index];
    if (typeof name !== 'string' || !name || badName.test(name) || names.has(name.toLowerCase()))
      throw new Error('素材包文件名无效或重复。');
    names.add(name.toLowerCase());
    const filename = encoder.encode(name);
    if (filename.length > 255 || offset>=0xffffffff || !file && (!(data instanceof Uint8Array) || offset + 30 + filename.length + data.length >= 0xffffffff))
      throw new Error('素材包过大或格式不受支持。');
    const large = data.length>=0xffffffff;
    const extra = large ? [header([2,1],[2,16],[8,data.length],[8,data.length])] : [];
    const size = Math.min(0xffffffff,data.length), version = large ? 45 : 20;
    const common = [[2,version],[2,0x800],[2,0],[2,0],[2,33],[4,file ? file.crc : checksum(data)],
      [4,size],[4,size],[2,filename.length],[2,large ? 20 : 0]];
    const local = header([4,0x04034b50],...common);
    files.push(local,filename,...extra);
    files.push(data);
    directory.push(header([4,0x02014b50],[2,version],...common,[2,0],[2,0],[2,0],[4,0],[4,offset]),filename,...extra);
    offset+=local.length+filename.length+data.length+(large ? 20 : 0);
  }
  const size = directory.reduce((total,bytes)=>total+bytes.length,0);
  if (offset + size + 22 >= 0xffffffff) {
    if (streams.length!==1) throw new Error('素材包过大。');
    directory.push(header([4,0x06064b50],[8,44],[2,45],[2,45],[4,0],[4,0],[8,count],[8,count],[8,size],[8,offset]),
      header([4,0x07064b50],[4,0],[8,offset+size],[4,1]));
  }
  directory.push(header([4,0x06054b50],[2,0],[2,0],[2,count],[2,count],[4,size],[4,Math.min(0xffffffff,offset)],[2,0]));
  return { before:files,after:directory,length:offset+directory.reduce((n,b)=>n+b.length,0) };
}
