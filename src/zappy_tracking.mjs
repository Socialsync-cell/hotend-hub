// Zappy v2 tracking. Server-side credentials only.
const base='https://api.zappy.nz';
const cache=new Map(), pending=new Map();
let token='', expiry=0, authPending, nextRequest=0, cooldown=0;
const statuses={0:'Consignment created',1:'Pickup requested',2:'Courier booked for pickup',3:'Picked up',4:'Delivered',7:'Cancelled',8:'On board',9:'Delivery issue',10:'With partner courier',11:'At depot',13:'Delivery confirmed without scan',14:'Pickup scan pending',15:'Courier booked for pickup',16:'Consignment unpaid',17:'Delivery handed over',18:'Partially delivered','-1':'In transit'};
export function parseZappyTime(raw){
  const s=String(raw||'').trim();
  if(!s)return null;
  if(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)){
    const t=Date.parse(s);return Number.isFinite(t)?new Date(t).toISOString():null;
  }
  const iso=s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/);
  const nz=s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(am|pm))?$/i);
  if(!iso&&!nz)return null;
  let y,m,d,h,min,sec,ms=0;
  if(iso){[,y,m,d,h,min,sec]=iso;ms=Number(('0.'+(iso[7]||'0')))*1000;}
  else{[,d,m,y,h,min,sec]=nz;if(nz[7])h=Number(h)%12+(nz[7].toLowerCase()==='pm'?12:0);}
  const t=Date.UTC(+y,+m-1,+d,+h,+min,+(sec||0),ms);
  if(+m<1||+m>12||+d<1||+d>31||+h>23||+min>59||+(sec||0)>59)return null;
  const fmt=new Intl.DateTimeFormat('en-NZ',{timeZone:'Pacific/Auckland',timeZoneName:'longOffset'});
  let date=new Date(t);
  for(let i=0;i<2;i++){
    const z=fmt.formatToParts(date).find(p=>p.type==='timeZoneName')?.value.match(/GMT([+-])(\d\d):(\d\d)/);
    if(!z)return null;
    date=new Date(t-(z[1]==='+'?1:-1)*(Number(z[2])*60+Number(z[3]))*60000);
  }
  return date.toISOString();
}
export function parseZappy(data,tracking){
  if(data?.isSuccess!==true||!Array.isArray(data.data?.trackingInfos))return null;
  const ref=String(data.data.carrierTrackingRef||'').trim();
  // The supplied reference may be Zappy's own consignment reference.
  const events=data.data.trackingInfos.flatMap(e=>{
    const code=Number(e.status);
    if(e.status===null||e.status===''||!Object.hasOwn(statuses,code))return [];
    const raw=String(e.statusTime||'').trim();
    const time=parseZappyTime(raw);
    return [{status:statuses[code],description:String(e.description||'').trim()||null,location:null,event_time:time,scan_time:raw||null,code}];
  });
  if(!events.length)return null;
  // Prefer dated scans; preserve response order for equally dated or undated scans.
  const dates=events.map(e=>e.event_time?Date.parse(e.event_time):NaN);
  if(dates.every(Number.isFinite))events.sort((a,b)=>Date.parse(b.event_time)-Date.parse(a.event_time));
  else if(events.length>1){
    // Without reliable ordering, don't assert a final state.
    const dated=events.filter(e=>e.event_time);
    if(!dated.length)return null;
    dated.sort((a,b)=>Date.parse(b.event_time)-Date.parse(a.event_time));
    const latest=dated[0];
    if(events.some(e=>!e.event_time&&e.status!==latest.status))return null;
    events.sort((a,b)=>(Date.parse(b.event_time)||0)-(Date.parse(a.event_time)||0));
  }
  const current=events[0];
  return {status:current.status,last_event_at:current.event_time,delivered_at:[4,13].includes(current.code)?current.event_time:null,carrier_tracking_ref:ref||null,events:events.map(({code,...e})=>e)};
}
async function auth(){
  if(token&&Date.now()<expiry)return token;
  if(authPending)return authPending;
  authPending=(async()=>{
    const body=new URLSearchParams({client_id:process.env.ZAPPY_CLIENT_ID,client_secret:process.env.ZAPPY_CLIENT_SECRET,grant_type:'client_credentials'});
    const r=await fetch(base+'/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body,signal:AbortSignal.timeout(6000),redirect:'error'});
    const d=await r.json();
    if(!r.ok||d.isSuccess===false||!(d.accessToken||d.access_token))throw Error('authentication failed '+r.status);
    token=d.accessToken||d.access_token;expiry=Date.now()+Math.max(0,Number(d.expiresIn||86400)-60)*1000;
    return token;
  })();
  try{return await authPending;}finally{authPending=null;}
}
export async function liveZappyTracking(ship){
  const carrierTracking=String(ship?.tracking_number||'').trim();
  // Verified legacy mapping from the merchant's Zappy consignment record.
  const knownReferences={'00894210393008404377':'ZN05HD05580N'};
  let tracking=knownReferences[carrierTracking]||carrierTracking;
  // Prefer an explicit Zappy consignment reference in the stored tracking URL.
  try{
    const u=new URL(ship.tracking_url||'');
    if(!knownReferences[carrierTracking]&&(u.hostname==='zappy.nz'||u.hostname.endsWith('.zappy.nz'))){
      for(const key of ['consignmentRef','consignmentNumber','consignment','ref','trackingRef']){
        const v=u.searchParams.get(key);
        if(v&&/^[A-Za-z0-9-]{5,80}$/.test(v)){tracking=v;break;}
      }
    }
  }catch{}
  if(!/^[A-Za-z0-9-]{5,80}$/.test(tracking))return {state:'unavailable'};
  if(!process.env.ZAPPY_CLIENT_ID||!process.env.ZAPPY_CLIENT_SECRET)return {state:'not_configured'};
  const hit=cache.get(carrierTracking+'|'+tracking);
  if(hit&&Date.now()-hit.at<60000)return hit.value;
  const cacheKey=carrierTracking+'|'+tracking;
  if(pending.has(cacheKey))return pending.get(cacheKey);
  if(pending.size>=4||Date.now()<cooldown)return {state:'unavailable'};
  const job=(async()=>{
    try{
      const bearer=await auth();
      const now=Date.now(), slot=Math.max(now,nextRequest);nextRequest=slot+650;
      if(slot>now)await new Promise(r=>setTimeout(r,slot-now));
      const r=await fetch(base+'/api/2.0/tracking',{method:'POST',headers:{Authorization:'Bearer '+bearer,'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({consignmentRef:tracking}),signal:AbortSignal.timeout(8000),redirect:'error'});
      const d=await r.json();
      if(r.status===401||Number(d.statusCode)===401){token='';expiry=0;throw Error('tracking authorization failed');}
      if(r.status===429||Number(d.statusCode)===429){cooldown=Date.now()+60000;throw Error('tracking rate limited');}
      const returnedRef=String(d.data?.carrierTrackingRef||'').trim();
      const normalizeRef=v=>String(v||'').toUpperCase().replace(/[^A-Z0-9]/g,'');
      const referenceMatches=!!returnedRef&&normalizeRef(returnedRef)===normalizeRef(carrierTracking);
      const parcel=r.ok&&referenceMatches?parseZappy(d,tracking):null;
      console.log('Zappy parse diagnostics:',JSON.stringify({referenceMatches,validEvents:parcel?.events?.length||0,statusCodes:Array.isArray(d.data?.trackingInfos)?d.data.trackingInfos.map(e=>Number(e.status)).filter(Number.isFinite):[],recognizedDates:Array.isArray(d.data?.trackingInfos)?d.data.trackingInfos.filter(e=>parseZappyTime(e.statusTime)).length:0}));
      console.log('Zappy response summary:',JSON.stringify({http:r.status,success:d.isSuccess===true,code:Number(d.statusCode)||null,events:Array.isArray(d.data?.trackingInfos)?d.data.trackingInfos.length:null,carrierReferencePresent:!!d.data?.carrierTrackingRef}));
      const value=parcel?{state:'live',parcel,checked_at:new Date().toISOString()}:{state:'no_scans'};
      if(cache.size>=500)cache.delete(cache.keys().next().value);
      cache.set(cacheKey,{at:Date.now(),value});
      console.log('Zappy tracking lookup:',value.state);
      return value;
    }catch(e){console.warn('Zappy tracking lookup failed:',e.message);return {state:'unavailable'};}
  })();
  pending.set(cacheKey,job);
  try{return await job;}finally{pending.delete(cacheKey);}
}
