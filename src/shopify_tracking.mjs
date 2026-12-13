import {gql,getStoredAccessToken} from './shopify.mjs';
import {q} from './db.mjs';
const statusMap={ATTEMPTED_DELIVERY:'Delivery attempted',CANCELED:'Cancelled',CARRIER_PICKED_UP:'Picked up',PICKED_UP:'Picked up',CONFIRMED:'Courier booked for pickup',DELAYED:'Delayed',DELIVERED:'Delivered',FAILURE:'Delivery issue',IN_TRANSIT:'In transit',LABEL_PRINTED:'Courier booked for pickup',LABEL_PURCHASED:'Courier booked for pickup',LABEL_VOIDED:'Label voided',NOT_DELIVERED:'Not delivered',OUT_FOR_DELIVERY:'Out for delivery',READY_FOR_PICKUP:'Ready for pickup',SUBMITTED:'Courier booked for pickup'};
const norm=v=>String(v||'').toUpperCase().replace(/[^A-Z0-9]/g,'');
const cache=new Map(), pending=new Map();
export function parseShopifyShipment(order,tracking){
  const ref=norm(tracking);
  if(!ref)return null;
  const matches=(order?.fulfillments||[]).filter(f=>(f.trackingInfo||[]).some(t=>norm(t.number)===ref)&&f.status!=='CANCELLED'&&f.displayStatus!=='CANCELED');
  if(matches.length!==1)return null;
  const f=matches[0];
  const info=f.trackingInfo.find(t=>norm(t.number)===ref);
  const events=(f.events?.nodes||[]).flatMap(e=>{
    const status=statusMap[e.status];
    const date=Date.parse(e.happenedAt);
    if(!status||!Number.isFinite(date))return [];
    return [{status,event_time:new Date(date).toISOString(),description:null,location:[e.city,e.province,e.country].filter(Boolean).join(', ')||null,estimated_delivery:e.estimatedDeliveryAt||null}];
  }).sort((a,b)=>Date.parse(b.event_time)-Date.parse(a.event_time));
  const status=statusMap[f.displayStatus]||events[0]?.status;
  if(!status)return null;
  const current=events.find(e=>e.status===status);
  return {carrier:info.company||null,tracking_number:info.number,tracking_url:info.url||null,status,events,last_event_at:current?.event_time||null,delivered_at:status==='Delivered'?current?.event_time||null:null,estimated_delivery:events.find(e=>e.estimated_delivery)?.estimated_delivery||null};
}
export async function liveShopifyShipment(orderId,tracking,shipmentId){
  if(!/^gid:\/\/shopify\/Order\/\d+$/.test(String(orderId||''))||!norm(tracking))return null;
  const key=orderId+'|'+norm(tracking);
  const hit=cache.get(key);
  if(hit&&Date.now()-hit.at<60000)return hit.value;
  if(pending.has(key))return pending.get(key);
  if(pending.size>=10)return null;
  const job=(async()=>{
    try{
      const data=await gql('query TrackingPrimary($id:ID!){order(id:$id){id fulfillments(first:50){status displayStatus trackingInfo(first:50){company number url} events(first:50,reverse:true){nodes{status happenedAt city province country estimatedDeliveryAt}}}}}',{id:orderId});
      let value=data?.order?.id===orderId?parseShopifyShipment(data.order,tracking):null;
      if(!value&&shipmentId){
        const refs=(await q("SELECT DISTINCT raw->>'fulfillment_id' AS ref FROM shipment_events WHERE shipment_id=$1 AND raw->>'source'='shopify' AND raw->>'fulfillment_id' IS NOT NULL",[shipmentId])).rows;
        if(refs.length===1&&/^gid:\/\/shopify\/Fulfillment\/\d+$/.test(refs[0].ref)){
          const result=await gql('query TrackingFulfillment($id:ID!){node(id:$id){... on Fulfillment{id order{id} status displayStatus trackingInfo{company number url} events(first:50){nodes{status happenedAt city province country estimatedDeliveryAt}}}}}',{id:refs[0].ref});
          const f=result?.node;
          if(f?.id===refs[0].ref&&f.order?.id===orderId)value=parseShopifyShipment({fulfillments:[f]},tracking);
          console.log('Shopify direct fulfillment lookup:',JSON.stringify({matched:!!value,nodePresent:!!f,idMatch:f?.id===refs[0].ref,orderMatch:f?.order?.id===orderId,trackingMatch:(f?.trackingInfo||[]).some(t=>norm(t.number)===norm(tracking)),displayStatus:f?.displayStatus||null,eventCount:f?.events?.nodes?.length||0}));
          if(!value){
            const oid=orderId.split('/').pop(), fid=refs[0].ref.split('/').pop();
            const base='https://'+process.env.SHOPIFY_STORE+'/admin/api/'+(process.env.SHOPIFY_API_VERSION||'2026-10')+'/orders/'+oid+'/fulfillments/'+fid;
            const headers={'X-Shopify-Access-Token':await getStoredAccessToken(),Accept:'application/json'};
            const response=await fetch(base+'.json',{headers,signal:AbortSignal.timeout(2500),redirect:'error'});
            if(response.ok){
              const rf=(await response.json()).fulfillment;
              const nums=rf?.tracking_numbers||[rf?.tracking_number];
              const index=nums.findIndex(n=>norm(n)===norm(tracking));
              if(String(rf?.id)===fid&&String(rf?.order_id)===oid&&index>=0&&String(rf.status).toLowerCase()!=='cancelled'){
                const eventResponse=await fetch(base+'/events.json',{headers,signal:AbortSignal.timeout(2500),redirect:'error'}).catch(()=>null);
                const rawEvents=eventResponse?.ok?(await eventResponse.json()).fulfillment_events||[]:[];
                const events=rawEvents.filter(e=>String(e.fulfillment_id)===fid&&String(e.order_id)===oid).map(e=>({status:String(e.status||'').toUpperCase(),happenedAt:e.happened_at,city:e.city,province:e.province,country:e.country}));
                value=parseShopifyShipment({fulfillments:[{status:String(rf.status).toUpperCase(),displayStatus:String(rf.shipment_status||'').toUpperCase(),trackingInfo:[{number:nums[index],company:rf.tracking_company,url:rf.tracking_urls?.[index]||rf.tracking_url}],events:{nodes:events}}]},tracking);
              }
            }
            console.log('Shopify REST fulfillment lookup:',JSON.stringify({http:response.status,matched:!!value}));
          }
        }
      }
      if(cache.size>=500)cache.delete(cache.keys().next().value);
      if(value)cache.set(key,{at:Date.now(),value});
      console.log('Shopify tracking primary:',value?'matched':'no confirmed shipment status');
      return value;
    }catch(e){console.warn('Shopify tracking primary failed:',e.name||'Error');return null;}
  })();
  pending.set(key,job);
  try{return await job;}finally{pending.delete(key);}
}
