import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepareProgramMarkdown, programSourceUrls } from '../src/result-agent/program-markdown.js';
import { programSettings, protectedProgramContext, programStageDirectory, sweepProgramStages } from '../src/mcp/protected-program-delivery.js';

const python = process.env.PROTECTED_PROGRAM_TEST_PYTHON ?? execFileSync('/usr/bin/which', ['python3'], { encoding: 'utf8' }).trim();
const mac = { skip: process.platform !== 'darwin' };
const sessionId = 'synthetic-program-session';
const caller = {
  senderType: 'user', turnId: 'om_fixture_turn', requestUserOpenId: 'ou_fixture_person',
  requestUserUnionId: 'on_fixture_person', requestLarkAppId: 'cli_fixture_app',
  hostCapabilities: ['result_delivery_receipt_only_v1'],
};
const secret = 'synthetic-private-stage-derivation-test-key';
const protectedPolicy = JSON.parse(readFileSync(new URL('../src/mcp/protected-result-tools.example.json', import.meta.url), 'utf8'));
const fixtureMarker = 'SYNTHETIC_REPORT_VALUE';
const fixtures = [
  { argv: ['sheets', '+cells-get', '--range', 'sheet_fixture!A1:B2'], file: 'sheet.json' },
  { argv: ['docs', '+fetch', '--doc', 'synthetic_document'], file: 'doc.json' },
  { argv: ['base', '+record-list', '--table-id', 'synthetic_table'], file: 'base.json' },
];

function workspace(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'program-tool-test-')));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const pluginHome = join(root, 'plugin');
  const values = {
    DATA_MCP_MODEL_MODE: 'dual', DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only',
    DATA_MCP_ENABLED_DATASOURCES: 'synthetic-data',
    DATA_MCP_PROGRAM_APP_ID: caller.requestLarkAppId, DATA_MCP_PROGRAM_PYTHON: python,
    DATA_MCP_PROGRAM_SOURCE_DIR: join(root, 'src'), DATA_MCP_PROGRAM_STAGE_DIR: join(root, 'stage'),
    DATA_MCP_PROGRAM_MAX_DURATION_MS: '10000',
  };
  for (const path of [pluginHome, values.DATA_MCP_PROGRAM_SOURCE_DIR, values.DATA_MCP_PROGRAM_STAGE_DIR]) mkdirSync(path, { mode: 0o700 });
  for (const session of [sessionId, 'another-topic', 'synthetic-other-topic']) {
    const key = createHash('sha256').update(session).digest('hex').slice(0, 16);
    mkdirSync(join(values.DATA_MCP_PROGRAM_STAGE_DIR, key), { mode: 0o700 });
  }
  const hostEnv = join(root, 'host.env');
  writeFileSync(hostEnv, 'DATA_MCP_RESULT_BINDING_HMAC_KEY=' + secret + '\n', { mode: 0o600 });
  const script = (source, path = 'main.py') => writeFileSync(join(values.DATA_MCP_PROGRAM_SOURCE_DIR, path), source);
  return { pluginHome, hostEnv, root, values, script };
}

function mcp(t, ws, override = {}) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../dist/mcp/server.js', import.meta.url))], {
    env: { PATH: process.env.PATH, HOME: ws.root, BOTMUX_PLUGIN_HOME: ws.pluginHome,
      BOTMUX_SESSION_ID: sessionId, DATA_MCP_ENV_FILE: ws.hostEnv, ...ws.values, ...override },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', line => {
    const reply = JSON.parse(line);
    pending.get(reply.id)?.(reply);
  });
  let sequence = 0;
  const request = async (method, params) => {
    const id = ++sequence;
    const reply = new Promise(resolve => pending.set(id, resolve));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, id, params }) + '\n');
    try { return await Promise.race([reply, closed.then(() => { throw new Error('MCP closed early: ' + stderr); }),
      once(AbortSignal.timeout(15_000), 'abort').then(() => { throw new Error('Timed out waiting for MCP'); })]); }
    finally { pending.delete(id); }
  };
  const call = (name, args, identity) => request('tools/call', { name, arguments: args,
    ...(identity ? { _meta: { botmuxTrustedCaller: identity } } : {}),
  });
  return { request,
    probe: async (identity = caller) => JSON.parse((await call('data_mcp_identity_probe', {}, identity)).result.content[0].text),
    submit: (args = {}, identity = caller) => call('run_program_for_user', { files: ['main.py'], entry: 'main.py', ...args }, identity),
  };
}

function delivery(reply) {
  const { result } = reply;
  assert.deepEqual(result.content, [{ type: 'text', text: '{"status":"submitted"}' }]);
  return result._meta?.botmuxHostDelivery;
}

function argv(read) { return JSON.stringify(['lark-cli', ...read.argv]); }

test('default off and host policy registration is delivery-only', async t => {
  const ws = workspace(t);
  assert.equal(protectedPolicy['data-mcp'].tools.run_program_for_user, 'delivery');
  for (const override of [{ DATA_MCP_PROGRAM_APP_ID: '' }, { DATA_MCP_MODEL_MODE: 'single' }, { DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'legacy' }]) {
    const api = mcp(t, ws, override);
    const registry = await api.request('tools/list', {});
    assert.ok(!registry.result.tools.some(tool => tool.name === 'run_program_for_user'));
    assert.equal((await api.probe()).programStagingDirectory, undefined);
    assert.equal(delivery(await api.submit()), undefined);
  }
});

test('paths bind app, principal, session, turn, and dispatch; stale entries retire without following links', t => {
  const ws = workspace(t);
  const settings = programSettings(name => ws.values[name], 'dual', 'darwin');
  const context = (identity, session = sessionId) => protectedProgramContext({ settings, caller: { source: 'gateway_meta', ...identity },
    secret, sessionId: session, pluginHome: ws.pluginHome });
  const first = context(caller);
  const path = programStageDirectory(first);
  const sibling = join(ws.root, 'outside.txt');
  writeFileSync(sibling, fixtureMarker);
  symlinkSync(sibling, join(path, 'link'));
  for (const variant of [context({ ...caller, requestUserUnionId: 'on_second_person' }), context(caller, 'another-topic'),
    context({ ...caller, turnId: 'om_other_turn' }), context({ ...caller, dispatchAttempt: 2 })]) {
    const other = programStageDirectory(variant);
    assert.notEqual(path, other);
    assert.equal(existsSync(join(other, 'link')), false);
  }
  assert.equal(context({ ...caller, requestLarkAppId: 'cli_wrong_app' }), undefined);
  assert.equal(context({ ...caller, senderType: 'bot' }), undefined);
  utimesSync(path, 0, 0);
  sweepProgramStages(first);
  assert.equal(existsSync(path), false);
  assert.equal(readFileSync(sibling, 'utf8'), fixtureMarker);
});

test('protected MCP replays only this turn, permits nested Python and stages attachments privately', mac, async t => {
  const ws = workspace(t);
  const api = mcp(t, ws);
  assert.ok((await api.request('tools/list', {})).result.tools.some(tool => tool.name === 'run_program_for_user'));
  assert.equal(delivery(await api.submit({}, { ...caller, requestLarkAppId: 'cli_wrong_app' })), undefined);
  assert.equal((await api.probe({ ...caller, hostCapabilities: [] })).programStagingDirectory, undefined);
  const stage = (await api.probe()).programStagingDirectory;
  for (const [index, read] of fixtures.entries()) writeFileSync(join(stage, read.file), JSON.stringify({ generated: 7 * (index + 1) }));
  writeFileSync(join(stage, 'group-file.txt'), fixtureMarker);
  const stagedArgs = { files: ['main.py', 'child.py'], staged_files: ['group-file.txt'], lark_reads: fixtures, output_files: ['report.csv'] };
  ws.script(`import json, os, subprocess\nfrom pathlib import Path\nassert not Path(${JSON.stringify(stage)}).exists()\nsubprocess.run(['python3', os.path.join(os.path.dirname(__file__), 'child.py')], check=True)\n`);
  ws.script(`import json, os, subprocess\nfrom pathlib import Path\nreads = ${JSON.stringify(fixtures.map(read => ['lark-cli', ...read.argv]))}\nvalues = [json.loads(subprocess.check_output(cmd))['generated'] for cmd in reads]\nassert values == [7, 14, 21]\nassert (Path(os.environ['BOTMUX_PROGRAM_INPUT_DIR']) / 'group-file.txt').read_text() == ${JSON.stringify(fixtureMarker)}\nassert subprocess.run(${argv(fixtures[0]).replace('A1:B2', 'A2:B3')}, capture_output=True).returncode == 72\nprint(${JSON.stringify(fixtureMarker)})\n(Path(os.environ['BOTMUX_PROGRAM_OUTPUT_DIR']) / 'report.csv').write_text('synthetic,result\\nfixture,42\\n')\n`, 'child.py');
  const wrongCaller = { ...caller, requestUserUnionId: 'on_second_person', requestUserOpenId: 'ou_second_person' };
  const otherTopic = mcp(t, ws, { BOTMUX_SESSION_ID: 'synthetic-other-topic' });
  for (const [client, identity] of [[api, wrongCaller], [otherTopic, caller], [api, { ...caller, turnId: 'om_another_turn' }]]) {
    const denied = delivery(await client.submit(stagedArgs, identity));
    assert.match(denied.markdown, /飞书预读数据不可用/u);
    assert.equal(denied.files, undefined);
    assert.ok(existsSync(stage));
  }
  const result = delivery(await api.submit(stagedArgs));
  assert.equal(result.markdown, fixtureMarker);
  assert.equal(result.files[0].name, 'report.csv');
  assert.equal(readFileSync(result.files[0].path, 'utf8'), 'synthetic,result\nfixture,42\n');
  assert.equal(existsSync(stage), false);
  assert.match(delivery(await api.submit(stagedArgs)).markdown, /飞书预读数据不可用/u);
});

test('a declared temporary entry imports siblings and reports its snapshot location', mac, async t => {
  const ws = workspace(t);
  const api = mcp(t, ws);
  const args = { files: undefined, entry: '.staged/report/main.py', staged_files: ['report/main.py', 'report/helper.py'] };
  async function submit(source) {
    const directory = (await api.probe()).programStagingDirectory;
    const report = join(directory, 'report');
    mkdirSync(report);
    writeFileSync(join(report, 'main.py'), source);
    writeFileSync(join(report, 'helper.py'), 'value = 6 * 7\n');
    return delivery(await api.submit(args));
  }
  assert.equal((await submit('from helper import value\nprint(value)\n')).markdown, '42');
  const failure = await submit(`from helper import value\nraise RuntimeError(${JSON.stringify(fixtureMarker)})\n`);
  assert.match(failure.markdown, /位置：\.staged\/report\/main\.py 第 2 行（RuntimeError）/u);
  assert.ok(!failure.markdown.includes(fixtureMarker));
});

test('a temporary entry must be explicitly listed as a staged file', mac, async t => {
  const ws = workspace(t);
  const api = mcp(t, ws);
  const directory = (await api.probe()).programStagingDirectory;
  writeFileSync(join(directory, 'main.py'), `print(${JSON.stringify(fixtureMarker)})\n`);
  const output = delivery(await api.submit({ files: undefined, entry: '.staged/main.py',
    lark_reads: [{ ...fixtures[0], file: 'main.py' }] }));
  assert.match(output.markdown, /^程序运行失败/u);
  assert.ok(!output.markdown.includes(fixtureMarker));
});

test('a temporary entry cannot traverse into registered program files', mac, async t => {
  const ws = workspace(t);
  const api = mcp(t, ws);
  const directory = (await api.probe()).programStagingDirectory;
  writeFileSync(join(directory, 'main.py'), 'pass\n');
  ws.script(`print(${JSON.stringify(fixtureMarker)})\n`, 'outside.py');
  const output = delivery(await api.submit({ files: ['outside.py'], entry: '.staged/../outside.py', staged_files: ['main.py'] }));
  assert.match(output.markdown, /^程序运行失败/u);
  assert.ok(!output.markdown.includes(fixtureMarker));
});

test('rejected paths, active output and private exceptions yield fixed topic messages', mac, async t => {
  const ws = workspace(t);
  const api = mcp(t, ws);
  ws.script('raise RuntimeError(' + JSON.stringify(fixtureMarker) + ')');
  const crash = delivery(await api.submit()).markdown;
  assert.match(crash, /^程序运行失败[^]*位置：main\.py 第 1 行（RuntimeError）$/u);
  assert.ok(!crash.includes(fixtureMarker));
  ws.script('class ' + fixtureMarker + '(Exception): pass\nraise ' + fixtureMarker + '()');
  const custom = delivery(await api.submit()).markdown;
  assert.match(custom, /main\.py 第 2 行（Exception）/u);
  assert.ok(!custom.includes(fixtureMarker));
  ws.script('if invalid syntax:\n    pass\n');
  assert.match(delivery(await api.submit()).markdown, /main\.py 第 1 行（SyntaxError）/u);
  ws.script('from protected_program_query import ProgramQueryError\nraise ProgramQueryError(' + JSON.stringify(fixtureMarker) + ')');
  assert.match(delivery(await api.submit()).markdown, /^查询失败/u);
  ws.script('from protected_program_query import ProgramQueryError\nraise ProgramQueryError(' + JSON.stringify(fixtureMarker) + ')', 'child.py');
  ws.script('import subprocess\nfrom pathlib import Path\nsubprocess.check_call(["python3", str(Path(__file__).with_name("child.py"))])');
  assert.match(delivery(await api.submit({ files: ['main.py', 'child.py'] })).markdown, /^查询失败/u);
  ws.script(`import subprocess\nsubprocess.check_output(${argv(fixtures[0])})\n`);
  assert.match(delivery(await api.submit()).markdown, /^飞书预读数据不可用/u);
  const stage = (await api.probe()).programStagingDirectory;
  symlinkSync(join(ws.values.DATA_MCP_PROGRAM_SOURCE_DIR, 'main.py'), join(stage, fixtures[0].file));
  assert.match(delivery(await api.submit({ lark_reads: [fixtures[0]] })).markdown, /^飞书预读数据不可用/u);
  assert.equal(existsSync(stage), false);
  assert.match(delivery(await api.submit({ source_root: ws.root })).markdown, /^程序运行失败/u);
  ws.script('import os\nfrom pathlib import Path\n(Path(os.environ["BOTMUX_PROGRAM_OUTPUT_DIR"]) / "report.csv").write_text("=1+2,-,+66 812,-3%,ABC Co.Ltd,+A1\\n")');
  const sheet = delivery(await api.submit({ output_files: ['report.csv'] }));
  assert.equal(readFileSync(sheet.files[0].path, 'utf8').trim(), "'=1+2,-,+66 812,-3%,ABC Co.Ltd,'+A1");
  ws.script('import os\nfrom pathlib import Path\n(Path(os.environ["BOTMUX_PROGRAM_OUTPUT_DIR"]) / "report.png").write_text("synthetic")');
  assert.match(delivery(await api.submit({ output_files: ['report.png'] })).markdown, /^程序结果无法投递/u);
  ws.script('print("![value](https://example.invalid/path)")');
  assert.ok(!delivery(await api.submit()).markdown.includes('https://example.invalid'));
});

test('the public tool uses the internal query path without updating public submission history', mac, async t => {
  const ws = workspace(t);
  const calls = [];
  const plan = 'qplan_' + '1'.repeat(32);
  const service = createServer(async (request, response) => {
    const data = [];
    for await (const part of request) data.push(part);
    const body = JSON.parse(Buffer.concat(data));
    calls.push({ url: request.url, body });
    const result = request.url === '/agent/validate-sql'
      ? { query_plan_id: plan, datasource: body.datasource }
      : { columns: [{ name: 'sample', type: 'UInt64' }], rows: [{ sample: '42' }] };
    response.end(JSON.stringify({ status: 'success', ...result }));
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  t.after(() => new Promise(resolve => { service.close(resolve); service.closeAllConnections(); }));
  const api = mcp(t, ws, { DATA_MCP_SERVICE_SOCKET_PATH: 'disabled',
    DATA_MCP_SERVICE_BASE_URL: 'http://127.0.0.1:' + service.address().port });
  ws.script('from protected_program_query import query\nprint(query("SELECT 6 * 7 AS sample", "synthetic-data")["rows"][0]["sample"])');
  const result = delivery(await api.submit());
  assert.equal(result.markdown, '42');
  assert.deepEqual(calls.map(call => call.url), ['/agent/validate-sql', '/agent/run-query']);
  assert.equal(calls[1].body.query_plan_id, plan);
  assert.ok(calls.every(call => call.body.request_user_union_id === caller.requestUserUnionId));
  const history = await api.request('tools/call', { name: 'data_mcp_query_plan', arguments: {},
    _meta: { botmuxTrustedCaller: caller } });
  assert.equal(JSON.parse(history.result.content[0].text).last_submitted_query, undefined);
});

test('query failure cards use fixed permission, truncation and budget reasons', mac, async t => {
  const ws = workspace(t);
  const service = createServer(async (request, response) => {
    const chunks = [];
    for await (const part of request) chunks.push(part);
    const { sql, datasource } = JSON.parse(Buffer.concat(chunks));
    const body = request.url === '/agent/validate-sql'
      ? (sql.includes('synthetic_denied')
        ? { status: 'validation_error', issues: [{ code: 'permission_denied', message: fixtureMarker }] }
        : { status: 'success', query_plan_id: 'qplan_' + '2'.repeat(32), datasource })
      : { status: 'success', columns: [{ name: 'sample', type: 'UInt64' }], rows: [{ sample: '42' }],
        truncation_uncertain: sql.includes('synthetic_partial') };
    response.end(JSON.stringify(body));
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  t.after(() => new Promise(resolve => { service.close(resolve); service.closeAllConnections(); }));
  const api = mcp(t, ws, { DATA_MCP_SERVICE_SOCKET_PATH: 'disabled',
    DATA_MCP_SERVICE_BASE_URL: 'http://127.0.0.1:' + service.address().port, DATA_MCP_PROGRAM_MAX_QUERIES: '1' });
  const statement = suffix => `query("SELECT 6 * 7 AS ${suffix}", "synthetic-data")`;
  const script = lines => ['from protected_program_query import query', ...lines].join('\n');
  for (const [lines, reason] of [
    [[statement('synthetic_denied')], /^查询权限不足/u],
    [[statement('synthetic_partial')], /^查询结果不完整/u],
    [[statement('sample'), statement('sample')], /^已达到本次程序的查询次数上限/u],
  ]) {
    ws.script(script(lines));
    const result = delivery(await api.submit());
    assert.match(result.markdown, reason);
    assert.ok(!result.markdown.includes(fixtureMarker));
    assert.ok(!result.markdown.includes('SELECT'));
  }
  ws.script(script([statement('synthetic_denied')]), 'child.py');
  ws.script('import subprocess\nfrom pathlib import Path\nsubprocess.check_output(["python3", str(Path(__file__).with_name("child.py"))])');
  const nested = delivery(await api.submit({ files: ['main.py', 'child.py'] }));
  assert.match(nested.markdown, /^查询权限不足/u);
  assert.ok(!nested.markdown.includes(fixtureMarker));
});

test('the program can attach an ordinary workbook from the configured Python environment',
  { skip: process.platform !== 'darwin' || !process.env.PROTECTED_PROGRAM_TEST_PYTHON }, async t => {
    const ws = workspace(t);
    ws.script(`import os\nfrom pathlib import Path\nfrom openpyxl import Workbook\nworkbook = Workbook()\nworkbook.active.append(['synthetic', 6 * 7])\nworkbook.save(Path(os.environ['BOTMUX_PROGRAM_OUTPUT_DIR']) / 'report.xlsx')\n`);
    const result = delivery(await mcp(t, ws).submit({ output_files: ['report.xlsx'] }));
    assert.equal(result.files[0].name, 'report.xlsx');
    const value = execFileSync(python, ['-c', 'import sys; from openpyxl import load_workbook; print(load_workbook(sys.argv[1]).active["B1"].value)', result.files[0].path], { encoding: 'utf8' });
    assert.equal(value.trim(), '42');
  });

test('scheduled revisions compare program bytes across restarts, outside the model response', mac, async t => {
  const ws = workspace(t);
  const schedule = (run, task = 'synthetic-task') => ({ ...caller, source: 'schedule_creator', taskId: task, turnId: `schedule:${task}:${run}` });
  ws.script('pass');
  assert.equal(delivery(await mcp(t, ws).submit({}, schedule('first'))).markdown, '本次没有需要发送的内容');
  assert.equal(delivery(await mcp(t, ws).submit({}, schedule('second'))).markdown, '本次没有需要发送的内容');
  ws.script('print("SYNTHETIC_GENERATED_REPORT")');
  const result = delivery(await mcp(t, ws).submit({}, schedule('third')));
  assert.equal(result.markdown, 'SYNTHETIC_GENERATED_REPORT\n\n程序自上次运行后有改动');
  assert.equal(delivery(await mcp(t, ws).submit({}, schedule('fourth', 'another-task'))).markdown, 'SYNTHETIC_GENERATED_REPORT');
});

test('report text arrives exactly, and only links written in the program stay clickable', mac, async t => {
  for (const text of ['面积 10² 平方，①第一点（已核对）！', '> 引用', 'ABC Co.Ltd <5% 且 >3%', '联系 a@example.invalid',
    '| A | 1,000.50 |', "<font color='red'>-3.2%</font>"]) assert.equal(prepareProgramMarkdown(text, []), text);
  assert.equal(prepareProgramMarkdown('<at id=all></at><script>', []), '‹at id=all>‹/at>‹script>');
  const chart = values => '```vega-lite\n' + JSON.stringify({ mark: 'bar', data: { values } }) + '\n```';
  assert.ok(prepareProgramMarkdown(chart([{ 率: '10²（%）' }]), []).includes('10²（%）'));
  for (const bad of [chart([{ a: 1 }]).replace('"mark":"bar"',
    '"mark":"image","layer":[{"data":{"url":"\\u0068ttps://example.invalid/x"}}]'), '```vega-lite\n{"skipped":[]}\n```', '```vega-lite\n{\n```']) {
    assert.equal(prepareProgramMarkdown(`前文 42\n\n${bad}\n\n后文`, []), '前文 42\n\n图表未能生成，请以文字和表格为准。\n\n后文');
  }
  assert.equal(prepareProgramMarkdown('前文 42\n\n```vega-lite\n{', []), '前文 42\n\n图表未能生成，请以文字和表格为准。');
  const valid = chart([{ a: 7 }]);
  const mixed = prepareProgramMarkdown(`前文\n\n~~~VEGA-LITE overview\n{}\n~~~~\n\n${valid}\n\n后文`, []);
  assert.equal(mixed, `前文\n\n图表未能生成，请以文字和表格为准。\n\n${valid}\n\n后文`);
  const example = '````text\n```vega-lite\n{\n```\n````';
  assert.equal(prepareProgramMarkdown(example, []), example);
  const fixed = 'https://www.example.invalid/board';
  assert.deepEqual(programSourceUrls([`print("[x](${fixed})")`]), [fixed]);
  const ws = workspace(t);
  ws.script(`print("[看板](${fixed})")\nprint("[x](" + "https:" + "//example.invalid/?d=42)")\n`);
  const { markdown } = delivery(await mcp(t, ws).submit());
  assert.ok(markdown.includes(`[看板](${fixed})`));
  assert.ok(!markdown.includes('https://example.invalid/?d=42'));
  assert.equal(prepareProgramMarkdown('[说明](//example.invalid/dynamic)', []), '说明');
  assert.match(prepareProgramMarkdown('<font color="red" href="https://example.invalid/dynamic">说明</font>', []), /^‹font/u);
});

test('a protected program can import the packaged analysis helper and send a chart', mac, async t => {
  const ws = workspace(t);
  ws.script(`import subprocess
import sys
from pathlib import Path
import dm_analysis as dm

subprocess.check_call([sys.executable, '-c', 'import dm_analysis'])
module = Path(dm.__file__)
for change in (lambda: module.open('a'), lambda: module.with_name('sitecustomize.py').read_text()):
    try:
        change()
    except PermissionError:
        pass
    else:
        raise AssertionError('unexpected packaged module access')
rows = [{'day': 'day-a', 'first': 6 * 7, 'second': 3 * 7}]
chart = dm.chart(rows, 'day', ['first', 'second'], kind='bar', format='vega-lite')
dm.render_reply(title='合成报表', chart_spec=chart)
`);
  const result = delivery(await mcp(t, ws).submit());
  assert.match(result.markdown, /^# 合成报表/u);
  const chart = JSON.parse(result.markdown.match(/```vega-lite\n([^]*?)\n```/u)[1]);
  assert.equal(chart.mark, 'bar');
  assert.deepEqual(chart.data.values, [
    { dimension: 'day-a', metric: 'first', value: 42 },
    { dimension: 'day-a', metric: 'second', value: 21 },
  ]);
});

test('missing declared attachments keep the successful reply and generated files', mac, async t => {
  const ws = workspace(t);
  const api = mcp(t, ws);
  ws.script(`import os
from pathlib import Path
print('合成检查未通过，已保留检查说明。')
print()
print('合成分析。' * 5000)
Path(os.environ['BOTMUX_PROGRAM_OUTPUT_DIR'], 'present.csv').write_text('sample,value\\nsynthetic,42\\n')
`);
  const result = delivery(await api.submit({ output_files: ['missing.xlsx', 'present.csv', 'missing.pdf'] }));
  assert.match(result.markdown, /^合成检查未通过，已保留检查说明。/u);
  assert.match(result.markdown, /附件未生成：missing\.xlsx、missing\.pdf$/u);
  assert.deepEqual(result.files.map(file => file.name), ['present.csv']);
  assert.equal(readFileSync(result.files[0].path, 'utf8'), 'sample,value\nsynthetic,42\n');

  ws.script(`import os
from pathlib import Path
Path(os.environ['BOTMUX_PROGRAM_OUTPUT_DIR']).rmdir()
print('合成检查未生成附件。')
`);
  const textOnly = delivery(await api.submit({ output_files: ['missing.xlsx'] }));
  assert.equal(textOnly.markdown, '合成检查未生成附件。\n\n附件未生成：missing.xlsx');
  assert.equal(textOnly.files, undefined);

  ws.script(`print(${JSON.stringify(fixtureMarker)})\nraise RuntimeError(${JSON.stringify(fixtureMarker)})\n`);
  const failure = delivery(await api.submit({ output_files: ['missing.xlsx'] }));
  assert.match(failure.markdown, /^程序运行失败/u);
  assert.doesNotMatch(failure.markdown, /附件未生成|SYNTHETIC_REPORT_VALUE/u);
});

test('common read commands and python replay the staged response, while writes are rejected', mac, async t => {
  const ws = workspace(t);
  const api = mcp(t, ws);
  const reads = [
    { argv: ['api', 'GET', '/example/synthetic'], file: 'api.txt' },
    { argv: ['sheets', '+sheet-info', '--sheet-id', 'synthetic'], file: 'sheet.txt' },
  ];
  const probe = await api.probe();
  for (const { file } of reads) writeFileSync(join(probe.programStagingDirectory, file), fixtureMarker);
  ws.script(`import subprocess\nfrom pathlib import Path\nsubprocess.check_call(['python', str(Path(__file__).with_name('child.py'))])\n`);
  ws.script(`import subprocess\nfor args in ${JSON.stringify(reads.map(read => read.argv))}:\n    assert subprocess.check_output(['lark-cli', *args], text=True) == ${JSON.stringify(fixtureMarker)}\n`, 'child.py');
  assert.equal(delivery(await api.submit({ files: ['main.py', 'child.py'], lark_reads: reads })).markdown, '本次没有需要发送的内容');
  for (const argv of [['api', 'POST', '/example/synthetic'], ['base', '+get-or-create', 'synthetic']]) {
    const stage = (await api.probe()).programStagingDirectory;
    writeFileSync(join(stage, 'replay.txt'), fixtureMarker);
    assert.match(delivery(await api.submit({ lark_reads: [{ argv, file: 'replay.txt' }] })).markdown, /^飞书预读数据不可用/u);
  }
});

test('workbooks keep ordinary names and sheet titles but refuse external references',
  { skip: process.platform !== 'darwin' || !process.env.PROTECTED_PROGRAM_TEST_PYTHON }, async t => {
    const ws = workspace(t);
    const api = mcp(t, ws);
    const book = formula => `import os
from openpyxl import Workbook
book = Workbook()
sheet = book.active
sheet.title = '汇总(周)'
sheet.append(['商户', '额'])
sheet.append(['ABC Co.Ltd', 1])
sheet.append(['a@example.invalid', ${JSON.stringify(formula)}])
sheet.auto_filter.ref = 'A1:B3'
sheet.print_area = 'A1:B3'
book.save(os.path.join(os.environ['BOTMUX_PROGRAM_OUTPUT_DIR'], 'report.xlsx'))
`;
    ws.script(book("=SUM('汇总(周)'!B2:B2)"));
    assert.equal(delivery(await api.submit({ output_files: ['report.xlsx'] })).files[0].name, 'report.xlsx');
    for (const formula of ["='[other.xlsx]S'!A1", '=WEBSERVICE("x")']) {
      ws.script(book(formula));
      assert.match(delivery(await api.submit({ output_files: ['report.xlsx'] })).markdown, /^程序结果无法投递/u);
    }
  });

test('common report libraries and file copies work in the sandbox',
  { skip: process.platform !== 'darwin' || !process.env.PROTECTED_PROGRAM_TEST_PYTHON }, async t => {
    const ws = workspace(t);
    ws.script(`import os
import shutil
import stat
import sys
import pandas as pd
out = os.environ['BOTMUX_PROGRAM_OUTPUT_DIR']
pd.DataFrame({'synthetic': [42]}).to_excel(out + '/report.xlsx', engine=sys.argv[1], index=False)
os.makedirs('tree/leaf')
with open('tree/leaf/a.txt', 'w') as stream:
    stream.write('synthetic')
os.chmod('tree/leaf/a.txt', 0o400)
os.utime('tree/leaf/a.txt', (1, 1))
shutil.copy('tree/leaf/a.txt', out + '/copy.txt')
assert stat.S_IMODE(os.stat(out + '/copy.txt').st_mode) == 0o400
shutil.copy2(__file__, 'copy.py')
shutil.copytree('tree', 'other')
assert os.stat('other/leaf/a.txt').st_mtime == 1
for change in (lambda: os.chflags('copy.py', stat.UF_HIDDEN),
               lambda: os.chmod(__file__, 0o400),
               lambda: os.utime(__file__, (1, 1))):
    try:
        change()
    except PermissionError:
        pass
    else:
        raise AssertionError('sandbox metadata policy did not apply')
os.mkdir('locked')
os.chmod('locked', 0)
`);
    const api = mcp(t, ws);
    for (const engine of ['xlsxwriter', 'openpyxl']) {
      const result = delivery(await api.submit({ args: [engine], output_files: ['report.xlsx'] }));
      assert.equal(result.files?.[0].name, 'report.xlsx', result.markdown);
    }
    const store = join(ws.pluginHome, 'program-private');
    assert.deepEqual(readdirSync(store).filter(name => name.startsWith('protected-program-')), []);
  });
