import test from 'node:test';
import assert from 'node:assert/strict';
import { newAssessment, analyzeAssessment, parseAssessment } from '../shared/amazon-assessment.mjs';
import { exampleInputs } from '../shared/amazon-economics.mjs';
import { normalizeBuyer, buyerPerformance, buyerRows, buyerStatus, buyerSummary, buyerNet } from '../shared/amazon-buyer-value.mjs';
import { buyerPriceSummary, buyerPriceRows } from '../shared/amazon-buyer-value.mjs';
import { assessmentMarkdown } from '../shared/amazon-markdown.mjs';
import { compareAssessments, portfolioMarkdown } from '../shared/amazon-portfolio.mjs';

const sample = { basis:'scenario', peerPrice:'138.90', taskVolume:'55', uses:100,
  ourFlow:'7.1',peerFlow:6,ourAir:8,peerAir:8,airPrice:'.30',laborHour:30,laborShare:50 };
const raw=(changes={},price='199')=>({...newAssessment('2026-12-26'),title:'泵',variant:'PP',
  inputs:{...exampleInputs,price,landed:'60'},buyer:{...sample,...changes}});
const scenario=(changes,price)=>analyzeAssessment(raw(changes,price)).buyer;

test('buyer compares the same workload and sums before rounding cents and whole jobs', () => {
  const b=scenario();
  assert.deepEqual(b.ours,{minutes:775,scf:6197});
  assert.deepEqual(b.peer,{minutes:917,scf:7333});
  assert.deepEqual([b.premium,b.timeDelta,b.airDelta,b.minShare],[6010,142,1136,8416]);
  assert.deepEqual([b.selected.perUse,b.selected.saving,b.selected.net,b.selected.reached],[3585,3585,-2425,false]);
  assert.deepEqual(b.rows.map(r=>[r.share,r.net,r.cycles]),[
    [0,-5976,'17633'],[2500,-4201,'333'],[5000,-2425,'168'],[7500,-650,'113'],[10000,1125,'85']
  ]);
  assert.equal(scenario({uses:167}).selected.reached,false);
  assert.equal(scenario({uses:168}).selected.reached,true);
  assert.equal(scenario({laborShare:'84.15'}).selected.reached,false);
  assert.equal(scenario({laborShare:'84.16'}).selected.reached,true);
  assert.deepEqual(buyerRows(b)[2],['50.00%','$0.3550','$0.0034','$0.3585','$35.85','−$24.25','第 168 次收回']);
  assert.deepEqual(buyerPerformance(b).at(-1),['每次用气量 (SCF)','61.97','73.33']);
  assert.match(buyerSummary(b),/至少要有 84\.16%/);
});

test('equal goods, free resources and an explicitly unstaffed process remain different from missing figures', () => {
  const same=scenario({ourFlow:6,ourAir:8,airPrice:'',laborShare:'',laborHour:''});
  assert.deepEqual([same.timeDelta,same.airDelta,same.selected.perUse,same.selected.status],[0,0,0,'unrecovered']);
  const noAir=scenario({airPrice:0,ourAir:'',peerAir:''});
  assert.deepEqual([noAir.airDelta,noAir.selected.cycles,noAir.selected.saving],[null,'170',3550]);
  assert.equal(scenario({peerAir:''}).selected,null);
  assert.match(scenario({airPrice:''}).issue,/气费/);
  const unattended=scenario({laborHour:'',laborShare:0});
  assert.equal(unattended.selected.cycles,'17633');
  assert.equal(unattended.rows.length,0);
  assert.equal(scenario({laborHour:0,laborShare:''}).selected.perUse,34);
  assert.match(scenario({laborHour:'',laborShare:25}).issue,/小时人力/);
  const noShare=scenario({laborShare:''});
  assert.equal(noShare.selected,null);
  assert.equal(noShare.rows.length,5);
  assert.equal(noShare.minShare,8416);
  const noFlow=scenario({peerFlow:''});
  assert.equal(noFlow.peer,null);
  assert.ok(noFlow.ours);
  assert.match(noFlow.issue,/工况/);
  assert.equal(scenario({},'').selected.status,'price');
  assert.equal(scenario({uses:''}).selected.saving,null);
  assert.equal(scenario({uses:''}).selected.cycles,'168');
});

test('a lower initial price can be overtaken, a tie is not yet a higher total cost', () => {
  const cases={taskVolume:10,ourFlow:5,peerFlow:10,airPrice:0,laborHour:60,laborShare:100,peerPrice:102,uses:2};
  const lower=scenario(cases,'100');
  assert.equal(lower.selected.status,'overtaken');
  assert.equal(lower.selected.cycles,'3');
  assert.equal(lower.selected.net,0);
  assert.equal(lower.selected.reached,true);
  assert.equal(scenario({...cases,uses:3},'100').selected.net,-100);
  assert.match(buyerStatus(lower.selected),/第 3 次起总成本更高/);
  assert.equal(scenario(cases,'102').selected.cycles,'1');
  assert.equal(scenario(cases,'103').selected.status,'unrecovered');
  assert.equal(scenario({...cases,ourFlow:10},'102').selected.status,'no-premium');
  assert.equal(scenario({...cases,ourFlow:10},'101').selected.status,'no-premium');
  assert.equal(scenario({...cases,ourFlow:20},'103').selected.cycles,'2');
  assert.equal(scenario({...cases,ourFlow:20},'103').minShare,10000);
  assert.equal(scenario({...cases,ourFlow:20},'103.01').minShare,'unattainable');
});

test('sub-cent shortfall is visible even if rounded net reads zero and all calculations stay serializable', () => {
  const b=scenario({ourFlow:1,peerFlow:1,taskVolume:1,ourAir:0,peerAir:8,airPrice:1,peerPrice:'1',uses:1},'1.01');
  assert.deepEqual([b.selected.cycles,b.selected.net,b.selected.reached],['2',0,false]);
  assert.equal(buyerNet(b.selected),'仍差不足 $0.01');
  const r=scenario({ourFlow:100000000,peerFlow:100000000,taskVolume:'.01',ourAir:0,
    peerAir:'.01',airPrice:'.01',peerPrice:1,uses:1},'100000000');
  assert.equal(r.selected.status,'recover');
  assert.ok(BigInt(r.selected.cycles)>BigInt(Number.MAX_SAFE_INTEGER));
  assert.match(buyerRows(r)[0][3],/不足/);
  assert.deepEqual(JSON.parse(JSON.stringify(r)),r);
  assert.throws(()=>scenario({taskVolume:100000000,ourFlow:'.01',ourAir:100000000}),e=>e.area==='buyer');
});

test('buyer calculations are independent of seller inputs, preserve optional fields and reject malformed data', () => {
  const a=raw();
  const before=JSON.stringify(a);
  const parsed=parseAssessment(before);
  const o=analyzeAssessment(a);
  const plain=analyzeAssessment({...a,buyer:undefined});
  assert.equal(JSON.stringify(a),before);
  assert.deepEqual(o.economics,plain.economics);
  assert.deepEqual(analyzeAssessment(parsed).buyer,o.buyer);
  assert.equal(plain.buyer,null);
  assert.equal(normalizeBuyer({laborShare:' '}),undefined);
  assert.equal(scenario({laborShare:0}).selected.share,0);
  for(const input of [null,[],false,{extra:'1'},{uses:0},{uses:'3.5'},{uses:1000001},{peerFlow:0},{taskVolume:0},
    {ourFlow:'$399'},{ourAir:-1},{peerAir:NaN},{basis:'constructor'},{peerPrice:true},{laborShare:100.01},{airPrice:'0.001'}]) {
    assert.throws(()=>normalizeBuyer(input),e=>e.area==='buyer'&&!!e.field);
  }
});

test('both forms of Markdown retain basis, units, missing values, and the buyer and seller outcomes', () => {
  const old=raw();
  delete old.buyer;
  assert.doesNotMatch(assessmentMarkdown(old),/买家能否收回泵的差价/);
  const md=assessmentMarkdown(raw());
  assert.match(md,/买家能否收回泵的差价/);
  assert.match(md,/模拟条件/);
  assert.match(md,/−\$24\.25 \| 第 168 次收回/);
  assert.match(md,/\$65\.52/);
  const combo=portfolioMarkdown(compareAssessments([old,raw(),raw({basis:'measured',peerFlow:''})]));
  assert.match(combo,/模拟条件.*100 次.*第 168 次收回/);
  assert.match(combo,/同工况实测（用户录入）.*请填单次/);
  assert.doesNotMatch(combo,/undefined|NaN|Infinity/);
});

test('the equal-cost price is floored from unrounded total value, not the rounded savings', () => {
  const b=scenario();
  assert.deepEqual(b.selected.feasibility,{floor:18750,equalPrice:17474,landedLimit:5387,costGap:-613,room:-1276,state:'apart'});
  assert.equal(b.selected.saving+b.input.peerPrice,17475);
  assert.match(buyerPriceSummary(b),/降低至少 \$6\.13/);
  assert.deepEqual(buyerPriceRows(b).at(-1),['100.00%','$210.25','$187.50','$22.75','$70.92']);
  assert.match(buyerPriceSummary(scenario({laborShare:75})),/\$187\.50 至 \$192\.49/);
  assert.match(assessmentMarkdown(raw()),/买家等成本价 \$174\.74/);
  assert.match(portfolioMarkdown(compareAssessments([raw(),raw({laborShare:75})])),/\$174\.74.*\$187\.50.*−\$12\.76.*\$53\.87.*−\$6\.13/);
  const tie=raw({peerPrice:'187.50',taskVolume:60,peerFlow:8,ourFlow:8});
  assert.equal(analyzeAssessment(tie).buyer.selected.feasibility.room,0);
  assert.equal(analyzeAssessment(tie).buyer.selected.feasibility.state,'overlap');
});

test('cost threshold remains available without inventory cost, and handles missing fees and minimum referral', () => {
  const item=raw();
  const value=overrides=>analyzeAssessment({...item,inputs:{...item.inputs,...overrides}}).buyer.selected.feasibility;
  assert.deepEqual(value({landed:''}),{floor:null,equalPrice:17474,landedLimit:5387,costGap:null,room:null,state:'cost'});
  assert.equal(value({price:''}).room,-1276);
  assert.equal(value({lossRate:''}).state,'fees');
  assert.equal(value({targetRate:'99'}).state,'impossible');
  const small=raw({peerFlow:1,ourFlow:1,peerPrice:1});
  const smallValue=analyzeAssessment({...small,inputs:{...small.inputs,fulfillment:'.10',landed:'.20'}}).buyer.selected.feasibility;
  assert.deepEqual(smallValue,{floor:100,equalPrice:100,landedLimit:20,costGap:0,room:0,state:'overlap'});
  const negative=scenario({peerPrice:'1.00',ourFlow:1,peerFlow:1,ourAir:1,peerAir:0,taskVolume:1,uses:1,airPrice:'.01'});
  assert.equal(negative.selected.feasibility.equalPrice,99);
  assert.equal(negative.selected.saving,0);
  assert.equal(scenario({ourFlow:1}).selected.feasibility.state,'nonpositive');
  assert.equal(scenario({peerPrice:100000000}).selected.feasibility.state,'large');
});

test('minimum equal batch size rounds up, and only appears when repeat savings can cover the premium', () => {
  const b=scenario();
  assert.equal(b.selected.minVolume,9222);
  assert.equal(scenario({taskVolume:92.21}).selected.reached,false);
  assert.equal(scenario({taskVolume:92.22}).selected.reached,true);
  assert.match(buyerSummary(b),/至少 92\.22 美制加仑/);
  assert.equal(scenario({uses:''}).selected.minVolume,null);
  assert.equal(scenario({peerFlow:'7.1'}).selected.minVolume,null);
  assert.equal(scenario({peerPrice:240}).selected.minVolume,null);
  const large=scenario({ourFlow:29,peerFlow:24,ourAir:30,peerAir:30,peerPrice:'159.90'},'249');
  assert.equal(large.selected.minVolume,47887);
  assert.equal(large.selected.cycles,'871');
  assert.equal(large.minShare,'unattainable');
});
