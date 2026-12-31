import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analysisProgramInput, programFailureAudit, runAnalysisProgram } from '../src/result-agent/program-runner.js';
import { prepareProgramMarkdown, programFilename } from '../src/result-agent/program-markdown.js';
import { receiptOnlyToolResult } from '../src/mcp/receipt-only-egress.js';
import { ResultStore } from '../src/mcp/result-store.js';
import { runInternalResultAgent } from '../src/result-agent/runtime.js';
import { installFakeNativeCli } from './test-native-fixture.mjs';
import { canonicalContext } from './test-result-context-fixture.mjs';
import {quantitativeTestPython} from './quantitative-test-python.mjs';

assert(process.env.DATA_MCP_TEST_ISOLATED === '1' || process.env.BOTMUX_FENCED_RUN === '1');
const registered = 'https://synthetic.invalid/registered';
const text = prepareProgramMarkdown([
  '[已登记]('+registered+')', 'www.synthetic.invalid/a?x=123 //synthetic.invalid/?x=1 lark://fake tel:123456789',
  '<at id=fixture>@示例</at> &#64;合成 &lt;at id=fixture&gt;', '![说明](跟踪.png)', '[外链](https://synthetic.invalid/path)',
  '```vega-lite\n{"mark":"bar","data":{"values":[{"x":"@示例 www.synthetic.invalid","y":5}]},"encoding":{"x":{"field":"x","type":"nominal"},"y":{"field":"y","type":"quantitative"}}}\n```',
].join('\n'), ['跟踪.png'], [registered]);
assert(text.includes('[已登记]('+registered+')'));
assert(text.includes('![说明](跟踪.png)'));
assert(!/www\.|(^|[ \n])\/\/|lark:\/\/|tel:|&#64;|&lt;at|<at|@示例|https:\/\/synthetic\.invalid\/path/m.test(text));
assert(text.includes('```vega-lite'));
const chart = '{"data":{"values":[{"label":"@synthetic"}]},"mark":"bar"}';
assert(prepareProgramMarkdown('  ~~~ vega-lite\n'+chart+'\n  ~~~',[]).includes('〔at〕synthetic'));
assert.throws(()=>prepareProgramMarkdown('  ~~~vega-lite\n'+chart, []), /analysis_program_output_invalid/);
assert(text.endsWith('由程序计算，未经模型复核。'));
for (const ordinary of ['1.渠道分析','1.渠道分析：下一节','TS：增长 5%','GMV:较上期下降']) {
  assert(prepareProgramMarkdown(ordinary,[]).startsWith(ordinary));
}
for (const external of ['site.synthetic.invalid','lark：//fake','custom://example','1.渠道分析/path']) {
  assert(!prepareProgramMarkdown(external,[]).includes(external));
}
for (const filename of ['www.synthetic.invalid.png','@示例.xlsx','路径:name.pdf','image.svg','report.html','a/x.pdf']) {
  assert(!programFilename(filename), filename);
}
for (const filename of ['报表.xlsx','计数 1.csv','说明.pdf','趋势.png']) assert(programFilename(filename));
assert.throws(()=>analysisProgramInput({language:'python',source:'a'.repeat(33*1024)}));
const masked = receiptOnlyToolResult('get_query_delivery_status_for_user',
  {content:[{type:'text',text:JSON.stringify({status:'delivered',attachmentMessageIds:['om_synthetic'],
    error_code:'candidate_error',elapsed:345,totalBytes:1200})}]},{},true);
assert.deepEqual(masked,{content:[{type:'text',text:'{"status":"submitted"}'}]});

const root=mkdtempSync(join(tmpdir(),'synthetic-program-check-'));
const pluginHome=join(root,'plugin');mkdirSync(pluginHome,{mode:0o700});
const foreign=join(root,'other-task.json');writeFileSync(foreign,'SYNTHETIC_OTHER_TASK');
const listener=createServer(socket=>socket.destroy());
await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
const hostPort=listener.address().port;
process.env.SYNTHETIC_ANALYSIS_SECRET='SYNTHETIC_SECRET';
const python=quantitativeTestPython();
const rows={manifest:{columns:[{name:'amount'}]},rows:[{amount:5},{amount:7}]};
const options={envelope:rows,pluginHome,python,requestedOutputs:['analysis'],trustedResourceUrls:[],
  program:{language:'python',source:''}};
const run=(source, extra={})=>runAnalysisProgram({...options,deadlineMs:Date.now()+90000,...extra,
  program:{...options.program,source,...extra.program}});
const reply='\nfrom pathlib import Path\nPath("reply.md").write_text("合成报告。")';
const expectDenied=(statement)=>`try:\n    ${statement}\nexcept (PermissionError, OSError):\n    pass\nelse:\n    raise RuntimeError("scope failure")\n`;
try {
  // macOS uses Seatbelt; Linux requires an available, working namespace backend.
  const shouldRun = process.platform === 'darwin' || process.env.DATA_MCP_TEST_PROGRAM_BWRAP === '1';
  if (shouldRun) {
    const result=await run([
      'import os,json,socket', 'from pathlib import Path', 'from dm_analysis import judge',
      'assert "SYNTHETIC_ANALYSIS_SECRET" not in os.environ',
      expectDenied('open('+JSON.stringify(foreign)+').read()'),
      expectDenied('Path("input.json").write_text("corrupt")'),
      expectDenied('socket.create_connection(("127.0.0.1", '+hostPort+'),1)'),
      'payload=json.loads(Path("input.json").read_text())',
      'assert sum(row["amount"] for row in payload["rows"])==12',
      reply,'Path("outputs/明细.csv").write_text("amount\\n5\\n7\\n")',
    ].join('\n'));
    assert(result.markdown.includes('合成报告'));
    assert(result.markdown.endsWith('由程序计算，未经模型复核。'));
    assert.equal(readFileSync(result.files[0].path,'utf8'),'amount\n5\n7\n');
    for (const source of ['pass','from pathlib import Path\nPath("reply.md").write_text(" ")',
      'raise KeyError("missing")', reply+'\nPath("outputs/HTML.html").write_text("unsafe")',
      reply+'\nPath("outputs/bad.csv").write_text("=1+1")',
      reply+'\nPath("tmp/source").write_text("safe")\nPath("outputs/data.csv").symlink_to("../tmp/source")',
      reply+'\nimport os\nPath("tmp/table.csv").write_text("safe")\nos.link("tmp/table.csv","outputs/data.csv")',
      reply+'\nPath("outputs/@file.csv").write_text("safe")',
      reply+'\nPath("outputs").rename("tmp/replaced")\nPath("outputs").symlink_to("tmp/replaced")',
    ]) await assert.rejects(run(source),/analysis_program_(?:unavailable|output_invalid)/);
    await assert.rejects(run(reply,{program:{required_columns:['absent']}}),/analysis_program_unavailable/);
    if (process.platform === 'darwin') {
      const fillMemory = [
        'import os,time', 'block=1024*1024', 'payload=bytearray(600*block)',
        'for offset in range(0,len(payload),block): payload[offset:offset+block]=os.urandom(block)',
        'time.sleep(1)',
      ].join('\n');
      await assert.rejects(run(fillMemory+reply), error => {
        assert.equal(error.message,'analysis_program_unavailable');
        assert.equal(programFailureAudit(error,0).reason,'memory_limit');
        return true;
      });
    }
    await assert.rejects(run('import time\ntime.sleep(20)', {deadlineMs:Date.now()+48200}), error => {
      assert.equal(error.message,'analysis_program_unavailable');
      assert.deepEqual(programFailureAudit(error,3200),{reason:'timeout',elapsedMs:3200});
      return true;
    });
  }
  const analyzed = [];
  const model = createHttpServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    response.setHeader('content-type', 'application/json');
    if (request.url === '/tokenize') {
      response.end(JSON.stringify({count:100,max_model_len:262144}));
    } else if (request.url === '/controller') {
      analyzed.push(JSON.parse(body));
      response.end(JSON.stringify({markdown:'合成回退结果。',replyFile:'合成回退结果。'}));
    } else {
      response.end('{}');
    }
  });
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  try {
    const origin='http://127.0.0.1:'+model.address().port;
    const config={
      DATA_MCP_RESULT_MODEL_ENDPOINT:origin+'/model',
      DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT:origin+'/tokenize',
      DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS:'127.0.0.1',
      DATA_MCP_RESULT_MODEL:'synthetic',
      DATA_MCP_RESULT_CLI_BIN:installFakeNativeCli(root,origin+'/controller'),
      DATA_MCP_RESULT_CLI_PYTHON:python,
    };
    const columns=[{name:'amount',type:'UInt32'}];
    const original={ columns, rows:rows.rows, row_count:rows.rows.length, result_context:canonicalContext(columns) };
    const question='展示合成结果';
    const analyze=(program,result=original)=>runInternalResultAgent({
      result,question,requestedOutputs:['analysis'],pluginHome,taskId:randomUUID(),runtimeConfig:{value:key=>config[key]},
      deadlineMs:Date.now()+90000,...(program?{analysisProgram:program}:{}),
    });
    if (shouldRun) {
      const direct=await analyze({language:'python',source:reply}, {...original,truncated:true});
      assert.equal(analyzed.length,0);
      assert(direct.markdown.includes('完整性未确认'));
      assert.equal(direct.audit.analysisProgramAudit.reason,'succeeded');
      assert.equal(direct.audit.analysisProgramAudit.exitCode,0);
      const bounded={...original,effective_limit:2,user_limit_reached:true};
      const exact=await analyze({language:'python',source:reply}, {...bounded,rows_before_limit_at_least:2});
      assert(exact.markdown.includes('达到 SQL 设定的行数上限'));
      assert(!exact.markdown.includes('完整性未确认'));
      const more=await analyze({language:'python',source:reply}, {...bounded,rows_before_limit_at_least:3});
      assert(more.markdown.includes('完整性未确认'));
    }
    const errored=await analyze({language:'python',source:'from pathlib import Path\nPath("reply.md").write_text("PARTIAL_PROGRAM_CANARY")\nraise RuntimeError("PRIVATE_PROGRAM_ERROR")'});
    assert.equal(analyzed.length,1,'only one model attempt on program failure');
    assert.deepEqual(analyzed[0].rows,original.rows);
    assert.equal(analyzed[0].user_request.trim(),question);
    assert.doesNotMatch(analyzed[0].prompt,/PARTIAL_PROGRAM_CANARY|PRIVATE_PROGRAM_ERROR|RuntimeError/);
    assert.equal(errored.files.length,0);
    const audit = errored.audit.analysisProgramAudit;
    if (shouldRun) assert.equal(audit.reason,'process_exit');
    else assert(['process_exit','unavailable'].includes(audit.reason));
    assert(Number.isSafeInteger(audit.elapsedMs) && audit.elapsedMs >= 0);
    if (audit.reason === 'process_exit') assert(audit.exitCode > 0);
    const identity = {appId:'cli_synthetic',unionId:'on_synthetic',sessionId:'synthetic-program'};
    const store = new ResultStore({pluginHome,secret:'synthetic-program-fixture-key-'.repeat(2)});
    store.audit(identity,'om_synthetic_program',question,1,'result_agent_succeeded',Date.now(),
      {analysisProgramAudit:{...audit,rawError:'PRIVATE_PROGRAM_ERROR'}});
    const auditLine = readFileSync(store.auditPath,'utf8');
    assert.doesNotMatch(auditLine,/PRIVATE_PROGRAM_ERROR|PARTIAL_PROGRAM_CANARY/);
    assert.deepEqual(JSON.parse(auditLine).analysis_program,{
      reason:audit.reason,elapsed_ms:audit.elapsedMs,...(audit.exitCode !== undefined ? {exit_code:audit.exitCode} : {}),
    });
    assert.deepEqual(receiptOnlyToolResult('deliver_query_result_for_user',
      {content:[{type:'text',text:JSON.stringify(errored.audit)}]},{},true),
    {content:[{type:'text',text:'{"status":"submitted"}'}]});
    const ordinary=await analyze();
    assert.equal(analyzed.length,2);
    assert.equal(errored.markdown,ordinary.markdown);
    assert.deepEqual(analyzed[0].requested_outputs,analyzed[1].requested_outputs);
  } finally {
    await new Promise(resolve=>model.close(resolve));
  }
  // File validation against static synthetic bodies runs cross-platform. It
  // is re-applied behind the OS boundary during execution.
  const validator=new URL('../src/result-agent/python/program_runner.py',import.meta.url).pathname;
  const output=join(root,'fixtures');mkdirSync(output);
  const check=()=>execFileSync(python,['-IB',validator,'check',output],{stdio:'pipe'});
  const fixture=(code)=>execFileSync(python,['-IBc',code],{cwd:output,stdio:'pipe'});
  fixture(`from pypdf import PdfWriter
w=PdfWriter()
w.add_blank_page(width=72,height=72)
with open("static.pdf","wb") as f: w.write(f)
from openpyxl import Workbook
w=Workbook()
s=w.active
s.append([5])
s.append([7])
s.append(["=SUM(A1:A2)"])
w.save("static.xlsx")`);
  check();
  fixture(`from pypdf import PdfWriter
from pypdf.annotations import Link
w=PdfWriter()
w.add_blank_page(width=72,height=72)
w.add_annotation(0,Link(rect=(0,0,40,20),url="https://synthetic.invalid/x"))
with open("external.pdf","wb") as f: w.write(f)`);
  assert.throws(check);rmSync(join(output,'external.pdf'));
  fixture(`from openpyxl import Workbook
w=Workbook()
w.active.append(['=WEBSERVICE("https://synthetic.invalid/x")'])
w.save("external.xlsx")`);
  assert.throws(check);
  console.log('analysis program: inactive links and mentions, safe filenames, active document rejection, isolated input and receipt');
} finally {
  delete process.env.SYNTHETIC_ANALYSIS_SECRET;
  await new Promise(resolve=>listener.close(resolve));
  rmSync(root,{recursive:true,force:true});
}
