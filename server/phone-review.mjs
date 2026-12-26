import {createServer} from 'node:http';
import {networkInterfaces} from 'node:os';
import {isIPv4} from 'node:net';
import {readFile} from 'node:fs/promises';
import {finished} from 'node:stream/promises';
import {createHmac,randomBytes,randomInt,timingSafeEqual} from 'node:crypto';
import {phoneQr} from './phone-qr.mjs';
import {compactThreshold,phoneVideoPreview} from './phone-video.mjs';
import {readCreatorPickup} from './douyin-creator-package.mjs';

const pairMs=2*60_000, reviewMs=15*60_000, pickupMs=5*60_000;
const files=new Map([
  ['/', ['phone.html','text/html; charset=utf-8']],
  ['/phone.js',['phone.js','text/javascript; charset=utf-8']],
  ['/phone.css',['phone.css','text/css; charset=utf-8']]
]);
const validId=id=>typeof id==='string'&&/^[a-f0-9-]{36}$/.test(id);
const small=(v,n=90)=>typeof v==='string'?v.slice(0,n):'';
const count=v=>Number.isSafeInteger(v)&&v>=0?v:null;
const fail=(status,message)=>Object.assign(new Error(message),{status,phoneError:true});
const denied=()=>fail(403,'未获授权，请在电脑端重新配对。');
const unavailable=()=>fail(409,'稿件或账号有变化，请刷新核对。');
const unavailableResult=()=>fail(422,'本次审稿结果需核实。请在电脑端查看创作记录，勿重复提交。');
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length===b.length&&
  Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const ipNum=ip=>ip.split('.').reduce((n,octet)=>(n<<8)|Number(octet),0);
function privateIp(ip) {
  return isIPv4(ip)&&/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);
}

// Do not accept hostnames, a wildcard address, arbitrary NICs, or a routed public peer.
export function phoneNetworks(interfaces=networkInterfaces()){
  const networks=[];
  for(const [name,rows] of Object.entries(interfaces)){
    for(const {family,internal,address,netmask} of rows||[]){
      if(family!=='IPv4'||internal||!privateIp(address)||!isIPv4(netmask))continue;
      const mask=ipNum(netmask)>>>0;
      const bits=mask.toString(2);
      if(bits.length!==32||!/^1{8,30}0+$/.test(bits))continue;
      networks.push({name,address,netmask});
    }
  }
  return networks;
}
function allowedPeer(network,peer){
  if(network.address==='127.0.0.1')return peer==='127.0.0.1';
  return privateIp(peer)&&((ipNum(network.address)^ipNum(peer))&ipNum(network.netmask))===0;
}
function originCheck(req,origin,strict=false){
  const h=req.headers;
  const cross=h['sec-fetch-site']&&h['sec-fetch-site']!=='same-origin';
  if(h.host!==origin.slice(7)||((strict||h.origin!==undefined)&&h.origin!==origin)||(strict&&cross)||
    h.forwarded||h['x-forwarded-for']||h['x-forwarded-host'])throw denied();
}
function json(res,status,data){
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  res.end(JSON.stringify(data));
}
function error(res,e){
  if(!res.headersSent)json(res,e?.phoneError?e.status:500,{ok:false,message:e?.phoneError?e.message:'暂时无法完成操作，请在电脑端核对状态。'});
}
async function body(req,keys){
  if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||''))throw denied();
  const chunks=[];
  let bytes=0;
  for await(const chunk of req){
    bytes+=chunk.length;
    if(bytes>4096)throw fail(413,'内容太长。');
    chunks.push(chunk);
  }
  let input;
  try{input=JSON.parse(Buffer.concat(chunks).toString());}catch{throw fail(400,'请求格式无效。');}
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!keys.includes(k)))throw fail(400,'请求参数无效。');
  return input;
}
const signedRevision=(s,ledger)=>createHmac('sha256',s.token).update(JSON.stringify([ledger.revision,ledger.since])).digest('base64url');
const pending=(s,ledger)=>ledger.value.runs.filter(r=>r.account===s.account&&r.status==='review'&&validId(r.id)&&r.content&&
  (!ledger.since||!r.day||r.day>=ledger.since||Date.parse(r.finishedAt)>=Date.parse(ledger.since+'T00:00:00+08:00')));
function summary(s,ledger,advice){
  const growth=ledger.value.growth?.find(g=>g.account===s.account);
  const advisor=advice?.account===s.account?advice:null;
  const week=growth?.weeks?.at(-1)??advisor?.weekly;
  return {
    account:s.account,revision:signedRevision(s,ledger),
    week:week?.end?{end:small(week.end,10),plays:count(week.plays),visits:count(week.visits),net:Number.isSafeInteger(week.net)?week.net:null}:null,
    advice:advisor?.decision?{title:small(advisor.decision.title),reason:small(advisor.decision.reason,220),hook:small(advisor.decision.hook,120)}:null,
    works:Array.isArray(advisor?.works)?advisor.works.slice(0,3).map(row=>({
      title:small(row.title),
      windows:[24,72].map(hour=>{
        const sample=row['h'+hour],status=row['status'+hour];
        return {hour,status:['pending','due','missed','captured'].includes(status)?status:'',
          plays:count(sample?.plays),followers:count(sample?.followers),
          perK:Number.isFinite(sample?.perK)?sample.perK:null};
      })
    })):[],
    runs:pending(s,ledger).map(r=>({
      id:r.id,title:small(r.content.title),caption:small(r.content.caption,5000),
      tags:Array.isArray(r.content.tags)?r.content.tags.filter(t=>typeof t==='string').slice(0,10).map(t=>t.slice(0,70)):[],
      flags:Array.isArray(r.flags)?r.flags.filter(t=>typeof t==='string').slice(0,6).map(t=>t.slice(0,200)):[],
      video:!!r.checksums?.video,poster:!!r.checksums?.poster
    }))
  };
}

// An independent, short-lived HTTP server. No main-server routing, cookies,
// filesystem parameters, browser credentials or platform methods are reachable.
export function createPhoneReview({autopilot,workspace,advisor,now=Date.now,networks=phoneNetworks,preview=phoneVideoPreview}){
  let active=null,starting=false;
  const account=async()=>(await workspace.read()).value.account;
  const records=async s=>{
    const [ledger,since]=await Promise.all([autopilot.store.read(),autopilot.reviewSince?.(s.account)]);
    return {value:ledger.value,revision:ledger.revision,since:since||''};
  };
  function forgetPreview(s){
    s.cached?.controller.abort();
    delete s.cached;
  }
  async function compact(s,run,bytes){
    if(bytes.length<compactThreshold)return bytes;
    const key=run.id+':'+run.checksums.video;
    if(s.cached?.key!==key){
      forgetPreview(s);
      const controller=new AbortController();
      const result=Promise.resolve().then(()=>preview(bytes,controller.signal)).catch(()=>null);
      s.cached={key,controller,result};
    }
    const cached=s.cached,copy=await cached.result;
    if(cached!==s.cached||!live(s))throw unavailable();
    return Buffer.isBuffer(copy)&&copy.length>0&&copy.length<bytes.length?copy:bytes;
  }
  async function prepareFirst(s){
    // Only after the user explicitly opened pairing on the computer. There
    // is still no media delivery until the paired phone asks for this draft.
    const ledger=await records(s);
    const first=pending(s,ledger)[0];
    if(!first||!live(s)||s.cached||!/^[0-9a-f]{64}$/.test(first.checksums?.video||''))return;
    await ensure(s);
    const {bytes}=await autopilot.file(first.id,'video',first.checksums.video);
    if(!live(s)||s.cached||bytes.length<compactThreshold)return;
    const latest=await records(s);
    if(latest.revision!==ledger.revision||latest.since!==ledger.since)return;
    await ensure(s);
    if(!s.cached)await compact(s,first,bytes);
  }
  function close(s=active){
    if(!s||s!==active)return;
    active=null;
    clearInterval(s.timer);
    forgetPreview(s);
    s.transfer?.abort();
    s.key=s.pin=s.token='';
    s.server.close();
    s.server.closeAllConnections();
  }
  function live(s){
    return s===active&&s.expires>now();
  }
  async function ensure(s){
    if(!live(s)||await account()!==s.account||
        (s.pickup&&(await autopilot.automation.store.read()).revision!==s.pickup.revision)||!live(s)){
      close(s);
      throw denied();
    }
  }
  const ttl=s=>Math.max(0,s.expires-now());
  async function inbox(s){
    const ledger=await records(s);
    let advice;
    try{if(advisor)advice=await advisor.snapshot();}catch{/* Optional local insights are independent of the review ledger. */}
    await ensure(s);
    return {ok:true,ttl:ttl(s),...summary(s,ledger,advice)};
  }
  async function pickupRequest(s,res,kind){
    if(s.transfer)throw fail(429,'请等本次取件结束。');
    if(kind!==undefined&&!['video','poster'].includes(kind))throw unavailable();
    const controller=s.transfer=new AbortController();
    const stop=()=>controller.abort();
    res.once('close',stop);
    try{
      const {info,bytes}=await readCreatorPickup(autopilot,{...s.pickup,kind},controller.signal);
      await ensure(s);
      if(controller.signal.aborted)return;
      if(!kind)return json(res,200,{ok:true,ttl:ttl(s),pickup:info});
      res.writeHead(200,{'Content-Type':kind==='video'?'video/mp4':'image/png','Content-Length':bytes.length});
      res.end(bytes);
      await finished(res,{cleanup:true});
    }catch(e){
      if(controller.signal.aborted)return;
      if(e.status===429)throw fail(429,'素材正在核对，请稍后再试。');
      res.once('finish',()=>close(s));
      throw fail(409,'取件内容有变化，请在电脑重新核对。');
    }finally{
      res.off('close',stop);
      s.transfer=null;
    }
  }
  async function handle(s,req,res){
    res.setHeader('Cache-Control','private, no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','same-origin');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy',"default-src 'none'; base-uri 'none'; script-src 'self'; style-src 'self'; img-src blob:; media-src blob:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'");
    const route=req.url,peer=req.socket.remoteAddress;
    if(!live(s)||!allowedPeer(s.network,peer)||(s.peer&&s.peer!==peer))throw denied();
    originCheck(req,s.origin,req.method==='POST');
    if(req.method==='GET'&&files.has(route)){
      const [name,type]=files.get(route);
      const bytes=await readFile(new URL('../public/'+name,import.meta.url));
      res.writeHead(200,{'Content-Type':type});
      return res.end(bytes);
    }
    if(req.method!=='POST'||!['/pair','/inbox','/leave','/ping',...(s.pickup?['/take']:['/media','/review'])].includes(route))
      throw fail(404,'无此功能。');
    if(route==='/pair'){
      const {code}=await body(req,['code']);
      await ensure(s);
      if(s.peer||s.attempts>=5)throw denied();
      if(!same(code,s.key)&&!same(code,s.pin)){
        if(++s.attempts===5)res.once('finish',()=>close(s));
        throw fail(401,s.attempts===5?'配对次数已用完，请重新开启。':'配对码无效，请核对电脑上的数字。');
      }
      s.peer=peer;
      s.pin=s.key='';
      s.token=randomBytes(32).toString('base64url');
      s.expires=now()+(s.pickup?pickupMs:reviewMs);
      return json(res,200,{ok:true,token:s.token,ttl:ttl(s)});
    }
    if(!s.peer||!s.token||!same(req.headers.authorization,'Bearer '+s.token))throw denied();
    const input=await body(req,route==='/media'?['id','kind','revision']:route==='/review'?['id','decision','note','revision']:
      route==='/take'?['kind']:[]);
    await ensure(s);
    if(route==='/ping')return json(res,200,{ok:true,ttl:ttl(s)});
    if(route==='/leave'){
      res.once('finish',()=>close(s));
      return json(res,200,{ok:true});
    }
    if(s.pickup){
      if(route==='/inbox')return pickupRequest(s,res);
      if(route==='/take'&&['video','poster'].includes(input.kind))return pickupRequest(s,res,input.kind);
      throw fail(400,'请选择原片或封面。');
    }
    if(route==='/inbox')return json(res,200,await inbox(s));
    const ledger=await records(s);
    const run=pending(s,ledger).find(r=>r.id===input.id);
    if(!run||!same(input.revision,signedRevision(s,ledger)))throw unavailable();
    if(route==='/media'){
      if(!['poster','video'].includes(input.kind)||!run.checksums?.[input.kind])throw unavailable();
      if(s.media>=2)throw fail(429,'正在读取素材，请稍后重试。');
      s.media++;
      try{
        const {bytes}=await autopilot.file(run.id,input.kind,run.checksums[input.kind]);
        await ensure(s);
        const video=input.kind==='video';
        const payload=video&&req.headers['x-doufeng-preview']==='compact'?await compact(s,run,bytes):bytes;
        const latest=await records(s);
        await ensure(s);
        if(!same(input.revision,signedRevision(s,latest)))throw unavailable();
        res.writeHead(200,{'Content-Type':video?'video/mp4':'image/png','Content-Length':payload.length,
          ...(video?{'X-Doufeng-Preview':payload===bytes?'original':'compact','X-Doufeng-Original-Size':bytes.length}:{})});
        return res.end(payload);
      }finally{s.media--;}
    }
    if(!['accept','reject'].includes(input.decision)||typeof input.note!=='string'||input.note.length>500)throw fail(400,'请检查审稿选项或意见。');
    await ensure(s);
    if(s.busy)throw unavailable();
    s.busy=true;
    try{
      await autopilot.review({id:run.id,decision:input.decision,note:input.note},ledger.revision);
      const {value}=await autopilot.store.read();
      const updated=value.runs.find(r=>r.id===run.id&&r.account===s.account);
      if(updated?.status!==(input.decision==='accept'?'accepted':'rejected'))throw unavailableResult();
      forgetPreview(s);
      return json(res,200,await inbox(s));
    }catch(e){
      if([409,428].includes(e.status))throw unavailable();
      throw unavailableResult();
    }finally{s.busy=false;}
  }
  async function open(input,pickup=false){
    if(starting||active)throw fail(409,'已有配对，请先关闭。');
    starting=true;
    try{
      const network=networks().find(n=>n.address===input.address);
      const owner=await account();
      if(!owner||input.account!==owner||!network||input.consent!==true)throw fail(400,'请确认当前账号和可信的家庭网络。');
      const s={account:owner,network,key:randomBytes(16).toString('base64url'),pin:String(randomInt(10000000,100000000)),
        attempts:0,peer:'',token:'',media:0,busy:false,expires:now()+pairMs};
      if(pickup){
        if(!validId(input.id)||typeof input.revision!=='string'||!input.revision)throw unavailable();
        const ticket={id:input.id,revision:input.revision,account:owner};
        try{
          const {stamp}=await readCreatorPickup(autopilot,ticket,AbortSignal.timeout(30_000));
          s.pickup={...ticket,stamp};
        }catch(e){
          if(e.status===429)throw fail(429,'素材正在核对，请稍后再试。');
          throw fail(409,'无法核对当前送审稿，请重新打开预览。');
        }
        if(await account()!==owner)throw unavailable();
      }
      s.server=createServer({requestTimeout:12_000,headersTimeout:8_000,keepAliveTimeout:4_000,maxHeaderSize:8192},
        (req,res)=>{void handle(s,req,res).catch(e=>error(res,e));});
      s.server.maxConnections=12;
      s.server.setTimeout(30_000);
      await new Promise((resolve,reject)=>{
        s.server.once('error',()=>reject(fail(409,'无法打开这张网卡，请核对网络后重试。')));
        s.server.listen({host:network.address,port:0,exclusive:true},resolve);
      });
      s.origin='http://'+network.address+':'+s.server.address().port;
      active=s;
      s.server.on('error',()=>close(s));
      s.server.unref();
      s.timer=setInterval(()=>{
        if(!live(s))return close(s);
        if(s.checking)return;
        s.checking=true;
        void ensure(s).catch(()=>close(s)).finally(()=>{s.checking=false;});
      },2000);
      s.timer.unref();
      if(!s.pickup)void prepareFirst(s).catch(()=>{}); // Foreground requests validate again.
    }finally{starting=false;}
  }
  async function status(){
    const owner=await account();
    const s=active;
    if(s&&(!live(s)||owner!==s.account))close(s);
    if(!active)return {ok:true,active:false,account:owner,networks:networks().map(({name,address})=>({name,address}))};
    return {ok:true,active:true,account:s.account,paired:!!s.peer,ttl:ttl(s),address:s.network.address,
      ...(s.pickup?{pickupId:s.pickup.id}:{}),
      ...(!s.peer?{url:s.origin+'/',pin:s.pin,qr:phoneQr(s.origin+'/#'+s.key)}:{})};
  }
  async function local(req,res,url){
    try{
      const h=req.headers;
      if(!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(h.host)||!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)||
        h['x-doufeng-phone']!=='1'||url.search)throw denied();
      originCheck(req,'http://'+h.host,req.method==='POST');
      if(h['sec-fetch-site']&&h['sec-fetch-site']!=='same-origin')throw denied();
      const route=url.pathname.slice('/api/phone-review'.length);
      if(req.method==='POST'&&route==='/open')await open(await body(req,['address','account','consent']));
        else if(req.method==='POST'&&route==='/pickup')await open(await body(req,['address','account','consent','id','revision']),true);
      else if(req.method==='POST'&&route==='/close'){await body(req,[]);close();}
      else if(req.method!=='GET'||route!=='')throw fail(404,'无此功能。');
      json(res,200,await status());
    }catch(e){error(res,e);}
  }
  return {local,close:()=>close()};
}
