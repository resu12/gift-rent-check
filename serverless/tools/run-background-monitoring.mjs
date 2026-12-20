// Fixed owner-only worker driver. No arbitrary module, endpoint, SQL or user
// identity is accepted. Administrative credentials and deployed source stay in
// memory and never become log or artifact output.
import {readFileSync} from 'node:fs';
import {createHash,randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {adminModuleSources} from './admin-module-sources.mjs';
import {peerWakeRunner,peerWakeCanContinue,peerWakeLimits} from './peer-window-schedule.mjs';
import {requireId,validateAuthenticatedDestination,validateServerlessEnvironment} from './destination.mjs';
import {giftFields} from '../worker/history-monitoring.js';
import {readPreparationTelemetry,PREPARATION_SUBSTAGES,PREPARATION_PHASES,preparationPhaseOrder,preparationResume} from '../worker/monitoring.js';

export const MONITORING_ENDPOINT='endpoints/backgroundMonitoringTick';
export const RUNNER_LIMITS=Object.freeze({duration_ms:20*60*1000,steps:200,request_ms:90000,source_bytes:8*1024*1024,response_bytes:1024*1024,sleep_ms:60000,source_retries:2,recoveries:3,prewarm_ms:30000,prewarm_confirm_ms:15000,prewarm_basis_requests:12,prewarm_owned_requests:8,analytics_handoff_ms:1000});
const states=new Set(['running','waiting','busy','complete','paused','disabled','partial','blocked','failed']);
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const reasons=new Set(['invalid_request','invalid_response','invalid_json','invalid_envelope','invalid_result','response_too_large','network_error','request_timeout','http_error','remote_error','capability_missing','source_error','unacknowledged_status','recovery_exhausted','unexpected_error']);
const stages=new Set(['configuration','get_files','sources','tick','status','prewarm','runner']);
const executionCodes=new Set(['BACKGROUND_PREWARM_PROGRESS_INVALID','BACKGROUND_PREWARM_PROGRESS_LIMIT','BACKGROUND_PREWARM_TIMEOUT','BACKGROUND_PREWARM_DENIED','BACKGROUND_LEASE_LOST',
  'BACKGROUND_SCOPE_CHANGED','BACKGROUND_ACCESS_DENIED','BACKGROUND_RULES_CHANGED',
  'BACKGROUND_PREWARM_CONFIRMATION_FAILED','BACKGROUND_PREWARM_INCOMPLETE','BACKGROUND_PREWARM_UNSUPPORTED',
  'BACKGROUND_ANALYTICS_INVALID','BACKGROUND_RULES_INVALID','BACKGROUND_STATE_INVALID','BACKGROUND_CONFIGURATION',
  'BACKGROUND_CLOCK_INVALID','BACKGROUND_RUNNER_INVALID','BACKGROUND_SCOPE_INVALID','BACKGROUND_CONFLICT',
  'BACKGROUND_LEDGER_FULL','BACKGROUND_LEDGER_CAPACITY','BACKGROUND_LEDGER_DISK',
    'BACKGROUND_GIFT_INVALID','BACKGROUND_HISTORY_INVALID','BACKGROUND_OPERATION_FAILED']);
for(const code of ['DASHBOARD_PREPARATION_SCHEMA_REQUIRED','DASHBOARD_PREPARATION_ITEM_LIMIT','DASHBOARD_PREPARATION_LEASE_LOST',
  'DASHBOARD_PREPARATION_CONFLICT','DASHBOARD_PREPARATION_CORRUPT','DASHBOARD_PREPARATION_CAPACITY','DASHBOARD_PREPARATION_FAILED','STORAGE_CAPACITY_PAUSED'])executionCodes.add(code);
const limitCodes=new Map([['CPU_TIME_LIMIT_EXCEEDED','cpu'],['CPU_LIMIT_EXCEEDED','cpu'],
  ['MEMORY_LIMIT_EXCEEDED','memory'],['OUT_OF_MEMORY','memory'],
  ['EXECUTION_TIME_LIMIT_EXCEEDED','time'],['TIME_LIMIT_EXCEEDED','time']]);
const limitDescriptions=new Map([['CPU timer exceeded','cpu'],['CPU time limit exceeded','cpu'],
  ['Memory limit exceeded','memory'],['Out of memory','memory'],
  ['Execution time limit exceeded','time'],['Execution timed out','time'],['Time limit exceeded','time']]);
function executionDiagnosticFields(value) {
  if(!object(value))return {};
  const result={};
  if(Number.isSafeInteger(value.execution_ms)&&value.execution_ms>=0&&value.execution_ms<=RUNNER_LIMITS.request_ms)result.execution_ms=value.execution_ms;
  if(['cpu','memory','time'].includes(value.execution_limit))result.execution_limit=value.execution_limit;
  if(executionCodes.has(value.execution_code))result.execution_code=value.execution_code;
  if(['prepare','basis','owned','cards','confirm'].includes(value.prewarm_phase))result.prewarm_phase=value.prewarm_phase;
  if(value.preparation_input_ready===true)result.preparation_input_ready=true;
  return result;
}
function hostExecutionDiagnostic(envelope) {
  const parameters=object(envelope.parameters)?envelope.parameters:{},result={};
  // Preserve only the host's numeric duration. Never retain raw descriptions,
  // parameters or logs; provider text cannot become a cause by substring match.
  if(typeof parameters.time==='number'&&Number.isFinite(parameters.time)&&parameters.time>=0
    &&parameters.time<=RUNNER_LIMITS.request_ms/1000)result.execution_ms=Math.round(parameters.time*1000);
  if(['prepare','basis','owned','cards','confirm'].includes(parameters.prewarm_phase))result.prewarm_phase=parameters.prewarm_phase;
  const typedLimit=limitCodes.get(envelope.error_type);
  if(typedLimit)result.execution_limit=typedLimit;
  if(envelope.error_type==='CODE_RUN_FAILED') {
    const description=typeof envelope.description==='string'&&envelope.description.length<=256
      ?envelope.description.replace(/^(?:Error|Internal error): /,''):null;
    const limit=limitCodes.get(envelope.error_code)??limitCodes.get(parameters.limit_code)
      ??limitCodes.get(description)??limitDescriptions.get(description);
    if(limit)result.execution_limit=limit;
    const codes=[envelope.error_code,parameters.code,description].filter(code=>executionCodes.has(code));
    if(codes.length&&codes.every(code=>code===codes[0]))result.execution_code=codes[0];
  }
  return executionDiagnosticFields(result);
}
export class MonitoringAdminError extends Error {
  constructor(reason,stage='runner',httpStatus,remoteError,remoteCode,execution) {
    super('BACKGROUND_MONITORING_STOPPED');
    this.reason=reasons.has(reason)?reason:'unexpected_error';this.stage=stages.has(stage)?stage:'runner';
    if(Number.isInteger(httpStatus)&&httpStatus>=100&&httpStatus<=599)this.http_status=httpStatus;
    if(['internal','endpoint','execution','other'].includes(remoteError))this.remote_error=remoteError;
    if(Number.isInteger(remoteCode)&&remoteCode>=100&&remoteCode<=599)this.remote_code=remoteCode;
    Object.assign(this,executionDiagnosticFields(execution));
  }
}
const fail=(reason='invalid_response',stage='runner',httpStatus,remoteError,remoteCode,execution)=>{throw new MonitoringAdminError(reason,stage,httpStatus,remoteError,remoteCode,execution);};
function preparationFailure(value) {
  if(value?.state!=='failed')return;
  if(!object(value)||Object.keys(value).some(key=>!['state','execution_code'].includes(key))
    ||!executionCodes.has(value.execution_code))return;
  fail('remote_error','prewarm',undefined,'execution',undefined,{execution_code:value.execution_code});
}
function operationFailure(value,stage) {
  if(!object(value)||!Object.hasOwn(value,'execution_code'))return;
  if(value.state!=='failed'||Object.keys(value).some(key=>!['state','execution_code'].includes(key))
    ||!executionCodes.has(value.execution_code))fail('invalid_result',stage);
  fail('remote_error',stage,undefined,'execution',undefined,{execution_code:value.execution_code});
}
// A host abort may follow a durable mutation. Inspect saved status first;
// application failures are returned by the bridge with a fixed code and stop.
// This also bounds retries of the read-only status request after a host abort.
const ambiguousExecution=error=>error instanceof MonitoringAdminError&&['tick','status'].includes(error.stage)
  &&error.reason==='remote_error'&&error.remote_error==='execution'&&!error.execution_code
  &&![401,403].includes(error.http_status);
const recoverable=error=>error instanceof MonitoringAdminError&&(['network_error','request_timeout'].includes(error.reason)
  ||error.reason==='http_error'&&error.http_status>=500&&error.http_status<=599);
const confirmablePreparationError=error=>error instanceof MonitoringAdminError
  &&![401,403].includes(error.http_status)
  &&!['BACKGROUND_PREWARM_DENIED','BACKGROUND_PREWARM_UNSUPPORTED','BACKGROUND_SCOPE_CHANGED','BACKGROUND_LEASE_LOST',
    'BACKGROUND_ACCESS_DENIED','BACKGROUND_RULES_CHANGED','BACKGROUND_PREWARM_PROGRESS_INVALID','BACKGROUND_PREWARM_PROGRESS_LIMIT'].includes(error.execution_code)
  &&(['network_error','request_timeout','invalid_response','invalid_json','invalid_envelope','invalid_result','response_too_large'].includes(error.reason)
    ||error.reason==='http_error'&&error.http_status>=500&&error.http_status<=599
    ||error.reason==='remote_error'&&(['execution','internal'].includes(error.remote_error)||['cpu','memory','time'].includes(error.execution_limit)));
function diagnostic(error) {
  if(!(error instanceof MonitoringAdminError))return {error:'unexpected_error',stage:'runner'};
  return {error:error.reason,stage:error.stage,...Object.fromEntries(['http_status','remote_error','remote_code'].filter(key=>Object.hasOwn(error,key)).map(key=>[key,error[key]])),
    ...executionDiagnosticFields(error)};
}
const bounded=(value,maximum)=>Number.isSafeInteger(value)&&value>0&&value<=maximum;
const date=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;

export function parseMonitoringArgs(args) {
  let appId=null,check=false;
  for(let i=0;i<args.length;i++) {
    if(args[i]==='--check'&&!check){check=true;continue;}
    if(args[i]==='--app-id'&&appId===null){appId=requireId(args[++i],'--app-id');continue;}
    fail('invalid_request','configuration');
  }
  return {appId:requireId(appId,'--app-id'),check};
}

function cancel(reader) {try{reader?.cancel()?.catch?.(()=>{});}catch{}}
async function responseJson(response,maxBytes,stage,signal) {
  if(!response.body?.getReader)fail('invalid_response',stage,response.status);
  const reader=response.body.getReader(),chunks=[];let bytes=0;
  const abort=()=>cancel(reader);signal.addEventListener('abort',abort,{once:true});
  try {
    for(;;){const {value,done}=await reader.read();if(signal.aborted)fail('request_timeout',stage,response.status);if(done)break;
      if(!(value instanceof Uint8Array))fail('invalid_response',stage,response.status);
      bytes+=value.byteLength;if(bytes>maxBytes)fail('response_too_large',stage,response.status);chunks.push(value);}
  } catch(error) {if(error instanceof MonitoringAdminError)throw error;fail(signal.aborted?'request_timeout':'network_error',stage,response.status);}
  finally {signal.removeEventListener('abort',abort);cancel(reader);}
  let envelope;try{envelope=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{fail('invalid_json',stage,response.status);}
  if(object(envelope)&&envelope.ok===false)fail('remote_error',stage,response.status,
    envelope.error_type==='INTERNAL'?'internal':envelope.error_type==='ENDPOINT_ERROR'?'endpoint'
      :envelope.error_type==='CODE_RUN_FAILED'?'execution':'other',envelope.error_code,hostExecutionDiagnostic(envelope));
  if(!object(envelope)||envelope.ok!==true||!Object.hasOwn(envelope,'result'))fail('invalid_envelope',stage,response.status);
  return envelope.result;
}

// Same /manage/get and /manage/run protocol as the pinned Telegram CLI, with
// explicit time/response limits and no redirects. Nothing is retried here:
// a lost response may represent a successfully committed remote checkpoint.
export function createMonitoringAdminApi({token,appId,env=process.env,fetch:request=globalThis.fetch}) {
  validateServerlessEnvironment(env);validateAuthenticatedDestination(token,appId,env);
  const base=`https://cloud.telegram.org/app${appId}/manage`;
  async function call(path,body,maxBytes,stage,timeoutMs=RUNNER_LIMITS.request_ms) {
    if(!bounded(timeoutMs,RUNNER_LIMITS.request_ms))fail('invalid_request',stage);
    const controller=new AbortController();let timer,response;
    const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();cancel(response?.body);
      // Once a client-error status is known, a stalled error body must not
      // turn that non-retryable response into a recoverable timeout.
      reject(new MonitoringAdminError(response?.status>=400&&response.status<=499?'http_error':'request_timeout',stage,response?.status));},timeoutMs);});
    const work=(async()=>{
      response=await request(base+path,{method:body===undefined?'GET':'POST',redirect:'error',signal:controller.signal,
        headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
      if(controller.signal.aborted){cancel(response?.body);fail('request_timeout',stage,response?.status);}
      if(response?.redirected||response?.status>=300&&response.status<400)fail('http_error',stage,response?.status);
      if(!response?.ok) {
        if(response?.status>=400&&response.status<=499&&response.body) {
          // The host also returns execution-error envelopes with HTTP 400.
          // Retain only fixed diagnostics; the driver may reconcile an
          // uncaught host abort through read-only status. Unknown bodies
          // keep the original non-retryable HTTP classification.
          try {await responseJson(response,maxBytes,stage,controller.signal);}
          catch(error) {
            if(error instanceof MonitoringAdminError&&error.reason==='remote_error')throw error;
            if(controller.signal.aborted)fail('http_error',stage,response.status);
          }
        }
        if(response?.status>=500&&response.status<=599) {
          // Preserve execution envelopes separately from gateway failures.
          // The driver chooses bounded status-only reconciliation.
          if(response.body)try {await responseJson(response,maxBytes,stage,controller.signal);}
          catch(error) {if(!(error instanceof MonitoringAdminError)||error.reason!=='invalid_json')throw error;}
        }
        fail('http_error',stage,response?.status);
      }
      return await responseJson(response,maxBytes,stage,controller.signal);
    })();
    try {return await Promise.race([work,timeout]);}
    catch(error) {if(error instanceof MonitoringAdminError)throw error;fail(controller.signal.aborted?'request_timeout':'network_error',stage,response?.status);}
    finally {clearTimeout(timer);cancel(response?.body);}
  }
  return {
    getFiles:({timeoutMs}={})=>call('/get',undefined,RUNNER_LIMITS.source_bytes,'get_files',timeoutMs),
    runFunction:(sources,input,{timeoutMs}={})=>{
      if(object(input)&&(Object.hasOwn(input,'preparation_tick_only')||Object.hasOwn(input,'preparation_confirm_only'))){
        if(Object.keys(input).some(key=>!['runner_id','preparation_tick_only','preparation_confirm_only'].includes(key))
          ||Object.hasOwn(input,'preparation_tick_only')&&input.preparation_tick_only!==true
          ||Object.hasOwn(input,'preparation_confirm_only')&&input.preparation_confirm_only!==true
          ||Object.hasOwn(input,'preparation_tick_only')&&Object.hasOwn(input,'preparation_confirm_only')
          ||typeof input.runner_id!=='string'||!/^[a-f0-9]{64}$/.test(input.runner_id))fail('invalid_request','configuration');
        return call('/run',{module:MONITORING_ENDPOINT,sources,args:input,ctx:{background_worker:'price-monitoring-v1'}},RUNNER_LIMITS.response_bytes,'prewarm',timeoutMs);
      }
      if(!object(input)||Object.keys(input).some(key=>!['runner_id','retry','status_only','prewarm_only','prewarm_stage','prewarm_progressive','prewarm_continuation','prewarm_confirm_only','skip_analytics','yield_only','defer_completion','gift_continuation_only'].includes(key))
        ||Object.hasOwn(input,'gift_continuation_only')&&(input.gift_continuation_only!==true
          ||Object.keys(input).some(key=>!['runner_id','gift_continuation_only','status_only'].includes(key)))
        ||Object.hasOwn(input,'defer_completion')&&(typeof input.defer_completion!=='boolean'
          ||['status_only','prewarm_only','prewarm_confirm_only','skip_analytics','yield_only'].some(key=>Object.hasOwn(input,key)))
        ||typeof input.runner_id!=='string'||!/^[0-9a-f]{64}$/.test(input.runner_id)
        ||Object.hasOwn(input,'retry')&&typeof input.retry!=='boolean'
        ||Object.hasOwn(input,'skip_analytics')&&(typeof input.skip_analytics!=='boolean'||Object.hasOwn(input,'status_only')||Object.hasOwn(input,'prewarm_only'))
        ||Object.hasOwn(input,'yield_only')&&(typeof input.yield_only!=='boolean'||['retry','status_only','prewarm_only','skip_analytics'].some(key=>Object.hasOwn(input,key)))
        ||Object.hasOwn(input,'status_only')&&(input.status_only!==true||Object.hasOwn(input,'retry'))
        ||Object.hasOwn(input,'prewarm_only')&&(input.prewarm_only!==true||Object.hasOwn(input,'retry')||Object.hasOwn(input,'status_only'))
        ||Object.hasOwn(input,'prewarm_stage')&&(!['context','basis','owned','cards'].includes(input.prewarm_stage)||input.prewarm_only!==true)
        ||Object.hasOwn(input,'prewarm_progressive')&&(input.prewarm_progressive!==true||!['basis','owned'].includes(input.prewarm_stage)||input.prewarm_only!==true)
        ||Object.hasOwn(input,'prewarm_continuation')&&(input.prewarm_progressive!==true||typeof input.prewarm_continuation!=='string'||!/^[a-f0-9]{64}$/.test(input.prewarm_continuation))
        ||Object.hasOwn(input,'prewarm_confirm_only')&&(input.prewarm_confirm_only!==true
          ||['retry','status_only','prewarm_only','prewarm_stage','prewarm_progressive','prewarm_continuation','skip_analytics','yield_only'].some(key=>Object.hasOwn(input,key))))fail('invalid_request','configuration');
      return call('/run',{module:MONITORING_ENDPOINT,sources,args:input,ctx:{background_worker:'price-monitoring-v1'}},RUNNER_LIMITS.response_bytes,input.prewarm_only||input.prewarm_confirm_only?'prewarm':input.status_only?'status':'tick',timeoutMs);
    },
  };
}

export function monitoringSummary(value) {
  if(!object(value)||!states.has(value.state))fail();
  const result={state:value.state};
  if(Object.hasOwn(value,'gift_failure')) {
    const d=value.gift_failure;
    if(!object(d)||Object.keys(d).sort().join(',')!=='code,operation,phase,provider,stage'
      ||Object.hasOwn(value,'history_failure')||!(d.code==='job_failed'?['running','waiting','partial','blocked','failed']:['failed']).includes(value.state)
      ||!giftFields.operation.includes(d.operation)
      ||!giftFields.stage.includes(d.stage)
      ||!giftFields.phase.includes(d.phase)
      ||!giftFields.provider.includes(d.provider)
      ||!giftFields.code.includes(d.code))fail();
    result.gift_failure={operation:d.operation,stage:d.stage,phase:d.phase,provider:d.provider,code:d.code};
  }
  if(Object.hasOwn(value,'history_failure')) {
    const diagnostic=value.history_failure;
    if(!object(diagnostic)||Object.keys(diagnostic).sort().join(',')!=='code,operation'
      ||!['start','status','resume','step','checkpoint'].includes(diagnostic.operation)
      ||!['admission_paused','database_full','payload_conflict','source_integrity','write_conflict','invalid_result',
        'job_changed','ledger_full','ledger_admission','job_failed','unclassified'].includes(diagnostic.code)
      ||!(diagnostic.code==='job_failed'?['running','waiting','partial','blocked','failed']:['failed','blocked']).includes(value.state))fail();
    result.history_failure={operation:diagnostic.operation,code:diagnostic.code};
  }
  for(const field of ['checked','total','proposals'])if(Object.hasOwn(value,field)) {
    if(!Number.isSafeInteger(value[field])||value[field]<0||value[field]>1000000)fail();result[field]=value[field];
  }
  for(const field of ['retry_at','checked_at','completed_at','next_check_at'])if(Object.hasOwn(value,field)&&value[field]!==null) {
    if(!date(value[field]))fail();result[field]=value[field];
  }
  if(result.state==='waiting'&&!result.retry_at)fail();
  if(Object.hasOwn(value,'continuation_pending')) {
    if(typeof value.continuation_pending!=='boolean'
      ||value.continuation_pending&&(value.state!=='partial'||!result.retry_at))fail();
    result.continuation_pending=value.continuation_pending;
  }
  if(value.personal_analytics!==undefined&&value.personal_analytics!==null) {
    const row=value.personal_analytics;
    if(!object(row)||!['saved','fresh','busy','limited','unavailable'].includes(row.state)
      ||row.period_days!==undefined&&![30,365].includes(row.period_days)
      ||row.reason!==undefined&&!['wallet_missing','no_login','active_refresh','website_busy','cooldown','request_limit','refresh_failed','run_budget'].includes(row.reason)
      ||['captured_at','retry_at'].some(key=>row[key]!==undefined&&!date(row[key]))
      ||['saved','fresh'].includes(row.state)&&(![30,365].includes(row.period_days)||!date(row.captured_at)))fail();
    result.personal_analytics=Object.fromEntries(['state','period_days','captured_at','reason','retry_at']
      .filter(key=>row[key]!==undefined).map(key=>[key,row[key]]));
  }
  return result;
}

// An approval is a reviewed finite set of packets at one exact source head.
// Never load it from user input, an environment switch, or a scheduler event.
// An unapproved build does not even include the maintenance module.
const approvedPeerPlan=null;
function verifyPeerDependencies(modules) {
  // These deployed readers and codecs participate in the approval proof.
  // A legacy deployment can otherwise pass the usual monitoring v1 check.
  for(const [name,fn,hash] of [
    ['lib/cloud-repository','validPeerWindowRow','d322fe4226778c254bef7df6d7046c5f8fb26f95b2de4691b29da705617c62ed'],
    ['lib/personal-analytics','utf8Bytes','abab05ef64ab90496a521402f27453be53e35e99a2cff950e750d3dbb878683e'],
    ['lib/ton-price-decoder','sha256','e50503bfa1af30f9707f0bbfed4c788618c513dc6ceca692fdfc1d155f69ef7a']
  ]) {
    const source=modules[name];
    if(typeof source!=='string'||!source.includes('export function '+fn+'(')
        ||createHash('sha256').update(source).digest('hex')!==hash)fail('capability_missing','sources');
  }
}
export function bindPeerMaintenance(sources,approval) {
  if(approval===null)return sources;
  const retiring=approval?.kind==='preparation';
  if(!object(approval)||Object.keys(approval).sort().join(',')!==(retiring?'head,kind,notBefore,root,run,until':'head,notBefore,root,run,until'))fail('source_error','sources');
  const {root,head,run,notBefore,until}=approval;
  if(typeof root!=='string'||!/^[a-f0-9]{64}$/.test(root)||!Number.isSafeInteger(head)||head<1
      ||typeof run!=='string'||!/^[a-f0-9]{64}:\d+$/.test(run)||!Number.isSafeInteger(notBefore)||notBefore<1
      ||!Number.isSafeInteger(until)||until<=notBefore||until-notBefore>7200000)fail('source_error','sources');
  const anchor='const worker=createBackgroundMonitoringWorker(access);';
  if(sources.entrypointSource.split(anchor).length!==2||!sources.coreSource?.includes('repository.maintainPeerHistory('))
    fail('source_error','sources');
  const peerSource=readFileSync(new URL(retiring?'./peer-window-transition.mjs':'./peer-window-native.mjs',import.meta.url),'utf8')
    .replaceAll("from '../tgcloud/lib/","from './");
  const entry=retiring?'pinnedPeerPreparation':'pinnedPeerMaintenance',receipt=retiring?'peerPreparationReceipt':'peerMaintenanceReceipt';
  if(!peerSource.includes('export function '+entry+'(')||!peerSource.includes('export async function '+receipt+'('))
    fail('source_error','sources');
  const imports=retiring?'pinnedPeerPreparation as pinnedPeerMaintenance,peerPreparationReceipt as peerMaintenanceReceipt':'pinnedPeerMaintenance,peerMaintenanceReceipt';
  const prelude="import {db as peerStorage} from 'sdk';\nimport {"+imports+"} from '../lib/peer-window-native.js';\n";
  // Each endpoint call commits at most one packet. Only an unambiguous
  // intermediate commit permits the driver to issue another distinct call.
  const guarded=`const peerPin=Object.freeze(${JSON.stringify({root,head,run,notBefore,until})});
    let writing=false,uncertain=false,receipt=null;
    const maintenanceDB={
      async get(...args){
        try{return await peerStorage.get(...args);}
        catch(error){uncertain=writing;throw error;}
      },
      async run(...args){
        writing=true;
        try{return await peerStorage.run(...args);}
        catch(error){uncertain=true;throw error;}
      }
    };
    const execute=pinnedPeerMaintenance(maintenanceDB,peerPin);
    const maintainPeerHistory=async(head,at,run)=>{
      try{
        // A delayed first request can arrive after the host's scheduling
        // decision. Leave enough time for a full request and verified close.
        if(head===peerPin.head&&run===peerPin.run&&at>=peerPin.notBefore&&at<peerPin.until&&
           at+${peerWakeLimits.requestMs+peerWakeLimits.closeMs}>=peerPin.until){
          receipt='blocked';
          return {ready:true};
        }
        const progress=await execute(head,at,run,input.runner_id);
        if(progress?.blocked==='changed'){
          receipt='blocked';
          return progress;
        }
        // The approved run's caches may already have been retired. Still
        // check pressure, but never start its dashboard again on this wake.
        if(progress?.skipped==='closed'||progress?.skipped==='duplicate'||(progress?.completed>0&&progress.committed!==true)){
          receipt='closed';
          return progress;
        }
        if(progress?.skipped!==undefined||progress?.committed!==true)return progress;
        if(!writing)throw new BackgroundMonitoringError('BACKGROUND_OPERATION_FAILED');
        receipt=progress.ready===false&&Number.isSafeInteger(progress.completed)&&progress.completed>0?'more':'committed';
      }catch(error){
        // Only a thrown storage call during or following the write is
        // ambiguous. A rejected integrity check always remains a failure.
        if(!uncertain||head!==peerPin.head||run!==peerPin.run||at<peerPin.notBefore||at>=peerPin.until)throw error;
        let proven=false;
        try{proven=await peerMaintenanceReceipt(peerStorage,peerPin,input.runner_id)===true;}
        catch{ /* Preserve the original storage error when the read fails. */ }
        if(!proven)throw error;
        receipt='reconciled';
      }
      return {ready:false};
    };
    const base=createBackgroundMonitoringWorker({...access,repository:{...access.repository,maintainPeerHistory}});
    const worker={...base,
      async tick(args){
        const result=await base.tick(args);
        // A refused packet leaves the old completed ledger untouched. Keep
        // pressure checks intact but do not claim that completion as new.
        if((receipt==='blocked'||receipt==='closed')&&result.state==='complete')return {state:'partial',peer_maintenance:receipt};
        return receipt&&result.state==='waiting'?{state:'partial',peer_maintenance:receipt}:result;
      },
      async status(args){
        const result=await base.status(args),at=Date.parse(result.server_time);
        if(result.state==='complete'&&result.runner_acknowledged===false&&at>=peerPin.notBefore&&at<peerPin.until
            &&await peerMaintenanceReceipt(peerStorage,peerPin,input.runner_id)===true)
          return {state:'partial',peer_maintenance:'recovered'};
        return result;
      }};`;
  return {...sources,peerSource,entrypointSource:prelude+sources.entrypointSource.replace(anchor,guarded)};
}
export function loadMonitoringSources() {
  return {coreSource:readFileSync(new URL('../worker/monitoring.js',import.meta.url),'utf8'),
    historySource:readFileSync(new URL('../worker/history-monitoring.js',import.meta.url),'utf8'),
    evidenceSource:readFileSync(new URL('../worker/preparation-evidence.js',import.meta.url),'utf8'),
    entrypointSource:readFileSync(new URL('../worker/entrypoint.js',import.meta.url),'utf8')};
}

export async function runBackgroundMonitoring({api,enabled=false,check=false,retry=false,loadSources=loadMonitoringSources,
  now=Date.now,monotonic=()=>performance.now(),sleep=delay,random=()=>randomBytes(32).toString('hex'),emit=()=>{},limits={}}={}) {
  const cap={...RUNNER_LIMITS};
  for(const [key,value] of Object.entries(limits)) {
    if(!['duration_ms','steps'].includes(key)||!bounded(value,cap[key]))fail();cap[key]=value;
  }
  if(!enabled&&!check){const result={state:'disabled'};emit(result);return result;}
  const began=monotonic(),remaining=()=>Math.floor(cap.duration_ms-(monotonic()-began));
  const requestTime=()=>Math.max(1,Math.min(cap.request_ms,remaining()));
  let deployed;
  for(let attempt=0;;attempt++) {
    if(remaining()<=0)fail('request_timeout','get_files');
    try {deployed=await api.getFiles({timeoutMs:requestTime()});break;}
    catch(error) {
      // Only this read-only download is replayed. An interrupted /run may
      // already have committed a checkpoint and retains status-only recovery.
      if(!recoverable(error)||error.stage!=='get_files'||attempt>=cap.source_retries)throw error;
      const backoff=1000*2**attempt;
      if(backoff>=remaining())throw error;
      emit({state:'recovering',...diagnostic(error)});
      await sleep(backoff);
      if(remaining()<=0)throw error;
    }
  }
  if(!object(deployed?.canonical_modules))fail('invalid_response','get_files');
  // The bridge must use the reviewed deployed owner-access implementation.
  // The additive capability keeps existing v1 runners compatible while this
  // worker rejects runtimes that cannot persist and resume scoped history or
  // perform personal analytics with the same durable operation guards.
  // Missing/older runtimes fail closed before loading or executing the worker.
  const runtime=deployed.canonical_modules['lib/runtime'];
  if(typeof runtime!=='string'||!/^\s*export\s+const\s+PRIVATE_BACKGROUND_MONITORING_VERSION\s*=\s*1\s*;/m.test(runtime)
    ||!/^\s*export\s+const\s+PRIVATE_BACKGROUND_SCOPED_HISTORY_VERSION\s*=\s*1\s*;/m.test(runtime)
    ||!/^\s*export\s+const\s+PRIVATE_BACKGROUND_PERSONAL_ANALYTICS_VERSION\s*=\s*1\s*;/m.test(runtime)
    ||!/^\s*export\s+function\s+createPrivateBackgroundMonitoringAccess\s*\(/m.test(runtime))fail('capability_missing','sources');
  const canPrewarm=/^\s*export\s+const\s+PRIVATE_BACKGROUND_DASHBOARD_PREWARM_VERSION\s*=\s*1\s*;/m.test(runtime);
  const canDeferCompletion=/^\s*export\s+const\s+PRIVATE_BACKGROUND_COMPLETION_HANDOFF_VERSION\s*=\s*1\s*;/m.test(runtime);
  const canConfirm=canPrewarm&&/^\s*export\s+const\s+PRIVATE_BACKGROUND_DASHBOARD_CONFIRMATION_VERSION\s*=\s*1\s*;/m.test(runtime);
  const canSplit=canConfirm&&/^\s*export\s+const\s+PRIVATE_BACKGROUND_DASHBOARD_PREPARATION_VERSION\s*=\s*2\s*;/m.test(runtime);
  const canContext=canSplit&&/^\s*export\s+const\s+PRIVATE_BACKGROUND_DASHBOARD_CONTEXT_VERSION\s*=\s*1\s*;/m.test(runtime);
  const canOwned=canSplit&&/^\s*export\s+const\s+PRIVATE_BACKGROUND_DASHBOARD_OWNED_STAGE_VERSION\s*=\s*1\s*;/m.test(runtime);
  const canContinue=canSplit&&/^\s*export\s+const\s+PRIVATE_BACKGROUND_DASHBOARD_CONTINUATION_VERSION\s*=\s*1\s*;/m.test(runtime);
  const canOwnedContinue=canOwned&&/^\s*export\s+const\s+PRIVATE_BACKGROUND_DASHBOARD_OWNED_CONTINUATION_VERSION\s*=\s*1\s*;/m.test(runtime);
  const canJob=canConfirm&&/^\s*export\s+const\s+PRIVATE_BACKGROUND_DASHBOARD_JOB_VERSION\s*=\s*1\s*;/m.test(runtime);
  const basisRequests=canContinue?cap.prewarm_basis_requests:1,ownedRequests=canOwned?(canOwnedContinue?cap.prewarm_owned_requests:1):0,
    prewarmReserve=canJob?cap.prewarm_ms+cap.prewarm_confirm_ms:cap.prewarm_ms*(canSplit?basisRequests+1+ownedRequests+(canContext?1:0):1)+(canConfirm?cap.prewarm_confirm_ms:0),
    prewarmOperations=canJob?2:canSplit?basisRequests+2+ownedRequests+(canContext?1:0):canConfirm?2:1;
  const approval=retry&&!check?null:approvedPeerPlan;
  if(approval!==null)verifyPeerDependencies(deployed.canonical_modules);
  const {coreSource,evidenceSource,historySource,entrypointSource,peerSource}=bindPeerMaintenance(loadSources(),approval);
  const sources=adminModuleSources(deployed.canonical_modules,{'lib/background-monitoring':coreSource,
    ...(peerSource===undefined?{}:{'lib/peer-window-native':peerSource}),
    ...(historySource===undefined?{}:{'lib/history-monitoring':historySource}),
    ...(evidenceSource===undefined?{}:{'lib/preparation-evidence':evidenceSource})},MONITORING_ENDPOINT,entrypointSource);
  if(check){const result={state:'ready',modules:Object.keys(sources).length};emit(result);return result;}
  const wake=random();if(typeof wake!=='string'||!/^[0-9a-f]{64}$/.test(wake))fail();
  let runner=wake,packetCount=0;
  // A manual portfolio check is an independent saved intent, not a new price
  // monitoring cycle. It runs even when policies are paused, under this same
  // invocation's time/request limits. No Start, retry grant or target is sent.
  let giftSteps=0;
  if(/^\s*export\s+const\s+PRIVATE_GIFT_CONTINUATION_VERSION\s*=\s*1\s*;/m.test(runtime)) {
    let status=false,recoveries=0,pending=false;
    while(giftSteps<cap.steps-1&&remaining()>2*cap.request_ms) {
      giftSteps++;
      let response;
      try {response=await api.runFunction(sources,{runner_id:runner,gift_continuation_only:true,...(status?{status_only:true}:{})},{timeoutMs:requestTime()});}
      catch(error) {
        if(!recoverable(error)&&!ambiguousExecution(error))throw error;
        if(++recoveries>cap.recoveries)fail('recovery_exhausted','status');
        status=true;await sleep(1000*2**(recoveries-1));continue;
      }
      const value=response?.result;
      operationFailure(value,status?'status':'tick');
      if(!object(value)||!['idle','running','complete','blocked'].includes(value.state)
        ||value.state==='running'&&(!Number.isSafeInteger(value.server_time)||!Number.isSafeInteger(value.retry_at)
          ||!Number.isSafeInteger(value.checked)||!Number.isSafeInteger(value.total)||value.checked<0||value.checked>value.total))
        fail('invalid_result','tick');
      pending=value.state==='running';
      emit({phase:'gift_continuation',state:value.state,...(Number.isSafeInteger(value.checked)?{checked:value.checked,total:value.total}:{}),
        ...(['running','complete','partial','failed'].includes(value.outcome)?{outcome:value.outcome}:{})});
      if(value.state!=='running')break;
      status=false;recoveries=0;
      const pause=Math.min(cap.sleep_ms,Math.max(1000,value.retry_at-value.server_time));
      if(pause+2*cap.request_ms>=remaining())break;
      await sleep(pause);
    }
    if(pending)return {state:'partial',gift_continuation_pending:true};
  }
  let summary={state:'partial'},statusOnly=false,recoveries=0,tickAttempted=false;
  for(let step=giftSteps;step<cap.steps&&remaining()>0;step++) {
    if(statusOnly) {
      if(recoveries>=cap.recoveries)fail('recovery_exhausted','status');
      // Every recovery read consumes this same invocation's request/time
      // budget. Back off even when a failed status response commits nothing.
      const backoff=1000*2**recoveries;
      if(backoff>=remaining())break;
      await sleep(backoff);
      if(remaining()<=0)break;
      recoveries++;
    }
    // The local clock includes source download/recovery time, unlike the
    // worker's segment deadline. Leave one full host request for checkpointing
    // before starting more work. Capable runtimes can finish history/analytics
    // inside the preparation reserve and hand off BEFORE evaluation if the
    // entire final pipeline no longer fits. Older runtimes retain the full
    // reservation. Exhausted source downloads only inspect saved status.
    const completionFits=remaining()>=2*cap.request_ms+prewarmReserve+cap.analytics_handoff_ms&&cap.steps-step>=prewarmOperations+1;
    const workFits=canDeferCompletion
      ?remaining()>=2*cap.request_ms+cap.analytics_handoff_ms&&cap.steps-step>=2:completionFits;
    const budgetInspection=!tickAttempted&&!workFits;
    const readOnly=statusOnly||budgetInspection;
    const yieldOnly=!readOnly&&!workFits;
    if(yieldOnly&&remaining()<cap.request_ms)break;
    const input={runner_id:runner,...(readOnly?{status_only:true}:yieldOnly?{yield_only:true}:{
      ...(retry===true&&!tickAttempted?{retry:true}:{}),...(canDeferCompletion&&!completionFits?{defer_completion:true}:{})})};
    if(!readOnly)tickAttempted=true;
    let response;
    try {response=await api.runFunction(sources,input,{timeoutMs:packetCount?Math.min(requestTime(),peerWakeLimits.requestMs):requestTime()});}
    catch(error) {
      if(!recoverable(error)&&!ambiguousExecution(error))throw error;
      emit({state:'recovering',...diagnostic(error)});
      if(recoveries>=cap.recoveries)fail('recovery_exhausted',readOnly?'status':'tick');
      statusOnly=true;continue;
    }
    // /run returns an envelope containing the endpoint's result. Its logs,
    // errors and any unrelated fields are intentionally never forwarded.
    operationFailure(response?.result,readOnly?'status':'tick');
    let observed;try {observed=monitoringSummary(response?.result);}catch{fail('invalid_result',readOnly?'status':'tick');}
    if(budgetInspection) {summary=observed;break;}
    if(approval!==null&&Object.hasOwn(response.result,'peer_maintenance')) {
      const kind=response.result.peer_maintenance;
      if(yieldOnly||observed.state!=='partial'||Object.keys(response.result).sort().join(',')!=='peer_maintenance,state'
          ||!(statusOnly?kind==='recovered':['committed','more','reconciled','blocked','closed'].includes(kind)))fail('invalid_result',readOnly?'status':'tick');
      const receipt={state:'partial',peer_maintenance:kind};emit(receipt);
      if(kind!=='more'||step+1>=cap.steps||remaining()<3*cap.request_ms||
          !peerWakeCanContinue(++packetCount,monotonic()-began,now(),approval.until))return receipt;
      runner=peerWakeRunner(wake,packetCount);
      continue;
    }
    // A previous cycle's terminal ledger may be visible before an uncertain
    // tick claims its run. Only acknowledge terminal results for this runner;
    // otherwise keep reading without replaying the tick or claiming success.
    if(statusOnly&&!['running','waiting','busy'].includes(observed.state)&&response.result.runner_acknowledged!==true) {
      emit({state:'recovering',error:'unacknowledged_status',stage:'status'});continue;
    }
    summary=observed;
    statusOnly=false;emit(summary);
    // This segment is durably handed off. A later scheduled runner may resume;
    // this invocation must not reacquire it or prepare a not-yet-complete view.
    if(summary.continuation_pending===true)return summary;
    if(!['running','waiting','busy'].includes(summary.state)||summary.state==='busy'&&!summary.retry_at) {
      if(canJob&&summary.state==='complete'){
        let previous=null,confirm=false,supported=true;
        const phases=new Set(PREPARATION_PHASES);
        for(let request=step+1;request<cap.steps&&remaining()>=(confirm?cap.prewarm_confirm_ms:cap.prewarm_ms);request++){
          let value;
          try{
            const response=await api.runFunction(sources,{runner_id:runner,...(confirm?{preparation_confirm_only:true}:{preparation_tick_only:true})},
              {timeoutMs:confirm?cap.prewarm_confirm_ms:cap.prewarm_ms});value=response?.result;
            if(value?.state==='failed'&&executionCodes.has(value.execution_code))fail('remote_error','prewarm',undefined,'execution',undefined,{execution_code:value.execution_code});
            preparationFailure(value);
            if(!object(value)||value.version!==1||!['pending','prepared','failed','unsupported','idle'].includes(value.state))fail('invalid_result','prewarm');
            if(value.state==='unsupported'){supported=false;break;}
            if(value.generation!==undefined){
              if(typeof value.generation!=='string'||!/^[a-f0-9]{64}$/.test(value.generation)||!phases.has(value.phase)
                ||!Number.isSafeInteger(value.step)||value.step<0||!Number.isSafeInteger(value.processed)||value.processed<0
                ||!Number.isSafeInteger(value.owned_processed)||value.owned_processed<0
                ||typeof value.run_id!=='string'||!/^[a-f0-9]{64}:\d+$/.test(value.run_id))fail('invalid_result','prewarm');
              if(previous?.generation===value.generation&&(previous.run_id!==value.run_id||value.step<previous.step
                ||value.processed<previous.processed||value.owned_processed<previous.owned_processed))fail('invalid_result','prewarm');
              previous=value;
            }
            if(value.state==='prepared'&&(value.phase!=='ready'||!date(value.confirmed_at)||!value.generation))fail('invalid_result','prewarm');
            let proof;
            if(value.state==='prepared'){
              const candidate=value.preparation_evidence,reused=candidate?.reused_inputs,expected=preparationPhaseOrder(candidate?.storage_version,reused,value.run_id),
                resume=candidate?.resumed_from===undefined?null:preparationResume(candidate,value);
              if(candidate?.version!==1||typeof candidate.automatic!=='boolean'||candidate.phase_evidence_complete!==true||candidate.job_generation!==value.generation
                ||candidate.cycle_id!==value.run_id||candidate.confirmed_at!==value.confirmed_at||candidate.resumed_from!==undefined&&!resume||!expected||!object(candidate.phases)
                ||Object.keys(candidate.phases).sort().join(',')!==[...expected].sort().join(',')
                ||reused&&((reused.mode.startsWith('history_')?value.processed<1:value.processed!==0)
                  ||reused.mode==='unchanged'&&value.owned_processed!==0))fail('invalid_result','prewarm');
              const points={};let previous=0,previousStep=0;for(const phase of expected){const point=candidate.phases[phase];
                if(!object(point)||!date(point.at)||Date.parse(point.at)<previous||Date.parse(point.at)>Date.parse(value.confirmed_at)
                  ||reused&&Date.parse(point.at)<Date.parse(reused.confirmed_at)
                  ||resume&&(point.step<=resume.step?Date.parse(point.at)>Date.parse(resume.at)||['publication','confirmation'].includes(phase):Date.parse(point.at)<Date.parse(resume.at))
                  ||!Number.isSafeInteger(point.step)||point.step<1||point.step<previousStep||point.step>value.step||!['automatic','foreground'].includes(point.actor)
                  ||candidate.automatic&&point.actor!=='automatic')fail('invalid_result','prewarm');
                previous=Date.parse(point.at);previousStep=point.step;points[phase]={at:point.at,step:point.step,actor:point.actor};}
              proof={version:1,...(candidate.storage_version===undefined?{}:{storage_version:candidate.storage_version}),job_generation:candidate.job_generation,cycle_id:candidate.cycle_id,confirmed_at:candidate.confirmed_at,automatic:candidate.automatic,phase_evidence_complete:true,
                ...(reused?{reused_inputs:reused}:{}),...(resume?{resumed_from:resume}:{}),phases:points};
            }
            const safe={version:1,...Object.fromEntries(['generation','phase','step','processed','owned_processed','run_id','confirmed_at'].filter(key=>value[key]!==undefined).map(key=>[key,value[key]]))};
            const telemetry=value.telemetry===undefined?undefined:readPreparationTelemetry(value.telemetry);
            if(value.telemetry!==undefined&&!telemetry)fail('invalid_result','prewarm');
            if(typeof value.reason==='string'&&/^[A-Za-z_]{1,64}$/.test(value.reason))safe.reason=value.reason;
            if(typeof value.rebuild_reason==='string'&&/^[a-z_]{1,64}$/.test(value.rebuild_reason))safe.rebuild_reason=value.rebuild_reason;
            if(object(value.diagnostic)&&executionCodes.has(value.diagnostic.code)&&phases.has(value.diagnostic.phase))safe.diagnostic={code:value.diagnostic.code,phase:value.diagnostic.phase,
              ...(value.diagnostic.native_code==='SQLITE_FULL'?{native_code:'SQLITE_FULL'}:{}),
              ...(PREPARATION_SUBSTAGES.includes(value.diagnostic.substage)?{substage:value.diagnostic.substage}:{}),
              ...(/^[a-f0-9]{64}$/.test(value.diagnostic.operation_id??'')?{operation_id:value.diagnostic.operation_id}:{}),
              ...(['artifact_readback','artifact_size','page_integrity','item_integrity'].includes(value.diagnostic.stage)?{stage:value.diagnostic.stage}:{}),
              ...(['capacity','integrity','timeout','lease','conflict','unsupported','unclassified'].includes(value.diagnostic.error_class)?{error_class:value.diagnostic.error_class}:{})};
            emit({dashboard_preparation:value.state==='prepared'?'prepared':value.state==='failed'?'failed':'pending',
              prewarm_phase:value.state==='prepared'?'confirm':confirm?'confirm':'job',preparation_job:safe,...(telemetry?{preparation_telemetry:telemetry}:{}),
              ...(value.preparation_recovered===true?{preparation_recovered:true}:{}),...(proof?{preparation_evidence:proof}:{})});
            if(value.state==='prepared')return {...summary,dashboard_preparation:'prepared'};
            if(value.state==='failed')return {...summary,dashboard_preparation:'failed'};
            if(value.state==='idle'||!value.generation||value.reason==='STORAGE_CAPACITY_PAUSED')break;
            confirm=value.phase==='confirmation';
          }catch(error){emit({dashboard_preparation:'failed',...diagnostic(error),stage:'prewarm',prewarm_phase:confirm?'confirm':'job',
              ...(previous?{preparation_job:{version:1,generation:previous.generation,phase:previous.phase,step:previous.step,run_id:previous.run_id}}:{})});
            return {...summary,dashboard_preparation:'failed'};}
        }
        if(supported){emit({dashboard_preparation:'pending',prewarm_phase:'job',...(previous?{preparation_job:{version:1,generation:previous.generation,
          phase:previous.phase,step:previous.step,processed:previous.processed,owned_processed:previous.owned_processed,run_id:previous.run_id}}:{})});
          return {...summary,dashboard_preparation:'pending'};}
      }
      let preparationFailed=false,preparationConfirmed=false;
      const emitPreparation=value=>{if(value.dashboard_preparation==='failed')preparationFailed=true;
        if(value.dashboard_preparation==='prepared'&&(value.prewarm_phase===undefined||value.prewarm_phase==='confirm'))preparationConfirmed=true;
        emit(value);};
      // Preparation has its own outcome. Keep the saved monitoring completion
      // intact, while surfacing an unconfirmed display failure to the runner. Old runtimes and old-cycle completion
      // replies cannot authorize this extra work. Capable runtimes split the
      // basis and cards into separate requests, then independently confirm both.
      // Reserve every phase before starting any optional preparation work.
      if(summary.state==='complete'&&response.result.runner_acknowledged===true&&canPrewarm
        &&step+prewarmOperations<cap.steps&&remaining()>=prewarmReserve) {
        if(!canConfirm) {
          try {
            const prepared=await api.runFunction(sources,{runner_id:runner,prewarm_only:true},{timeoutMs:cap.prewarm_ms});
            preparationFailure(prepared?.result);
            if(!['prepared','skipped'].includes(prepared?.result?.state))fail('invalid_result','prewarm');
            emitPreparation({dashboard_preparation:prepared.result.state});
          } catch(error) {emitPreparation({dashboard_preparation:'failed',...diagnostic(error),stage:'prewarm'});}
        } else {
          let confirm=true,prepareFailed=false;
          for(const phase of canSplit?[...(canContext?['context']:[]),'basis',...(canOwned?['owned']:[]),'cards']:['prepare']) {
            if(!confirm)break;
            try {
              if(canContinue&&phase==='basis'||canOwnedContinue&&phase==='owned') {
                const owned=phase==='owned',requests=owned?cap.prewarm_owned_requests:cap.prewarm_basis_requests;
                let progress=null,finished=false;
                for(let attempt=0;attempt<requests;attempt++) {
                  if(remaining()<cap.prewarm_ms*(requests-attempt+1)+cap.prewarm_confirm_ms)fail('request_timeout','prewarm');
                  const staged=await api.runFunction(sources,{runner_id:runner,prewarm_only:true,prewarm_stage:phase,prewarm_progressive:true,
                    ...(progress?{prewarm_continuation:progress.token}:{})},{timeoutMs:cap.prewarm_ms});
                  preparationFailure(staged?.result);
                  const value=staged?.result;
                  if(!object(value)||Object.keys(value).some(key=>!['state','continuation'].includes(key))||!['pending','skipped'].includes(value.state))
                    throw new MonitoringAdminError('invalid_result','prewarm',undefined,undefined,undefined,{execution_code:'BACKGROUND_PREWARM_PROGRESS_INVALID'});
                  if(Object.hasOwn(value,'continuation')) {
                    const next=value.continuation,ready=owned&&next?.ready===true;
                    if(value.state!=='pending'||!object(next)||Object.keys(next).sort().join(',')!==(ready?'processed,ready,step,token,version':'processed,step,token,version')
                      ||next.version!==1||!Number.isSafeInteger(next.step)||next.step!==attempt+1||next.step<1||next.step>(owned?7:11)
                      ||!Number.isSafeInteger(next.processed)||next.processed<(progress?.processed??0)||next.processed===(progress?.processed??0)&&!ready||progress?.ready===true||next.processed>1048576
                      ||typeof next.token!=='string'||!/^[a-f0-9]{64}$/.test(next.token)||next.token===progress?.token)
                      throw new MonitoringAdminError('invalid_result','prewarm',undefined,undefined,undefined,{execution_code:'BACKGROUND_PREWARM_PROGRESS_INVALID'});
                    if(attempt+1>=requests)throw new MonitoringAdminError('invalid_result','prewarm',undefined,undefined,undefined,{execution_code:'BACKGROUND_PREWARM_PROGRESS_LIMIT'});
                    progress=next;
                    emitPreparation({dashboard_preparation:'pending',prewarm_phase:phase,...(ready?{preparation_input_ready:true}:{}),preparation_step:next.step,preparation_processed:next.processed});
                  } else {
                    emitPreparation({dashboard_preparation:value.state,prewarm_phase:phase});finished=true;
                    if(value.state==='skipped')confirm=false;
                    break;
                  }
                }
                if(!finished)throw new MonitoringAdminError('invalid_result','prewarm',undefined,undefined,undefined,{execution_code:'BACKGROUND_PREWARM_PROGRESS_LIMIT'});
                continue;
              }
              if(remaining()<cap.prewarm_ms+cap.prewarm_confirm_ms)fail('request_timeout','prewarm');
              const staged=await api.runFunction(sources,{runner_id:runner,prewarm_only:true,
                ...(canSplit?{prewarm_stage:phase}:{})},{timeoutMs:cap.prewarm_ms});
              preparationFailure(staged?.result);
              if(!['pending','skipped'].includes(staged?.result?.state))fail('invalid_result','prewarm');
              emitPreparation({dashboard_preparation:staged.result.state,prewarm_phase:phase});
              if(canSplit&&staged.result.state==='skipped')confirm=false;
            } catch(error) {
              prepareFailed=true;confirm=confirmablePreparationError(error);
              emitPreparation({dashboard_preparation:'failed',...diagnostic(error),stage:'prewarm',prewarm_phase:phase});
            }
          }
          if(confirm)try {
            if(remaining()<cap.prewarm_confirm_ms)fail('request_timeout','prewarm');
            const confirmed=await api.runFunction(sources,{runner_id:runner,prewarm_confirm_only:true},{timeoutMs:cap.prewarm_confirm_ms});
            preparationFailure(confirmed?.result);
            if(confirmed?.result?.state!=='prepared')throw new MonitoringAdminError('invalid_result','prewarm',undefined,undefined,undefined,
              {execution_code:confirmed?.result?.state==='skipped'?'BACKGROUND_PREWARM_INCOMPLETE':'BACKGROUND_PREWARM_CONFIRMATION_FAILED'});
            emitPreparation({dashboard_preparation:'prepared',prewarm_phase:'confirm',...(prepareFailed?{preparation_recovered:true}:{})});
          } catch(error) {
            emitPreparation({dashboard_preparation:'failed',...diagnostic(error),stage:'prewarm',prewarm_phase:'confirm'});
          }
        }
      }
      return preparationFailed&&!preparationConfirmed?{...summary,dashboard_preparation:'failed'}:summary;
    }
    // Legacy workers treat yield_only as a read. Never turn such a response
    // into another provider tick or repeatedly renew a yielded segment.
    if(yieldOnly)break;
    const current=now();if(!Number.isSafeInteger(current)||current<=0)fail();
    // A running step already commits the provider's next permitted time.
    // Do not add another second after network/host work has consumed that
    // interval. Waiting/busy without a future deadline retains a small floor
    // so stale contention replies cannot turn into a hot polling loop.
    const fallback=summary.state==='running'?current:current+1000;
    const retryAt=Math.max(current,summary.retry_at?Date.parse(summary.retry_at):fallback,
      summary.state==='running'?current:current+1000);
    // Stop with the durable checkpoint intact when its due time is outside
    // this invocation. Never call early or start an unbounded provider wait.
    if(retryAt-current>=remaining())break;
    while(now()<retryAt&&remaining()>0)await sleep(Math.min(cap.sleep_ms,retryAt-now(),remaining()));
  }
  const result={state:'partial',...Object.fromEntries(Object.entries(summary).filter(([key])=>['checked','total','proposals','retry_at','personal_analytics','continuation_pending'].includes(key)))};
  emit(result);return result;
}

export function monitoringExitCode(result){return ['failed','blocked'].includes(result.state)||result.dashboard_preparation==='failed'?1:0;}

export async function monitoringMain({args=process.argv.slice(2),env=process.env,emit=value=>console.log(JSON.stringify(value))}={}) {
  try {
    // Inactive jobs do not read credentials, files or the network. --check is
    // an explicit read-only configuration check before enabling the schedule.
    if(env.BACKGROUND_MONITORING_ENABLED!=='true'&&!args.includes('--check')){emit({state:'disabled'});return 0;}
    const options=parseMonitoringArgs(args);
    const api=createMonitoringAdminApi({token:env.TGCLOUD_TOKEN,appId:options.appId,env});
    const result=await runBackgroundMonitoring({api,check:options.check,enabled:env.BACKGROUND_MONITORING_ENABLED==='true',
      retry:env.BACKGROUND_MONITORING_MANUAL_RETRY==='true',emit});
    return monitoringExitCode(result);
  } catch(error) {emit({state:'failed',...diagnostic(error)});return 1;}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)process.exitCode=await monitoringMain();
