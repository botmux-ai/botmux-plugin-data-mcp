import { execFileSync } from 'node:child_process';
import { createHmac, createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareProgramMarkdown, programFilename, programSourceUrls } from '../result-agent/program-markdown.js';
import { RESULT_PREPARATION_BUDGET_MS } from '../result-agent/execution-budget.js';
import { prepareHostResultDelivery } from './host-result-delivery.js';
import { runProtectedProgramWithQueries } from './program-query-channel.js';
import { PROGRAM_STAGED_DIR, protectedProgramRelativePath } from './protected-program.js';
import { isBoundScheduleCaller } from './scheduled-caller.js';

export const PROGRAM_TOOL = 'run_program_for_user';
const HELPER = fileURLToPath(new URL('./protected-program-files.py', import.meta.url));
const STAGE_TTL = 60 * 60_000;
const stagePattern = /^data-mcp-input-[a-f0-9]{64}$/u;
const claimedInputPattern = /^input-[a-f0-9-]{36}$/u;
// Replay never runs a command, so any read shape is safe. Writes are refused
// because a replayed success would make the program believe it had written.
const readAction = /^(?:get|list|search|info|read|fetch|query|find)$/u;
const writeAction = /^(?:add|append|create|copy|delete|edit|grant|insert|move|publish|remove|replace|revoke|send|set|update|upload|write)$/u;
function readCommand([group, action, operation]) {
  if (group === 'api') return action === 'GET';
  if (/^\+[a-z]+(?:[-_][a-z]+)*$/u.test(action)) {
    const words = action.slice(1).split(/[-_]/u);
    return !words.some(word => writeAction.test(word)) && (readAction.test(words.at(-1)) || readAction.test(words[0]));
  }
  return /^[a-z][a-z0-9_.-]*$/u.test(action) && readAction.test(operation);
}
const failures = {
  program: '程序运行失败。请检查入口、参数和脚本依赖后重试。',
  query: '查询失败或结果不完整。请检查数据源、查询权限和查询范围。',
  replay: '飞书预读数据不可用。请确认读操作已成功，且文件和命令声明属于本轮。',
  output: '程序结果无法投递。请检查声明的附件、文件格式和输出内容。',
  memory: '程序占用内存过多，已停止本次运行。请缩小处理范围后重试。',
  timeout: '程序超时，已停止本次运行。请缩小处理范围后重试。',
};
const permissionFailure = '查询权限不足。请确认当前用户有数据源和相关表的读取权限。';
const queryFailures = new Map([
  ['permission_denied', permissionFailure],
  ['engine_permission_denied', permissionFailure],
  ['row_policy_permission_denied', permissionFailure],
  ['dlc_table_search_permission_denied', permissionFailure],
  ['query_result_truncated', '查询结果不完整，已停止处理。请缩小查询范围或分批查询。'],
  ['query_count_limit', '已达到本次程序的查询次数上限。请合并查询或缩小处理范围。'],
  ['query_result_limit', '查询结果超过本次程序的容量上限。请减少列、行或分区。'],
  ['query_datasource_invalid', '程序指定的数据源未启用。请检查数据源标识。'],
  ['query_validation_unavailable', '查询校验服务暂不可用。请稍后重试。'],
  ['query_validation_failed', '查询未通过校验。请检查 SQL、字段和过滤条件。'],
  ['query_execution_unknown', '查询执行结果未知。请先核对本次执行状态。'],
  ['query_numeric_value_invalid', '查询返回了无法解析的数字。请检查字段类型。'],
]);
const noContent = '本次没有需要发送的内容';
const changedNotice = '程序自上次运行后有改动';

export const programToolSchema = {
  name: PROGRAM_TOOL,
  description: 'Submit a protected Python program. Use application-relative paths or a .staged/ entry explicitly declared in staged_files. Put temporary scripts and successfully pre-read Lark CLI output in the directory returned by data_mcp_identity_probe for this turn. Lark invocations use the exact declared argv. The user receives the result in the original topic.',
  inputSchema: {
    type: 'object', required: ['entry'], additionalProperties: false,
    properties: {
      files: { type: 'array', maxItems: 64, items: { type: 'string' } },
      entry: { type: 'string' },
      args: { type: 'array', maxItems: 64, items: { type: 'string' } },
      staged_files: { type: 'array', maxItems: 64, items: { type: 'string' } },
      lark_reads: { type: 'array', maxItems: 32, items: {
        type: 'object', required: ['argv', 'file'], additionalProperties: false,
        properties: {
          argv: { type: 'array', minItems: 3, maxItems: 64, items: { type: 'string' } },
          file: { type: 'string' },
        },
      } },
      output_files: { type: 'array', maxItems: 6, items: { type: 'string' } },
    },
  },
};

export function programSettings(value, modelMode, platform = process.platform) {
  if (modelMode !== 'dual' || platform !== 'darwin' || value('DATA_MCP_RESULT_DELIVERY_READ_POLICY') === 'legacy') return;
  const appId = value('DATA_MCP_PROGRAM_APP_ID');
  const sourceRoot = value('DATA_MCP_PROGRAM_SOURCE_DIR');
  const stageRoot = value('DATA_MCP_PROGRAM_STAGE_DIR');
  const python = value('DATA_MCP_PROGRAM_PYTHON');
  if (!/^cli_[A-Za-z0-9_-]{3,200}$/u.test(appId ?? '')
    || ![sourceRoot, stageRoot, python].every(path => typeof path === 'string' && isAbsolute(path))) return;
  return { appId, sourceRoot, stageRoot, python,
    maxQueries: numericSetting(value('DATA_MCP_PROGRAM_MAX_QUERIES')),
    maxResultBytes: numericSetting(value('DATA_MCP_PROGRAM_MAX_QUERY_BYTES')),
    durationMs: numericSetting(value('DATA_MCP_PROGRAM_MAX_DURATION_MS')),
    memoryKiB: numericSetting(value('DATA_MCP_PROGRAM_MAX_MEMORY_KIB')),
    cpuSeconds: numericSetting(value('DATA_MCP_PROGRAM_MAX_CPU_SECONDS')),
  };
}

function numericSetting(value) {
  return value === undefined ? undefined : (/^[1-9]\d{0,8}$/u.test(value) ? Number(value) : NaN);
}

function privateDirectory(path, mode) {
  const info = lstatSync(path);
  if (!info.isDirectory() || (info.mode & mode) || info.uid !== process.getuid?.()) throw new Error('protected_program_invalid_directory');
  return realpathSync(path);
}

function scopedKey(context, purpose, fields) {
  return createHmac('sha256', context.secret).update(JSON.stringify([purpose, context.caller.requestLarkAppId,
    context.caller.requestUserUnionId, ...fields])).digest('hex');
}

export function protectedProgramContext({ settings, caller, secret, sessionId, pluginHome }) {
  const scheduled = isBoundScheduleCaller(caller);
  if (!settings || caller?.requestLarkAppId !== settings.appId || caller.source !== 'gateway_meta'
    || caller.senderType !== 'user' || !caller.hostCapabilities?.includes('result_delivery_receipt_only_v1')
    || !/^on_[A-Za-z0-9_-]{3,200}$/u.test(caller.requestUserUnionId ?? '')
    || !/^ou_[A-Za-z0-9_-]{3,200}$/u.test(caller.requestUserOpenId ?? '')
    || !(scheduled || (!caller.callerSource && !caller.taskId && /^om_[A-Za-z0-9_-]{3,200}$/u.test(caller.turnId ?? '')))
    || typeof secret !== 'string' || secret.length < 32 || typeof sessionId !== 'string' || !sessionId
    || typeof pluginHome !== 'string' || !isAbsolute(pluginHome)) return;
  return { settings, caller, secret, sessionId, pluginHome, scheduled };
}

function inputPath(context, root) {
  return join(root, 'data-mcp-input-' + scopedKey(context, 'program-turn-v1', [context.sessionId,
    context.caller.turnId, context.caller.dispatchAttempt ?? null]));
}

function helper(context, args) {
  return execFileSync(context.settings.python, ['-IBS', HELPER, ...args], {
    env: { PATH: '/usr/bin:/bin', LANG: 'C' }, encoding: 'utf8', timeout: 4000,
    killSignal: 'SIGKILL', maxBuffer: 4096, stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function directories(context) {
  const home = realpathSync(context.pluginHome);
  const store = join(context.pluginHome, 'program-private');
  mkdirSync(store, { mode: 0o700, recursive: true });
  const stageRoot = privateDirectory(context.settings.stageRoot, 0o022);
  const code = privateDirectory(context.settings.sourceRoot, 0o022);
  function contains(parent, child) {
    const path = relative(parent, child);
    return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
  }
  if ([[code, stageRoot], [code, home], [stageRoot, home]].some(([left, right]) => contains(left, right) || contains(right, left))) {
    throw new Error('protected_program_invalid_directory');
  }
  // Botmux gives each oncall sandbox its own TMPDIR leaf. Derive that leaf
  // from the trusted Gateway session, without widening the outer sandbox's
  // filesystem grants to an application-wide spool.
  const sessionKey = createHash('sha256').update(context.sessionId).digest('hex').slice(0, 16);
  const sessionTemp = privateDirectory(join(stageRoot, sessionKey), 0o077);
  const stage = join(sessionTemp, 'data-mcp-program-inputs');
  mkdirSync(stage, { mode: 0o700, recursive: true });
  return { stage: privateDirectory(stage, 0o077), code, store: privateDirectory(store, 0o077) };
}

function claimInput(context, dirs, path) {
  const claimed = join(dirs.store, 'input-' + randomUUID());
  try { renameSync(path, claimed); }
  catch (error) { if (error?.code === 'ENOENT') return; throw error; }
  let retired = false;
  return { source: claimed, retire() {
    if (retired) return;
    helper(context, ['retire', claimed]);
    retired = true;
  } };
}

export function programStageDirectory(context) {
  const dirs = directories(context);
  const path = inputPath(context, dirs.stage);
  mkdirSync(path, { mode: 0o700, recursive: true });
  return privateDirectory(path, 0o077);
}

export function sweepProgramStages(context, now = Date.now()) {
  const dirs = directories(context);
  for (const name of readdirSync(dirs.stage).slice(0, 256)) {
    if (!stagePattern.test(name)) continue;
    const path = join(dirs.stage, name);
    try {
      if (lstatSync(path).mtimeMs < now - STAGE_TTL) claimInput(context, dirs, path)?.retire();
    } catch { /* Concurrent cleanup or filesystem error. Leave it for the next sweep. */ }
  }
  for (const name of readdirSync(dirs.store).filter(name => claimedInputPattern.test(name)).slice(0, 256)) {
    const path = join(dirs.store, name);
    try { if (lstatSync(path).ctimeMs < now - STAGE_TTL) helper(context, ['retire', path]); }
    catch { /* Retry at the next sweep. */ }
  }
}

function validateRequest(args) {
  const allowed = Object.keys(programToolSchema.inputSchema.properties);
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !allowed.includes(key))) {
    throw new Error('protected_program_invalid_input');
  }
  const { files = [], entry, args: programArgs = [], output_files: outputs = [], staged_files: staged = [], lark_reads: reads = [] } = args;
  if (!Array.isArray(files) || !files.every(path => protectedProgramRelativePath(path) && path.split('/')[0] !== PROGRAM_STAGED_DIR)
    || !Array.isArray(outputs) || !outputs.every(programFilename)) throw new Error('protected_program_invalid_input');
  if (!Array.isArray(reads) || reads.length > 32 || !Array.isArray(staged)
    || !staged.every(protectedProgramRelativePath)) throw new Error('protected_program_invalid_replay');
  const signatures = new Set();
  for (const read of reads) {
    if (!read || typeof read !== 'object' || Object.keys(read).length !== 2 || !protectedProgramRelativePath(read.file)
      || !Array.isArray(read.argv) || read.argv.length > 64 || read.argv.length < 3
      || read.argv.some(arg => typeof arg !== 'string' || arg.includes('\0'))
      || Buffer.byteLength(JSON.stringify(read.argv)) > 8192
      || !readCommand(read.argv)) throw new Error('protected_program_invalid_replay');
    const signature = JSON.stringify(read.argv);
    if (signatures.has(signature)) throw new Error('protected_program_invalid_replay');
    signatures.add(signature);
  }
  const stagedFiles = [...new Set([...staged, ...reads.map(read => read.file)])];
  if (stagedFiles.length + files.length > 64) throw new Error('protected_program_invalid_replay');
  const stagedScripts = staged.filter(path => path.endsWith('.py'));
  return { files, entry, args: programArgs, outputNames: outputs, stagedFiles, stagedScripts, reads };
}

function noteScheduleChange(context, store, files) {
  if (!context.scheduled) return false;
  const taskKey = scopedKey(context, 'program-schedule-v1', [context.caller.taskId]);
  const revisions = files.map(({ name, sha256 }) => [name, sha256]).sort(([first], [second]) => first.localeCompare(second));
  const digest = createHash('sha256').update(JSON.stringify(revisions)).digest('hex');
  return JSON.parse(helper(context, ['record', join(store, 'task-' + taskKey), digest]));
}

function deliver(context, markdown, artifacts, failed, markdownSuffix) {
  const files = [];
  try {
    if (artifacts.length) {
      const location = join(context.pluginHome, 'outbound');
      mkdirSync(location, { recursive: true, mode: 0o700 });
      const outbound = privateDirectory(location, 0o077);
      for (const artifact of artifacts) {
        const path = join(outbound, `data-mcp-program-${randomUUID()}${artifact.name.slice(artifact.name.lastIndexOf('.'))}`);
        writeFileSync(path, artifact.bytes, { flag: 'wx', mode: 0o600 });
        files.push({ path, name: artifact.name });
      }
    }
    return prepareHostResultDelivery(context.caller, {
      deliveryId: `data-result${failed ? '-error' : ''}-${randomUUID()}`, markdown, files, markdownSuffix,
    }, context.pluginHome);
  } catch (error) {
    for (const { path } of files) try { unlinkSync(path); } catch {}
    throw error;
  }
}

// The program controls its stderr, so accept only this fixed shape. It reaches
// the protected topic, never the outer model.
const failureTypes = new Set(['ArithmeticError', 'AssertionError', 'AttributeError', 'CalledProcessError',
  'FileNotFoundError', 'ImportError', 'IndentationError', 'IndexError', 'KeyError', 'MemoryError',
  'ModuleNotFoundError', 'NameError', 'OSError', 'OverflowError', 'PermissionError', 'ProgramQueryError',
  'RuntimeError', 'SyntaxError', 'TabError', 'TimeoutError', 'TypeError', 'UnicodeDecodeError',
  'ValueError', 'ZeroDivisionError', 'Exception']);
function failureMetadata(stderr) {
  try {
    const marker = stderr.lastIndexOf('\x1e');
    return marker < 0 ? null : JSON.parse(stderr.slice(marker + 1).split('\n', 1)[0]);
  } catch { return null; }
}

function failureDetail(metadata, sourceLines) {
  if (!metadata) return '';
  const { error, file, line } = metadata;
  const label = failureTypes.has(error) ? error : 'Exception';
  const hasLocation = typeof file === 'string' && /^[\p{L}\p{N}_ .\/-]+\.py$/u.test(file)
    && Number.isSafeInteger(line) && line > 0 && line <= sourceLines.get(file);
  return hasLocation ? `\n\n位置：${file} 第 ${line} 行（${label}）` : `\n\n错误类型：${label}`;
}

function queryFailureMessage(metadata) {
  if (Array.isArray(metadata?.queryCodes)) {
    for (const code of metadata.queryCodes.slice(0, 17)) {
      if (queryFailures.has(code)) return queryFailures.get(code);
    }
  }
  return failures.query;
}

export async function deliverProtectedProgram({ context, args, runtimeConfig, signal }) {
  let claimed;
  let changed = false;
  let sourceUrls = [];
  const sourceLines = new Map();
  const withNotice = text => changed ? `${text}\n\n${changedNotice}`.trimStart() : text;
  try {
    const dirs = directories(context);
    claimed = claimInput(context, dirs, inputPath(context, dirs.stage));
    const { stagedFiles, stagedScripts, reads, ...input } = validateRequest(args);
    if (stagedFiles.length && !claimed) throw new Error('protected_program_invalid_replay');
    const staged = claimed && { ...claimed, files: stagedFiles, scripts: stagedScripts, commands: reads };
    const { python, durationMs, memoryKiB, cpuSeconds, maxQueries, maxResultBytes } = context.settings;
    const result = await runProtectedProgramWithQueries({
      program: { ...input, python, sourceRoot: dirs.code, staged, durationMs, memoryKiB, cpuSeconds, signal,
        deadlineMs: Date.now() + RESULT_PREPARATION_BUDGET_MS, scratchRoot: dirs.store, validateArtifacts: true,
        onSnapshot: (files, directory) => {
          changed = noteScheduleChange(context, dirs.store, files);
          const sources = files.map(({ name }) => {
            const source = readFileSync(join(directory, name), 'utf8');
            sourceLines.set(name, source.split(/\r\n?|\n/u).length);
            return source;
          });
          sourceUrls = programSourceUrls(sources);
        },
      }, caller: context.caller, runtimeConfig, maxQueries, maxResultBytes,
    });
    if (signal?.aborted) return undefined;
    if (result.status !== 0) {
      const stage = result.status === 71 ? 'query' : result.status === 72 ? 'replay' : 'program';
      const metadata = failureMetadata(result.stderr);
      const reason = stage === 'query' ? queryFailureMessage(metadata) : failures[stage];
      return deliver(context, withNotice(reason + failureDetail(metadata, sourceLines)), [], true);
    }
    const stdout = result.stdout.trim();
    const generated = result.artifacts.map(file => file.name);
    const missing = input.outputNames.filter(name => !generated.includes(name));
    const markdown = stdout ? prepareProgramMarkdown(stdout, generated, sourceUrls)
      : result.artifacts.length ? '' : noContent;
    const missingNotice = missing.length ? `附件未生成：${missing.join('、')}` : undefined;
    return deliver(context, withNotice(markdown), result.artifacts, false, missingNotice);
  } catch (error) {
    if (signal?.aborted) return undefined;
    const stage = ({ protected_program_invalid_replay: 'replay', protected_program_invalid_output: 'output',
      protected_program_timeout: 'timeout', protected_program_memory_limit: 'memory' })[error?.message] ?? 'program';
    return deliver(context, withNotice(failures[stage]), [], true);
  } finally {
    // A failed cleanup must not replace a prepared delivery. The sweep retries it.
    try { claimed?.retire(); } catch {}
  }
}
