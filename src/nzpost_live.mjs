// Live NZ Post ParcelTrack lookup; credentials remain on the server.
let token=null, tokenUntil=0, tokenRequest=null;
const cache=new Map(), pending=new Map();
export function isNzPost(carrier){
  return /nzpost|courierpost|newzealandpost/.test(String(carrier||'').toLowerCase().replace(/[^a-z0-9]/g,''));
}
export function classifyScan(value){
  const s=String(value||'').trim().toLowerCase();
  if(/not delivered|undelivered|unable to deliver|unsuccessful|failed|delivery attempted|delivery exception/.test(s))return 'Delivery issue';
  if(/^(delivered|delivery complete|successfully delivered)(?:[.!]?$| to )/.test(s))return 'Delivered';
  if(/out for delivery|with courier for delivery/.test(s))return 'Out for delivery';
  if(/collected from (the )?sender|picked up|collected by courier/.test(s))return 'Collected from sender';
  if(/label created|tracking number allocated|booked for pickup|booked for pick up/.test(s))return 'Courier booked for pickup';
  return String(value||'').trim()||'Tracking update';
}
function timestamp(value){
  const s=String(value||'').trim();
  if(!s)return null;
  // NZ Post documents local NZ scan time; preserve explicit offsets when supplied.
  if(/(?:Z|[+-]\d\d:\d\d)$/i.test(s)){
    const d=new Date(s);return Number.isFinite(+d)?d.toISOString():null;
  }
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?$/.test(s))return null;
  const approx=new Date(s+'Z');
  if(!Number.isFinite(+approx))return null;
  const fmt=new Intl.DateTimeFormat('en-NZ',{timeZone:'Pacific/Auckland',timeZoneName:'longOffset'});
  let d=approx;
  for(let i=0;i<2;i++){
    const offset=fmt.formatToParts(d).find(p=>p.type==='timeZoneName')?.value||'';
    const m=offset.match(/GMT([+-])(\d\d):(\d\d)/);
    if(!m)return null;
    d=new Date(+approx-(m[1]==='+'?1:-1)*(Number(m[2])*60+Number(m[3]))*60000);
  }
  return d.toISOString();
}
export function parseParcelTrack(payload,tracking){
  if(payload?.success!==true)return null;
  const result=Array.isArray(payload.results)?payload.results.find(x=>String(x.tracking_reference)===tracking):payload.results;
  if(!result||String(result.tracking_reference||'')!==tracking||!Array.isArray(result.tracking_events))return null;
  const events=result.tracking_events.map(e=>({
    status:classifyScan(e.status_description),
    description:String(e.status_description||'Tracking update'),
    location:typeof e.location==='string'?e.location:null,
    event_time:timestamp(e.event_datetime)
  })).filter(e=>e.event_time).sort((a,b)=>Date.parse(b.event_time)-Date.parse(a.event_time));
  if(!events.length)return null;
  return {status:events[0].status,last_event_at:events[0].event_time,delivered_at:events[0].status==='Delivered'?events[0].event_time:null,events};
}
async function getToken(){
  if(token&&Date.now()<tokenUntil)return token;
  if(tokenRequest)return tokenRequest;
  tokenRequest=(async()=>{
    const body=new URLSearchParams({grant_type:'client_credentials',client_id:process.env.NZPOST_CLIENT_ID||'',client_secret:process.env.NZPOST_CLIENT_SECRET||''});
    const res=await fetch('https://oauth.nzpost.co.nz/as/token.oauth2',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body,signal:AbortSignal.timeout(5000),redirect:'error'});
    if(!res.ok)throw Error('NZ Post token HTTP '+res.status);
    const data=await res.json();
    if(typeof data.access_token!=='string'||!data.access_token)throw Error('NZ Post token missing');
    token=data.access_token;tokenUntil=Date.now()+Math.max(0,Number(data.expires_in||300)-30)*1000;
    return token;
  })();
  try{return await tokenRequest;}finally{tokenRequest=null;}
}
export async function liveNzPostTracking(ship){
  if(!isNzPost(ship?.carrier))return {state:'not_applicable'};
  const tracking=String(ship.tracking_number||'').trim();
  if(!/^[A-Za-z0-9]{8,40}$/.test(tracking))return {state:'unavailable'};
  if(!process.env.NZPOST_CLIENT_ID||!process.env.NZPOST_CLIENT_SECRET)return {state:'not_configured'};
  const hit=cache.get(tracking);
  if(hit&&Date.now()-hit.at<60000)return hit.value;
  if(pending.has(tracking))return pending.get(tracking);
  if(pending.size>=10)return {state:'unavailable'};
  const job=(async()=>{
    try{
      const access=await getToken();
      const res=await fetch('https://api.nzpost.co.nz/parceltrack/3.0/parcels/'+encodeURIComponent(tracking),{headers:{Authorization:'Bearer '+access,Accept:'application/json'},signal:AbortSignal.timeout(6000),redirect:'error'});
      if(res.status===401){token=null;tokenUntil=0;}
      if(!res.ok)throw Error('ParcelTrack HTTP '+res.status);
      const parcel=parseParcelTrack(await res.json(),tracking);
      const value=parcel?{state:'live',parcel,checked_at:new Date().toISOString()}:{state:'no_scans'};
      if(cache.size>=500)cache.delete(cache.keys().next().value);
      cache.set(tracking,{at:Date.now(),value});
      return value;
    }catch(e){
      console.warn('NZ Post live lookup unavailable:',String(e.message||'lookup failed'));
      return {state:'unavailable'};
    }
  })();
  pending.set(tracking,job);
  try{return await job;}finally{pending.delete(tracking);}
}
