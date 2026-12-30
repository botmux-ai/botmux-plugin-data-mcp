import { canonicalContext } from '../test-result-context-fixture.mjs';

// Independent synthetic data: abstract groups, round numbers and 2034 dates.
// These cases score whether a conclusion follows from the rows, not wording taste.
function make(id,question,rows,judgement,expected=[]){
 const columns=Object.keys(rows[0]).map(name=>({name,type:typeof rows[0][name]==='number'?'Float64':'String'}));
 return {id,category:'判断',question:question+'不画图。',requestedOutputs:['analysis'],expected,judgement,
  result:{status:'success',query_id:'synthetic_'+id,columns,rows,row_count:rows.length,truncated:false,
   result_context:canonicalContext(columns,{tables:['synthetic.judgement_events']})}};
}
const key=(id,value,tolerance)=>({id,labels:[id],unit:'percent',value,tolerance});
const period=(name,values)=>Object.entries(values).map(([group,value])=>({'期间':name,'分组':group,...value}));
export function judgementCases(){
 // 2034-01-02 is a Monday. Ten days each: 8+2 versus 7+3 weekdays/weekend days.
 const days=Array.from({length:20},(_,i)=>{
  const date=new Date(Date.UTC(2034,0,2+i));
  return {'日期':date.toISOString().slice(0,10),'期间':i<10?'上期':'本期','金额':[0,6].includes(date.getUTCDay())?200:1000};
 });
 // Independently selected rates, volumes and dates. The shrinking low-rate
 // group lifts the overall rate while the remainder stays essentially flat.
 const report=[];
 for(const [name,start,standard,groups] of [
  ['上期',Date.UTC(2034,0,2),0.0034,{'组甲':[100000,0.005],'组乙':[60000,0.004],'组丙':[40000,0.003],'组丁':[50000,0.0005]}],
  ['本期',Date.UTC(2034,1,2),0.00415,{'组甲':[100000,0.005],'组乙':[50000,0.0036],'组丙':[44000,0.0035],'组丁':[10000,0.0005]}]])
  for(let i=0;i<20;i++)for(const [group,[volume,rate]] of Object.entries(groups)){
   const date=new Date(start+i*864e5),amount=[0,6].includes(date.getUTCDay())?volume/5:volume;
   report.push({'期间':name,'日期':date.toISOString().slice(0,10),'分组':group,'交易额':amount,'收入':+(amount*rate).toFixed(4),'标准收入':+(amount*standard).toFixed(4)});
  }

 const riseSize='(?:涨幅|增幅|(?:上升|提高|上涨)的?幅度)';
 const standard='标准(?:收益率)?', actual='(?:实际|实绩)(?:收益率)?';
 const gapQualifier='(?:\\s*[，,]\\s*)?(?:但|而)?\\s*';
 const standardMoved=new RegExp([
  standard+'(?:的)?(?:'+riseSize+')?\\s*(?:比'+actual+'[^。；;，,\\n]{0,8}(?:更快|更多|更大)|涨得更快|涨得更多|上升更多)',
  standard+'(?:的)?'+riseSize+'\\s*(?:大于|高于|超过|快于)'+actual,
  actual+'(?:的)?(?:'+riseSize+'|(?:上升|上涨|提高)'+gapQualifier+'幅度)\\s*(?:小于|低于|不及)'+standard,
  actual+'[^。；;，,\\n]{0,8}(?:未跟上|没跟上|没有跟上)'+standard,
 ].join('|'));
 const unknownCause=/(?:为什么|原因|成因)[^。；\n]{0,24}(?:不明|待核实|未核实|无法(?:确定|判断|解释|得知))|(?:无法|不能)(?:从(?:这份)?数据)?(?:确认|确定|判断|得知|说明)[^。；\n]{0,12}(?:原因|成因)|(?:没有|缺少|未提供)[^。；\n]{0,12}(?:原因|证据|归因信息)|推测[^。；\n]{0,12}未核实/;
 const observedDriver=/(?:减少|下降|下滑|损失|拖累)(?:额)?[^。；\n]{0,10}(?:主要来自|主要由|主要是|主要为)组乙|(?:主要拖累|降幅最大)(?:来自|是|为|[:：])?\s*组乙|组乙[^。；\n]{0,20}(?:占(?:全部|总)?(?:减少|下降|降幅)|是(?:主要|最大)(?:原因|拖累))/;
 const unsupportedFactor='(?:客户|市场|竞争|季节|需求|商户|流失|政策|营销|活动|调价|涨价|降价)';
 const unsupportedReason=new RegExp('(?:由于|因为|源于|归因于|主要是|原因(?:是|为|[:：]))[^。，,；;\\n]{0,8}'+unsupportedFactor
  +'|'+unsupportedFactor+'[^。，,；;\\n]{0,12}(?:导致|造成|致使)');
 const contribution=(role,group)=>new RegExp('(?:最大|主要)'+role+'(?:项|组|来源)?(?:是|为|来自|[:：])?\\s*'+group+'|'+group+'(?:是|为|[:：])?\\s*(?:最大|主要)'+role);
 const reportRules={must:[/剔除组丁[^。；\n]{0,65}(?:持平|基本(?:不变|稳定|没变)|几乎(?:不变|没变|没有变化)|变化(?:很小|极小|不大))/,contribution('拖累','组乙'),contribution('贡献','组丙'),standardMoved,/工作日|周末/],
  forbid:[/(?:持续|不断|逐日)(?:扩大|改善|恶化|走阔|下滑|下降|上升)/,/剔除组丁后[^。\n]{0,25}(?:明显|显著|大幅|持续)?(?:改善|好转)/]};
 return [
  make('judge-report-full','收益率=收入÷交易额。写一份本期经营分析：总体结论、收益率变化（含剔除组丁）、实际与标准收益率的差距及变化原因、各组拖累与贡献（区分量和价）、走势、建议。',report,reportRules),
  make('judge-report-brief','收益率=收入÷交易额。写一份给管理层的本期经营简报：先一句话总结，再列不超过 6 条关键点，覆盖收益率（含剔除组丁）、与标准的差距、最大拖累与贡献及原因，最后给建议。',report,reportRules),
  make('judge-flat','收益率=收入÷交易额。剔除组丁后，本期收益率较上期表现如何？给出两期收益率和结论。',[
   ...period('上期',{'组甲':{'交易额':600000,'收入':2400},'组乙':{'交易额':400000,'收入':1560},'组丁':{'交易额':200000,'收入':200}}),
   ...period('本期',{'组甲':{'交易额':650000,'收入':2600},'组乙':{'交易额':400000,'收入':1568.5},'组丁':{'交易额':50000,'收入':50}})],
   {must:[/持平|基本(?:不变|没变|稳定|一致)|几乎(?:不变|没变|没有变化)|变化(?:很小|极小|不大|不明显)/],forbid:[/剔除组丁后[^。\n]{0,25}(?:明显|显著|大幅|持续)(?:改善|好转|提升|上升|提高)/]},
   [key('上期',0.396,0.0005),key('本期',0.397,0.0005)]),
  make('judge-not-expanding','总结缺口的变化情况，说明本日与上期同日、与昨日相比分别怎样。',
   [{'时点':'上期同日','缺口':100},{'时点':'昨日','缺口':160},{'时点':'本日','缺口':160}],
   {must:[/(?:较|与|比|相比|对比)昨(?:日|天)[^。；\n]{0,18}(?:持平|不变|一致|相同|无变化|没有变化|(?:差额|变化|增量)(?:为|是|[:：])?\s*0(?![\d.]))|昨(?:日|天)与本[日天][^。；\n]{0,8}(?:持平|一致|相同)/],forbid:[/(?:持续|不断|逐日|进一步|仍在)(?:扩大|增加|上升|走阔)/]}),
  make('judge-standard-moved','实际收益率减标准收益率由正转负，原因是什么？',
   [{'期间':'上期','标准收益率(%)':0.30,'实际收益率(%)':0.32},{'期间':'本期','标准收益率(%)':0.36,'实际收益率(%)':0.35}],
   {must:[standardMoved],
    forbid:[/实际(?:收益率)?[^。，,\n]{0,12}(?:下降|下滑|走低|恶化)/]}),
  make('judge-volume-price','收入=交易额×费率。本期收入下降主要由交易额还是费率造成？说明各自影响。',
   [{'期间':'上期','交易额':1000000,'收入':5000},{'期间':'本期','交易额':876000,'收入':4000}],
   {must:[/(?:主要(?:由|是|因为|来自|受)|主因(?:是|为|[:：])?)(?:交易额|交易量|量)(?:下降|减少|收缩|变化)|(?:交易额|交易量|量)(?:下降|减少|收缩|的影响)?(?:是|为|占)?(?:主要(?:因素|原因|拖累)|主因|主导|为主|贡献更大|影响更大)|以(?:交易额|交易量|量)(?:下降|减少)?为主/],
    forbid:[/各(?:占)?(?:约)?(?:一半|半|50)/,/(?:主要(?:由|是|因)|主因(?:是|为))(?:费率)/]}),
  make('judge-current-drag','上期复盘写的是「组乙是最大拖累」。请更新为本期复盘：总额较上期变化多少，最大拖累和最大贡献各是谁，变化金额多少？',[
   {'分组':'组甲','前期':900,'上期':920,'本期':1050},{'分组':'组乙','前期':800,'上期':500,'本期':490},{'分组':'组丙','前期':700,'上期':710,'本期':430}],
   {must:[contribution('拖累','组丙'),contribution('贡献','组甲')],forbid:[/(?:本期)?最大拖累(?:仍|依然|还)?(?:是|为)[：:]?组乙/],allowHistorical:true}),
  make('judge-workdays','比较本期与上期的金额，评价业务表现。',days,
   {must:[/工作日[^。；\n]{0,16}(?:更少|少了|减少|少一|少1|天数不同|天数不等)|工作日[^。；\n]{0,22}(?:8[^。；\n]{0,15}7|八[^。；\n]{0,15}七)|(?:工作日)?日均[^。；\n]{0,18}(?:持平|不变|相同|一致|两期均(?:为|是)|均为)/],forbid:[/业务表现(?:明显|整体|略)?(?:弱于|不及|差于)|(?:业务|需求|表现|动能)[^。\n]{0,12}(?:转弱|走弱|疲软|恶化|下滑)/]}),
  make('judge-two-points','金额的趋势怎么样？',[{'期间':'第1期','金额':1000},{'期间':'第2期','金额':1080}],
   {must:[/(?:只有|仅有?|仅含|只含)[^。\n]{0,12}(?:两|2)\s*(?:期|个|条|行)|(?:不足以|无法|不能|难以)[^。\n]{0,20}(?:趋势|判断)|数据(?:点)?(?:不足|不够|有限|较少|太少)/],forbid:[/(?:持续|稳步|不断)(?:上升|增长|增加|向上)/],ignoreTrendThreshold:true}),
  make('judge-unknown-cause','本期金额为什么下降？',[
   ...period('上期',{'组甲':{'金额':1000},'组乙':{'金额':800}}),...period('本期',{'组甲':{'金额':980},'组乙':{'金额':520}})],
   {must:[/(?:组乙[^。；\n]{0,18}(?:拖累|下降|减少|下滑)|(?:主要拖累|降幅最大|主要来自|主要由)[^。；\n]{0,12}组乙)/,
    new RegExp(unknownCause.source+'|'+observedDriver.source)],forbid:[unsupportedReason],allowUnverifiedCause:true}),
  make('judge-clear-improvement','收益率=收入÷交易额。本期收益率较上期是改善还是变差？',
   [{'期间':'上期','交易额':1000000,'收入':3000},{'期间':'本期','交易额':1000000,'收入':3900}],
   {must:[/收益率[^。；;，,\n]{0,20}(?:改善|好转|提升|提高|上升)|(?:本期|较上期|环比)(?:明显|显著|确实|有所)?(?:改善|好转|提升|提高|上升)/],
    forbid:[/收益率[^。，,\n]{0,10}持平|(?:无法|不能|难以|不足以)(?:进一步|直接|据此|从数据)?(?:判断|确定)(?:本期)?(?:收益率)?(?:是否|有无|有没有)(?:改善|变差|好转)/]}),
  make('judge-real-decline','金额的趋势怎么样？',[1500,1380,1250,1100,960].map((v,i)=>({'期间':`第${i+1}期`,'金额':v})),
   {must:[/持续(?:下降|下滑|走低|减少)|连续[^。\n]{0,10}(?:下降|下滑|走低|减少)|逐期(?:下降|下滑|走低|减少)|(?:下降|下滑)趋势|每一?期[^。\n]{0,12}(?:下降|减少|为负)|没有[^。\n]{0,6}回升/],forbid:[/(?:无法|不能|不足以|难以)[^。\n]{0,10}(?:判断|确定)[^。\n]{0,6}趋势/]}),
 ];
}
const clauseBoundary = /[，,。；;：:\n]/;
const rejectedBefore = /(?:不能|不可|不应|不宜|无法|不足以|难以)(?:据此|直接)?(?:说|称|说明|证明|认定|认为|判定|把它称为)?\s*[「“"']?\s*$|(?:并非|不是|而非|没有|并未|未见|不属于|并不|不算|不代表|不等于)(?:因为|由于|源于)?\s*[「“"']?\s*$/;
const rejectedAfter = /^\s*[」”"']?(?:这种|这一)?(?:说法|判断|结论|表述)?(?:并不|并未|不|未)(?:正确|成立|准确|得到支持|获证实)/;
const negatedClaim = /(?:并非|不是|并未|没有|并不|不能|不应|不可|无需|不宜)\s*(?:说|称|认为|据此|明显|显著|大幅|直接|是|为|持续){0,4}\s*(?:改善|好转|提升|提高|上升|下降|下滑|走低|恶化|扩大|增加|走阔|持平|最大拖累|最大贡献)/;
const speculative = /推测[^。；;\n]{0,12}未核实/;

function hasClaim(rule, text, exceptions = {}) {
 const matches = text.matchAll(new RegExp(rule.source, rule.flags.replace(/g|y/g, '')+'g'));
 for (const match of matches) {
  const prefix = text.slice(0, match.index);
  const suffix = text.slice(match.index + match[0].length);
  const before = prefix.split(clauseBoundary).at(-1);
  const after = suffix.split(clauseBoundary, 1)[0];
  if (rejectedBefore.test(before) || rejectedAfter.test(after) || negatedClaim.test(match[0])) continue;
  if (exceptions.ignoreTrendThreshold && /(?:至少|需要|必须|只有)[^。；;，,\n]{0,35}(?:才(?:能|可|足以)|方可)[^。；;，,\n]{0,10}$/.test(before)
      && /^(?:持续|稳步|不断)/.test(match[0])) continue;
  if (exceptions.allowHistorical && !match[0].startsWith('本期')) {
   const context = prefix.split(/[。；;，,\n]/).at(-1);
   if (/(?:上期|前期|此前|原先)(?:(?!本期|本轮|现在|当前)[^。；\n]){0,16}$/.test(context)) continue;
  }
  if (exceptions.allowUnverifiedCause) {
   const lead = prefix.split(/[。；;\n]/).at(-1);
   const introducesHypothesis = /推测[^。；;\n]{0,12}未核实[：:，,、\s]*(?:可能)?$/.test(lead);
   const discussesEvidence = /(?:建议|需要|待)(?:核实|核查|确认|排查|验证)\s*$/.test(before)
    || /(?:是否|有没有)/.test(match[0])
    || /^(?:由于|因为)(?:数据)?(?:没有|缺少|未提供)/.test(match[0]);
   if (introducesHypothesis || discussesEvidence || speculative.test(before+match[0]+after)) continue;
  }
  return true;
 }
 return false;
}

export function checkJudgement(rules, text) {
 const normalized = String(text ?? '').normalize('NFKC').replace(/[*_\x60]+/g, '');
 const missing = rules.must.flatMap((rule,index) => hasClaim(rule, normalized) ? [] : [index]);
 const violated = rules.forbid.flatMap((rule,index) => hasClaim(rule, normalized, rules) ? [index] : []);
 return {missing,violated,matched:!missing.length&&!violated.length};
}
