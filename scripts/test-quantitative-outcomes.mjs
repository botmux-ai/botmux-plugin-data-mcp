import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createQuantitativeTaskRunner } from '../src/result-agent/quantitative-task.js';
import { combineQuantitativeAudit } from '../src/result-agent/quantitative-audit.js';
import { runNativeQuantitativeFallback } from '../src/result-agent/native-cli.js';
import { verifyQuantitativeCandidate, assertQuantitativeSeal } from '../src/result-agent/quantitative-verification.js';
import { ResultStore } from '../src/mcp/result-store.js';
import { userFailureMarkdown } from '../src/mcp/user-failure-delivery.js';
import { quantitativeTestPython } from './quantitative-test-python.mjs';
assert.ok(process.env.DATA_MCP_TEST_ISOLATED === '1' || process.env.BOTMUX_FENCED_RUN === '1', 'isolated_test_runtime_required');
const root=mkdtempSync(join(tmpdir(),'single-numeric-outcomes-'));
// Small independent decimal/identifier fixture, not copied from any query.
const envelope={manifest:{columns:[{name:'key',type:'String'},{name:'synthetic_metric',type:'Decimal(18,2)'}]},rows:[{key:'0009',synthetic_metric:'1.25'},{key:'0011',synthetic_metric:'2.50'}]};
const source=Buffer.from(JSON.stringify(envelope));
const runtimeConfig={value:k=>k==='DATA_MCP_RESULT_CLI_PYTHON'?quantitativeTestPython():undefined};
const combine=(a,b)=>({...a,...b,...combineQuantitativeAudit(a,b)});
const store=new ResultStore({pluginHome:root,secret:'S'.repeat(32)});
const identity={appId:'cli_synthetic',unionId:'on_synthetic',sessionId:'synthetic'};
const modes=['pass','invalid','bad','request_failed','request_timeout','overall_timeout','cancelled','auth','generic','verifier_failed'];
async function scenario(mode,extra={}){
 let calls=0,recoveries=0;
 const config={deadlineMs:Date.now()+30000};
 const runner=createQuantitativeTaskRunner({taskOptions:{numericVerification:true,config,envelope,pluginHome:root,runtimeConfig,taskId:randomUUID(),validateNarrative:text=>assert(!text.includes('999'))},
  checkTime:()=>{if(extra.expire)throw new Error('result_agent_timeout');},combineAudit:combine,
  recoverTask:async options=>{recoveries++;return runNativeQuantitativeFallback(options);},
  runTask:async options=>{
   calls++;assert.equal(options.numericRepair,undefined,'original attempt has no repair context');
   const code={request_failed:'result_agent_model_request_failed',request_timeout:'result_agent_model_request_timeout',overall_timeout:'result_agent_timeout',cancelled:'result_agent_cli_stopped',auth:'result_agent_http_403',generic:'result_agent_claude_inference_failed',verifier_failed:'result_agent_numeric_verifier_failed'}[mode];
   if(code)throw Object.assign(new Error(code),{resultAgentAudit:extra.effects?{hostToolEffectsPossible:true}:{}});
   const candidate=mode==='invalid'?'':mode==='bad'?'安全的摘要。错误数字999.99。合计 3.75。':'合计 3.75。';
   try{return await verifyQuantitativeCandidate({candidate,envelope,source,files:[],outbound:root,taskId:options.taskId,python:quantitativeTestPython(),deadlineMs:config.deadlineMs,executionSources:{outputs:['3.75']}});}
   catch(error){error.resultAgentAudit={numericStatus:'failed',numericDrafts:error.numericDrafts};throw error;}
  }});
 let result,error;try{result=await runner({});}catch(issue){error=issue;}
 const retried=['request_failed','request_timeout','generic'].includes(mode)&&!extra.effects&&!extra.expire;
 assert.equal(calls,retried?3:1,'only recoverable side-effect-free processing failures retry');
 const trace=result?.audit||error?.resultAgentAudit;
 store.audit(identity,randomUUID(),'',null,result?'result_agent_succeeded':'result_processing_failed',Date.now(),trace);
 const event=JSON.parse(readFileSync(store.auditPath,'utf8').trim().split('\n').at(-1));
 assert(event.numeric_verification.numericDrafts.length,'all final outcomes retain diagnostics');
 const reason={request_failed:'model_request_failed',request_timeout:'model_request_timeout',overall_timeout:'overall_timeout',cancelled:'cancelled',auth:'authentication_failed',generic:'inference_failed',verifier_failed:'verifier_failed'}[mode];
 if(reason){assert.equal(event.numeric_verification.numericDrafts[0].stage,'initial');assert.equal(event.numeric_verification.numericDrafts[0].format,'unavailable');assert(event.numeric_verification.numericDrafts[0].reasons.some(r=>r.code===reason),mode+' persists its exact fixed reason');}
 const recoverable=['request_failed','request_timeout'].includes(mode)&&!extra.effects&&!extra.expire;
 const delivered=['pass','bad','invalid'].includes(mode)||recoverable;
 assert.equal(!!result,delivered);
 assert.equal(recoveries,recoverable?1:0);
 if(delivered){assertQuantitativeSeal(result);if(mode==='bad')assert(result.markdown.includes('999.99（未核对）'));
  if(mode==='pass'){assert.equal(result.audit.numericStatus,'verified');assert(result.markdown.includes('3.75'));}
  else if(mode==='bad'){assert(result.markdown.includes('安全的摘要'));assert(result.markdown.includes('3.75'));assert.equal(result.audit.numericStatus,'partial');}
  else {assert(result.markdown.includes('分析未能完成'));assert(result.markdown.includes('0009'));assert(result.markdown.includes('1.25'));}
 }else{assert(error);assert(userFailureMarkdown({error_code:error.message}).length);}
 if(mode==='bad')assert(event.numeric_verification.numericDrafts[0].reasons.some(r=>r.code==='unbound_quantitative_text'));
 if(mode==='invalid')assert(event.numeric_verification.numericDrafts[0].reasons.some(r=>r.code==='no_deliverable_content'));
 assert(!JSON.stringify(event.numeric_verification).includes('999'));assert(!JSON.stringify(event).includes('synthetic_metric'));
}
async function repairScenario(mode) {
 const resourceUrls=['https://synthetic.invalid/id/54321.09'];
 const chart='```vega-lite\n{"data":{"values":[{"x":1,"y":54321.09}]},"mark":"line","encoding":{"x":{"field":"x","type":"quantitative"},"y":{"field":"y","type":"quantitative"}}}\n```';
 const candidate='已核对 1.25、1.25。未匹配值 54321.09。原结论保留。\n\n'+resourceUrls[0]+'\n\n'+chart+(mode==='truncated'?'\n'+'字'.repeat(50000):'');
 const initial=await verifyQuantitativeCandidate({candidate,envelope,source,files:[],trustedResourceUrls:resourceUrls,deadlineMs:Date.now()+20000});
 const repairContext={ ...initial.privateVerification,candidate,files:[],resourceUrls,evidence:{outputs:[]} };
 Object.defineProperty(initial,'privateNumericRepairContext',{value:repairContext});
 const taskId=randomUUID(), deadlineMs=Date.now()+(mode==='skip'?1000:60000);
 let calls=0;
 const run=createQuantitativeTaskRunner({taskOptions:{numericVerification:true,config:{deadlineMs},taskId,
   runtimeConfig:{value:key=>key==='DATA_MCP_NUMERIC_REPAIR_BUDGET_MS'&&mode!=='budget_unset'?'45000':undefined},
   envelope,executeHostTool(){throw Error('not available inside repair');}},combineAudit:combine,checkTime() {},
  runTask:async options=>{
   calls++;
   if(!options.numericRepair)return initial;
   assert.notEqual(options.taskId,taskId);
   assert(options.config.deadlineMs<deadlineMs);
   assert.equal(options.config.maxAttempts,1);
   assert.equal(options.executeHostTool,undefined);
   assert.deepEqual(options.envelope,envelope);
   assert.deepEqual(options.numericRepair.issues,repairContext.issues);
   if(mode==='timeout')throw Error('result_agent_timeout');
   if(mode==='provider_timeout')throw Error('result_agent_model_request_timeout');
   if(mode==='failed')throw Error('SYNTHETIC_REPAIR_ERROR_PAYLOAD');
   const repairOutput = ({
    verified_original:'1: 54321.09', late:'1: 54321.09', magnitude:'1: 3.75',
    unprinted:'54321.09', wrong_issue:'2: 54321.09', duplicate_key:'1: 54321.09\n1: 54321.09',
   })[mode];
   const verified = await verifyQuantitativeCandidate({candidate,envelope,source,files:[],trustedResourceUrls:resourceUrls,deadlineMs: options.config.deadlineMs,
    draftStage:'repair',executionSources:{commandCount:1}, repairOutputs:[repairOutput]});
   if(mode==='late') Date.now=()=>options.config.deadlineMs;
   return verified;
  }});
 const now=Date.now;
 let result;
 try{result=await run({});}finally{Date.now=now;}
 const confirmed=mode==='verified_original';
 assert.equal(result.markdown,confirmed?candidate:initial.markdown);
 assert.equal(calls,['skip','budget_unset','truncated'].includes(mode)?1:2);
 assert.equal(result.audit.numericRepair.attempted,calls===2);
 assert.equal(result.audit.numericRepair.before,1);
 const outcomes={skip:'skipped',budget_unset:'skipped',timeout:'timeout',provider_timeout:'timeout',late:'timeout',failed:'failed',
  magnitude:'not_applied',verified_original:'applied',unprinted:'not_applied',wrong_issue:'not_applied',duplicate_key:'not_applied',truncated:'skipped'};
 const outcome=outcomes[mode];
 assert.equal(result.audit.numericRepair.after,['applied','not_applied'].includes(outcome)?confirmed?0:1:null);
 store.audit(identity,randomUUID(),'',null,'result_agent_succeeded',Date.now(),result.audit);
 const persisted=JSON.parse(readFileSync(store.auditPath,'utf8').trim().split('\n').at(-1)).numeric_verification.numericRepair;
 assert.equal(persisted.outcome,outcome);
 assert.equal(persisted.attempted,calls===2);
 const audit=JSON.stringify(persisted);
 assert(!audit.includes('54321.09')&&!audit.includes('SYNTHETIC_REPAIR_ERROR_PAYLOAD'));
}

try{
 for(const mode of modes)await scenario(mode);
 await scenario('request_failed',{effects:true});await scenario('request_timeout',{expire:true});
 for(const mode of ['skip','budget_unset','timeout','provider_timeout','late','failed','magnitude','verified_original','unprinted','wrong_issue','duplicate_key','truncated'])await repairScenario(mode);
 console.log('result-task outcomes: valid/partial/invalid, model request failure/local timeout, total timeout/cancel/auth/generic/verifier failures, unknown effects and expiry; result + persisted audit and bounded processing retries passed');
}finally{rmSync(root,{recursive:true,force:true});}
