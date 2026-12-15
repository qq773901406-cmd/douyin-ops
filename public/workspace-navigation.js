import {icon} from './icons.js';
import {esc} from './workspace-ui.js';

// One catalog for the rail, breadcrumbs and the tool picker. Old names remain searchable.
export const primary=['home','autopilot','publish','advisor','knowledge'];
export const analysisTabs={today:'选题建议',plans:'内容计划',reviews:'作品复盘',account:'账号数据',experiments:'开场实验'};
const catalog=[
  ['home','今天','home','总览 运营总览 首页 待办 一句话运营 手机审稿'],
  ['autopilot','创作与审稿','autopilot','AI 自主运营 成片 审核 创作策略 钉钉运营管家 创作记录'],
  ['growth','连载与投票','autopilot','涨粉实验室 系列 落日海岸 评论投票 观众共创'],
  ['douyin','图文作品','autopilot','抖音工作台 原创图文 新建图文 图文草稿'],
  ['video','视频制作','autopilot','视频制作台 剪辑'],
  ['ideas','选题与脚本','autopilot','文案'],
  ['publish','发布与排期','publish','发布计划 排程 日历 发布草稿'],
  ['automation','自动发布','publish','每日自动发布 定时发布 发布队列'],
  ['production','每日生产','publish','每日自动生产 自动制作'],
  ['operations','运营任务','publish','运营任务中心 定时任务 调度'],
  ['advisor','涨粉分析','advisor','涨粉决策 选题建议 今日决策 选题与评论 评论需求 热门 爆款 同步作品 周报'],
  ['advisor','内容计划','advisor','明天 安排 待审计划 一句话运营','plans'],
  ['advisor','作品复盘','advisor','24 小时 72 小时 24h 72h 表格 导入 CSV 补录 降频','reviews'],
  ['growth','账号数据','advisor','涨粉实验室 账号粉丝记录 七日数据 记录粉丝数','account'],
  ['advisor','开场实验','advisor','A/B AB 实验 对照 开场测试','experiments'],
  ['knowledge','内容库','knowledge','记录 素材 归档'],
  ['comments','评论回复','knowledge','评论管理'],
  ['shop','电商选品','knowledge','商品'],
  ['research','推荐流研究','knowledge','采集 竞品'],
  ['remix','爆款拆解','knowledge','参考'],
  ['insights','作品曲线','advisor','作品复盘 观测曲线 图文复盘'],
  ['tracking','效果追踪','advisor','手动复盘 数据回采'],
  ['account','账号诊断','workspace','抖音账号 诊断'],
  ['tools','抖音官方工具','workspace','抖音工作台 CLI 工具箱 授权 登录'],
  ['data','数据管理','workspace','备份 回收站 恢复'],
  ['superagent','AI 开发代理','workspace','钉钉 Superagent'],
  ['live','应用接入','workspace','连接器 WorkBuddy MCP'],
  ['settings','账号与设置','workspace','个人 设置 偏好']
].map(([page,title,group,aliases,section=''])=>({page,title,group,aliases,section}));
export const navNames=Object.fromEntries(catalog.filter(x=>!x.section).map(x=>[x.page,x.title]));
const subpages={autopilot:['growth','douyin','video','ideas'],publish:['automation','production','operations'],knowledge:['comments','shop','research','remix']};
export const sectionFor=(page,key)=>catalog.find(x=>x.page===page&&x.section===key)?.section||'';
export function navigation(page,section){
  const entry=catalog.find(x=>x.page===page&&x.section===sectionFor(page,section));
  const current=entry?.group||'workspace';
  const items=primary.map(key=>{
    const active=key===current,sub=active?subpages[key]:null;
    const exact=active&&!sub?.includes(page);
    return `<button class="nav-item${active?' active':''}" type="button" data-page="${key}" title="${navNames[key]}" aria-label="${navNames[key]}"${exact?' aria-current="page"':''}>
      <span class="nav-icon">${icon(key,19)}</span>${navNames[key]}</button>${sub?
        `<div class="nav-children">${sub.map(id=>`<button type="button" data-page="${id}"${page===id?' aria-current="page"':''}>${navNames[id]}</button>`).join('')}</div>`:''}`;
  }).join('');
  return items+`<div class="nav-rule"></div><button type="button" class="nav-item${current==='workspace'?' active':''}" aria-haspopup="dialog" data-open-search title="全部工具" aria-label="全部工具"><span class="nav-icon">${icon('layers',19)}</span>全部工具</button>`;
}

const normalize=value=>value.normalize('NFKC').toLowerCase().replace(/[\s/、与·]/gu,'');
export function findTools(term=''){
  const query=normalize(term);
  return catalog.filter(x=>!query||normalize(x.title+' '+x.aliases).includes(query))
    .sort((a,b)=>Number(normalize(b.title)===query)-Number(normalize(a.title)===query));
}
export function toolList(term=''){
  const tools=findTools(term);
  if(!tools.length)return '';
  const groupNames={autopilot:'创作',publish:'发布',advisor:'涨粉',knowledge:'内容与研究',workspace:'账号与工具'};
  const tile=({page,title,section})=>`<button type="button" data-destination="${page}" data-section="${section}">${icon(({plans:'publish',account:'account',experiments:'advisor',reviews:'tracking'})[section]||page,16)}${esc(title)}</button>`;
  const group=(label,items)=>`<section><h3>${label}</h3><div class="tool-grid">${items.map(tile).join('')}</div></section>`;
  if(term.trim())return group('匹配的功能',tools);
  return Object.entries(groupNames).map(([name,label])=>group(label,tools.filter(x=>x.group===name))).join('');
}
export function analysisNav(tab,pending=0){
  return `<div class="ad-tabs" role="group" aria-label="涨粉功能">${Object.entries(analysisTabs).map(([key,label])=>{
    const destination=key==='account'?'data-go="growth" data-section="account"':
      tab==='account'?`data-go="advisor" data-section="${key}"`:'data-adv="tab"';
    return `<button type="button" ${destination} data-key="${key}" aria-pressed="${tab===key}">${label}${key==='plans'&&pending?' ('+pending+')':''}</button>`;
  }).join('')}</div>`;
}
