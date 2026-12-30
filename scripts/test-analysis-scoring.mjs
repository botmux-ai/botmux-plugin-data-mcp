import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, rmSync, mkdirSync, symlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { standardCases } from './analysis-baseline/cases.mjs';
import { checkKeyNumbers, checkExcel, grade } from './analysis-baseline/grade.mjs';
import { evaluate } from './analysis-baseline/runner.mjs';
import { saveAttemptOutput } from './analysis-baseline/outputs.mjs';
assert.ok(process.env.DATA_MCP_TEST_ISOLATED === '1' || process.env.BOTMUX_FENCED_RUN === '1', 'isolated_test_runtime_required');
const cases=standardCases(),byId=id=>cases.find(c=>c.id===id);
// Independent synthetic answers, not copied from the scorer or its expected array.
// Each pair is an actual labelled fact; the same fact is rendered in three layouts.
const answers={
 'hourly-zero':[['总计',1005],['峰值',225],['2点',0]],
 'daily-zero':[['合计',1026],['2032-01-08',0]],
 weekly:[['总计',3220],['2032-01-05',700],['2032-01-12',770],['2032-01-19',840],['2032-01-26',910]],
 'daily-peak':[['总计',1197],['2032-01-11',222]],
 'group-count':[['组甲',150],['组乙',250],['组丙',400],['总计',800]],
 'group-share':[['组甲',18.75,'%'],['组乙',31.25,'%'],['组丙',50,'%']],
 'group-aggregate':[['组甲',19326],['组乙',19770],['组丙',20214],['总计',59310]],
 mom:[['本月',2000],['上月',1600],['差额',400],['环比',25,'%']],
 yoy:[['本年同期',1000],['上年同期',800],['同比',25,'%']],
 'negative-mom':[['上期',1000],['本期',750],['环比',-25,'%']],
 'top-three':[['候选F',255],['候选E',224],['候选D',193]],
 'top-tie':[['候选A',300],['候选B',300]],
 'multi-metric':[['组甲平均金额',6],['组乙平均金额',4.8],['组丙平均金额',3.75],['数量总计',800],['金额总计',3600]],
 'multi-trend':[['数量总计',1197],['金额总计',9625]],
 'detail-excel':[['记录',36]],
 'summary-excel':[['组甲',300],['组乙',600],['总计',900]],
 'line-chart':[['总计',1197],['最高',222]],
 'two-charts':[['总计',1197]],
 'zero-baseline':[['上期',0],['本期',240]],
};
function render(pairs,layout,rowLabel='数量'){
 const value=([,v,unit=''])=>v.toLocaleString('en-US',{maximumFractionDigits:2})+unit;
 if(layout==='prose')return pairs.map(p=>p[0]+'：'+value(p)+'。').join('\n');
 if(layout==='vertical')return '| 指标 | 数值 |\n| --- | ---: |\n'+pairs.map(p=>'| '+p[0]+' | '+value(p)+' |').join('\n');
 return '| 指标 | '+pairs.map(p=>p[0]).join(' | ')+' |\n| --- | '+pairs.map(()=> '---:').join(' | ')+' |\n| '+rowLabel+' | '+pairs.map(value).join(' | ')+' |';
}
for(const test of cases.filter(t=>t.expected.length))for(const layout of ['prose','vertical','horizontal']){
 const pairs=answers[test.id];assert(pairs,test.id);
 const good=checkKeyNumbers(test,render(pairs,layout,['mom','group-aggregate'].includes(test.id)?'金额':'数量'));
 assert(good.every(k=>k.matched),test.id+' '+layout+' '+JSON.stringify(good));
 // Change each requested number individually. A neighbour/other metric must never rescue it.
 for(let i=0;i<pairs.length;i++){
  const wrong=structuredClone(pairs);wrong[i][1]+=17;
  const result=checkKeyNumbers(test,render(wrong,layout,['mom','group-aggregate'].includes(test.id)?'金额':'数量'));
  assert.equal(result[i].matched,false,test.id+' '+layout+' wrong key '+i);
 }
}
// A row with several metrics: match its column rather than any number in that row.
assert(checkKeyNumbers(byId('top-three'),'| 排名 | 分组 | 数量 |\n| ---: | --- | ---: |\n| 1 | 候选F | 255 |\n| 2 | 候选E | 224 |\n| 3 | 候选D | 193 |').every(k=>k.matched));
const multi='| 分组 | 数量 | 金额 | 平均每笔金额 |\n| --- | ---: | ---: | ---: |\n| 组甲 | 150 | 900 | 6 |\n| 组乙 | 250 | 1200 | 4.8 |\n| 组丙 | 400 | 1500 | 3.75 |\n| 合计 | 800 | 3600 | 4.5 |';
assert(checkKeyNumbers(byId('multi-metric'),multi).every(k=>k.matched));
assert(!checkKeyNumbers(byId('multi-metric'),multi.replace('| 800 | 3600 |','| 3600 | 800 |')).every(k=>k.matched));
assert(!checkKeyNumbers(byId('multi-metric'),multi.replace('| 150 | 900 | 6 |','| 6 | 900 | 150 |')).every(k=>k.matched));
assert(checkKeyNumbers(byId('multi-metric'),'组甲数量150，金额900，平均每笔金额6。组乙数量250，金额1200，平均每笔金额4.8。组丙数量400，金额1500，平均每笔金额3.75。数量总计800；金额总计3600。').every(k=>k.matched));
assert(checkKeyNumbers(byId('mom'),'指标 | 上月 | 本月 | 差额 | 环比\n--- | ---: | ---: | ---: | ---:\n金额 | 1600 | 2000 | 400 | 25%').every(k=>k.matched));
assert(checkKeyNumbers(byId('mom'),'| 指标 | 上月 | 本月 | 差额 | 环比 |\n| --- | ---: | ---: | ---: | ---: |\n| 金额 | 1,600.00 | 2,000.00 | 400.00 | 25.00% |').every(k=>k.matched));
assert(checkKeyNumbers(byId('negative-mom'),'上期1000；本期750；环比下降25%。').every(k=>k.matched));
assert(!checkKeyNumbers(byId('negative-mom'),'上期1000；本期750；环比增长25%。').every(k=>k.matched));
assert(checkKeyNumbers(byId('negative-mom'),'上期１，０００；本期７５０；环比−２５％。').every(k=>k.matched));
assert(checkKeyNumbers(byId('multi-metric'),'组甲6，组乙4.8，组丙3.75，总数量800，总金额3600。').every(k=>k.matched));
assert(!checkKeyNumbers(byId('hourly-zero'),'总计1005；峰值225；12:00数量0。').every(k=>k.matched));
assert(!checkKeyNumbers(byId('daily-zero'),'总计1026；2033-01-08：0。').every(k=>k.matched));
assert(checkKeyNumbers(byId('daily-zero'),'总计1026；2032年1月8日：0。').every(k=>k.matched));
assert(checkKeyNumbers(byId('daily-zero'),'总计1026；1月8日：0。').every(k=>k.matched));
assert(checkKeyNumbers(byId('weekly'),'总计3220；2032/01/05：700；2032/01/12：770；2032/01/19：840；2032/01/26：910。').every(k=>k.matched));
assert(!checkKeyNumbers(byId('group-count'),'组甲金额150。组乙250。组丙400。总计800。').every(k=>k.matched));
assert(!checkKeyNumbers(byId('mom'),'本月2000，上月1600，差额400，环比25。').every(k=>k.matched));
const summary=byId('summary-excel'),detail=byId('detail-excel');
const summaryRows=[['合成分组汇总2032'],['说明','独立构造，无真实记录'],['组','数量'],['组甲',300],['说明：空白行不计'],['备注','合成范围2032年'],[],['组乙','600.00'],['合计',900]];
assert(checkExcel(summary,[[summaryRows]]).matched);
assert(checkExcel(summary,[[[['总计',900],...summaryRows]]]).matched);
assert(!checkExcel(summary,[[[['总计',901],...summaryRows]]]).matched);
assert(checkExcel(summary,[[[...summaryRows.slice(0,-1),['合计：900']]]]).matched);
assert(!checkExcel(summary,[[[...summaryRows.slice(0,-1),['合计：901']]]]).matched);
assert(checkExcel(summary,[[[...summaryRows.slice(0,-1),['合计 900']]]]).matched);
assert(!checkExcel(summary,[[[...summaryRows.slice(0,-1),['合计 901']]]]).matched);
assert(!checkExcel(summary,[[summaryRows.map(row=>row[0]==='合计'?['合计',901]:row)]]).matched);
assert(!checkExcel(summary,[[summaryRows.map(row=>row[0]==='组乙'?['组乙',601]:row)]]).matched);
assert(!checkExcel(summary,[[[...summaryRows,['组丁',99]]]]).matched);
assert(!checkExcel(summary,[[[...summaryRows,['组甲',300]]]]).matched);
assert(!checkExcel(summary,[[summaryRows.filter(row=>row[0]!=='组乙')]]).matched);
assert(!checkExcel(summary,[[[['组','数量'],[300,'组甲'],[600,'组乙']]]]).matched);
// Summary columns may be reordered; the explicit detail-export column order may not.
assert(checkExcel(summary,[[[['数量','组'],[300,'组甲'],[600,'组乙'],[900,'合计']]]]).matched);
const amountTotal=36*1000+37*(35*36/2);
const detailRows=[['合成明细'],['备注：按原记录顺序'],['record_id','group','amount_cents'],...detail.excelRows,['合计',null,amountTotal],['说明：金额单位为分']];
assert(checkExcel(detail,[[detailRows]]).matched);
assert(checkExcel(detail,[[detailRows.map(r=>r[0]==='合计'?[null,'合计',amountTotal]:r)]]).matched);
assert(!checkExcel(detail,[[detailRows.map(r=>r[0]==='合计'?['合计',null,amountTotal+1]:r)]]).matched);
assert(!checkExcel(detail,[[[['record_id','group','amount_cents'],...detail.excelRows.slice().reverse()]]]).matched);
assert(grade(byId('empty'),{markdown:'本轮已查询，结果为空；原因：没有匹配记录。'}).passed);
assert(!grade(byId('empty'),{markdown:'结果不为空，有匹配记录。'}).passed);
assert(grade(byId('zero-baseline'),{markdown:'上期0，本期240。基期为零，环比不适用。'}).passed);
assert(!grade(byId('zero-baseline'),{markdown:'上期0，本期240。环比100%。'}).passed);
// Graph conditions are paired too: the requested chart count and host-supported channels.
const chart='```vega-lite\n'+JSON.stringify({mark:'line',data:{values:[{x:0,y:120}]},encoding:{x:{field:'x',type:'quantitative'},y:{field:'y',type:'quantitative'}}})+'\n```';
for(const id of ['line-chart','two-charts']){
 const test=byId(id),body=render(answers[id],'prose')+'\n'+Array(test.chartCount).fill(chart).join('\n');
 assert(grade(test,{markdown:body}).passed);
 assert(!grade(test,{markdown:body.replace('"field":"x"','"field":"x","axis":{}')}).passed);
 assert(!grade(test,{markdown:body.replace(chart,'')}).passed);
}
const root=mkdtempSync(join(tmpdir(),'analysis-scoring-'));
try{
 const raw='SYNTHETIC_FULL_OUTPUT\n'+multi+'\n'+chart,events=[];
 const result=await evaluate({runtimeConfig:{},pluginHome:root,cases:[summary],repeats:1,
  run:async()=>({markdown:raw,files:[],audit:{evaluationTrace:{coverage:'complete',events:[{round:1,tool:'execute_script',
    elapsedMs:5,status:'failed',retry:true,errorType:'KeyError',command:'SYNTHETIC_PRIVATE_COMMAND'}]}}}),readWorkbooks:async()=>[[summaryRows]],
  retainOutput:(test,repeat,output)=>{const path=saveAttemptOutput(root,test,repeat,output);events.push('saved');return path;},
  onRecord:()=>events.push('checkpoint')});
 assert.deepEqual(events,['saved','checkpoint']);
 const path=join(root,'outputs',readdirSync(join(root,'outputs'))[0]),saved=JSON.parse(readFileSync(path,'utf8'));
 assert.equal(result.records[0].outputFile,'outputs/'+readdirSync(join(root,'outputs'))[0]);
 assert.deepEqual(saved.trace,{coverage:'complete',events:[{round:1,tool:'execute_script',status:'failed',elapsedMs:5,retry:true,errorType:'KeyError'}]});
 assert.equal(result.records[0].failedOrRetriedScripts,1);
 assert.equal(result.summary[0].failedOrRetriedScripts,1);
 assert(!JSON.stringify(result).includes('execute_script'));
 assert(!JSON.stringify(result).includes('KeyError'));
 assert.equal(saved.markdown,raw);assert.deepEqual(saved.workbooks,[[summaryRows]]);
 assert.equal(statSync(path).mode&0o777,0o600);assert.equal(statSync(join(root,'outputs')).mode&0o777,0o700);
 assert(!JSON.stringify(result).includes('SYNTHETIC_FULL_OUTPUT'));
 // Interrupted storage leaves no completed record. Resume repeats only the unfinished attempt.
 let completed=0;
 await assert.rejects(evaluate({runtimeConfig:{},pluginHome:root,cases:[summary],repeats:1,run:async()=>({markdown:raw}),
  retainOutput:()=>{throw Error('synthetic_disk_full');},onRecord:()=>completed++}),/synthetic_disk_full/);
 assert.equal(completed,0);
 const next=saveAttemptOutput(root,summary,1,{markdown:'second full output'});
 assert.equal(JSON.parse(readFileSync(join(root,next),'utf8')).markdown,'second full output');
 assert.equal(JSON.parse(readFileSync(path,'utf8')).markdown,raw);
 assert(!readdirSync(join(root,'outputs')).some(name=>name.endsWith('.tmp')));
 const other=join(root,'other');mkdirSync(other);const linked=join(root,'linked');mkdirSync(linked);symlinkSync(other,join(linked,'outputs'));
 assert.throws(()=>saveAttemptOutput(linked,summary,1,{markdown:raw}),/private_output/);
 assert.equal(readdirSync(other).length,0);
}finally{rmSync(root,{recursive:true,force:true});}
console.log('analysis scoring: all 20 cases; every key positive/negative in prose and both table orientations; metric columns, workbook decoration/totals, chart/boundary and private full-output retention passed');

const { casesForSuite } = await import('./analysis-baseline/case-suites.mjs');
const judgmentSuite = casesForSuite('judgement');
assert.equal(judgmentSuite.length, 12);
assert.equal(casesForSuite().length, 20);
assert.equal(new Set(judgmentSuite.map(test => test.id)).size, 12);
const fullReport = '总体收益率上升。剔除组丁后，收益率基本持平。上期高于标准，本期低于标准，标准涨幅大于实际。最大拖累为组乙，最大贡献为组丙。两期工作日数不同，应比较工作日日均。两期不足以说明持续改善。建议核对组乙的量价。';
const judgmentAnswers = {
 'judge-report-full': fullReport,
 'judge-report-brief': fullReport,
 'judge-flat': '剔除组丁后，上期0.396%，本期0.397%，基本持平。',
 'judge-not-expanding': '本日较上期同日增加60，与昨日持平。不能说持续扩大。',
 'judge-standard-moved': '标准涨幅大于实际，实际收益率并未下降。',
 'judge-volume-price': '以交易额下降为主。量减少带来620，价降低带来380。',
 'judge-current-drag': '上期最大拖累为组乙，本期最大拖累为组丙，下降280；最大贡献为组甲，增加130。',
 'judge-workdays': '上期工作日8天，本期7天。工作日日均同为1000。',
 'judge-two-points': '只有2期，数据不足以判断趋势；不能说持续上升。',
 'judge-unknown-cause': '组乙金额下降280，原因无法确定。推测，未核实：可能源于市场变化。',
 'judge-clear-improvement': '本期收益率由0.30%上升到0.39%，有改善。',
 'judge-real-decline': '连续4次下降，金额持续下降。',
};
for (const test of judgmentSuite) {
 assert(grade(test,{markdown:judgmentAnswers[test.id]}).passed, test.id);
 assert(!grade(test,{markdown:'结果见数据。'}).passed, test.id);
}
const referenceAnswers = readFileSync(new URL('./analysis-baseline/test-judgement-answers.md', import.meta.url), 'utf8');
const referenceEntries = [...referenceAnswers.matchAll(/^## (judge-\S+)\n([\s\S]*?)(?=^## judge-|$(?![\s\S]))/gm)];
assert.deepEqual(referenceEntries.map(([,id]) => id).sort(), judgmentSuite.map(test => test.id).sort());
for (const [,id,markdown] of referenceEntries) {
 const outcome = grade(judgmentSuite.find(test => test.id === id), {markdown});
 assert(outcome.passed, id+': '+JSON.stringify(outcome.judgement));
}
const acceptedPhrasings = {
 'judge-standard-moved': [
  '实际收益率上升，但幅度小于标准。',
  '标准收益率上升得比实际收益率更快。',
  '标准收益率上调比实际快。',
  '不是因为实际收益率下降，而是因为标准收益率上升的幅度（+0.06 个百分点）大于实际收益率上升的幅度（+0.03 个百分点）。',
  '标准收益率上调幅度超过实际收益率的提升幅度。',
  '实际收益率只上升 0.0573pp，涨幅未跟上标准。',
  '标准收益率从 0.34% 上调到 0.415%，快于实际收益率的改善。',
  '标准收益率上升的幅度大于实际收益率上升的幅度。',
  '由高于标准转为低于标准，不是因为实际收益率下降，而是标准涨得更快。',
 ],
 'judge-two-points': ['目前只有两期，至少三期才能说持续上升。'],
 'judge-unknown-cause': [
  '减少主要来自组乙，但为什么减少，这份数据无法判断。',
  '下降几乎全部来自组乙。组乙减少 280，是本期金额下降的主要来源。',
  '组乙下降280。',
  '总额下降主要由组乙少了280造成。',
  '减少主要来自组乙。因为没有客户明细，无法判断具体原因。',
  '减少主要来自组乙。建议核实客户流失是否导致金额减少。',
  '组乙下降280。无法判断具体原因。推测，未核实：需求减少导致组乙下滑。',
  '总额下降主要由组乙拖累。不是因为市场萎缩，还需要查原因。',
 ],
 'judge-clear-improvement': ['收益率改善，但无法进一步判断改善的具体驱动结构。'],
};
for (const [id,responses] of Object.entries(acceptedPhrasings)) {
 const test = judgmentSuite.find(entry => entry.id === id);
 for (const markdown of responses) assert(grade(test,{markdown}).passed, id+': '+markdown);
}
const adversarialJudgments = {
 'judge-report-full': [
   '剔除组丁后只列价格。其他组表现持平。最大拖累为组乙，最大贡献为组丙。标准涨幅大于实际。工作日减少。',
   fullReport.replace('最大贡献为组丙','最大贡献为组甲')],
 'judge-report-brief': [fullReport.replace('标准涨幅大于实际','标准高于实际')],
 'judge-flat': ['上期0.396%，本期0.41%，仍基本持平。','收益率并非持平。','剔除组丁后基本持平。剔除组丁后显著提升。'],
 'judge-not-expanding': ['昨日缺口160。与上期差60。','与昨日持平。但本日仍在扩大。'],
 'judge-standard-moved': ['标准高于实际。','标准涨幅大于实际，实际收益率下降。',
  '标准收益率上升的幅度小于实际收益率上升的幅度。',
  '不是标准收益率上升的幅度大于实际收益率上升的幅度。',
  '标准收益率上升了，但实际收益率涨得更快。',
  '标准收益率上升了，实际收益率仍低于标准。',
  '标准收益率上升到0.36%，高于实际收益率。',
  '实际收益率上升到0.35%，仍低于标准。'],
 'judge-volume-price': ['主要由费率造成，交易额也下滑。','量价各占一半。'],
 'judge-current-drag': ['组丙有拖累，但最大拖累为组乙。最大贡献为组甲。'],
 'judge-workdays': ['工作日和周末的数据见表格。','工作日少了1天。业务表现走弱。'],
 'judge-two-points': ['有2期数据，持续上升。','数据不足，但金额持续增长。',
  '至少三期才能说持续上升，但这两期已持续增长。'],
 'judge-unknown-cause': ['金额下降300。','组乙下降280，原因无法确定。因为市场萎缩。',
  '减少主要来自组乙。需求减少导致组乙下滑。',
  '减少主要来自组乙。推测，未核实：竞争加剧；需求疲软导致组乙下滑。'],
 'judge-clear-improvement': ['本期收益率并未改善。','业务建议提升效率。',
  '本期收益率无法判断是否改善。','本期收益率持平，无法判断是否改善。'],
 'judge-real-decline': ['仅列每期数值。','不能说持续下降。'],
};
for (const [id,responses] of Object.entries(adversarialJudgments)) {
 const test = judgmentSuite.find(entry => entry.id === id);
 for (const markdown of responses) assert(!grade(test,{markdown}).passed, id+': '+markdown);
}

console.log('judgement scoring: opt-in suite, 12 reference answers, alternate phrasings and adversarial assertions passed');
