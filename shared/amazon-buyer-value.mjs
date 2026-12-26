// Buyer-side, equal-volume comparison. Flow and air figures must refer to
// matching operating points. Do not use seller contribution or launch spend.
import { hundredths, money, percent, atPrice, ceilingText } from './amazon-economics.mjs';

export const buyerBasis = Object.freeze({
  '':'未注明，按假设', scenario:'模拟条件', measured:'同工况实测（用户录入）'
});
export const buyerFields = Object.freeze({
  basis:'对照数据来源', peerPrice:'对照款单价 ($)', taskVolume:'每次输送量 (US gal)', uses:'预计使用次数',
  ourFlow:'本款流量 (GPM)', peerFlow:'对照流量 (GPM)', ourAir:'本款耗气 (SCFM)', peerAir:'对照耗气 (SCFM)',
  airPrice:'每千标准立方英尺气费 ($)', laborHour:'每小时人力价值 ($)', laborShare:'节省时间中可利用的比例 (%)'
});
export const emptyBuyer = () => Object.fromEntries(Object.keys(buyerFields).map(k=>[k,'']));
function invalid(field,message) {
  throw Object.assign(new Error(message), {area:'buyer',field});
}
function valueOf(key,input) {
  if (input == null || (typeof input==='string' && !input.trim())) return '';
  const label = buyerFields[key];
  if (typeof input!=='string' && typeof input!=='number') invalid(key,label+'的格式有误。');
  const raw = String(input).trim();
  if (key==='basis') {
    if (!Object.hasOwn(buyerBasis,raw)) invalid(key,'请核对买家使用条件的来源。');
  } else if (key==='uses') {
    if (!/^\d{1,7}$/.test(raw) || !Number(raw) || Number(raw)>1_000_000)
      invalid(key,'预计使用次数请填 1 到 1,000,000 的整数。');
  } else {
    try { hundredths(raw,label,{positive:['ourFlow','peerFlow','taskVolume','peerPrice'].includes(key), rate:key==='laborShare'}); }
    catch (error) { invalid(key,error.message); }
  }
  return raw;
}
export function normalizeBuyer(input) {
  if (input===undefined) return;
  if (!input || typeof input!=='object' || Array.isArray(input) ||
      Object.keys(input).some(k=>!Object.hasOwn(buyerFields,k))) invalid('basis','买家使用成本字段不正确。');
  const data = emptyBuyer();
  for (const key of Object.keys(data)) data[key]=valueOf(key,input[key]);
  return Object.values(data).some(Boolean) ? data : undefined;
}

const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
function checked(n,field) {
  if (n>maxSafe || n < -maxSafe) invalid(field,'计算结果过大，请核实流量、体积、次数与费用单位。');
  return Number(n);
}
function round(n,d,field='taskVolume') {
  const abs=n<0n ? -n : n;
  const value=(abs*2n+d)/(2n*d);
  return checked(n<0n ? -value : value,field);
}
const ceil = (n,d) => (n+d-1n)/d;
function task(volume,flow,air) {
  if (volume==null || flow==null) return null;
  const v=BigInt(volume), q=BigInt(flow);
  return {
    minutes:round(100n*v,q),
    scf:air==null ? null : round(v*BigInt(air),q)
  };
}
// Round only for presentation. A saving below a cent still matters when
// comparing many uses. Return monetary totals in cents, unit values in $0.0001.
function feasibility(value,den,peerPrice,economics) {
  const floor=economics.minimumPrice;
  const output={ floor, equalPrice:null, landedLimit:null, costGap:null, room:null, state:'waiting' };
  if (value==null || peerPrice==null) return output;
  // Round down (also for negative differences) to keep an extra fraction
  // of a cent out of the price that can be covered in the planned uses.
  const total=BigInt(peerPrice)*den+value;
  const limit=checked(total>=0n ? total/den : -ceil(-total,den),'uses');
  output.equalPrice=limit;
  if (limit<=0) output.state='nonpositive';
  else if (limit>10_000_000_000) output.state='large';
  else if (economics.missing.some(key=>key!=='price')) output.state='fees';
  else {
    const x=economics.amounts;
    const {ceiling,gap}=atPrice({...x,price:limit});
    output.landedLimit=ceiling;
    output.costGap=gap;
    if (x.landed==null) output.state='cost';
    else if (floor==null) output.state='impossible';
    else {
      output.room=limit-floor;
      output.state=output.room>=0 ? 'overlap' : 'apart';
    }
  }
  return output;
}
function outcome(share,labor,air,den,uses,premium,peerPrice,economics,volume) {
  const timeValue=labor*BigInt(share);
  const perUse=timeValue+air;
  const total=uses==null ? null : perUse*BigInt(uses);
  const saving=total==null ? null : round(total,den,'uses');
  const result = {
    share, laborPerUse:round(timeValue*100n,den), airPerUse:round(air*100n,den),
    perUse:round(perUse*100n,den), direction:perUse>0n ? 1 : perUse<0n ? -1 : 0,
    saving, net:null, reached:null, cycles:null, minVolume:null, status:'price',
    feasibility:feasibility(total,den,peerPrice,economics)
  };
  if (premium==null) return result;
  const required=BigInt(premium)*den;
  if (uses!=null) {
    const net=perUse*BigInt(uses)-required;
    result.net=round(net,den,'uses');
    // A small negative value can round to zero. The verdict uses the exact sign.
    result.reached=net>=0n;
  }
  if (required>0n) {
    if (perUse>0n) {
      result.cycles=String(ceil(required,perUse));
      if (uses!=null) {
        const min=ceil(required*volume,total);
        result.minVolume=min>10_000_000_000n?'out-of-range':Number(min);
      }
      result.status='recover';
    } else result.status='unrecovered';
  } else if (perUse<0n) {
    // With a lower purchase price but higher operating cost, report the
    // first whole task at which the initial discount has been exceeded.
    result.cycles=String((-required)/(-perUse)+1n);
    result.status='overtaken';
  } else result.status='no-premium';
  return result;
}

export function estimateBuyer(input,economics) {
  if (!input) return null;
  const price=economics.amounts.price;
  const x={};
  for (const key of Object.keys(buyerFields)) {
    x[key]=key==='basis' ? input[key] : key==='uses' ? Number(input[key])||null : hundredths(input[key],buyerFields[key]);
  }
  const {taskVolume:v,ourFlow:a,peerFlow:b,ourAir:u,peerAir:w,airPrice:p,laborHour:h,laborShare:s,uses,peerPrice}=x;
  const premium=price==null || peerPrice==null ? null : price-peerPrice;
  const ours=task(v,a,u), peer=task(v,b,w);
  const result={ input:x, price, premium, ours, peer, timeDelta:null, airDelta:null,
    selected:null, rows:[], minShare:null, issue:'' };
  const waiting = msg => {result.issue=msg;return result;};
  if (!ours || !peer) return waiting('请填单次输送量和两款同工况的流量。');
  // All physical inputs use hundredths. The common denominator includes
  // minutes to hours (60), basis points (10000) and SCF to thousand SCF.
  const volume=BigInt(v), qa=BigInt(a), qb=BigInt(b);
  const time=volume*(qa-qb);
  const denominator=qa*qb;
  result.timeDelta=round(time*100n,denominator);
  const air=u==null || w==null ? null : volume*(BigInt(w)*qa-BigInt(u)*qb);
  if (air!=null) result.airDelta=round(air,denominator);
  if (p!==0 && (air==null || (p==null && air!==0n)))
    return waiting('请填两款耗气和每千标准立方英尺的实际气费。明确忽略气费时才填 0。');
  if (time!==0n && s!==0 && h==null)
    return waiting('请填小时人力价值。无法节省人工时将可利用比例设为 0。');
  const den=denominator*600000n;
  const airValue=(air??0n)*BigInt(p??0)*6n;
  const labor=time*BigInt(h??0);
  const row=share=>outcome(share,labor,airValue,den,uses,premium,peerPrice,economics,volume);
  if (h!=null || time===0n) result.rows=[0,2500,5000,7500,10000].map(row);
  if (s==null && labor!==0n) result.issue='请填节省时间中可利用的比例，或参考下表的分档结果。';
  else result.selected=row(s??0);
  if (labor>0n && uses!=null && premium!=null) {
    const need=BigInt(premium)*den-airValue*BigInt(uses);
    const threshold=need<=0n ? 0n : ceil(need,labor*BigInt(uses));
    result.minShare=threshold>10000n ? 'unattainable' : Number(threshold);
  }
  return result;
}

export const buyerNote = '同一输送量、介质、吸入条件和排出压力，核对流量与耗气的配对测点。沿用上方计划售价，对照价须同币种、同套装和同运费口径。只比较买家初次购入、可节省的人工和用气费。不含安装、停机、维修及资金成本。';
export const buyerCaution = '两款均按稳定流量估算。节省时间不能转做其他工作时，时间价值按 0% 计。金额按未舍入的单次结果累计，回收次数向上取整。模拟值不能证明买家愿意支付溢价。';
export const buyerHeaders = ['可利用时间占比','每次人工差','每次气费差','每次合计节省','累计节省','扣除购入差价后','次数判断'];
export const buyerPriceHeaders = ['可利用时间占比','买家等成本价','卖家达标底价','两价之差','等成本价下的到仓上限'];
export const buyerPriceNote = '买家等成本价为对照购入价加预计次数内的人工和用气净节省，向下取到美分。卖家底价沿用基准费用、到仓成本和目标贡献率，向上取到美分。需按同一套费用口径比较。这两条线不代表市场成交价，也未计入首批固定投入。';
const physical = n=>n==null ? '待补充' : (n<0?'−':'')+(Math.abs(n)/100).toFixed(2);
function precise(n,direction=0) {
  if (n===0 && direction!==0) return (direction<0?'负':'正')+'，不足 $0.0001';
  const v=Math.abs(n);
  return (n<0?'−':'')+'$'+Math.floor(v/10000)+'.'+String(v%10000).padStart(4,'0');
}
export function buyerStatus(row) {
  if (!row) return '待补条件';
  if (row.status==='price') return '待补两款价格';
  if (row.status==='unrecovered') return '靠本项无法收回';
  if (row.status==='no-premium') return '无需补回差价';
  return row.status==='overtaken' ? '从第 '+row.cycles+' 次起总成本更高' : '第 '+row.cycles+' 次收回';
}
export function buyerRows(result) {
  return result.rows.map(row=>[percent(row.share),precise(row.laborPerUse),precise(row.airPerUse),
    precise(row.perUse,row.direction),money(row.saving),buyerNet(row),buyerStatus(row)]);
}
export function buyerNet(row) {
  if (row?.net==null) return '待补充';
  return !row.net && !row.reached ? '仍差不足 $0.01' : money(row.net);
}
export function buyerPriceRows(result) {
  return result.rows.map(({share,feasibility:f})=>[
    percent(share),money(f.equalPrice),f.state==='impossible'?'无法达标':money(f.floor),
    money(f.room),f.state==='nonpositive'?'无正售价':f.state==='large'?'超出范围':ceilingText(f.landedLimit)
  ]);
}
export function buyerPriceSummary(result) {
  const f=result.selected?.feasibility;
  if (!f || f.state==='waiting') return '';
  const prefix='买家等成本价 '+money(f.equalPrice)+'。';
  if (f.state==='nonpositive') return prefix+'在预计次数下，没有正售价能让本款总成本不高于对照款。';
  if (f.state==='large') return prefix+'超出本工具售价范围，请核实单位。';
  if (f.state==='fees') return prefix+'请补齐基准费用和目标贡献率再比较。';
  const limit=f.landedLimit<0 ? ceilingText(f.landedLimit) : '在此售价下，到仓上限 '+money(f.landedLimit);
  if (f.state==='cost') return prefix+limit+'。未填到仓成本，暂不判断两价是否有重叠。';
  if (f.state==='impossible') return prefix+limit+'。按当前费用结构，卖家无法靠调价达标。';
  const floors='卖家达标底价 '+money(f.floor)+'。';
  const room=f.room<0 ? '两价相差 '+money(-f.room)+'，没有重叠。' :
    '同时满足两项条件的试算区间为 '+money(f.floor)+' 至 '+money(f.equalPrice)+'。';
  const correction=f.costGap<0 && f.landedLimit>=0 ? '到仓成本需降低至少 '+money(-f.costGap)+'。' : '';
  return prefix+floors+room+limit+'。'+correction;
}
export function buyerPerformance(result) {
  const { input:x, ours, peer }=result;
  return [
    ['含相同费用的购入价',money(result.price),money(x.peerPrice)],
    ['流量 (GPM)',physical(x.ourFlow),physical(x.peerFlow)],
    ['耗气 (SCFM)',physical(x.ourAir),physical(x.peerAir)],
    ['每次输送时间 (分钟)',physical(ours?.minutes),physical(peer?.minutes)],
    ['每次用气量 (SCF)',physical(ours?.scf),physical(peer?.scf)]
  ];
}
export function buyerAssumptions(result) {
  const {input:x}=result;
  return buyerBasis[x.basis]+'。单次 '+physical(x.taskVolume)+' 美制加仑，使用 '+
    (x.uses??'待补充')+' 次。气费 '+money(x.airPrice)+' / 千 SCF，人工 '+money(x.laborHour)+
    ' / 小时，节省时间中可利用的比例 '+percent(x.laborShare)+'。';
}
export function buyerSummary(result) {
  const {premium,selected:row,minShare,timeDelta,airDelta,issue}=result;
  const parts=[];
  if (premium==null) parts.push('需补齐本款和对照款购入价。');
  else if (premium===0) parts.push('两款同价。');
  else parts.push('本款购入时'+(premium>0?'多花 ':'少花 ')+money(Math.abs(premium))+'。');
  if (timeDelta!=null) parts.push('每次节省 '+physical(timeDelta)+' 分钟'+
    (airDelta==null?'':'、'+physical(airDelta)+' SCF')+'。负数表示本款多用。');
  if (row) {
    parts.push('每次合计节省 '+precise(row.perUse,row.direction)+'，'+buyerStatus(row)+'。');
    if (row.net!=null) parts.push('预计次数内扣除购入差价后 '+buyerNet(row)+'。');
    else if (!result.input.uses) parts.push('填预计使用次数后可看累计节省。');
    if (row.minVolume!=null) parts.push(row.minVolume==='out-of-range' ? '折算每次所需输送量已超出输入范围。' :
      '若流量和耗气持续不变，按预计次数收回差价，每次需输送至少 '+physical(row.minVolume)+' 美制加仑。');
  }
  if (minShare==='unattainable') parts.push('按预计次数，即使省下的时间全部可利用也无法抵消差价。');
  else if (minShare!=null) parts.push('按预计次数，至少要有 '+percent(minShare)+' 的时间差能转化为有效工时，才不增加买家总成本。');
  if (issue) parts.push(issue);
  return parts.join('');
}
