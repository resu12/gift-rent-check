// Same UTC phase as the regular Cloudflare trigger. A wake is an opportunity,
// never authority to run. The signed deadline and SQL clock remain decisive.
import {createHash} from 'node:crypto';

const period=900000,phase=420000;
export const peerWakeLimits=Object.freeze({
  packets:12, planPackets:64, planBytes:2*1048576,
  launchMs:120000, workMs:240000, requestMs:30000, closeMs:90000
});

export function peerWakeSchedule(notBefore,until){
  if(![notBefore,until].every(Number.isSafeInteger)||notBefore<=0||until<=notBefore||
     until-notBefore>7200000)throw Error('PEER_PLAN_SLOT');
  const {launchMs,workMs,closeMs,packets,planPackets}=peerWakeLimits;
  const wakes=[];
  for(let at=Math.ceil((notBefore-phase)/period)*period+phase;
      at<=until-launchMs-workMs-closeMs;at+=period)wakes.push(at);
  // Keep the last usable opportunity free for the ordinary pressure check
  // or for a missed wake. Never authorize a packet using a fractional slot.
  return {wakes,maxPackets:Math.min(planPackets,Math.max(0,wakes.length-1)*packets)};
}

// Each request may commit just one packet. A transport retry or a status
// probe must reuse the same id until that exact packet has been reconciled.
export function peerWakeRunner(wake,index){
  if(typeof wake!=='string'||!/^[a-f0-9]{64}$/.test(wake)||!Number.isSafeInteger(index)||
     index<0||index>=peerWakeLimits.packets)throw Error('PEER_WAKE_RUNNER');
  return index===0?wake:createHash('sha256').update('peer-wake-v1:'+wake+':'+index).digest('hex');
}
export function peerWakeCanContinue(count,elapsed,now,until){
  const {packets,workMs,requestMs,closeMs}=peerWakeLimits;
  return Number.isSafeInteger(count)&&count>0&&count<packets&&Number.isFinite(elapsed)&&elapsed>=0&&
    elapsed+requestMs<=workMs&&Number.isSafeInteger(now)&&Number.isSafeInteger(until)&&
    now+requestMs+closeMs<until;
}
