import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';

export function pairedService() {
  const repository = process.env.DATA_MCP_SERVICE_SOURCE_ROOT;
  assert(repository && isAbsolute(repository), 'DATA_MCP_SERVICE_SOURCE_ROOT must name the absolute paired service checkout');
  const python = process.env.DATA_MCP_TEST_PYTHON || 'python3';
  // Discover the pinned service fixture's default rather than embedding a
  // deployment-specific datasource identifier in this independent repository.
  const response = spawnSync(python, ['-c',
    'from agent_data_mcp.config import Settings; print(Settings.model_fields["enabled_datasources"].default)'], {
    cwd: repository, env: { ...process.env, PYTHONPATH: join(repository, 'src') },
    encoding: 'utf8', timeout: 10000,
  });
  assert.equal(response.status, 0, 'paired service datasource configuration unavailable');
  const datasource = response.stdout.trim().split(',').map(value => value.trim()).find(value => value !== 'dlc');
  assert(datasource && /^[a-z0-9][a-z0-9-]*$/.test(datasource), 'paired fixture must declare a valid ClickHouse datasource');
  return { repository, python, datasource };
}
