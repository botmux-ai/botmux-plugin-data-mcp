import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { ACCESS_AUDIT_MAX_BYTES, ROW_POLICY_AUDIT_TOOL, ROW_POLICY_DETAILS_TOOL, accessAuditLimitReceipt, serializeAccessAuditMessage } from '../src/mcp/access-audit-response.js';

assert.ok(process.env.DATA_MCP_TEST_ISOLATED === '1' || process.env.BOTMUX_FENCED_RUN === '1', 'isolated_test_runtime_required');
const root = mkdtempSync(join(tmpdir(), 'synthetic-audit-result-size-'));
const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const nodes = ['node_1_1', 'node_1_2'];
const auditId = i => `access_audit_${String(i).repeat(32)}`;
const caller = { requestUserUnionId: 'on_sample', requestUserOpenId: 'ou_sample',
  requestLarkAppId: 'cli_sample', senderType: 'user', turnId: 'om_sample' };

// Independent synthetic data, using a power-of-two scale and a generated role path.
const rows = Array.from({ length: 2 ** 12 }, (_, index) => ({
  record_type: 'grant', subject_type: 'role', subject_name: 'sample_role',
  access_type: 'SELECT', database: 'sample_db', table: `sample_table_${index}`,
  source_subject_type: 'role', source_subject_name: 'sample_role', resource_kind: 'independent',
  is_partial_revoke: 0, grant_option: 0, has_column_grants: false, active_by_default: true,
  role_path: Array.from({ length: 6 }, (_, j) => `sample_role_${index}_${j}_${'x'.repeat(32)}`),
}));
const audit = { status: 'success', result_class: 'success', verdict: 'consistent',
  scope: 'configured_cluster', execution_identity: 'caller_bound', audit_id: auditId(1),
  cross_node_compared: true, expected_nodes: nodes, observed_nodes: nodes,
  results: rows, node_results: Object.fromEntries(nodes.map(node => [node, rows])),
  differences: [], resource_metadata_anomalies: [] };
function nodeFingerprint(records) {
  const canonical = records.map(row => Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]])));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
// A larger independently generated fixture exercises many column grants.
const denseRows = Array.from({ length: 3 * 2 ** 11 }, (_, index) => ({
  ...rows[index % rows.length], table: `sample_table_${Math.floor(index / 12)}`,
  has_column_grants: index % 4 !== 0,
  ...(index % 4 !== 0 ? { column: `sample_field_${index}` } : {}),
  role_path: Array.from({ length: 6 }, (_, j) => `sample_role_${index}_${j}_${'x'.repeat(32)}`),
}));
const denseLegacy = { ...audit, results: denseRows, node_results: Object.fromEntries(nodes.map(node => [node, denseRows])) };
const denseFingerprint = nodeFingerprint(denseRows);
const twoCopies = { ...denseLegacy, node_results: { [nodes[0]]: denseRows },
  identical_nodes: nodes, node_fingerprints: Object.fromEntries(nodes.map(node => [node, denseFingerprint])) };
const compactAudit = { ...twoCopies, audit_id: auditId(2), results: [], results_omitted: 'see_node_results' };
const holderRows = [{ target_table: 'sample_db.sample_table', subject_type: 'role', subject_name: 'sample_role', permission_class: 'full_table', has_access: true }];
const {resource_metadata_anomalies: ignored, ...holderBase} = audit;
const holderAudit = { ...holderBase, audit_id: auditId(6), results: holderRows, node_results: { [nodes[0]]: [] },
  node_results_omitted: 'see_results', identical_nodes: nodes,
  node_fingerprints: Object.fromEntries(nodes.map(node => [node, nodeFingerprint(holderRows)])) };
const holderTargets = ['sample_db.sample_table', 'sample_db.sample_other', 'sample_db.sample_unknown'];
const holderWithPolicy = { ...holderAudit, target_tables: holderTargets,
  row_policy_status: { [holderTargets[0]]: 'present', [holderTargets[1]]: 'absent', [holderTargets[2]]: 'unknown' } };
const holderWithoutPolicies = { ...holderWithPolicy,
  row_policy_status: Object.fromEntries(holderTargets.map(table => [table, 'absent'])) };
const rawFrameAudit = { ...audit, audit_id: auditId(3) };
const overflowRows = rows.concat(rows);
const rawOverflowAudit = { ...audit, audit_id: auditId(4), results: overflowRows,
  node_results: Object.fromEntries(nodes.map(node => [node, overflowRows])) };
const smallRows = rows.slice(0, 2);
const smallAudit = { ...audit, audit_id: auditId(5), results: smallRows,
  node_results: Object.fromEntries(nodes.map(node => [node, smallRows])) };
function divergentAudit(records, id) {
  const different = { ...records[0], table: 'sample_different_table' };
  return { ...audit, audit_id: id, verdict: 'partial', results: [],
    node_results: { [nodes[0]]: records, [nodes[1]]: [different, ...records.slice(1)] },
    differences: [{ item: records[0], present_on: [nodes[0]], missing_on: [nodes[1]] },
      { item: different, present_on: [nodes[1]], missing_on: [nodes[0]] }] };
}
const smallDivergent = divergentAudit(smallRows, auditId(8));
const largeDivergent = divergentAudit(denseRows, auditId(9));
const raw = body => JSON.stringify(body);
const frameBytes = (body, pretty = false) => Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1,
  result: { content: [{ type: 'text', text: JSON.stringify(body, null, pretty ? 2 : 0) }] } }) + '\n');
assert(Buffer.byteLength(raw(rawFrameAudit)) < ACCESS_AUDIT_MAX_BYTES);
assert(frameBytes(rawFrameAudit) > ACCESS_AUDIT_MAX_BYTES, 'fixture must exceed the wire cap but fit the raw HTTP cap');
assert(Buffer.byteLength(raw(rawOverflowAudit)) > ACCESS_AUDIT_MAX_BYTES);
assert(frameBytes(twoCopies) > ACCESS_AUDIT_MAX_BYTES);
assert(frameBytes(compactAudit) < ACCESS_AUDIT_MAX_BYTES);
assert(frameBytes(largeDivergent) > ACCESS_AUDIT_MAX_BYTES);

const payloads = {
  sample_compact: compactAudit, sample_large_frame: rawFrameAudit,
  sample_raw_cap: rawOverflowAudit, sample_small: smallAudit,
  sample_divergent_small: smallDivergent, sample_divergent_large: largeDivergent,
};
// Synthetic CK policy projection and raw data. Numeric constants and handles
// are independently constructed for the test, never taken from an audit.
const policyFilter = "synthetic_seed IN ('VALUE_7')";
const rule = { short_name: 'sample_policy', database: 'sample_db', table: 'sample_table',
  is_restrictive: 0, apply_to_all: 1, apply_to_list: [], apply_to_except: ['sample_role'] };
const rowPolicyAudit = {
  status: 'success', scope: 'configured_cluster', execution_identity: 'caller_bound',
  verdict: 'consistent', cross_node_compared: true, audit_id: auditId(1),
  expected_nodes: nodes, observed_nodes: nodes, target_tables: ['sample_db.sample_table'],
  tables: [{ database: 'sample_db', table: 'sample_table', verdict: 'consistent',
    nodes: Object.fromEntries(nodes.map(node => [node, { exists: true, rule_count: 1, distributed_target: null }])) }],
  differences: [],
  node_results: Object.fromEntries(nodes.map(node => [node, [{ node, ...rule, select_filter: policyFilter }]])),
};
const policyMetadata = { ...rowPolicyAudit, node_results: Object.fromEntries(nodes.map(node => [
  node, [{ node, ...rule, filter_summary: { kind: 'expression', columns: ['synthetic_seed'], same_on_all_nodes: true } }],
])) };
const mixedTargets = ['sample_db.sample_table', 'sample_db.sample_missing', 'sample_db.sample_view',
  'sample_db.sample_materialized'];
const mixedFields = {
  target_tables: mixedTargets, verdict: 'partially_not_found', missing_tables: [mixedTargets[1]],
  tables: mixedTargets.map((name, index) => {
    const objectType = ['table', null, 'view', 'materialized_view'][index];
    const view = index >= 2;
    return { database: 'sample_db', table: name.split('.')[1],
      verdict: objectType === null ? 'not_found' : 'consistent',
      ...(view ? { view_base_tables_checked: false } : {}),
      nodes: Object.fromEntries(nodes.map(node => [node, { exists: objectType !== null,
        object_type: objectType, rule_count: [1, null, 0, 0][index], distributed_target: null }])) };
  }),
};
const mixedMetadata = { ...policyMetadata, ...mixedFields };
let rowPolicyRequests = 0;
const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    const request = JSON.parse(Buffer.concat(chunks));
    let body;
    if (req.url === '/agent/inspect-ck-row-policies-by-table' || req.url === '/agent/deliver-ck-row-policy-details') {
      rowPolicyRequests += 1;
      assert.equal(request.request_user_union_id, caller.requestUserUnionId);
      if (request.target_tables.includes('sample_db.unsafe_metadata')) body = rowPolicyAudit;
      else if (request.target_tables.includes('sample_db.too_large')) {
        body = { ...rowPolicyAudit, node_results: Object.fromEntries(nodes.map(node =>
          [node, [{ node, ...rule, select_filter: policyFilter.repeat(6000) }]])) };
      } else {
        body = req.url.endsWith('/inspect-ck-row-policies-by-table') ? policyMetadata : rowPolicyAudit;
        if (request.target_tables.includes(mixedTargets[1])) body = { ...body, ...mixedFields };
      }
    } else if (request.target_tables) {
      const projection = new URL(req.url, 'http://sample.invalid').searchParams;
      assert.equal(projection.get('include_table_presence'), 'true');
      assert.equal(projection.get('include_row_policy_status'), 'true');
      if (request.target_tables.includes('sample_db.sample_reject')) {
        body = { ...holderWithPolicy, row_policy_status: { ...holderWithPolicy.row_policy_status,
          [holderTargets[0]]: { status: 'present', select_filter: policyFilter } } };
      } else if (request.target_tables.length === 3 && request.target_tables.includes('sample_db.sample_plain')) {
        const target_tables = request.target_tables;
        body = { ...holderWithoutPolicies, target_tables,
          row_policy_status: Object.fromEntries(target_tables.map(table => [table, 'absent'])) };
      } else body = request.target_tables.length === 3 ? holderWithPolicy : holderAudit;
    } else {
      body = payloads[request.target_roles[0]];
    }
    assert(body);
    const text = raw(body);
    res.writeHead(200, { 'content-type': 'application/json', 'x-data-mcp-audit-id': body.audit_id });
    // A chunked response specifically exercises byte-counted reads, not only
    // rejection based on Content-Length. The client is allowed to cancel it.
    res.write(text); res.end();
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const host = join(root, 'host.env');
writeFileSync(host, `DATA_MCP_SERVICE_BASE_URL=http://127.0.0.1:${server.address().port}\nDATA_MCP_SERVICE_SOCKET_PATH=disabled\n`, { mode: 0o600 });

function start(mode) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('DATA_MCP_')) delete env[key];
  const home = join(root, `home-${mode}`); mkdirSync(home);
  Object.assign(env, { BOTMUX_PLUGIN_HOME: home, BOTMUX_SESSION_ID: `sample_size_${mode}`, DATA_MCP_ENABLED_DATASOURCES: 'clickhouse', DATA_MCP_ENV_FILE: host,
    DATA_MCP_SERVICE_SOCKET_PATH: 'disabled', DATA_MCP_MODEL_MODE: mode });
  if (mode === 'dual') env.DATA_MCP_RESULT_DELIVERY_READ_POLICY = 'receipt-only';
  const child = spawn(process.execPath, [join(pluginRoot, 'dist/mcp/server.js')], { cwd: pluginRoot, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let id = 0;
  const pending = new Map();
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    try {
      assert(Buffer.byteLength(line) + 1 <= ACCESS_AUDIT_MAX_BYTES, 'oversized MCP frame escaped the guard');
      const message = JSON.parse(line);
      pending.get(message.id)?.resolve(message);
    } catch (error) {
      for (const item of pending.values()) item.reject(error);
    }
  });
  child.stderr.resume();
  const exited = new Promise(resolve => child.once('close', code => {
    for (const item of pending.values()) item.reject(new Error('plugin connection closed'));
    resolve(code);
  }));
  async function rpc(method, params = {}) {
    const seq = ++id;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        pending.set(seq, { resolve, reject });
        timer = setTimeout(() => reject(new Error('audit result size test timed out')), 15000);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: seq, method, params }) + '\n');
      });
    } finally { clearTimeout(timer); pending.delete(seq); }
  }
  async function call(role, holder = false) {
    const reply = await rpc('tools/call', { name: holder ? 'inspect_ck_subjects_by_table' : 'inspect_ck_resources_by_subject',
      arguments: holder ? { target_tables: ['sample_db.sample_table'] } : { target_roles: [role] }, _meta: { botmuxTrustedCaller: caller } });
    assert(!reply.error, JSON.stringify(reply.error));
    return JSON.parse(reply.result.content[0].text);
  }
  return { call, rpc, async close() { child.stdin.end(); assert.equal(await exited, 0); } };
}

try {
  for (const mode of ['single', 'dual']) {
    const client = start(mode);
    try {
      const policyCall = (name, target, trustedCaller, extra = {}) => client.rpc('tools/call', {
        name, arguments: { target_tables: [target], ...extra }, _meta: { botmuxTrustedCaller: trustedCaller },
      });
      const allowed = { ...caller, hostCapabilities: ['result_delivery_receipt_only_v1'] };
      const countBefore = rowPolicyRequests;
      const policy = await policyCall(ROW_POLICY_AUDIT_TOOL, 'sample_db.sample_table', allowed);
      assert.equal(rowPolicyRequests, countBefore + 1);
      const publicResult = JSON.parse(policy.result.content[0].text);
      const tools = (await client.rpc('tools/list')).result.tools.map(tool => tool.name);
      assert(tools.includes(ROW_POLICY_AUDIT_TOOL));
      assert.equal(tools.includes(ROW_POLICY_DETAILS_TOOL), mode === 'dual');
      if (mode === 'dual') {
        assert.deepEqual(publicResult, policyMetadata);
        assert(!JSON.stringify(policy.result).includes(policyFilter));
        assert.deepEqual(publicResult.node_results[nodes[0]][0].apply_to_except, ['sample_role']);
        const details = await policyCall(ROW_POLICY_DETAILS_TOOL, 'sample_db.sample_table', allowed);
        assert.deepEqual(JSON.parse(details.result.content[0].text), { status: 'submitted' });
        assert(!JSON.stringify(details.result.content).includes(policyFilter));
        const envelope = details.result._meta.botmuxHostDelivery;
        assert.equal(envelope.responseKind, 'auxiliary');
        assert(envelope.markdown.includes(policyFilter));
        assert(envelope.markdown.includes('common_rule_nodes'));
        const oversized = await policyCall(ROW_POLICY_DETAILS_TOOL, 'sample_db.too_large', allowed);
        assert.match(oversized.result._meta.botmuxHostDelivery.markdown, /无法确认/);
        assert(!oversized.result._meta.botmuxHostDelivery.markdown.includes(policyFilter));
        const rejected = await policyCall(ROW_POLICY_DETAILS_TOOL, 'sample_db.sample_table', caller);
        assert(!rejected.result?._meta?.botmuxHostDelivery);
        assert.equal(rowPolicyRequests, countBefore + 3);
        const unsafe = await policyCall(ROW_POLICY_AUDIT_TOOL, 'sample_db.unsafe_metadata', allowed);
        assert(!JSON.stringify(unsafe.result).includes(policyFilter));
        assert.equal(JSON.parse(unsafe.result.content[0].text).verdict, 'inconclusive');
      } else {
        assert.deepEqual(publicResult, rowPolicyAudit);
      }
      const mixed = await policyCall(ROW_POLICY_AUDIT_TOOL, mixedTargets[0], allowed, { target_tables: mixedTargets });
      const mixedResult = JSON.parse(mixed.result.content[0].text);
      assert.deepEqual(mixedResult, mode === 'dual' ? mixedMetadata : { ...rowPolicyAudit, ...mixedFields });
      if (mode === 'dual') {
        assert(!JSON.stringify(mixed.result).includes(policyFilter));
        const details = await policyCall(ROW_POLICY_DETAILS_TOOL, mixedTargets[0], allowed, { target_tables: mixedTargets });
        assert.deepEqual(JSON.parse(details.result.content[0].text), { status: 'submitted' });
        assert(!JSON.stringify(details.result.content).includes(policyFilter));
        const card = details.result._meta.botmuxHostDelivery.markdown;
        assert(card.includes('部分表不存在'));
        assert(card.includes('底表的规则没有查'));
        assert(card.includes(mixedTargets[1]));
        assert(card.includes(policyFilter));
      }
      const holderCall = target_tables => policyCall('inspect_ck_subjects_by_table', target_tables[0], allowed, { target_tables });
      const withPolicies = await holderCall(holderTargets);
      assert.deepEqual(JSON.parse(withPolicies.result.content[0].text), holderWithPolicy);
      const plainTargets = [holderTargets[0], holderTargets[1], 'sample_db.sample_plain'];
      const withoutPolicies = await holderCall(plainTargets);
      assert.deepEqual(JSON.parse(withoutPolicies.result.content[0].text), {
        ...holderAudit, target_tables: plainTargets,
        row_policy_status: Object.fromEntries(plainTargets.map(table => [table, 'absent'])),
      });
      if (mode === 'dual') {
        const unsafeHolder = await holderCall(['sample_db.sample_table', 'sample_db.sample_other', 'sample_db.sample_reject']);
        assert(!JSON.stringify(unsafeHolder.result).includes(policyFilter));
        assert.notEqual(JSON.parse(unsafeHolder.result.content[0].text).status, 'success');
      }
      const requestsBeforeInvalid = rowPolicyRequests;
      const rejected = await policyCall(ROW_POLICY_AUDIT_TOOL, 'sample_db.sample_table', allowed, { sql: 'SELECT 1' });
      assert.equal(rowPolicyRequests, requestsBeforeInvalid);
      assert(!JSON.stringify(rejected.result.content).includes(policyFilter));
      assert.deepEqual(await client.call('sample_compact'), compactAudit);
      assert.deepEqual(await client.call('sample_role', true), holderAudit);
      assert.deepEqual(await client.call('sample_divergent_small'), smallDivergent);
      for (const [role, id] of [['sample_large_frame', auditId(3)], ['sample_raw_cap', auditId(4)], ['sample_divergent_large', auditId(9)]]) {
        assert.deepEqual(await client.call(role), accessAuditLimitReceipt(id));
        const ping = await client.rpc('ping'); assert.deepEqual(ping.result, {});
        assert.deepEqual(await client.call('sample_small'), smallAudit);
      }
    } finally { await client.close(); }
  }
  // The wire cap measures UTF-8 bytes, even when the string has fewer code units.
  const text = '合'.repeat(Math.floor(ACCESS_AUDIT_MAX_BYTES / 2));
  const multibyte = { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } };
  assert(JSON.stringify(multibyte).length < ACCESS_AUDIT_MAX_BYTES);
  assert.deepEqual(JSON.parse(JSON.parse(serializeAccessAuditMessage(multibyte, auditId(7))).result.content[0].text), accessAuditLimitReceipt(auditId(7)));
  console.log(`synthetic ${denseRows.length} records/node (${denseRows.filter(row => row.has_column_grants).length} column grants): original ${frameBytes(denseLegacy, true)} bytes, two copies ${frameBytes(twoCopies)} bytes, one copy ${frameBytes(compactAudit)} bytes`);
  console.log('audit size guards: full/compact, raw and wire overflow, UTF-8, both model modes, and same-connection follow-up passed');
} finally {
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
}
