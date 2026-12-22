import { homedir } from 'node:os';
import { join } from 'node:path';

export const ENV_FILE = 'DATA_MCP_ENV_FILE';
export const RUNTIME_HOME = 'DATA_MCP_RUNTIME_HOME';

export function compatibleEnv(name, env = process.env) {
  return env[name];
}

export function compatibleHomePath(area, ...parts) {
  return join(homedir(), area, 'agent-data-mcp', ...parts);
}

export function resolveEnvFile(env = process.env) {
  return compatibleEnv(ENV_FILE, env) || compatibleHomePath('.config', 'env');
}

export function defaultSocketPath() {
  return compatibleHomePath('.cache', 'run', 'api.sock');
}

export function runtimeApiExecutable(runtimeHome) {
  return join(runtimeHome, '.venv', 'bin', 'agent-data-api');
}
