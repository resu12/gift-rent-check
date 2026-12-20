import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {MONITORING_ENDPOINT,RUNNER_LIMITS,MonitoringAdminError,parseMonitoringArgs,createMonitoringAdminApi,monitoringSummary,runBackgroundMonitoring,monitoringMain,monitoringExitCode,loadMonitoringSources} from '../tools/run-background-monitoring.mjs';
import {adminModuleSources} from '../tools/admin-module-sources.mjs';

const token='app123:synthetic_test_secret',runner='a'.repeat(64),start=Date.parse('2026-10-14T12:00:00.000Z');
const canonical={'lib/private-config':'export const ownerTelegramId=42;',
  'lib/runtime':'export const PRIVATE_BACKGROUND_MONITORING_VERSION=1;\nexport const PRIVATE_BACKGROUND_SCOPED_HISTORY_VERSION=1;\nexport const PRIVATE_BACKGROUND_PERSONAL_ANALYTICS_VERSION=1;\nexport function createPrivateBackgroundMonitoringAccess() {}',
  'lib/existing':'export const value=1;','endpoints/unrelated':'private source not needed'};
const local={coreSource:"import {value} from './existing.js';\nexport const core=value;",
  entrypointSource:"import {core} from '../lib/background-monitoring.js';\nexport default async()=>core;"};
function fixture(results,options={}) {
  let now=start;const calls=[],output=[],waits=[];
  const args={enabled:true,api:{getFiles:async value=>{calls.push({operation:'get',value});return {canonical_modules:canonical};},
    runFunction:async(sources,input,value)=>{calls.push({operation:'run',sources,input,value,at:now});const result=results.shift();if(result instanceof Error)throw result;return {result,logs:['private token, address and source must not leak']};}},
    loadSources:()=>local,now:()=>now,monotonic:()=>now-start,sleep:async ms=>{waits.push(ms);now+=ms;},random:()=>runner,emit:value=>output.push(value),...options};
  return {args,calls,output,waits,run:()=>runBackgroundMonitoring(args)};
}
function giftFixture(results,options={}) {
 const f=fixture(results,options);f.args.api.getFiles=async()=>({canonical_modules:{...canonical,'lib/runtime':canonical['lib/runtime']+'\nexport const PRIVATE_GIFT_CONTINUATION_VERSION=1;'}});return f;
}
test('saved gift continuation precedes monitoring within the same bounded invocation and never requests Start or a retry grant',async()=>{
 const f=giftFixture([{state:'running',server_time:start,retry_at:start+1000,checked:1,total:2,outcome:'running'},
  {state:'complete',checked:2,total:2,outcome:'complete'},{state:'paused'}]);
 assert.deepEqual(await f.run(),{state:'paused'});
 assert.deepEqual(f.calls.filter(row=>row.operation==='run').map(row=>row.input),[
  {runner_id:runner,gift_continuation_only:true},{runner_id:runner,gift_continuation_only:true},{runner_id:runner}]);
 assert.deepEqual(f.waits,[1000]);assert.deepEqual(f.output.slice(0,2).map(row=>row.phase),['gift_continuation','gift_continuation']);
});
test('an uncertain saved gift response reads status before any next step and never falsely prewarms an old cycle',async()=>{
 const error=new MonitoringAdminError('network_error','tick');
 const f=giftFixture([error,{state:'running',server_time:start+1000,retry_at:start+1000,checked:1,total:2},
  {state:'complete',checked:2,total:2,outcome:'complete'},{state:'paused'}]);
 await f.run();const calls=f.calls.filter(row=>row.operation==='run');
 assert.equal(calls[1].input.status_only,true);assert.equal(calls[1].input.gift_continuation_only,true);
 assert.ok(!calls.some(row=>row.input.prewarm_only));
});
test('exhausting the shared step budget retains pending gift work for the next natural wake',async()=>{
 const active={state:'running',server_time:start,retry_at:start+1000,checked:0,total:1};
 const f=giftFixture([active,active],{limits:{steps:3}});
 assert.deepEqual(await f.run(),{state:'partial',gift_continuation_pending:true});
 assert.equal(f.calls.filter(row=>row.operation==='run').length,2);
});
function confirmationFixture(results,options={}) {
  const f=fixture(results,options);
  f.args.api.getFiles=async()=>({canonical_modules:{...canonical,'lib/runtime':canonical['lib/runtime']
    +'\nexport const PRIVATE_BACKGROUND_DASHBOARD_PREWARM_VERSION=1;\nexport const PRIVATE_BACKGROUND_DASHBOARD_CONFIRMATION_VERSION=1;'}});
  return f;
}
function splitFixture(results,options={}) {
  const f=confirmationFixture(results,options),getFiles=f.args.api.getFiles;
  f.args.api.getFiles=async(...args)=>{
    const result=await getFiles(...args);
    result.canonical_modules['lib/runtime']+='\nexport const PRIVATE_BACKGROUND_DASHBOARD_PREPARATION_VERSION=2;';
    return result;
  };
  return f;
}

test('completion handoff leaves history work available inside the full preparation reservation',async()=>{
 const pending={state:'partial',continuation_pending:true,retry_at:new Date(start+60000).toISOString()};
 const f=splitFixture([pending],{limits:{duration_ms:240000}}),get=f.args.api.getFiles;
 f.args.api.getFiles=async(...args)=>{const r=await get(...args);r.canonical_modules['lib/runtime']+='\nexport const PRIVATE_BACKGROUND_COMPLETION_HANDOFF_VERSION=1;';return r;};
 assert.deepEqual(await f.run(),pending);
 assert.deepEqual(f.calls.map(row=>row.input),[{runner_id:runner,defer_completion:true}]);assert.deepEqual(f.waits,[]);
});

test('completion handoff still reserves two requests and yields before exhausting the invocation',async()=>{
 let elapsed=0;const pending={state:'partial',continuation_pending:true,retry_at:new Date(start+60000).toISOString()},f=splitFixture([{state:'running'},pending],{limits:{duration_ms:240000},monotonic:()=>elapsed}),get=f.args.api.getFiles,run=f.args.api.runFunction;
 f.args.api.getFiles=async(...args)=>{const r=await get(...args);r.canonical_modules['lib/runtime']+='\nexport const PRIVATE_BACKGROUND_COMPLETION_HANDOFF_VERSION=1;';return r;};
 f.args.api.runFunction=async(...args)=>{const r=await run(...args);elapsed+=60000;return r;};
 assert.deepEqual(await f.run(),pending);assert.deepEqual(f.calls.map(row=>row.input),[{runner_id:runner,defer_completion:true},{runner_id:runner,yield_only:true}]);
 assert.ok(!f.output.some(row=>row.dashboard_preparation));
});

test('split preparation transport accepts advertised stages without entering another operation',async()=>{
  const requests=[],api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async(_url,options)=>{
    requests.push(JSON.parse(options.body).args);return Response.json({ok:true,result:{result:{state:'pending'}}});
  }});
  for(const prewarm_stage of ['context','basis','owned','cards']) {
    await api.runFunction({}, {runner_id:runner,prewarm_only:true,prewarm_stage});
    for(const other of [{},{status_only:true},{prewarm_confirm_only:true},{prewarm_only:false},
      {prewarm_only:true,retry:false},{prewarm_only:true,skip_analytics:false},{prewarm_only:true,yield_only:false},
      {prewarm_only:true,prewarm_confirm_only:true}])
      assert.throws(()=>api.runFunction({}, {runner_id:runner,prewarm_stage,...other}));
  }
  for(const prewarm_stage of [undefined,null,false,1,{},[],'prepare','confirm','Basis','basis '])
    assert.throws(()=>api.runFunction({}, {runner_id:runner,prewarm_only:true,prewarm_stage}));
  assert.deepEqual(requests,['context','basis','owned','cards'].map(prewarm_stage=>({runner_id:runner,prewarm_only:true,prewarm_stage})));
});

test('split runner stages basis and cards once before independently confirming both artifacts',async()=>{
  const f=splitFixture([{state:'complete',runner_acknowledged:true},{state:'pending'},{state:'pending'},{state:'prepared'}]);
  assert.deepEqual(await f.run(),{state:'complete'});
  assert.deepEqual(f.calls.map(row=>row.input),[{runner_id:runner},
    {runner_id:runner,prewarm_only:true,prewarm_stage:'basis'},
    {runner_id:runner,prewarm_only:true,prewarm_stage:'cards'},
    {runner_id:runner,prewarm_confirm_only:true}]);
  assert.deepEqual(f.calls.map(row=>row.value.timeoutMs),[90000,30000,30000,15000]);
  assert.deepEqual(f.output.slice(1),[
    {dashboard_preparation:'pending',prewarm_phase:'basis'},
    {dashboard_preparation:'pending',prewarm_phase:'cards'},
    {dashboard_preparation:'prepared',prewarm_phase:'confirm'}]);
  assert.deepEqual(f.waits,[]);
});

test('split runner reserves all three preparation operations and 75 seconds before a new cycle',async()=>{
  const reserve=2*RUNNER_LIMITS.request_ms+2*RUNNER_LIMITS.prewarm_ms+RUNNER_LIMITS.prewarm_confirm_ms+1000;
  for(const [remaining,steps,inspect] of [[reserve-1,4,true],[reserve,4,false],[reserve+1,4,false],[reserve+1,3,true]]) {
    const f=splitFixture([{state:'complete',runner_acknowledged:true},{state:'pending'},{state:'pending'},{state:'prepared'}],
      {limits:{duration_ms:remaining,steps}});
    assert.equal((await f.run()).state,inspect?'partial':'complete');
    assert.deepEqual(f.calls[0].input,{runner_id:runner,...(inspect?{status_only:true}:{})});
    assert.equal(f.calls.length,inspect?1:4);
  }
});

test('split budget includes slow source loading and yields before another analytics tick can consume preparation time',async()=>{
  const reserve=2*RUNNER_LIMITS.request_ms+2*RUNNER_LIMITS.prewarm_ms+RUNNER_LIMITS.prewarm_confirm_ms+1000;
  let elapsed=0;
  const slow=splitFixture([{state:'complete',runner_acknowledged:true}],{
    limits:{duration_ms:reserve+10000},monotonic:()=>elapsed});
  const get=slow.args.api.getFiles;
  slow.args.api.getFiles=async(...args)=>{elapsed+=10001;return get(...args);};
  assert.deepEqual(await slow.run(),{state:'partial'});
  assert.deepEqual(slow.calls.map(row=>row.input),[{runner_id:runner,status_only:true}]);
  assert.ok(!slow.output.some(row=>row.dashboard_preparation));
  for(const mode of ['time','steps']) {
    elapsed=0;
    const pending={state:'partial',continuation_pending:true,retry_at:new Date(start+60000).toISOString()};
    const f=splitFixture([{state:'running'},pending],{
      limits:mode==='time'?{duration_ms:reserve+1}:{steps:4},monotonic:()=>elapsed});
    const execute=f.args.api.runFunction;
    f.args.api.runFunction=async(...args)=>{const result=await execute(...args);if(mode==='time')elapsed+=2;return result;};
    assert.deepEqual(await f.run(),pending);
    assert.deepEqual(f.calls.map(row=>row.input),[{runner_id:runner},{runner_id:runner,yield_only:true}]);
    assert.ok(!f.calls.some(row=>row.input.skip_analytics));
    assert.ok(!f.output.some(row=>row.dashboard_preparation));
  }
});

test('split terminal preparation requires its full budget and keeps confirmation time after each stage',async()=>{
  const budget=2*RUNNER_LIMITS.prewarm_ms+RUNNER_LIMITS.prewarm_confirm_ms;
  for(const remainingAfterTick of [budget-1,budget,budget+1]) {
    let elapsed=0;
    const f=splitFixture([{state:'complete',runner_acknowledged:true},{state:'pending'},{state:'pending'},{state:'prepared'}],
      {limits:{duration_ms:300000},monotonic:()=>elapsed});
    const execute=f.args.api.runFunction;
    f.args.api.runFunction=async(...args)=>{const result=await execute(...args);
      elapsed+=args[1].prewarm_only?30000:!args[1].prewarm_confirm_only?300000-remainingAfterTick:0;return result;};
    assert.deepEqual(await f.run(),{state:'complete'});
    assert.equal(f.calls.length,remainingAfterTick<budget?1:4);
    if(remainingAfterTick>=budget)assert.deepEqual(f.output.at(-1),{dashboard_preparation:'prepared',prewarm_phase:'confirm'});
  }
  for(const overrun of [1,30001]) {
    let elapsed=0;
    const f=splitFixture([{state:'complete',runner_acknowledged:true},{state:'pending'},{state:'prepared'}],
      {limits:{duration_ms:300000},monotonic:()=>elapsed});
    const execute=f.args.api.runFunction;
    f.args.api.runFunction=async(...args)=>{const result=await execute(...args);
      elapsed+=args[1].prewarm_stage==='basis'?30000+overrun:!args[1].prewarm_confirm_only?225000:0;return result;};
    const result=await f.run();assert.deepEqual(result,overrun===1?{state:'complete'}:{state:'complete',dashboard_preparation:'failed'});assert.equal(monitoringExitCode(result),overrun===1?0:1);
    assert.ok(!f.calls.some(row=>row.input.prewarm_stage==='cards'));
    assert.deepEqual(f.output[2],{dashboard_preparation:'failed',error:'request_timeout',stage:'prewarm',prewarm_phase:'cards'});
    assert.equal(f.calls.length,overrun===1?3:2);
    assert.equal(f.output.at(-1).prewarm_phase,'confirm');
    if(overrun===1)assert.equal(f.output.at(-1).preparation_recovered,true);
    else assert.equal(f.output.at(-1).error,'request_timeout');
  }
});

test('split preparation keeps the original ambiguous failure and never repeats a build stage',async()=>{
  for(const phase of ['basis','cards'])for(const failure of [
    new MonitoringAdminError('request_timeout','prewarm'),
    new MonitoringAdminError('remote_error','prewarm',400,'execution',400,{execution_limit:'memory',execution_ms:21293}),
    {state:'failed',execution_code:'BACKGROUND_PREWARM_TIMEOUT'}]) {
    const f=splitFixture([{state:'complete',runner_acknowledged:true},
      phase==='basis'?failure:{state:'pending'},phase==='cards'?failure:{state:'pending'},{state:'prepared'}]);
    assert.deepEqual(await f.run(),{state:'complete'});
    assert.deepEqual(f.calls.slice(1).map(row=>row.input.prewarm_stage??'confirm'),['basis','cards','confirm']);
    const failed=f.output.find(row=>row.dashboard_preparation==='failed');
    assert.equal(failed.prewarm_phase,phase);
    assert.deepEqual(f.output.at(-1),{dashboard_preparation:'prepared',prewarm_phase:'confirm',preparation_recovered:true});
    assert.deepEqual(f.waits,[]);
  }
});

test('split guard denials stop subsequent stages and missing artifacts cannot report preparation success',async()=>{
  for(const phase of ['basis','cards'])for(const code of ['BACKGROUND_PREWARM_DENIED','BACKGROUND_PREWARM_UNSUPPORTED',
    'BACKGROUND_SCOPE_CHANGED','BACKGROUND_LEASE_LOST','BACKGROUND_ACCESS_DENIED','BACKGROUND_RULES_CHANGED']) {
    const f=splitFixture([{state:'complete',runner_acknowledged:true},
      ...(phase==='cards'?[{state:'pending'}]:[]),{state:'failed',execution_code:code},{state:'prepared'}]);
    assert.deepEqual(await f.run(),{state:'complete',dashboard_preparation:'failed'});
    assert.equal(f.calls.length,phase==='basis'?2:3);
    assert.equal(f.output.at(-1).execution_code,code);assert.equal(f.output.at(-1).prewarm_phase,phase);
    assert.ok(!f.output.some(row=>row.dashboard_preparation==='prepared'));
  }
  for(const phase of ['basis','cards']) {
    const skipped=splitFixture([{state:'complete',runner_acknowledged:true},
      ...(phase==='cards'?[{state:'pending'}]:[]),{state:'skipped'},{state:'prepared'}]);
    assert.deepEqual(await skipped.run(),{state:'complete'});
    assert.equal(skipped.calls.length,phase==='basis'?2:3);
    assert.ok(!skipped.output.some(row=>row.dashboard_preparation==='prepared'));
  }
  const missing=splitFixture([{state:'complete',runner_acknowledged:true},{state:'pending'},
    {state:'failed',execution_code:'BACKGROUND_PREWARM_INCOMPLETE'},
    {state:'failed',execution_code:'BACKGROUND_PREWARM_INCOMPLETE'}]);
  assert.deepEqual(await missing.run(),{state:'complete',dashboard_preparation:'failed'});
  assert.equal(missing.calls.length,4);
  assert.equal(missing.output.at(-1).execution_code,'BACKGROUND_PREWARM_INCOMPLETE');
  assert.equal(missing.output.at(-1).prewarm_phase,'confirm');
  assert.ok(!missing.output.some(row=>row.dashboard_preparation==='prepared'));
});

test('split capability requires exact supported prewarm and confirmation versions and retains legacy behavior',async()=>{
  for(const [prewarm,confirmation,preparation,phases] of [
    [1,1,undefined,['prepare','confirm']],[1,1,1,['prepare','confirm']],[1,1,3,['prepare','confirm']],
    [1,2,2,[undefined]],[1,undefined,2,[undefined]],[undefined,1,2,[]]]) {
    const f=fixture([{state:'complete',runner_acknowledged:true},
      ...(phases.length===2?[{state:'pending'},{state:'prepared'}]:[{state:'prepared'}])]);
    f.args.api.getFiles=async()=>({canonical_modules:{...canonical,'lib/runtime':canonical['lib/runtime']+
      [[prewarm,'PREWARM'],[confirmation,'CONFIRMATION'],[preparation,'PREPARATION']]
        .filter(([value])=>value!==undefined).map(([value,key])=>`\nexport const PRIVATE_BACKGROUND_DASHBOARD_${key}_VERSION=${value};`).join('')}});
    assert.deepEqual(await f.run(),{state:'complete'});
    assert.deepEqual(f.output.slice(1).map(row=>row.prewarm_phase),phases);
    assert.ok(!f.calls.some(row=>Object.hasOwn(row.input??{},'prewarm_stage')));
  }
});

test('disabled monitoring does not load credentials modules or contact the host',async()=>{
  const f=fixture([],{enabled:false,loadSources:()=>{throw Error('must not read');},random:()=>{throw Error('must not generate');}});
  assert.deepEqual(await f.run(),{state:'disabled'});assert.deepEqual(f.calls,[]);
  const output=[];assert.equal(await monitoringMain({args:[],env:{},emit:value=>output.push(value)}),0);assert.deepEqual(output,[{state:'disabled'}]);
});

test('runner arguments allow only one explicit app and optional check, never arbitrary operations',()=>{
  assert.deepEqual(parseMonitoringArgs(['--app-id','123','--check']),{appId:'123',check:true});
  for(const args of [[],['--app-id','00123'],['--app-id','123','--app-id','123'],['--app-id','123','--check','--check'],
    ['--app-id','123','--sql','DELETE'],['--app-id','123','--endpoint','unsafe'],['--app-id','123','--source','private'],['--app-id','123','--token',token]])assert.throws(()=>parseMonitoringArgs(args));
});

test('explicit token destination and environment checks happen before any administrative request',()=>{
  let requests=0;const request=()=>{requests++;throw Error('must not request');};
  for(const options of [{token:'app456:wrong',appId:'123'}, {token,appId:'123',env:{TG_CLOUD_API_URL:'https://example.invalid'}},
    {token,appId:'123',env:{TGCLOUD_BETA:'1'}},{token:null,appId:'123'},{token,appId:'0123'}])assert.throws(()=>createMonitoringAdminApi({env:{},fetch:request,...options}));
  assert.equal(requests,0);
});

test('administrative transport pins the official get/run protocol, identity and redirects',async()=>{
  const requests=[],api=createMonitoringAdminApi({token,appId:'123',env:{TGCLOUD_DEBUG:'true'},fetch:async(url,options)=>{
    requests.push({url,options});return Response.json({ok:true,result:requests.length===1?{canonical_modules:canonical}:{result:{state:'complete'}}});
  }});
  assert.deepEqual(await api.getFiles(),{canonical_modules:canonical});
  assert.deepEqual(await api.runFunction({'lib/a':'source'},{runner_id:runner}),{result:{state:'complete'}});
  assert.equal(requests[0].url,'https://cloud.telegram.org/app123/manage/get');assert.equal(requests[0].options.method,'GET');
  assert.equal(requests[1].url,'https://cloud.telegram.org/app123/manage/run');assert.equal(requests[1].options.method,'POST');
  for(const {options} of requests){assert.equal(options.redirect,'error');assert.equal(options.headers.Authorization,'Bearer '+token);assert.ok(options.signal instanceof AbortSignal);}
  assert.deepEqual(JSON.parse(requests[1].options.body),{module:MONITORING_ENDPOINT,sources:{'lib/a':'source'},args:{runner_id:runner},ctx:{background_worker:'price-monitoring-v1'}});
  assert.throws(()=>api.runFunction({}, {runner_id:runner,action:'approve'}));assert.throws(()=>api.runFunction({}, {runner_id:'not-a-runner'}));assert.equal(requests.length,2);
  for(const retry of ['true',1,null,{}])assert.throws(()=>api.runFunction({}, {runner_id:runner,retry}));
  await api.runFunction({}, {runner_id:runner,retry:true});
  assert.deepEqual(JSON.parse(requests[2].options.body).args,{runner_id:runner,retry:true});
  await api.runFunction({}, {runner_id:runner,status_only:true});
  assert.deepEqual(JSON.parse(requests[3].options.body).args,{runner_id:runner,status_only:true});
  for(const status_only of [false,'true',1,null,{}])assert.throws(()=>api.runFunction({}, {runner_id:runner,status_only}));
  for(const retry of [true,false])assert.throws(()=>api.runFunction({}, {runner_id:runner,status_only:true,retry}));
  assert.equal(requests.length,4);
  await api.runFunction({}, {runner_id:runner,prewarm_only:true});
  assert.deepEqual(JSON.parse(requests[4].options.body).args,{runner_id:runner,prewarm_only:true});
  for(const prewarm_only of [false,'true',1,null,{}])assert.throws(()=>api.runFunction({}, {runner_id:runner,prewarm_only}));
  for(const input of [{retry:true},{retry:false},{status_only:true}])assert.throws(()=>api.runFunction({}, {runner_id:runner,prewarm_only:true,...input}));
  assert.equal(requests.length,5);
  for(const skip_analytics of ['true',1,null,{},[]])assert.throws(()=>api.runFunction({}, {runner_id:runner,skip_analytics}));
  for(const skip_analytics of [true,false]) {
    for(const mode of [{status_only:true},{prewarm_only:true}])assert.throws(()=>api.runFunction({}, {runner_id:runner,...mode,skip_analytics}));
    await api.runFunction({}, {runner_id:runner,skip_analytics});
    assert.deepEqual(JSON.parse(requests.at(-1).options.body).args,{runner_id:runner,skip_analytics});
  }
  assert.equal(requests.length,7);
  for(const yield_only of ['true',1,null,{},[]])assert.throws(()=>api.runFunction({}, {runner_id:runner,yield_only}));
  for(const yield_only of [true,false]) {
    for(const other of [{retry:true},{retry:false},{status_only:true},{prewarm_only:true},{skip_analytics:true},{skip_analytics:false}])
      assert.throws(()=>api.runFunction({}, {runner_id:runner,...other,yield_only}));
    await api.runFunction({}, {runner_id:runner,yield_only});
    assert.deepEqual(JSON.parse(requests.at(-1).options.body).args,{runner_id:runner,yield_only});
  }
  assert.equal(requests.length,9);
});

test('runner reserves work, durable yield and prewarm budgets before claiming a cycle',async()=>{
  const reserve=2*RUNNER_LIMITS.request_ms+RUNNER_LIMITS.prewarm_ms+1000;
  for(const [remaining,steps,inspect] of [[reserve-1,2,true],[reserve,2,false],[reserve+1,2,false],[reserve+1,1,true]]) {
    const f=fixture([{state:'complete'}],{limits:{duration_ms:remaining,steps}});
    assert.equal((await f.run()).state,inspect?'partial':'complete');
    const input=f.calls.find(call=>call.operation==='run').input;
    assert.deepEqual(input,{runner_id:runner,...(inspect?{status_only:true}:{})});
  }
});

test('work budget includes source loading despite wall-clock changes and cannot skip analytics',async()=>{
  const reserve=2*RUNNER_LIMITS.request_ms+RUNNER_LIMITS.prewarm_ms+1000;
  for(const [elapsed,wallShift,inspect] of [[80000,-3600000,true],[0,3600000,false]]) {
    let monotonic=0,wall=start;
    const f=fixture([{state:'complete'}],{limits:{duration_ms:reserve+79000},now:()=>wall,monotonic:()=>monotonic});
    f.args.api.getFiles=async()=>{monotonic+=elapsed;wall+=wallShift;return {canonical_modules:canonical};};
    assert.equal((await f.run()).state,inspect?'partial':'complete');
    const call=f.calls.find(row=>row.operation==='run');
    assert.deepEqual(call.input,{runner_id:runner,...(inspect?{status_only:true}:{})});
    assert.equal(call.value.timeoutMs,Math.min(RUNNER_LIMITS.request_ms,reserve+79000-elapsed));
  }
});

test('runner checkpoints before exhausting its time or final request and never prewarms a continuation',async()=>{
  const retry_at=new Date(start+900000).toISOString();
  for(const mode of ['time','steps']) {
    let elapsed=0;
    const f=fixture([{state:'running',checked:161,total:161},
      {state:'partial',checked:161,total:161,continuation_pending:true,retry_at}],{
      limits:mode==='time'?{duration_ms:260000}:{steps:2},monotonic:()=>elapsed});
    f.args.api.getFiles=async()=>({canonical_modules:{...canonical,'lib/runtime':canonical['lib/runtime']+'\nexport const PRIVATE_BACKGROUND_DASHBOARD_PREWARM_VERSION=1;'}});
    const execute=f.args.api.runFunction;
    f.args.api.runFunction=async(...args)=>{const response=await execute(...args);if(mode==='time'&&!args[1].yield_only)elapsed+=60000;return response;};
    assert.deepEqual(await f.run(),{state:'partial',checked:161,total:161,continuation_pending:true,retry_at});
    assert.deepEqual(f.calls.map(call=>call.input),[{runner_id:runner},{runner_id:runner,yield_only:true}]);
    assert.equal(f.calls[1].value.timeoutMs,RUNNER_LIMITS.request_ms);
    assert.ok(!f.output.some(row=>Object.hasOwn(row,'dashboard_preparation')));assert.deepEqual(f.waits,[]);
  }
});

test('a continuation response is terminal even with ample time and manual retry enabled',async()=>{
  const pending={state:'partial',continuation_pending:true,retry_at:new Date(start+900000).toISOString()};
  const f=fixture([pending,{state:'complete',runner_acknowledged:true}],{retry:true});
  assert.deepEqual(await f.run(),pending);
  assert.deepEqual(f.calls.filter(row=>row.operation==='run').map(row=>row.input),[{runner_id:runner,retry:true}]);
  assert.deepEqual(f.waits,[]);assert.deepEqual(f.output,[pending]);
});

test('an insufficient initial budget cannot retry or prewarm a previously completed cycle',async()=>{
  const f=fixture([{state:'complete',runner_acknowledged:true,checked:161,total:161}],{
    retry:true,limits:{duration_ms:200000}});
  f.args.api.getFiles=async()=>({canonical_modules:{...canonical,'lib/runtime':canonical['lib/runtime']+'\nexport const PRIVATE_BACKGROUND_DASHBOARD_PREWARM_VERSION=1;'}});
  assert.deepEqual(await f.run(),{state:'partial',checked:161,total:161});
  assert.deepEqual(f.calls.map(row=>row.input),[{runner_id:runner,status_only:true}]);
  assert.ok(!f.output.some(row=>row.state==='complete'||Object.hasOwn(row,'dashboard_preparation')));
});

test('lost yield response is reconciled through status without repeating the checkpoint or provider tick',async()=>{
  let elapsed=0;
  const pending={state:'partial',continuation_pending:true,retry_at:new Date(start+900000).toISOString(),runner_acknowledged:true};
  const f=fixture([{state:'running'},new MonitoringAdminError('request_timeout','tick'),pending],{
    limits:{duration_ms:300000},monotonic:()=>elapsed,sleep:async ms=>{elapsed+=ms;}});
  const execute=f.args.api.runFunction;
  f.args.api.runFunction=async(...args)=>{
    if(!args[1].status_only)elapsed+=90000;
    return execute(...args);
  };
  assert.deepEqual(await f.run(),{state:'partial',continuation_pending:true,retry_at:pending.retry_at});
  assert.deepEqual(f.calls.filter(row=>row.operation==='run').map(row=>row.input),
    [{runner_id:runner},{runner_id:runner,yield_only:true},{runner_id:runner,status_only:true}]);
  assert.ok(!f.output.some(row=>Object.hasOwn(row,'dashboard_preparation')));
});

test('an old pending continuation cannot acknowledge an uncertain claim by another runner',async()=>{
  const pending={state:'partial',continuation_pending:true,retry_at:new Date(start+900000).toISOString(),runner_acknowledged:false};
  const f=fixture([new MonitoringAdminError('network_error','tick'),pending,pending,pending]);
  await assert.rejects(f.run(),error=>error.reason==='recovery_exhausted');
  assert.deepEqual(f.calls.filter(row=>row.operation==='run').map(row=>row.input),
    [{runner_id:runner},...Array.from({length:3},()=>({runner_id:runner,status_only:true}))]);
  assert.ok(!f.output.some(row=>row.continuation_pending===true));
});

test('recovered provider ticks wait for the live lease before checkpointing and never claim an unsaved continuation',async()=>{
  for(const leaseDelay of [20000,100000]) {
    let elapsed=0;
    const retry_at=new Date(start+90000+leaseDelay).toISOString();
    const pending={state:'partial',continuation_pending:true,retry_at:new Date(start+900000).toISOString()};
    const f=fixture([new MonitoringAdminError('network_error','tick'),{state:'running',retry_at},pending],{
      limits:{duration_ms:250000},now:()=>start+elapsed,monotonic:()=>elapsed,sleep:async ms=>{elapsed+=ms;}});
    const execute=f.args.api.runFunction;
    f.args.api.runFunction=async(...args)=>{if(!args[1].status_only&&!args[1].yield_only)elapsed+=90000;return execute(...args);};
    const result=await f.run(),inputs=f.calls.filter(row=>row.operation==='run').map(row=>row.input);
    assert.deepEqual(inputs.slice(0,2),[{runner_id:runner},{runner_id:runner,status_only:true}]);
    assert.ok(elapsed>=90000+leaseDelay);
    if(leaseDelay===20000) {
      assert.deepEqual(result,pending);assert.deepEqual(inputs[2],{runner_id:runner,yield_only:true});
    } else {
      assert.equal(inputs.length,2);assert.deepEqual(result,{state:'partial',retry_at});
    }
  }
});

test('a legacy read-only yield reply cannot trigger more work or claim a continuation',async()=>{
  const f=fixture([{state:'running',checked:1,total:2},{state:'running',checked:1,total:2}],{limits:{steps:2}});
  assert.deepEqual(await f.run(),{state:'partial',checked:1,total:2});
  assert.deepEqual(f.calls.filter(row=>row.operation==='run').map(row=>row.input),[{runner_id:runner},{runner_id:runner,yield_only:true}]);
});

test('only well-formed continuation metadata enters sanitized runner output',()=>{
  const retry_at=new Date(start+900000).toISOString();
  assert.deepEqual(monitoringSummary({state:'partial',continuation_pending:true,retry_at,secret:token}),
    {state:'partial',retry_at,continuation_pending:true});
  for(const value of [{state:'partial',continuation_pending:true},
    ...['running','complete','waiting'].map(state=>({state,continuation_pending:true,retry_at})),
    ...['true',1,null,{}].map(continuation_pending=>({state:'partial',continuation_pending,retry_at}))])assert.throws(()=>monitoringSummary(value));
});

test('acknowledged completion prepares the dashboard once in a separate bounded optional request',async()=>{
  const f=fixture([{state:'complete',checked:2,total:2,runner_acknowledged:true},{state:'prepared',private_data:token}]);
  f.args.api.getFiles=async()=>({canonical_modules:{...canonical,'lib/runtime':canonical['lib/runtime']+'\nexport const PRIVATE_BACKGROUND_DASHBOARD_PREWARM_VERSION=1;'}});
  assert.deepEqual(await f.run(),{state:'complete',checked:2,total:2});
  assert.deepEqual(f.calls.map(call=>call.input),[{runner_id:runner},{runner_id:runner,prewarm_only:true}]);
  assert.equal(f.calls[1].value.timeoutMs,RUNNER_LIMITS.prewarm_ms);
  assert.deepEqual(f.output,[{state:'complete',checked:2,total:2},{dashboard_preparation:'prepared'}]);
});

test('preparation errors preserve monitoring completion and fail the unconfirmed workflow outcome',async()=>{
  for(const [failure,expected] of [
    [new MonitoringAdminError('network_error','prewarm'),{error:'network_error'}],
    [Object.assign(new MonitoringAdminError('remote_error','prewarm',400,'execution',400),{description:token,parameters:{log:[token]}}),
      {error:'remote_error',http_status:400,remote_error:'execution',remote_code:400}],
    [Error(token),{error:'unexpected_error'}],
    [{state:'failed'},{error:'invalid_result'}],[{arbitrary:token},{error:'invalid_result'}],
  ]) {
    const f=fixture([{state:'complete',runner_acknowledged:true},failure]);
    f.args.api.getFiles=async()=>({canonical_modules:{...canonical,'lib/runtime':canonical['lib/runtime']+'\nexport const PRIVATE_BACKGROUND_DASHBOARD_PREWARM_VERSION=1;'}});
    assert.deepEqual(await f.run(),{state:'complete',dashboard_preparation:'failed'});
    assert.equal(f.calls.length,2);assert.deepEqual(f.waits,[]);
    assert.deepEqual(f.output,[{state:'complete'},{dashboard_preparation:'failed',...expected,stage:'prewarm'}]);
    assert.ok(!JSON.stringify(f.output).includes(token));
  }
});

test('dashboard preparation is skipped for old runtimes, unacknowledged cycles and exhausted budgets',async()=>{
  for(const mode of ['old_runtime','unacknowledged','partial','time','steps']) {
    const f=fixture([{state:mode==='partial'?'partial':'complete',runner_acknowledged:mode!=='unacknowledged'}],
      mode==='time'?{limits:{duration_ms:RUNNER_LIMITS.prewarm_ms-1}}:mode==='steps'?{limits:{steps:1}}:{});
    f.args.api.getFiles=async()=>({canonical_modules:{...canonical,'lib/runtime':canonical['lib/runtime']+(mode==='old_runtime'?'':'\nexport const PRIVATE_BACKGROUND_DASHBOARD_PREWARM_VERSION=1;')}});
    assert.equal((await f.run()).state,['partial','time','steps'].includes(mode)?'partial':'complete');
    assert.equal(f.calls.length,1);assert.equal(f.output.length,1);
  }
});

test('acknowledged lost-response recovery can prepare once without replaying the completed tick',async()=>{
  const f=fixture([new MonitoringAdminError('network_error','tick'),{state:'complete',runner_acknowledged:true},{state:'skipped'}]);
  f.args.api.getFiles=async()=>({canonical_modules:{...canonical,'lib/runtime':canonical['lib/runtime']+'\nexport const PRIVATE_BACKGROUND_DASHBOARD_PREWARM_VERSION=1;'}});
  assert.deepEqual(await f.run(),{state:'complete'});
  assert.deepEqual(f.calls.map(call=>call.input),[{runner_id:runner},{runner_id:runner,status_only:true},{runner_id:runner,prewarm_only:true}]);
  assert.deepEqual(f.output.at(-1),{dashboard_preparation:'skipped'});
});

test('confirmation transport accepts only the fixed exclusive read-only flag and prewarm stage',async()=>{
  const requests=[],api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async(_url,options)=>{
    requests.push(JSON.parse(options.body));return Response.json({ok:true,result:{result:{state:'prepared'}}});
  }});
  await api.runFunction({}, {runner_id:runner,prewarm_confirm_only:true},{timeoutMs:RUNNER_LIMITS.prewarm_confirm_ms});
  assert.deepEqual(requests,[{module:MONITORING_ENDPOINT,sources:{},args:{runner_id:runner,prewarm_confirm_only:true},
    ctx:{background_worker:'price-monitoring-v1'}}]);
  for(const prewarm_confirm_only of [false,'true',1,null,{},[]])assert.throws(()=>api.runFunction({}, {runner_id:runner,prewarm_confirm_only}));
  for(const key of ['retry','status_only','prewarm_only','skip_analytics','yield_only'])for(const value of [true,false])
    assert.throws(()=>api.runFunction({}, {runner_id:runner,prewarm_confirm_only:true,[key]:value}));
  for(const extra of [{sql:'SELECT 1'},{action:'refresh'},{provider:'marketapp'},{confirmation:true}])
    assert.throws(()=>api.runFunction({}, {runner_id:runner,prewarm_confirm_only:true,...extra}));
  assert.equal(requests.length,1);
  const failed=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async()=>Response.json(
    {ok:false,error_type:'CODE_RUN_FAILED',description:'BACKGROUND_PREWARM_CONFIRMATION_FAILED'},{status:400})});
  await assert.rejects(failed.runFunction({}, {runner_id:runner,prewarm_confirm_only:true}),error=>
    error.stage==='prewarm'&&error.execution_code==='BACKGROUND_PREWARM_CONFIRMATION_FAILED');
});

test('capable runtimes stage once then confirm in a separate bounded request before claiming preparation',async()=>{
  for(const stagedState of ['pending','skipped']) {
    const f=confirmationFixture([{state:'complete',runner_acknowledged:true},{state:stagedState,private_data:token},{state:'prepared',private_data:token}]);
    assert.deepEqual(await f.run(),{state:'complete'});
    assert.deepEqual(f.calls.map(call=>call.input),[{runner_id:runner},{runner_id:runner,prewarm_only:true},{runner_id:runner,prewarm_confirm_only:true}]);
    assert.deepEqual(f.calls.slice(1).map(call=>call.value.timeoutMs),[30000,15000]);
    assert.deepEqual(f.output,[{state:'complete'},{dashboard_preparation:stagedState,prewarm_phase:'prepare'},
      {dashboard_preparation:'prepared',prewarm_phase:'confirm'}]);
    assert.deepEqual(f.waits,[]);
  }
});

test('ambiguous preparation failures are reconciled without replaying a build and retain the original diagnostic',async()=>{
  const cases=[
    new MonitoringAdminError('network_error','prewarm'),
    new MonitoringAdminError('request_timeout','prewarm'),
    new MonitoringAdminError('http_error','prewarm',502),
    new MonitoringAdminError('remote_error','prewarm',400,'execution',400,{execution_ms:25003,prewarm_phase:'confirm'}),
    new MonitoringAdminError('remote_error','prewarm',500,'internal',500),
    new MonitoringAdminError('remote_error','prewarm',400,'execution',400,{execution_limit:'cpu',execution_ms:21120}),
    new MonitoringAdminError('remote_error','prewarm',400,'execution',400,{execution_code:'BACKGROUND_PREWARM_TIMEOUT'}),
    ...['invalid_json','invalid_response','invalid_envelope','invalid_result','response_too_large'].map(reason=>new MonitoringAdminError(reason,'prewarm')),
    {state:'prepared'},null,{state:'failed',description:token}
  ];
  for(const failure of cases) {
    const f=confirmationFixture([{state:'complete',runner_acknowledged:true},failure,{state:'prepared'}]);
    assert.deepEqual(await f.run(),{state:'complete'});
    assert.equal(f.calls.length,3);assert.equal(f.calls.filter(row=>row.input.prewarm_only).length,1);
    assert.equal(f.output[1].dashboard_preparation,'failed');assert.equal(f.output[1].prewarm_phase,'prepare');
    assert.equal(f.output[1].error,failure instanceof MonitoringAdminError?failure.reason:'invalid_result');
    if(failure?.execution_ms!==undefined)assert.equal(f.output[1].execution_ms,failure.execution_ms);
    assert.deepEqual(f.output.at(-1),{dashboard_preparation:'prepared',prewarm_phase:'confirm',preparation_recovered:true});
    assert.ok(!JSON.stringify(f.output).includes(token));assert.deepEqual(f.waits,[]);
  }
});

test('denied scope and lease guards or unclassified client failures never enter confirmation recovery',async()=>{
  for(const failure of [
    ...['BACKGROUND_PREWARM_DENIED','BACKGROUND_PREWARM_UNSUPPORTED','BACKGROUND_SCOPE_CHANGED','BACKGROUND_LEASE_LOST',
      'BACKGROUND_ACCESS_DENIED','BACKGROUND_RULES_CHANGED']
      .map(execution_code=>new MonitoringAdminError('remote_error','prewarm',400,'execution',400,{execution_code})),
    ...[400,401,403,404,429].map(status=>new MonitoringAdminError('http_error','prewarm',status)),
    new MonitoringAdminError('remote_error','prewarm',400,'endpoint',400),
    new MonitoringAdminError('remote_error','prewarm',400,'other',400),Error(token)
  ]) {
    const f=confirmationFixture([{state:'complete',runner_acknowledged:true},failure,{state:'prepared'}]);
    assert.deepEqual(await f.run(),{state:'complete',dashboard_preparation:'failed'});
    assert.equal(f.calls.length,2);assert.equal(f.output.at(-1).dashboard_preparation,'failed');
    assert.equal(f.output.at(-1).prewarm_phase,'prepare');
    assert.ok(!f.output.some(row=>row.dashboard_preparation==='prepared'));assert.ok(!JSON.stringify(f.output).includes(token));
  }
});

test('fixed bridge preparation failures preserve guard diagnostics and only safe cases enter read-only confirmation',async()=>{
  const denied=['BACKGROUND_PREWARM_DENIED','BACKGROUND_PREWARM_UNSUPPORTED','BACKGROUND_SCOPE_CHANGED',
    'BACKGROUND_LEASE_LOST','BACKGROUND_ACCESS_DENIED','BACKGROUND_RULES_CHANGED'];
  for(const code of [...denied,'BACKGROUND_PREWARM_TIMEOUT','BACKGROUND_PREWARM_INCOMPLETE','BACKGROUND_PREWARM_CONFIRMATION_FAILED']) {
    const f=confirmationFixture([{state:'complete',runner_acknowledged:true},{state:'failed',execution_code:code},{state:'prepared'}]);
    const result=await f.run();assert.deepEqual(result,denied.includes(code)?{state:'complete',dashboard_preparation:'failed'}:{state:'complete'});assert.equal(monitoringExitCode(result),denied.includes(code)?1:0);
    assert.deepEqual(f.output[1],{dashboard_preparation:'failed',error:'remote_error',stage:'prewarm',
      remote_error:'execution',execution_code:code,prewarm_phase:'prepare'});
    assert.equal(f.calls.length,denied.includes(code)?2:3);
    assert.equal(f.output.some(row=>row.preparation_recovered===true),!denied.includes(code));
    assert.deepEqual(f.waits,[]);
  }
});

test('fixed bridge confirmation failure cannot be mistaken for successful preparation',async()=>{
  const f=confirmationFixture([{state:'complete',runner_acknowledged:true},{state:'pending'},
    {state:'failed',execution_code:'BACKGROUND_PREWARM_INCOMPLETE'}]);
  assert.deepEqual(await f.run(),{state:'complete',dashboard_preparation:'failed'});
  assert.deepEqual(f.output.at(-1),{dashboard_preparation:'failed',error:'remote_error',stage:'prewarm',
    remote_error:'execution',execution_code:'BACKGROUND_PREWARM_INCOMPLETE',prewarm_phase:'confirm'});
  assert.equal(f.calls.length,3);assert.ok(!f.output.some(row=>row.dashboard_preparation==='prepared'));
  assert.deepEqual(f.waits,[]);
});

test('fixed bridge failures work with legacy preparation and malformed diagnostic fields are never forwarded',async()=>{
  const legacy=fixture([{state:'complete',runner_acknowledged:true},{state:'failed',execution_code:'BACKGROUND_PREWARM_TIMEOUT'}]);
  legacy.args.api.getFiles=async()=>({canonical_modules:{...canonical,'lib/runtime':canonical['lib/runtime']
    +'\nexport const PRIVATE_BACKGROUND_DASHBOARD_PREWARM_VERSION=1;'}});
  assert.deepEqual(await legacy.run(),{state:'complete',dashboard_preparation:'failed'});assert.equal(legacy.calls.length,2);
  assert.equal(legacy.output.at(-1).execution_code,'BACKGROUND_PREWARM_TIMEOUT');
  for(const result of [{state:'failed',execution_code:token},{state:'failed',execution_code:'BACKGROUND_PREWARM_TIMEOUT',description:token},
    {state:'failed',execution_code:{secret:token}},{state:'failed',execution_code:'BACKGROUND_PREWARM_TIMEOUT '+token}]) {
    const f=confirmationFixture([{state:'complete',runner_acknowledged:true},{state:'pending'},result]);
    assert.deepEqual(await f.run(),{state:'complete',dashboard_preparation:'failed'});
    assert.equal(f.output.at(-1).error,'invalid_result');assert.equal(f.output.at(-1).execution_code,'BACKGROUND_PREWARM_CONFIRMATION_FAILED');
    assert.ok(!JSON.stringify(f.output).includes(token));assert.equal(f.calls.length,3);
    assert.ok(!f.output.some(row=>row.dashboard_preparation==='prepared'));
  }
});

test('authentication status cannot become confirmable through an execution-error envelope',async()=>{
  for(const status of [401,403]) {
    let requests=0;
    const api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async url=>{
      if(url.endsWith('/get'))return Response.json({ok:true,result:{canonical_modules:{...canonical,'lib/runtime':canonical['lib/runtime']
        +'\nexport const PRIVATE_BACKGROUND_DASHBOARD_PREWARM_VERSION=1;\nexport const PRIVATE_BACKGROUND_DASHBOARD_CONFIRMATION_VERSION=1;'}}});
      requests++;
      return requests===1?Response.json({ok:true,result:{result:{state:'complete',runner_acknowledged:true}}})
        :Response.json({ok:false,error_type:'CODE_RUN_FAILED',description:'BACKGROUND_PREWARM_TIMEOUT',parameters:{time:0.02}},{status});
    }});
    const f=fixture([],{api});assert.deepEqual(await f.run(),{state:'complete',dashboard_preparation:'failed'});
    assert.equal(requests,2);
    assert.deepEqual(f.output.at(-1),{dashboard_preparation:'failed',error:'remote_error',stage:'prewarm',http_status:status,
      remote_error:'execution',execution_ms:20,execution_code:'BACKGROUND_PREWARM_TIMEOUT',prewarm_phase:'prepare'});
    assert.ok(!f.output.some(row=>row.prewarm_phase==='confirm'));
  }
});

test('unconfirmed or malformed confirmation never claims prepared and does not retry either operation',async()=>{
  for(const result of [null,false,true,{},[],{state:'pending'},{state:'failed'},{state:'skipped'},{state:'complete'},{prepared:true},
    {state:true},{state:'prepared ',description:token},new MonitoringAdminError('remote_error','prewarm',400,'execution',400,
      {execution_ms:10001,execution_code:'BACKGROUND_PREWARM_TIMEOUT',prewarm_phase:'prepare'})]) {
    const f=confirmationFixture([{state:'complete',runner_acknowledged:true},{state:'pending'},result]);
    assert.deepEqual(await f.run(),{state:'complete',dashboard_preparation:'failed'});
    assert.equal(f.calls.length,3);assert.deepEqual(f.waits,[]);
    const failure=f.output.at(-1);
    assert.equal(failure.dashboard_preparation,'failed');assert.equal(failure.prewarm_phase,'confirm');
    assert.equal(failure.execution_code,result instanceof MonitoringAdminError?'BACKGROUND_PREWARM_TIMEOUT':
      result?.state==='skipped'?'BACKGROUND_PREWARM_INCOMPLETE':'BACKGROUND_PREWARM_CONFIRMATION_FAILED');
    assert.ok(!f.output.some(row=>row.dashboard_preparation==='prepared'));assert.ok(!JSON.stringify(f.output).includes(token));
  }
});

test('two-stage work reserves both preparation requests before claiming a cycle',async()=>{
  const reserve=2*RUNNER_LIMITS.request_ms+RUNNER_LIMITS.prewarm_ms+RUNNER_LIMITS.prewarm_confirm_ms+1000;
  for(const [remaining,steps,inspect] of [[reserve-1,3,true],[reserve,3,false],[reserve+1,3,false],[reserve+1,2,true]]) {
    const f=confirmationFixture([{state:'complete',runner_acknowledged:true},{state:'pending'},{state:'prepared'}],
      {limits:{duration_ms:remaining,steps}});
    assert.equal((await f.run()).state,inspect?'partial':'complete');
    assert.deepEqual(f.calls[0].input,{runner_id:runner,...(inspect?{status_only:true}:{})});
    assert.equal(f.calls.length,inspect?1:3);
  }
});

test('terminal preparation needs the full two-request budget and retains independent confirmation time',async()=>{
  const budget=RUNNER_LIMITS.prewarm_ms+RUNNER_LIMITS.prewarm_confirm_ms;
  for(const remainingAfterTick of [budget-1,budget,budget+1]) {
    let elapsed=0;
    const f=confirmationFixture([{state:'complete',runner_acknowledged:true},{state:'pending'},{state:'prepared'}],
      {limits:{duration_ms:300000},monotonic:()=>elapsed});
    const execute=f.args.api.runFunction;
    f.args.api.runFunction=async(...args)=>{const result=await execute(...args);
      elapsed+=args[1].prewarm_only?RUNNER_LIMITS.prewarm_ms:!args[1].prewarm_confirm_only?300000-remainingAfterTick:0;
      return result;};
    assert.deepEqual(await f.run(),{state:'complete'});
    assert.equal(f.calls.length,remainingAfterTick<budget?1:3);
    if(remainingAfterTick>=budget)assert.deepEqual(f.output.at(-1),{dashboard_preparation:'prepared',prewarm_phase:'confirm'});
  }
  let elapsed=0;
  const f=confirmationFixture([{state:'complete',runner_acknowledged:true},{state:'pending'},{state:'prepared'}],
    {limits:{duration_ms:300000},monotonic:()=>elapsed});
  const execute=f.args.api.runFunction;
  f.args.api.runFunction=async(...args)=>{const result=await execute(...args);elapsed+=args[1].prewarm_only?30001:255000;return result;};
  const result=await f.run();assert.deepEqual(result,{state:'complete',dashboard_preparation:'failed'});assert.equal(monitoringExitCode(result),1);
  assert.equal(f.calls.length,2);
  assert.deepEqual(f.output.at(-1),{dashboard_preparation:'failed',error:'request_timeout',stage:'prewarm',prewarm_phase:'confirm'});
});

test('unrecognized confirmation capability keeps legacy prewarm behavior',async()=>{
  for(const declaration of ['', '\nexport const PRIVATE_BACKGROUND_DASHBOARD_CONFIRMATION_VERSION=2;']) {
    const f=fixture([{state:'complete',runner_acknowledged:true},{state:'prepared'}]);
    f.args.api.getFiles=async()=>({canonical_modules:{...canonical,'lib/runtime':canonical['lib/runtime']
      +'\nexport const PRIVATE_BACKGROUND_DASHBOARD_PREWARM_VERSION=1;'+declaration}});
    assert.deepEqual(await f.run(),{state:'complete'});
    assert.equal(f.calls.length,2);assert.deepEqual(f.output.at(-1),{dashboard_preparation:'prepared'});
  }
});

test('timeouts and remote errors are bounded and never echoed or retried',async()=>{
  let requests=0;const api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async(_url,{signal})=>{
    requests++;return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('private provider URL and token')),{once:true}));
  }});
  await assert.rejects(api.getFiles({timeoutMs:5}),{message:'BACKGROUND_MONITORING_STOPPED'});assert.equal(requests,1);
  for(const response of [Response.json({ok:false,description:token}),Response.json({ok:true,result:{secret:token}},{status:302}),new Response(token)]) {
    const failed=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async()=>response});
    await assert.rejects(failed.getFiles(),{message:'BACKGROUND_MONITORING_STOPPED'});
  }
  const oversized=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async()=>new Response('x'.repeat(RUNNER_LIMITS.response_bytes+1))});
  await assert.rejects(oversized.runFunction({}, {runner_id:runner}),{message:'BACKGROUND_MONITORING_STOPPED'});
});

test('read-only check builds only the needed deployed dependency closure without invoking the worker',async()=>{
  const f=fixture([],{enabled:false,check:true});assert.deepEqual(await f.run(),{state:'ready',modules:4});
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].operation,'get');assert.deepEqual(f.waits,[]);
  const missing=fixture([],{loadSources:()=>({...local,coreSource:"import './missing.js';"})});
  await assert.rejects(missing.run(),/Missing administration dependency/);assert.equal(missing.calls.length,1);
});

test('an interrupted successful source response retries only the read-only download before starting the worker',async()=>{
  let reads=0,writes=0,loads=0;
  const api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async(url)=>{
    if(url.endsWith('/get')) {
      assert.equal(loads,0);assert.equal(writes,0);
      if(++reads===1) {
        let chunks=0;
        return new Response(new ReadableStream({pull(controller){
          if(chunks++===0)controller.enqueue(new TextEncoder().encode('{"ok":true,"result":'));
          else controller.error(new TypeError(token+' interrupted source body'));
        }}),{status:200});
      }
      return Response.json({ok:true,result:{canonical_modules:canonical}});
    }
    writes++;return Response.json({ok:true,result:{result:{state:'complete'}}});
  }});
  const f=fixture([],{api,loadSources:()=>{loads++;assert.equal(reads,2);return local;}});
  assert.deepEqual(await f.run(),{state:'complete'});
  assert.equal(reads,2);assert.equal(writes,1);assert.equal(loads,1);assert.deepEqual(f.waits,[1000]);
  assert.deepEqual(f.output,[{state:'recovering',error:'network_error',stage:'get_files',http_status:200},{state:'complete'}]);
  assert.ok(!JSON.stringify(f.output).includes(token));
});

test('source recovery has two retries with bounded backoff and preserves the terminal failure diagnostics',async()=>{
  for(const [reason,httpStatus] of [['network_error',200],['request_timeout',200],['http_error',503]]) {
    let reads=0,loads=0,writes=0;const failure=new MonitoringAdminError(reason,'get_files',httpStatus);
    const f=fixture([],{loadSources:()=>{loads++;return local;},api:{
      getFiles:async()=>{reads++;throw failure;},runFunction:async()=>{writes++;return {result:{state:'complete'}};}}});
    await assert.rejects(f.run(),error=>error===failure);
    assert.equal(reads,3);assert.equal(loads,0);assert.equal(writes,0);assert.deepEqual(f.waits,[1000,2000]);
    assert.deepEqual(f.output,Array.from({length:2},()=>({state:'recovering',error:reason,stage:'get_files',http_status:httpStatus})));
  }
});

test('source retries use the original deadline and never start after waiting exhausts it',async()=>{
  for(const [budget,elapsedBeforeFailure,waitElapsed,expectedReads,expectedWaits] of [
    [1000,0,1000,1,[]],[2000,1000,1000,1,[]],[2000,0,2100,1,[1000]],
    [5000,3000,1000,2,[1000]],
  ]) {
    let elapsed=0,reads=0;const timeouts=[],waits=[],failure=new MonitoringAdminError('network_error','get_files',200);
    const f=fixture([],{limits:{duration_ms:budget},monotonic:()=>elapsed,sleep:async ms=>{waits.push(ms);elapsed+=waitElapsed;},
      api:{getFiles:async({timeoutMs})=>{timeouts.push(timeoutMs);reads++;elapsed+=elapsedBeforeFailure;throw failure;},
        runFunction:async()=>{throw Error('must not execute');}}});
    await assert.rejects(f.run(),error=>error===failure);
    assert.equal(reads,expectedReads);assert.deepEqual(waits,expectedWaits);
    assert.equal(timeouts[0],budget);
    if(reads===2)assert.equal(timeouts[1],1000);
  }
  let readings=0,requests=0;
  const alreadyExpired=fixture([],{limits:{duration_ms:1},monotonic:()=>readings++===0?0:2,
    api:{getFiles:async()=>{requests++;return {canonical_modules:canonical};}}});
  await assert.rejects(alreadyExpired.run(),error=>error.reason==='request_timeout'&&error.stage==='get_files');
  assert.equal(requests,0);
});

test('slow source retries leave an unclaimed cycle for the next scheduled runner',async()=>{
  let elapsed=0,reads=0,loads=0;const sourceTimeouts=[],inputs=[];
  const f=fixture([],{limits:{duration_ms:260000},monotonic:()=>elapsed,sleep:async ms=>{elapsed+=ms;},
    loadSources:()=>{loads++;return local;},api:{
      getFiles:async({timeoutMs})=>{sourceTimeouts.push(timeoutMs);reads++;elapsed+=80000;
        if(reads===1)throw new MonitoringAdminError('network_error','get_files',200);
        return {canonical_modules:canonical};},
      runFunction:async(_sources,input,{timeoutMs})=>{inputs.push({input,timeoutMs});return {result:{state:'complete'}};}}});
  assert.deepEqual(await f.run(),{state:'partial'});assert.equal(reads,2);assert.equal(loads,1);
  assert.deepEqual(sourceTimeouts,[90000,90000]);
  assert.deepEqual(inputs,[{input:{runner_id:runner,status_only:true},timeoutMs:90000}]);
});

test('source authentication, malformed responses, size and remote execution failures are not retried',async()=>{
  const cases=[
    ...[400,401,403,429].map(status=>[()=>new Response(token,{status}),'http_error',status]),
    [()=>new Response('{'+token),'invalid_json',200],
    [()=>Response.json({ok:true,secret:token}),'invalid_envelope',200],
    [()=>Response.json({ok:true,result:{}}),'invalid_response',undefined],
    [()=>new Response('x'.repeat(RUNNER_LIMITS.source_bytes+1)),'response_too_large',200],
    ...[200,400,500].map(status=>[()=>Response.json({ok:false,error_type:'CODE_RUN_FAILED',error_code:400,description:token},{status}),'remote_error',status]),
  ];
  for(const [response,reason,status] of cases) {
    let requests=0,loads=0;
    const api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async()=>{requests++;return response();}});
    const f=fixture([],{api,loadSources:()=>{loads++;return local;}});
    await assert.rejects(f.run(),error=>error.reason===reason&&error.stage==='get_files'&&error.http_status===status);
    assert.equal(requests,1);assert.equal(loads,0);assert.deepEqual(f.waits,[]);assert.deepEqual(f.output,[]);
  }
  const wrongStage=fixture([],{api:{getFiles:async()=>{throw new MonitoringAdminError('network_error','tick',200);}}});
  await assert.rejects(wrongStage.run(),error=>error.reason==='network_error'&&error.stage==='tick');
  assert.deepEqual(wrongStage.waits,[]);assert.deepEqual(wrongStage.output,[]);
});

test('worker waits resume with the same runner ID and sanitized progress only',async()=>{
  const f=fixture([{state:'running',checked:1,total:3,token,items:['gift']},
    {state:'waiting',checked:2,total:3,retry_at:new Date(start+65000).toISOString(),provider_url:'private'},
    {state:'busy',retry_at:new Date(start+67000).toISOString()},
    {state:'complete',checked:3,total:3,proposals:1,account:'private'}]);
  assert.deepEqual(await f.run(),{state:'complete',checked:3,total:3,proposals:1});
  const runs=f.calls.filter(row=>row.operation==='run');assert.equal(runs.length,4);
  assert.ok(runs.every(row=>Object.keys(row.input).join() === 'runner_id'&&row.input.runner_id===runner));
  assert.ok(runs[2].at>=start+65000);assert.ok(runs[3].at>=start+67000);
  assert.ok(f.waits.every(ms=>ms<=60000));assert.ok(!JSON.stringify(f.output).includes('private'));assert.ok(!JSON.stringify(f.output).includes(token));
  assert.equal(runs[0].sources['lib/private-config'],canonical['lib/private-config']);assert.equal(runs[0].sources['lib/background-monitoring'],local.coreSource);
  assert.equal(runs[0].sources['endpoints/unrelated'],undefined);
});

test('a manual retry is sent only on the first tick and never repeats after a terminal failure',async()=>{
  const f=fixture([{state:'running'},{state:'waiting',retry_at:new Date(start+3000).toISOString()},{state:'complete'}],{retry:true});
  assert.equal((await f.run()).state,'complete');
  assert.deepEqual(f.calls.filter(row=>row.operation==='run').map(row=>row.input),
    [{runner_id:runner,retry:true},{runner_id:runner},{runner_id:runner}]);
  const failed=fixture([{state:'failed'},{state:'complete'}],{retry:true});
  assert.equal((await failed.run()).state,'failed');assert.equal(failed.calls.filter(row=>row.operation==='run').length,1);
  const check=fixture([],{check:true,retry:true});await check.run();assert.equal(check.calls.length,1);
});

test('a lost committed response recovers from read-only status without replaying a manual retry',async()=>{
  let durable=null,ticks=0,at=start;const calls=[],output=[],waits=[];
  const api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async(url,options)=>{
    if(url.endsWith('/get'))return Response.json({ok:true,result:{canonical_modules:canonical}});
    const input=JSON.parse(options.body).args;calls.push({input,at});
    if(input.status_only)return Response.json({ok:true,result:{result:durable}});
    if(++ticks===1) {durable={state:'running',checked:1,total:2,retry_at:new Date(start+65000).toISOString()};throw TypeError(token+' response lost after commit');}
    durable={state:'complete',checked:2,total:2};return Response.json({ok:true,result:{result:durable}});
  }});
  const result=await runBackgroundMonitoring({api,enabled:true,retry:true,loadSources:()=>local,random:()=>runner,
    now:()=>at,monotonic:()=>at-start,sleep:async ms=>{waits.push(ms);at+=ms;},emit:value=>output.push(value)});
  assert.deepEqual(result,{state:'complete',checked:2,total:2});
  assert.deepEqual(calls.map(row=>row.input),[{runner_id:runner,retry:true},{runner_id:runner,status_only:true},{runner_id:runner}]);
  assert.ok(calls[2].at>=start+65000);assert.equal(ticks,2);assert.ok(waits.every(ms=>ms<=60000));
  assert.deepEqual(output[0],{state:'recovering',error:'network_error',stage:'tick'});
  assert.ok(!JSON.stringify(output).includes(token));
});

test('recovery returns acknowledged terminal status without issuing another tick',async()=>{
  for(const state of ['complete','paused','disabled','partial','blocked','failed','busy']) {
    const f=fixture([new MonitoringAdminError('request_timeout','tick'),{state,runner_acknowledged:true},{state:'complete'}],{retry:true});
    assert.deepEqual(await f.run(),{state});
    assert.deepEqual(f.calls.filter(row=>row.operation==='run').map(row=>row.input),[{runner_id:runner,retry:true},{runner_id:runner,status_only:true}]);
  }
});

test('failure before claiming a run only reads status and cannot repeat a manual retry',async()=>{
  let ticks=0;const inputs=[];
  const api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async(url,options)=>{
    if(url.endsWith('/get'))return Response.json({ok:true,result:{canonical_modules:canonical}});
    const input=JSON.parse(options.body).args;inputs.push(input);
    if(!input.status_only){ticks++;return new Response(token,{status:503});}
    return Response.json({ok:true,result:{result:{state:'disabled',runner_acknowledged:false}}});
  }});
  const f=fixture([],{api,retry:true});await assert.rejects(f.run(),error=>error.reason==='recovery_exhausted');assert.equal(ticks,1);
  assert.deepEqual(inputs,[{runner_id:runner,retry:true},...Array.from({length:3},()=>({runner_id:runner,status_only:true}))]);
  assert.deepEqual(f.output[0],{state:'recovering',error:'http_error',stage:'tick',http_status:503});
});

test('recovery waits for leases and provider deadlines before continuing with the same runner',async()=>{
  for(const state of ['running','waiting','busy']) {
    const f=fixture([new MonitoringAdminError('network_error','tick'),{state,retry_at:new Date(start+120000).toISOString()},{state:'complete'}]);
    assert.equal((await f.run()).state,'complete');
    const calls=f.calls.filter(row=>row.operation==='run');assert.equal(calls.length,3);assert.equal(calls[1].input.status_only,true);
    assert.ok(calls[2].at>=start+120000);assert.deepEqual(calls[2].input,{runner_id:runner});
    assert.ok(f.waits.every(ms=>ms<=60000));
  }
});

test('status-read failures have a shared recovery cap and exponential bounded backoff',async()=>{
  const f=fixture([new MonitoringAdminError('network_error','tick'),new MonitoringAdminError('http_error','status',502),
    new MonitoringAdminError('request_timeout','status'),{state:'complete',runner_acknowledged:true}]);
  assert.equal((await f.run()).state,'complete');assert.deepEqual(f.waits,[1000,2000,4000]);
  assert.equal(f.calls.filter(row=>row.input?.status_only).length,3);
  const exhausted=fixture([new MonitoringAdminError('network_error','tick'),...Array.from({length:4},()=>new MonitoringAdminError('network_error','status'))]);
  await assert.rejects(exhausted.run(),error=>error.reason==='recovery_exhausted'&&error.stage==='status');
  assert.equal(exhausted.calls.filter(row=>row.operation==='run').length,4);
  assert.deepEqual(exhausted.waits,[1000,2000,4000]);
});

test('an old complete checkpoint cannot falsely acknowledge a delayed tick claim',async()=>{
  const f=fixture([new MonitoringAdminError('network_error','tick'),
    {state:'complete',checked:161,total:161,runner_acknowledged:false},
    {state:'running',checked:1,total:2,retry_at:new Date(start+120000).toISOString(),runner_acknowledged:true},
    {state:'complete',checked:2,total:2}],{retry:true});
  assert.deepEqual(await f.run(),{state:'complete',checked:2,total:2});
  const calls=f.calls.filter(row=>row.operation==='run');
  assert.deepEqual(calls.map(row=>row.input),[{runner_id:runner,retry:true},{runner_id:runner,status_only:true},{runner_id:runner,status_only:true},{runner_id:runner}]);
  assert.ok(calls[3].at>=start+120000);
  assert.ok(!f.output.some(row=>row.state==='complete'&&row.checked===161));
});

test('unacknowledged terminal checkpoints exhaust only read-only recovery and never report success',async()=>{
  for(const runner_acknowledged of [false,undefined,'true',1]) {
    const f=fixture([new MonitoringAdminError('network_error','tick'),
      ...Array.from({length:3},()=>({state:'complete',checked:161,runner_acknowledged}))],{retry:true});
    await assert.rejects(f.run(),error=>error.reason==='recovery_exhausted'&&error.stage==='status');
    assert.equal(f.calls.filter(row=>row.operation==='run').length,4);
    assert.ok(f.calls.filter(row=>row.operation==='run').slice(1).every(row=>row.input.status_only===true));
    assert.ok(!f.output.some(row=>row.state==='complete'));
  }
});

test('recovery shares the original time and step budgets and does not call ahead of a future lease',async()=>{
  const error=()=>new MonitoringAdminError('network_error','tick');
  const one=fixture([error(),{state:'complete'}],{limits:{steps:1}});
  assert.equal((await one.run()).state,'partial');assert.equal(one.calls.length,2);assert.deepEqual(one.waits,[]);
  const two=fixture([error(),{state:'running'},{state:'complete'}],{limits:{steps:2}});
  assert.equal((await two.run()).state,'partial');assert.equal(two.calls.filter(row=>row.operation==='run').length,2);
  const short=fixture([error(),{state:'complete'}],{limits:{duration_ms:1000}});
  assert.equal((await short.run()).state,'partial');assert.equal(short.calls.length,2);assert.deepEqual(short.waits,[]);
  const lease=fixture([error(),{state:'busy',retry_at:new Date(start+100000).toISOString()},{state:'complete'}],{limits:{duration_ms:5000}});
  assert.equal((await lease.run()).state,'partial');assert.equal(lease.calls.filter(row=>row.operation==='run').length,2);assert.deepEqual(lease.waits,[1000]);
});

test('unknown status and nontransient failures stop without speculative writes',async()=>{
  for(const result of [{state:'unknown'},{},{state:'waiting'},new MonitoringAdminError('http_error','status',403),new MonitoringAdminError('remote_error','status',200)]) {
    const f=fixture([new MonitoringAdminError('network_error','tick'),result,{state:'complete'}],{retry:true});
    await assert.rejects(f.run());assert.equal(f.calls.filter(row=>row.operation==='run').length,2);
    assert.equal(f.calls.at(-1).input.status_only,true);
  }
  for(const error of [new MonitoringAdminError('http_error','tick',400),new MonitoringAdminError('http_error','tick',429),
    new MonitoringAdminError('invalid_response','tick'),new MonitoringAdminError('remote_error','tick',200,'internal',500)]) {
    const f=fixture([error,{state:'complete'}]);await assert.rejects(f.run());assert.equal(f.calls.filter(row=>row.operation==='run').length,1);
  }
});

test('completed running steps do not add a client delay after the server allowance has elapsed',async()=>{
  const f=fixture([{state:'running',retry_at:new Date(start-1000).toISOString()},
    {state:'running'},{state:'complete'}]);
  assert.equal((await f.run()).state,'complete');
  assert.deepEqual(f.waits,[]);
  assert.equal(f.calls.filter(call=>call.operation==='run').length,3);
  const future=fixture([{state:'running',retry_at:new Date(start+2500).toISOString()},{state:'complete'}]);
  await future.run();assert.deepEqual(future.waits,[2500]);
  const contention=fixture([{state:'busy',retry_at:new Date(start).toISOString()},{state:'complete'}]);
  await contention.run();assert.deepEqual(contention.waits,[1000]);
});

test('deployed runtime protocol and owner factory are required before check or execution',async()=>{
  for(const check of [false,true])for(const runtime of [undefined,'// export const PRIVATE_BACKGROUND_MONITORING_VERSION=1;',
    canonical['lib/runtime'].replace('VERSION=1','VERSION=2'),canonical['lib/runtime'].replace('export function','function')]) {
    let requests=0;const f=fixture([],{check,api:{getFiles:async()=>({canonical_modules:{...canonical,'lib/runtime':runtime}}),
      runFunction:async()=>{requests++;throw Error('must not execute');}}});
    await assert.rejects(f.run(),{message:'BACKGROUND_MONITORING_STOPPED'});assert.equal(requests,0);assert.deepEqual(f.output,[]);
  }
});

test('scoped-history capability is required before loading or executing a worker against a version-1 runtime',async()=>{
  const marker='export const PRIVATE_BACKGROUND_SCOPED_HISTORY_VERSION=1;';
  for(const check of [false,true])for(const capability of ['',`// ${marker}`,marker.replace('export ',''),marker.replace('const','let'),
    ...['0','2','-1','null','NaN','"1"'].map(value=>marker.replace('VERSION=1',`VERSION=${value}`))]) {
    let reads=0,loads=0,requests=0;
    const runtime=canonical['lib/runtime'].replace(marker,capability);
    const f=fixture([],{check,loadSources:()=>{loads++;return local;},
      api:{getFiles:async()=>{reads++;return {canonical_modules:{...canonical,'lib/runtime':runtime}};},
        runFunction:async()=>{requests++;throw Error('must not execute');}}});
    await assert.rejects(f.run(),{message:'BACKGROUND_MONITORING_STOPPED'});
    assert.equal(reads,1);assert.equal(loads,0);assert.equal(requests,0);assert.deepEqual(f.output,[]);
  }
});

test('terminal worker states and bare busy responses do not trigger further calls',async()=>{
  for(const state of ['complete','partial','paused','disabled','blocked','failed','busy']) {
    const f=fixture([{state}]);assert.equal((await f.run()).state,state);assert.equal(f.calls.length,2);assert.deepEqual(f.waits,[]);
  }
});

test('personal analytics capability is required before loading or executing the worker',async()=>{
  const marker='export const PRIVATE_BACKGROUND_PERSONAL_ANALYTICS_VERSION=1;';
  for(const check of [false,true])for(const capability of ['',`// ${marker}`,marker.replace('export ',''),marker.replace('const','let'),
    ...['0','2','-1','null','NaN','"1"'].map(value=>marker.replace('VERSION=1',`VERSION=${value}`))]) {
    let loads=0,requests=0;
    const f=fixture([],{check,loadSources:()=>{loads++;return local;},api:{
      getFiles:async()=>({canonical_modules:{...canonical,'lib/runtime':canonical['lib/runtime'].replace(marker,capability)}}),
      runFunction:async()=>{requests++;throw Error('must not execute');}}});
    await assert.rejects(f.run(),{message:'BACKGROUND_MONITORING_STOPPED'});
    assert.equal(loads,0);assert.equal(requests,0);
  }
});

test('personal analytics logs expose bounded outcomes without provider details',async()=>{
  const personal_analytics={state:'saved',period_days:30,captured_at:new Date(start).toISOString(),cookie:token,html:'private'};
  const safe={state:'saved',period_days:30,captured_at:new Date(start).toISOString()};
  const f=fixture([{state:'complete',personal_analytics}]);
  assert.deepEqual(await f.run(),{state:'complete',personal_analytics:safe});
  assert.deepEqual(f.output,[{state:'complete',personal_analytics:safe}]);
  for(const row of [{state:'saved',period_days:30},{state:'fresh',period_days:365,captured_at:'bad'},
    {state:'unavailable',reason:token},{state:'saved',period_days:90,captured_at:safe.captured_at},
    {state:'limited',retry_at:'bad'},null]) {
    if(row!==null)assert.throws(()=>monitoringSummary({state:'complete',personal_analytics:row}));
  }
  const partial=fixture([{state:'running',personal_analytics:safe}],{limits:{steps:1}});
  assert.deepEqual(await partial.run(),{state:'partial',personal_analytics:safe});
});

test('deadline and step caps keep durable future work pending instead of calling early',async()=>{
  const later=new Date(start+RUNNER_LIMITS.duration_ms+1).toISOString(),f=fixture([{state:'waiting',retry_at:later}]);
  assert.deepEqual(await f.run(),{state:'partial',retry_at:later});assert.equal(f.calls.length,2);assert.deepEqual(f.waits,[]);
  const limited=fixture([{state:'running'},{state:'running'},{state:'complete'}],{limits:{steps:2}});
  assert.equal((await limited.run()).state,'partial');assert.equal(limited.calls.filter(call=>call.operation==='run').length,2);
  const expired=fixture([{state:'waiting',retry_at:new Date(start+1000).toISOString()},{state:'complete'}],{limits:{duration_ms:1000}});
  assert.equal((await expired.run()).state,'partial');assert.equal(expired.calls.filter(call=>call.operation==='run').length,1);
  for(const limits of [{steps:201},{duration_ms:RUNNER_LIMITS.duration_ms+1},{request_ms:1},{steps:0}])await assert.rejects(fixture([],{limits}).run());
});

test('unknown failures and malformed results stop without a speculative retry',async()=>{
  for(const result of [Error('uncertain commit '+token),{state:'unexpected'}, {error:token}, {state:'waiting'}, {state:'complete',checked:-1}]) {
    const f=fixture([result,{state:'complete'}]);await assert.rejects(f.run());assert.equal(f.calls.filter(call=>call.operation==='run').length,1);
  }
  for(const value of [null,{}, {state:'running',retry_at:'tomorrow'},{state:'complete',total:'3'},{state:'complete',proposals:Infinity}])assert.throws(()=>monitoringSummary(value));
});

test('CLI failure logs contain only safe enums even when the administrative failure contains secrets',async t=>{
  let requests=0;t.mock.method(globalThis,'fetch',async()=>{requests++;throw Error(token+' private source');});
  const output=[],exit=await monitoringMain({args:['--app-id','123'],env:{BACKGROUND_MONITORING_ENABLED:'true',TGCLOUD_TOKEN:token},emit:value=>output.push(value)});
  assert.equal(exit,1);assert.deepEqual(output,[{state:'recovering',error:'network_error',stage:'get_files'},
    {state:'recovering',error:'network_error',stage:'get_files'},{state:'failed',error:'network_error',stage:'get_files'}]);assert.equal(requests,3);
});

test('transport diagnostics distinguish HTTP errors, malformed envelopes and remote execution failures without bodies',async()=>{
  for(const [response,expected] of [
    [new Response(token,{status:502}),{reason:'http_error',http_status:502}],
    [new Response(token,{status:400}),{reason:'http_error',http_status:400}],
    [Response.json({secret:token},{status:403}),{reason:'http_error',http_status:403}],
    [Response.json({ok:true,result:{secret:token}},{status:400}),{reason:'http_error',http_status:400}],
    [Response.json({ok:false,error_type:'CODE_RUN_FAILED',error_code:400,description:token,parameters:{log:[token]}},{status:400}),
      {reason:'remote_error',http_status:400,remote_error:'execution',remote_code:400}],
    [Response.json({ok:false,error_type:'ENDPOINT_ERROR',error_code:token,description:token},{status:400}),
      {reason:'remote_error',http_status:400,remote_error:'endpoint'}],
    [Response.json({ok:false,error_type:token,error_code:999999999,description:token},{status:400}),
      {reason:'remote_error',http_status:400,remote_error:'other'}],
    [new Response('{'+token),{reason:'invalid_json',http_status:200}],
    [Response.json({ok:true,secret:token}),{reason:'invalid_envelope',http_status:200}],
    [Response.json({ok:true,secret:token},{status:500}),{reason:'invalid_envelope',http_status:500}],
    [Response.json({ok:false,error_type:'INTERNAL',error_code:500,description:token}),{reason:'remote_error',http_status:200,remote_error:'internal',remote_code:500}],
    [Response.json({ok:false,error_type:'INTERNAL',error_code:500,description:token},{status:500}),{reason:'remote_error',http_status:500,remote_error:'internal',remote_code:500}],
    [Response.json({ok:false,error_type:'ENDPOINT_ERROR',error_code:token,description:token}),{reason:'remote_error',http_status:200,remote_error:'endpoint'}],
    [Response.json({ok:false,error_type:token,error_code:999999999,description:token}),{reason:'remote_error',http_status:200,remote_error:'other'}],
  ]) {
    const api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async()=>response});
    await assert.rejects(api.runFunction({}, {runner_id:runner,status_only:true}),error=>{
      assert.equal(error.message,'BACKGROUND_MONITORING_STOPPED');assert.equal(error.stage,'status');
      for(const [key,value] of Object.entries(expected))assert.equal(error[key],value);
      assert.ok(!JSON.stringify(error).includes(token));return true;
    });
  }
});

test('execution diagnostics retain exact host limit and guard codes with bounded numeric duration',async()=>{
  const cases=[
    [{description:'CPU timer exceeded',parameters:{time:21.12345,prewarm_phase:'prepare'}},
      {execution_limit:'cpu',execution_ms:21123,prewarm_phase:'prepare'}],
    [{description:'Error: CPU time limit exceeded'},{execution_limit:'cpu'}],
    [{description:'Internal error: Memory limit exceeded'},{execution_limit:'memory'}],
    [{description:'Out of memory'},{execution_limit:'memory'}],
    [{description:'Execution time limit exceeded'},{execution_limit:'time'}],
    [{error_code:'CPU_TIME_LIMIT_EXCEEDED'},{execution_limit:'cpu'}],
    [{parameters:{limit_code:'MEMORY_LIMIT_EXCEEDED'}},{execution_limit:'memory'}],
    [{error_type:'TIME_LIMIT_EXCEEDED'},{execution_limit:'time'}],
    ...['BACKGROUND_PREWARM_TIMEOUT','BACKGROUND_PREWARM_DENIED','BACKGROUND_LEASE_LOST','BACKGROUND_SCOPE_CHANGED',
      'BACKGROUND_PREWARM_CONFIRMATION_FAILED','BACKGROUND_PREWARM_INCOMPLETE','BACKGROUND_PREWARM_UNSUPPORTED']
      .flatMap(code=>[
        [{description:code},{execution_code:code}],
        [{description:'Error: '+code,parameters:{prewarm_phase:'confirm'}},{execution_code:code,prewarm_phase:'confirm'}],
        [{parameters:{code}},{execution_code:code}],
      ]),
    ...[[0,0],[0.012,12],[1.2345,1235],[90,90000]].map(([time,execution_ms])=>[{parameters:{time}},{execution_ms}]),
  ];
  for(const [fields,expected] of cases) {
    const api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async()=>Response.json({
      ok:false,error_type:'CODE_RUN_FAILED',error_code:400,description:token,...fields,
      parameters:{log:[token,'CPU timer exceeded'],module:token,...fields.parameters},
    },{status:400})});
    await assert.rejects(api.runFunction({}, {runner_id:runner,prewarm_only:true}),error=>{
      assert.equal(error.reason,'remote_error');assert.equal(error.stage,'prewarm');
      const actual=Object.fromEntries(['execution_ms','execution_limit','execution_code','prewarm_phase']
        .filter(key=>Object.hasOwn(error,key)).map(key=>[key,error[key]]));
      assert.deepEqual(actual,expected);assert.ok(!JSON.stringify(error).includes(token));
      assert.equal(error.description,undefined);assert.equal(error.parameters,undefined);
      return true;
    });
  }
});

test('execution diagnostics reject provider prose, substrings, unknown phases and unbounded durations',async()=>{
  const cases=[
    {description:'Provider said CPU timer exceeded'},
    {description:'CPU timer exceeded '+token},
    {description:'Error: CPU timer exceeded\n'+token},
    {description:'CPU timer exceeded'+''.padEnd(300,' ')},
    {description:'Error: BACKGROUND_PREWARM_TIMEOUT\n'+token},
    {description:'Upstream BACKGROUND_SCOPE_CHANGED'},
    {description:'BACKGROUND_PREWARM_TIMEOUT '+token},
    {error_type:'ENDPOINT_ERROR',description:'CPU timer exceeded'},
    {error_type:'INTERNAL',description:'BACKGROUND_LEASE_LOST'},
    {error_type:'unknown',description:'Memory limit exceeded'},
    {description:token,parameters:{log:['CPU timer exceeded','BACKGROUND_SCOPE_CHANGED']}},
    {description:'BACKGROUND_SCOPE_CHANGED',parameters:{code:'BACKGROUND_LEASE_LOST'}},
    ...[-1,90.000001,1e100,'0.012',null,true,{}].map(time=>({parameters:{time}})),
    ...['archive_replay',token,null,{},1].map(prewarm_phase=>({parameters:{prewarm_phase}})),
    {parameters:{code:token,limit_code:token,execution_limit:'cpu',description:'CPU timer exceeded'}},
  ];
  for(const fields of cases) {
    const api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async()=>Response.json({
      ok:false,error_type:'CODE_RUN_FAILED',error_code:400,description:token,...fields,
    },{status:400})});
    await assert.rejects(api.runFunction({}, {runner_id:runner,prewarm_only:true}),error=>{
      for(const key of ['execution_ms','execution_limit','execution_code','prewarm_phase'])assert.equal(Object.hasOwn(error,key),false,key);
      assert.ok(!JSON.stringify(error).includes(token));return true;
    });
  }
});

test('preparation failure keeps its original bounded diagnostic without claiming confirmation or retrying',async()=>{
  const failure=new MonitoringAdminError('remote_error','prewarm',400,'execution',400,
    {execution_ms:25001,execution_code:'BACKGROUND_PREWARM_TIMEOUT',prewarm_phase:'prepare',description:token});
  const f=fixture([{state:'complete',runner_acknowledged:true},failure]);
  f.args.api.getFiles=async()=>({canonical_modules:{...canonical,'lib/runtime':canonical['lib/runtime']
    +'\nexport const PRIVATE_BACKGROUND_DASHBOARD_PREWARM_VERSION=1;'}});
  assert.deepEqual(await f.run(),{state:'complete',dashboard_preparation:'failed'});
  assert.equal(f.calls.length,2);assert.deepEqual(f.waits,[]);
  assert.deepEqual(f.output.at(-1),{dashboard_preparation:'failed',error:'remote_error',stage:'prewarm',
    http_status:400,remote_error:'execution',remote_code:400,execution_ms:25001,
    execution_code:'BACKGROUND_PREWARM_TIMEOUT',prewarm_phase:'prepare'});
  assert.ok(!JSON.stringify(f.output).includes(token));
  assert.ok(!f.output.some(row=>row.dashboard_preparation==='prepared'||row.prewarm_phase==='confirm'));
});

test('known application and internal execution errors stop regardless of their HTTP status',async()=>{
  for(const status of [200,400,500])for(const error_type of ['INTERNAL','CODE_RUN_FAILED']) {
    let writes=0;
    const api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async(url)=>{
      if(url.endsWith('/get'))return Response.json({ok:true,result:{canonical_modules:canonical}});
      writes++;return Response.json({ok:false,error_type,error_code:500,description:token,parameters:{code:'BACKGROUND_SCOPE_CHANGED'}},{status});
    }});
    const f=fixture([],{api,retry:true});await assert.rejects(f.run(),error=>error.reason==='remote_error'&&error.http_status===status);
    assert.equal(writes,1);assert.deepEqual(f.waits,[]);
  }
});

test('unknown and oversized client-error bodies preserve HTTP failures without retrying',async()=>{
  for(const body of [token,JSON.stringify({ok:true,result:{secret:token}}),'x'.repeat(RUNNER_LIMITS.response_bytes+1)]) {
    let writes=0;
    const api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async(url)=>{
      if(url.endsWith('/get'))return Response.json({ok:true,result:{canonical_modules:canonical}});
      writes++;return new Response(body,{status:400});
    }});
    const f=fixture([],{api,retry:true});
    await assert.rejects(f.run(),error=>error.reason==='http_error'&&error.http_status===400&&!JSON.stringify(error).includes(token));
    assert.equal(writes,1);assert.deepEqual(f.waits,[]);
  }
});

test('CLI execution-error diagnostics retain bounded duration without host description or parameters',async t=>{
  let executions=0;t.mock.method(globalThis,'fetch',async url=>{
    if(url.endsWith('/get'))return Response.json({ok:true,result:{canonical_modules:canonical}});
    executions++;return Response.json({ok:false,error_type:'CODE_RUN_FAILED',error_code:400,description:token,
      parameters:{log:[token],module:token,time:0.012,code:'BACKGROUND_SCOPE_CHANGED'}},{status:400});
  });
  const output=[],exit=await monitoringMain({args:['--app-id','123'],env:{BACKGROUND_MONITORING_ENABLED:'true',TGCLOUD_TOKEN:token},emit:value=>output.push(value)});
  assert.equal(exit,1);assert.equal(executions,1);
  assert.deepEqual(output,[{state:'failed',error:'remote_error',stage:'tick',http_status:400,remote_error:'execution',remote_code:400,execution_ms:12,execution_code:'BACKGROUND_SCOPE_CHANGED'}]);
  assert.ok(!JSON.stringify(output).includes(token));
});

test('timeouts bound header and body reads even when a transport ignores abort',async()=>{
  const stalled=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async()=>new Promise(()=>{})});
  await assert.rejects(stalled.runFunction({}, {runner_id:runner,status_only:true},{timeoutMs:5}),error=>error.reason==='request_timeout'&&error.stage==='status');
  let cancelled=false;
  const body=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async()=>new Response(new ReadableStream({cancel(){cancelled=true;}}))});
  await assert.rejects(body.runFunction({}, {runner_id:runner},{timeoutMs:5}),error=>error.reason==='request_timeout'&&error.stage==='tick');
  assert.equal(cancelled,true);
  let errorCancelled=false;
  const errorBody=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async()=>new Response(new ReadableStream({cancel(){errorCancelled=true;}}),{status:400})});
  await assert.rejects(errorBody.runFunction({}, {runner_id:runner},{timeoutMs:5}),error=>error.reason==='http_error'&&error.http_status===400&&error.stage==='tick');
  assert.equal(errorCancelled,true);
});

test('actual worker sources fit the administrative closure without reading local ignored configuration',()=>{
  const modules={};
  function visit(directory,prefix){for(const item of readdirSync(directory,{withFileTypes:true})) {
    const name=prefix+'/'+item.name;if(item.isDirectory())visit(new URL(item.name+'/',directory),name);
    else if(item.name.endsWith('.js')&&!['private-config.js','private-refresh-key.js','public-release-config.js'].includes(item.name))modules[name.slice(0,-3)]=readFileSync(new URL(item.name,directory),'utf8');
  }}
  visit(new URL('../tgcloud/lib/',import.meta.url),'lib');visit(new URL('../tgcloud/endpoints/',import.meta.url),'endpoints');
  Object.assign(modules,{'lib/private-config':'export const ownerTelegramId=42;export const marketappToken="synthetic";',
    'lib/private-refresh-key':'export const marketappRefreshKey="synthetic";','lib/public-release-config':'export const publicReleaseConfig={enabled:false};'});
  const source=loadMonitoringSources(),bundle=adminModuleSources(modules,{'lib/background-monitoring':source.coreSource,
    'lib/history-monitoring':source.historySource,'lib/preparation-evidence':source.evidenceSource},MONITORING_ENDPOINT,source.entrypointSource);
  assert.ok(Object.keys(bundle).length<=100);assert.equal(bundle['lib/private-config'],modules['lib/private-config']);assert.ok(bundle[MONITORING_ENDPOINT]);
});

test('scheduled workflow is inert by default and confines credentials to its protected worker step',()=>{
  const workflow=readFileSync(new URL('../../.github/workflows/background-monitoring.yml',import.meta.url),'utf8');
  assert.match(workflow,/cron: '37 \* \* \* \*'/);assert.match(workflow,/workflow_dispatch:/);assert.doesNotMatch(workflow,/pull_request|repository_dispatch|workflow_run/);
  assert.match(workflow,/github\.repository == 'resu12\/gift-rent-check'/);assert.match(workflow,/github\.event\.repository\.default_branch/);
  assert.match(workflow,/vars\.BACKGROUND_MONITORING_ENABLED == 'true'/);assert.match(workflow,/environment: price-monitoring/);
  assert.match(workflow,/scheduled:\s+description: 'Scheduled wake: respect the saved monitoring due time'\s+type: boolean\s+required: false\s+default: false/);
  assert.match(workflow,/BACKGROUND_MONITORING_MANUAL_RETRY: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.scheduled != true \}\}/);
  assert.match(workflow,/contents: read/);assert.match(workflow,/persist-credentials: false/);assert.match(workflow,/cancel-in-progress: false/);
  assert.equal((workflow.match(/secrets\./g)||[]).length,1);assert.ok(workflow.indexOf('secrets.TGCLOUD_TOKEN')>workflow.indexOf('- name: Run bounded owner monitoring'));
  assert.doesNotMatch(workflow,/npm (install|ci)|pnpm |upload-artifact|set -x/);
  for(const match of workflow.matchAll(/uses: ([^\s]+)/g))assert.match(match[1],/@[0-9a-f]{40}$/);
});


test('ambiguous host aborts reconcile an acknowledged completed tick without repeating it',async()=>{
  for(const status of [200,400,500]) {
    const inputs=[];
    const api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async(url,options)=>{
      if(url.endsWith('/get'))return Response.json({ok:true,result:{canonical_modules:canonical}});
      const args=JSON.parse(options.body).args;inputs.push(args);
      if(!args.status_only)return Response.json({ok:false,error_type:'CODE_RUN_FAILED',error_code:400,
        description:token,parameters:{log:[token],time:0.010}},{status});
      return Response.json({ok:true,result:{result:{state:'complete',checked:158,total:158,runner_acknowledged:true}}});
    }});
    const f=fixture([],{api,retry:true});
    assert.deepEqual(await f.run(),{state:'complete',checked:158,total:158});
    assert.deepEqual(inputs,[{runner_id:runner,retry:true},{runner_id:runner,status_only:true}]);
    assert.deepEqual(f.output[0],{state:'recovering',error:'remote_error',stage:'tick',http_status:status,
      remote_error:'execution',remote_code:400,execution_ms:10});
    assert.ok(!JSON.stringify(f.output).includes(token));assert.deepEqual(f.waits,[1000]);
  }
});

test('an ambiguous execution waits for a reconciled live lease before ordinary continuation',async()=>{
  for(const state of ['running','waiting','busy']) {
    const f=fixture([new MonitoringAdminError('remote_error','tick',400,'execution',400,{execution_ms:10}),
      {state,runner_acknowledged:true,retry_at:new Date(start+120000).toISOString()},
      {state:'complete',runner_acknowledged:true}],{retry:true});
    assert.equal((await f.run()).state,'complete');
    const calls=f.calls.filter(row=>row.operation==='run');
    assert.deepEqual(calls.map(row=>row.input),[{runner_id:runner,retry:true},{runner_id:runner,status_only:true},{runner_id:runner}]);
    assert.ok(calls[2].at>=start+120000);assert.ok(f.waits.every(ms=>ms<=60000));
  }
});

test('an abort before acknowledgement cannot claim a new cycle or accept an old terminal result',async()=>{
  for(const state of ['complete','partial','disabled','failed']) {
    const f=splitFixture([new MonitoringAdminError('remote_error','tick',400,'execution',400),
      ...Array.from({length:3},()=>({state,runner_acknowledged:false}))],{retry:true});
    await assert.rejects(f.run(),error=>error.reason==='recovery_exhausted'&&error.stage==='status');
    assert.deepEqual(f.calls.map(row=>row.input),[{runner_id:runner,retry:true},
      ...Array.from({length:3},()=>({runner_id:runner,status_only:true}))]);
    assert.ok(!f.output.some(row=>row.state==='complete'||row.dashboard_preparation));
    assert.deepEqual(f.waits,[1000,2000,4000]);
  }
});

test('execution-aborted status reads share the existing recovery, request and time budgets',async()=>{
  const abort=stage=>new MonitoringAdminError('remote_error',stage,400,'execution',400);
  const f=fixture([abort('tick'),abort('status'),abort('status'),{state:'complete',runner_acknowledged:true}]);
  assert.equal((await f.run()).state,'complete');assert.deepEqual(f.waits,[1000,2000,4000]);
  const exhausted=fixture([abort('tick'),abort('status'),abort('status'),abort('status'),{state:'complete'}]);
  await assert.rejects(exhausted.run(),error=>error.reason==='recovery_exhausted');
  assert.equal(exhausted.calls.filter(row=>row.operation==='run').length,4);
  for(const limits of [{steps:1},{duration_ms:1000}]) {
    const short=fixture([abort('tick'),{state:'complete'}],{limits});
    assert.equal((await short.run()).state,'partial');
    assert.equal(short.calls.filter(row=>row.operation==='run').length,1);assert.deepEqual(short.waits,[]);
  }
});

test('fixed normal-operation failures stop without status recovery and reject malformed diagnostic envelopes',async()=>{
  const codes=['BACKGROUND_ANALYTICS_INVALID','BACKGROUND_RULES_INVALID','BACKGROUND_STATE_INVALID','BACKGROUND_CONFIGURATION',
    'BACKGROUND_CLOCK_INVALID','BACKGROUND_RUNNER_INVALID','BACKGROUND_SCOPE_INVALID','BACKGROUND_CONFLICT',
    'BACKGROUND_LEDGER_FULL','BACKGROUND_LEDGER_CAPACITY','BACKGROUND_LEDGER_DISK',
    'BACKGROUND_GIFT_INVALID','BACKGROUND_HISTORY_INVALID','BACKGROUND_OPERATION_FAILED',
    'BACKGROUND_SCOPE_CHANGED','BACKGROUND_ACCESS_DENIED','BACKGROUND_LEASE_LOST','BACKGROUND_RULES_CHANGED'];
  for(const code of codes)for(const fromStatus of [false,true]) {
    const f=fixture([...(fromStatus?[new MonitoringAdminError('remote_error','tick',400,'execution',400)]:[]),
      {state:'failed',execution_code:code},{state:'complete'}]);
    await assert.rejects(f.run(),error=>error.reason==='remote_error'&&error.execution_code===code
      &&error.stage===(fromStatus?'status':'tick'));
    assert.equal(f.calls.filter(row=>row.operation==='run').length,fromStatus?2:1);
  }
  for(const result of [{state:'failed',execution_code:token},{state:'running',execution_code:'BACKGROUND_SCOPE_CHANGED'},
    {state:'failed',execution_code:'BACKGROUND_OPERATION_FAILED',description:token},
    {state:'failed',execution_code:{secret:token}}]) {
    const f=fixture([result]);await assert.rejects(f.run(),error=>error.reason==='invalid_result');
    assert.ok(!JSON.stringify(f.output).includes(token));
  }
});

test('authentication errors cannot become recoverable through an execution envelope',async()=>{
  for(const status of [401,403]) {
    let calls=0;const api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async url=>{
      if(url.endsWith('/get'))return Response.json({ok:true,result:{canonical_modules:canonical}});
      calls++;return Response.json({ok:false,error_type:'CODE_RUN_FAILED',error_code:status,description:token},{status});
    }});
    const f=fixture([],{api});await assert.rejects(f.run(),error=>error.http_status===status);
    assert.equal(calls,1);assert.deepEqual(f.waits,[]);
  }
});


function progressiveFixture(results,options={}) {
 const f=splitFixture(results,options),getFiles=f.args.api.getFiles;
 f.args.api.getFiles=async(...args)=>{const result=await getFiles(...args);result.canonical_modules['lib/runtime']+='\nexport const PRIVATE_BACKGROUND_DASHBOARD_CONTINUATION_VERSION=1;';return result;};
 return f;
}
const progress=(step,processed=step*1000)=>({state:'pending',continuation:{version:1,step,processed,token:step.toString(16).repeat(64)}});

test('progressive basis opts in explicitly and follows at most three durable acknowledgements before final staging',async()=>{
 const f=progressiveFixture([{state:'complete',runner_acknowledged:true},progress(1),progress(2),progress(3),{state:'pending'},{state:'pending'},{state:'prepared'}]);
 assert.deepEqual(await f.run(),{state:'complete'});assert.equal(f.calls.length,7);
 assert.deepEqual(f.calls.slice(1,5).map(row=>row.input),Array.from({length:4},(_,index)=>({runner_id:runner,prewarm_only:true,prewarm_stage:'basis',prewarm_progressive:true,...index?{prewarm_continuation:String(index).repeat(64)}:{}})));
 assert.deepEqual(f.calls.slice(5).map(row=>row.input),[{runner_id:runner,prewarm_only:true,prewarm_stage:'cards'},{runner_id:runner,prewarm_confirm_only:true}]);
 assert.deepEqual(f.calls.slice(1).map(row=>row.value.timeoutMs),[30000,30000,30000,30000,30000,15000]);
 assert.deepEqual(f.output.slice(1,4),[1,2,3].map(step=>({dashboard_preparation:'pending',prewarm_phase:'basis',preparation_step:step,preparation_processed:step*1000})));
 assert.deepEqual(f.output.at(-1),{dashboard_preparation:'prepared',prewarm_phase:'confirm'});
 for(const step of [1,2,3])assert.ok(!JSON.stringify(f.output).includes(String(step).repeat(64)),'Continuation tokens never enter logs.');
});

test('progressive preparation reserves fourteen requests and405seconds before claiming new work',async()=>{
 const reserve=2*RUNNER_LIMITS.request_ms+13*RUNNER_LIMITS.prewarm_ms+RUNNER_LIMITS.prewarm_confirm_ms+1000;
 for(const [remaining,steps,inspect] of [[reserve-1,15,true],[reserve,15,false],[reserve+1,14,true],[reserve+1,15,false]]){
  const f=progressiveFixture([{state:'complete',runner_acknowledged:true},{state:'pending'},{state:'pending'},{state:'prepared'}],{limits:{duration_ms:remaining,steps}});
  assert.equal((await f.run()).state,inspect?'partial':'complete');assert.equal(f.calls.length,inspect?1:4);
  assert.deepEqual(f.calls[0].input,{runner_id:runner,...inspect?{status_only:true}:{}});
 }
 for(const remainingAfterTick of [404999,405000]){
  let elapsed=0;const f=progressiveFixture([{state:'complete',runner_acknowledged:true},progress(1),progress(2),progress(3),{state:'pending'},{state:'pending'},{state:'prepared'}],{limits:{duration_ms:800000},monotonic:()=>elapsed});
  const execute=f.args.api.runFunction;f.args.api.runFunction=async(...args)=>{const result=await execute(...args);elapsed+=args[1].prewarm_only?30000:!args[1].prewarm_confirm_only?800000-remainingAfterTick:0;return result;};
  assert.deepEqual(await f.run(),{state:'complete'});assert.equal(f.calls.length,remainingAfterTick<405000?1:7);
 }
});

test('malformed or nonmonotone progressive acknowledgements stop without replay, cards or confirmation',async()=>{
 const first=progress(1),next=progress(2);
 const bad=[{...next,continuation:null},{...next,continuation:{...next.continuation,version:2}},
  {...next,continuation:{...next.continuation,step:1}},{...next,continuation:{...next.continuation,step:3}},
  {...next,continuation:{...next.continuation,processed:1000}},{...next,continuation:{...next.continuation,processed:999}},
  {...next,continuation:{...next.continuation,processed:Number.MAX_SAFE_INTEGER+1}},
  {...next,continuation:{...next.continuation,token:first.continuation.token}},
  {...next,continuation:{...next.continuation,token:'private '+token}},
  {...next,continuation:{...next.continuation,secret:token}},{...next,secret:token},
  {...next,state:'skipped'}];
 for(const reply of bad){
  const f=progressiveFixture([{state:'complete',runner_acknowledged:true},first,reply,{state:'prepared'}]);
  assert.deepEqual(await f.run(),{state:'complete',dashboard_preparation:'failed'});assert.equal(f.calls.length,3);
  assert.equal(f.output.at(-1).execution_code,'BACKGROUND_PREWARM_PROGRESS_INVALID');
  assert.ok(!f.output.some(row=>row.prewarm_phase==='cards'||row.prewarm_phase==='confirm'));
  assert.ok(!JSON.stringify(f.output).includes(token));
 }
 const fifth=progressiveFixture([{state:'complete',runner_acknowledged:true},...Array.from({length:11},(_,i)=>progress(i+1)),progress(12),{state:'prepared'}]);
 await fifth.run();assert.equal(fifth.calls.length,13);assert.equal(fifth.output.at(-1).dashboard_preparation,'failed');
});

test('ambiguous progressive response is not replayed and keeps its original diagnostic during verification',async()=>{
 const error=new MonitoringAdminError('remote_error','prewarm',400,'execution',400,{execution_limit:'cpu',execution_ms:24001});
 const f=progressiveFixture([{state:'complete',runner_acknowledged:true},progress(1),error,{state:'pending'},{state:'prepared'}]);
 assert.deepEqual(await f.run(),{state:'complete'});assert.equal(f.calls.filter(row=>row.input?.prewarm_stage==='basis').length,2);
 assert.equal(f.calls[3].input.prewarm_stage,'cards');assert.equal(f.calls[4].input.prewarm_confirm_only,true);
 assert.deepEqual(f.output[2],{dashboard_preparation:'failed',error:'remote_error',stage:'prewarm',http_status:400,remote_error:'execution',remote_code:400,execution_ms:24001,execution_limit:'cpu',prewarm_phase:'basis'});
 assert.deepEqual(f.output.at(-1),{dashboard_preparation:'prepared',prewarm_phase:'confirm',preparation_recovered:true});
});

test('progressive transport accepts only basis opt-in and a fixed lower-case checkpoint token',async()=>{
 const requests=[],api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async(_url,options)=>{requests.push(JSON.parse(options.body).args);return Response.json({ok:true,result:{result:{state:'pending'}}});}});
 const valid={runner_id:runner,prewarm_only:true,prewarm_stage:'basis',prewarm_progressive:true};
 await api.runFunction({},valid);await api.runFunction({},{...valid,prewarm_continuation:'b'.repeat(64)});
 for(const extra of [{prewarm_stage:'cards'},{prewarm_only:false},{prewarm_confirm_only:true},{status_only:true},{retry:false},
  {prewarm_progressive:false},{prewarm_progressive:1},{prewarm_continuation:null},{prewarm_continuation:'B'.repeat(64)},
  {prewarm_continuation:'b'.repeat(63)},{prewarm_continuation:{}},{prewarm_continuation:'b'.repeat(64),prewarm_progressive:undefined}])
  assert.throws(()=>api.runFunction({},{...valid,...extra}));
 assert.equal(requests.length,2);
});

test('smaller basis slices allow eleven acknowledged checkpoints and still require final cards and confirmation',async()=>{
 const steps=Array.from({length:11},(_,i)=>progress(i+1));const f=progressiveFixture([{state:'complete',runner_acknowledged:true},...steps,{state:'pending'},{state:'pending'},{state:'prepared'}]);assert.deepEqual(await f.run(),{state:'complete'});assert.equal(f.calls.length,15);assert.equal(f.calls.filter(row=>row.input.prewarm_stage==='basis').length,12);assert.deepEqual(f.output.at(-1),{dashboard_preparation:'prepared',prewarm_phase:'confirm'});
});

test('optional owned stage reserves one extra bounded request and confirms only after all three stages',async()=>{
 const f=progressiveFixture([{state:'complete',runner_acknowledged:true},progress(1),{state:'pending'},{state:'pending'},{state:'pending'},{state:'prepared'}]);
 const get=f.args.api.getFiles;f.args.api.getFiles=async(...args)=>{const r=await get(...args);r.canonical_modules['lib/runtime']+='\nexport const PRIVATE_BACKGROUND_DASHBOARD_OWNED_STAGE_VERSION=1;';return r;};
 assert.deepEqual(await f.run(),{state:'complete'});
 assert.deepEqual(f.calls.slice(1).map(r=>r.input.prewarm_confirm_only?'confirm':r.input.prewarm_stage),['basis','basis','owned','cards','confirm']);
 assert.deepEqual(f.output.filter(r=>r.prewarm_phase==='owned'),[{dashboard_preparation:'pending',prewarm_phase:'owned'}]);
 assert.deepEqual(f.output.at(-1),{dashboard_preparation:'prepared',prewarm_phase:'confirm'});
 const reserve=2*RUNNER_LIMITS.request_ms+14*RUNNER_LIMITS.prewarm_ms+RUNNER_LIMITS.prewarm_confirm_ms+1000;
 for(const [duration_ms,steps]of [[reserve-1,16],[reserve,15]]){
  const blocked=progressiveFixture([{state:'complete',runner_acknowledged:true}],{limits:{duration_ms,steps}}),read=blocked.args.api.getFiles;
  blocked.args.api.getFiles=async(...args)=>{const r=await read(...args);r.canonical_modules['lib/runtime']+='\nexport const PRIVATE_BACKGROUND_DASHBOARD_OWNED_STAGE_VERSION=1;';return r;};
  assert.equal((await blocked.run()).state,'partial');assert.equal(blocked.calls.length,1);assert.equal(blocked.calls[0].input.status_only,true);
 }
});

function ownedProgressiveFixture(results,options={}){const f=progressiveFixture(results,options),get=f.args.api.getFiles;f.args.api.getFiles=async(...args)=>{const r=await get(...args);r.canonical_modules['lib/runtime']+='\nexport const PRIVATE_BACKGROUND_DASHBOARD_OWNED_STAGE_VERSION=1;\nexport const PRIVATE_BACKGROUND_DASHBOARD_OWNED_CONTINUATION_VERSION=1;';return r;};return f;}
test('owned batches keep separate monotone acknowledgements, explicit ready handoff, final cards and confirmation',async()=>{
 const first={version:1,step:1,processed:100,token:'b'.repeat(64)},ready={version:1,step:2,processed:100,token:'c'.repeat(64),ready:true},f=ownedProgressiveFixture([{state:'complete',runner_acknowledged:true},{state:'pending'},{state:'pending',continuation:first},{state:'pending',continuation:ready},{state:'pending'},{state:'pending'},{state:'prepared'}]);
 assert.deepEqual(await f.run(),{state:'complete'});const calls=f.calls.filter(r=>r.input?.prewarm_stage==='owned');assert.equal(calls.length,3);assert.ok(calls.every(r=>r.input.prewarm_progressive===true));assert.equal(calls[1].input.prewarm_continuation,first.token);assert.equal(calls[2].input.prewarm_continuation,ready.token);
 assert.deepEqual(f.output.find(r=>r.preparation_input_ready),{dashboard_preparation:'pending',prewarm_phase:'owned',preparation_input_ready:true,preparation_step:2,preparation_processed:100});assert.deepEqual(f.output.at(-1),{dashboard_preparation:'prepared',prewarm_phase:'confirm'});
});
for(const fault of ['same-count','ready-false','after-ready','too-large','step8'])test('owned runner rejects '+fault+' while retaining the failure diagnostic',async()=>{
 const one={version:1,step:1,processed:100,token:'b'.repeat(64)},two={version:1,step:2,processed:200,token:'c'.repeat(64)},steps=[{state:'pending',continuation:one}];
 if(fault==='same-count')two.processed=100;if(fault==='ready-false')two.ready=false;if(fault==='after-ready'){one.ready=true;steps[0].continuation=one;}if(fault==='too-large')two.processed=1048577;if(fault==='step8')two.step=8;
 steps.push({state:'pending',continuation:two});const f=ownedProgressiveFixture([{state:'complete',runner_acknowledged:true},{state:'pending'},...steps,{state:'failed',execution_code:'BACKGROUND_PREWARM_INCOMPLETE'}]);await f.run();assert.ok(f.output.some(r=>r.dashboard_preparation==='failed'&&r.prewarm_phase==='owned'&&r.execution_code==='BACKGROUND_PREWARM_PROGRESS_INVALID'));assert.ok(!f.output.some(r=>r.dashboard_preparation==='prepared'));
});

test('a checkpoint limit fails the workflow while preserving completed monitoring, and verified recovery succeeds',async()=>{
 const failed=progressiveFixture([{state:'complete',runner_acknowledged:true},progress(1),{state:'failed',execution_code:'BACKGROUND_PREWARM_PROGRESS_LIMIT'}]);
 const result=await failed.run();assert.deepEqual(result,{state:'complete',dashboard_preparation:'failed'});assert.equal(monitoringExitCode(result),1);
 assert.equal(failed.output.at(-1).execution_code,'BACKGROUND_PREWARM_PROGRESS_LIMIT');assert.ok(!failed.calls.some(c=>c.input?.prewarm_confirm_only));
 const recovered=confirmationFixture([{state:'complete',runner_acknowledged:true},new MonitoringAdminError('network_error','prewarm'),{state:'prepared'}]);
 const ready=await recovered.run();assert.deepEqual(ready,{state:'complete'});assert.equal(monitoringExitCode(ready),0);assert.equal(recovered.output.at(-1).preparation_recovered,true);
});

function contextFixture(results,options={}){const f=ownedProgressiveFixture(results,options),get=f.args.api.getFiles;f.args.api.getFiles=async(...args)=>{const r=await get(...args);r.canonical_modules['lib/runtime']+='\nexport const PRIVATE_BACKGROUND_DASHBOARD_CONTEXT_VERSION=1;';return r;};return f;}
test('capable runtimes stage context in its own request before basis without an input ACK',async()=>{
 const f=contextFixture([{state:'complete',runner_acknowledged:true},{state:'pending'},{state:'pending'},{state:'pending'},{state:'pending'},{state:'prepared'}]);assert.deepEqual(await f.run(),{state:'complete'});
 assert.deepEqual(f.calls.map(row=>row.input.prewarm_confirm_only?'confirm':row.input.prewarm_stage??'monitor'),['monitor','context','basis','owned','cards','confirm']);
 const context=f.calls.find(row=>row.input.prewarm_stage==='context');assert.equal(context.input.prewarm_progressive,undefined);assert.equal(context.input.prewarm_continuation,undefined);
 assert.deepEqual(f.output.find(row=>row.prewarm_phase==='context'),{dashboard_preparation:'pending',prewarm_phase:'context'});assert.deepEqual(f.output.at(-1),{dashboard_preparation:'prepared',prewarm_phase:'confirm'});
});
test('completion handoff reserves the additional context request within original duration and step limits',async()=>{
 const reserve=2*RUNNER_LIMITS.request_ms+22*RUNNER_LIMITS.prewarm_ms+RUNNER_LIMITS.prewarm_confirm_ms+1000;
 const pending={state:'partial',continuation_pending:true,retry_at:new Date(start+60000).toISOString()},f=contextFixture([pending],{limits:{duration_ms:reserve-1}}),get=f.args.api.getFiles;
 f.args.api.getFiles=async(...args)=>{const r=await get(...args);r.canonical_modules['lib/runtime']+='\nexport const PRIVATE_BACKGROUND_COMPLETION_HANDOFF_VERSION=1;';return r;};
 assert.deepEqual(await f.run(),pending);assert.equal(f.calls.length,1);assert.equal(f.calls[0].input.defer_completion,true);assert.ok(!f.calls.some(row=>row.input.prewarm_only));
});
test('an unconfirmed context failure cannot produce a green preparation result',async()=>{
 const f=contextFixture([{state:'complete',runner_acknowledged:true},{state:'failed',execution_code:'BACKGROUND_SCOPE_CHANGED'}]);const result=await f.run();assert.equal(monitoringExitCode(result),1);assert.equal(f.calls.length,2);assert.equal(f.output.at(-1).prewarm_phase,'context');assert.equal(f.output.at(-1).execution_code,'BACKGROUND_SCOPE_CHANGED');
});

test('context transport keeps progress, continuation and operation flags denied',()=>{
 let requests=0;const api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async()=>{requests++;throw Error('Unexpected request');}}),valid={runner_id:runner,prewarm_only:true,prewarm_stage:'context'};
 for(const extra of [{prewarm_progressive:true},{prewarm_progressive:false},{prewarm_continuation:'b'.repeat(64)},
  {prewarm_progressive:true,prewarm_continuation:'b'.repeat(64)},{prewarm_confirm_only:true},{status_only:true},
  {retry:false},{yield_only:false},{skip_analytics:false},{defer_completion:false},{gift_continuation_only:true}])
  assert.throws(()=>api.runFunction({},{...valid,...extra}),error=>error instanceof MonitoringAdminError&&error.reason==='invalid_request');
 assert.equal(requests,0);
});

test('context flow reaches confirmation through the real administrative HTTP client',async()=>{
 const f=contextFixture([]),deployed=await f.args.api.getFiles(),requests=[],replies=[
  {state:'complete',runner_acknowledged:true},{state:'pending'},
  {state:'pending',continuation:{version:1,step:1,processed:900000,token:'b'.repeat(64)}},{state:'pending'},
  {state:'pending',continuation:{version:1,step:1,processed:0,token:'c'.repeat(64),ready:true}},{state:'pending'},
  {state:'pending'},{state:'prepared'}];
 f.args.api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async(url,options)=>{
  assert.equal(options.redirect,'error');
  if(url==='https://cloud.telegram.org/app123/manage/get'){assert.equal(options.method,'GET');return Response.json({ok:true,result:deployed});}
  assert.equal(url,'https://cloud.telegram.org/app123/manage/run');assert.equal(options.method,'POST');
  const body=JSON.parse(options.body);assert.equal(body.module,MONITORING_ENDPOINT);assert.deepEqual(body.ctx,{background_worker:'price-monitoring-v1'});requests.push(body.args);
  assert.ok(replies.length>0);return Response.json({ok:true,result:{result:replies.shift()}});
 }});
 assert.deepEqual(await f.run(),{state:'complete'});assert.equal(replies.length,0);
 assert.deepEqual(requests.map(r=>r.prewarm_confirm_only?'confirm':r.prewarm_stage??'monitor'),['monitor','context','basis','basis','owned','owned','cards','confirm']);
 assert.deepEqual(requests[1],{runner_id:runner,prewarm_only:true,prewarm_stage:'context'});
 assert.equal(requests[3].prewarm_continuation,'b'.repeat(64));assert.equal(requests[5].prewarm_continuation,'c'.repeat(64));
 assert.ok(f.output.some(r=>r.prewarm_phase==='basis'&&r.preparation_processed===900000));
 assert.ok(f.output.some(r=>r.prewarm_phase==='owned'&&r.preparation_input_ready===true&&r.preparation_processed===0));
 assert.ok(!f.output.some(r=>r.dashboard_preparation==='failed'));
 assert.deepEqual(f.output.at(-1),{dashboard_preparation:'prepared',prewarm_phase:'confirm'});
});

function jobFixture(results,options={}){
  const f=fixture(results,options);f.args.api.getFiles=async()=>({canonical_modules:{...canonical,'lib/runtime':canonical['lib/runtime']+
    '\nexport const PRIVATE_BACKGROUND_DASHBOARD_PREWARM_VERSION=1;\nexport const PRIVATE_BACKGROUND_DASHBOARD_CONFIRMATION_VERSION=1;\nexport const PRIVATE_BACKGROUND_DASHBOARD_JOB_VERSION=1;'}});return f;
}
function jobResult(phase,step,extra={}){return {version:1,state:phase==='ready'?'prepared':'pending',generation:'b'.repeat(64),phase,step,
  processed:835273,owned_processed:phase==='ingest'?0:835273,run_id:runner+':'+start,...extra};}
function jobReady(storageVersion){const value=jobResult('ready',65,{confirmed_at:new Date(start+2000).toISOString()}),phases={};
  (storageVersion===10?['initialize','ingest','context-ready','count-input','count-groups','price-input','price-groups','trees','cleanup','owned','reduce','publish','publication','confirmation']:['initialize','ingest','context-ready','owned','price-input','price-groups','count-input','count-groups','trees','cleanup','reduce','publish','publication','confirmation'])
    .forEach((phase,index)=>{phases[phase]={at:new Date(start+index*100).toISOString(),step:index+1,actor:'automatic'};});
  return {...value,preparation_evidence:{version:1,...(storageVersion===undefined?{}:{storage_version:storageVersion}),job_generation:value.generation,cycle_id:value.run_id,confirmed_at:value.confirmed_at,automatic:true,phase_evidence_complete:true,phases}};
}

test('versioned preparation accepts storage10 and explicit legacy formats without relaxing the phase proof',async()=>{
 for(const version of [undefined,6,7,8,9,10]){const ready=jobReady(version),f=jobFixture([{state:'complete'},ready]);assert.equal((await f.run()).dashboard_preparation,'prepared');assert.equal(f.output.at(-1).preparation_evidence.storage_version,version);}
});
test('versioned preparation rejects unknown formats, wrong orders, missing tags and extra phases',async()=>{
 const changes=[...['10',null,5,11,{},1.5].map(version=>value=>{value.preparation_evidence.storage_version=version;}),
  value=>{value.preparation_evidence.storage_version=9;},value=>{delete value.preparation_evidence.storage_version;},
  value=>{value.preparation_evidence.phases.unknown={at:new Date(start).toISOString(),step:1,actor:'automatic'};},
  value=>{for(const point of Object.values(value.preparation_evidence.phases))point.at=new Date(start+100).toISOString();value.preparation_evidence.phases.owned.step=1;}];
 for(const change of changes){const ready=jobReady(10);change(ready);const f=jobFixture([{state:'complete'},ready]);assert.equal((await f.run()).dashboard_preparation,'failed');assert.equal(f.output.at(-1).error,'invalid_result');}
});

test('driver retains cross-cycle reuse evidence and rejects a replay labeled as incremental',async()=>{
  for(const mode of ['unchanged','owned_delta','history_repeat','history_index']){
    const ready=jobReady(10),proof=ready.preparation_evidence,
      phases=[...(mode.startsWith('history_')?['history-delta']:[]),...(mode==='unchanged'?[]:['owned']),'reduce','publish','publication','confirmation'];
    proof.phases=Object.fromEntries(phases.map(phase=>[phase,proof.phases[phase==='history-delta'?'ingest':phase]]));
    proof.reused_inputs={mode,cycle_id:'d'.repeat(64)+':1',confirmed_at:new Date(start-1000).toISOString(),through:100};
    ready.processed=mode.startsWith('history_')?2:0;ready.owned_processed=mode==='unchanged'?0:4;
    const f=jobFixture([{state:'complete'},ready]);assert.equal((await f.run()).dashboard_preparation,'prepared');
    assert.deepEqual(f.output.at(-1).preparation_evidence.reused_inputs,proof.reused_inputs);
    const replay=jobFixture([{state:'complete'},{...ready,processed:mode.startsWith('history_')?0:1}]);assert.equal((await replay.run()).dashboard_preparation,'failed');
    proof.reused_inputs.cycle_id=ready.run_id;
    const stale=jobFixture([{state:'complete'},ready]);assert.equal((await stale.run()).dashboard_preparation,'failed');
  }
});
test('resumable jobs continue an older completed cycle under a new scheduled runner without provider retries',async()=>{
  const f=jobFixture([{state:'complete',runner_acknowledged:false},jobResult('ingest',16),jobResult('owned',32),jobResult('confirmation',64),jobReady()]);
  assert.deepEqual(await f.run(),{state:'complete',dashboard_preparation:'prepared'});
  const calls=f.calls.filter(row=>row.operation==='run');assert.deepEqual(calls.map(row=>row.input),[
    {runner_id:runner},{runner_id:runner,preparation_tick_only:true},{runner_id:runner,preparation_tick_only:true},
    {runner_id:runner,preparation_tick_only:true},{runner_id:runner,preparation_confirm_only:true}]);
  assert.equal(f.output.at(-1).preparation_evidence.phase_evidence_complete,true);assert.equal(f.output.at(-1).preparation_evidence.automatic,true);
  assert.equal(f.output.at(-1).preparation_evidence.cycle_id,runner+':'+start);
});
test('resumable preparation carries safe cumulative counts above the old position limit',async()=>{
  const processed=1060925,owned_processed=1060925,ready={...jobReady(10),processed,owned_processed},
    f=jobFixture([{state:'complete'},jobResult('owned',63,{processed,owned_processed:1048576}),
      jobResult('confirmation',64,{processed,owned_processed}),ready]);
  assert.equal((await f.run()).dashboard_preparation,'prepared');
  assert.equal(f.output.at(-1).preparation_job.owned_processed,owned_processed);
  for(const counts of [{processed:Number.MAX_SAFE_INTEGER+1},{owned_processed:-1},{owned_processed:1.5}]){
    const bad=jobFixture([{state:'complete'},{...ready,...counts}]);
    assert.equal((await bad.run()).dashboard_preparation,'failed');assert.equal(bad.output.at(-1).error,'invalid_result');
  }
});
test('job request exhaustion remains pending and the next invocation resumes the same generation',async()=>{
  const first=jobFixture([{state:'complete'},jobResult('ingest',16),jobResult('owned',32)],{limits:{steps:3}});
  const pending=await first.run();assert.equal(pending.dashboard_preparation,'pending');assert.equal(monitoringExitCode(pending),0);
  assert.equal(first.calls.filter(row=>row.operation==='run').length,3);
  const next=jobFixture([{state:'complete'},jobResult('confirmation',64),jobReady()],{random:()=>'c'.repeat(64)});
  assert.equal((await next.run()).dashboard_preparation,'prepared');
  assert.equal(next.calls.filter(row=>row.operation==='run')[1].input.runner_id,'c'.repeat(64));
  assert.equal(next.output.at(-1).preparation_evidence.cycle_id,runner+':'+start);
});
test('jobs reject backwards progress and incomplete or falsely automatic phase evidence',async()=>{
  const backwards=jobFixture([{state:'complete'},jobResult('ingest',16),jobResult('ingest',15)]);
  assert.equal((await backwards.run()).dashboard_preparation,'failed');assert.equal(backwards.output.at(-1).error,'invalid_result');
  for(const change of [value=>{value.preparation_evidence.phase_evidence_complete=false;},value=>{value.preparation_evidence.cycle_id='c'.repeat(64)+':1';},
    value=>{value.preparation_evidence.phases.ingest.actor='foreground';},value=>{delete value.preparation_evidence.phases.owned;}]){
    const ready=jobReady();change(ready);const f=jobFixture([{state:'complete'},ready]);assert.equal((await f.run()).dashboard_preparation,'failed');
  }
  const mixed=jobReady();mixed.preparation_evidence.automatic=false;mixed.preparation_evidence.phases.ingest.actor='foreground';
  const f=jobFixture([{state:'complete'},mixed]);assert.equal((await f.run()).dashboard_preparation,'prepared');assert.equal(f.output.at(-1).preparation_evidence.automatic,false);
});
test('fixed job failures retain their safe diagnostic and never enter legacy rebuilding',async()=>{
  const f=jobFixture([{state:'complete'},{version:1,state:'failed',execution_code:'DASHBOARD_PREPARATION_SCHEMA_REQUIRED'}]);
  assert.equal((await f.run()).dashboard_preparation,'failed');assert.equal(f.output.at(-1).execution_code,'DASHBOARD_PREPARATION_SCHEMA_REQUIRED');
  assert.equal(f.calls.filter(row=>row.operation==='run').length,2);
});
test('new job flags reach the real HTTP client and mixed-operation requests are rejected before transport',async()=>{
  const f=jobFixture([]),deployed=await f.args.api.getFiles(),requests=[],replies=[{state:'complete'},jobResult('confirmation',64),jobReady()];
  const api=createMonitoringAdminApi({token,appId:'123',env:{},fetch:async(url,options)=>{
    if(url.endsWith('/get'))return Response.json({ok:true,result:deployed});
    const body=JSON.parse(options.body);requests.push(body.args);return Response.json({ok:true,result:{result:replies.shift()}});
  }});f.args.api=api;assert.equal((await f.run()).dashboard_preparation,'prepared');
  assert.deepEqual(requests.map(input=>input.preparation_confirm_only?'confirm':input.preparation_tick_only?'job':'monitor'),['monitor','job','confirm']);
  const count=requests.length;for(const extra of [{retry:false},{status_only:true},{prewarm_only:true},{cursor:'x'},{preparation_confirm_only:true}])
    assert.throws(()=>api.runFunction({}, {runner_id:runner,preparation_tick_only:true,...extra}),error=>error.reason==='invalid_request');
  assert.equal(requests.length,count);
});

test('the runner emits only bounded history diagnostics and never replays failed operations',async()=>{
  const history_failure={operation:'step',code:'database_full'};
  const f=fixture([{state:'failed',history_failure,private:token}]);
  const result=await f.run();
  assert.deepEqual(result,{state:'failed',history_failure});assert.equal(monitoringExitCode(result),1);
  assert.equal(f.calls.filter(x=>x.operation==='run').length,1);
  assert.ok(f.output.some(x=>x.history_failure?.code==='database_full'));
  assert.ok(!JSON.stringify(f.output).includes(token));
  for(const bad of [null,{...history_failure,code:token},{...history_failure,operation:token},{...history_failure,secret:token}])
    assert.throws(()=>monitoringSummary({state:'failed',history_failure:bad}),MonitoringAdminError);
  assert.throws(()=>monitoringSummary({state:'complete',history_failure}),MonitoringAdminError);
});

test('gift diagnostics survive failed ticks without raw details or replay',async()=>{
  const gift_failure={operation:'step',stage:'after',phase:'append',provider:'ok',code:'database_full'};
  const f=fixture([{state:'failed',gift_failure,private:token}]);
  const result=await f.run();
  assert.deepEqual(result,{state:'failed',gift_failure});assert.equal(monitoringExitCode(result),1);
  assert.equal(f.calls.filter(x=>x.operation==='run').length,1);
  assert.ok(f.output.some(x=>x.gift_failure?.phase==='append'));
  assert.ok(!JSON.stringify(f.output).includes(token));
  for(const key of [...Object.keys(gift_failure),'secret'])
    assert.throws(()=>monitoringSummary({state:'failed',gift_failure:{...gift_failure,[key]:token}}),MonitoringAdminError);
  assert.throws(()=>monitoringSummary({state:'complete',gift_failure}),MonitoringAdminError);
  assert.throws(()=>monitoringSummary({state:'failed',gift_failure,history_failure:{operation:'step',code:'database_full'}}),MonitoringAdminError);
  assert.equal(monitoringSummary({state:'running',gift_failure:{...gift_failure,code:'job_failed'}}).gift_failure.code,'job_failed');
});
