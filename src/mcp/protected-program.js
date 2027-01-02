import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const HELPER = fileURLToPath(new URL('./protected-program.py', import.meta.url));
const OUTPUT_CHECK = fileURLToPath(new URL('./protected-program-output.py', import.meta.url));
const QUERY_SITE = fileURLToPath(new URL('./protected-program-site', import.meta.url));
const ANALYSIS_HELPER = fileURLToPath(new URL('../result-agent/python/dm_analysis.py', import.meta.url));
const execFileAsync = promisify(execFile);
const SANDBOX = '/usr/bin/sandbox-exec';
const ENV = { PATH: '/usr/bin:/bin', LANG: 'C' };
const MAX_INPUT_FILES = 64;
const MAX_OUTPUT_FILES = 6;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_DIAGNOSTIC_BYTES = 128 * 1024;
// Defaults fit a report that waits for several queries. The host may lower or
// raise them per application up to the ceilings below.
const DEFAULT_MEMORY_KIB = 1024 * 1024;
const DEFAULT_CPU_SECONDS = 300;
const DEFAULT_DURATION_MS = 10 * 60_000;
const MAX_MEMORY_KIB = 2 * 1024 * 1024;
const MAX_CPU_SECONDS = 20 * 60;
const MAX_DURATION_MS = 20 * 60_000;
const MAX_PROCESSES = 32;
export const PROGRAM_STAGED_DIR = '.staged';

function fail(code) {
  return new Error('protected_program_' + code);
}

function checkLive(deadline, signal) {
  if (signal?.aborted) throw fail('cancelled');
  if (Date.now() >= deadline) throw fail('timeout');
}

export function protectedProgramRelativePath(value) {
  return typeof value === 'string' && value.length <= 512 && !/[\\\x00-\x1f\x7f]/u.test(value)
    && value.split('/').every(part => part && part !== '.' && part !== '..' && Buffer.byteLength(part) <= 180);
}
const relativePath = protectedProgramRelativePath;

function validatePaths({ files, entry, args, outputNames, staged }) {
  if (!Array.isArray(files) || files.length > MAX_INPUT_FILES
    || new Set(files).size !== files.length || !files.every(relativePath)
    || !relativePath(entry) || !entry.endsWith('.py')
    || !Array.isArray(args) || args.length > 64 || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))
    || Buffer.byteLength(JSON.stringify(args)) > 32 * 1024
    || !Array.isArray(outputNames) || outputNames.length > MAX_OUTPUT_FILES || new Set(outputNames).size !== outputNames.length
    || !outputNames.every(name => relativePath(name) && !name.includes('/'))) throw fail('invalid_input');
  if (entry.startsWith(`${PROGRAM_STAGED_DIR}/`)) {
    const name = entry.slice(PROGRAM_STAGED_DIR.length + 1);
    if (!staged?.scripts?.includes(name) || !staged.files.includes(name)) throw fail('invalid_input');
  } else if (!files.includes(entry)) throw fail('invalid_input');
}

function trustedPython(python, deadline, signal) {
  checkLive(deadline, signal);
  if (typeof python !== 'string' || !isAbsolute(python)) throw fail('runtime_unavailable');
  try {
    const binary = realpathSync(python);
    // Resolve the venv layout from the configured path without running site
    // initialization, .pth files or sitecustomize outside the sandbox.
    const result = execFileSync(binary, ['-IBS', HELPER, 'probe', python], {
      env: ENV, encoding: 'utf8', timeout: Math.max(1, Math.min(2_000, deadline - Date.now())),
      maxBuffer: 8192, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'],
    });
    const [prefix, standard, ...packages] = JSON.parse(result);
    const packageRoots = [...new Set(packages.filter(path => path && existsSync(path)).map(path => realpathSync(path)))];
    // A framework installation needs its version directory to load libpython.
    const framework = prefix.includes('/Python.framework/Versions/') ? [prefix] : [];
    const roots = [...new Set([standard, ...framework, ...packageRoots].map(path => realpathSync(path)))];
    if (roots.some(path => path.split('/').length < 4 || ['/private/var', '/private/tmp', '/usr/local'].includes(path))) {
      throw fail('runtime_unavailable');
    }
    const frameworkBinary = join(prefix, 'Resources', 'Python.app', 'Contents', 'MacOS', 'Python');
    // Launch the framework executable directly. The command-line stub would
    // need to exec a second binary after the sandbox has been installed.
    const executable = framework.length && existsSync(frameworkBinary) ? realpathSync(frameworkBinary) : binary;
    return { binary, executable, roots, packages: packageRoots };
  } catch {
    throw fail('runtime_unavailable');
  }
}

function snapshot(binary, source, destination, files, deadline, signal, kind, maxBytes = MAX_TOTAL_BYTES) {
  checkLive(deadline, signal);
  if (files.length === 0) return [];
  try {
    return JSON.parse(execFileSync(binary, ['-IBS', HELPER, 'snapshot'], {
      input: JSON.stringify({
        source, destination, files, maxBytes, maxFileBytes: MAX_FILE_BYTES,
        optional: kind === 'output',
      }),
      env: ENV, encoding: 'utf8', timeout: Math.max(1, deadline - Date.now()),
      maxBuffer: 64 * 1024, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'],
    }));
  } catch {
    checkLive(deadline, signal);
    throw fail(`invalid_${kind}`);
  }
}

function sandboxProfile(runtime, { work, output, input, control, analysisHelper, helper: helperPath = HELPER }, queries) {
  const quote = JSON.stringify;
  const system = ['/System/Library', '/usr/lib', '/usr/share/locale', '/private/var/db/dyld'];
  const timezones = ['/usr/share/zoneinfo', '/usr/share/zoneinfo.default', '/private/var/db/timezone'];
  const reads = [...new Set([...system, ...runtime.roots, input])];
  const helper = realpathSync(helperPath);
  const ancestors = [...reads, ...timezones, runtime.executable, work, output, helper];
  if (analysisHelper) ancestors.push(analysisHelper);
  return [
    '(version 1)',
    '(deny default)',
    '(allow syscall*)',
    '(allow mach-bootstrap)',
    '(import "dyld-support.sb")',
    // System APIs such as syslog, pasteboard, and helper daemons must never be
    // reachable. Do not import system.sb or grant generic Mach lookup.
    '(deny network*)',
    '(deny mach-lookup mach-register)',
    // Children stay in the supervised process group, so it can be measured and
    // retired as a whole. Only the runtime itself can be executed.
    '(allow process-fork)',
    '(deny syscall-unix (syscall-number SYS_setsid SYS_setpgid SYS_posix_spawn))',
    '(allow signal (target same-sandbox))',
    '(deny process-info* (target others))',
    '(allow sysctl-read (sysctl-name-prefix "hw."))',
    '(allow sysctl-read (sysctl-name "kern.ostype" "kern.osrelease" "kern.version" "kern.hostname"))',
    `(allow file-read-metadata file-test-existence ${ancestors.map(path => `(path-ancestors ${quote(path)})`).join(' ')})`,
    `(allow process-exec (literal ${quote(runtime.executable)}))`,
    `(allow file-read* file-map-executable (literal ${quote(runtime.executable)}) (literal ${quote(helper)}))`,
    '(allow file-read* (literal "/dev/null") (literal "/dev/urandom") (literal "/private/etc/localtime"))',
    '(allow file-write-data (literal "/dev/null"))',
    '(allow file-read-metadata (literal "/etc") (literal "/var"))',
    `(allow file-read* (literal ${quote(control)}))`,
    ...(queries ? [`(allow file-read* (subpath ${quote(realpathSync(QUERY_SITE))}))`] : []),
    ...(analysisHelper ? [
      // Python's module finder lists the directory. Open only the packaged helper.
      `(allow file-read-data (literal ${quote(dirname(analysisHelper))}))`,
      `(allow file-read* (literal ${quote(analysisHelper)}))`,
    ] : []),
    ...reads.map(path => `(allow file-read* file-map-executable (subpath ${quote(path)}))`),
    ...timezones.map(path => `(allow file-read* (subpath ${quote(path)}))`),
    ...[work, output].map(path => `(allow file-read* file-write* (subpath ${quote(path)}))`),
    // Setting timestamps has no operation name of its own, so allow writes as a
    // group above and refuse the unwanted ones here. The last match wins.
    '(deny file-write-acl file-write-flags file-write-mount file-write-owner file-write-setugid file-write-umount file-write-xattr)',
  ].join('\n');
}

function execute(runtime, root, paths, deadline, signal, memoryKiB, queryChannel) {
  checkLive(deadline, signal);
  const launch = join(root, 'launch.json');
  writeFileSync(launch, JSON.stringify({
    command: [SANDBOX, '-p', sandboxProfile(runtime, paths, !!queryChannel), runtime.executable, '-IBS', HELPER, 'run', paths.control],
    deadlineMs: deadline, root, memoryKiB, maxProcesses: MAX_PROCESSES, queries: !!queryChannel,
  }), { flag: 'wx', mode: 0o400 });
  const queryLock = join(paths.work, '.query-lock');
  if (queryChannel) writeFileSync(queryLock, '', { flag: 'wx', mode: 0o600 });
  const hostTimezone = process.env.TZ;
  const timezone = hostTimezone && hostTimezone.split('/').every(part => /^[A-Za-z0-9_+-][A-Za-z0-9_+.-]*$/u.test(part))
    ? { TZ: hostTimezone } : {};
  return new Promise((resolve, reject) => {
    const child = spawn(runtime.binary, ['-IBS', HELPER, 'supervise', launch, String(process.pid)], {
      cwd: paths.work,
      env: { ...ENV, ...timezone, HOME: paths.work, TMPDIR: paths.work, BOTMUX_PROGRAM_OUTPUT_DIR: paths.output,
        ...(queryChannel ? { BOTMUX_PROGRAM_QUERY_FD: '4', BOTMUX_PROGRAM_QUERY_LOCK: queryLock } : {}) },
      stdio: ['pipe', 'pipe', 'pipe', 'pipe', ...(queryChannel ? ['pipe'] : [])],
      detached: true,
    });
    const buffers = { stdout: [], stderr: [] };
    const queryLifetime = new AbortController();
    const queryStream = child.stdio[4];
    let control = '';
    let outcome;
    let programPid;
    let bytes = 0;
    let stopped;
    const closeQueries = () => {
      queryLifetime.abort();
      queryStream?.destroy();
    };
    const stop = reason => {
      stopped ??= reason;
      closeQueries();
      child.stdin.end();
    };
    const assertQueryActive = async () => {
      checkLive(deadline, queryLifetime.signal);
      const { stdout } = await execFileAsync('/bin/ps', ['-o', 'stat=', '-p', String(programPid)], {
        env: ENV, timeout: 500, maxBuffer: 1024, signal: queryLifetime.signal,
      });
      if (!stdout.trim() || stdout.trim().startsWith('Z')) throw fail('query_channel_closed');
      checkLive(deadline, queryLifetime.signal);
    };
    const abort = () => stop('cancelled');
    const deadlineTimer = setTimeout(() => stop('timeout'), Math.max(1, deadline - Date.now()));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    for (const [key, chunks] of Object.entries(buffers)) {
      child[key].on('data', chunk => {
        if (stopped) return;
        bytes += chunk.length;
        if (bytes > MAX_DIAGNOSTIC_BYTES) stop('diagnostic_limit');
        else chunks.push(chunk);
      });
    }
    child.stdin.on('error', () => {});
    queryStream?.on('error', closeQueries);
    queryStream?.once('close', () => queryLifetime.abort());
    child.stdio[3].setEncoding('utf8').on('data', chunk => {
      if (control.length + chunk.length > 512) { stop('runtime_unavailable'); return; }
      control += chunk;
      for (let newline; (newline = control.indexOf('\n')) !== -1;) {
        try {
          const frame = JSON.parse(control.slice(0, newline));
          control = control.slice(newline + 1);
          if (Number.isSafeInteger(frame.pid) && frame.pid > 0 && queryStream && !programPid && !outcome) {
            programPid = frame.pid;
            if (!queryLifetime.signal.aborted) queryChannel(queryStream, {
              assertActive: assertQueryActive, signal: queryLifetime.signal, deadline,
            });
          } else if (frame.retiring === true && queryStream && !outcome) {
            closeQueries();
          } else if (!outcome && (Object.hasOwn(frame, 'status') || Object.hasOwn(frame, 'error'))) {
            outcome = frame;
            closeQueries();
          } else stop('runtime_unavailable');
        } catch { stop('runtime_unavailable'); }
      }
    });
    child.once('error', () => stop('runtime_unavailable'));
    child.once('close', supervisorStatus => {
      clearTimeout(deadlineTimer);
      closeQueries();
      signal?.removeEventListener('abort', abort);
      if (stopped) return reject(fail(stopped));
      if (Date.now() >= deadline) return reject(fail('timeout'));
      if (control || !outcome) return reject(fail('runtime_unavailable'));
      if (['cancelled', 'timeout', 'memory_limit', 'process_limit', 'monitor_failed', 'cleanup_failed', 'runtime_unavailable'].includes(outcome.error)) {
        return reject(fail(outcome.error));
      }
      if (supervisorStatus !== 0 || !Number.isInteger(outcome.status)) return reject(fail('runtime_unavailable'));
      resolve({
        status: outcome.status,
        stdout: Buffer.concat(buffers.stdout).toString('utf8'),
        stderr: Buffer.concat(buffers.stderr).toString('utf8'),
      });
    });
  });
}

// Host-only seam. The caller must authorize sourceRoot for this invocation
// before calling. Returned diagnostics and bytes remain in the protected host.
// Artifacts are file snapshots; final content policy belongs to delivery.
export async function runProtectedProgram({
  sourceRoot, files, entry, args = [], outputNames = [], python,
  deadlineMs, signal, scratchRoot = tmpdir(), memoryKiB = DEFAULT_MEMORY_KIB, cpuSeconds = DEFAULT_CPU_SECONDS,
  durationMs = DEFAULT_DURATION_MS, queryChannel, staged, validateArtifacts = false, onSnapshot,
}) {
  if (process.platform !== 'darwin' || !existsSync(SANDBOX)) throw fail('runtime_unavailable');
  if (!Number.isSafeInteger(deadlineMs) || typeof sourceRoot !== 'string' || !isAbsolute(sourceRoot)
    || (queryChannel !== undefined && typeof queryChannel !== 'function')
    || !Number.isSafeInteger(memoryKiB) || memoryKiB < 1 || memoryKiB > MAX_MEMORY_KIB
    || !Number.isSafeInteger(cpuSeconds) || cpuSeconds < 1 || cpuSeconds > MAX_CPU_SECONDS
    || !Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > MAX_DURATION_MS) throw fail('invalid_input');
  validatePaths({ files, entry, args, outputNames, staged });
  const deadline = Math.min(Date.now() + durationMs, deadlineMs);
  const runtime = trustedPython(python, deadline, signal);
  const analysisHelper = queryChannel ? realpathSync(ANALYSIS_HELPER) : undefined;
  const root = mkdtempSync(join(realpathSync(scratchRoot), 'protected-program-'));
  const paths = {
    input: join(root, 'input'), work: join(root, 'work'),
    output: join(root, 'output'), control: join(root, 'control.json'), analysisHelper,
  };
  try {
    for (const path of [paths.input, paths.work, paths.output]) mkdirSync(path, { mode: 0o700 });
    const programFiles = snapshot(runtime.binary, sourceRoot, paths.input, files, deadline, signal, 'input');
    let replay;
    if (staged) {
      const directory = join(paths.input, PROGRAM_STAGED_DIR);
      try {
        mkdirSync(directory, { mode: 0o700 });
        const codeBytes = programFiles.reduce((total, file) => total + file.size, 0);
        const stagedFiles = snapshot(runtime.binary, staged.source, directory, staged.files, deadline, signal, 'replay', MAX_TOTAL_BYTES - codeBytes);
        // Track staged Python code for diagnostics and scheduled revisions. Pre-read data is not code.
        for (const file of stagedFiles) {
          if (staged.scripts?.includes(file.name)) programFiles.push({ ...file, name: `${PROGRAM_STAGED_DIR}/${file.name}` });
        }
      } finally {
        // The claimed directory is already private. Retry a failed removal in the sweep.
        try { staged.retire(); } catch {}
      }
      replay = { directory, commands: staged.commands };
    }
    writeFileSync(paths.control, JSON.stringify({
      entry: join(paths.input, entry), input: paths.input, args, packages: runtime.packages,
      analysisDir: analysisHelper && dirname(analysisHelper),
      cpuSeconds, maxFileBytes: MAX_FILE_BYTES, replay,
    }), { flag: 'wx', mode: 0o400 });
    if (onSnapshot) onSnapshot(programFiles, paths.input);
    const result = await execute(runtime, root, paths, deadline, signal, memoryKiB, queryChannel);
    checkLive(deadline, signal);
    const artifacts = [];
    if (result.status === 0 && outputNames.length > 0) {
      const collected = join(root, 'collected');
      mkdirSync(collected, { mode: 0o700 });
      const snapshots = snapshot(runtime.binary, paths.output, collected, outputNames, deadline, signal, 'output');
      if (validateArtifacts && snapshots.length) {
        try {
          await execFileAsync(SANDBOX, ['-p', sandboxProfile(runtime, {
            work: collected, output: collected, input: collected, control: paths.control, helper: OUTPUT_CHECK,
          }, false), runtime.executable, '-IBS', OUTPUT_CHECK, collected, ...runtime.packages], {
            env: ENV, signal, timeout: Math.max(1, Math.min(15_000, deadline - Date.now())),
            maxBuffer: 8192, killSignal: 'SIGKILL',
          });
        } catch {
          checkLive(deadline, signal);
          throw fail('invalid_output');
        }
      }
      for (const file of snapshots) {
        artifacts.push({ name: file.name, bytes: readFileSync(join(collected, file.name)) });
      }
    }
    return { ...result, programFiles, artifacts };
  } finally {
    try { rmSync(root, { recursive: true, force: true }); }
    catch {
      try {
        execFileSync(runtime.binary, ['-IBS', HELPER, 'discard', root], {
          env: ENV, timeout: 2_000, killSignal: 'SIGKILL', stdio: 'ignore',
        });
      } catch { throw fail('cleanup_failed'); }
    }
  }
}
