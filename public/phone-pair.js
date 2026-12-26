import {dialog,esc,request} from './workspace-ui.js';
import {icon} from './icons.js';

const send=(route='',data)=>request('/api/phone-review'+route,{
  headers:{'X-Doufeng-Phone':'1'},...(data?{method:'POST',body:JSON.stringify(data)}:{})
});
function qr(matrix){
  const d=matrix.flatMap((row,y)=>row.map((dark,x)=>dark?`M${x+4} ${y+4}h1v1h-1z`:'')).join('');
  return `<svg role="img" aria-label="手机临时配对二维码" viewBox="0 0 37 37" shape-rendering="crispEdges"><path fill="#102e26" d="${d}"/></svg>`;
}
const hero=(title,caption)=>`<div class="pp-top"><div>${icon('shield',21)}</div><div><strong>${title}</strong><p>${caption}</p></div></div>`;
function markup(s,pickup){
  if(!s.active)return `${pickup?
    hero('只取这条送审稿','「'+esc(s.account)+'」的《'+esc(pickup.title)+'》。仅共享已保存的原片、封面、文案与核对提示。不能审批或投稿。已保存到手机的副本无法收回。'):
    hero('在手机上看成片、审稿','仅共享「'+esc(s.account)+'」的 AI 待审稿、七日数据、最近三篇复盘和今日建议。收稿只存到本机，手机不能投稿。')}
    ${s.networks.length?`<label class="pp-field">与手机同一网络的电脑网卡
      <select name="network">${s.networks.map(n=>`<option value="${esc(n.address)}">${esc(n.name)} · ${esc(n.address)}</option>`).join('')}</select>
    </label>
    <p>确认后会在所选网卡临时开放一个随机端口。请确保电脑与手机在同一可信私网。配对码 2 分钟内有效，配对后仅限一台手机，${pickup?5:15} 分钟自动断开。</p>
    <label class="pp-check"><input type="checkbox" name="consent"><span>这是可信的私人网络。我了解局域网 HTTP 传输未加密，公共 Wi-Fi 下请勿开启。</span></label>
    <button class="button button-green" type="button" data-open disabled>生成临时配对码 ${icon('right',16)}</button>`:
    `<p>暂未找到可用的 IPv4 私网地址。请先连接家庭 Wi-Fi 或可信局域网，再重新检测。</p><button class="button button-light" type="button" data-refresh>重新检测</button>`}`;
  const conflict=s.pickupId!==pickup?.id;
  return `${conflict?
    hero(s.pickupId?'已有其他取件连接':'已有审稿连接','本次未共享新内容。需要切换时，请先结束原连接。'):
    (pickup?hero('取件 · '+esc(pickup.title),'仅限这一稿，不能审批或投稿。关闭本弹窗会保留临时连接。'):'')+(s.paired?
    pickup?'<p>手机已连接。请在手机页面接收原片和封面，取件后及时断开。</p>':
    hero('手机已连接 · '+esc(s.account),'关闭本弹窗会保留临时连接。换账号或手动断开后，手机需要重新配对。')+`<p>请保留手机浏览器页面。刷新电脑端首页或审稿页即可查看最新收稿结果。</p>`:
    `<div class="pp-code">${qr(s.qr)}<div><strong>用手机相机扫码</strong><p>保持同一 Wi-Fi，扫码后点「连接工作台」。请勿转发二维码。</p>
    <p>也可以手动打开以下地址，输入配对码。</p><code>${esc(s.url)}</code><b>${esc(s.pin.slice(0,4))} ${esc(s.pin.slice(4))}</b></div></div>
    <p>若无法访问，请检查是否选对电脑网卡，或网络是否禁止设备间互访。</p>`)}
    <div class="pp-row"><span><i></i><time></time> 后${s.paired?'断开':'失效'}</span><button class="button button-light" type="button" data-end>${s.paired?'断开连接':'关闭配对'}</button></div>`;
}

export function openPair(pickup=null){
  const dlg=dialog(pickup?'手机取件':'手机审稿','<div class="pp"><section>正在读取连接状态…</section><p role="alert"></p></div>');
  const box=dlg.querySelector('section'),error=dlg.querySelector('[role=alert]');
  let state,timer,poll,serial=0;
  const stop=()=>{clearInterval(timer);clearTimeout(poll);};
  dlg.addEventListener('close',()=>{serial++;stop();},{once:true});
  async function update(route='',data){
    const seq=++serial;
    stop();
    try{
      const next=await send(route,data);
      if(!dlg.open||seq!==serial)return;
      const keep=next.active&&state?.active&&state.paired===next.paired&&state.account===next.account&&state.pin===next.pin&&state.pickupId===next.pickupId;
      state=next;
      if(!keep)box.innerHTML=markup(next,pickup);
      error.textContent='';
      if(next.active){
        const expires=Date.now()+next.ttl;
        const tick=()=>{
          const t=Math.max(0,Math.ceil((expires-Date.now())/1000));
          box.querySelector('time').textContent=Math.floor(t/60)+' 分 '+String(t%60).padStart(2,'0')+' 秒';
        };
        tick();
        timer=setInterval(tick,500);
        poll=setTimeout(()=>void update(),Math.min(next.ttl+50,2500));
      }
    }catch(e){
      if(!dlg.open||seq!==serial)return;
      error.textContent=e.message+' 请重新核对连接状态。';
      state=null;
      box.innerHTML='<button type="button" class="button button-light" data-refresh>重新检测</button>';
    }
  }
  box.onchange=event=>{
    if(event.target.name==='consent')box.querySelector('[data-open]').disabled=!event.target.checked;
  };
  box.onclick=event=>{
    const btn=event.target.closest('button');
    if(!btn||btn.disabled)return;
    btn.disabled=true;
    if(btn.hasAttribute('data-open'))void update(pickup?'/pickup':'/open',{account:state.account,address:box.querySelector('select').value,consent:box.querySelector('input').checked,
      ...(pickup?{id:pickup.id,revision:pickup.revision}:{})});
    else if(btn.hasAttribute('data-end'))void update('/close',{});
    else void update();
  };
  void update();
}

document.addEventListener('click',event=>{
  if(event.target.closest('[data-phone-pair]')&&!document.querySelector('dialog[open] .pp'))openPair();
});
