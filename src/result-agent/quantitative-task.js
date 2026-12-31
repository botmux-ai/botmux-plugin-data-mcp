import { randomUUID } from 'node:crypto';
import { safeNumericDrafts, safeQuantitativeAudit } from './quantitative-audit.js';

const modelFailures = new Set(['result_agent_model_request_failed', 'result_agent_model_request_timeout']);
const retryableFailures = new Set([
  ...modelFailures, 'result_agent_failed', 'result_agent_claude_protocol_invalid',
  'result_agent_claude_inference_failed', 'result_agent_cli_snapshot_failed',
  'result_agent_cli_turn_failed', 'result_agent_cli_process_exited',
  'result_agent_cli_transport_closed', 'result_agent_cli_rpc_failed', 'result_agent_cli_invalid_reply',
]);
// Leave time for CLI startup and a useful attempt inside the original deadline.
const RETRY_MIN_REMAINING_MS = 5000;
const REPAIR_LIMIT_MS = 20000;
const DELIVERY_RESERVE_MS = 1000;
const CHART_BLOCK = /^[ \t]{0,3}(`{3,}|~{3,})(?:vega-lite|vegalite)[ \t]*\r?\n[\s\S]*?^[ \t]{0,3}\1[ \t]*(?:\r?\n|$)/gm;

function preservesFirstDraft(first, next) {
  if (!first.checkedTokens || !next?.checkedTokens) return false;
  if (!Object.entries(first.checkedTokens).every(([token, count]) => next.checkedTokens[token] >= count)) return false;
  const charts = text => [...text.matchAll(CHART_BLOCK)].map(match => match[0].trimEnd());
  if (JSON.stringify(charts(first.candidate)) !== JSON.stringify(charts(next.candidate))) return false;
  const refs = new Set([...first.resourceUrls, ...first.files.flatMap(({filename}) => [filename, encodeURIComponent(filename)])]);
  return [...refs].every(ref => first.candidate.split(ref).length === next.candidate.split(ref).length);
}

async function tryNumericRepair(initial, options, runTask, combineAudit, frozenEnvelope) {
  const draft = initial.privateNumericRepairContext;
  const before = initial.audit.numericUnmatchedCount;
  if (!draft) return initial;
  const stats = { attempted: false, before, after: null, durationMs: 0 };
  if (!before) {
    initial.audit = { ...initial.audit, numericRepair: stats };
    return initial;
  }
  const start = Date.now();
  const deadlineMs = Math.min(options.config.deadlineMs - DELIVERY_RESERVE_MS, start + REPAIR_LIMIT_MS);
  let selected = initial, repairAudit = {};
  if (deadlineMs - start >= RETRY_MIN_REMAINING_MS) {
    stats.attempted = true;
    try {
      const repaired = await runTask({
        ...options, envelope: JSON.parse(frozenEnvelope), taskId: randomUUID(), deferCleanup: false,
        config: { ...options.config, deadlineMs, maxAttempts: 1 },
        executeHostTool: undefined, contextEvidence: undefined, trustedResourceUrls: draft.resourceUrls,
        numericRepair: draft,
      });
      repairAudit = repaired.audit;
      stats.after = repaired.audit.numericUnmatchedCount ?? null;
      if (Date.now() < deadlineMs && stats.after !== null && stats.after < before
        && (repairAudit.numericExecutionCommands > 0 || repairAudit.numericExecutionFiles > 0)
        && preservesFirstDraft(draft, repaired.privateNumericRepairContext)) selected = repaired;
    } catch (error) {
      repairAudit = error.resultAgentAudit || {};
    } finally {
      stats.durationMs = Date.now() - start;
    }
  }
  const combined = combineAudit(initial.audit, repairAudit, false);
  selected.audit = { ...initial.audit, ...combined, ...safeQuantitativeAudit(selected.audit), numericRepair: stats,
    numericDrafts: safeNumericDrafts([...(initial.audit.numericDrafts || []), ...(repairAudit.numericDrafts || [])]) };
  return selected;
}

/** Reuse the same source and deadline for at most two fresh local attempts.
 * Delivery remains outside this runner; possible external writes forbid replay. */
export function createQuantitativeTaskRunner({ runTask, recoverTask, taskOptions, checkTime, combineAudit }) {
  const frozenEnvelope = JSON.stringify(taskOptions.envelope);
  let retries = 0;
  return async extra => {
    const options = { ...taskOptions, ...extra };
    let accumulated = {}, repair = false;
    const attempts = [];
    const record = (audit, status, errorCode) => {
      attempts.push({ status, ...(errorCode ? { errorCode } : {}), audit });
      accumulated = combineAudit(accumulated, audit, repair);
      return { ...accumulated, resultAttempts: [...attempts] };
    };
    for (;;) {
      try {
        const result = await runTask({ ...options, envelope: JSON.parse(frozenEnvelope) });
        result.audit = record(result.audit || {}, 'succeeded');
        return await tryNumericRepair(result, options, runTask, combineAudit, frozenEnvelope);
      } catch (error) {
        let audit = error.resultAgentAudit || {};
        if (options.numericVerification) {
          error.resultAgentAudit = { ...audit, numericStatus: audit.numericStatus || 'failed' };
          if (!audit.numericDrafts?.length) {
            const code = ({result_agent_model_request_failed:'model_request_failed', result_agent_model_request_timeout:'model_request_timeout',
              result_agent_http_401:'authentication_failed', result_agent_http_403:'authentication_failed',
              result_agent_timeout:'overall_timeout', result_agent_cli_stopped:'cancelled', result_agent_parent_disconnected:'parent_disconnected',
              result_agent_claude_inference_failed:'inference_failed', result_agent_cli_turn_failed:'inference_failed',
              result_agent_numeric_verifier_failed:'verifier_failed'})[error.message] || 'output_rejected';
            error.resultAgentAudit.numericDrafts = [{ stage: 'initial', format: 'unavailable', status: 'failed', reasons: [{ kind: 'model', code }] }];
          }
          audit = error.resultAgentAudit;
        }
        const errorCode = /^result_agent_[a-z0-9_]{1,80}$/.test(error.message || '') ? error.message : 'result_agent_failed';
        error.resultAgentAudit = record(audit, 'failed', errorCode);
        if (retryableFailures.has(error.message) && !audit.hostToolEffectsPossible && retries < 2
          && options.config.deadlineMs - Date.now() >= RETRY_MIN_REMAINING_MS) {
          try { checkTime(); }
          catch (stopped) { stopped.resultAgentAudit = error.resultAgentAudit; throw stopped; }
          retries++; repair = true;
          continue;
        }
        // Preserve the existing program-only transport fallback. It does not
        // start another model, query, external write or delivery attempt.
        if (!options.numericVerification || !recoverTask || !modelFailures.has(error.message) || audit.hostToolEffectsPossible) throw error;
        try {
          checkTime();
          const result = await recoverTask({ ...options, envelope: JSON.parse(frozenEnvelope), taskId: randomUUID() });
          result.audit = combineAudit(error.resultAgentAudit, result.audit, false);
          result.audit.numericModelFailure = error.message;
          return result;
        } catch (failed) {
          failed.resultAgentAudit = combineAudit(error.resultAgentAudit, failed.resultAgentAudit || {}, false);
          throw failed;
        }
      }
    }
  };
}
