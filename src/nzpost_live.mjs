// Public tracking page only. No API credentials or private endpoints.
import puppeteer from 'puppeteer-core';
import chromium from '@sparticuz/chromium';
const cache=new Map(), pending=new Map();
let active=false;
export function isNzPost(carrier){
  return /nzpost|courierpost|newzealandpost/.test(String(carrier||'').toLowerCase().replace(/[^a-z0-9]/g,''));
}
export function classifyScan(value){
  const s=String(value||'').trim();
  if(/^(collected from sender|collected from the sender|picked up|collected by courier)$/i.test(s))return 'Collected from sender';
  if(/^(delivered|successfully delivered|delivery complete)$/i.test(s))return 'Delivered';
  if(/^(out for delivery|with courier for delivery)$/i.test(s))return 'Out for delivery';
  if(/^(in transit|at depot|processed at depot|arrived at depot|departed depot|processing at depot|on its way)$/i.test(s))return s;
  if(/^(delivery attempted|unable to deliver|delivery exception|delivery unsuccessful)$/i.test(s))return s;
  if(/^(tracking number allocated to parcel|tracking number allocated|label created|courier booked for pickup|courier booked for pick up|awaiting collection)$/i.test(s))return 'Courier booked for pickup';
  return null;
}
function parseDate(value){
  const m=String(value||'').match(/(\d{1,2}):(\d{2})\s*(am|pm),?\s+(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})(?:,\s*(.+))?/i);
  if(!m)return null;
  const months=['january','february','march','april','may','june','july','august','september','october','november','december'];
  const month=months.indexOf(m[5].toLowerCase());
  if(month<0)return null;
  const hour=Number(m[1])%12+(m[3].toLowerCase()==='pm'?12:0);
  const local=Date.UTC(Number(m[6]),month,Number(m[4]),hour,Number(m[2]));
  const fmt=new Intl.DateTimeFormat('en-NZ',{timeZone:'Pacific/Auckland',timeZoneName:'longOffset'});
  let d=new Date(local);
  for(let i=0;i<2;i++){
    const offset=fmt.formatToParts(d).find(p=>p.type==='timeZoneName')?.value||'';
    const z=offset.match(/GMT([+-])(\d\d):(\d\d)/);
    if(!z)return null;
    d=new Date(local-(z[1]==='+'?1:-1)*(Number(z[2])*60+Number(z[3]))*60000);
  }
  return {event_time:d.toISOString(),location:m[7]?.trim()||null};
}
export function parseTrackingText(text,tracking){
  const lines=String(text||'').split(/\n/).map(s=>s.trim()).filter(Boolean);
  const index=lines.findIndex(s=>s===tracking);
  if(index<0)return null;
  const events=[];
  let estimated_delivery=null;
  for(let i=index+1;i<Math.min(lines.length,index+100);i++){
    if(/^\d{15,}$/.test(lines[i])&&lines[i]!==tracking)break;
    const eta=lines[i].match(/^Estimated delivery\s+(\d{1,2}\/\d{1,2}\/\d{4})$/i);
    if(eta)estimated_delivery=eta[1];
    const status=classifyScan(lines[i]);
    if(!status)continue;
    const date=parseDate(lines[i+1]);
    if(!date)continue;
    const description=lines[i+2]||'';
    events.push({status,...date,description:/^(your parcel|the parcel|we have|we couldn't|we could not|this parcel)/i.test(description)?description:null});
  }
  events.sort((a,b)=>Date.parse(b.event_time)-Date.parse(a.event_time));
  if(!events.length)return null;
  return {status:events[0].status,last_event_at:events[0].event_time,delivered_at:events[0].status==='Delivered'?events[0].event_time:null,estimated_delivery,events};
}
export async function liveNzPostTracking(ship){
  if(!isNzPost(ship?.carrier))return {state:'not_applicable'};
  const tracking=String(ship.tracking_number||'').trim();
  if(!/^[A-Za-z0-9]{8,40}$/.test(tracking))return {state:'unavailable'};
  const hit=cache.get(tracking);
  if(hit&&Date.now()-hit.at<120000)return hit.value;
  if(pending.has(tracking))return pending.get(tracking);
  if(active)return {state:'unavailable'};
  active=true;
  const job=(async()=>{
    let browser;
    try{
      browser=await puppeteer.launch({args:chromium.args,executablePath:await chromium.executablePath(),headless:true,timeout:12000});
      const page=await browser.newPage();
      await page.setRequestInterception(true);
      page.on('request',req=>{
        if(['image','font','media'].includes(req.resourceType()))req.abort().catch(()=>{});
        else req.continue().catch(()=>{});
      });
      await page.goto('https://www.nzpost.co.nz/tools/tracking?trackid='+encodeURIComponent(tracking),{waitUntil:'domcontentloaded',timeout:12000});
      const u=new URL(page.url());
      if(u.hostname!=='www.nzpost.co.nz'&&u.hostname!=='nzpost.co.nz')return {state:'unavailable'};
      let parcel=null;
      for(let i=0;i<10;i++){
        const body=await page.evaluate(()=>document.body?.innerText||'');
        parcel=parseTrackingText(body,tracking);
        if(parcel)break;
        await new Promise(r=>setTimeout(r,650));
      }
      const value=parcel?{state:'live',parcel,checked_at:new Date().toISOString()}:{state:'unavailable'};
      if(cache.size>=500)cache.delete(cache.keys().next().value);
      cache.set(tracking,{at:Date.now(),value});
      return value;
    }catch(e){
      console.warn('NZ Post public tracking lookup unavailable:',e.name||'Error');
      return {state:'unavailable'};
    }finally{if(browser)await browser.close().catch(()=>{});}
  })();
  pending.set(tracking,job);
  try{return await job;}finally{pending.delete(tracking);active=false;}
}
