import { defaultSocketPath } from '../compat-config.js';
import { requestServiceJson } from './service-transport.js';
import { RESULT_TOOL_TIMEOUT_MS } from '../result-agent/execution-budget.js';

const DEFAULT_SERVICE_BASE_URL = 'http://127.0.0.1:8765';
const DEFAULT_SERVICE_SOCKET_PATH = defaultSocketPath();
const INTERNAL_AUTH_HEADER = 'X-Internal-Auth';

export function parseEnabledDatasourceIds(configured) {
  if (!configured?.trim()) {
    throw new Error('DATA_MCP_ENABLED_DATASOURCES is required; configure the datasource identifiers supported by the paired service');
  }
  const values = configured.split(',').map(value => value.trim().toLowerCase());
  if (values.some(value => !/^[a-z0-9][a-z0-9-]*$/.test(value))) {
    throw new Error('DATA_MCP_ENABLED_DATASOURCES must be a comma-separated list of valid datasource identifiers');
  }
  return [...new Set(values)];
}

function serviceBaseUrl(runtimeConfig) {
  return (runtimeConfig.value('DATA_MCP_SERVICE_BASE_URL') || DEFAULT_SERVICE_BASE_URL).replace(/\/+$/, '');
}

export function explicitServiceEndpoint(kind, runtimeConfig) {
  // A selected profile's dedicated Unix socket is the complete service
  // boundary. Never let a default-profile per-tool URL bypass it.
  if (runtimeConfig.testProfileSelected) return undefined;
  if (kind === 'validate') {
    return runtimeConfig.value('DATA_MCP_VALIDATE_SQL_ENDPOINT');
  } else if (kind === 'run') {
    return runtimeConfig.value('DATA_MCP_RUN_QUERY_ENDPOINT') || runtimeConfig.value('DATA_MCP_QUERY_ENDPOINT');
  }
  // Snapshot endpoints deliberately have no per-tool environment override.
  // They must use the same private Unix-socket service boundary as the other tools.
  return undefined;
}

export function servicePath(kind) {
  if (kind === 'export') return '/agent/export-query-excel-file';
  if (kind === 'validate') return '/agent/validate-sql';
  if (kind === 'run') return '/agent/run-query';
  if (kind === 'permissionMetadata') return '/agent/run-ck-permission-metadata';
  if (kind === 'refreshSnapshot') return '/agent/refresh-metadata-snapshot';
  if (kind === 'searchSnapshot') return '/agent/search-metadata-snapshot';
  if (kind === 'searchDlcTables') return '/agent/search-dlc-tables';
  if (kind === 'subjectsByTable') return '/agent/inspect-ck-subjects-by-table';
  if (kind === 'rowPoliciesByTable') return '/agent/inspect-ck-row-policies-by-table';
  if (kind === 'rowPolicyDetails') return '/agent/deliver-ck-row-policy-details';
  if (kind === 'resourcesBySubject') return '/agent/inspect-ck-resources-by-subject';
  if (kind === 'defaultRoleBaseline') return '/agent/audit-ck-default-role-baseline';
  throw new Error(`unsupported_service_kind:${String(kind)}`);
}

export function serviceEndpoint(kind, runtimeConfig) {
  const explicit = explicitServiceEndpoint(kind, runtimeConfig);
  if (explicit) return explicit;
  return `${serviceBaseUrl(runtimeConfig)}${servicePath(kind)}`;
}

export function serviceSocketPath(runtimeConfig) {
  const socketPath = runtimeConfig.value('DATA_MCP_SERVICE_SOCKET_PATH');
  if (socketPath === 'disabled') return undefined;
  return socketPath || DEFAULT_SERVICE_SOCKET_PATH;
}

function serviceHeaders(runtimeConfig) {
  const headers = { 'content-type': 'application/json' };
  const token = runtimeConfig
    ? runtimeConfig.value('DATA_MCP_INTERNAL_AUTH_TOKEN')
    : undefined;
  if (token) {
    headers[INTERNAL_AUTH_HEADER] = token;
  }
  return headers;
}

export function postJsonOverUnixSocket(socketPath, path, payload, runtimeConfig, maxResponseBytes) {
  return requestServiceJson({socketPath,path,payload,headers:serviceHeaders(runtimeConfig),maxResponseBytes});
}

export function postJsonOverUrl(endpoint, payload, runtimeConfig, maxResponseBytes) {
  if (endpoint.startsWith('data:')) {
    return fetch(endpoint, {
      method: 'POST',
      headers: serviceHeaders(runtimeConfig),
      body: JSON.stringify(payload),
    });
  }
  return requestServiceJson({url:endpoint,payload,headers:serviceHeaders(runtimeConfig),maxResponseBytes});
}

export function requestProgramQueryService(kind, payload, runtimeConfig, { signal, deadline, maxResponseBytes }) {
  if (kind !== 'validate' && kind !== 'run') throw new Error('protected_program_query_operation_invalid');
  const explicit = explicitServiceEndpoint(kind, runtimeConfig);
  const socketPath = explicit ? undefined : serviceSocketPath(runtimeConfig);
  const url = socketPath ? undefined : explicit || serviceEndpoint(kind, runtimeConfig);
  if (url && !['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('protected_program_query_endpoint_invalid');
  const timeoutMs = Math.max(1, Math.min(RESULT_TOOL_TIMEOUT_MS, deadline - Date.now()));
  return requestServiceJson({
    url, socketPath, path: servicePath(kind), headers: serviceHeaders(runtimeConfig),
    payload, timeoutMs, maxResponseBytes, signal,
  });
}
