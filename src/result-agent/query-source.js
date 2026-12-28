// Keep node provenance in the private result envelope and in stored results.
export function querySourceFields(result) {
  const label = value => typeof value === 'string'
    && /^[A-Za-z0-9_.:-]{1,255}$/u.exec(value)?.[0] === value;
  const { responding_node, source_nodes, source_node_column } = result;
  return {
    ...(label(responding_node) ? { responding_node } : {}),
    ...(Array.isArray(source_nodes) && source_nodes.length > 0 && source_nodes.length <= 64
      && source_nodes.every(label) && new Set(source_nodes).size === source_nodes.length
      && label(source_node_column) ? { source_nodes, source_node_column } : {}),
  };
}
