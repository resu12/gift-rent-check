const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const time=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?Date.parse(value):null;
const millis=value=>Number.isSafeInteger(value)&&value>0&&value<8640000000000000-21600000;
const count=value=>Number.isSafeInteger(value)&&value>=0;

const LEGACY_PREPARATION_ORDER=Object.freeze(['initialize','ingest','context-ready','owned','price-input','price-groups','count-input','count-groups','trees','cleanup','reduce','publish','publication','confirmation']);
export const PREPARATION_PHASES=Object.freeze([...LEGACY_PREPARATION_ORDER,'history-delta','ready']);
const COMPACT_PREPARATION_ORDER=Object.freeze(['initialize','ingest','context-ready','count-input','count-groups','price-input','price-groups','trees','cleanup','owned','reduce','publish','publication','confirmation']);
const REUSED_PREPARATION_ORDER=Object.freeze(LEGACY_PREPARATION_ORDER.slice(-4));
const OWNED_DELTA_PREPARATION_ORDER=Object.freeze(['owned',...REUSED_PREPARATION_ORDER]);
const HISTORY_REPEAT_PREPARATION_ORDER=Object.freeze(['history-delta',...OWNED_DELTA_PREPARATION_ORDER]);
export function preparationPhaseOrder(storageVersion,reusedInputs,cycleId){
  if(reusedInputs!==undefined){
    if(storageVersion!==10||!object(reusedInputs)||Object.keys(reusedInputs).sort().join(',')!=='confirmed_at,cycle_id,mode,through'
      ||!/^[a-f0-9]{64}:\d+$/.test(reusedInputs.cycle_id??'')||reusedInputs.cycle_id===cycleId
      ||!millis(time(reusedInputs.confirmed_at))||!count(reusedInputs.through))return null;
    return reusedInputs.mode==='unchanged'?REUSED_PREPARATION_ORDER:reusedInputs.mode==='owned_delta'?OWNED_DELTA_PREPARATION_ORDER
      :['history_repeat','history_index'].includes(reusedInputs.mode)?HISTORY_REPEAT_PREPARATION_ORDER:null;
  }
  return storageVersion===10?COMPACT_PREPARATION_ORDER:storageVersion===undefined||[6,7,8,9].includes(storageVersion)?LEGACY_PREPARATION_ORDER:null;
}
export function preparationResume(proof, result, completedAt=0){
  const resume=proof.resumed_from,at=time(resume?.at),cycleStart=typeof proof.cycle_id==='string'?Number(proof.cycle_id.split(':').at(-1)):NaN;
  if(!object(resume)||Object.keys(resume).sort().join(',')!=='at,cycle_id,step'
    ||proof.storage_version!==10||proof.automatic!==true||proof.reused_inputs!==undefined
    ||!/^[a-f0-9]{64}:\d+$/.test(resume.cycle_id??'')||Number(resume.cycle_id.split(':').at(-1))>=cycleStart
    ||!millis(cycleStart)||!millis(time(result.confirmed_at))||!millis(at)||at<Math.max(completedAt,cycleStart)||at>time(result.confirmed_at)
    ||!count(resume.step)||resume.step<1||resume.step>=result.step)return null;
  return resume;
}

export const PREPARATION_SUBSTAGES=Object.freeze(['source_check','job_claim','context_restore','source_scan','context_encode','artifact_write','artifact_read',
  'owned_restore','owned_scan','owned_encode','group_reduce','tree_build','tree_reduce','cache_publish','cache_confirm','job_checkpoint','derived_retirement']);
export function readPreparationTelemetry(value) {
  const plain=item=>item!==null&&typeof item==='object'&&!Array.isArray(item),number=item=>Number.isSafeInteger(item)&&item>=0&&item<=1099511627776,
    exact=(item,keys)=>Object.keys(item).sort().join(',')===[...keys].sort().join(',');
  if(!plain(value)||!exact(value,['version','operation_id','phase','substage','clock','elapsed_ms','stages'])||value.version!==1
    ||!/^([a-f0-9]{64})$/.test(value.operation_id)||!PREPARATION_PHASES.includes(value.phase)||!PREPARATION_SUBSTAGES.includes(value.substage)
    ||!['monotonic','wall'].includes(value.clock)||!number(value.elapsed_ms)||value.elapsed_ms>90000||!Array.isArray(value.stages)||value.stages.length>PREPARATION_SUBSTAGES.length)return null;
  const seen=new Set(),stages=[];
  for(const item of value.stages){
    if(!plain(item)||!exact(item,['stage','calls','elapsed_ms','rows','bytes_read','bytes_written','bytes_encoded'])||!PREPARATION_SUBSTAGES.includes(item.stage)||seen.has(item.stage)
      ||!['calls','elapsed_ms','rows','bytes_read','bytes_written','bytes_encoded'].every(key=>number(item[key]))||item.calls<1||item.elapsed_ms>90000)return null;
    seen.add(item.stage);stages.push({...item});
  }
  return {version:1,operation_id:value.operation_id,phase:value.phase,substage:value.substage,clock:value.clock,elapsed_ms:value.elapsed_ms,stages};
}
