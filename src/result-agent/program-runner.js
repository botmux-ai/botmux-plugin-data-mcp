import { spawn, execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  realpathSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, extname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareProgramMarkdown, programFilename } from './program-markdown.js';
import { snapshotNativeOutputs } from './native-snapshot.js';

const directory = fileURLToPath(new URL('./python', import.meta.url));
const runner = join(directory, 'program_runner.py');
const MAX_CODE_BYTES = 32 * 1024;
const PROGRAM_BUDGET_MS = 15000;
const FALLBACK_RESERVE_MS = 45000;
const MACOS_PROGRAM_RSS_LIMIT_KIB = 512 * 1024;
const MACOS_PROGRAM_RSS_INTERVAL_MS = 50;
const active = new Set();
class AnalysisProgramError extends Error {
  constructor(reason, exitCode) {
    super(reason === 'output_rejected' ? 'analysis_program_output_invalid' : 'analysis_program_unavailable');
    this.reason = reason;
    this.exitCode = exitCode;
  }
}

const fail = (reason = 'unavailable', exitCode) => new AnalysisProgramError(reason, exitCode);

export function programFailureAudit(error, elapsedMs) {
  return {
    reason: error instanceof AnalysisProgramError ? error.reason
      : error?.message === 'analysis_program_output_invalid' ? 'output_rejected' : 'unavailable',
    elapsedMs,
    ...(error instanceof AnalysisProgramError && Number.isInteger(error.exitCode) ? { exitCode: error.exitCode } : {}),
  };
}

export function disposeAnalysisPrograms() {
  for (const stop of active) stop();
}

export function analysisProgramInput(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object'
    || Object.keys(value).some(key => !['language', 'source', 'required_columns'].includes(key))
    || value.language !== 'python' || typeof value.source !== 'string' || !value.source.trim()
    || value.source.includes('\0') || Buffer.byteLength(value.source) > MAX_CODE_BYTES
    || (value.required_columns !== undefined && (!Array.isArray(value.required_columns) || value.required_columns.length > 128
      || value.required_columns.some(name => typeof name !== 'string' || !name || name.length > 256)))) throw fail();
  return { language: 'python', source: value.source, required_columns: value.required_columns ?? [] };
}

function pythonRuntime(binary, deadline) {
  const path = isAbsolute(binary) ? binary : (process.env.PATH || '/usr/bin:/bin').split(delimiter)
    .filter(isAbsolute).map(dir => join(dir, binary)).find(existsSync);
  if (!path) throw fail();
  const raw = execFileSync(path, ['-IBc',
    'import json,sys,sysconfig;print(json.dumps([sys.executable,sys.prefix,sys.base_prefix,sysconfig.get_path("stdlib"),sysconfig.get_path("purelib")]))'],
  { encoding: 'utf8', env: {PATH:'/usr/bin:/bin'}, timeout: Math.max(1, Math.min(2000, deadline - Date.now())),
    maxBuffer: 8192, killSignal: 'SIGKILL' });
  const [exe, prefix, base, stdlib, site] = JSON.parse(raw);
  const resolved = realpathSync(exe);
  const frameworkRoot = base.includes('/Python.framework/Versions/') ? base : undefined;
  const roots = [...new Set([frameworkRoot, stdlib, site].filter(root => root && existsSync(root)).map(root => realpathSync(root)))];
  if (!roots.length || roots.some(root => ['/', '/etc', '/private', '/Users', '/home', '/tmp', '/var', '/opt'].includes(root))) throw fail();
  const config = join(prefix, 'pyvenv.cfg');
  const framework = join(base, 'Resources', 'Python.app', 'Contents', 'MacOS', 'Python');
  const executablePaths = [...new Set([path, resolved, existsSync(framework) ? realpathSync(framework) : resolved])];
  return { path, resolved, roots, executablePaths, config: existsSync(config) ? config : undefined };
}

function sandboxLaunch(python, root, readonly, args, platform = process.platform) {
  const env = { PATH: '/usr/bin:/bin', HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'),
    LANG: 'C.UTF-8', PYTHONNOUSERSITE: '1' };
  if (platform === 'darwin') {
    if (!existsSync('/usr/bin/sandbox-exec')) throw fail();
    const quote = JSON.stringify;
    const roots = [...new Set(['/System', '/usr/lib', '/usr/share/locale', '/private/var/db/dyld',
      ...python.roots, directory].filter(existsSync).map(root => realpathSync(root)))];
    const profile = ['(version 1)', '(deny default)', '(import "system.sb")', '(allow syscall*)', '(allow file-read-metadata)',
      '(allow mach-bootstrap)', '(allow mach-lookup (global-name "com.apple.system.logger"))',
      '(deny network*)', '(deny process-fork)', '(deny process-info* (target others))',
      '(allow sysctl-read)', '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))',
      `(allow process-exec ${python.executablePaths.map(path => `(literal ${quote(path)})`).join(' ')})`,
      ...roots.map(path => `(allow file-read* file-map-executable (subpath ${quote(path)}))`),
      ...[python.path, python.resolved, python.config, '/dev/null', '/dev/urandom'].filter(Boolean).map(path => `(allow file-read* file-map-executable (literal ${quote(path)}))`),
      `(allow file-read* file-write* (subpath ${quote(root)}))`,
      ...readonly.map(path => `(deny file-write* (literal ${quote(path)}))`),
    ].join('\n');
    return { binary:'/usr/bin/sandbox-exec', args:['-p', profile, python.path, '-IB', runner, ...args], env };
  }
  if (platform !== 'linux') throw fail();
  const binary = ['/usr/bin/bwrap', '/bin/bwrap'].find(existsSync);
  if (!binary) throw fail();
  const paths = [...new Set(['/usr/lib', '/usr/lib64', '/lib', '/lib64', '/usr/share/locale',
    ...python.roots, python.resolved, python.config, directory].filter(path => path && existsSync(path)))];
  const mounts = [];
  for (const path of paths) {
    const real = realpathSync(path);
    if (!paths.includes(real) || real === path) mounts.push('--ro-bind', real, real);
    if (real !== path) mounts.push('--symlink', real, path);
  }
  if (python.path !== python.resolved && !paths.some(path => python.path === path || python.path.startsWith(path + '/'))) {
    mounts.push('--symlink', python.resolved, python.path);
  }
  return { binary, env,
    args:['--unshare-all', '--new-session', '--die-with-parent', '--cap-drop', 'ALL',
      '--dev','/dev','--dir','/proc', ...mounts, '--bind', root, root,
      ...readonly.flatMap(path => ['--ro-bind', path, path]), '--chdir', root, '--',
      python.path, '-IB', runner, ...args] };
}

function runSandbox(launch, cwd, deadline) {
  if (deadline <= Date.now()) return Promise.reject(fail('timeout'));
  return new Promise((resolve, reject) => {
    const child = spawn(launch.binary, launch.args, { cwd, env:launch.env, stdio:'ignore', detached:true });
    let stopReason, samplePending = false;
    const stop = (reason = 'cancelled') => {
      stopReason ??= reason;
      try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch {}
    };
    active.add(stop);
    const timer = setTimeout(() => stop('timeout'), Math.max(1, deadline - Date.now()));
    // Seatbelt denies process-fork and sandbox-exec replaces itself with the
    // permitted Python binary. Sample that PID from the trusted parent.
    const sampler = process.platform === 'darwin' && child.pid !== undefined ? setInterval(() => {
      if (stopReason || samplePending || child.exitCode !== null || child.signalCode !== null) return;
      samplePending = true;
      execFile('/bin/ps', ['-o', 'rss=', '-p', String(child.pid)], { timeout:500, maxBuffer:1024, env:{PATH:'/usr/bin:/bin',LANG:'C'} }, (error, stdout) => {
        samplePending = false;
        if (stopReason || child.exitCode !== null || child.signalCode !== null) return;
        const rss = stdout.trim();
        if (error || !/^\d+$/u.test(rss)) stop('monitor_failed');
        else if (Number(rss) > MACOS_PROGRAM_RSS_LIMIT_KIB) stop('memory_limit');
      });
    }, MACOS_PROGRAM_RSS_INTERVAL_MS) : undefined;
    const cleanup = () => {
      clearTimeout(timer);
      clearInterval(sampler);
      active.delete(stop);
    };
    child.once('error', () => { cleanup(); reject(fail('unavailable')); });
    child.once('close', code => {
      cleanup();
      if (stopReason) return reject(fail(stopReason));
      if (Date.now() >= deadline) return reject(fail('timeout'));
      return code === 0 ? resolve() : reject(fail('process_exit', code));
    });
  });
}

function privateOutput(pluginHome) {
  const path = join(pluginHome, 'outbound');
  mkdirSync(path, { mode:0o700, recursive:true });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid?.()) throw fail();
  return path;
}

export async function runAnalysisProgram({ program, envelope, pluginHome, python = 'python3', trustedResourceUrls,
  deadlineMs, requestedOutputs }) {
  const deadline = Math.min(Date.now()+PROGRAM_BUDGET_MS, deadlineMs-FALLBACK_RESERVE_MS);
  if (deadline - Date.now() < 3000) throw fail('insufficient_budget');
  const input = analysisProgramInput(program);
  const columns = new Set(envelope.manifest.columns.map(column => column.name));
  if (input.required_columns.some(column => !columns.has(column))) throw fail('required_columns_missing');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'result-analysis-program-')));
  const taskId = randomUUID();
  const paths = [];
  let staged = [], completed = false;
  try {
    for (const child of ['home','tmp','outputs']) mkdirSync(join(root, child), { mode:0o700 });
    const openDirectory = path => {
      const fd = openSync(path, constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
      paths.push(fd); return fd;
    };
    const output = join(root,'outputs'), outbound = privateOutput(pluginHome);
    const outputFd = openDirectory(output), messageFd = openDirectory(root), outboundFd = openDirectory(outbound);
    const inputFile = join(root,'input.json'), programFile = join(root,'program.py');
    writeFileSync(inputFile, JSON.stringify(envelope), {mode:0o400,flag:'wx'});
    writeFileSync(programFile, input.source, {mode:0o400,flag:'wx'});
    const runtime = pythonRuntime(python, deadline), readonly = [inputFile, programFile];
    await runSandbox(sandboxLaunch(runtime, root, readonly, ['run', programFile]), root, deadline);
    const openedOutput = fstatSync(outputFd);
    const currentOutput = lstatSync(output);
    if (!currentOutput.isDirectory() || currentOutput.dev !== openedOutput.dev || currentOutput.ino !== openedOutput.ino) throw fail();
    const names = readdirSync(output);
    if (names.length > 6 || names.some(name => !programFilename(name))) throw fail('output_rejected');
    await runSandbox(sandboxLaunch(runtime, root, readonly, ['check', output]), root, deadline);
    staged = snapshotNativeOutputs({ outputFd, messageFd, outboundFd, outboundPath:outbound, taskId,
      deadlineMs:deadline, python:runtime.path, messageMaxFileBytes:150000 });
    const reply = staged.find(file => file.kind === 'message');
    if (!reply || reply.truncated) throw fail('output_rejected');
    const body = new TextDecoder('utf-8', {fatal:true}).decode(readFileSync(join(outbound,reply.target)));
    rmSync(join(outbound,reply.target));
    const files = staged.filter(file => file.kind === 'attachment').map(file => {
      const type = {'.xlsx':'excel','.csv':'document','.png':'chart','.pdf':'pdf'}[extname(file.name)];
      return { path:join(outbound,file.target), filename:file.name, type };
    });
    const markdown = prepareProgramMarkdown(body, files.map(file => file.filename), trustedResourceUrls);
    const artifactTypes = [...new Set(['analysis', ...files.map(file => file.type), ...(/```vega-lite\s/u.test(markdown) ? ['chart'] : [])])];
    for (const requested of requestedOutputs) {
      if (!artifactTypes.includes(requested) && !(requested === 'excel' && files.some(file => file.filename.endsWith('.csv')))) throw fail('output_rejected');
    }
    completed = true;
    return { markdown, files, artifactTypes, manifest:envelope.manifest, audit:{executionStrategy:'direct',modelAttemptCount:0,status:'succeeded'} };
  } finally {
    for (const fd of paths) closeSync(fd);
    if (!completed) for (const file of staged) rmSync(join(pluginHome,'outbound',file.target), {force:true});
    rmSync(root, {recursive:true,force:true});
  }
}
