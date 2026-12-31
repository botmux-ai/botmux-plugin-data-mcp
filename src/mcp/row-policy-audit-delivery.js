import { prepareCardText } from './direct-lark-reply.js';
import { validAccessAuditId } from './access-audit-response.js';

const AUDIT_FAILURES = new Map([
  ['row_policy_permission_denied', '当前 ClickHouse 账号没有所需权限'],
  ['row_policy_table_visibility_unproven', '当前账号无法确认目标表是否存在'],
  ['row_policy_cluster_required', '当前环境至少需要两个已配置节点'],
  ['row_policy_result_limit_exceeded', '审计明细超过单次查询容量，请缩小目标范围'],
  ['access_inspection_result_limit_exceeded', '审计明细超过单次回传容量，请缩小目标范围'],
  ['access_audit_union_id_not_allowed', '当前可信身份不在审计白名单内'],
  ['access_inspection_rate_limit', '本轮权限审计次数已用完'],
  ['invalid_access_inspection_scope', '请提供明确的库.表名称'],
  ['access_audit_service_unreachable', '审计服务暂不可达'],
  ['distributed_mapping_unresolved', '无法确认分布式表的实际底表'],
]);

const VERDICTS = new Map([
  ['consistent', '一致'], ['inconsistent', '不一致'],
  ['not_found', '表不存在'], ['partially_not_found', '部分表不存在'],
]);

export function rowPolicyAuditMarkdown(body) {
  const auditId = validAccessAuditId(body?.audit_id);
  const reference = auditId ? `\n审计编号 ${auditId}` : '';
  if (body?.status !== 'success' || !body.cross_node_compared ||
      !VERDICTS.has(body.verdict)) {
    const reason = AUDIT_FAILURES.get(body?.error_code) || '节点、表或规则查询未能完整核验';
    const affectedNodes = (body?.node_errors || []).map(error => error.node)
      .filter(node => /^node_[0-9]{1,3}_[0-9]{1,3}$/u.test(node));
    const nodes = affectedNodes.length ? `\n受影响节点 ${affectedNodes.join('、')}` : '';
    return `行规则审计无法确认。\n${reason}。${nodes}${reference}`;
  }

  const verdict = VERDICTS.get(body.verdict);
  const { node_results: nodeResults, ...audit } = body;
  const [first, ...others] = Object.values(nodeResults);
  const withoutNode = records => records.map(({ node, ...rule }) => rule);
  const common = first && others.every(rows =>
    JSON.stringify(withoutNode(rows)) === JSON.stringify(withoutNode(first)));
  const evidence = common
    ? { ...audit, common_rules: withoutNode(first), common_rule_nodes: Object.keys(nodeResults) }
    : body;
  const viewNotice = body.tables.some(table => table.view_base_tables_checked === false)
    ? '\n结果包含普通视图或物化视图。底表的规则没有查，请直接查底表。' : '';
  const header = `ClickHouse 行规则原文审计结果为**${verdict}**。本次按各节点重新读取。${viewNotice}${reference}`;
  const card = spacing => header + '\n\n```json\n'
    + JSON.stringify(evidence, null, spacing).replaceAll('`', '\\u0060') + '\n```';
  for (const spacing of [2, 0]) {
    const markdown = card(spacing);
    if (!prepareCardText(markdown).truncated) return markdown;
  }
  return `行规则审计无法确认。\n审计明细超过单次投递容量，请缩小目标范围。${reference}`;
}
