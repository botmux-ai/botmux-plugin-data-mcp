import { validAccessAuditId } from './access-audit-response.js';

const verdicts = new Set(['consistent', 'inconsistent', 'not_found']);
const filterKinds = new Set(['none', 'always_true', 'always_false', 'expression', 'unknown']);
const failureCodes = new Set([
  'access_audit_credential_unavailable', 'access_audit_service_unreachable',
  'access_audit_human_or_schedule_required', 'access_audit_union_id_not_allowed',
  'access_inspection_turn_required', 'access_inspection_rate_limit', 'invalid_access_inspection_scope',
  'access_audit_caller_credential_unavailable', 'access_audit_caller_credential_invalid',
  'access_inspection_result_limit_exceeded', 'row_policy_cluster_required',
  'row_policy_permission_denied', 'row_policy_result_limit_exceeded',
  'row_policy_table_visibility_unproven', 'distributed_mapping_unresolved',
  'invalid_cluster_config', 'cluster_node_mismatch', 'cluster_identity_mismatch',
  'cluster_topology_mismatch', 'cluster_version_mismatch', 'cluster_metadata_response_invalid',
]);
const objects = (value, accepts) => value !== null && typeof value === 'object'
  && !Array.isArray(value) && Object.entries(value).every(([key, item]) => accepts(key, item));
const only = (value, keys) => objects(value, key => keys.includes(key));
const array = (value, accepts) => Array.isArray(value) && value.every(accepts);
const identifier = value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(value);
const qualified = value => typeof value === 'string' && value.split('.').length === 2
  && value.split('.').every(identifier);
const nodeId = value => typeof value === 'string' && /^node_[0-9]{1,3}_[0-9]{1,3}$/u.test(value);
const label = value => typeof value === 'string' && value.length > 0 && value.length <= 512
  && !/[\u0000-\u001f\u007f]/u.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;

function validRule(rule, nodes) {
  if (!only(rule, ['node', 'short_name', 'database', 'table', 'is_restrictive', 'apply_to_all',
    'apply_to_list', 'apply_to_except', 'filter_summary'])) return false;
  const filter = rule.filter_summary;
  return (rule.node === undefined || nodes.has(rule.node)) && label(rule.short_name)
    && identifier(rule.database) && (rule.table === '' || identifier(rule.table))
    && [0, 1].includes(rule.is_restrictive) && [0, 1].includes(rule.apply_to_all)
    && array(rule.apply_to_list, label) && array(rule.apply_to_except, label)
    && only(filter, ['kind', 'columns', 'same_on_all_nodes']) && filterKinds.has(filter.kind)
    && array(filter.columns, identifier) && typeof filter.same_on_all_nodes === 'boolean';
}

function validMetadata(body) {
  if (!only(body, ['status', 'verdict', 'scope', 'audit_id', 'execution_identity', 'target_tables',
    'expected_nodes', 'observed_nodes', 'cross_node_compared', 'tables', 'node_results', 'differences'])
      || !validAccessAuditId(body.audit_id)
      || body.scope !== 'configured_cluster' || body.execution_identity !== 'caller_bound'
      || body.cross_node_compared !== true || !verdicts.has(body.verdict)
      || !array(body.target_tables, qualified) || !body.target_tables.length
      || !array(body.expected_nodes, nodeId) || body.expected_nodes.length < 2
      || !array(body.observed_nodes, nodeId)) return false;

  const nodes = new Set(body.expected_nodes);
  if (nodes.size !== body.expected_nodes.length || body.observed_nodes.length !== nodes.size
      || new Set(body.observed_nodes).size !== nodes.size
      || !body.observed_nodes.every(node => nodes.has(node))) return false;

  const completeNodeMap = (value, accepts) => objects(value, (node, item) => nodes.has(node) && accepts(node, item))
    && Object.keys(value).length === nodes.size;
  const tableRef = item => identifier(item.database) && identifier(item.table);
  return completeNodeMap(body.node_results, (node, rows) => array(rows, rule =>
    validRule(rule, nodes) && rule.node === node))
    && array(body.tables, entry => only(entry, ['database', 'table', 'nodes', 'verdict'])
      && tableRef(entry) && verdicts.has(entry.verdict)
      && completeNodeMap(entry.nodes, (_node, state) =>
        only(state, ['exists', 'rule_count', 'distributed_target'])
        && typeof state.exists === 'boolean' && (state.exists ? count(state.rule_count) : state.rule_count === null)
        && (state.distributed_target === null || qualified(state.distributed_target))))
    && array(body.differences, difference => only(difference, ['database', 'table', 'presence_or_mapping_differs', 'rules'])
      && tableRef(difference) && typeof difference.presence_or_mapping_differs === 'boolean'
      && array(difference.rules, entry => only(entry, ['rule', 'node_counts'])
        && validRule(entry.rule, nodes) && completeNodeMap(entry.node_counts, (_node, value) => count(value))));
}

export function rowPolicyMetadataReply(body) {
  if (body?.status === 'success' && validMetadata(body)) return body;
  const auditId = validAccessAuditId(body?.audit_id);
  const result = { status: 'error', verdict: 'inconclusive',
    error_code: failureCodes.has(body?.error_code) ? body.error_code : 'row_policy_metadata_unavailable' };
  if (auditId) result.audit_id = auditId;
  return result;
}
