import { TextDecoder } from 'node:util';
import { isBoundScheduleCaller } from './scheduled-caller.js';
import { queryCallerFields, trustedQueryPlanContext } from './query-service-identity.js';
import { parseEnabledDatasourceIds, requestProgramQueryService } from './service-dispatch.js';
import { runProtectedProgram } from './protected-program.js';

const MAX_FRAME_BYTES = 64 * 1024;
const MAX_QUERY_BYTES = 48 * 1024;
const MAX_QUERIES = 200;
const MAX_RESULT_BYTES = 16 * 1024 * 1024;
const issuesPattern = /^[a-z][a-z0-9_]{0,79}$/u;
const planPattern = /^qplan_[A-Za-z0-9_-]{32}$/u;

function error(code, issues) {
  return { status: 'error', code, ...(issues?.length ? { issues } : {}) };
}

function bounded(number, maximum) {
  return Number.isSafeInteger(number) && number > 0 && number <= maximum;
}

function validRequest(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === 3 && ['id', 'sql', 'datasource'].every(name => Object.hasOwn(value, name))
    && Number.isSafeInteger(value.id) && value.id > 0
    && typeof value.sql === 'string' && value.sql.trim() && !value.sql.includes('\0')
    && Buffer.byteLength(value.sql) <= MAX_QUERY_BYTES
    && typeof value.datasource === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(value.datasource);
}

function issueCodes(value) {
  const issues = Array.isArray(value?.issues) ? value.issues : [];
  const codes = [value?.error_code, ...issues.slice(0, 16).map(issue => issue?.code)];
  return [...new Set(codes.filter(code => typeof code === 'string' && issuesPattern.test(code)))];
}

function queryResult(body) {
  if (!Array.isArray(body.columns) || !Array.isArray(body.rows)) return null;
  const result = { columns: body.columns, rows: body.rows };
  for (const name of ['row_count', 'effective_limit']) {
    if (Number.isSafeInteger(body[name]) && body[name] >= 0) result[name] = body[name];
  }
  for (const name of ['truncated', 'truncation_uncertain', 'user_limit_reached']) {
    if (typeof body[name] === 'boolean') result[name] = body[name];
  }
  return result;
}

function queryAuthority({ caller, runtimeConfig, maxQueries, maxResultBytes }) {
  const context = trustedQueryPlanContext();
  const humanTurn = !caller?.callerSource && !caller?.taskId && /^om_[A-Za-z0-9_-]+$/u.test(caller?.turnId ?? '');
  const schedule = isBoundScheduleCaller(caller) && /^ou_[A-Za-z0-9_-]+$/u.test(caller?.requestUserOpenId ?? '');
  if (caller?.source !== 'gateway_meta' || caller.senderType !== 'user' || !(humanTurn || schedule)
    || !/^on_[A-Za-z0-9_-]+$/u.test(caller.requestUserUnionId ?? '')
    || !/^cli_[A-Za-z0-9_-]+$/u.test(caller.requestLarkAppId ?? '') || !context
    || process.env.DATA_MCP_MODEL_MODE?.trim() !== 'dual'
    || !Array.isArray(caller.hostCapabilities) || !caller.hostCapabilities.includes('result_delivery_receipt_only_v1')) {
    throw new Error('protected_program_query_authority_required');
  }
  if (!runtimeConfig || typeof runtimeConfig.value !== 'function'
    || !bounded(maxQueries, MAX_QUERIES) || !bounded(maxResultBytes, MAX_RESULT_BYTES)) {
    throw new Error('protected_program_query_limits_invalid');
  }
  return Object.freeze({
    callerFields: Object.freeze(queryCallerFields(caller, context.id)), runtimeConfig, maxQueries, maxResultBytes,
    datasources: Object.freeze(parseEnabledDatasourceIds(runtimeConfig.value('DATA_MCP_ENABLED_DATASOURCES'))),
  });
}

async function readService(kind, payload, authority, controls, maxResponseBytes) {
  const response = await requestProgramQueryService(kind, payload, authority.runtimeConfig, {
    signal: controls.signal, deadline: controls.deadline, maxResponseBytes,
  });
  if (!response.ok) return { status: 'transport_failure' };
  const body = JSON.parse(await response.text());
  return body && typeof body === 'object' && !Array.isArray(body) ? body : { status: 'transport_failure' };
}

function queryHandler(authority, controls) {
  let attempts = 0;
  let remaining = authority.maxResultBytes;
  let lastId = 0;
  return async input => {
    if (!validRequest(input)) return error('invalid_query_request');
    if (input.id <= lastId) return error('query_request_already_seen');
    lastId = input.id;
    if (!authority.datasources.includes(input.datasource)) return error('query_datasource_invalid');
    if (attempts >= authority.maxQueries) return error('query_count_limit');
    if (remaining <= 0) return error('query_result_limit');
    attempts += 1;
    const payload = { ...authority.callerFields, sql: input.sql, datasource: input.datasource };
    let validation;
    try {
      await controls.assertActive();
      validation = await readService('validate', { ...payload, execution_mode: 'single' },
        authority, controls, MAX_FRAME_BYTES);
    } catch {
      return error('query_validation_unavailable');
    }
    if (validation.status !== 'success') {
      return validation.status === 'transport_failure'
        ? error('query_validation_unavailable')
        : error('query_validation_failed', issueCodes(validation));
    }
    if (!planPattern.test(validation.query_plan_id ?? '')
      || validation.datasource !== input.datasource
      || (validation.execution_mode !== undefined && validation.execution_mode !== 'single')) {
      return error('query_plan_invalid');
    }
    try { await controls.assertActive(); } catch { return error('query_channel_closed'); }
    let body;
    try {
      // Only this path consumes the just-issued plan. Backend validation and
      // execution retain their normal audits; the public SQL history is not used.
      body = await readService('run', { ...payload, query_plan_id: validation.query_plan_id },
        authority, controls, remaining + MAX_FRAME_BYTES);
      if (body.status === 'transport_failure') return error('query_execution_unknown');
    } catch (cause) {
      if (cause?.message === 'data_mcp_service_response_too_large') {
        remaining = 0;
        return error('query_result_limit');
      }
      return error('query_execution_unknown');
    }
    if (body.status !== 'success') return error('query_execution_failed', issueCodes(body));
    const result = queryResult(body);
    if (!result) return error('query_response_invalid');
    const bytes = Buffer.byteLength(JSON.stringify(result));
    if (bytes > remaining) {
      remaining = 0;
      return error('query_result_limit');
    }
    remaining -= bytes;
    return { status: 'success', result };
  };
}

function serveQueries(stream, controls, authority) {
  const handle = queryHandler(authority, controls);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffered = Buffer.alloc(0);
  let framed = false;
  let processing = false;
  stream.on('error', () => stream.destroy());
  stream.on('end', () => stream.destroy());
  stream.on('data', async chunk => {
    if (processing || stream.destroyed || controls.signal.aborted) {
      stream.destroy();
      return;
    }
    // A frame starts with a record separator. If a child died during a write,
    // the next lock owner can abandon that incomplete record safely.
    const start = chunk.lastIndexOf(0x1e);
    if (start !== -1) {
      framed = true;
      buffered = Buffer.alloc(0);
      chunk = chunk.subarray(start + 1);
    }
    if (!framed || chunk.length + buffered.length > MAX_FRAME_BYTES) {
      stream.destroy();
      return;
    }
    buffered = Buffer.concat([buffered, chunk]);
    const newline = buffered.indexOf(10);
    if (newline === -1) return;
    // One request may be outstanding. Never queue arbitrary pipelined SQL.
    if (newline !== buffered.length - 1) {
      stream.destroy();
      return;
    }
    processing = true;
    framed = false;
    // A killed child may leave its request running while the next one arrives.
    stream.pause();
    let request;
    try { request = JSON.parse(decoder.decode(buffered.subarray(0, newline))); }
    catch { stream.destroy(); return; }
    buffered = Buffer.alloc(0);
    try {
      const response = await handle(request);
      if (!stream.destroyed && !controls.signal.aborted) {
        const id = Number.isSafeInteger(request?.id) ? request.id : null;
        const frame = JSON.stringify({ id, ...response }) + '\n';
        await new Promise((resolve, reject) => stream.write(frame, failure => failure ? reject(failure) : resolve()));
      }
    } catch {
      stream.destroy();
    } finally {
      processing = false;
      stream.resume();
    }
  });
}

// Host-only entry for the later tool integration. No model-visible tool or
// history mutation owns this capability. The caller comes from Gateway meta.
export function runProtectedProgramWithQueries({
  program, caller, runtimeConfig, maxQueries = 50, maxResultBytes = 8 * 1024 * 1024,
}) {
  const authority = queryAuthority({ caller, runtimeConfig, maxQueries, maxResultBytes });
  return runProtectedProgram({
    ...program, queryChannel: (stream, controls) => serveQueries(stream, controls, authority),
  });
}
