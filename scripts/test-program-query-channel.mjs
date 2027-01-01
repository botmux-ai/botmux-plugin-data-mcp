import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runProtectedProgramWithQueries } from '../src/mcp/program-query-channel.js';
import { ResultStore } from '../src/mcp/result-store.js';

const macOnly = { skip: process.platform !== 'darwin' };
const caller = Object.freeze({
  source: 'gateway_meta', senderType: 'user', turnId: 'om_synthetic_turn',
  requestUserOpenId: 'ou_synthetic_reader', requestUserUnionId: 'on_synthetic_reader',
  requestLarkAppId: 'cli_synthetic_app', hostCapabilities: ['result_delivery_receipt_only_v1'],
});
const datasource = 'synthetic-data';
const session = 'synthetic-protected-session';
const sql = 'SELECT 6 * 7 AS sample';
const secondSql = 'SELECT 3 * 7 AS sample';
const writeSql = 'UPDATE synthetic_fixture SET sample = 0';
const privateCanary = 'SYNTHETIC_DATABASE_DIAGNOSTIC';
const rows = { columns: [{ name: 'sample', type: 'UInt64' }], rows: [{ sample: '42' }], row_count: 1 };
const externalSql = 'SELECT 5 AS existing_public_query';

function environment(t) {
  for (const [key, value] of Object.entries({ BOTMUX_SESSION_ID: session, DATA_MCP_MODEL_MODE: 'dual' })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
}

async function fixture(t, hooks = {}) {
  environment(t);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'private-query-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sourceRoot = join(root, 'source');
  const pluginHome = join(root, 'plugin');
  mkdirSync(sourceRoot);
  mkdirSync(pluginHome, { mode: 0o700 });
  const python = execFileSync('/usr/bin/which', ['python3'], { encoding: 'utf8' }).trim();
  const seen = [];
  const plans = new Map();
  let planCounter = 0;
  const service = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    seen.push({ path: request.url, body });
    const send = value => response.end(JSON.stringify(value));
    if (hooks.override?.(request, response, body)) return;
    if (request.url === '/agent/validate-sql') {
      if (body.sql === writeSql) {
        send({ status: 'validation_error', issues: [{ code: 'read_only_required', message: privateCanary }] });
        return;
      }
      const query_plan_id = 'qplan_' + String(++planCounter).padStart(32, '0');
      plans.set(query_plan_id, body);
      send({ status: 'success', query_plan_id, datasource: body.datasource, execution_mode: 'single' });
      return;
    }
    const plan = plans.get(body.query_plan_id);
    if (request.url !== '/agent/run-query' || !plan || plan.sql !== body.sql ||
      plan.request_user_union_id !== body.request_user_union_id || plan.datasource !== body.datasource) {
      response.writeHead(400);
      send({ status: 'error' });
      return;
    }
    plans.delete(body.query_plan_id);
    send({ status: 'success', ...rows, message: privateCanary });
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  t.after(() => new Promise(resolve => { service.close(resolve); service.closeAllConnections(); }));
  const values = {
    DATA_MCP_SERVICE_SOCKET_PATH: 'disabled',
    DATA_MCP_SERVICE_BASE_URL: 'http://127.0.0.1:' + service.address().port,
    DATA_MCP_ENABLED_DATASOURCES: datasource,
  };
  const runtimeConfig = { value: name => values[name] };
  const run = (source, options = {}, settings = {}) => {
    writeFileSync(join(sourceRoot, 'main.py'), source);
    return runProtectedProgramWithQueries({
      program: { sourceRoot, scratchRoot: root, python, files: ['main.py'], entry: 'main.py',
        deadlineMs: Date.now() + 10_000, ...options },
      caller, runtimeConfig, ...settings,
    });
  };
  return { root, pluginHome, seen, run, values };
}

async function outerView(t, fixture) {
  const secret = 'synthetic-query-boundary-test-key-0123456789';
  const config = join(fixture.root, 'host.env');
  writeFileSync(config, 'DATA_MCP_RESULT_BINDING_HMAC_KEY=' + secret + '\n', { mode: 0o600 });
  const identity = { unionId: caller.requestUserUnionId, appId: caller.requestLarkAppId, sessionId: session };
  new ResultStore({ pluginHome: fixture.pluginHome, secret }).putSubmittedQuery(identity, { sql: externalSql, datasource });
  const child = spawn(process.execPath, [fileURLToPath(new URL('../dist/mcp/server.js', import.meta.url))], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: fixture.root, BOTMUX_PLUGIN_HOME: fixture.pluginHome,
      BOTMUX_SESSION_ID: session, DATA_MCP_MODEL_MODE: 'dual', DATA_MCP_ENV_FILE: config,
      DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only', ...fixture.values },
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  const replies = new Map();
  const reader = createInterface({ input: child.stdout });
  reader.on('line', line => {
    const reply = JSON.parse(line);
    replies.get(reply.id)?.(reply);
  });
  let next = 0;
  return (method, params) => {
    const id = ++next;
    const reply = new Promise(resolve => { replies.set(id, resolve); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const timeout = AbortSignal.timeout(3_000);
    return Promise.race([reply, once(timeout, 'abort').then(() => { throw new Error('synthetic_mcp_timeout'); })])
      .finally(() => replies.delete(id));
  };
}

test('forged or unprotected host authority cannot start the internal channel', async t => {
  environment(t);
  for (const candidate of [
    { ...caller, source: 'model' },
    { ...caller, hostCapabilities: [] },
    { ...caller, callerSource: 'schedule_creator', taskId: 'synthetic_other', turnId: 'schedule:synthetic_task:run' },
  ]) {
    assert.throws(() => runProtectedProgramWithQueries({ caller: candidate }), /protected_program_query_authority_required/);
  }
});

test('queries use fresh plans and trusted identity, and errors and counts stay off MCP', macOnly, async t => {
  const f = await fixture(t);
  const view = await outerView(t, f);
  const registry = await view('tools/list', {});
  assert.ok(registry.result.tools.length > 0);
  assert.ok(!registry.result.tools.some(tool => tool.name === 'run_program_for_user' || tool.name.includes('program_query')));
  const result = await f.run(`
import json
import os
from protected_program_query import query, ProgramQueryError
fd = int(os.environ['BOTMUX_PROGRAM_QUERY_FD'])
raw = os.fdopen(os.dup(fd), 'rb')
os.write(fd, b'\\x1e' + json.dumps({'id': 1, 'sql': ${JSON.stringify(sql)}, 'datasource': ${JSON.stringify(datasource)},
                         'caller': 'on_synthetic_wrong'}).encode() + b'\\n')
assert json.loads(raw.readline())['code'] == 'invalid_query_request'
raw.close()
try:
    query(${JSON.stringify(sql)}, 'synthetic-disabled')
except ProgramQueryError as exc:
    assert exc.code == 'query_datasource_invalid'
else:
    raise AssertionError('disabled datasource accepted')
assert query(${JSON.stringify(sql)}, ${JSON.stringify(datasource)})['rows'] == [{'sample': 42}]
try:
    query(${JSON.stringify(writeSql)}, ${JSON.stringify(datasource)})
except ProgramQueryError as exc:
    assert exc.code == 'query_validation_failed'
    assert exc.issues == ('read_only_required',)
else:
    raise AssertionError('non-query statement was accepted')
assert query(${JSON.stringify(secondSql)}, ${JSON.stringify(datasource)})['rows'] == [{'sample': 42}]
`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.deepEqual(f.seen.map(({ path }) => path), [
    '/agent/validate-sql', '/agent/run-query', '/agent/validate-sql', '/agent/validate-sql', '/agent/run-query',
  ]);
  for (const { body } of f.seen) {
    assert.equal(body.request_user_union_id, caller.requestUserUnionId);
    assert.equal(body.request_lark_app_id, caller.requestLarkAppId);
    assert.equal(body.caller_session_id, session);
    assert.equal(body.caller_turn_id, caller.turnId);
  }
  assert.notEqual(f.seen[1].body.query_plan_id, f.seen[4].body.query_plan_id);
  const { source, ...gatewayCaller } = caller;
  const outer = await view('tools/call', {
    name: 'data_mcp_query_plan', arguments: {}, _meta: { botmuxTrustedCaller: gatewayCaller },
  });
  const projected = JSON.parse(outer.result.content[0].text);
  assert.deepEqual(projected.last_submitted_query, { sql: externalSql, datasource });
  for (const marker of [sql, secondSql, writeSql, privateCanary, 'query_validation_failed', 'query_count', 'query_plan_id']) {
    assert.ok(!JSON.stringify(outer).includes(marker));
  }
});

for (const [settings, expected, expectedCalls] of [
  [{ maxQueries: 1 }, 'query_count_limit', 2],
  [{ maxResultBytes: Buffer.byteLength(JSON.stringify(rows)) + 8 }, 'query_result_limit', 4],
]) {
  test(`the private channel enforces ${expected}`, macOnly, async t => {
    const f = await fixture(t);
    const result = await f.run(`
from protected_program_query import query, ProgramQueryError
query(${JSON.stringify(sql)}, ${JSON.stringify(datasource)})
try:
    query(${JSON.stringify(secondSql)}, ${JSON.stringify(datasource)})
except ProgramQueryError as exc:
    assert exc.code == ${JSON.stringify(expected)}, exc.code
else:
    raise AssertionError('budget was not enforced')
`, {}, settings);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.seen.length, expectedCalls);
  });
}

test('an unknown execution is reported once without replaying its consumed plan', macOnly, async t => {
  const f = await fixture(t, {
    override(request) {
      if (request.url !== '/agent/run-query') return false;
      request.socket.destroy();
      return true;
    },
  });
  const result = await f.run(`
from protected_program_query import query, ProgramQueryError
try:
    query(${JSON.stringify(sql)}, ${JSON.stringify(datasource)})
except ProgramQueryError as exc:
    assert exc.code == 'query_execution_unknown'
else:
    raise AssertionError('unknown outcome was acknowledged')
`);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.seen.map(({ path }) => path), ['/agent/validate-sql', '/agent/run-query']);
});

test('a scheduled program keeps the host-bound creator and task on both requests', macOnly, async t => {
  const f = await fixture(t);
  const task = 'synthetic_schedule';
  const result = await f.run(`
from protected_program_query import query
assert query(${JSON.stringify(sql)}, ${JSON.stringify(datasource)})['rows'] == [{'sample': 42}]
`, {}, { caller: { ...caller, callerSource: 'schedule_creator', taskId: task, turnId: 'schedule:' + task + ':run' } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.seen.length, 2);
  for (const { body } of f.seen) {
    assert.equal(body.request_user_union_id, caller.requestUserUnionId);
    assert.equal(body.caller_source, 'schedule_creator');
    assert.equal(body.caller_task_id, task);
    assert.equal(body.caller_turn_id, 'schedule:' + task + ':run');
  }
});

test('no inherited channel request is accepted after the main process exits', macOnly, async t => {
  const f = await fixture(t);
  const result = await f.run(`
import os
import time
from protected_program_query import query
if os.fork() == 0:
    time.sleep(0.3)
    query(${JSON.stringify(sql)}, ${JSON.stringify(datasource)})
    os._exit(0)
`);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.seen, []);
});

test('deadline closes an ongoing validation and does not execute a late plan', macOnly, async t => {
  let disconnected = false;
  const f = await fixture(t, {
    override(request, response) {
      if (request.url !== '/agent/validate-sql') return false;
      response.on('close', () => { disconnected = !response.writableEnded; });
      return true;
    },
  });
  await assert.rejects(f.run(`
from protected_program_query import query
query(${JSON.stringify(sql)}, ${JSON.stringify(datasource)})
`, { durationMs: 1800 }), { message: 'protected_program_timeout' });
  assert.deepEqual(f.seen.map(({ path }) => path), ['/agent/validate-sql']);
  assert.equal(disconnected, true);
});

test('child scripts share the channel one request at a time, even after one is killed', macOnly, async t => {
  const f = await fixture(t, {
    override(request, response, body) {
      if (request.url !== '/agent/run-query' || !body.sql.includes('slow')) return false;
      setTimeout(() => response.end(JSON.stringify({ status: 'success', ...rows })), 1500);
      return true;
    },
  });
  const result = await f.run(`
import os
import subprocess
import sys
import time
from protected_program_query import query
child = 'from protected_program_query import query; import sys; print(query(sys.argv[1], ${JSON.stringify(datasource)})["rows"])'
nested = 'import subprocess, sys; sys.exit(subprocess.run([sys.executable, "-c", sys.argv[1], "SELECT 1"]).returncode)'
start = lambda code, *args: subprocess.Popen([sys.executable, '-c', code, *args], stdout=subprocess.PIPE, text=True)
query('SELECT 1', ${JSON.stringify(datasource)})
children = [start(child, 'SELECT %d' % index) for index in range(3)] + [start(nested, child)]
for process in children:
    assert process.communicate()[0].strip() == "[{'sample': 42}]"
    assert process.returncode == 0
killed = start(child, 'SELECT slow')
time.sleep(0.8)
killed.kill()
killed.wait()
pid = os.fork()
if pid == 0:
    os.write(int(os.environ['BOTMUX_PROGRAM_QUERY_FD']), b'\\x1e{"id":')
    os._exit(0)
assert os.waitpid(pid, 0)[1] == 0
pid = os.fork()
if pid == 0:
    query('SELECT 2', ${JSON.stringify(datasource)})
    os._exit(0)
assert os.waitpid(pid, 0)[1] == 0
assert query('SELECT 3', ${JSON.stringify(datasource)})['rows'] == [{'sample': 42}]
`);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(f.seen.some(({ body }) => body.sql === 'SELECT slow'));
});

test('exact numbers are typed and truncated results raise by default', macOnly, async t => {
  const columns = [['id', 'Nullable(UInt64)'], ['amount', 'Decimal(18, 2)'], ['rate', 'LowCardinality(Nullable(Float64))'], ['code', 'String']]
    .map(([name, type]) => ({ name, type }));
  const values = [{ id: '1234567890123456789', amount: '9.50', rate: '0.25', code: '007' }, { id: null, amount: '10.00', rate: null, code: '8' }];
  const f = await fixture(t, {
    override(request, response, body) {
      if (request.url !== '/agent/run-query') return false;
      response.end(JSON.stringify({ status: 'success', columns, rows: values, row_count: 2,
        truncated: body.sql.includes('cut'), truncation_uncertain: body.sql.includes('uncertain') }));
      return true;
    },
  });
  const result = await f.run(`
from decimal import Decimal
from protected_program_query import query, ProgramQueryError
rows = query('SELECT 1', ${JSON.stringify(datasource)})['rows']
assert rows[0] == {'id': 1234567890123456789, 'amount': Decimal('9.50'), 'rate': 0.25, 'code': '007'}
assert rows[1]['id'] is None and rows[1]['rate'] is None
assert max(row['amount'] for row in rows) == 10
for sample in ('SELECT cut', 'SELECT uncertain'):
    try:
        query(sample, ${JSON.stringify(datasource)})
    except ProgramQueryError as exc:
        assert exc.code == 'query_result_truncated'
    else:
        raise AssertionError('partial data was returned as complete')
assert query('SELECT cut', ${JSON.stringify(datasource)}, allow_truncated=True)['truncated'] is True
`);
  assert.equal(result.status, 0, result.stderr);
});
