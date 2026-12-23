import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ResultStore } from '../src/mcp/result-store.js';

assert.ok(process.env.DATA_MCP_TEST_ISOLATED === '1' || process.env.BOTMUX_FENCED_RUN === '1', 'isolated_test_runtime_required');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'submitted-query-')));
const pluginHome = join(root, 'plugin');
const exportRoot = join(root, 'exports');
const hostEnv = join(root, 'host.env');
const secret = 'synthetic-submission-binding-key-0123456789';
const valueCanary = 'SYNTHETIC_RESULT_ROW_NEVER_EGRESS';
const errorCanary = 'SYNTHETIC_UPSTREAM_ERROR_NEVER_EGRESS';
const hash = value => createHash('sha256').update(value).digest('hex');
const caller = {
  requestUserOpenId: 'ou_sample_actor', requestUserUnionId: 'on_sample_actor',
  requestLarkAppId: 'cli_sample_app', senderType: 'user', turnId: 'om_sample_turn',
  hostCapabilities: ['result_delivery_v1', 'result_delivery_receipt_only_v1'],
};
const binding = { unionId: caller.requestUserUnionId, appId: caller.requestLarkAppId, sessionId: 'sample_topic' };
const clients = [];
const requests = [];
const workbookPath = join(root, 'sample.xlsx');
mkdirSync(pluginHome, { mode: 0o700 });
mkdirSync(exportRoot, { mode: 0o700 });
writeFileSync(hostEnv, `DATA_MCP_RESULT_BINDING_HMAC_KEY='${secret}'\n`, { mode: 0o600 });
const generated = spawnSync(process.env.DATA_MCP_TEST_PYTHON || 'python3', ['-c',
  'import sys; from openpyxl import Workbook; b=Workbook(); b.active.append(["sample_value"]); b.active.append(["SYNTHETIC_EXPORT_ROW"]); b.save(sys.argv[1]); b.close()', workbookPath], { encoding: 'utf8' });
assert.equal(generated.status, 0, generated.stderr);
const workbook = readFileSync(workbookPath);
let releaseSlow;
let slowStarted;
const slowSubmitted = new Promise(resolve => { slowStarted = resolve; });
const service = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  requests.push(body);
  const response = value => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  if (['SELECT 401 AS sample_failure', 'SELECT 402 AS sample_export_failure'].includes(body.sql)) {
    response({ status: 'error', error_code: 'query_failed', message: errorCanary, rows: [{ sample_value: valueCanary }] });
  } else if (req.url === '/agent/export-query-excel-file') {
    const id = 'export-' + randomUUID().replaceAll('-', '');
    const directory = join(exportRoot, id);
    mkdirSync(directory, { mode: 0o700 });
    const filename = 'sample.xlsx';
    const path = join(directory, filename);
    writeFileSync(path, workbook, { mode: 0o600 });
    const receiptPath = join(directory, 'receipt.json');
    const expiration = new Date(Date.now() + 60000).toISOString();
    writeFileSync(receiptPath, JSON.stringify({ schema_version: 1, status: 'complete', export_id: id, filename,
      file_bytes: workbook.length, file_sha256: hash(workbook), row_count: 1,
      union_id: body.request_user_union_id, lark_app_id: body.request_lark_app_id, session_id: body.caller_session_id,
      turn_id: body.caller_turn_id, sender_type: body.caller_sender_type, requested_sql_sha256: hash(body.sql),
      truncated: false, file_expires_at: expiration, source_version: 'sample-v1' }), { mode: 0o600 });
    response({ status: 'success', rows: [{ sample_value: valueCanary }],
      file: { path, export_id: id, filename, bytes: workbook.length, sha256: hash(workbook), row_count: 1, expires_at: expiration },
      receipt: { path: receiptPath } });
  } else {
    if (body.sql === 'SELECT 101 AS sample_slow') {
      await new Promise(resolve => { releaseSlow = resolve; slowStarted(); });
    }
    response({ status: 'success', datasource: body.datasource, query_id: 'sample_result', columns: [{ name: 'sample_value', type: 'String' }], rows: [], row_count: 0 });
  }
});
await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${service.address().port}`;
const serverEntry = process.env.DATA_MCP_TEST_SERVER_ENTRY || fileURLToPath(new URL('../dist/mcp/server.js', import.meta.url));

function start({ session = binding.sessionId, mode = 'dual', extra = {} } = {}) {
  const env = {
    PATH: process.env.PATH, HOME: root, TMPDIR: root,
    BOTMUX_PLUGIN_HOME: pluginHome, BOTMUX_SESSION_ID: session,
    DATA_MCP_ENV_FILE: hostEnv, DATA_MCP_MODEL_MODE: mode,
    DATA_MCP_ENABLED_DATASOURCES: 'sample-warehouse,sample-secondary',
    DATA_MCP_SERVICE_BASE_URL: endpoint, DATA_MCP_SERVICE_SOCKET_PATH: 'disabled',
    DATA_MCP_EXPORT_OUTBOX_DIR: exportRoot,
    ...(mode === 'dual' ? { DATA_MCP_RESULT_DELIVERY_READ_POLICY: 'receipt-only' } : {}), ...extra,
  };
  const child = spawn(process.execPath, [serverEntry], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let next = 0;
  let stderr = '';
  const closed = new Promise(resolve => child.once('close', resolve));
  child.stderr.on('data', chunk => { stderr += chunk; });
  createInterface({ input: child.stdout }).on('line', line => {
    const result = JSON.parse(line);
    pending.get(result.id)?.(result);
  });
  const client = {
    child,
    call(name, args = {}, actor = caller) {
      const id = ++next;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('submitted_query_rpc_timeout')); }, 15000);
        pending.set(id, reply => { clearTimeout(timer); pending.delete(id); resolve(reply); });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: {
          name, arguments: args, ...(actor ? { _meta: { botmuxTrustedCaller: actor } } : {}),
        } }) + '\n');
      });
    },
    async close() { child.stdin.end(); assert.equal(await closed, 0, stderr); },
  };
  clients.push(client);
  return client;
}
const payload = reply => JSON.parse(reply.result.content[0].text);
const plan = (client, actor = caller, args = {}) => client.call('data_mcp_query_plan', args, actor);
const query = (client, sql, id, datasource) => client.call('deliver_query_result_for_user', {
  sql, query_plan_id: id, ...(datasource ? { datasource } : {}), empty_result_reason: 'Synthetic empty result.',
});
function assertSubmitted(reply, expected) {
  const body = payload(reply);
  assert.deepEqual(body.last_submitted_query, expected);
  const wire = JSON.stringify(reply);
  for (const forbidden of [valueCanary, errorCanary, 'SYNTHETIC_EXPORT_ROW', 'row_count', 'rows', 'query_id', 'file_sha256']) {
    assert(!wire.includes(forbidden), `plan contains ${forbidden}`);
  }
}

try {
  const dual = start();
  assert.equal(payload(await plan(dual)).last_submitted_query, undefined);
  const first = 'SELECT 11 AS sample_value';
  const delivery = await query(dual, first, 'sample_plan_first');
  assert.equal(payload(delivery).status, 'submitted');
  assertSubmitted(await plan(dual), { sql: first, datasource: 'sample-warehouse' });
  const exported = 'SELECT 22 AS sample_value';
  const exportReply = await dual.call('export_query_to_excel_file', { sql: exported, datasource: 'sample-secondary', query_plan_id: 'sample_plan_export', filename: 'sample.xlsx' });
  assert.equal(exportReply.result._meta.botmuxHostDelivery.files.length, 1);
  assertSubmitted(await plan(dual), { sql: exported, datasource: 'sample-secondary' });
  const afterExportRequests = requests.length;
  await dual.call('export_query_to_excel_file', { sql: 'SELECT 99 AS sample_replay', query_plan_id: 'sample_plan_export', filename: 'sample.xlsx' });
  await query(dual, 'SELECT 88 AS sample_disabled', 'sample_plan_disabled', 'sample-disabled');
  assert.equal(requests.length, afterExportRequests);
  assertSubmitted(await plan(dual), { sql: exported, datasource: 'sample-secondary' });
  await dual.call('validate_sql_for_user', { sql: 'SELECT 55 AS sample_validation' });
  assert.equal(requests.length, afterExportRequests + 1);
  assertSubmitted(await plan(dual), { sql: exported, datasource: 'sample-secondary' });
  const failedExport = 'SELECT 402 AS sample_export_failure';
  await dual.call('export_query_to_excel_file', { sql: failedExport, query_plan_id: 'sample_plan_export_failed' });
  assertSubmitted(await plan(dual), { sql: failedExport, datasource: 'sample-warehouse' });
  const failed = 'SELECT 401 AS sample_failure';
  await query(dual, failed, 'sample_plan_failure');
  const latest = { sql: failed, datasource: 'sample-warehouse' };
  assertSubmitted(await plan(dual), latest);
  await dual.close();

  // A new plugin process can read exactly the same submission; other bindings cannot.
  const restarted = start();
  assertSubmitted(await plan(restarted), latest);
  for (const identity of [
    { ...caller, requestUserUnionId: 'on_sample_other' },
    { ...caller, requestLarkAppId: 'cli_sample_other' },
    { ...caller, requestUserUnionId: undefined },
    { ...caller, requestLarkAppId: undefined },
    { ...caller, senderType: 'bot' },
    { ...caller, source: 'schedule_creator', taskId: 'task_sample', senderType: 'bot', turnId: 'schedule:wrong_task:turn' },
    { ...caller, turnId: 'schedule:task_sample:turn' },
  ]) assert.equal(payload(await plan(restarted, identity, { requestUserUnionId: caller.requestUserUnionId })).last_submitted_query, undefined);
  assert((await plan(restarted, null)).error);
  const scheduled = { ...caller, source: 'schedule_creator', taskId: 'task_sample', senderType: 'bot', turnId: 'schedule:task_sample:turn' };
  assertSubmitted(await plan(restarted, scheduled), latest);
  const otherTopic = start({ session: 'sample_other_topic' });
  assert.equal(payload(await plan(otherTopic)).last_submitted_query, undefined);
  await otherTopic.close();
  const executionOnly = start({ session: '', extra: { BOTMUX_EXECUTION_ID: 'sample_execution' } });
  assert.equal(payload(await plan(executionOnly)).last_submitted_query, undefined);
  await executionOnly.close();

  const single = start({ mode: 'single' });
  const singleBefore = payload(await plan(single));
  assert.equal(singleBefore.last_submitted_query, undefined);
  await single.call('run_query_for_user', { sql: 'SELECT 33 AS sample_single', query_plan_id: 'sample_plan_single' });
  assert.deepEqual(payload(await plan(single)), singleBefore);
  assertSubmitted(await plan(restarted), latest);
  await single.close();

  const slower = query(restarted, 'SELECT 101 AS sample_slow', 'sample_plan_slow');
  await slowSubmitted;
  assertSubmitted(await plan(restarted), { sql: 'SELECT 101 AS sample_slow', datasource: 'sample-warehouse' });
  const newer = 'SELECT 102 AS sample_newer';
  const concurrent = start();
  await query(concurrent, newer, 'sample_plan_newer', 'sample-secondary');
  await concurrent.close();
  releaseSlow();
  await slower;
  assertSubmitted(await plan(restarted), { sql: newer, datasource: 'sample-secondary' });
  const sharedStore = new ResultStore({ pluginHome, secret });
  const otherBinding = { ...binding, sessionId: 'sample_quota_other_topic' };
  const otherResult = { result: { rows: [{ sample_value: 'synthetic-quota'.repeat(600) }] } };
  const otherSubmission = { sql: 'SELECT 105 AS sample_other_topic', datasource: 'sample-warehouse' };
  sharedStore.put(otherBinding, otherResult);
  sharedStore.putSubmittedQuery(otherBinding, otherSubmission);
  const activeBeforeQuota = sharedStore.read(binding, Date.now(), true);
  const beforeQuotaFailure = requests.length;
  const quotaFailure = start({ extra: { DATA_MCP_RESULT_MAX_OWNER_BYTES: '2048' } });
  const quotaReply = await quotaFailure.call('export_query_to_excel_file', { sql: 'SELECT 104 AS sample_quota', query_plan_id: 'sample_plan_quota' });
  assert.equal(quotaReply.result._meta.botmuxHostDelivery.files.length, 1);
  assert.equal(requests.length, beforeQuotaFailure + 1);
  assert.equal(payload(await plan(restarted)).last_submitted_query, undefined);
  assert.deepEqual(sharedStore.read(binding, Date.now(), true), activeBeforeQuota);
  assert.deepEqual(sharedStore.read(otherBinding).record.payload, otherResult);
  assert.deepEqual(sharedStore.lastSubmittedQuery(otherBinding), otherSubmission);
  await quotaFailure.close();

  await query(restarted, newer, 'sample_plan_restore_history');
  const beforeSizeFailure = requests.length;
  const sizeFailure = start({ extra: { DATA_MCP_RESULT_MAX_BYTES: '1024' } });
  const longSql = 'SELECT 106 AS sample_size /* ' + 'synthetic'.repeat(400) + ' */';
  const sizeReply = await query(sizeFailure, longSql, 'sample_plan_size_failure');
  assert.equal(payload(sizeReply).status, 'submitted');
  assert.equal(requests.length, beforeSizeFailure + 1);
  assert.equal(payload(await plan(restarted)).last_submitted_query, undefined);
  await sizeFailure.close();
  await restarted.close();

  // Submission metadata shares the existing store quotas, privacy and TTL,
  // while active-result deletion and completion cannot erase it.
  const store = new ResultStore({ pluginHome, secret, config: { idleTtlMs: 1000, absoluteTtlMs: 2000 } });
  const now = Date.now();
  const synthetic = { sql: 'SELECT 103 AS sample_ttl', datasource: 'sample-warehouse' };
  store.putSubmittedQuery(binding, synthetic, now);
  store.put(binding, { result: { rows: [{ sample_value: valueCanary }] } }, now + 500);
  store.clear(binding);
  assert.deepEqual(store.lastSubmittedQuery(binding, now + 999), synthetic);
  assert.equal(store.lastSubmittedQuery(binding, now + 1000), undefined);

  // A concurrent, successfully recorded submission must survive cleanup of
  // the older attempt when its store write fails.
  const later = { sql: 'SELECT 107 AS sample_concurrent', datasource: 'sample-secondary' };
  const writer = new ResultStore({ pluginHome, secret });
  const failingWriter = new ResultStore({ pluginHome, secret });
  writer.putSubmittedQuery(binding, synthetic);
  failingWriter.enforceQuota = () => {
    writer.putSubmittedQuery(binding, later);
    throw new Error('synthetic_quota_race');
  };
  assert.throws(() => failingWriter.putSubmittedQuery(binding, synthetic), /synthetic_quota_race/);
  assert.deepEqual(writer.lastSubmittedQuery(binding), later);

  const afterRename = new ResultStore({ pluginHome, secret });
  const atomicWrite = afterRename.atomicWrite.bind(afterRename);
  afterRename.atomicWrite = (...args) => {
    atomicWrite(...args);
    throw new Error('synthetic_write_ack_lost');
  };
  assert.throws(() => afterRename.putSubmittedQuery(binding, synthetic), /synthetic_write_ack_lost/);
  assert.equal(writer.lastSubmittedQuery(binding), undefined);
  console.log('submitted query: query/export, failure and concurrent completion, restart, trusted binding, schedule, data isolation and unchanged single mode passed');
} finally {
  releaseSlow?.();
  for (const client of clients) if (client.child.exitCode === null) client.child.kill('SIGTERM');
  service.closeAllConnections();
  await new Promise(resolve => service.close(resolve));
  rmSync(root, { recursive: true, force: true });
}
