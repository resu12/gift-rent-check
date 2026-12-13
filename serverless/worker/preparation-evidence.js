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
