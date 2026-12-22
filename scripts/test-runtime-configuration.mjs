import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runApiService } from '../src/service/api-runner.js';

assert.ok(process.env.DATA_MCP_TEST_ISOLATED === '1' || process.env.BOTMUX_FENCED_RUN === '1', 'isolated_test_runtime_required');

const entry = process.env.DATA_MCP_TEST_SERVER_ENTRY || fileURLToPath(new URL('../dist/mcp/server.js', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'data-mcp-runtime-configuration-'));
const config = join(root, 'host.env');
const syntheticPassword = 'synthetic-password-never-output';

function probe(extra = {}) {
  const env = {
    PATH: process.env.PATH, HOME: root, TMPDIR: root,
    DATA_MCP_ENV_FILE: config, DATA_MCP_MODEL_MODE: 'dual', ...extra,
  };
  const result = spawnSync(process.execPath, [entry], {
    env, input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
    encoding: 'utf8', timeout: 10000,
  });
  assert.ifError(result.error);
  return result;
}

function tools(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).result.tools;
}

function schema(result) {
  return tools(result).find(tool => tool.name === 'validate_sql_for_user').inputSchema.properties.datasource;
}

try {
  writeFileSync(config, '', { mode: 0o600 });
  for (const value of [undefined, '', '   ', ',']) {
    const result = probe(value === undefined ? {} : { DATA_MCP_ENABLED_DATASOURCES: value });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /DATA_MCP_ENABLED_DATASOURCES/);
    assert.equal(result.stdout, '');
  }
  const malformed = probe({ DATA_MCP_ENABLED_DATASOURCES: 'sample-warehouse,INVALID!SYNTHETIC' });
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stderr, /comma-separated list of valid datasource identifiers/);
  assert(!malformed.stderr.includes('INVALID!SYNTHETIC'));

  writeFileSync(config, `DATA_MCP_ENABLED_DATASOURCES='dlc,sample-warehouse,sample-warehouse'\nSAMPLE_DB_PASSWORD='${syntheticPassword}'\n`, { mode: 0o600 });
  assert.deepEqual(schema(probe()), { type: 'string', enum: ['dlc', 'sample-warehouse'], default: 'dlc' });
  assert.deepEqual(schema(probe({ DATA_MCP_ENABLED_DATASOURCES: 'sample-other' })), { type: 'string', enum: ['sample-other'], default: 'sample-other' });
  const dlc = probe({ DATA_MCP_ENABLED_DATASOURCES: 'dlc' });
  assert.equal(schema(dlc).default, 'dlc');
  assert(!tools(dlc).some(tool => tool.name === 'run_ck_permission_metadata_for_user'));

  for (const key of ['SAMPLE_DB_PASSWORD', 'sample_db_password']) {
    const result = probe({ [key]: syntheticPassword });
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /refuses secrets in its process environment/);
    assert(!result.stderr.includes(key));
    assert(!result.stderr.includes(syntheticPassword));
    await assert.rejects(runApiService({ env: { [key]: syntheticPassword } }), error => {
      assert.match(error.message, /refuses secrets in its process environment/);
      assert(!error.message.includes(key));
      assert(!error.message.includes(syntheticPassword));
      return true;
    });
  }
  console.log('runtime configuration: explicit datasource, host file and process precedence, DLC-only, generic password rejection and host-only secrets passed');
} finally {
  rmSync(root, { recursive: true, force: true });
}
