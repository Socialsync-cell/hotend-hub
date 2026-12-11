import {setTimeout as sleep} from 'node:timers/promises';
import {q} from './db.mjs';

const maxAttempts=4;
const maxInlineWaitMs=15000;

async function waitForSlot(){
  for(;;){
    // The conditional update also arbitrates between separate Render instances.
    const slot=await q(`UPDATE resend_send_window
      SET next_request_at=clock_timestamp()+INTERVAL '200 milliseconds'
      WHERE id AND next_request_at<=clock_timestamp() RETURNING id`);
    if(slot.rowCount)return;
    const {rows}=await q(`SELECT ceil(extract(epoch FROM (next_request_at-clock_timestamp()))*1000) AS wait_ms
      FROM resend_send_window WHERE id`);
    if(!rows.length)throw new Error('Resend pacing row is missing');
    const waitMs=Number(rows[0].wait_ms);
    if(waitMs>maxInlineWaitMs)throw new Error('RESEND_429: Hub deferred this unsent request during a Resend rate-limit cooldown');
    await sleep(Math.max(10,waitMs));
  }
}

function retryAfterMs(header){
  if(!header)return 0;
  if(/^\d+(\.\d+)?$/.test(header))return Number(header)*1000;
  return Math.max(0,(Date.parse(header)||0)-Date.now());
}

export async function sendResendEmail(apiKey,payload,deliveryId){
  const request={
    method:'POST',
    headers:{
      Authorization:'Bearer '+apiKey,
      'Content-Type':'application/json',
      'Idempotency-Key':'hotend-hub/delivery/'+deliveryId
    },
    body:JSON.stringify(payload)
  };
  for(let attempt=1;;attempt++){
    await waitForSlot();
    const response=await fetch('https://api.resend.com/emails',request);
    const body=await response.text();
    if(response.ok)return JSON.parse(body);
    const error=new Error('RESEND_'+response.status+': '+body.slice(0,1000));
    if(response.status!==429)throw error;
    let name;
    try{name=JSON.parse(body).name;}catch{}
    if(name!=='rate_limit_exceeded')throw error;

    const backoff=1000*2**(attempt-1)+Math.floor(Math.random()*250);
    const waitMs=Math.max(retryAfterMs(response.headers.get('retry-after')),backoff);
    await q(`UPDATE resend_send_window SET next_request_at=GREATEST(next_request_at,
      clock_timestamp()+$1::double precision*INTERVAL '1 millisecond') WHERE id`,[waitMs]);
    if(attempt>=maxAttempts||waitMs>maxInlineWaitMs)throw error;
  }
}
