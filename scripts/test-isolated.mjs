// Run the synthetic default suite without inheriting a developer's host or credentials.
// DATA_MCP_TEST_ISOLATED is deliberately distinct from the host sandbox marker;
// optional real-CLI suites still require the deployment host's actual fence.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
// macOS Unix socket paths are limited to 104 bytes; do not nest task sockets
// below the deeply generated /var/folders/.../T directory from os.tmpdir().
const scratch = process.platform === 'darwin'
  ? mkdtempSync(join('/tmp', 'bdm-'))
  : mkdtempSync(join(tmpdir(), 'botmux-data-mcp-test-'));
const home = join(scratch, 'home');
const temp = join(scratch, 'tmp');
mkdirSync(home);
mkdirSync(temp);

// Deliberately use an allowlist rather than copying DATA_MCP_*, BOTMUX_*,
// model-provider credentials, npm credentials, or private deployment settings.
const passthrough = [
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC',
  'LANG', 'LC_ALL', 'CI', 'GITHUB_ACTIONS',
  'PROTECTED_PROGRAM_TEST_PYTHON',
];
const env = Object.fromEntries(passthrough.flatMap(key =>
  typeof process.env[key] === 'string' ? [[key, process.env[key]]] : []));
Object.assign(env, {
  HOME: home,
  USERPROFILE: home,
  TMPDIR: temp,
  TMP: temp,
  TEMP: temp,
  DATA_MCP_TEST_ISOLATED: '1',
});

try {
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'test:all'], {
      cwd: root,
      env,
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('exit', (status, signal) => {
      if (signal) reject(new Error(`default test suite terminated by ${signal}`));
      else resolve(status ?? 1);
    });
  });
  if (code !== 0) process.exitCode = code;
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
