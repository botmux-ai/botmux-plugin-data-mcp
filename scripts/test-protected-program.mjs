import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runProtectedProgram } from '../src/mcp/protected-program.js';

const macOnly = { skip: process.platform !== 'darwin' };

function makeFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'program-fixture-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sourceRoot = join(root, 'source');
  const scratchRoot = join(root, 'scratch');
  mkdirSync(sourceRoot);
  mkdirSync(scratchRoot);
  const put = (name, value) => writeFileSync(join(sourceRoot, name), value);
  const python = execFileSync('/usr/bin/which', ['python3'], { encoding: 'utf8' }).trim();
  const run = (options = {}) => runProtectedProgram({
    sourceRoot, scratchRoot, entry: 'main.py', files: ['main.py'],
    python, deadlineMs: Date.now() + 6_000, ...options,
  });
  return { root, sourceRoot, scratchRoot, python, put, run };
}

async function waitFor(read) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = read();
    if (result) return result;
    await delay(20);
  }
  assert.fail('fixture condition was not observed');
}

function readProcessFixture(scratchRoot) {
  const [task] = readdirSync(scratchRoot);
  if (!task) return;
  try { return JSON.parse(readFileSync(join(scratchRoot, task, 'output', 'process.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
}

function assertRetired({ pid, group }) {
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.throws(() => process.kill(-group, 0), { code: 'ESRCH' });
}

test('unsupported hosts cannot launch a program', { skip: process.platform === 'darwin' }, async () => {
  await assert.rejects(runProtectedProgram({}), { message: 'protected_program_runtime_unavailable' });
});

test('macOS runs a bounded multi-file snapshot with private environment and artifacts', macOnly, async t => {
  const f = makeFixture(t);
  const outside = join(f.root, 'other.txt');
  writeFileSync(outside, 'synthetic outside');
  mkdirSync(join(f.sourceRoot, 'helpers'));
  f.put('helpers/calc.py', 'value = 14 * 3\n');
  const entry = `
from helpers.calc import value
from pathlib import Path
import os
import sys
assert os.getenv("DATA_MCP_TEST_PROGRAM_SENTINEL") is None
for path in sys.argv[1:]:
    try:
        Path(path).read_text()
    except PermissionError:
        pass
    else:
        raise AssertionError("read outside snapshot")
try:
    Path(sys.argv[1]).write_text("unexpected")
except PermissionError:
    pass
else:
    raise AssertionError("write outside task")
try:
    Path(__file__).write_text("unexpected")
except PermissionError:
    pass
else:
    raise AssertionError("write snapshot")
output = Path(os.environ["BOTMUX_PROGRAM_OUTPUT_DIR"])
(output / "report.txt").write_text(str(value))
print("synthetic", value)
`;
  f.put('main.py', entry);
  const old = process.env.DATA_MCP_TEST_PROGRAM_SENTINEL;
  process.env.DATA_MCP_TEST_PROGRAM_SENTINEL = 'synthetic private environment';
  t.after(() => {
    if (old === undefined) delete process.env.DATA_MCP_TEST_PROGRAM_SENTINEL;
    else process.env.DATA_MCP_TEST_PROGRAM_SENTINEL = old;
  });
  const result = await f.run({
    files: ['main.py', 'helpers/calc.py'], args: [outside, join(f.sourceRoot, 'main.py')], outputNames: ['report.txt'],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'synthetic 42\n');
  assert.equal(result.artifacts[0].name, 'report.txt');
  assert.equal(result.artifacts[0].bytes.toString(), '42');
  assert.equal(result.programFiles[0].sha256, createHash('sha256').update(entry).digest('hex'));
  assert.equal(readFileSync(outside, 'utf8'), 'synthetic outside');
  assert.deepEqual(readdirSync(f.scratchRoot), []);
});

test('the input snapshot refuses non-regular and aliased sources', macOnly, async t => {
  const f = makeFixture(t);
  f.put('main.py', 'print("synthetic")\n');
  symlinkSync(join(f.sourceRoot, 'main.py'), join(f.sourceRoot, 'alias.py'));
  symlinkSync(f.sourceRoot, join(f.sourceRoot, 'nested'));
  const invalid = { message: 'protected_program_invalid_input' };
  await assert.rejects(f.run({ files: ['main.py', 'alias.py'] }), invalid);
  await assert.rejects(f.run({ files: ['main.py', 'nested/main.py'] }), invalid);
  await assert.rejects(f.run({ files: ['main.py', '../main.py'] }), invalid);
  execFileSync('/usr/bin/mkfifo', [join(f.sourceRoot, 'fifo')]);
  await assert.rejects(f.run({ files: ['main.py', 'fifo'] }), invalid);
  f.put('too-large.txt', 'synthetic');
  truncateSync(join(f.sourceRoot, 'too-large.txt'), 32 * 1024 * 1024);
  await assert.rejects(f.run({ files: ['main.py', 'too-large.txt'] }), invalid);
  linkSync(join(f.sourceRoot, 'main.py'), join(f.sourceRoot, 'hard.py'));
  await assert.rejects(f.run(), invalid);
  assert.deepEqual(readdirSync(f.scratchRoot), []);
});

test('macOS blocks ambient descriptors, local networking, logging, pasteboard and group escape', macOnly, async t => {
  const f = makeFixture(t);
  f.put('main.py', `
import ctypes
import errno
import os
import socket
import sys

try:
    os.fstat(3)
except OSError as exc:
    assert exc.errno == errno.EBADF
else:
    raise AssertionError("supervisor descriptor was inherited")

# Query the installed policy. Do not access any of the real system services.
library = ctypes.CDLL('/usr/lib/libsandbox.1.dylib')
check = library.sandbox_check
check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
no_report = ctypes.c_int.in_dll(library, 'SANDBOX_CHECK_NO_REPORT').value
for service in (b'com.apple.system.logger', b'com.apple.logd', b'com.apple.pasteboard.1'):
    # sandbox_filter_type value 2 is a global Mach service name.
    assert check(os.getpid(), b'mach-lookup', 2 | no_report, ctypes.c_char_p(service)) == 1

def must_deny(run):
    try:
        run()
    except OSError as exc:
        assert exc.errno in (errno.EACCES, errno.EPERM), exc
    else:
        raise AssertionError("sandbox operation was allowed")

with socket.socket() as stream:
    must_deny(lambda: stream.bind(("127.0.0.1", 0)))

with socket.socket(socket.AF_UNIX) as stream:
    must_deny(lambda: stream.bind("fixture.sock"))

def in_child(run):
    child = os.fork()
    if child == 0:
        try:
            run()
        except OSError as exc:
            os._exit(0 if exc.errno == errno.EPERM else 2)
        os._exit(1)
    assert os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]) == 0

# Children are allowed, but may neither leave the group nor run other tools.
in_child(os.setsid)
in_child(lambda: os.setpgid(0, 0))
in_child(lambda: os.execv('/bin/ls', ['/bin/ls']))

def short_spawn():
    child = os.posix_spawn(sys.executable, [sys.executable, '-IBSc', 'pass'], {})
    os.waitpid(child, 0)

must_deny(short_spawn)
print("isolated")
`);
  const result = await f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'isolated\n');
});

test('macOS denies outbound network and connections to an unrelated local listener', macOnly, async t => {
  const f = makeFixture(t);
  let accepted = 0;
  const listener = createServer(socket => {
    accepted += 1;
    socket.destroy();
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise(resolve => listener.close(resolve)));
  f.put('main.py', `
import errno
import socket
import sys

def expect_policy_denial(kind, address):
    with socket.socket(type=kind) as stream:
        stream.settimeout(0.5)
        try:
            stream.connect(address)
        except PermissionError as error:
            assert error.errno in (errno.EACCES, errno.EPERM)
        else:
            raise AssertionError("outbound connection was allowed")

expect_policy_denial(socket.SOCK_STREAM, ('127.0.0.1', int(sys.argv[1])))
# TEST-NET address. UDP connect sets a destination without sending a payload.
expect_policy_denial(socket.SOCK_DGRAM, ('192.0.2.1', 9))
`);
  const result = await f.run({ args: [String(listener.address().port)] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(accepted, 0);
});

test('cancellation and output bounds retire the process and discard its directory', macOnly, async t => {
  const f = makeFixture(t);
  f.put('main.py', 'import time; time.sleep(10)\n');
  const controller = new AbortController();
  const abort = setTimeout(() => controller.abort(), 100);
  t.after(() => clearTimeout(abort));
  await assert.rejects(f.run({ signal: controller.signal }), { message: 'protected_program_cancelled' });
  f.put('main.py', 'print("s" * (256 * 1024))\n');
  await assert.rejects(f.run(), { message: 'protected_program_diagnostic_limit' });
  assert.deepEqual(readdirSync(f.scratchRoot), []);
});

for (const scenario of [
  { gate: 'timeout', options: () => ({ deadlineMs: Date.now() + 3_500 }), args: ['wait'] },
  { gate: 'memory_limit', options: () => ({ memoryKiB: 48 * 1024 }), args: ['allocate'] },
]) {
  test(`the ${scenario.gate} gate retires a started sandbox and its group`, macOnly, async t => {
    const f = makeFixture(t);
    f.put('main.py', `
import json
import os
from pathlib import Path
import sys
import time
Path(os.environ['BOTMUX_PROGRAM_OUTPUT_DIR'], 'process.json').write_text(
    json.dumps({'pid': os.getpid(), 'group': os.getpgrp()}))
if sys.argv[1] == 'allocate':
    time.sleep(0.3)
    buffer = bytearray(64 * 1024 * 1024)
    for index in range(0, len(buffer), 4096):
        buffer[index] = 1
time.sleep(10)
`);
    const [processInfo] = await Promise.all([
      waitFor(() => readProcessFixture(f.scratchRoot)),
      assert.rejects(f.run({ ...scenario.options(), args: scenario.args }), {
        message: `protected_program_${scenario.gate}`,
      }),
    ]);
    assertRetired(processInfo);
    assert.deepEqual(readdirSync(f.scratchRoot), []);
  });
}

test('the operating system terminates work when its CPU budget is exhausted', macOnly, async t => {
  const f = makeFixture(t);
  f.put('main.py', 'while True:\n    pass\n');
  const result = await f.run({ cpuSeconds: 1 });
  assert.ok(result.status < 0, result.stderr);
  assert.deepEqual(readdirSync(f.scratchRoot), []);
});

test('only declared regular outputs are collected', macOnly, async t => {
  const f = makeFixture(t);
  f.put('main.py', `
from pathlib import Path
import os
output = Path(os.environ["BOTMUX_PROGRAM_OUTPUT_DIR"])
(output / "real.txt").write_text("synthetic")
result = output / "alias.txt"
result.write_text("synthetic output")
result.unlink()
result.symlink_to("real.txt")
Path('closed').mkdir(mode=0)
`);
  await assert.rejects(f.run({ outputNames: ['alias.txt'] }), { message: 'protected_program_invalid_output' });
  const result = await f.run({ outputNames: ['real.txt', 'optional.txt'] });
  assert.deepEqual(result.artifacts.map(file => file.name), ['real.txt']);
  assert.deepEqual(readdirSync(f.scratchRoot), []);
});

test('the supervisor retires the sandbox in a separate group when the plugin group disappears', macOnly, async t => {
  const f = makeFixture(t);
  f.put('main.py', `
import json
import os
from pathlib import Path
import time
Path(os.environ['BOTMUX_PROGRAM_OUTPUT_DIR'], 'process.json').write_text(
    json.dumps({'pid': os.getpid(), 'group': os.getpgrp()}))
time.sleep(10)
`);
  const module = new URL('../src/mcp/protected-program.js', import.meta.url).href;
  const input = JSON.stringify({
    sourceRoot: f.sourceRoot, scratchRoot: f.scratchRoot, python: f.python,
    files: ['main.py'], entry: 'main.py',
  });
  const parent = spawn(process.execPath, ['--input-type=module', '-e',
    `import { runProtectedProgram } from ${JSON.stringify(module)};
    await runProtectedProgram({ ...${input}, deadlineMs: Date.now() + 8_000 });`], { stdio: 'ignore', detached: true });
  const closed = once(parent, 'close');
  t.after(() => parent.kill('SIGKILL'));
  const processInfo = await waitFor(() => readProcessFixture(f.scratchRoot));
  assert.equal(processInfo.pid, processInfo.group);
  assert.notEqual(processInfo.group, parent.pid);
  assert.doesNotThrow(() => process.kill(-processInfo.group, 0));
  process.kill(-parent.pid, 'SIGKILL');
  await closed;
  await waitFor(() => readdirSync(f.scratchRoot).length === 0);
  assertRetired(processInfo);
});

test('a background child cannot outlive a program that exits normally', macOnly, async t => {
  const f = makeFixture(t);
  f.put('main.py', `
import os
import time
child = os.fork()
if child == 0:
    os.close(1)
    os.close(2)
    time.sleep(30)
    os._exit(0)
print(child, os.getpgrp())
`);
  const result = await f.run();
  assert.equal(result.status, 0, result.stderr);
  const [pid, group] = result.stdout.trim().split(' ').map(Number);
  await waitFor(() => {
    try { process.kill(-group, 0); } catch (error) { if (error.code === 'ESRCH') return true; throw error; }
  });
  assertRetired({ pid, group });
});

test('memory and process limits cover the whole group', macOnly, async t => {
  const f = makeFixture(t);
  f.put('main.py', `
import os
import sys
import time
for index in range(int(sys.argv[1])):
    if os.fork() == 0:
        buffer = b'x' * (int(sys.argv[2]) * 1024 * 1024)
        time.sleep(10)
        os._exit(0)
time.sleep(10)
`);
  // Each child alone stays below the limit.
  await assert.rejects(f.run({ args: ['4', '40'], memoryKiB: 130 * 1024 }), { message: 'protected_program_memory_limit' });
  await assert.rejects(f.run({ args: ['36', '0'] }), { message: 'protected_program_process_limit' });
  assert.deepEqual(readdirSync(f.scratchRoot), []);
});

test('local time and named time zones match the host', macOnly, async t => {
  const f = makeFixture(t);
  f.put('main.py', `
from datetime import datetime
from zoneinfo import ZoneInfo
print(datetime.now().astimezone().utcoffset(), datetime(2027, 1, 1, tzinfo=ZoneInfo('Asia/Shanghai')).utcoffset())
`);
  const result = await f.run();
  assert.equal(result.status, 0, result.stderr);
  const local = execFileSync(f.python, ['-c', 'from datetime import datetime;print(datetime.now().astimezone().utcoffset())'], { encoding: 'utf8' }).trim();
  assert.equal(result.stdout.trim(), `${local} 8:00:00`);
});

// CI and local runs set this to the result environment used in production.
const resultPython = process.env.PROTECTED_PROGRAM_TEST_PYTHON;
test('the configured virtual environment works in the program and its children', { skip: process.platform !== 'darwin' || !resultPython }, async t => {
  const f = makeFixture(t);
  f.put('main.py', `
import os
import subprocess
import sys
from openpyxl import Workbook, load_workbook
import matplotlib
matplotlib.use('Agg')
from matplotlib import pyplot as plt
target = os.path.join(os.environ['BOTMUX_PROGRAM_OUTPUT_DIR'], 'book.xlsx')
book = Workbook()
book.active['A1'] = 42
book.save(target)
assert load_workbook(target).active['A1'].value == 42
plt.plot([1, 2], [6, 12])
plt.savefig(os.path.join(os.environ['BOTMUX_PROGRAM_OUTPUT_DIR'], 'chart.png'))
print(subprocess.run([sys.executable, '-c', 'import pandas, openpyxl; print("child")'],
                     capture_output=True, text=True, check=True).stdout.strip())
`);
  const result = await f.run({ python: resultPython, outputNames: ['book.xlsx', 'chart.png'], deadlineMs: Date.now() + 30_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'child');
  assert.deepEqual(result.artifacts.map(file => file.name), ['book.xlsx', 'chart.png']);
});

test('the host probes a venv without executing site startup files', macOnly, async t => {
  const f = makeFixture(t);
  const venv = join(f.root, 'venv');
  const marker = join(f.root, 'started.txt');
  execFileSync(f.python, ['-Im', 'venv', '--without-pip', venv]);
  const python = join(venv, 'bin', 'python3');
  const site = execFileSync(python, ['-Ic', 'import sysconfig; print(sysconfig.get_path("purelib"))'], {
    encoding: 'utf8',
  }).trim();
  writeFileSync(join(site, 'fixture.pth'), `import pathlib; pathlib.Path(${JSON.stringify(marker)}).write_text('synthetic')\n`);
  f.put('main.py', 'print("synthetic")');
  const result = await f.run({ python });
  assert.equal(result.status, 0, result.stderr);
  assert.throws(() => readFileSync(marker), { code: 'ENOENT' });
});

test('runtime limits default to report-scale values and reject values above host ceilings', macOnly, async t => {
  const f = makeFixture(t);
  f.put('main.py', 'import resource; print(resource.getrlimit(resource.RLIMIT_CPU)[0])');
  const result = await f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '300');
  const invalid = { message: 'protected_program_invalid_input' };
  await assert.rejects(f.run({ durationMs: 20 * 60_000 + 1 }), invalid);
  await assert.rejects(f.run({ cpuSeconds: 20 * 60 + 1 }), invalid);
  await assert.rejects(f.run({ memoryKiB: 2 * 1024 * 1024 + 1 }), invalid);
});
