export function historyTimeframe(rules) {
  let days = 30;
  for (const policy of rules.policies.filter(item => item.enabled && !item.paused)) {
    const effective = {...rules.defaults, ...policy.overrides};
    for (const [enabled, value] of [[effective.decrease_enabled, effective.idle_days],
      [effective.increase_enabled, effective.increase_window_days]]) {
      if (enabled === true && Number.isSafeInteger(value) && value > 0) days = Math.max(days, Math.min(90, value));
    }
  }
  return days <= 30 ? '30d' : days <= 60 ? '60d' : '90d';
}

// Return a fixed classification on the failing tick only. Keep the durable
// ledger compatible and never forward provider text, SQL, addresses or cursors.
export function historyFailure(operation, error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  let code = 'unclassified';
  if (error?.code === 'STORAGE_CAPACITY_PAUSED') code = 'admission_paused';
  else if (message === 'Private storage is full. Saved data and progress are retained. Storage maintenance is needed before updating.'
    || /database or disk is full/i.test(message)) code = 'database_full';
  else if (message === 'Conflicting normalized record payload') code = 'payload_conflict';
  else if (['Invalid shared source row','Shared source block digest differs','Shared source block changed',
    'SHARED_SOURCE_LAYOUT_CHANGED','SHARED_SOURCE_READER_NOT_READY'].includes(message)) code = 'source_integrity';
  else if (message === 'Another request updated the saved state. Refresh and try again.') code = 'write_conflict';
  else if (error?.code === 'BACKGROUND_HISTORY_INVALID') code = 'invalid_result';
  else if (error?.code === 'BACKGROUND_HISTORY_CHANGED') code = 'job_changed';
  else if (error?.code === 'BACKGROUND_LEDGER_FULL' || error?.code === 'BACKGROUND_LEDGER_DISK') code = 'ledger_full';
  else if (error?.code === 'BACKGROUND_LEDGER_CAPACITY') code = 'ledger_admission';
  return {operation,code};
}


export function ledgerFailure(error) {
  if (error?.code === 'STORAGE_CAPACITY_PAUSED') return 'BACKGROUND_LEDGER_CAPACITY';
  if (error?.message === 'Private storage is full. Saved data and progress are retained. Storage maintenance is needed before updating.')
    return 'BACKGROUND_LEDGER_FULL';
  if (/database or disk is full/i.test(error?.message ?? '')) return 'BACKGROUND_LEDGER_DISK';
  return null;
}

export async function historyReply({claim, operation, result, at = null, saveHistory, now, reply}) {
  const row = await saveHistory(claim, result);
  const time = at ?? await now();
  const response = reply(row, time, at !== null && row.run.next_action_at > time ? 'waiting' : null, row.run.next_action_at || null);
  if (result.job.state === 'failed') {
    // The job's public reason may be a display label. Use only a fixed
    // category here, even when its text came from an upstream response.
    response.history_failure = {operation,code:'job_failed'};
  }
  return response;
}

export async function giftReply({claim, result, at, saveGift, now, reply, giftTrace}) {
  const row = await saveGift(claim, result);
  const response = reply(row, at ?? await now(), at !== null && row.run.next_action_at > at ? 'waiting' : null, row.run.next_action_at || null);
  if (result.run.state === 'failed') response.gift_failure = {...giftFailure(giftTrace, null), code:'job_failed'};
  return response;
}

export const giftFields = {
  operation: ['start','status','step','resume'],
  stage: ['unknown','website','ton_start','before','accounts','after'],
  phase: ['entry','reserve','request','decode','observations','append','readback','checkpoint'],
  provider: ['none','ok','request_timeout','response_too_large','network_error','invalid_response','http_error','transient_http','unexpected_redirect','invalid_retry_after','provider_wait','unsupported_response','login_expired','website_unavailable','other'],
  code: ['admission_paused','database_full','payload_conflict','source_integrity','write_conflict','invalid_result','ledger_full','ledger_admission','size_limit','job_failed','unclassified'],
};

// Request-local only. Never copy provider bodies, wallet data or exception text into the ledger or logs.
export function giftFailure(trace, error) {
  let {code} = historyFailure(trace.operation, error);
  if (error?.code === 'BACKGROUND_GIFT_INVALID') code = 'invalid_result';
  else if (error?.message === 'Another request updated saved state. Reload the saved refresh status.') code = 'write_conflict';
  else if (error?.code === 'SQLITE_TOOBIG' || /string or blob too big/i.test(error?.message ?? '')) code = 'size_limit';
  else if (error?.code === 'SQLITE_FULL') code = 'database_full';
  return {
    operation: giftFields.operation.includes(trace.operation) ? trace.operation : 'status',
    stage: giftFields.stage.includes(trace.stage) ? trace.stage : 'unknown',
    phase: giftFields.phase.includes(trace.phase) ? trace.phase : 'entry',
    provider: giftFields.provider.includes(trace.provider) ? trace.provider : 'other',
    code: giftFields.code.includes(code) ? code : 'unclassified',
  };
}

export async function retryStorage({claim,error,giftTrace,runner_id,now,update,reply,continuation,cycleDeadline,markPending,BACKGROUND_MONITORING_LIMITS}) {
  // Distinguish an initial grant denial from a rejected tokenless write.
  // Only these operations initialize state before any provider dispatch.
  // Rule entry may wait, but a failed evaluation or result commit cannot.
  const stage=error.storage_retry_stage;
  const safe=stage==='rule_claim'?claim.intent==='evaluate':
    stage==='source'?['gift_start','gift_resume','history_start','history_resume'].includes(claim.intent)
      ||claim.intent==='gift_step'&&giftTrace?.stage==='ton_start'&&giftTrace.phase==='append'&&giftTrace.provider==='none':
    stage===undefined&&claim.intent!=='evaluate';
  if (claim.intent && safe) {
    const at = await now(), retryAt = Math.max(at + 1000, error.storage_retry_at);
    if (retryAt <= at + 300000 && retryAt < (continuation(claim) ? cycleDeadline(claim) : claim.deadline)) {
      const row = await update(claim, (ledger, time) => {
        const run = ledger.run;
        if (run.intent !== claim.intent) throw Object.assign(Error('Lost storage retry lease'),{code:'BACKGROUND_LEASE_LOST'});
        // Reverse only the speculative intent count, never a provider
        // attempt. Keep the saved source cursor and cycle identity.
        if (run.intent === 'history_step') run.history_steps--;
        if (run.intent === 'history_resume') run.history_resumes--;
        if (run.intent === 'gift_resume') run.gift_resumes--;
        run.intent = null; run.lease = null; run.next_action_at = retryAt;
        if (continuation(run) && retryAt + BACKGROUND_MONITORING_LIMITS.continuation_request_reserve_ms > run.deadline)
          markPending(ledger,time,runner_id);
      });
      return reply(row,await now(),row.state === 'running' ? 'waiting' : null,retryAt);
    }
  }
}
