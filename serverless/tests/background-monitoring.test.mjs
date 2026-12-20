import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {createBackgroundMonitoringWorker, projectBackgroundMonitoring, BackgroundMonitoringError, BACKGROUND_MONITORING_LIMITS as LIMITS} from '../worker/monitoring.js';
import {createCloudEngine} from '../tgcloud/lib/cloud-engine.js';
import {streamedBody} from './fixtures/http-response.mjs';
import {runBackgroundMonitoring,MonitoringAdminError,RUNNER_LIMITS} from '../tools/run-background-monitoring.mjs';

const START = Date.parse('2026-10-14T12:00:00Z'), RUNNER = 'a'.repeat(64), OTHER = 'b'.repeat(64);
const address = n => `0:${n.toString(16).padStart(64, '0')}`, copy = value => structuredClone(value);
for(const [stage,engine,action] of [['gift_start','gifts','start'],['history_start','history','start'],
  ['history_poll','history','step'],['analytics','analytics','refresh']]){
  test('a denied grant before '+stage+' resumes the same operation once',async()=>{
    const f=fixture({continuations:true});
    f.dependencies.analytics={version:1,refresh:async()=>({state:'saved',period_days:30,captured_at:new Date(f.at()).toISOString()})};
    if(stage!=='gift_start')await f.until(stage);
    const delay=stage==='history_poll'?60000:300000;
    const service=f.dependencies[engine],original=service[action],until=f.at()+delay;
    let attempts=0,dispatches=0;
    service[action]=async(...args)=>{
      if(++attempts===1)throw Object.assign(Error('contention'),{code:'STORAGE_CAPACITY_PAUSED',storage_retry_at:until});
      dispatches++;return original(...args);
    };
    const before=f.state().background_monitoring?.run;
    const wait=await f.tick(),run=f.state().background_monitoring.run;
    assert.equal(wait.state,'waiting');assert.equal(Date.parse(wait.retry_at),until);
    assert.equal(run.intent,null);assert.equal(run.lease,null);assert.equal(run.stage,stage);
    assert.equal(run.history_steps,before?.history_steps??0);
    f.advance(delay-1);assert.equal((await f.tick()).state,'waiting');assert.equal(attempts,1);
    f.advance(1);const retry=await f.tick(OTHER);
    assert.equal(retry.state,'running');assert.equal(dispatches,1);
    assert.equal(f.state().background_monitoring.run.id,run.id);
  });
}
for(const [stage,engine,action,origin] of [['gift_start','gifts','start','source'],['gift_poll','gifts','step','source'],
  ['history_start','history','start','source'],['history_poll','history','resume','source'],['evaluate','rules','evaluate','rule_claim']]){
  test('tokenless contention before '+engine+'.'+action+' waits for the grant and resumes the same operation',async()=>{
    const f=fixture({continuations:true});
    if(stage!=='gift_start')await f.until(stage);
    if(action==='resume')f.mutate(s=>{s.job.state='partial';s.job.reason='duration_limit';});
    const service=f.dependencies[engine],original=service[action],until=f.at()+30000;
    let attempts=0,dispatches=0;
    service[action]=async(...args)=>{
      if(action==='step')Object.assign(args[2],{stage:'ton_start',phase:'append'});
      if(++attempts===1)throw Object.assign(Error('contention'),{code:'STORAGE_CAPACITY_PAUSED',storage_retry_at:until,storage_retry_stage:origin});
      dispatches++;return original(...args);
    };
    const before=f.state().background_monitoring?.run;
    const wait=await f.tick(),run=f.state().background_monitoring.run;
    assert.equal(wait.state,'waiting');assert.equal(Date.parse(wait.retry_at),until);
    assert.equal(run.intent,null);assert.equal(run.lease,null);assert.equal(run.stage,stage);
    assert.equal(run.history_resumes,before?.history_resumes??0);
    f.advance(29999);assert.equal((await f.tick()).state,'waiting');assert.equal(attempts,1);
    f.advance(1);const retry=await f.tick(OTHER);
    assert.equal(retry.state,stage==='evaluate'?'complete':'running');assert.equal(dispatches,1);
    assert.equal(f.state().background_monitoring.run.id,run.id);
  });
}
test('denied source persistence after a dispatch or unclassified rule failure cannot authorize replay',async()=>{
  for(const [stage,engine,action,origin] of [['gift_poll','gifts','step','source'],['history_poll','history','step','source'],
    ['evaluate','rules','evaluate',undefined],['evaluate','rules','evaluate','source']]){
    const f=fixture({continuations:true});await f.until(stage);
    f.dependencies[engine][action]=async(...args)=>{
      if(engine==='gifts')Object.assign(args[2],{stage:'ton_start',phase:'append',provider:'ok'});
      throw Object.assign(Error('ambiguous'),{code:'STORAGE_CAPACITY_PAUSED',storage_retry_at:f.at()+30000,storage_retry_stage:origin});
    };
    assert.equal((await f.tick()).state,'failed',stage);
    assert.equal(f.state().background_monitoring.reason,'request_failed');
  }
});
test('phase-aware reservation reduces scheduled handoffs without skipping history or analytics',async t=>{
 const replay=async enabled=>{
  const f=fixture({continuations:true});let analytics=0,invocations=0;
  const step=f.dependencies.history.step;
  f.dependencies.history.step=async(...args)=>{f.advance(12000);const result=await step(...args),state=f.state().job.pages<78?'running':'complete';f.mutate(s=>{s.job.state=state;});result.job.state=state;return result;};
  f.dependencies.analytics={version:1,refresh:async()=>{analytics++;f.advance(2000);return {state:'saved',period_days:30,captured_at:new Date(f.at()).toISOString()};}};
  const runtime=['MONITORING_VERSION=1','SCOPED_HISTORY_VERSION=1','PERSONAL_ANALYTICS_VERSION=1','DASHBOARD_PREWARM_VERSION=1','DASHBOARD_CONFIRMATION_VERSION=1','DASHBOARD_PREPARATION_VERSION=2','DASHBOARD_CONTINUATION_VERSION=1','DASHBOARD_OWNED_STAGE_VERSION=1','DASHBOARD_OWNED_CONTINUATION_VERSION=1',...(enabled?['COMPLETION_HANDOFF_VERSION=1']:[])].map(v=>'export const PRIVATE_BACKGROUND_'+v+';').join('\n')+'\nexport function createPrivateBackgroundMonitoringAccess() {}';
  const api={getFiles:async()=>({canonical_modules:{'lib/private-config':'export const ownerTelegramId=42;','lib/runtime':runtime}}),
   runFunction:async(_sources,input)=>{if(input.prewarm_stage)return {result:{state:'pending'}};if(input.prewarm_confirm_only)return {result:{state:'prepared'}};const worker=createBackgroundMonitoringWorker(f.dependencies);return {result:await worker[input.status_only?'status':'tick'](input)};}};
  let outcome;
  for(;invocations<12;){const began=f.at(),runner=(++invocations).toString(16).padStart(64,'0');outcome=await runBackgroundMonitoring({api,enabled:true,random:()=>runner,now:f.at,monotonic:()=>f.at()-began,sleep:async ms=>f.advance(ms)});
   if(outcome.state==='complete')break;assert.equal(outcome.continuation_pending,true,JSON.stringify({enabled,invocations,outcome,run:f.state().background_monitoring.run,reason:f.state().background_monitoring.reason}));const wake=START+Math.ceil((f.at()-START)/900000)*900000;f.advance(Math.max(wake,f.state().background_monitoring.run.continuation.resume_at)-f.at());}
  assert.equal(outcome.state,'complete');return {invocations,elapsed_ms:f.at()-START,pages:f.state().job.pages,analytics,evaluations:f.calls.filter(v=>v==='rules.evaluate').length};
 };
 const baseline=await replay(false),candidate=await replay(true);assert.equal(candidate.pages,78);assert.equal(candidate.pages,baseline.pages);assert.equal(candidate.analytics,1);assert.equal(candidate.evaluations,1);
 if(RUNNER_LIMITS.prewarm_owned_requests===8){assert.ok(candidate.invocations<baseline.invocations);assert.ok(candidate.elapsed_ms<baseline.elapsed_ms);}
 t.diagnostic(JSON.stringify({modeled_continuation_replay:{baseline,candidate}}));
});
test('completion handoff saves history and analytics once, then defers evaluation to a fresh scheduled runner',async()=>{
 const f=fixture({continuations:true});let captures=0;
 f.dependencies.analytics={version:1,refresh:async()=>{captures++;return {state:'saved',period_days:30,captured_at:new Date(f.at()).toISOString()};}};
 await f.until('analytics');await createBackgroundMonitoringWorker(f.dependencies).tick({runner_id:RUNNER,defer_completion:true});
 assert.equal(captures,1);assert.equal(f.state().background_monitoring.run.stage,'evaluate');
 const cycle=f.state().background_monitoring.run.id,job=copy(f.state().job);
 const result=await createBackgroundMonitoringWorker(f.dependencies).tick({runner_id:RUNNER,defer_completion:true});
 assert.equal(result.continuation_pending,true);assert.ok(!f.calls.includes('rules.evaluate'));assert.deepEqual(f.state().job,job);
 f.advance(LIMITS.continuation_retry_ms+1);
 const finished=await createBackgroundMonitoringWorker(f.dependencies).tick({runner_id:OTHER});
 assert.equal(finished.state,'complete');assert.equal(f.state().background_monitoring.run.id,cycle);
 assert.equal(f.calls.filter(x=>x==='rules.evaluate').length,1);assert.equal(captures,1);assert.deepEqual(f.state().job,job);
});
function deferred() {let resolve; const promise = new Promise(done => {resolve = done;}); return {promise, resolve};}
function fixture({continuations = false} = {}) {
  let at = START, revision = 0, state = {job: null, unrelated: {retained: true}}, nextGift = 1, nextJob = 1;
  let scope = {wallet: address(1), wallet_revision: 0, credential_version: 1, session_generation: 1};
  const policy = {wallet: address(1), paused: false, policies: [2, 3].map(n => ({nft_address: address(n), enabled: true, paused: false})), proposals: []};
  const calls = [], inputs = [], events = [];
  const repository = {
    async read() {return {revision, state: copy(state)};},
    async append(expected, event, walletFence = null) {
      if (expected !== revision || walletFence !== null && walletFence !== scope.wallet_revision) return false;
      const next = copy(event.state);
      // Existing cases also protect compatibility with pre-continuation durable
      // checkpoints. New continuation cases explicitly keep the current shape.
      if (!continuations && next.background_monitoring?.run.id !== state.background_monitoring?.run.id)
        delete next.background_monitoring.run.continuation;
      state = next; events.push(copy(event)); revision++; return true;
    },
  };
  const contextCheck = context => {
    assert.equal(context.run_id, state.background_monitoring.run.id);
    assert.equal(context.lease.token, state.background_monitoring.run.lease.token);
    assert.ok(context.lease.until > at);
  };
  const giftProjection = session => ({run: state.gift_refresh?.run ? {...copy(state.gift_refresh.run), session_id: session} : null, next_allowed_at: 0, server_time: at});
  const jobProjection = () => ({...copy(state.job), progress: {next_allowed_at: state.job?.next_allowed_at ?? 0,
    // This matches getJobs: no live lease sets the hint even during an active
    // invocation. It is deliberately broader than the need to call Resume.
    requires_resume: state.job?.requires_resume ?? (['running', 'queued'].includes(state.job?.state) && (state.job.lease_until ?? 0) <= at)}});
  const dependencies = {repository, clock: async () => at, captureScope: async () => copy(scope),
    assertScope: async old => {if (JSON.stringify(old) !== JSON.stringify(scope)) throw Object.assign(new Error('changed'), {code: 'BACKGROUND_SCOPE_CHANGED'});},
    rules: {
      async status() {calls.push('rules.status'); return copy(policy);},
      async evaluate(context) {contextCheck(context); calls.push('rules.evaluate'); return copy(policy);},
    },
    gifts: {
      async status(input, context) {contextCheck(context); calls.push('gifts.status'); return giftProjection(input.session_id);},
      async start(input, context) {
        contextCheck(context); calls.push('gifts.start'); inputs.push(copy(input));
        state.gift_refresh = {run: {id: nextGift++, wallet: scope.wallet, session_id: input.session_id, state: 'running', checked: 0, total: 2, deadline: at + 120000}};
        revision++; return giftProjection(input.session_id);
      },
      async step(input, context) {
        contextCheck(context); calls.push('gifts.step'); inputs.push(copy(input));
        const run = state.gift_refresh.run; assert.equal(input.run_id, run.id); run.checked++;
        if (run.checked === run.total) run.state = 'complete'; revision++; return giftProjection(input.session_id);
      },
    },
    history: {
      async status(context) {contextCheck(context); calls.push('history.status'); return {jobs: state.job ? [jobProjection()] : []};},
      async start(input, context) {
        contextCheck(context); calls.push('history.start'); inputs.push(copy(input));
        state.job = {id: nextJob++, kind: 'rental_prices', state: 'running', reason: null, created_at: new Date(at).toISOString(),
          collection_window: {timeframe: input.timeframe},background_history:{version:1,targets:[...state.background_monitoring.run.targets].sort()},
          lease_until: 0, invocation_deadline: at + 300000, pages: 0}; revision++; return {job: jobProjection()};
      },
      async step(input, context) {
        contextCheck(context); calls.push('history.step'); inputs.push(copy(input));
        assert.equal(input.job_id, state.job.id); state.job.pages++;
        if (state.job.pages === 2) state.job.state = 'complete'; revision++; return {job: jobProjection()};
      },
      async resume(input, context) {
        contextCheck(context); calls.push('history.resume'); inputs.push(copy(input)); assert.equal(input.job_id, state.job.id);
        state.job.state = 'running'; state.job.reason = null; state.job.requires_resume = false; state.job.invocation_deadline = at + 300000;
        revision++; return {job: jobProjection()};
      },
    },
  };
  const f = {dependencies, policy, calls, inputs, events, repository,
    state: () => copy(state), at: () => at, scope: () => copy(scope), revision: () => revision,
    mutate(fn) {fn(state); revision++;},
    changeScope(change) {Object.assign(scope, change);},
    advance(ms = 1000) {at += ms;},
    tick: (runner_id = RUNNER) => createBackgroundMonitoringWorker(dependencies).tick({runner_id}),
    status: () => createBackgroundMonitoringWorker(dependencies).status(),
    async until(stage) {
      for (let n = 0; n < 30; n++) {
        const row = state.background_monitoring;
        if (row?.run.stage === stage) return;
        const result = await f.tick(); assert.equal(result.state, 'running', JSON.stringify(result)); f.advance();
      }
      assert.fail(`did not reach ${stage}`);
    },
    async complete() {
      for (let n = 0; n < 40; n++) {
        const before = calls.filter(c => c === 'gifts.step' || c === 'history.step').length;
        const result = await f.tick();
        assert.ok(calls.filter(c => c === 'gifts.step' || c === 'history.step').length - before <= 1);
        if (!['running', 'waiting', 'busy'].includes(result.state)) return result;
        f.advance();
      }
      assert.fail('did not finish');
    },
  };
  return f;
}

test('background worker refreshes gifts, then bounded history, then evaluates and preserves unrelated saved data', async () => {
  const f = fixture(), result = await f.complete();
  assert.equal(result.state, 'complete'); assert.equal(result.checked, 2); assert.equal(result.total, 2);
  assert.equal(result.proposals, 0); assert.equal(f.calls.filter(c => c === 'rules.evaluate').length, 1);
  assert.ok(f.calls.lastIndexOf('gifts.step') < f.calls.indexOf('history.start'));
  assert.ok(f.calls.lastIndexOf('history.step') < f.calls.indexOf('rules.evaluate'));
  assert.deepEqual(f.inputs.find(input => input.kind), {kind: 'rental_prices', timeframe: '30d', force_refresh: true});
  assert.deepEqual(f.state().unrelated, {retained: true});
  assert.equal(result.background_monitoring.cadence_hours, 6);
  assert.equal(result.background_monitoring.last_success_at, result.background_monitoring.last_finished_at);
  assert.equal(result.background_monitoring.next_check_at, '2026-10-14T18:00:00.000Z');
  assert.ok(f.events.every(event => event.records.length === 0 && event.raw_body === null));
});

test('ledger failures expose only the storage class and never retry an uncertain append', async () => {
  for (const [failure,code] of [
    [Object.assign(Error('private'),{code:'STORAGE_CAPACITY_PAUSED'}),'BACKGROUND_LEDGER_CAPACITY'],
    [Error('Private storage is full. Saved data and progress are retained. Storage maintenance is needed before updating.'),'BACKGROUND_LEDGER_FULL'],
    [Error('database or disk is full: private'),'BACKGROUND_LEDGER_DISK'],
  ]) {
    const f=fixture();let calls=0;
    f.repository.append=async()=>{calls++;throw failure;};
    await assert.rejects(f.tick(),e=>e.code===code&&e.message===code);
    assert.equal(calls,1);
  }
});

test('a deferred rule catch-up preserves the ordinary cadence and requires a fresh gift cycle',async()=>{
  const f=fixture({continuations:true});await f.until('evaluate');
  const first=f.state().background_monitoring,original=f.dependencies.rules.evaluate;
  f.dependencies.rules.evaluate=async context=>({wallet:context.scope.wallet,rule_evaluation_deferred:true});
  const reply=await f.tick();
  assert.equal(reply.state,'partial');assert.equal(reply.runner_acknowledged,true);
  const end=f.state().background_monitoring;
  assert.equal(end.reason,'rule_refresh_required');assert.equal(end.run.stage,'done');
  assert.equal(end.run.lease,null);assert.equal(end.run.intent,null);
  assert.equal(end.last_success_at,first.last_success_at);assert.equal(end.next_check_at,first.next_check_at);
  assert.equal((await f.status()).state,'partial');
  f.dependencies.rules.evaluate=original;
  f.advance(Date.parse(end.next_check_at)-f.at()-1);
  await f.tick();assert.equal(f.state().background_monitoring.run.id,first.run.id);
  f.advance(1);await f.until('evaluate');
  assert.notEqual(f.state().background_monitoring.run.id,first.run.id);
  assert.equal(f.calls.filter(v=>v==='gifts.start').length,2);
  assert.equal((await f.tick()).state,'complete');
});

test('deferred evaluation cannot also report proposals or claim a different wallet',async()=>{
  for(const extra of [{wallet:address(45)},{proposals:[]},{rule_evaluation_pending:true}]){
    const f=fixture();await f.until('evaluate');
    f.dependencies.rules.evaluate=async context=>({wallet:context.scope.wallet,rule_evaluation_deferred:true,...extra});
    assert.equal((await f.tick()).state,'failed');
    assert.equal(f.state().background_monitoring.last_success_at,null);
  }
});

test('only a confirmed same-cycle commit may finish after a rule pauses its own target',async()=>{
  for(const committed of [false,true]){
    const f=fixture({continuations:true});await f.until('evaluate');
    const run=f.state().background_monitoring.run;
    f.policy.policies[0].paused=true;
    let checks=0;
    f.dependencies.rules.committed=async(ctx,targets)=>{
      assert.equal(ctx.run_id,run.id);assert.deepEqual(targets,run.targets);checks++;
      return committed;
    };
    const result=await f.tick();
    assert.equal(result.state,committed?'complete':'paused');
    assert.equal(checks,committed?2:1);
    assert.deepEqual(f.state().background_monitoring.run.targets,run.targets);
    assert.equal(f.calls.filter(v=>v==='rules.evaluate').length,Number(committed));
  }
});

test('pending rule evidence releases the claim and resumes the same cycle without repeating history',async()=>{
  const f=fixture();await f.until('evaluate');
  const run=f.state().background_monitoring.run.id,original=f.dependencies.rules.evaluate;
  f.dependencies.rules.evaluate=async context=>({wallet:context.scope.wallet,rule_evaluation_pending:true});
  const started=f.at(),reply=await f.tick();
  assert.equal(reply.state,'running');
  assert.equal(Date.parse(reply.retry_at),started+10000);
  const pending=f.state().background_monitoring;assert.equal(pending.run.id,run);assert.equal(pending.run.stage,'evaluate');
  assert.equal(pending.run.lease,null);assert.equal(pending.run.intent,null);assert.equal(pending.last_success_at,null);
  const calls=f.calls.filter(value=>value.startsWith('history.')).length;
  f.dependencies.rules.evaluate=original;
  f.advance(9999);assert.equal((await f.tick()).state,'waiting');
  f.advance(1);assert.equal((await f.tick()).state,'complete');
  assert.equal(f.calls.filter(value=>value.startsWith('history.')).length,calls);
});

test('cloud analytics refresh is a separate guarded stage before evaluation and cache preparation', async () => {
  const f = fixture(); let calls = 0;
  f.dependencies.analytics = {version: 1, refresh: async context => {
    calls++; f.calls.push('analytics.refresh');
    const run = f.state().background_monitoring.run;
    assert.equal(run.stage, 'analytics'); assert.equal(run.intent, 'analytics_refresh');
    assert.equal(context.lease.token, run.lease.token); assert.equal(context.run_id, run.id);
    return {state: 'saved', period_days: 30, captured_at: new Date(f.at()).toISOString(), cookie: 'private', raw_html: 'private'};
  }};
  f.dependencies.dashboard = {version: 1, prewarm: async () => {
    assert.equal(f.state().background_monitoring.run.personal_analytics.state, 'saved'); return {prepared: true};
  }};
  const result = await f.complete();
  assert.equal(result.state, 'complete'); assert.equal(calls, 1);
  assert.ok(f.calls.lastIndexOf('history.step') < f.calls.indexOf('analytics.refresh'));
  assert.ok(f.calls.indexOf('analytics.refresh') < f.calls.indexOf('rules.evaluate'));
  assert.deepEqual(result.personal_analytics, f.state().background_monitoring.run.personal_analytics);
  assert.deepEqual(result.background_monitoring.personal_analytics, result.personal_analytics);
  assert.deepEqual(Object.keys(result.personal_analytics), ['state', 'period_days', 'captured_at']);
  assert.equal(JSON.stringify(result).includes('private'), false);
  const before = f.revision(); await f.tick(); assert.equal(calls, 1); assert.equal(f.revision(), before);
  assert.deepEqual(await createBackgroundMonitoringWorker(f.dependencies).prewarm({runner_id: RUNNER}), {state: 'prepared'});
});

test('analytics availability and malformed provider outcomes are reported without failing independent price checks', async () => {
  for (const outcome of [new Error('secret error'), {state: 'unavailable', reason: 'no_login', period_days: 365},
    {state: 'busy', reason: 'website_busy', period_days: 30}, {state: 'limited', reason: 'cooldown', period_days: 30,
      retry_at: new Date(START + 600000).toISOString()}, {state: 'saved', period_days: 30}, {state: 'unavailable', reason: 'private error'}]) {
    const f = fixture();
    f.dependencies.analytics = {version: 1, refresh: async () => {if (outcome instanceof Error) throw outcome; return outcome;}};
    const result = await f.complete(); assert.equal(result.state, 'complete');
    assert.equal(f.calls.filter(call => call === 'rules.evaluate').length, 1);
    assert.deepEqual(result.personal_analytics, outcome instanceof Error || ['saved'].includes(outcome.state)
      || outcome.reason === 'private error' ? {state: 'unavailable', reason: 'refresh_failed'} : outcome);
  }
});

test('analytics preserves rule evaluation time instead of starting a provider refresh near the deadline', async () => {
  const f = fixture(); let calls = 0;
  f.dependencies.analytics = {version: 1, refresh: async () => {calls++; throw Error('must not request');}};
  await f.until('analytics');
  f.advance(f.state().background_monitoring.run.deadline - f.at()
    - LIMITS.analytics_refresh_ms - LIMITS.analytics_evaluation_reserve_ms + 1);
  const skipped = await f.tick(); assert.equal(skipped.state, 'complete'); assert.equal(calls, 0);
  assert.deepEqual(skipped.personal_analytics, {state: 'unavailable', reason: 'run_budget'});
  assert.equal(f.calls.filter(call => call === 'rules.evaluate').length, 1);
});

test('runner budget skip evaluates analytics and legacy checkpoints in the same guarded invocation',async()=>{
  for(const stage of ['analytics','evaluate']) {
    const f=fixture();let analyticsCalls=0;
    if(stage==='analytics')f.dependencies.analytics={version:1,refresh:async()=>{analyticsCalls++;throw Error('must not request');}};
    await f.until(stage);
    f.dependencies.analytics={version:1,refresh:async()=>{analyticsCalls++;throw Error('must not request');}};
    const before=f.calls.filter(call=>/^(gifts|history)\./.test(call));
    const result=await createBackgroundMonitoringWorker(f.dependencies).tick({runner_id:RUNNER,skip_analytics:true});
    assert.equal(result.state,'complete',stage);assert.equal(analyticsCalls,0);
    assert.deepEqual(result.personal_analytics,{state:'unavailable',reason:'run_budget'});
    assert.equal(f.calls.filter(call=>call==='rules.evaluate').length,1);
    assert.deepEqual(f.calls.filter(call=>/^(gifts|history)\./.test(call)),before);
    assert.equal(f.state().background_monitoring.last_success_at,new Date(f.at()).toISOString());
  }
});

test('analytics rechecks the server reserve after slow authorization and claim persistence',async()=>{
  const f=fixture();let analyticsCalls=0,delayed=false;
  f.dependencies.analytics={version:1,refresh:async()=>{analyticsCalls++;throw Error('must not request');}};
  await f.until('analytics');
  f.advance(f.state().background_monitoring.run.deadline-f.at()
    -LIMITS.analytics_refresh_ms-LIMITS.analytics_evaluation_reserve_ms);
  const status=f.dependencies.rules.status;
  f.dependencies.rules.status=async()=>{
    if(!delayed&&f.state().background_monitoring.run.intent==='analytics_refresh') {
      delayed=true;f.advance(1000);
    }
    return status();
  };
  const result=await f.tick();
  assert.equal(delayed,true);assert.equal(result.state,'complete');assert.equal(analyticsCalls,0);
  assert.deepEqual(result.personal_analytics,{state:'unavailable',reason:'run_budget'});
  assert.equal(f.calls.filter(call=>call==='rules.evaluate').length,1);
});

test('an old evaluation checkpoint with insufficient server time never needs an extra transition tick',async()=>{
  const f=fixture();await f.until('evaluate');let analyticsCalls=0;
  f.dependencies.analytics={version:1,refresh:async()=>{analyticsCalls++;throw Error('must not request');}};
  f.advance(f.state().background_monitoring.run.deadline-f.at()
    -LIMITS.analytics_refresh_ms-LIMITS.analytics_evaluation_reserve_ms+1);
  const result=await f.tick();
  assert.equal(result.state,'complete');assert.equal(analyticsCalls,0);
  assert.deepEqual(result.personal_analytics,{state:'unavailable',reason:'run_budget'});
  assert.equal(f.calls.filter(call=>call==='rules.evaluate').length,1);
});

test('slow source loading checkpoints analytics for a new runner instead of losing rule evaluation',async()=>{
  const reserve=2*RUNNER_LIMITS.request_ms+RUNNER_LIMITS.prewarm_ms+RUNNER_LIMITS.analytics_handoff_ms;
  for(const remaining of [40000,reserve-1,reserve,400000]) {
    const f=fixture({continuations:true}),inputs=[],output=[];let analyticsCalls=0,arrived=false,sourceDelay=true;
    f.dependencies.analytics={version:1,refresh:async()=>{
      analyticsCalls++;f.advance(LIMITS.analytics_refresh_ms);
      return {state:'saved',period_days:30,captured_at:new Date(f.at()).toISOString()};
    }};
    const evaluate=f.dependencies.rules.evaluate;
    f.dependencies.rules.evaluate=async context=>{f.advance(20000);return evaluate(context);};
    f.dependencies.dashboard={version:1,prewarm:async()=>({prepared:true})};
    const api={getFiles:async()=>{
      if(sourceDelay)f.advance(80000);sourceDelay=false;
      return {canonical_modules:{'lib/private-config':'export const ownerTelegramId=42;','lib/runtime':
        'export const PRIVATE_BACKGROUND_MONITORING_VERSION=1;\nexport const PRIVATE_BACKGROUND_SCOPED_HISTORY_VERSION=1;\nexport const PRIVATE_BACKGROUND_PERSONAL_ANALYTICS_VERSION=1;\nexport const PRIVATE_BACKGROUND_DASHBOARD_PREWARM_VERSION=1;\nexport function createPrivateBackgroundMonitoringAccess() {}'}};
    },runFunction:async(_sources,input,{timeoutMs})=>{
      const at=f.at(),stage=f.state().background_monitoring?.run.stage;
      inputs.push({input:{...input},stage,at});
      const worker=createBackgroundMonitoringWorker(f.dependencies);
      const result=await worker[input.status_only?'status':input.prewarm_only?'prewarm':'tick'](input);
      assert.ok(f.at()-at<=timeoutMs,'Every request completes within the remaining driver allowance.');
      if(!arrived&&f.state().background_monitoring?.run.stage==='analytics') {
        arrived=true;f.advance(START+RUNNER_LIMITS.duration_ms-remaining-f.at());
      }
      return {result};
    }};
    let result=await runBackgroundMonitoring({api,enabled:true,random:()=>RUNNER,emit:value=>output.push(value),
      now:f.at,monotonic:()=>f.at()-START,sleep:async ms=>f.advance(ms)});
    assert.ok(arrived);assert.ok(f.at()<START+RUNNER_LIMITS.duration_ms);
    const frozen=f.state().background_monitoring.run;
    assert.ok(inputs.every(call=>call.input.skip_analytics===undefined));
    if(remaining<400000) {
      assert.equal(result.state,'partial');assert.equal(output.some(row=>row.dashboard_preparation),false);
      assert.equal(f.calls.filter(call=>call==='rules.evaluate').length,0);
      assert.equal(analyticsCalls,remaining>=reserve?1:0);
      if(remaining>=RUNNER_LIMITS.request_ms)assert.equal(result.continuation_pending,true);
      f.advance(Math.max(frozen.deadline+1,frozen.continuation.resume_at)-f.at());
      result=await runBackgroundMonitoring({api,enabled:true,random:()=>OTHER,emit:value=>output.push(value),
        now:f.at,monotonic:()=>f.at()-START,sleep:async ms=>f.advance(ms)});
      assert.equal(f.state().background_monitoring.run.id,frozen.id);
      assert.equal(f.state().background_monitoring.run.history_after_at,frozen.history_after_at);
    }
    assert.equal(result.state,'complete');assert.equal(analyticsCalls,1);
    assert.equal(f.calls.filter(call=>call==='rules.evaluate').length,1);
    assert.equal(result.personal_analytics.state,'saved');
    assert.equal(output.filter(row=>row.dashboard_preparation==='prepared').length,1);
  }
});

test('a runner with only a status request left cannot start optional analytics or mutate the checkpoint',async()=>{
  const f=fixture();let analyticsCalls=0;
  f.dependencies.analytics={version:1,refresh:async()=>{analyticsCalls++;throw Error('must not request');}};
  await f.until('analytics');const inputs=[],before=f.state();
  const result=await runBackgroundMonitoring({enabled:true,random:()=>RUNNER,limits:{steps:1},now:f.at,monotonic:()=>f.at()-START,
    api:{getFiles:async()=>({canonical_modules:{'lib/private-config':'export const ownerTelegramId=42;','lib/runtime':
      'export const PRIVATE_BACKGROUND_MONITORING_VERSION=1;\nexport const PRIVATE_BACKGROUND_SCOPED_HISTORY_VERSION=1;\nexport const PRIVATE_BACKGROUND_PERSONAL_ANALYTICS_VERSION=1;\nexport function createPrivateBackgroundMonitoringAccess() {}'}}),
      runFunction:async(_sources,input)=>{inputs.push(input);return {result:await createBackgroundMonitoringWorker(f.dependencies).status(input)};}},
    sleep:async ms=>f.advance(ms)});
  assert.equal(result.state,'partial');assert.equal(analyticsCalls,0);
  assert.deepEqual(inputs,[{runner_id:RUNNER,status_only:true}]);
  assert.deepEqual(f.state(),before);
  assert.equal(f.calls.filter(call=>call==='rules.evaluate').length,0);
});

test('pre-upgrade evaluation checkpoints refresh analytics once without repeating gift or history work', async () => {
  const f = fixture(); await f.until('evaluate');
  const calls = [...f.calls]; let analyticsCalls = 0;
  f.dependencies.analytics = {version: 1, refresh: async () => {
    analyticsCalls++; return {state: 'fresh', period_days: 365, captured_at: new Date(f.at()).toISOString()};
  }};
  assert.equal((await f.tick()).state, 'running'); assert.equal(f.state().background_monitoring.run.stage, 'analytics');
  assert.equal((await f.complete()).state, 'complete'); assert.equal(analyticsCalls, 1);
  assert.deepEqual(f.calls.filter(call => /^(?:gifts|history)\./.test(call)), calls.filter(call => /^(?:gifts|history)\./.test(call)));
});

test('an interrupted analytics checkpoint safely reuses a saved fresh report after the lease expires', async () => {
  const f = fixture(); let capturedAt = null, providerCalls = 0, refreshCalls = 0;
  f.dependencies.analytics = {version: 1, refresh: async () => {
    refreshCalls++;
    // The runtime's startup guard recognizes this persisted capture before it
    // performs provider work, even when its earlier invocation lost the lease.
    if (capturedAt) return {state: 'fresh', period_days: 30, captured_at: capturedAt};
    providerCalls++; capturedAt = new Date(f.at()).toISOString(); f.advance(LIMITS.lease_ms + 1);
    throw new BackgroundMonitoringError('BACKGROUND_LEASE_LOST');
  }};
  await f.until('analytics'); const first = await f.tick(); assert.equal(first.state, 'running');
  assert.equal(f.state().background_monitoring.run.intent, 'analytics_refresh');
  const result = await f.complete(); assert.equal(result.state, 'complete');
  assert.equal(providerCalls, 1); assert.equal(refreshCalls, 2);
  assert.deepEqual(result.personal_analytics, {state: 'fresh', period_days: 30, captured_at: capturedAt});
});

test('the frozen personal report period accepts only supported periods and preserves legacy ledgers', async () => {
  const f = fixture(); await f.until('evaluate');
  for (const period of [30, 365, undefined]) {
    f.mutate(state => {
      if (period === undefined) delete state.background_monitoring.run.personal_analytics_period_days;
      else state.background_monitoring.run.personal_analytics_period_days = period;
    });
    assert.equal((await f.status()).state, 'running');
  }
  for (const period of [null, 0, 90, 366, '30', {}, []]) {
    f.mutate(state => {state.background_monitoring.run.personal_analytics_period_days = period;});
    await assert.rejects(() => f.status(), /BACKGROUND_STATE_INVALID/);
    await assert.rejects(() => f.tick(), /BACKGROUND_STATE_INVALID/);
  }
});

test('analytics cannot swallow a pause, scope change, changed rules or a replaced lease', async () => {
  for (const mode of ['scope', 'pause', 'rules', 'lease']) {
    const f = fixture();
    f.dependencies.analytics = {version: 1, refresh: async () => {
      if (mode === 'scope') {f.changeScope({credential_version: 2}); throw new BackgroundMonitoringError('BACKGROUND_SCOPE_CHANGED');}
      if (mode === 'pause') {f.policy.paused = true; throw new BackgroundMonitoringError('BACKGROUND_PAUSED');}
      if (mode === 'rules') {f.policy.policies.pop(); throw new BackgroundMonitoringError('BACKGROUND_RULES_CHANGED');}
      f.advance(LIMITS.lease_ms + 1); throw new BackgroundMonitoringError('BACKGROUND_LEASE_LOST');
    }};
    await f.until('analytics'); const result = await f.tick();
    assert.equal(result.state, mode === 'scope' ? 'blocked' : mode === 'lease' ? 'running' : 'paused');
    assert.equal(result.personal_analytics, undefined); assert.equal(f.calls.includes('rules.evaluate'), false);
  }
});

test('dashboard preparation follows a saved completion in a separate provider-free operation', async () => {
  const f = fixture(); let prepared;
  f.dependencies.dashboard = {version: 1, prewarm: async context => {
    assert.equal(f.state().background_monitoring.state, 'complete');
    assert.equal(context.lease, null); assert.equal(context.prewarm_only, true);
    assert.equal(context.deadline, f.at() + LIMITS.dashboard_prepare_ms);
    prepared = context; return {prepared: true, private_dashboard: 'must not be returned'};
  }};
  const result = await f.complete(); assert.equal(result.runner_acknowledged, true);
  assert.equal(prepared, undefined, 'The completing provider invocation never builds a dashboard.');
  const before = f.state(), revision = f.revision(), calls = [...f.calls];
  assert.deepEqual(await createBackgroundMonitoringWorker(f.dependencies).prewarm({runner_id: RUNNER}), {state: 'prepared'});
  assert.equal(prepared.run_id, before.background_monitoring.run.id);
  assert.deepEqual(f.state(), before); assert.equal(f.revision(), revision); assert.deepEqual(f.calls, calls);
});

test('dashboard preparation passes its terminal-run context through the real bridge scope guard', async () => {
  const f = fixture(); await f.complete();
  const before = f.state(), revision = f.revision(), calls = [...f.calls], contexts = [];
  const assertScope = f.dependencies.assertScope;
  let prepared;
  const source = readFileSync(new URL('../worker/entrypoint.js', import.meta.url), 'utf8')
    .replace(/^import[^\n]+\n/gm, '').replace('export default async function', 'return async function');
  const create = vm.runInNewContext(`(function(createPrivateBackgroundMonitoringAccess,PRIVATE_BACKGROUND_MONITORING_VERSION,PRIVATE_BACKGROUND_SCOPED_HISTORY_VERSION,PRIVATE_BACKGROUND_PERSONAL_ANALYTICS_VERSION,createBackgroundMonitoringWorker,BackgroundMonitoringError){${source}})`);
  const entrypoint = create(check => ({...f.dependencies,
    analytics: {version: 1, refresh: async () => {throw Error('Preparation cannot refresh analytics');}},
    assertScope: async (scope, context) => {
      await assertScope(scope); contexts.push(context); await check(context);
    },
    dashboard: {version: 1, prewarm: async context => {
      await check(context); prepared = context; return {prepared: true};
    }},
  }), 1, 1, 1, createBackgroundMonitoringWorker, BackgroundMonitoringError);
  assert.deepEqual(await entrypoint({runner_id: RUNNER, prewarm_only: true}, {background_worker: 'price-monitoring-v1'}), {state: 'prepared'});
  assert.equal(contexts.length, 2);
  assert.ok(contexts.every(context => context === prepared), 'Both scope checks use the same preparation context as the cache callback.');
  assert.equal(prepared.prewarm_only, true); assert.equal(prepared.lease, null);
  assert.equal(prepared.run_id, before.background_monitoring.run.id);
  assert.equal(prepared.deadline, f.at() + LIMITS.dashboard_prepare_ms);
  assert.deepEqual(f.state(), before); assert.equal(f.revision(), revision); assert.deepEqual(f.calls, calls);
});

test('dashboard preparation skips unacknowledged, incomplete, expired and unsupported runs', async () => {
  for (const mode of ['other_runner', 'incomplete', 'expired', 'old_runtime', 'unsupported_version']) {
    const f = fixture(); await f.complete(); let calls = 0;
    if (mode !== 'old_runtime') f.dependencies.dashboard = {version: mode === 'unsupported_version' ? 2 : 1,
      prewarm: async () => {calls++; return {prepared: true};}};
    if (mode === 'incomplete') f.mutate(state => {state.background_monitoring.run.history_complete = false;});
    if (mode === 'expired') f.advance(LIMITS.dashboard_prepare_age_ms);
    const before = f.state(), revision = f.revision();
    assert.deepEqual(await createBackgroundMonitoringWorker(f.dependencies).prewarm({runner_id: mode === 'other_runner' ? OTHER : RUNNER}), {state: 'skipped'});
    assert.equal(calls, 0); assert.deepEqual(f.state(), before); assert.equal(f.revision(), revision);
  }
});

test('dashboard preparation never changes successful monitoring on cache failure or scope changes', async () => {
  for (const mode of ['failure', 'scope_before', 'scope_after', 'replaced', 'deadline']) {
    const f = fixture(); await f.complete(); const completed = copy(f.state().background_monitoring); let calls = 0;
    f.dependencies.dashboard = {version: 1, prewarm: async () => {
      calls++;
      if (mode === 'failure') throw Error('cache unavailable');
      if (mode === 'scope_after') f.changeScope({wallet_revision: 1});
      if (mode === 'replaced') f.mutate(state => {state.background_monitoring.run.id = OTHER + ':' + START;});
      if (mode === 'deadline') f.advance(LIMITS.dashboard_prepare_ms + 1);
      return {prepared: true};
    }};
    if (mode === 'scope_before') f.changeScope({wallet_revision: 1});
    const operation = () => createBackgroundMonitoringWorker(f.dependencies).prewarm({runner_id: RUNNER});
    if (['failure', 'scope_before', 'scope_after'].includes(mode)) await assert.rejects(operation);
    else assert.deepEqual(await operation(), {state: 'skipped'});
    if (mode === 'scope_before') assert.equal(calls, 0);
    assert.equal(f.state().background_monitoring.state, 'complete');
    assert.equal(f.state().background_monitoring.last_success_at, completed.last_success_at);
  }
});

test('the live getJobs requires_resume hint does not restart a healthy history invocation', async () => {
  const f = fixture(); await f.until('history_poll');
  const context = f.state().background_monitoring.run;
  assert.ok(context.history_job_id);
  await f.complete(); assert.equal(f.calls.filter(c => c === 'history.step').length, 2);
  assert.equal(f.calls.includes('history.resume'), false);
});

test('staged dashboard work needs a separate read-only confirmation with its own budget', async () => {
  const f=fixture();await f.complete();const calls=[];
  f.dependencies.assertScopeReadOnly=f.dependencies.assertScope;
  f.dependencies.assertScope=async()=>{throw Error('Mutable scope path forbidden');};
  f.dependencies.dashboard={version:1,confirmation_version:1,
    prewarm:async()=>{throw Error('Legacy path forbidden');},
    prepare:async context=>{calls.push(['prepare',copy(context)]);f.advance(24000);return {staged:true};},
    confirm:async context=>{calls.push(['confirm',copy(context)]);return {prepared:true};}};
  const state=f.state(),revision=f.revision(),providers=[...f.calls],worker=createBackgroundMonitoringWorker(f.dependencies);
  assert.deepEqual(await worker.prewarm({runner_id:RUNNER}),{state:'pending'});
  assert.deepEqual(await worker.confirmPreparation({runner_id:RUNNER}),{state:'prepared'});
  assert.equal(calls[0][1].confirm_only,undefined);
  assert.equal(calls[1][1].confirm_only,true);
  assert.equal(calls[1][1].deadline,f.at()+LIMITS.dashboard_confirm_ms);
  assert.equal(calls[0][1].run_id,calls[1][1].run_id);
  assert.equal(calls[0][1].session_id,calls[1][1].session_id);
  assert.deepEqual(f.state(),state);assert.equal(f.revision(),revision);assert.deepEqual(f.calls,providers);
});

test('split cache preparation has two separately bounded builders and one read-only confirmation',async()=>{
  const f=fixture();await f.complete();const calls=[];
  f.dependencies.assertScopeReadOnly=f.dependencies.assertScope;
  f.dependencies.assertScope=async()=>{throw Error('Mutable scope path forbidden');};
  f.dependencies.dashboard={version:1,confirmation_version:1,preparation_version:2,
    prewarm:async()=>{throw Error('Legacy path forbidden');},
    prepare:async context=>{calls.push(['legacy',copy(context)]);return {staged:true};},
    prepareBasis:async context=>{calls.push(['basis',copy(context)]);f.advance(24000);return {staged:true};},
    prepareCards:async context=>{calls.push(['cards',copy(context)]);f.advance(24000);return {staged:true};},
    confirm:async context=>{calls.push(['confirm',copy(context)]);return {prepared:true};}};
  const state=f.state(),revision=f.revision(),providers=[...f.calls],worker=createBackgroundMonitoringWorker(f.dependencies),at=f.at();
  assert.deepEqual(await worker.prewarm({runner_id:RUNNER,prewarm_stage:'basis'}),{state:'pending'});
  assert.deepEqual(await worker.prewarm({runner_id:RUNNER,prewarm_stage:'cards'}),{state:'pending'});
  assert.deepEqual(await worker.confirmPreparation({runner_id:RUNNER}),{state:'prepared'});
  assert.deepEqual(calls.map(([stage,context])=>[stage,context.prepare_stage,context.confirm_only,context.deadline]),[
    ['basis','basis',undefined,at+25000],['cards','cards',undefined,at+24000+25000],
    ['confirm',undefined,true,at+48000+10000]]);
  for(const [,context] of calls) {
    assert.equal(context.run_id,state.background_monitoring.run.id);
    assert.equal(context.session_id,state.background_monitoring.run.session_id);
    assert.equal(context.prewarm_only,true);
    assert.deepEqual(context.scope,state.background_monitoring.run.scope);
  }
  assert.deepEqual(f.state(),state);assert.equal(f.revision(),revision);assert.deepEqual(f.calls,providers);
  assert.deepEqual(await worker.prewarm({runner_id:RUNNER}),{state:'pending'});
  assert.equal(calls.at(-1)[0],'legacy');assert.equal(calls.at(-1)[1].prepare_stage,undefined);
});

test('split preparation refuses invalid stages and unsupported capability without invoking builders',async()=>{
  const f=fixture();await f.complete();let calls=0;
  f.dependencies.assertScopeReadOnly=f.dependencies.assertScope;
  const dashboard={version:1,confirmation_version:1,preparation_version:2,prewarm:async()=>{},prepare:async()=>{},
    prepareBasis:async()=>{calls++;return {staged:true};},prepareCards:async()=>{calls++;return {staged:true};},
    confirm:async()=>{calls++;return {prepared:true};}};
  f.dependencies.dashboard=dashboard;
  let worker=createBackgroundMonitoringWorker(f.dependencies);
  for(const prewarm_stage of [undefined,null,1,{},[],'prepare','confirm','Basis'])
    await assert.rejects(worker.prewarm({runner_id:RUNNER,prewarm_stage}),/BACKGROUND_PREWARM_DENIED/);
  for(const prewarm_stage of ['basis','cards'])
    await assert.rejects(worker.confirmPreparation({runner_id:RUNNER,prewarm_stage}),/BACKGROUND_PREWARM_DENIED/);
  for(const change of [{preparation_version:1},{preparation_version:undefined},{confirmation_version:0},
    {prepareBasis:undefined},{prepareCards:undefined},{confirm:undefined}]) {
    f.dependencies.dashboard={...dashboard,...change};worker=createBackgroundMonitoringWorker(f.dependencies);
    await assert.rejects(worker.prewarm({runner_id:RUNNER,prewarm_stage:'basis'}),/BACKGROUND_PREWARM_UNSUPPORTED/);
  }
  assert.equal(calls,0);
});

test('each split builder requires an explicit staging result and preserves deadline and scope guards',async()=>{
  for(const stage of ['basis','cards'])for(const mode of ['missing','false','prepared','deadline','scope','replaced']) {
    const f=fixture();await f.complete();f.dependencies.assertScopeReadOnly=f.dependencies.assertScope;
    const build=async()=>{
      if(mode==='deadline')f.advance(LIMITS.dashboard_prepare_ms);
      if(mode==='scope')f.changeScope({credential_version:2});
      if(mode==='replaced')f.mutate(state=>{state.background_monitoring.run.id=OTHER+':'+START;});
      return mode==='missing'?undefined:mode==='false'?{staged:false}:mode==='prepared'?{prepared:true}:{staged:true};
    };
    f.dependencies.dashboard={version:1,confirmation_version:1,preparation_version:2,
      prewarm:async()=>{},prepare:async()=>{},prepareBasis:build,prepareCards:build,confirm:async()=>({prepared:true})};
    const before=f.state().background_monitoring.last_success_at;
    const operation=()=>createBackgroundMonitoringWorker(f.dependencies).prewarm({runner_id:RUNNER,prewarm_stage:stage});
    if(mode==='replaced')assert.deepEqual(await operation(),{state:'skipped'});
    else await assert.rejects(operation,error=>error.code===(mode==='scope'?'BACKGROUND_SCOPE_CHANGED':
      mode==='deadline'?'BACKGROUND_PREWARM_TIMEOUT':'BACKGROUND_PREWARM_INCOMPLETE'));
    assert.equal(f.state().background_monitoring.state,'complete');
    assert.equal(f.state().background_monitoring.last_success_at,before);
  }
});

test('staged cache confirmation recovers a saved response lost after the preparation deadline', async () => {
  const f=fixture();await f.complete();let saved=false;
  f.dependencies.assertScopeReadOnly=f.dependencies.assertScope;
  f.dependencies.dashboard={version:1,confirmation_version:1,prewarm:async()=>{},
    prepare:async()=>{saved=true;f.advance(LIMITS.dashboard_prepare_ms);return {staged:true};},
    confirm:async()=>({prepared:saved})};
  const worker=createBackgroundMonitoringWorker(f.dependencies),before=f.state();
  await assert.rejects(()=>worker.prewarm({runner_id:RUNNER}),/BACKGROUND_PREWARM_TIMEOUT/);
  assert.deepEqual(await worker.confirmPreparation({runner_id:RUNNER}),{state:'prepared'});
  assert.deepEqual(f.state(),before);
});

test('confirmation fails closed for incomplete artifacts, scope/ledger changes and deadline expiry', async () => {
  for(const mode of ['missing','scope','replaced','deadline','unsupported','mutable_scope_only']) {
    const f=fixture();await f.complete();
    f.dependencies.assertScopeReadOnly=f.dependencies.assertScope;
    f.dependencies.dashboard={version:1,confirmation_version:1,prewarm:async()=>{},prepare:async()=>({staged:true}),
      confirm:async()=>{
        if(mode==='scope')f.changeScope({credential_version:2});
        if(mode==='replaced')f.mutate(state=>{state.background_monitoring.run.session_id='background_'+OTHER+'_'+START;});
        if(mode==='deadline')f.advance(LIMITS.dashboard_confirm_ms);
        return {prepared:mode!=='missing'};
      }};
    if(mode==='unsupported')delete f.dependencies.dashboard.confirm;
    if(mode==='mutable_scope_only')delete f.dependencies.assertScopeReadOnly;
    const operation=()=>createBackgroundMonitoringWorker(f.dependencies).confirmPreparation({runner_id:RUNNER});
    if(mode==='replaced')assert.deepEqual(await operation(),{state:'skipped'});
    else await assert.rejects(operation,error=>/^BACKGROUND_(PREWARM_(INCOMPLETE|TIMEOUT|UNSUPPORTED)|SCOPE_CHANGED)$/.test(error.code));
    assert.equal(f.state().background_monitoring.state,'complete');
  }
});

test('actual CloudEngine history completes through getJobs despite its broad Resume hint', async () => {
  let at = START, revision = 0, state = {version: 2, next_job_id: 1, job: null, attempts: [], next_allowed_at: 0};
  const wallet = address(1), nft = address(2), collection = address(3), ctx = {initData: {user: {id: 42}}};
  const records = [{kind: 'portfolio', record: {nft_address: nft, is_portfolio: true, collection_address: collection}}];
  const scope = {wallet, wallet_revision: 0, credential_version: 1, session_generation: 1}, calls = [];
  const repository = {read: async () => ({revision, state: copy(state)}),
    append: async (expected, event) => {if (expected !== revision) return false; state = copy(event.state); revision++; return true;},
    records: async () => copy(records), jobs: async () => state.job ? [copy(state.job)] : []};
  let requests = 0;
  const collector = createCloudEngine({repository, ownerTelegramId: 42, marketappToken: 'synthetic', now: () => at,
    fetch: async url => {
      requests++;
      const body = new URL(url).pathname === '/v1/collections/gifts/'
        ? [{address: collection, name: 'Gifts', extra_data: {}}] : {cursor: null, items: []};
      return {status: 200, headers: {get: () => null}, body: streamedBody(JSON.stringify(body))};
    }});
  const policy = {wallet, paused: false, policies: [{nft_address: nft, enabled: true, paused: false}], defaults: {}, proposals: []};
  const deps = {repository, clock: async () => at, captureScope: async () => copy(scope), assertScope: async () => {},
    rules: {status: async () => copy(policy), evaluate: async () => {calls.push('evaluate'); return copy(policy);}},
    gifts: {status: async () => ({run: copy(state.gift_refresh.run), next_allowed_at: 0}),
      start: async input => {state.gift_refresh = {run: {id: 1, wallet, session_id: input.session_id, state: 'complete', checked: 1, total: 1}};
        revision++; return {run: copy(state.gift_refresh.run), next_allowed_at: 0};},
      step: async () => {assert.fail('completed gift check cannot be stepped');}},
    history: {status: async () => {calls.push('status'); return collector.getJobs(ctx);},
      start: async input => {calls.push('start'); return collector.startJob(ctx, input);},
      step: async input => {calls.push('step'); return collector.stepJob(ctx, input);},
      resume: async input => {calls.push('resume'); return collector.resumeJob(ctx, input);}}};
  let result;
  for (let n = 0; n < 15; n++) {
    result = await createBackgroundMonitoringWorker(deps).tick({runner_id: RUNNER});
    if (!['running', 'waiting', 'busy'].includes(result.state)) break;
    at += 1000;
  }
  assert.equal(result.state, 'complete'); assert.equal(requests, 2); assert.equal(state.job.pages, 2);
  assert.equal(calls.includes('resume'), false); assert.equal(state.background_monitoring.run.history_resumes, 0);
  assert.equal(state.history_coverage[collection].complete, true);
  assert.ok(state.history_coverage[collection].checked_through * 1000 >= START);
  assert.equal(calls.at(-1), 'evaluate');
});

test('hourly wake-ups keep delayed and legacy cycles at least six hours apart', async () => {
  for (const legacy of [false, true]) {
    const f = fixture(); f.advance(Date.parse('2026-10-14T17:37:00Z') - f.at()); await f.complete();
    if (legacy) f.mutate(saved => {saved.background_monitoring.next_check_at = '2026-10-14T18:37:00.000Z';});
    const calls = f.calls.length, revision = f.revision(), due = Date.parse('2026-10-14T23:37:00Z');
    const status = await f.status();
    assert.equal(status.background_monitoring.next_check_at, new Date(due).toISOString());
    assert.equal(Date.parse(status.retry_at), due);
    for (let hour = 18; hour <= 22; hour++) {
      f.advance(Date.parse(`2026-10-14T${hour}:37:00Z`) - f.at());
      assert.equal((await f.tick(OTHER)).state, 'complete');
      assert.equal(f.calls.length, calls); assert.equal(f.revision(), revision);
    }
    f.advance(due - 1 - f.at());
    assert.equal((await createBackgroundMonitoringWorker(f.dependencies).tick({runner_id: OTHER, retry: true})).state, 'complete');
    assert.equal(f.calls.length, calls); assert.equal(f.revision(), revision);
    f.advance(1); const result = await f.tick(OTHER); assert.equal(result.state, 'running');
    assert.equal(f.calls.filter(c => c === 'gifts.start').length, 2);
    assert.equal(result.background_monitoring.next_check_at, '2026-10-15T05:37:00.000Z');
  }
});

test('a wake after missed slots catches up once and leaves early wake-ups read-only', async () => {
  const f = fixture(); await f.complete(); f.advance(Date.parse('2026-10-15T04:37:00Z') - f.at());
  assert.equal((await f.complete()).state, 'complete');
  assert.equal(f.calls.filter(c => c === 'gifts.start').length, 2);
  assert.equal(f.state().background_monitoring.next_check_at, '2026-10-15T10:37:00.000Z');
  const calls = f.calls.length, revision = f.revision();
  for (let hour = 5; hour <= 9; hour++) {
    f.advance(Date.parse(`2026-10-15T0${hour}:37:00Z`) - f.at());
    assert.equal((await f.tick(OTHER)).state, 'complete');
    assert.equal(f.calls.length, calls); assert.equal(f.revision(), revision);
  }
});

test('manual retry immediately starts recovered terminal work but does not bypass a completed cadence', async () => {
  for (const state of ['failed', 'blocked', 'partial', 'paused']) {
    const f = fixture(); await f.complete(); f.advance(3600000);
    f.mutate(saved => {saved.background_monitoring.state = state; saved.background_monitoring.last_success_at = null;});
    const original = f.state().background_monitoring.run.id;
    const row = await createBackgroundMonitoringWorker(f.dependencies).tick({runner_id: OTHER, retry: true});
    assert.equal(row.state, 'running', state);assert.notEqual(f.state().background_monitoring.run.id, original);
    assert.equal(f.calls.filter(c => c === 'gifts.start').length, 2);
    assert.equal(Date.parse(row.background_monitoring.next_check_at), f.at() + LIMITS.cadence_ms);
  }
  const f = fixture();await f.complete();const before = f.calls.length;
  const row = await createBackgroundMonitoringWorker(f.dependencies).tick({runner_id: OTHER, retry: true});
  assert.equal(row.state, 'complete');assert.equal(f.calls.length, before);
});

test('manual retries have a durable one-minute cooldown and retain pause controls', async () => {
  const f = fixture();f.dependencies.gifts.start = async () => {f.calls.push('failed.start');throw Error('provider failure');};
  assert.equal((await f.tick()).state, 'failed');
  const retry = () => createBackgroundMonitoringWorker(f.dependencies).tick({runner_id: OTHER, retry: true});
  assert.equal((await retry()).state, 'failed');assert.equal(f.calls.filter(c => c === 'failed.start').length, 2);
  const blocked = await createBackgroundMonitoringWorker(f.dependencies).tick({runner_id: RUNNER, retry: true});assert.equal(blocked.state, 'failed');
  assert.equal(Date.parse(blocked.retry_at), f.at() + LIMITS.manual_retry_ms);
  assert.equal(f.calls.filter(c => c === 'failed.start').length, 2);
  f.advance(LIMITS.manual_retry_ms);assert.equal((await retry()).state, 'failed');
  assert.equal(f.calls.filter(c => c === 'failed.start').length, 2, 'the same invocation retry cannot create another cycle');
  f.policy.paused = true;
  assert.equal((await createBackgroundMonitoringWorker(f.dependencies).tick({runner_id: RUNNER, retry: true})).state, 'paused');
  assert.equal(f.calls.filter(c => c === 'failed.start').length, 2);
  await assert.rejects(createBackgroundMonitoringWorker(f.dependencies).tick({runner_id: OTHER, retry: 'true'}), {code: 'BACKGROUND_RUNNER_INVALID'});
});

test('manual retry cannot bypass a live worker lease or its provider retry deadline', async () => {
  const f = fixture();await f.tick();const before = f.calls.length;
  f.mutate(saved => {saved.background_monitoring.run.lease = {token: `${RUNNER}:2`, until: f.at() + LIMITS.lease_ms};});
  const retry = () => createBackgroundMonitoringWorker(f.dependencies).tick({runner_id: OTHER, retry: true});
  assert.equal((await retry()).state, 'busy');assert.equal(f.calls.length, before);
  f.mutate(saved => {saved.background_monitoring.run.lease = null; saved.background_monitoring.run.next_action_at = f.at() + 45000;});
  const row = await retry();assert.equal(row.state, 'waiting');assert.equal(Date.parse(row.retry_at), f.at() + 45000);
  assert.equal(f.calls.length, before);
});

test('unfinished TON cursor carries into the next bounded cycle despite complete website counts', async () => {
  for (const deadline of [false, true]) {
    const f = fixture();await f.tick();
    f.mutate(saved => {
      const gift = saved.gift_refresh.run;gift.checked = gift.total;
      gift.ton_run_id = 92;gift.ton_session_id = `${gift.session_id}_ton`;gift.ton_targets = [address(2), address(3)];
      saved.owned_prices = {run: {id: 92, wallet: gift.wallet, session_id: gift.ton_session_id, state: 'partial', offset: 1,
        targets: [{nft_address: address(2)}, {nft_address: address(3)}]}};
      if (!deadline) gift.state = 'partial';
    });
    if (deadline) {f.advance(LIMITS.run_ms);assert.equal((await f.tick()).state, 'partial');}
    else assert.equal((await f.complete()).state, 'partial');
    f.advance(LIMITS.cadence_ms);
    const original = f.dependencies.gifts.start;let cursor;
    f.dependencies.gifts.start = async (input, context) => {cursor = context.gift_start_address;return original(input, context);};
    assert.equal((await f.tick(OTHER)).state, 'running');assert.equal(cursor, address(3), String(deadline));
    assert.equal(f.state().background_monitoring.run.gift_start_address, address(3));
  }
});

test('completed, unrelated or changed-scope gift runs cannot donate an unfinished cursor', async () => {
  for (const mode of ['complete', 'session', 'scope', 'wallet', 'outside']) {
    const f = fixture();await f.tick();
    f.mutate(saved => {
      const gift = saved.gift_refresh.run;gift.state = 'partial';gift.ton_run_id = 92;gift.ton_session_id = `${gift.session_id}_ton`;
      gift.ton_targets = mode === 'outside' ? [address(2)] : [address(2), address(3)];
      saved.owned_prices = {run: {id: 92, wallet: mode === 'wallet' ? address(99) : gift.wallet, session_id: mode === 'session' ? 'someone_else' : gift.ton_session_id,
        state: mode === 'complete' ? 'complete' : 'partial', offset: 1, targets: [{nft_address: address(2)}, {nft_address: address(3)}]}};
    });
    await f.complete();if (mode === 'scope') f.changeScope({credential_version: 2});f.advance(LIMITS.cadence_ms);
    let cursor;const start = f.dependencies.gifts.start;
    f.dependencies.gifts.start = async (input, context) => {cursor = context.gift_start_address;return start(input, context);};
    await f.tick(OTHER);assert.equal(cursor, null, mode);
  }
});

async function resumableGiftFixture(options) {
  const f = fixture(options); await f.tick(); f.advance(300000);
  f.mutate(saved => {
    const gift = saved.gift_refresh.run;
    Object.assign(gift, {state: 'partial', reason: 'duration_limit', execution_profile: 'background-monitoring-v1',
      stage: 'ton', checked: gift.total, attempts: 1, deadline: f.at(), next_allowed_at: 0,
      ton_run_id: 91, ton_session_id: `${gift.session_id}_ton`, ton_targets: [address(2), address(3)],
      results: {[address(2)]: {checked: true, price: true, status: true}, [address(3)]: {checked: true, price: true, status: true}}});
    saved.owned_prices = {attempts: [f.at() - 4000, f.at() - 3000, f.at() - 2000, f.at() - 1000], next_allowed_at: 0,
      run: {id: 91, session_id: gift.ton_session_id, wallet: gift.wallet,
      execution_profile: 'background-monitoring-v1', state: 'partial', reason: 'duration_limit', lease_until: 0,
      deadline: f.at(), attempts: 4, offset: 1, checked: 1, targets: [2, 3].map(n => ({nft_address: address(n)}))}};
  });
  f.dependencies.gifts.resume = async (input, context) => {
    f.calls.push('gifts.resume'); f.inputs.push(copy(input));
    const saved = f.state(), run = saved.background_monitoring.run;
    assert.equal(run.intent, 'gift_resume'); assert.equal(run.gift_resumes, 1);
    assert.equal(context.deadline, run.deadline); assert.equal(context.session_id, input.session_id);
    assert.equal(context.gift_run_id, input.run_id); assert.equal(run.lease.token, context.lease.token);
    f.mutate(state => {
      for (const gift of [state.gift_refresh.run, state.owned_prices.run]) {
        gift.state = 'running'; gift.reason = null; gift.deadline = f.at() + 300000;
      }
    });
    return {run: f.state().gift_refresh.run, next_allowed_at: 0};
  };
  f.dependencies.gifts.step = async (input, context) => {
    f.calls.push('gifts.step'); assert.equal(input.run_id, context.gift_run_id);
    f.mutate(state => {state.owned_prices.run.offset = 2; state.owned_prices.run.checked = 2;
      state.owned_prices.run.state = 'complete'; state.gift_refresh.run.state = 'complete';});
    return {run: f.state().gift_refresh.run, next_allowed_at: 0};
  };
  return f;
}

test('an exact bounded cloud gift traversal resumes once in the same cycle before completing history', async () => {
  const f = await resumableGiftFixture(), before = f.state(), first = await f.tick();
  assert.equal(first.state, 'running'); assert.equal(f.calls.filter(call => call === 'gifts.resume').length, 1);
  const after = f.state();
  assert.equal(after.background_monitoring.run.id, before.background_monitoring.run.id);
  assert.equal(after.gift_refresh.run.id, before.gift_refresh.run.id);
  assert.equal(after.owned_prices.run.id, before.owned_prices.run.id);
  assert.equal(after.owned_prices.run.offset, 1); assert.equal(after.owned_prices.run.attempts, 4);
  assert.deepEqual(after.gift_refresh.run.results, before.gift_refresh.run.results);
  assert.equal(after.background_monitoring.run.gift_complete, false, 'website checked counts do not complete TON work');
  assert.equal(after.background_monitoring.last_success_at, null);
  assert.equal(f.calls.includes('history.start'), false);
  const result = await f.complete(); assert.equal(result.state, 'complete');
  assert.equal(f.calls.filter(call => call === 'gifts.resume').length, 1);
  assert.ok(f.calls.indexOf('gifts.step') < f.calls.indexOf('history.start'));
  assert.equal(result.background_monitoring.last_success_at, result.background_monitoring.last_finished_at);
});

test('gift continuation rejects exhausted, stopped, foreign, unfinished-request and non-cloud checkpoints', async () => {
  const cases = {
    request_limit: saved => {saved.gift_refresh.run.attempts = 2; saved.owned_prices.run.attempts = 18;},
    stopped: saved => {saved.gift_refresh.run.reason = 'stopped_by_you';},
    stop_requested: saved => {saved.gift_refresh.run.stop_requested = true;},
    daily_limit: saved => {saved.owned_prices.run.reason = 'daily_limit';},
    invocation_limit: saved => {saved.gift_refresh.run.reason = 'invocation_limit';},
    failed: saved => {saved.gift_refresh.run.state = 'failed';},
    manual_wrapper: saved => {delete saved.gift_refresh.run.execution_profile;},
    manual_inner: saved => {delete saved.owned_prices.run.execution_profile;},
    website: saved => {saved.gift_refresh.run.stage = 'website';},
    inner_session: saved => {saved.owned_prices.run.session_id = 'foreign';},
    inner_wallet: saved => {saved.owned_prices.run.wallet = address(99);},
    inner_id: saved => {saved.owned_prices.run.id++;},
    target_mismatch: saved => {saved.owned_prices.run.targets[1].nft_address = address(99);},
    exhausted_targets: saved => {saved.owned_prices.run.offset = 2;},
    live_lease: (saved, at) => {saved.owned_prices.run.lease_until = at + 1000;},
    live_http: (saved, at) => {saved.gift_refresh.run.inflight = {until: at + 1000};},
    long_provider_wait: (saved, at) => {saved.owned_prices.next_allowed_at = at + LIMITS.gift_resume_ms;},
    missing_daily_ledger: saved => {delete saved.owned_prices.attempts;},
    invalid_daily_ledger: saved => {saved.owned_prices.attempts = {};},
    invalid_daily_timestamp: saved => {saved.owned_prices.attempts.push('not-a-time');},
    future_daily_timestamp: (saved, at) => {saved.owned_prices.attempts.push(at + 1);},
  };
  for (const [name, change] of Object.entries(cases)) {
    const f = await resumableGiftFixture(); f.mutate(saved => change(saved, f.at()));
    await f.tick(); assert.equal(f.calls.includes('gifts.resume'), false, name);
    assert.equal(f.state().background_monitoring.run.stage, 'history_start', name);
    assert.equal(f.state().background_monitoring.run.gift_complete, false, name);
    const result = await f.complete(); assert.equal(result.state, 'partial', name);
    assert.equal(result.background_monitoring.last_success_at, null, name);
  }
});

test('simultaneous gift deadline and daily request exhaustion remain partial while history proceeds', async () => {
  const f = await resumableGiftFixture();
  f.mutate(saved => {saved.owned_prices.attempts = Array(LIMITS.gift_daily_attempts).fill(f.at());});
  const result = await f.complete();
  assert.equal(result.state, 'partial'); assert.equal(result.background_monitoring.reason, 'gift_refresh_partial');
  assert.equal(f.calls.includes('gifts.resume'), false); assert.equal(f.calls.includes('history.step'), true);
  assert.equal(f.calls.includes('rules.evaluate'), true); assert.equal(result.background_monitoring.last_success_at, null);
  const expired = await resumableGiftFixture();
  expired.mutate(saved => {saved.owned_prices.attempts = [
    ...Array(LIMITS.gift_daily_attempts).fill(expired.at() - 86400000), expired.at() - 1000,
  ];});
  await expired.tick(); assert.equal(expired.calls.includes('gifts.resume'), true, 'only attempts strictly inside the rolling day consume its allowance');
});

test('gift continuation leaves a full bounded window for history and honors its one-resume cap', async () => {
  const late = await resumableGiftFixture();
  late.advance(LIMITS.run_ms - LIMITS.gift_resume_ms - LIMITS.gift_history_reserve_ms - (late.at() - START) + 1);
  await late.tick(); assert.equal(late.calls.includes('gifts.resume'), false);
  assert.equal(late.state().background_monitoring.run.stage, 'history_start');
  const repeated = await resumableGiftFixture(); await repeated.tick();
  repeated.advance(300000); repeated.mutate(saved => {
    for (const run of [saved.gift_refresh.run, saved.owned_prices.run]) {run.state = 'partial'; run.reason = 'duration_limit';}
  });
  await repeated.tick(); assert.equal(repeated.calls.filter(call => call === 'gifts.resume').length, 1);
  assert.equal(repeated.state().background_monitoring.run.stage, 'history_start');
  assert.equal((await repeated.complete()).state, 'partial');
});


test('a late scheduled wake hands off the exact expired gift traversal before resuming it', async () => {
  const f = await resumableGiftFixture({continuations: true});
  f.advance(10 * 60000); const before = f.state(), events = f.events.length;
  const pending = await f.tick(OTHER), saved = f.state();
  assert.equal(pending.state, 'partial'); assert.equal(pending.continuation_pending, true);
  assert.equal(saved.background_monitoring.run.stage, 'gift_poll');
  assert.equal(saved.background_monitoring.run.gift_resumes, 0);
  assert.equal(saved.background_monitoring.run.gift_complete, false);
  assert.equal(saved.background_monitoring.run.lease, null);
  assert.equal(saved.background_monitoring.run.intent, null);
  assert.equal(saved.background_monitoring.run.id, before.background_monitoring.run.id);
  assert.equal(saved.background_monitoring.run.deadline, before.background_monitoring.run.deadline);
  assert.deepEqual(saved.gift_refresh, before.gift_refresh);
  assert.deepEqual(saved.owned_prices, before.owned_prices);
  assert.equal(f.calls.includes('gifts.resume'), false); assert.equal(f.calls.includes('history.start'), false);
  assert.ok(f.events.slice(events).every(event => event.records.length === 0));
  f.advance(15 * 60000);
  const resumed = await f.tick(), after = f.state();
  assert.equal(resumed.state, 'running'); assert.equal(after.background_monitoring.run.continuation.segment, 2);
  assert.equal(after.background_monitoring.run.id, before.background_monitoring.run.id);
  assert.equal(after.background_monitoring.run.gift_resumes, 1);
  assert.equal(after.owned_prices.run.offset, 1); assert.equal(after.owned_prices.run.attempts, 4);
  assert.equal(after.background_monitoring.run.started_at, before.background_monitoring.run.started_at);
  assert.equal((await f.complete()).state, 'complete');
  assert.equal(f.calls.filter(call => call === 'gifts.resume').length, 1);
  assert.ok(f.calls.indexOf('gifts.step') < f.calls.indexOf('history.start'));
});

test('gift handoff cannot reset the resume count, allowance, target scope or absolute cycle limit', async () => {
  for (const mode of ['resume_spent', 'quota', 'scope', 'cycle_time', 'segments']) {
    const f = await resumableGiftFixture({continuations: true}); f.advance(10 * 60000);
    f.mutate(saved => {
      const run = saved.background_monitoring.run;
      if (mode === 'resume_spent') run.gift_resumes = 1;
      if (mode === 'quota') saved.owned_prices.attempts = Array(LIMITS.gift_daily_attempts).fill(f.at());
      if (mode === 'scope') saved.owned_prices.run.session_id = 'unrelated';
      if (mode === 'cycle_time' || mode === 'segments') {
        const elapsed = mode === 'cycle_time' ? LIMITS.continuation_cycle_ms - 9 * 60000 : 60 * 60000;
        f.advance(elapsed - (f.at() - run.started_at));
        run.continuation.segment = mode === 'segments' ? LIMITS.continuation_segments : 2;
        run.continuation.segment_started_at = f.at() - 15 * 60000;
        run.deadline = Math.min(run.continuation.segment_started_at + LIMITS.run_ms,
          run.started_at + LIMITS.continuation_cycle_ms);
      }
    });
    const result = await f.tick(OTHER);
    assert.notEqual(result.continuation_pending, true, mode);
    assert.equal(f.state().background_monitoring.run.stage, 'history_start', mode);
    assert.equal(f.state().background_monitoring.run.gift_complete, false, mode);
    assert.equal(f.calls.includes('gifts.resume'), false, mode);
  }
});

test('pending gift handoff rechecks scope and pause and cannot resume beyond its absolute deadline', async () => {
  for (const mode of ['scope', 'pause', 'expiry']) {
    const f = await resumableGiftFixture({continuations: true}); f.advance(10 * 60000);
    assert.equal((await f.tick(OTHER)).continuation_pending, true);
    if (mode === 'scope') f.changeScope({credential_version: 2});
    if (mode === 'pause') f.policy.paused = true;
    f.advance(mode === 'expiry' ? LIMITS.continuation_cycle_ms : 15 * 60000);
    const result = await f.tick();
    assert.equal(result.state, mode === 'scope' ? 'blocked' : mode === 'pause' ? 'paused' : 'partial');
    assert.notEqual(result.continuation_pending, true); assert.equal(f.calls.includes('gifts.resume'), false);
    assert.equal(f.state().background_monitoring.run.gift_complete, false);
    assert.equal(f.state().background_monitoring.last_success_at, null);
  }
});


test('a raw expired running gift is projected read-only and a yielded runner cannot reacquire it', async () => {
  const f = await resumableGiftFixture({continuations: true}); f.advance(10 * 60000);
  f.mutate(saved => {for (const row of [saved.gift_refresh.run, saved.owned_prices.run]) {
    row.state = 'running'; row.reason = null;
  }});
  const status = f.dependencies.gifts.status;
  f.dependencies.gifts.status = async (...args) => {
    const value = await status(...args);
    if (value.run.state === 'running' && value.run.deadline <= f.at())
      value.run = {...value.run, state: 'partial', reason: 'duration_limit'};
    return value;
  };
  const before = f.state(); assert.equal((await f.tick(OTHER)).continuation_pending, true);
  assert.deepEqual(f.state().gift_refresh, before.gift_refresh);
  assert.deepEqual(f.state().owned_prices, before.owned_prices);
  f.advance(60000); const unchanged = f.state(), count = f.calls.length;
  assert.equal((await f.tick(OTHER)).continuation_pending, true);
  assert.deepEqual(f.state(), unchanged); assert.equal(f.calls.length, count);
  assert.equal((await f.tick()).state, 'running');
  assert.equal(f.state().background_monitoring.run.gift_resumes, 1);
  assert.equal(f.state().owned_prices.run.offset, 1);
});

test('gift resume reserve includes its exact boundary and hands off one millisecond short', async () => {
  for (const extra of [0, 1]) {
    const f = await resumableGiftFixture({continuations: true});
    f.advance(LIMITS.run_ms - LIMITS.gift_resume_ms - LIMITS.gift_history_reserve_ms - (f.at() - START) + extra);
    const result = await f.tick(OTHER);
    assert.equal(f.calls.includes('gifts.resume'), extra === 0);
    assert.equal(result.continuation_pending === true, extra === 1);
    assert.equal(f.state().background_monitoring.run.gift_resumes, extra === 0 ? 1 : 0);
  }
});

test('a provider step that becomes partial saves gift handoff when the reserve is consumed during the request', async () => {
  const f = await resumableGiftFixture({continuations: true}); f.advance(4 * 60000 + 45000);
  f.mutate(saved => {for (const row of [saved.gift_refresh.run, saved.owned_prices.run]) {
    row.state = 'running'; row.reason = null; row.deadline = f.at() + 15000;
  }});
  f.dependencies.gifts.step = async () => {
    f.calls.push('gifts.step'); f.advance(30000);
    f.mutate(saved => {for (const row of [saved.gift_refresh.run, saved.owned_prices.run]) {
      row.state = 'partial'; row.reason = 'duration_limit';
    }});
    return {run: f.state().gift_refresh.run, next_allowed_at: 0};
  };
  const before = f.state(), result = await f.tick(OTHER), after = f.state();
  assert.equal(result.continuation_pending, true); assert.equal(after.background_monitoring.run.stage, 'gift_poll');
  assert.equal(after.background_monitoring.run.gift_resumes, 0); assert.equal(after.background_monitoring.run.gift_complete, false);
  assert.equal(after.owned_prices.run.offset, before.owned_prices.run.offset);
  assert.equal(f.calls.includes('gifts.resume'), false); assert.equal(f.calls.includes('history.start'), false);
});

test('gift continuation preserves legacy ledgers and optional adapters without widening authority', async () => {
  const legacy = await resumableGiftFixture(); legacy.mutate(saved => {delete saved.background_monitoring.run.gift_resumes;});
  await legacy.tick(); assert.equal(legacy.calls.includes('gifts.resume'), true);
  const oldAdapter = await resumableGiftFixture(); delete oldAdapter.dependencies.gifts.resume;
  await oldAdapter.tick(); assert.equal(oldAdapter.state().background_monitoring.run.stage, 'history_start');
  assert.equal((await oldAdapter.complete()).state, 'partial');
});

test('a lost gift-resume response is counted before dispatch and cannot be replayed in the same cycle', async () => {
  const f = await resumableGiftFixture(), original = f.dependencies.gifts.resume;
  f.dependencies.gifts.resume = async (...args) => {await original(...args); throw Error('lost response');};
  const result = await f.tick(); assert.equal(result.state, 'failed');
  assert.equal(f.state().background_monitoring.run.gift_resumes, 1);
  await f.tick(); assert.equal(f.calls.filter(call => call === 'gifts.resume').length, 1);
});

test('pausing rules or changing scope prevents a pending gift continuation', async () => {
  for (const mode of ['pause', 'scope', 'targets']) {
    const f = await resumableGiftFixture();
    if (mode === 'pause') f.policy.paused = true;
    if (mode === 'scope') f.changeScope({credential_version: 2});
    if (mode === 'targets') f.policy.policies[0].paused = true;
    const result = await f.tick(); assert.ok(['paused', 'blocked'].includes(result.state));
    assert.equal(f.calls.includes('gifts.resume'), false, mode);
  }
});

test('the next scheduled tick closes an abandoned prior run and starts the due cycle immediately', async () => {
  const f = fixture(); f.advance(37 * 60000); await f.tick();
  const prior = f.state().background_monitoring.run.id;
  f.advance(LIMITS.cadence_ms); const result = await f.tick(OTHER);
  assert.equal(result.state, 'running'); assert.notEqual(f.state().background_monitoring.run.id, prior);
  assert.equal(f.calls.filter(c => c === 'gifts.start').length, 2);
  assert.ok(f.events.some(event => event.state.background_monitoring.reason === 'run_deadline'));
});

test('history lookback covers active rules without allocating a needless 90-day scan', async () => {
  for (const [days, expected] of [[10, '30d'], [45, '60d'], [90, '90d'], [365, '90d']]) {
    const f = fixture(); f.policy.defaults = {decrease_enabled: true, idle_days: days};
    await f.until('history_poll'); assert.equal(f.inputs.find(input => input.kind).timeframe, expected);
  }
  const f = fixture(); f.policy.defaults = {decrease_enabled: true, idle_days: 10, increase_enabled: false, increase_window_days: 90};
  f.policy.policies[0].overrides = {increase_enabled: true, increase_window_days: 45};
  await f.until('history_poll'); assert.equal(f.inputs.find(input => input.kind).timeframe, '60d');
});

test('history start waits past fractional-second gift observations before freezing its coverage watermark', async () => {
  const f = fixture(); f.advance(123); await f.tick(); await f.tick(); await f.tick();
  const waiting = await f.tick(); assert.equal(waiting.state, 'waiting'); assert.equal(f.calls.includes('history.start'), false);
  assert.equal(Date.parse(waiting.retry_at) % 1000, 0); f.advance(877); await f.tick();
  assert.equal(f.calls.includes('history.start'), true);
});

test('finished checks do no work before six-hour due time, then start a fresh gift session and history job', async () => {
  const f = fixture(); await f.complete(); const first = f.state().background_monitoring.run;
  const count = f.calls.length; await f.tick(); assert.equal(f.calls.length, count);
  f.advance(LIMITS.cadence_ms); await f.complete();
  const second = f.state().background_monitoring.run;
  assert.notEqual(first.id, second.id); assert.notEqual(first.session_id, second.session_id);
  assert.notEqual(first.history_job_id, second.history_job_id);
  assert.equal(f.calls.filter(c => c === 'history.start').length, 2);
});

test('scheduled peer maintenance sees the completed run and can yield without delaying the due tick', async () => {
  const f=fixture({continuations:true}), calls=[];
  f.repository.maintainPeerHistory=async(...args)=>{calls.push(args);return {ready:false}};
  await f.complete();
  const old=f.state(),monitor=old.background_monitoring,due=Date.parse(monitor.next_check_at);
  const count=f.calls.length,revision=f.revision();
  f.advance(due-7200001-f.at());await f.tick();
  assert.equal(calls.length,0);
  f.advance(1);
  const step=opts=>createBackgroundMonitoringWorker(f.dependencies).tick({runner_id:OTHER,...opts});
  await step({retry:true});await step({yield_only:true});
  assert.equal(calls.length,0);
  const waiting=await f.tick();
  assert.equal(waiting.state,'waiting');
  assert.equal(Date.parse(waiting.retry_at),f.at()+900000);
  assert.deepEqual(calls,[[revision,f.at(),monitor.run.id]]);
  f.advance(due-f.at()-1);
  assert.equal(Date.parse((await f.tick()).retry_at),due);
  assert.deepEqual(f.state(),old);assert.equal(f.revision(),revision);assert.equal(f.calls.length,count);
  f.advance(1);
  assert.equal((await f.tick()).state,'running');
  assert.notEqual(f.state().background_monitoring.run.id,monitor.run.id);
  assert.equal(calls.length,2);
});

test('a lost maintenance receipt leaves the ledger, provider calls and source untouched for retry',async()=>{
  const f=fixture();await f.complete();
  const old=f.state(),before=f.calls.length,revision=f.revision();
  const due=Date.parse(old.background_monitoring.next_check_at);
  f.advance(due-3600000-f.at());
  const order=[];
  f.repository.maintainPeerHistory=async(head,at,run)=>{
    assert.equal(head,revision);assert.equal(at,f.at());assert.equal(run,old.background_monitoring.run.id);
    order.push('clean');
    if(order.length===1)throw Error('lost cleanup receipt');
    return {ready:true};
  };
  f.repository.prepareMonitoringSpace=async()=>{order.push('space');return {ready:true}};
  await assert.rejects(f.tick(),/lost cleanup receipt/);
  f.advance(900000);await f.tick();
  assert.deepEqual(order,['clean','clean','space']);
  assert.deepEqual(f.state(),old);assert.equal(f.calls.length,before);assert.equal(f.revision(),revision);
});

test('global pause and zero enabled policies save honest paused status without provider work', async () => {
  for (const global of [true, false]) {
    const f = fixture(); f.policy.paused = global;
    if (!global) for (const policy of f.policy.policies) policy.enabled = false;
    const result = await f.tick(); assert.equal(result.state, 'paused');
    assert.equal(result.background_monitoring.reason, global ? 'monitoring_paused' : 'no_enabled_gifts');
    assert.equal(result.background_monitoring.last_success_at, null);
    assert.deepEqual(f.calls, ['rules.status']);
  }
});

test('per-gift pause between provider steps stops the current pass instead of continuing its frozen target set', async () => {
  const f = fixture(); await f.tick(); f.policy.policies[0].paused = true;
  const result = await f.tick(); assert.equal(result.state, 'paused');
  assert.equal(result.background_monitoring.reason, 'rules_changed'); assert.equal(f.calls.includes('gifts.step'), false);
});

test('pause after the first policy read is checked again before the provider action', async () => {
  const f = fixture(), original = f.dependencies.rules.status; let n = 0;
  f.dependencies.rules.status = async (...args) => {if (++n === 2) f.policy.paused = true; return original(...args);};
  const result = await f.tick(); assert.equal(result.state, 'paused'); assert.equal(f.calls.includes('gifts.start'), false);
});

test('duplicate concurrent runner ticks acquire one lease and never overlap provider work', async () => {
  const f = fixture(), wait = deferred(), original = f.dependencies.gifts.start;
  f.dependencies.gifts.start = async (...args) => {await wait.promise; return original(...args);};
  const first = f.tick();
  for (let n = 0; n < 10 && !f.state().background_monitoring?.run.intent; n++) await new Promise(resolve => setImmediate(resolve));
  const second = await f.tick(OTHER); assert.equal(second.state, 'busy'); assert.ok(Date.parse(second.retry_at) > f.at());
  wait.resolve(); await first; assert.equal(f.calls.filter(c => c === 'gifts.start').length, 1);
});

test('expired lease recovers the exact committed gift session without creating another refresh', async () => {
  const f = fixture(); await f.tick();
  f.mutate(state => {const run = state.background_monitoring.run; run.stage = 'gift_start'; run.gift_run_id = null;
    run.intent = 'gift_start'; run.lease = {token: `${RUNNER}:1`, until: f.at() + 1000};});
  f.advance(1001); const result = await f.tick(OTHER);
  assert.equal(result.state, 'running'); assert.equal(f.calls.filter(c => c === 'gifts.start').length, 1);
  assert.equal(f.state().background_monitoring.run.gift_run_id, 1);
});

test('a lost history-start response is never retried or associated with a guessed job', async () => {
  const f = fixture(); await f.until('history_start');
  const original = f.dependencies.history.start;
  f.dependencies.history.start = async (...args) => {await original(...args); throw new Error('lost reply with private details');};
  const result = await f.tick(); assert.equal(result.state, 'blocked');
  assert.equal(result.background_monitoring.reason, 'history_start_uncertain');
  await f.tick(OTHER); assert.equal(f.calls.filter(c => c === 'history.start').length, 1);
  assert.equal(f.calls.includes('history.resume'), false); assert.equal(f.calls.includes('history.step'), false);
  assert.equal(JSON.stringify(result).includes('private details'), false);
});

test('crashed history-start intent is blocked after lease expiry without repeating the start', async () => {
  const f = fixture(); await f.until('history_start');
  f.mutate(state => {const run = state.background_monitoring.run; run.intent = 'history_start';
    run.lease = {token: `${RUNNER}:9`, until: f.at() + 1000};});
  f.advance(1001); const result = await f.tick(OTHER);
  assert.equal(result.state, 'blocked'); assert.equal(result.background_monitoring.reason, 'history_start_uncertain');
  assert.equal(f.calls.includes('history.start'), false);
});

test('a user collection is not adopted, stopped, resumed or replaced', async () => {
  for (const state of ['running', 'queued']) {
    const f = fixture(); f.mutate(saved => {saved.job = {id: 81, kind: 'rental_prices', state, lease_until: 0, invocation_deadline: START + 300000};});
    const result = await f.tick(); assert.equal(result.state, 'blocked'); assert.equal(result.background_monitoring.reason, 'collection_running');
    assert.equal(f.state().job.id, 81); assert.equal(f.calls.some(c => /^(gifts|history)\./.test(c)), false);
  }
});

test('a user partial history traversal is preserved while fresh gifts still advance monitoring observations', async () => {
  const f = fixture(); f.mutate(saved => {saved.job = {id: 81, kind: 'rental_prices', state: 'partial', reason: 'stopped_by_you', lease_until: 0, invocation_deadline: START - 1};});
  const result = await f.complete(); assert.equal(result.state, 'partial');
  assert.equal(result.background_monitoring.reason, 'collection_running');
  assert.equal(f.calls.filter(c => c === 'gifts.step').length, 2); assert.equal(f.calls.includes('rules.evaluate'), true);
  assert.equal(f.calls.some(c => /^history\./.test(c)), false); assert.equal(f.state().job.id, 81);
});

test('an inactive allowance-ended listing scan permits a separate cloud history check', async () => {
  for (const reason of ['invocation_limit', 'duration_limit']) {
    const f = fixture(), listing = {id: 81, kind: 'prices', state: 'partial', reason, lease_until: 0,
      invocation_deadline: START - 1, cursor: 'saved-listing-page', pages: 33};
    f.mutate(saved => {saved.job = copy(listing);});
    const start = f.dependencies.history.start;
    f.dependencies.history.start = async (...args) => {
      assert.deepEqual(f.state().job, listing, 'The worker must not edit the saved listing before starting history.');
      return start(...args);
    };
    const result = await f.complete();
    assert.equal(result.state, 'complete', reason);
    assert.equal(f.calls.filter(call => call === 'history.start').length, 1);
    assert.equal(f.calls.includes('history.resume'), false);
    assert.equal(f.state().job.kind, 'rental_prices');
  }
});

test('the inactive-listing exception never bypasses stops, leases, or unrelated partial work', async () => {
  const cases = [
    {reason: 'stopped_by_you'}, {stop_requested: true}, {reason: 'provider_wait'}, {reason: 'daily_limit'},
    {reason: 'unknown'}, {reason: null}, {kind: 'rental_prices'}, {kind: 'collect'},
    {lease_until: START + 300000}, {lease_until: -1}, {lease_until: '0'},
    {state: 'running', invocation_deadline: START + 300000}, {state: 'queued', invocation_deadline: START + 300000},
  ];
  for (const change of cases) {
    const f = fixture(), listing = {id: 81, kind: 'prices', state: 'partial', reason: 'invocation_limit',
      lease_until: 0, invocation_deadline: START - 1, ...change};
    f.mutate(saved => {saved.job = copy(listing);});
    const result = await f.complete();
    assert.ok(['partial', 'blocked'].includes(result.state), JSON.stringify(change));
    assert.equal(result.background_monitoring.reason, 'collection_running');
    assert.equal(f.calls.some(call => /^history\./.test(call)), false);
    assert.deepEqual(f.state().job, listing);
  }
});

test('automatic listing cycle and reserve pauses yield to cloud history without changing the saved checkpoint', async () => {
  for (const reason of ['comparison_cycle_limit', 'monitoring_reserve']) {
    const f = fixture(), listing = {id: 81, kind: 'prices', state: 'partial', reason, lease_until: 0,
      invocation_deadline: START + 60000, startup_comparisons: {version: 2, cycle_used: 200},
      cursor: 'saved-listing-page', pages: 33};
    f.mutate(saved => {saved.job = copy(listing);});
    const start = f.dependencies.history.start;
    f.dependencies.history.start = async (...args) => {
      assert.deepEqual(f.state().job, listing);
      return start(...args);
    };
    const result = await f.complete();
    assert.equal(result.state, 'complete', reason);
    assert.equal(result.background_monitoring.reason, null);
    assert.equal(f.calls.filter(call => call === 'history.start').length, 1);
    assert.equal(f.calls.includes('history.resume'), false);
    assert.equal(f.state().job.kind, 'rental_prices');
  }
});

test('automatic budget pauses never bypass manual control, Stop, live work, or invalid leases', async () => {
  const changes = [{startup_comparisons: undefined}, {startup_comparisons: {version: 1}},
    {startup_comparisons: {version: 2, manual_control: true}}, {reason: 'stopped_by_you'}, {stop_requested: true},
    {kind: 'rental_prices'}, {kind: 'collect'}, {state: 'running'}, {state: 'queued'},
    {lease_until: START + 300000}, {lease_until: -1}, {lease_until: '0'}, {lease_until: 0.5}];
  for (const reason of ['comparison_cycle_limit', 'monitoring_reserve']) for (const change of changes) {
    const f = fixture(), listing = {id: 81, kind: 'prices', state: 'partial', reason, lease_until: 0,
      invocation_deadline: START + 300000, startup_comparisons: {version: 2, cycle_used: 200}, ...change};
    f.mutate(saved => {saved.job = copy(listing);});
    const result = await f.complete();
    assert.ok(['partial', 'blocked'].includes(result.state), `${reason}/${JSON.stringify(change)}`);
    assert.equal(result.background_monitoring.reason, 'collection_running');
    assert.equal(f.calls.some(call => /^history\./.test(call)), false);
    assert.deepEqual(f.state().job, listing);
  }
});

test('a listing interrupted before saving its expired invocation can yield without changing its raw checkpoint', async () => {
  for (const state of ['running', 'queued']) for (const lease_until of [0, START - 1]) {
    const f = fixture(), listing = {id: 81, kind: 'prices', state, reason: null, lease_until,
      invocation_deadline: START, cursor: 'saved-listing-page', pages: 33};
    f.mutate(saved => {saved.job = copy(listing);});
    const start = f.dependencies.history.start;
    f.dependencies.history.start = async (...args) => {
      assert.deepEqual(f.state().job, listing);
      return start(...args);
    };
    const result = await f.complete();
    assert.equal(result.state, 'complete', `${state}/${lease_until}`);
    assert.equal(f.calls.filter(call => call === 'history.start').length, 1);
    assert.equal(f.calls.includes('history.resume'), false);
  }
});

test('foreign running listing scans require a valid expired invocation and lease before yielding', async () => {
  const changes = [
    ...[undefined, null, 0, -1, 1.5, String(START - 1), START + 60000].map(invocation_deadline => ({invocation_deadline})),
    {lease_until: START + 60000}, {lease_until: -1}, {lease_until: '0'}, {lease_until: 1.5},
    {reason: 'stopped_by_you'}, {stop_requested: true}, {kind: 'rental_prices'}, {kind: 'collect'},
  ];
  for (const state of ['running', 'queued']) for (const change of changes) {
    const f = fixture(), listing = {id: 81, kind: 'prices', state, reason: null,
      lease_until: 0, invocation_deadline: START - 1, ...change};
    f.mutate(saved => {saved.job = copy(listing);});
    const result = await f.complete();
    assert.ok(['partial', 'blocked'].includes(result.state), `${state}/${JSON.stringify(change)}`);
    assert.equal(result.background_monitoring.reason, 'collection_running');
    assert.equal(f.calls.some(call => /^history\./.test(call)), false);
    assert.deepEqual(f.state().job, listing);
  }
});

test('a foreground gift refresh is waited for rather than joined or stepped', async () => {
  const f = fixture(); f.mutate(saved => {saved.gift_refresh = {run: {id: 81, wallet: address(1), session_id: 'foreground', state: 'running', deadline: START + 30000}};});
  const result = await f.tick(); assert.equal(result.state, 'waiting');
  assert.equal(result.background_monitoring.reason, 'gift_update_running'); assert.equal(f.calls.some(c => /^gifts\./.test(c)), false);
  assert.equal((await f.tick(OTHER)).state, 'waiting');
  f.advance(31000); await f.tick(); assert.equal(f.calls.filter(c => c === 'gifts.start').length, 1);
});

test('a gift-start race joining somebody else’s refresh is rejected before stepping it', async () => {
  const f = fixture(), original = f.dependencies.gifts.start;
  f.dependencies.gifts.start = async (...args) => {const result = await original(...args); f.mutate(saved => {saved.gift_refresh.run.session_id = 'foreground';}); return result;};
  const result = await f.tick(); assert.equal(result.state, 'blocked'); assert.equal(result.background_monitoring.reason, 'gift_refresh_changed');
  assert.equal(f.calls.includes('gifts.step'), false);
});

test('history selection changed by the user is not resumed', async () => {
  const f = fixture(); await f.until('history_poll');
  f.mutate(saved => {saved.job.id = 99; saved.job.kind = 'prices';});
  const result = await f.tick(); assert.equal(result.state, 'blocked'); assert.equal(result.background_monitoring.reason, 'history_changed');
  assert.equal(f.calls.includes('history.resume'), false); assert.equal(f.calls.includes('history.step'), false);
});

test('history can resume only its own bounded traversal, and never an explicit user Stop', async () => {
  const f = fixture(); await f.until('history_poll');
  f.mutate(saved => {saved.job.state = 'partial'; saved.job.reason = 'duration_limit';});
  const result = await f.tick(); assert.equal(result.state, 'running'); assert.equal(f.calls.filter(c => c === 'history.resume').length, 1);
  f.mutate(saved => {saved.job.state = 'partial'; saved.job.reason = 'stopped_by_you'; saved.job.stop_requested = true;});
  await f.tick(); const finished = await f.tick(); assert.equal(finished.state, 'partial');
  assert.equal(finished.background_monitoring.reason, 'history_stopped'); assert.equal(f.calls.filter(c => c === 'history.resume').length, 1);
  assert.equal(f.calls.includes('rules.evaluate'), true);
});

test('partial gift checks and failed history still evaluate saved evidence without claiming successful completion', async () => {
  const f = fixture(), original = f.dependencies.gifts.step;
  f.dependencies.gifts.step = async (...args) => {const result = await original(...args); result.run.state = 'partial';
    f.mutate(saved => {saved.gift_refresh.run.state = 'partial';}); return result;};
  await f.until('history_poll'); f.mutate(saved => {saved.job.state = 'failed';});
  await f.tick(); const result = await f.tick(); assert.equal(result.state, 'partial');
  assert.equal(result.background_monitoring.last_success_at, null); assert.equal(f.calls.includes('rules.evaluate'), true);
});

test('provider deadlines are respected and a wait past the run deadline becomes a partial evaluation', async () => {
  const f = fixture(); await f.until('history_poll');
  f.mutate(saved => {saved.job.next_allowed_at = f.at() + 5000;});
  const waiting = await f.tick(); assert.equal(waiting.state, 'waiting'); assert.equal(f.calls.includes('history.step'), false);
  await f.tick(); assert.equal(f.calls.includes('history.step'), false);
  f.advance(5001); f.mutate(saved => {saved.job.next_allowed_at = START + LIMITS.run_ms + 1000;});
  await f.tick(); const result = await f.tick(); assert.equal(result.state, 'partial');
  assert.equal(result.background_monitoring.reason, 'history_partial'); assert.equal(f.calls.includes('rules.evaluate'), true);
});

test('history request allowance prevents the next provider step but still evaluates partial evidence', async () => {
  const f = fixture(); await f.until('history_poll');
  f.mutate(saved => {saved.background_monitoring.run.history_steps = LIMITS.history_steps;});
  await f.tick(); const result = await f.tick(); assert.equal(result.state, 'partial');
  assert.equal(result.background_monitoring.reason, 'history_limit'); assert.equal(f.calls.includes('history.step'), false);
  assert.equal(f.calls.includes('rules.evaluate'), true);
});

test('only the acknowledged prior worker history cursor carries over, followed by a fresh coverage job', async () => {
  const f = fixture(); await f.until('history_poll');
  f.mutate(saved => {saved.background_monitoring.run.history_steps = LIMITS.history_steps;
    saved.job.state = 'partial'; saved.job.reason = 'invocation_limit';});
  await f.tick(); assert.equal((await f.tick()).state, 'partial'); const old = f.state().job.id;
  f.advance(LIMITS.cadence_ms); await f.until('history_poll');
  assert.equal(f.state().background_monitoring.run.history_job_id, old);
  assert.equal(f.calls.filter(c => c === 'history.start').length, 1);
  const result = await f.complete(); assert.equal(result.state, 'complete');
  assert.equal(f.calls.filter(c => c === 'history.resume').length, 1);
  assert.equal(f.calls.filter(c => c === 'history.start').length, 2);
  assert.notEqual(f.state().job.id, old);
  assert.ok(Date.parse(f.state().job.created_at) >= f.state().background_monitoring.run.history_after_at);
});

test('a stopped prior worker history is not silently resumed or replaced in the next cycle', async () => {
  const f = fixture(); await f.until('history_poll');
  f.mutate(saved => {saved.job.state = 'partial'; saved.job.reason = 'stopped_by_you'; saved.job.stop_requested = true;});
  await f.tick(); await f.tick(); const id = f.state().job.id;
  f.advance(LIMITS.cadence_ms); const result = await f.complete();
  assert.equal(result.state, 'partial'); assert.equal(result.background_monitoring.reason, 'collection_running');
  assert.equal(f.state().job.id, id); assert.equal(f.calls.filter(c => c === 'history.start').length, 1);
  assert.equal(f.calls.includes('history.resume'), false);
});

test('an acknowledged legacy or changed-target worker history starts a fresh bounded scope instead of resuming broad work',async()=>{
  for(const legacy of [true,false]) {
    const f=fixture();await f.until('history_poll');
    f.mutate(saved=>{saved.background_monitoring.run.history_steps=LIMITS.history_steps;
      saved.job.state='partial';saved.job.reason='invocation_limit';
      if(legacy)delete saved.job.background_history;else saved.job.background_history.targets=[address(2)];});
    await f.tick();await f.tick();const old=f.state().job.id;
    f.advance(LIMITS.cadence_ms);await f.until('history_poll');
    assert.notEqual(f.state().job.id,old);assert.equal(f.calls.filter(c=>c==='history.start').length,2);
    assert.equal(f.calls.includes('history.resume'),false);
    assert.deepEqual(f.state().job.background_history.targets,[address(2),address(3)]);
  }
});

test('an explicitly stopped legacy worker history cannot be replaced for missing scope metadata',async()=>{
  const f=fixture();await f.until('history_poll');
  f.mutate(saved=>{delete saved.job.background_history;saved.job.state='partial';saved.job.reason='stopped_by_you';saved.job.stop_requested=true;});
  await f.tick();await f.tick();const old=f.state().job.id;f.advance(LIMITS.cadence_ms);
  const result=await f.complete();assert.equal(result.background_monitoring.reason,'collection_running');
  assert.equal(f.state().job.id,old);assert.equal(f.calls.filter(c=>c==='history.start').length,1);
});

test('an obsolete monitored portfolio cursor is blocked once and the next cycle starts a fresh history scan',async()=>{
  const f=fixture();await f.until('history_poll');const old=f.state().job.id;
  const step=f.dependencies.history.step;
  f.dependencies.history.step=async()=>{
    f.mutate(saved=>{saved.job.state='failed';saved.job.reason='background_scope_changed';});
    return {job:f.state().job};
  };
  const blocked=await f.tick();assert.equal(blocked.state,'blocked');assert.equal(blocked.background_monitoring.reason,'scope_changed');
  f.dependencies.history.step=step;f.advance(LIMITS.cadence_ms);await f.until('history_poll');
  assert.notEqual(f.state().job.id,old);assert.equal(f.calls.filter(c=>c==='history.start').length,2);
  assert.equal(f.calls.includes('history.resume'),false);
});

test('overall deadline stops work and never invents a last successful check', async () => {
  const f = fixture(); await f.tick(); f.advance(LIMITS.run_ms);
  const result = await f.tick(); assert.equal(result.state, 'partial'); assert.equal(result.background_monitoring.reason, 'run_deadline');
  assert.equal(result.background_monitoring.last_success_at, null); assert.equal(f.calls.includes('gifts.step'), false);
});

test('scope change stops before the next provider request or evaluation', async () => {
  const f = fixture(); await f.tick(); f.changeScope({credential_version: 2});
  const result = await f.tick(); assert.equal(result.state, 'blocked'); assert.equal(result.background_monitoring.reason, 'scope_changed');
  assert.equal(f.calls.includes('gifts.step'), false); assert.equal(f.calls.includes('rules.evaluate'), false);
});

test('wallet change records only blocked metadata with the current wallet fence and resets success for the new scope', async () => {
  const f = fixture(); await f.complete(); f.advance(LIMITS.cadence_ms); await f.tick();
  f.changeScope({wallet: address(4), wallet_revision: 8}); f.policy.wallet = address(4);
  const result = await f.tick(); assert.equal(result.state, 'blocked'); assert.equal(result.background_monitoring.reason, 'scope_changed');
  const steps = f.calls.filter(c => c === 'gifts.step').length;
  assert.equal(steps, 2); f.advance(LIMITS.cadence_ms); await f.tick();
  assert.equal(f.state().background_monitoring.last_success_at, null);
  assert.equal(f.state().background_monitoring.run.previous_history_job_id, null);
});

test('provider-boundary pause rejection is reflected as paused rather than failed', async () => {
  const f = fixture(); await f.tick();
  f.dependencies.gifts.step = async () => {throw Object.assign(new Error('paused'), {code: 'BACKGROUND_PAUSED'});};
  const result = await f.tick(); assert.equal(result.state, 'paused'); assert.equal(result.background_monitoring.reason, 'monitoring_paused');
});

test('clock, corrupted checkpoints and runner IDs fail closed', async () => {
  const f = fixture(); await assert.rejects(f.tick('invalid'), /BACKGROUND_RUNNER_INVALID/);
  assert.deepEqual(f.calls, []); await f.tick();
  f.mutate(saved => {saved.background_monitoring.run.deadline += 1;});
  await assert.rejects(f.tick(), /BACKGROUND_STATE_INVALID/);
  const g = fixture(); g.dependencies.clock = async () => NaN; await assert.rejects(g.tick(), /BACKGROUND_CLOCK_INVALID/);
});

test('metadata and read-only status disclose no wallet, session, job, lease, policy or credentials', async () => {
  const f = fixture(); await f.complete(); const before = f.revision(), calls = f.calls.length;
  const result = await f.status(), projected = projectBackgroundMonitoring(f.state().background_monitoring, f.at());
  assert.deepEqual(projected, result.background_monitoring); assert.equal(f.revision(), before); assert.equal(f.calls.length, calls);
  for (const secret of [address(1), RUNNER, 'credential_version', 'session_id', 'history_job_id', 'lease', 'targets']) assert.equal(JSON.stringify(result).includes(secret), false, secret);
  assert.equal(projectBackgroundMonitoring(null), null);
});

test('running status expires after activity, respects provider waits and never extends the run deadline',async()=>{
  const f=fixture();await f.tick();
  const stamp=value=>new Date(value).toISOString();
  const before=f.revision(),calls=f.calls.length;
  let result=await f.status();
  assert.equal(result.background_monitoring.activity_expires_at,stamp(f.at()+60000));
  assert.equal(result.background_monitoring.run_deadline_at,stamp(START+LIMITS.run_ms));
  f.advance(60001);result=await f.status();
  assert.equal(result.background_monitoring.activity_expires_at,stamp(START+60000),'reads must not renew activity');
  assert.equal(f.revision(),before);assert.equal(f.calls.length,calls);
  f.mutate(saved=>{const run=saved.background_monitoring.run;run.next_action_at=f.at()+300000;
    run.lease={token:`${RUNNER}:2`,until:f.at()+120000};});
  result=await f.status();
  assert.equal(result.retry_at,stamp(f.at()+300000));
  assert.equal(result.background_monitoring.activity_expires_at,stamp(f.at()+360000));
  f.mutate(saved=>{saved.background_monitoring.run.lease.until=START+LIMITS.run_ms+120000;});
  result=await f.status();
  assert.equal(result.background_monitoring.activity_expires_at,stamp(START+LIMITS.run_ms));
  f.advance(LIMITS.run_ms);result=await f.status();
  assert.equal(result.state,'partial');assert.equal(result.background_monitoring.reason,'run_deadline');
  assert.equal(f.state().background_monitoring.state,'running','status leaves the recovery checkpoint untouched');
  for(const privateField of ['session_id','history_job_id','lease','targets',RUNNER,address(1)])
    assert.equal(JSON.stringify(result).includes(privateField),false);
});

test('recovery status acknowledges a claimed runner but not the preceding completed cycle',async()=>{
  const f=fixture(),worker=createBackgroundMonitoringWorker(f.dependencies);
  assert.equal((await worker.status({runner_id:RUNNER})).runner_acknowledged,false);
  await f.complete();
  const before=f.revision(),calls=f.calls.length;
  assert.equal((await worker.status({runner_id:RUNNER})).runner_acknowledged,true);
  const previous=await worker.status({runner_id:OTHER});
  assert.equal(previous.state,'complete');assert.equal(previous.runner_acknowledged,false);
  assert.equal(f.revision(),before);assert.equal(f.calls.length,calls);
  f.advance(LIMITS.cadence_ms);await f.tick();await f.tick(OTHER);
  assert.equal((await worker.status({runner_id:OTHER})).runner_acknowledged,true);
  assert.equal((await worker.status({runner_id:'c'.repeat(64)})).runner_acknowledged,false);
  assert.equal(JSON.stringify(previous).includes(RUNNER),false);
  await assert.rejects(()=>worker.status({runner_id:'invalid'}),/BACKGROUND_RUNNER_INVALID/);
  f.mutate(saved=>{delete saved.background_monitoring.run.last_runner_id;});
  assert.equal((await worker.status({runner_id:RUNNER})).runner_acknowledged,true,'legacy run identity remains known');
});

async function preClaimTerminalFixture(reason) {
  const f=fixture();
  if(reason==='history_start_uncertain') {
    await f.until('history_start');
    f.mutate(saved=>{const run=saved.background_monitoring.run;run.intent='history_start';
      run.lease={token:`${RUNNER}:9`,until:f.at()+1000};});
    f.advance(1001);
  } else {
    await f.tick();
    if(reason==='scope_changed')f.changeScope({credential_version:2});
    else f.advance(LIMITS.run_ms);
  }
  return f;
}

test('lost terminal responses before a new claim recover each committed outcome without extra provider work',async()=>{
  for(const reason of ['run_deadline','scope_changed','history_start_uncertain']) {
    const f=await preClaimTerminalFixture(reason),worker=createBackgroundMonitoringWorker(f.dependencies);
    const before=f.state().background_monitoring,revision=f.revision(),calls=f.calls.length,inputs=[];
    const api={getFiles:async()=>({canonical_modules:{'lib/private-config':'export const ownerTelegramId=42;','lib/runtime':
      'export const PRIVATE_BACKGROUND_MONITORING_VERSION=1;\nexport const PRIVATE_BACKGROUND_SCOPED_HISTORY_VERSION=1;\nexport const PRIVATE_BACKGROUND_PERSONAL_ANALYTICS_VERSION=1;\nexport function createPrivateBackgroundMonitoringAccess() {}'}}),
      runFunction:async(_sources,input)=>{
        inputs.push({...input});
        if(input.status_only)return {result:await worker.status(input)};
        const result=await worker.tick(input);assert.equal(result.background_monitoring.reason,reason);
        throw new MonitoringAdminError('network_error','tick');
      }};
    const result=await runBackgroundMonitoring({api,enabled:true,random:()=>OTHER,
      now:f.at,monotonic:()=>f.at()-START,sleep:async ms=>f.advance(ms)});
    assert.equal(result.state,reason==='run_deadline'?'partial':'blocked',reason);
    assert.deepEqual(inputs,[{runner_id:OTHER},{runner_id:OTHER,status_only:true}]);
    assert.equal(f.revision(),revision+1);assert.equal(f.calls.length,calls);
    const after=f.state().background_monitoring;
    assert.equal(after.run.last_runner_id,OTHER);assert.equal(after.reason,reason);
    for(const key of ['id','started_at','deadline','claim_generation'])assert.equal(after.run[key],before.run[key]);
    assert.equal(after.next_check_at,before.next_check_at);assert.equal(after.last_started_at,before.last_started_at);
    assert.equal((await worker.status({runner_id:OTHER})).runner_acknowledged,true);
  }
});

test('intermediate terminal writes are not acknowledged before a manual or overdue continuation claims its run',async()=>{
  for(const reason of ['run_deadline','scope_changed','history_start_uncertain'])for(const retry of [true,false]) {
    const f=await preClaimTerminalFixture(reason),worker=createBackgroundMonitoringWorker(f.dependencies);
    if(!retry)f.advance(LIMITS.cadence_ms);
    const committed=deferred(),release=deferred(),append=f.repository.append;let intercepted=false;
    f.repository.append=async(...args)=>{
      const result=await append(...args);
      if(result&&!intercepted&&args[1].state.background_monitoring.reason===reason) {
        intercepted=true;committed.resolve();await release.promise;
      }
      return result;
    };
    const pending=worker.tick({runner_id:OTHER,retry});
    await committed.promise;
    try {
      const status=await worker.status({runner_id:OTHER});
      assert.equal(status.runner_acknowledged,false,`${reason}, retry=${retry}`);
      assert.equal(f.state().background_monitoring.run.last_runner_id,RUNNER);
    } finally {release.resolve();}
    await pending;
    assert.equal((await worker.status({runner_id:OTHER})).runner_acknowledged,true);
  }
});

test('read-only no-due terminal replies and active waits cannot stamp a new runner acknowledgement',async()=>{
  for(const mode of ['complete','partial','blocked','busy','waiting']) {
    const f=fixture(),worker=createBackgroundMonitoringWorker(f.dependencies);
    if(['complete','partial','blocked'].includes(mode)) {
      await f.complete();
      if(mode!=='complete')f.mutate(saved=>{saved.background_monitoring.state=mode;});
    } else {
      await f.tick();
      f.mutate(saved=>{const run=saved.background_monitoring.run;
        if(mode==='busy')run.lease={token:`${RUNNER}:9`,until:f.at()+1000};else run.next_action_at=f.at()+1000;});
    }
    const before=f.state(),revision=f.revision(),calls=f.calls.length;
    assert.equal((await worker.tick({runner_id:OTHER})).state,mode);
    assert.equal((await worker.status({runner_id:OTHER})).runner_acknowledged,false);
    assert.equal(f.revision(),revision);assert.equal(f.calls.length,calls);assert.deepEqual(f.state(),before);
  }
});

test('a separate preparation job resumes after the old five-minute window without repeating monitoring work',async()=>{
  const f=fixture();await f.complete();f.advance(360000);const before=f.state(),revision=f.revision(),calls=f.calls.length,received=[];
  f.dependencies.assertScopeReadOnly=async scope=>assert.deepEqual(scope,f.scope());
  f.dependencies.dashboard={version:1,job_version:1,advanceJob:async context=>{received.push(context);return {version:1,state:'pending',generation:'c'.repeat(64),
    phase:'ingest',step:16,processed:65536,owned_processed:0};},confirmJob:async()=>{throw Error('NOT_EXPECTED');}};
  const result=await createBackgroundMonitoringWorker(f.dependencies).preparationTick({runner_id:OTHER});
  assert.equal(result.state,'pending');assert.equal(result.run_id,before.background_monitoring.run.id);
  assert.equal(received[0].run_id,before.background_monitoring.run.id);assert.equal(received[0].preparation_job,true);
  assert.equal(received[0].deadline,f.at()+25000);assert.equal(received[0].cycle_completed_at,before.background_monitoring.last_finished_at);
  assert.equal(f.revision(),revision);assert.equal(f.calls.length,calls);assert.deepEqual(f.state(),before);
});

async function preparedJobFixture(storageVersion,f=fixture()){
 await f.complete();const completed=Date.parse(f.state().background_monitoring.last_finished_at);f.advance(2500);const phases={},order=storageVersion===10
  ?['initialize','ingest','context-ready','count-input','count-groups','price-input','price-groups','trees','cleanup','owned','reduce','publish','publication','confirmation']
  :['initialize','ingest','context-ready','owned','price-input','price-groups','count-input','count-groups','trees','cleanup','reduce','publish','publication','confirmation'];
 order.forEach((phase,i)=>{phases[phase]={at:new Date(completed+i*100).toISOString(),step:i+1,actor:'automatic'};});
 const value={version:1,state:'prepared',generation:'c'.repeat(64),phase:'ready',step:99,processed:1800,owned_processed:1800,confirmed_at:new Date(f.at()).toISOString(),preparation_evidence:{version:1,...(storageVersion===undefined?{}:{storage_version:storageVersion}),job_generation:'c'.repeat(64),cycle_id:f.state().background_monitoring.run.id,confirmed_at:new Date(f.at()).toISOString(),automatic:true,phase_evidence_complete:true,phases}};
 f.dependencies.assertScopeReadOnly=async scope=>assert.deepEqual(scope,f.scope());f.dependencies.dashboard={version:1,job_version:1,advanceJob:async()=>value,confirmJob:async()=>value};return {f,value};
}
test('worker validates versioned storage10 and legacy phase proofs without changing monitoring state',async()=>{
 for(const version of [undefined,6,7,8,9,10]){const {f}=await preparedJobFixture(version),before=f.state(),revision=f.revision(),calls=f.calls.length,result=await createBackgroundMonitoringWorker(f.dependencies).preparationTick({runner_id:OTHER},true);assert.equal(result.state,'prepared');assert.deepEqual(f.state(),before);assert.equal(f.revision(),revision);assert.equal(f.calls.length,calls);}
});
test('worker accepts a prior catch-up checkpoint with its original dates and requires new publication and confirmation',async()=>{
 const {f,value}=await preparedJobFixture(10),proof=value.preparation_evidence,completed=Date.parse(f.state().background_monitoring.last_finished_at),
   resume={cycle_id:'d'.repeat(64)+':1',at:new Date(completed+100).toISOString(),step:2};
 proof.resumed_from=resume;
 proof.phases.initialize.at=new Date(completed-1000).toISOString();
 proof.phases.ingest.at=new Date(completed-500).toISOString();
 const worker=createBackgroundMonitoringWorker(f.dependencies);
 assert.deepEqual((await worker.preparationTick({runner_id:OTHER},true)).preparation_evidence.resumed_from,resume);
 proof.resumed_from={...resume,step:proof.phases.publication.step};
 await assert.rejects(worker.preparationTick({runner_id:OTHER},true),error=>error.code==='BACKGROUND_PREWARM_PROGRESS_INVALID');
});
test('worker rejects relabeled, unknown and unordered versioned preparation evidence',async()=>{
 for(const change of [value=>{value.preparation_evidence.storage_version=9;},value=>{value.preparation_evidence.storage_version=11;},value=>{delete value.preparation_evidence.storage_version;},value=>{value.preparation_evidence.phases.unknown={at:value.confirmed_at,step:1,actor:'automatic'};},value=>{for(const point of Object.values(value.preparation_evidence.phases))point.at=value.confirmed_at;value.preparation_evidence.phases.owned.step=1;}]){
  const {f,value}=await preparedJobFixture(10),before=f.state();change(value);await assert.rejects(createBackgroundMonitoringWorker(f.dependencies).preparationTick({runner_id:OTHER},true),error=>['BACKGROUND_PREWARM_CONFIRMATION_FAILED','BACKGROUND_PREWARM_PROGRESS_INVALID'].includes(error.code));assert.deepEqual(f.state(),before);
 }
});

test('worker verifies only the current-cycle phases after reusing a prior preparation checkpoint',async()=>{
  for(const mode of ['unchanged','owned_delta','history_repeat','history_index']){
    const {f,value}=await preparedJobFixture(10),before=f.state(),proof=value.preparation_evidence,
      phases=[...(mode.startsWith('history_')?['history-delta']:[]),...(mode==='unchanged'?[]:['owned']),'reduce','publish','publication','confirmation'];
    proof.phases=Object.fromEntries(phases.map(phase=>[phase,proof.phases[phase==='history-delta'?'ingest':phase]]));
    proof.reused_inputs={mode,cycle_id:'d'.repeat(64)+':1',confirmed_at:new Date(Date.parse(before.background_monitoring.last_finished_at)-1000).toISOString(),through:100};
    value.processed=mode.startsWith('history_')?2:0;value.owned_processed=mode==='unchanged'?0:4;
    const worker=createBackgroundMonitoringWorker(f.dependencies);
    assert.equal((await worker.preparationTick({runner_id:OTHER},true)).state,'prepared');
    proof.reused_inputs.confirmed_at=value.confirmed_at;
    await assert.rejects(worker.preparationTick({runner_id:OTHER},true),{code:'BACKGROUND_PREWARM_CONFIRMATION_FAILED'});
    assert.deepEqual(f.state(),before);
  }
});

test('driver reconciles a lost committed history response and completes without replaying history or requesting a wallet',async()=>{
  const f=fixture(),worker=createBackgroundMonitoringWorker(f.dependencies),inputs=[],output=[];
  let lost=false;
  const api={getFiles:async()=>({canonical_modules:{'lib/private-config':'export const ownerTelegramId=42;','lib/runtime':
    'export const PRIVATE_BACKGROUND_MONITORING_VERSION=1;\nexport const PRIVATE_BACKGROUND_SCOPED_HISTORY_VERSION=1;\nexport const PRIVATE_BACKGROUND_PERSONAL_ANALYTICS_VERSION=1;\nexport function createPrivateBackgroundMonitoringAccess() {}'}}),
    runFunction:async(_sources,input)=>{
      inputs.push({...input});
      if(input.status_only)return {result:await worker.status(input)};
      const result=await worker.tick(input);
      if(!lost&&f.calls.includes('history.step')){lost=true;throw new MonitoringAdminError('network_error','tick');}
      return {result};
    }};
  const result=await runBackgroundMonitoring({api,enabled:true,retry:true,random:()=>RUNNER,
    now:f.at,monotonic:()=>f.at()-START,sleep:async ms=>f.advance(ms),emit:value=>output.push(value)});
  assert.equal(result.state,'complete');assert.equal(lost,true);
  assert.equal(inputs.filter(input=>input.status_only).length,1);
  assert.equal(inputs.filter(input=>input.retry).length,1);
  assert.equal(f.calls.filter(call=>call==='gifts.start').length,1);
  assert.equal(f.calls.filter(call=>call==='history.start').length,1);
  assert.equal(f.calls.filter(call=>call==='history.step').length,2);
  assert.equal(f.calls.filter(call=>call==='rules.evaluate').length,1);
  assert.equal(f.state().background_monitoring.state,'complete');
  assert.equal(output.filter(item=>item.state==='recovering').length,1);
  assert.equal(JSON.stringify(output).includes(RUNNER),false);
});

test('a delayed old runner cannot acknowledge or overwrite a newer lease', async () => {
  const f = fixture(), wait = deferred(), original = f.dependencies.gifts.start;
  f.dependencies.gifts.start = async (...args) => {const result = await original(...args); await wait.promise; return result;};
  const first = f.tick();
  for (let n = 0; n < 10 && !f.state().gift_refresh; n++) await new Promise(resolve => setImmediate(resolve));
  f.advance(LIMITS.lease_ms + 1); const replacement = await f.tick(OTHER);
  assert.equal(replacement.state, 'running'); const revision = f.revision();
  wait.resolve(); await first; assert.equal(f.revision(), revision);
  assert.equal(f.calls.filter(c => c === 'gifts.start').length, 1);
});

test('continuation hands off a full history segment without changing the cycle or admitting its old runner', async () => {
  const f = fixture({continuations: true}); await f.until('history_poll');
  f.mutate(saved => {saved.background_monitoring.run.history_steps = LIMITS.history_steps;});
  const before = f.state().background_monitoring.run;
  const pending = await f.tick(); assert.equal(pending.state, 'partial'); assert.equal(pending.continuation_pending, true);
  assert.equal(f.state().background_monitoring.state, 'running');
  assert.equal(f.state().background_monitoring.run.stage, 'history_poll');
  assert.equal(f.state().background_monitoring.run.lease, null);
  assert.equal(pending.background_monitoring.last_finished_at, null);
  const revision = f.revision(), calls = f.calls.length;
  assert.equal((await f.tick(OTHER)).continuation_pending, true);
  f.advance(LIMITS.continuation_retry_ms);
  assert.equal((await f.tick()).continuation_pending, true);
  assert.equal(f.revision(), revision); assert.equal(f.calls.length, calls);
  assert.equal((await f.tick(OTHER)).state, 'running');
  const after = f.state().background_monitoring.run;
  for (const key of ['id', 'session_id', 'started_at', 'history_after_at', 'gift_run_id', 'history_job_id'])
    assert.equal(after[key], before[key], key);
  assert.deepEqual(after.scope, before.scope); assert.deepEqual(after.targets, before.targets);
  assert.equal(after.continuation.segment, 2); assert.equal(after.history_steps, 101);
  assert.equal(after.continuation.history_steps_base, 100);
  assert.ok(after.claim_generation > before.claim_generation);
  assert.equal(after.last_runner_id, OTHER);
  assert.equal(f.calls.filter(call => call === 'gifts.start').length, 1);
  assert.equal(f.calls.filter(call => call === 'history.start').length, 1);
});

test('yield-only is a provider-free checkpoint and cannot create, revive or bypass an active lease', async () => {
  for (const mode of ['empty', 'legacy', 'complete', 'live', 'ready']) {
    const f = fixture({continuations: mode !== 'legacy'}), worker = createBackgroundMonitoringWorker(f.dependencies);
    if (mode === 'complete') await f.complete();
    else if (mode !== 'empty') await f.until('history_poll');
    if (mode === 'live') f.mutate(saved => {saved.background_monitoring.run.lease = {token: `${RUNNER}:99`, until: f.at() + 10000};});
    const before = f.state(), revision = f.revision(), calls = f.calls.length;
    const result = await worker.tick({runner_id: RUNNER, yield_only: true});
    assert.equal(f.calls.length, calls, mode);
    if (mode === 'ready') {
      assert.equal(result.continuation_pending, true); assert.equal(f.revision(), revision + 1);
      assert.deepEqual(f.state().job, before.job);
      assert.equal(f.state().background_monitoring.run.history_steps, before.background_monitoring.run.history_steps);
    } else {
      assert.deepEqual(f.state(), before, mode); assert.equal(f.revision(), revision);
      if (mode === 'live') assert.equal(result.state, 'busy');
    }
  }
});

test('a committed handoff survives a lost response and read-only recovery acknowledges only its runner', async () => {
  const f = fixture({continuations: true}); await f.until('history_poll');
  const worker = createBackgroundMonitoringWorker(f.dependencies), append = f.repository.append;
  f.repository.append = async (...args) => {
    const committed = await append(...args);
    if (committed && args[1].state.background_monitoring.run.continuation.pending) throw new MonitoringAdminError('network_error', 'tick');
    return committed;
  };
  await assert.rejects(worker.tick({runner_id: RUNNER, yield_only: true}), error => error instanceof MonitoringAdminError);
  const revision = f.revision(), calls = f.calls.length;
  const saved = await worker.status({runner_id: RUNNER});
  assert.equal(saved.continuation_pending, true); assert.equal(saved.runner_acknowledged, true);
  assert.equal((await worker.status({runner_id: OTHER})).runner_acknowledged, false);
  assert.equal((await f.tick()).continuation_pending, true);
  assert.equal(f.revision(), revision); assert.equal(f.calls.length, calls);
});

test('expired segments resume on the next scheduled runner without extending cycle identity or six-hour cadence', async () => {
  for (const previousOwnerReturns of [false, true]) {
    const f = fixture({continuations: true}); await f.until('history_poll');
    const original = f.state().background_monitoring;
    f.advance(original.run.deadline + 1 - f.at());
    if (previousOwnerReturns) {
      assert.equal((await f.tick()).continuation_pending, true);
      f.advance(LIMITS.continuation_retry_ms);
    }
    assert.equal((await f.tick(OTHER)).state, 'running');
    const resumed = f.state().background_monitoring;
    assert.equal(resumed.run.id, original.run.id); assert.equal(resumed.run.continuation.segment, 2);
    assert.equal(resumed.run.started_at, original.run.started_at);
    assert.equal(resumed.run.deadline, f.at() + LIMITS.run_ms);
    assert.equal(resumed.next_check_at, original.next_check_at);
    assert.equal(f.calls.filter(call => call === 'history.resume').length, 1);
  }
});

test('pending continuation preserves provider waits and expires at the absolute cycle boundary', async () => {
  const f = fixture({continuations: true}); await f.until('history_poll');
  f.mutate(saved => {saved.job.next_allowed_at = START + LIMITS.run_ms + 60000;});
  const pending = await f.tick(); assert.equal(pending.continuation_pending, true);
  const calls = f.calls.length, revision = f.revision();
  f.advance(LIMITS.run_ms); assert.equal((await f.tick(OTHER)).continuation_pending, true);
  assert.equal(f.calls.length, calls); assert.equal(f.revision(), revision);
  // Even a corrupt/outdated provider wait beyond the hard age cannot keep an
  // otherwise valid continuation alive indefinitely or extend the public ETA.
  f.mutate(saved => {saved.background_monitoring.run.next_action_at = START + LIMITS.continuation_cycle_ms + 86400000;});
  assert.equal((await f.status()).retry_at, new Date(START + LIMITS.continuation_cycle_ms).toISOString());
  f.advance(START + LIMITS.continuation_cycle_ms - f.at());
  const publicExpired = await f.status();
  assert.equal(publicExpired.continuation_pending, undefined);
  assert.equal(publicExpired.background_monitoring.continuation_pending, undefined);
  assert.equal(publicExpired.background_monitoring.reason, 'run_deadline');
  assert.equal(publicExpired.retry_at, new Date(START + LIMITS.cadence_ms).toISOString());
  const expired = await f.tick(OTHER);
  assert.equal(expired.state, 'partial'); assert.equal(expired.continuation_pending, undefined);
  assert.equal(expired.background_monitoring.reason, 'run_deadline');
  assert.equal(f.state().background_monitoring.run.stage, 'done'); assert.equal(f.calls.length, calls);
});

test('continuation has at most twelve segments even when runners repeatedly hand off early', async () => {
  const f = fixture({continuations: true}); await f.until('history_poll');
  f.dependencies.history.step = async () => ({job: f.state().job});
  const worker = createBackgroundMonitoringWorker(f.dependencies);
  let runner = RUNNER;
  for (let segment = 1; segment <= LIMITS.continuation_segments; segment++) {
    const result = await worker.tick({runner_id: runner, yield_only: true});
    assert.equal(f.state().background_monitoring.run.continuation.segment, segment);
    if (segment === LIMITS.continuation_segments) {
      assert.equal(result.state, 'partial'); assert.equal(result.continuation_pending, undefined);
      assert.equal(result.background_monitoring.reason, 'history_limit');
    } else {
      assert.equal(result.continuation_pending, true); f.advance(LIMITS.continuation_retry_ms);
      runner = (segment + 1).toString(16).padStart(64, '0');
      assert.equal((await f.tick(runner)).state, 'running');
    }
  }
  assert.equal(f.calls.includes('rules.evaluate'), false);
});

test('continuation refuses changed authorization, rules, exact history jobs, stopped work and target metadata', async () => {
  for (const mode of ['scope', 'pause', 'rules', 'job', 'targets', 'stop']) {
    const f = fixture({continuations: true}); await f.until('history_poll');
    await createBackgroundMonitoringWorker(f.dependencies).tick({runner_id: RUNNER, yield_only: true});
    if (mode === 'scope') f.changeScope({credential_version: 2});
    else if (mode === 'pause') f.policy.paused = true;
    else if (mode === 'rules') f.policy.policies[0].enabled = false;
    else f.mutate(saved => {
      if (mode === 'job') saved.job.id++;
      if (mode === 'targets') saved.job.background_history.targets = [address(2)];
      if (mode === 'stop') {saved.job.state = 'partial'; saved.job.reason = 'stopped_by_you'; saved.job.stop_requested = true;}
    });
    const before = f.calls.filter(call => /^(gifts|history)\./.test(call));
    f.advance(LIMITS.continuation_retry_ms);
    const result = await f.tick(OTHER);
    assert.equal(result.state, mode === 'stop' ? 'partial' : ['pause', 'rules'].includes(mode) ? 'paused' : 'blocked', mode);
    assert.equal(result.continuation_pending, undefined);
    assert.deepEqual(f.calls.filter(call => /^(gifts|history)\./.test(call)), before);
    assert.equal(f.calls.includes('rules.evaluate'), false);
  }
});

test('an uncertain history start is blocked rather than replayed during a handoff', async () => {
  const f = fixture({continuations: true}); await f.until('history_start');
  f.mutate(saved => {saved.background_monitoring.run.intent = 'history_start';});
  const result = await createBackgroundMonitoringWorker(f.dependencies).tick({runner_id: RUNNER, yield_only: true});
  assert.equal(result.state, 'blocked'); assert.equal(result.background_monitoring.reason, 'history_start_uncertain');
  assert.equal(f.calls.includes('history.start'), false); assert.equal(result.continuation_pending, undefined);
});

test('new segments cannot reset the daily history quota or auto-resume an explicitly stopped job', async () => {
  for (const delay of [0, 1000, LIMITS.run_ms + 1000]) {
    const f = fixture({continuations: true}); await f.until('history_poll');
    f.mutate(saved => {saved.job.state = 'partial'; saved.job.reason = 'daily_limit'; saved.job.next_allowed_at = f.at() + delay;});
    const first = await f.tick(); assert.equal(first.continuation_pending, undefined);
    assert.equal(f.state().background_monitoring.run.stage, 'evaluate');
    const result = await f.tick(); assert.equal(result.state, 'partial');
    assert.equal(result.background_monitoring.reason, 'history_partial');
    assert.equal(f.calls.includes('history.resume'), false); assert.equal(f.calls.includes('history.step'), false);
    assert.equal(f.calls.filter(call => call === 'rules.evaluate').length, 1);
  }
});

function historyQuotaStatus(f, budget) {
  const status = f.dependencies.history.status;
  f.dependencies.history.status = async context => {
    const result = await status(context);
    return {jobs: result.jobs.map(job => ({...job, progress: {...job.progress, marketapp_budget: budget()}}))};
  };
}

test('a later scheduled cycle resumes its daily-limited cursor after the rolling allowance recovers', async () => {
  const f = fixture({continuations: true}); await f.until('history_poll');
  const available = f.at() + LIMITS.cadence_ms - 1000;
  historyQuotaStatus(f, () => ({rolling_24h_used: f.at() < available ? 500 : 499,
    rolling_24h_limit: 500, available_at: f.at() < available ? new Date(available).toISOString() : null}));
  f.mutate(saved => {
    saved.attempts = [START - 1, START];
    saved.job.state = 'partial'; saved.job.reason = 'daily_limit'; saved.job.pages = 1;
  });
  const prior = f.state().job;
  assert.equal((await f.complete()).state, 'partial');
  assert.equal(f.calls.includes('history.resume'), false);
  f.advance(Date.parse(f.state().background_monitoring.next_check_at) - f.at());
  await f.until('history_poll');
  assert.equal(f.state().job.id, prior.id, 'The later cycle adopts only its acknowledged job');
  const result = await f.tick();
  assert.equal(result.state, 'running'); assert.equal(f.state().job.id, prior.id);
  assert.equal(f.state().job.pages, prior.pages, 'Resume must retain the exact saved cursor');
  assert.equal(f.calls.filter(call => call === 'history.resume').length, 1);
  assert.deepEqual(f.state().attempts, [START - 1, START], 'The worker never clears provider quota accounting');
  assert.equal((await f.complete()).state, 'complete');
  assert.equal(f.calls.filter(call => call === 'history.start').length, 2,
    'Finish the old traversal, then obtain fresh coverage for this cycle');
});

test('actual collector rolling quota recovers across scheduled cycles without restarting its paused traversal', async () => {
  const f = fixture({continuations: true}), ctx = {initData: {user: {id: 42}}}, collection = address(30);
  f.mutate(saved => Object.assign(saved, {version: 2, next_job_id: 1,
    attempts: Array(799).fill(START - 23 * 3600000), next_allowed_at: 0}));
  f.repository.records = async () => [{kind: 'portfolio', record: {
    nft_address: address(2), is_portfolio: true, collection_address: collection}}];
  f.repository.jobs = async () => f.state().job ? [f.state().job] : [];
  const requests = [], resumed = [];
  const collector = createCloudEngine({repository: f.repository, ownerTelegramId: 42,
    marketappToken: 'synthetic', now: f.at, limits: {daily_attempts: 800}, fetch: async url => {
      requests.push(new URL(url).pathname);
      return Response.json(requests.at(-1) === '/v1/collections/gifts/'
        ? [{address: collection, name: 'Gift', extra_data: {}}] : {cursor: null, items: []});
    }});
  f.dependencies.history = {
    status: () => collector.getJobs(ctx),
    start: async input => {
      const result = await collector.startJob(ctx, input);
      // The trusted runtime stamps this scope; older portable engines used by
      // GitHub's test checkout do not have that optional constructor hook.
      f.mutate(saved => {saved.job.background_history = {version: 1, targets: [...saved.background_monitoring.run.targets].sort()};});
      return result;
    },
    step: input => collector.stepJob(ctx, input),
    resume: input => {resumed.push(input.job_id); return collector.resumeJob(ctx, input);},
  };
  assert.equal((await f.complete()).state, 'partial');
  const paused = f.state().job;
  assert.equal(paused.reason, 'daily_limit'); assert.equal(paused.pages, 1);
  assert.equal(f.state().attempts.length, 800); assert.equal(requests.length, 1);
  const exhausted = (await collector.getJobs(ctx)).jobs[0].progress;
  assert.ok(exhausted.next_allowed_at <= f.at(), 'Request pacing already elapsed while the daily quota is still exhausted');
  assert.equal(exhausted.marketapp_budget.rolling_24h_used, 800);
  f.advance(Date.parse(f.state().background_monitoring.next_check_at) - f.at());
  assert.equal((await f.complete()).state, 'complete');
  assert.deepEqual(resumed, [paused.id]);
  assert.deepEqual(requests, ['/v1/collections/gifts/', '/v1/rent/gifts/history/',
    '/v1/collections/gifts/', '/v1/rent/gifts/history/']);
  assert.equal(f.state().attempts.length, 4, 'Only the collector expires old attempts and charges the four actual requests');
});

test('daily-limit recovery requires fresh valid quota evidence rather than an elapsed request wait', async () => {
  const ready = {rolling_24h_used: 499, rolling_24h_limit: 500, available_at: null};
  for (const budget of [undefined, {}, {...ready, rolling_24h_used: 500}, {...ready, rolling_24h_used: -1},
    {...ready, rolling_24h_used: '499'}, {...ready, rolling_24h_limit: 0}, {...ready, rolling_24h_limit: 801},
    {...ready, available_at: undefined}, {...ready, available_at: 'invalid'},
    {...ready, available_at: new Date(START + LIMITS.cadence_ms).toISOString()}]) {
    const f = fixture({continuations: true}); await f.until('history_poll');
    f.mutate(saved => {saved.job.state = 'partial'; saved.job.reason = 'daily_limit'; saved.job.next_allowed_at = 0;});
    historyQuotaStatus(f, () => budget);
    assert.equal((await f.complete()).state, 'partial');
    assert.equal(f.calls.includes('history.resume'), false); assert.equal(f.calls.includes('history.step'), false);
  }
});

test('recovered daily allowance still respects the existing provider request wait before Resume', async () => {
  const f = fixture({continuations: true}); await f.until('history_poll');
  historyQuotaStatus(f, () => ({rolling_24h_used: 499, rolling_24h_limit: 500,
    available_at: new Date(f.at() - 1000).toISOString()}));
  f.mutate(saved => {saved.job.state = 'partial'; saved.job.reason = 'daily_limit'; saved.job.next_allowed_at = f.at() + 1000;});
  assert.equal((await f.tick()).state, 'waiting'); assert.equal(f.calls.includes('history.resume'), false);
  f.advance(); assert.equal((await f.tick()).state, 'running');
  assert.equal(f.calls.filter(call => call === 'history.resume').length, 1);
});

test('quota consumed after status is honored by Resume without a provider step or another segment', async () => {
  const f = fixture({continuations: true}); await f.until('history_poll');
  historyQuotaStatus(f, () => ({rolling_24h_used: 499, rolling_24h_limit: 500, available_at: null}));
  f.mutate(saved => {saved.job.state = 'partial'; saved.job.reason = 'daily_limit';});
  let resumes = 0;
  f.dependencies.history.resume = async (input, context) => {
    resumes++; assert.equal(input.job_id, f.state().job.id);
    assert.equal(context.lease.token, f.state().background_monitoring.run.lease.token);
    return {job: {...f.state().job, progress: {next_allowed_at: 0, marketapp_budget: {
      rolling_24h_used: 500, rolling_24h_limit: 500, available_at: new Date(f.at() + 3600000).toISOString()}}}};
  };
  const result = await f.complete();
  assert.equal(result.state, 'partial'); assert.equal(result.continuation_pending, undefined);
  assert.equal(resumes, 1); assert.equal(f.calls.includes('history.step'), false);
  assert.equal(f.state().background_monitoring.run.continuation.segment, 1);
});

test('low server analytics budget yields without inventing an unavailable report', async () => {
  for (const slowAuthorization of [false, true]) {
    const f = fixture({continuations: true}); let refreshed = 0, delayed = false;
    f.dependencies.analytics = {version: 1, refresh: async () => {
      refreshed++; return {state: 'saved', period_days: 30, captured_at: new Date(f.at()).toISOString()};
    }};
    await f.until('analytics');
    const reserve = LIMITS.analytics_refresh_ms + LIMITS.analytics_evaluation_reserve_ms + LIMITS.dashboard_prepare_ms;
    f.advance(f.state().background_monitoring.run.deadline - f.at() - reserve + (slowAuthorization ? 0 : 1));
    const status = f.dependencies.rules.status;
    f.dependencies.rules.status = async () => {
      if (slowAuthorization && !delayed && f.state().background_monitoring.run.intent === 'analytics_refresh') {delayed = true; f.advance(1000);}
      return status();
    };
    const pending = await f.tick(); assert.equal(pending.continuation_pending, true);
    assert.equal(pending.personal_analytics, undefined); assert.equal(refreshed, 0);
    assert.equal(f.state().background_monitoring.run.stage, 'analytics');
    f.advance(LIMITS.continuation_retry_ms); await f.tick(OTHER);
    const result = await f.tick(OTHER); assert.equal(result.state, 'complete');
    assert.equal(refreshed, 1); assert.equal(result.personal_analytics.state, 'saved');
    assert.equal(f.calls.filter(call => call === 'rules.evaluate').length, 1);
  }
});

test('stale responses cannot overwrite a newer continuation claim', async () => {
  const f = fixture({continuations: true}); await f.until('history_poll');
  const committed = deferred(), release = deferred(), step = f.dependencies.history.step;
  let first = true;
  f.dependencies.history.step = async (...args) => {
    const result = await step(...args);
    if (first) {first = false; committed.resolve(); await release.promise;}
    return result;
  };
  const old = f.tick(); await committed.promise;
  const original = f.state().background_monitoring.run;
  f.advance(original.deadline + 1 - f.at());
  await f.tick(OTHER); await f.tick(OTHER);
  const before = f.state(), revision = f.revision();
  release.resolve(); await old;
  assert.deepEqual(f.state(), before); assert.equal(f.revision(), revision);
  assert.equal(f.state().background_monitoring.run.id, original.id);
  assert.ok(f.state().background_monitoring.run.claim_generation > original.claim_generation);
  assert.equal(f.calls.filter(call => call === 'history.step').length, 2);
});

test('malformed continuation metadata cannot reset counters or extend segment and cycle deadlines', async () => {
  for (const change of [
    run => {run.continuation.version = 2;}, run => {run.continuation.segment = 13;},
    run => {run.continuation.segment_started_at++; run.deadline++;},
    run => {run.deadline++;}, run => {run.continuation.history_steps_base = 1;},
    run => {run.history_steps = LIMITS.history_steps + 1;},
    run => {run.continuation.history_resumes_base = -1;},
    run => {run.continuation.pending = true;},
    run => {run.continuation.resume_at = START;},
    run => {run.continuation.segment = 2;},
    run => {run.continuation.segment = 2; run.continuation.segment_started_at = START + LIMITS.continuation_cycle_ms; run.deadline = run.continuation.segment_started_at;},
  ]) {
    const f = fixture({continuations: true}); await f.tick(); f.mutate(saved => change(saved.background_monitoring.run));
    const calls = f.calls.length;
    await assert.rejects(f.status(), /BACKGROUND_STATE_INVALID/);
    await assert.rejects(f.tick(OTHER), /BACKGROUND_STATE_INVALID/);
    assert.equal(f.calls.length, calls);
  }
});


test('progressive basis acknowledgements retain completed-cycle guards and never modify monitoring or call providers',async()=>{
 const f=fixture();await f.complete();f.dependencies.assertScopeReadOnly=f.dependencies.assertScope;const contexts=[];
 const continuation={version:1,step:1,processed:120000,token:'b'.repeat(64)};
 f.dependencies.dashboard={version:1,confirmation_version:1,preparation_version:2,continuation_version:1,
  prewarm:async()=>{},prepare:async()=>{},prepareCards:async()=>({staged:true}),confirm:async()=>({prepared:true}),
  prepareBasis:async context=>{contexts.push(copy(context));return context.prepare_continuation?{staged:true}:{staged:false,continuation};}};
 const worker=createBackgroundMonitoringWorker(f.dependencies),before=f.state(),revision=f.revision(),providers=[...f.calls];
 assert.deepEqual(await worker.prewarm({runner_id:RUNNER,prewarm_stage:'basis',prewarm_progressive:true}),{state:'pending',continuation});
 assert.deepEqual(await worker.prewarm({runner_id:RUNNER,prewarm_stage:'basis',prewarm_progressive:true,prewarm_continuation:continuation.token}),{state:'pending'});
 assert.equal(contexts[0].prepare_progressive,true);assert.equal(contexts[0].prepare_continuation,undefined);assert.equal(contexts[1].prepare_continuation,continuation.token);
 assert.equal(contexts[0].run_id,contexts[1].run_id);assert.equal(contexts[0].deadline,f.at()+25000);
 assert.deepEqual(f.state(),before);assert.equal(f.revision(),revision);assert.deepEqual(f.calls,providers);
});

test('progressive worker refuses malformed acknowledgements, unsupported opt-in and lost guards',async()=>{
 const continuation={version:1,step:1,processed:100,token:'b'.repeat(64)};
 for(const mode of ['missing','wrong_version','extra','zero','step12','uppercase','final_extra','deadline','scope','replaced']){
  const f=fixture();await f.complete();f.dependencies.assertScopeReadOnly=f.dependencies.assertScope;
  f.dependencies.dashboard={version:1,confirmation_version:1,preparation_version:2,continuation_version:1,
   prewarm:async()=>{},prepare:async()=>{},prepareCards:async()=>({staged:true}),confirm:async()=>({prepared:true}),prepareBasis:async()=>{
    if(mode==='deadline')f.advance(25000);if(mode==='scope')f.changeScope({credential_version:2});if(mode==='replaced')f.mutate(state=>{state.background_monitoring.run.id=OTHER+':'+START;});
    return mode==='missing'?{staged:false}:mode==='final_extra'?{staged:true,continuation}:{staged:false,continuation:{...continuation,
     ...mode==='wrong_version'?{version:2}:mode==='extra'?{extra:'secret'}:mode==='zero'?{processed:0}:mode==='step12'?{step:12}:mode==='uppercase'?{token:'B'.repeat(64)}:{}}};
   }};
  const worker=createBackgroundMonitoringWorker(f.dependencies),call=()=>worker.prewarm({runner_id:RUNNER,prewarm_stage:'basis',prewarm_progressive:true});
  if(mode==='replaced')assert.deepEqual(await call(),{state:'skipped'});
  else if(mode==='deadline'||mode==='scope')await assert.rejects(call,error=>error.code===(mode==='deadline'?'BACKGROUND_PREWARM_TIMEOUT':'BACKGROUND_SCOPE_CHANGED'));
  else await assert.rejects(call,/BACKGROUND_PREWARM_PROGRESS_INVALID/);
 }
});

test('optional owned stage uses completed-cycle read-only scope and never repeats providers',async()=>{
 const f=fixture();await f.complete();const saved=f.state(),revision=f.revision(),providers=[...f.calls],contexts=[];
 f.dependencies.assertScopeReadOnly=f.dependencies.assertScope;f.dependencies.assertScope=async()=>{throw Error('mutable scope forbidden');};
 const dashboard={version:1,confirmation_version:1,preparation_version:2,owned_stage_version:1,prewarm:async()=>{},prepare:async()=>{},prepareBasis:async()=>{},prepareCards:async()=>{},confirm:async()=>({prepared:true}),prepareOwned:async context=>{contexts.push(copy(context));return {staged:true};}};
 f.dependencies.dashboard=dashboard;assert.deepEqual(await createBackgroundMonitoringWorker(f.dependencies).prewarm({runner_id:RUNNER,prewarm_stage:'owned'}),{state:'pending'});
 assert.equal(contexts[0].prepare_stage,'owned');assert.equal(contexts[0].deadline,f.at()+25000);assert.deepEqual(contexts[0].scope,saved.background_monitoring.run.scope);
 assert.deepEqual(f.state(),saved);assert.equal(f.revision(),revision);assert.deepEqual(f.calls,providers);
 for(const change of [{owned_stage_version:undefined},{owned_stage_version:2},{prepareOwned:undefined}]){f.dependencies.dashboard={...dashboard,...change};await assert.rejects(createBackgroundMonitoringWorker(f.dependencies).prewarm({runner_id:RUNNER,prewarm_stage:'owned'}),/BACKGROUND_PREWARM_UNSUPPORTED/);}
 assert.equal(contexts.length,1);
});

test('progressive owned input preserves completed monitoring and treats empty EOF as an explicit ready handoff',async()=>{
 const f=fixture();await f.complete();f.dependencies.assertScopeReadOnly=f.dependencies.assertScope;const before=f.state(),revision=f.revision(),providers=[...f.calls],contexts=[];
 const ordinary={version:1,step:1,processed:100,token:'b'.repeat(64)},ready={version:1,step:2,processed:100,token:'c'.repeat(64),ready:true};
 f.dependencies.dashboard={version:1,confirmation_version:1,preparation_version:2,owned_stage_version:1,owned_continuation_version:1,prewarm:async()=>{},prepare:async()=>{},prepareBasis:async()=>{},prepareCards:async()=>{},confirm:async()=>({prepared:true}),prepareOwned:async context=>{contexts.push(copy(context));return context.prepare_continuation===ready.token?{staged:true}:{staged:false,continuation:context.prepare_continuation?ready:ordinary};}};
 const worker=createBackgroundMonitoringWorker(f.dependencies),q={runner_id:RUNNER,prewarm_stage:'owned',prewarm_progressive:true};
 assert.deepEqual(await worker.prewarm(q),{state:'pending',continuation:ordinary});assert.deepEqual(await worker.prewarm({...q,prewarm_continuation:ordinary.token}),{state:'pending',continuation:ready});assert.deepEqual(await worker.prewarm({...q,prewarm_continuation:ready.token}),{state:'pending'});
 assert.equal(contexts[0].prepare_stage,'owned');assert.equal(contexts[1].prepare_continuation,ordinary.token);assert.deepEqual(f.state(),before);assert.equal(f.revision(),revision);assert.deepEqual(f.calls,providers);
 for(const bad of [{...ready,ready:false},{...ready,step:8},{...ready,processed:-1},{...ready,unknown:true}]){f.dependencies.dashboard.prepareOwned=async()=>({staged:false,continuation:bad});await assert.rejects(worker.prewarm(q),/BACKGROUND_PREWARM_PROGRESS_INVALID/);}
 delete f.dependencies.dashboard.owned_continuation_version;await assert.rejects(worker.prewarm(q),/BACKGROUND_PREWARM_UNSUPPORTED/);
});

for(const phase of ['basis','owned'])test('segmented '+phase+' enforces one-million-position acknowledgements without changing saved monitoring',async()=>{
 const f=fixture();await f.complete();f.dependencies.assertScopeReadOnly=f.dependencies.assertScope;const before=f.state(),revision=f.revision(),providers=[...f.calls];
 let processed=900000;const continuation=()=>({version:1,step:phase==='basis'?9:7,processed,token:'b'.repeat(64)});
 f.dependencies.dashboard={version:1,confirmation_version:1,preparation_version:2,continuation_version:1,owned_stage_version:1,owned_continuation_version:1,prewarm:async()=>{},prepare:async()=>{},prepareCards:async()=>{},confirm:async()=>({prepared:true}),prepareBasis:async()=>({staged:false,continuation:continuation()}),prepareOwned:async()=>({staged:false,continuation:continuation()})};
 const worker=createBackgroundMonitoringWorker(f.dependencies),q={runner_id:RUNNER,prewarm_stage:phase,prewarm_progressive:true};
 for(processed of [900000,1048576])assert.deepEqual(await worker.prewarm(q),{state:'pending',continuation:continuation()});
 processed=1048577;await assert.rejects(worker.prewarm(q),/BACKGROUND_PREWARM_PROGRESS_INVALID/);assert.deepEqual(f.state(),before);assert.equal(f.revision(),revision);assert.deepEqual(f.calls,providers);
});

test('context preparation is scoped to the completed cycle without advancing history or changing source state',async()=>{
 const f=fixture();await f.complete();const before=f.state(),revision=f.revision(),providers=[...f.calls],contexts=[];f.dependencies.assertScopeReadOnly=f.dependencies.assertScope;
 const dashboard={version:1,confirmation_version:1,preparation_version:2,context_version:1,prewarm:async()=>{},prepare:async()=>{},prepareBasis:async()=>{},prepareCards:async()=>{},confirm:async()=>({prepared:true}),prepareContext:async context=>{contexts.push(copy(context));return {staged:true};}};f.dependencies.dashboard=dashboard;
 const worker=createBackgroundMonitoringWorker(f.dependencies);assert.deepEqual(await worker.prewarm({runner_id:RUNNER,prewarm_stage:'context'}),{state:'pending'});assert.equal(contexts[0].prepare_stage,'context');assert.equal(contexts[0].deadline,f.at()+25000);assert.deepEqual(contexts[0].scope,before.background_monitoring.run.scope);assert.equal(contexts[0].prepare_progressive,undefined);
 assert.deepEqual(f.state(),before);assert.equal(f.revision(),revision);assert.deepEqual(f.calls,providers);
 for(const change of [{context_version:undefined},{context_version:2},{prepareContext:undefined}]){f.dependencies.dashboard={...dashboard,...change};await assert.rejects(createBackgroundMonitoringWorker(f.dependencies).prewarm({runner_id:RUNNER,prewarm_stage:'context'}),/BACKGROUND_PREWARM_UNSUPPORTED/);}
});

test('history exceptions report the operation and fixed cause without retrying or changing ledger compatibility',async()=>{
  for(const [operation,error,code] of [
    ['step', Error('Private storage is full. Saved data and progress are retained. Storage maintenance is needed before updating.'),'database_full'],
    ['step', Error('database or disk is full (private details)'),'database_full'],
    ['resume',Object.assign(Error('private'),{code:'STORAGE_CAPACITY_PAUSED'}),'admission_paused'],
    ['start',Error('private'),'unclassified'],
    ['status',Error('Shared source block digest differs'),'source_integrity'],
    ['step',Error('Conflicting normalized record payload'),'payload_conflict'],
    ['step',Error('Another request updated the saved state. Refresh and try again.'),'write_conflict'],
    ['step',Error('private'),'unclassified'],
  ]){
    const f=fixture({continuations:true});await f.until(operation==='start'?'history_start':'history_poll');
    if(operation==='resume')f.mutate(s=>{s.job.state='partial';s.job.reason='duration_limit';});
    let calls=0;
    f.dependencies.history[operation]=async()=>{calls++;throw error;};
    const result=await f.tick();
    assert.equal(calls,1);assert.deepEqual(result.history_failure,{operation,code});
    assert.equal(result.state,operation==='start'?'blocked':'failed');
    assert.equal(f.state().background_monitoring.reason,operation==='start'?'history_start_uncertain':'request_failed');
    assert.equal(f.state().background_monitoring.run.lease,null);
    assert.equal((await f.status()).history_failure,undefined);
    assert.equal(f.calls.includes('rules.evaluate'),false);
  }
});
test('failed history status preserves ordinary partial handling and discards display text',async()=>{
  const f=fixture();await f.until('history_poll');
  f.mutate(s=>{s.job.state='failed';s.job.reason='private';});
  const result=await f.tick();
  assert.deepEqual(result.history_failure,{operation:'status',code:'job_failed'});
  assert.equal(f.state().background_monitoring.reason,'history_partial');
});
test('storage failure during history checkpoint is distinct from page processing',async()=>{
  const f=fixture();await f.until('history_poll');
  const step=f.dependencies.history.step,append=f.repository.append;
  f.dependencies.history.step=async(...args)=>{
    const result=await step(...args);
    f.repository.append=async(...input)=>{f.repository.append=append;throw Error('database or disk is full');};
    return result;
  };
  const result=await f.tick();assert.deepEqual(result.history_failure,{operation:'checkpoint',code:'ledger_full'});
  assert.equal(f.calls.filter(v=>v==='history.step').length,1);
});

test('gift exceptions expose only fixed categories for this tick without retrying',async()=>{
  for(const [operation,error,code] of [
    ['start',Object.assign(Error('secret'),{code:'STORAGE_CAPACITY_PAUSED'}),'admission_paused'],
    ['step',Error('database or disk is full secret'),'database_full'],
    ['step',Object.assign(Error('secret'),{code:'SQLITE_TOOBIG'}),'size_limit'],
    ['status',Error('secret'),'unclassified'],
    ['step',Error('Conflicting normalized record payload'),'payload_conflict'],
  ]){
    const f=fixture(); if(operation!=='start')await f.until('gift_poll');
    let calls=0;
    f.dependencies.gifts[operation]=async(input,context,trace)=>{
      calls++; Object.assign(trace,operation==='step'?{stage:'after',phase:'append',provider:'ok'}:{stage:'secret',phase:'secret',provider:'secret'});
      throw error;
    };
    const result=await f.tick();
    assert.equal(calls,1);assert.equal(result.state,'failed');
    assert.deepEqual(result.gift_failure,{operation,code,...(operation==='step'?{stage:'after',phase:'append',provider:'ok'}:{stage:'unknown',phase:'entry',provider:'other'})});
    assert.equal(result.history_failure,undefined);
    assert.equal(f.state().background_monitoring.reason,'request_failed');
    assert.equal(f.state().background_monitoring.run.lease,null);
    assert.equal((await f.status()).gift_failure,undefined);
  }
});
test('a saved failed gift job is reported without changing the history transition',async()=>{
  const f=fixture();await f.until('gift_poll');
  f.mutate(s=>{s.gift_refresh.run.state='failed';s.gift_refresh.run.reason='secret';});
  const result=await f.tick();
  assert.equal(result.gift_failure.code,'job_failed');
  assert.equal(f.state().background_monitoring.run.stage,'history_start');
  assert.ok(!JSON.stringify(result).includes('secret'));
});

// Test fixture only. The scheduler receives this predicate from Telegram runtime access.
// The older GitHub runtime lacks that export. Copy from lib/history-refresh, SHA256
// aefbd1243efeed290493274a3e41d9855c848607c4b18dce54fef7e73a599c08.
function expiredAutomaticHistory(state,run,at){
  const job=state?.job,b=job?.background_history,scope=run?.scope,previous=run?.previous_history_job_id;
  return Number.isSafeInteger(at)&&at>0&&run?.history_job_id===null
    &&Number.isSafeInteger(job?.id)&&job.id>0&&job.kind==='rental_prices'&&['running','queued'].includes(job.state)
    // A lost start reply leaves the last acknowledged ID in the ledger.
    // Job IDs increase on allocation. Equal IDs use the linked resume path.
    &&(previous===null||Number.isSafeInteger(previous)&&previous>0&&previous<job.id)
    &&job.stop_requested!==true&&job.reason!=='stopped_by_you'&&job.price_check_id==null&&!job.startup_comparisons
    &&Number.isSafeInteger(job.invocation_deadline)&&job.invocation_deadline>0&&job.invocation_deadline<=at
    &&Number.isSafeInteger(job.lease_until)&&job.lease_until>=0&&job.lease_until<=at
    &&b?.version===1&&Number.isSafeInteger(b.record_storage_floor)&&b.record_storage_floor>=0
    &&b.record_storage_floor===(state.record_storage_floor??0)
    &&Number.isSafeInteger(scope?.credential_version)&&scope.credential_version===job.private_credential_version
    &&typeof scope.wallet==='string'&&scope.wallet.length>0&&b.scope?.wallet===scope.wallet
    &&Array.isArray(run.targets)&&run.targets.length>0&&Array.isArray(b.targets)
    &&JSON.stringify([...run.targets].sort())===JSON.stringify(b.targets);
}

test('only an expired automatic history job with a lost ledger link can yield its slot',async()=>{
 for(const change of [null,{state:'partial'},{reason:'stopped_by_you'},{stop_requested:true},{kind:'prices'},
   {lease_until:START+1e6},{invocation_deadline:START+1e6},{lease_until:-1},{private_credential_version:2},
   {price_check_id:9},{background_history:null},{wallet:address(77)},{targets:[address(2)]},{record_storage_floor:9}]){
   const f=fixture(),job={id:214,kind:'rental_prices',state:'running',lease_until:START-1000,invocation_deadline:START-1,
     private_credential_version:1,background_history:{version:1,targets:[address(2),address(3)],record_storage_floor:0,scope:{wallet:address(1)}}};
   if(change?.wallet)job.background_history.scope.wallet=change.wallet;
   else if(change?.targets||change?.record_storage_floor)Object.assign(job.background_history,change);
   else Object.assign(job,change);
   f.mutate(state=>{state.job=copy(job)});
   f.dependencies.history.expiredAutomatic=expiredAutomaticHistory;
   const run={scope:f.scope(),targets:[address(2),address(3)],previous_history_job_id:213,history_job_id:null};
   assert.equal(expiredAutomaticHistory(f.state(),run,START),!change,JSON.stringify(change));
   if(!change){
     for(const id of [214,215,0,-1,1.5,'213',undefined])
       assert.equal(expiredAutomaticHistory(f.state(),{...run,previous_history_job_id:id},START),false,String(id));
     assert.equal(expiredAutomaticHistory(f.state(),{...run,history_job_id:214},START),false);
   }
   const start=f.dependencies.history.start;
   f.dependencies.history.start=async(...args)=>{
     assert.deepEqual(f.state().job,job);
     assert.equal(f.state().background_monitoring.run.expired_history_job_id,214);
     return start(...args);
   };
   const result=await f.complete();
   assert.equal(f.calls.includes('history.start'),!change,JSON.stringify(change));
   assert.equal(f.calls.includes('history.resume'),false);
   if(change)assert.deepEqual(f.state().job,job);
   else assert.equal(result.state,'complete');
 }
});

async function automaticHistoryFixture(){
  const f=fixture({continuations:true});
  f.dependencies.history.expiredAutomatic=expiredAutomaticHistory;
  return f;
}

test('a lost start after a completed cycle skips only the newer expired job, then continues normally',async()=>{
  const f=await automaticHistoryFixture(),history=f.dependencies.history;
  const start=history.start,step=history.step,starts=[],steps=[];
  history.start=async(...args)=>{
    const {previous_history_job_id,expired_history_job_id}=f.state().background_monitoring.run;
    const result=await start(...args);
    starts.push([previous_history_job_id,expired_history_job_id,result.job.id]);
    if(result.job.id===2){
      f.mutate(({job})=>{
        job.private_credential_version=f.scope().credential_version;
        Object.assign(job.background_history,{record_storage_floor:0,scope:{wallet:f.scope().wallet}});
      });
      throw Error('reply lost after commit');
    }
    return result;
  };
  history.step=async(input,...args)=>{steps.push(input.job_id);return step(input,...args);};
  assert.equal((await f.complete()).state,'complete');
  f.advance(LIMITS.cadence_ms);
  assert.equal((await f.complete()).state,'blocked');
  const lost=f.state();
  assert.equal(lost.background_monitoring.reason,'history_start_uncertain');
  assert.equal(lost.background_monitoring.run.previous_history_job_id,1);
  assert.equal(lost.background_monitoring.run.history_job_id,null);
  assert.equal(lost.job.id,2);
  assert.equal(lost.job.state,'running');
  for(const id of [3,4]){
    f.advance(LIMITS.cadence_ms);
    assert.ok(f.at()>lost.job.invocation_deadline&&f.at()>lost.job.lease_until);
    assert.equal((await f.complete()).state,'complete');
    assert.equal(f.state().background_monitoring.run.history_job_id,id);
    assert.equal(f.state().background_monitoring.run.history_complete,true);
  }
  assert.deepEqual(starts,[[null,null,1],[1,null,2],[1,2,3],[3,null,4]]);
  assert.deepEqual(steps,[1,1,3,3,4,4]);
  assert.ok(!f.calls.includes('history.resume'));
});

async function lostHistoryFixture(){
  const f=await automaticHistoryFixture();
  f.mutate(s=>{s.job={
    id:214,kind:'rental_prices',state:'running',lease_until:START-1000,invocation_deadline:START-1,
    private_credential_version:1,background_history:{version:1,targets:[address(2),address(3)],
      record_storage_floor:0,scope:{wallet:address(1)}}};});
  return f;
}

test('a runtime without the expiry predicate keeps the unlinked job untouched',async()=>{
  const f=await lostHistoryFixture(),job=f.state().job;
  delete f.dependencies.history.expiredAutomatic;
  assert.equal((await f.complete()).state,'partial');
  assert.equal(f.state().background_monitoring.reason,'collection_running');
  assert.deepEqual(f.state().job,job);
  assert.ok(!f.calls.some(c=>c.startsWith('history.')));
});

test('an expired history handoff rechecks the ID, owner, lease, and cancellation on a stale intent write',async()=>{
  for(const change of [{id:215},{lease_until:START+1e6},{invocation_deadline:START+1e6},
    {private_credential_version:2},{stop_requested:true},{startup_comparisons:{version:2}},{state:'complete'}]){
    const f=await lostHistoryFixture();
    await f.until('history_start');
    let injected=false;
    const append=f.repository.append;
    f.repository.append=async(expected,event,walletFence)=>{
      if(event.state.background_monitoring.run.intent==='history_start'&&!injected){
        f.mutate(s=>Object.assign(s.job,change));injected=true;
      }
      return append(expected,event,walletFence);
    };
    const result=await f.tick();
    assert.ok(injected);
    assert.equal(result.state,'blocked',JSON.stringify(change));
    assert.equal(f.state().background_monitoring.reason,'history_changed');
    assert.equal(f.state().background_monitoring.run.lease,null);
    assert.ok(!f.calls.some(c=>c.startsWith('history.')));
    assert.ok(!f.events.some(e=>e.state.background_monitoring.run.intent==='history_start'));
  }
});

test('a stale start response cannot turn the unlinked expired ID into an owned cursor',async()=>{
  const f=await lostHistoryFixture();
  await f.until('history_start');
  f.dependencies.history.start=async()=>({job:f.state().job});
  assert.equal((await f.tick()).state,'blocked');
  assert.equal(f.state().background_monitoring.reason,'history_changed');
  assert.equal(f.state().background_monitoring.run.history_job_id,null);
  assert.equal(f.state().job.id,214);
});

test('lost-link recovery pairs a new history job with analytics, incremental rules and dashboard confirmation',async()=>{
  const f=await lostHistoryFixture();
  const targets=Array.from({length:148},(_,i)=>address(i+2));
  f.policy.policies=targets.map(nft_address=>({nft_address,enabled:true,paused:false}));
  f.mutate(s=>{s.job.background_history.targets=[...targets].sort();});
  const {gifts,rules}=f.dependencies;
  const start=gifts.start,step=gifts.step,evaluate=rules.evaluate;
  gifts.start=async(...args)=>{
    const result=await start(...args);
    f.mutate(s=>{s.gift_refresh.run.total=targets.length;});
    result.run.total=targets.length;
    return result;
  };
  gifts.step=async(...args)=>{
    f.mutate(s=>{s.gift_refresh.run.checked+=73;});
    return step(...args);
  };
  let captures=0,units=0;
  f.dependencies.analytics={version:1,refresh:async()=>{
    captures++;
    return {state:'saved',period_days:30,captured_at:new Date(f.at()).toISOString()};
  }};
  rules.evaluate=async context=>++units===1?{wallet:f.scope().wallet,rule_evaluation_pending:true}:evaluate(context);
  const read=f.repository.read,append=f.repository.append;
  let monitorRevision=129,monitorFence;
  f.repository.read=async()=>{
    monitorFence=Object.freeze({policy:monitorRevision+71});
    return {...await read(),monitorRevision,monitorFence};
  };
  f.repository.append=async(expected,event,fence)=>{
    assert.equal(event.monitorRevision,monitorRevision);
    assert.equal(event.monitorFence,monitorFence);
    const saved=await append(expected,event,fence);
    if(saved)monitorRevision++;
    return saved;
  };
  await preparedJobFixture(10,f);
  const {run,state}=f.state().background_monitoring;
  assert.equal(state,'complete');
  assert.equal(run.checked,148);
  assert.equal(run.gift_complete,true);assert.equal(run.history_complete,true);
  assert.equal(f.calls.filter(c=>c==='history.start').length,1);
  assert.equal(f.calls.includes('history.resume'),false);
  assert.notEqual(run.history_job_id,214);
  assert.equal(f.state().job.id,run.history_job_id);
  assert.equal(captures,1);assert.equal(units,2);
  const proof=await createBackgroundMonitoringWorker(f.dependencies).preparationTick({runner_id:OTHER},true);
  assert.equal(proof.state,'prepared');
  assert.equal(proof.preparation_evidence.cycle_id,run.id);
});
