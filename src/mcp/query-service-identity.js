export function trustedQueryPlanContext() {
  const session = process.env.BOTMUX_SESSION_ID?.trim();
  if (session) return { id: session, source: 'session' };
  const execution = process.env.BOTMUX_EXECUTION_ID?.trim();
  return execution ? { id: execution, source: 'execution' } : undefined;
}

export function queryCallerFields(caller, executionId) {
  return {
    request_user_union_id: caller.requestUserUnionId,
    ...(caller.requestUserOpenId ? { request_user_open_id: caller.requestUserOpenId } : {}),
    ...(caller.requestLarkAppId ? { request_lark_app_id: caller.requestLarkAppId } : {}),
    caller_source: caller.callerSource ?? null,
    caller_sender_type: caller.senderType ?? 'unknown_legacy',
    // The downstream field carries the real session or the trusted execution
    // identifier for a host-owned sessionless validate/run pair.
    caller_session_id: executionId,
    caller_task_id: caller.taskId ?? null,
    caller_turn_id: caller.turnId ?? null,
    caller_captured_at: caller.capturedAt ?? null,
  };
}
