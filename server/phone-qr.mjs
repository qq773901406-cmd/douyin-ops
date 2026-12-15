// Byte-mode QR, version 3-L. The longest private IPv4 pairing URL is 52 bytes.
// Keep the one-time credential on this machine, including during QR generation.
const size=29;
function multiply(x,y) {
  let product=0;
  while(y){
    if(y&1)product^=x;
    x=(x<<1)^((x&128)?0x11d:0);
    y>>>=1;
  }
  return product;
}
function payload(url) {
  const text=Buffer.from(url,'utf8');
  if(text.length>53)throw new Error('配对地址过长。');
  const data=Buffer.alloc(55);
  data[0]=0x40|(text.length>>4);
  data[1]=text.length<<4;
  text.forEach((byte,i)=>{data[i+1]|=byte>>4;data[i+2]=byte<<4;});
  for(let i=text.length+2;i<data.length;i++)data[i]=(i-text.length)%2?0x11:0xec;
  // One Reed–Solomon block with fifteen parity symbols.
  let generator=[1],root=1;
  for(let j=0;j<15;j++){
    const next=[...generator,0];
    generator.forEach((x,i)=>{next[i+1]^=multiply(x,root);});
    generator=next;
    root=multiply(root,2);
  }
  const buffer=Buffer.concat([data,Buffer.alloc(15)]);
  for(let i=0;i<data.length;i++){
    const k=buffer[i];
    generator.forEach((x,j)=>{buffer[i+j]^=multiply(k,x);});
  }
  return Buffer.concat([data,buffer.subarray(data.length)]);
}

export function phoneQr(url) {
  const bytes=payload(url), cells=Array.from({length:size},()=>Array(size).fill(null));
  function square(cx,cy,radius,white){
    for(let y=Math.max(0,cy-radius);y<=Math.min(size-1,cy+radius);y++)
      for(let x=Math.max(0,cx-radius);x<=Math.min(size-1,cx+radius);x++)
        cells[y][x]=!white.includes(Math.max(Math.abs(cx-x),Math.abs(cy-y)));
  }
  for(let i=0;i<size;i++)cells[6][i]=cells[i][6]=!(i%2);
  for(const [x,y] of [[3,3],[size-4,3],[3,size-4]])square(x,y,4,[2,4]);
  square(22,22,2,[1]);
  // L, mask 0, including BCH and format mask.
  const format=0x77c4;
  for(let i=0;i<15;i++){
    const bit=Boolean(format&(1<<i));
    cells[i<6?i:i<8?i+1:size-15+i][8]=bit;
    cells[8][i<8?size-1-i:i===8?7:14-i]=bit;
  }
  cells[size-8][8]=true;
  let index=0, up=true;
  for(let right=size-1;right>0;right-=2){
    if(right===6)right--;
    for(let row=0;row<size;row++){
      const y=up?size-1-row:row;
      for(const x of [right,right-1])if(cells[y][x]===null){
        const bit=(bytes[index>>3]>>(7-index%8))&1;
        cells[y][x]=Boolean(bit^((x+y)%2===0));
        index++;
      }
    }
    up=!up;
  }
  return cells;
}
