import {createHmac,timingSafeEqual} from 'node:crypto';
import {routeStaff} from './wa_replies.mjs';
import {manageTemplate} from './wa_template.mjs';
import {q} from './db.mjs';

export function whatsappReady(){
  return !!(process.env.WHATSAPP_ACCESS_TOKEN&&process.env.WHATSAPP_PHONE_NUMBER_ID&&process.env.WHATSAPP_VERIFY_TOKEN);
}

export function verifyWhatsAppWebhook(url){
  const mode=String(url.searchParams.get('hub.mode')||'');
  const token=String(url.searchParams.get('hub.verify_token')||'');
  const challenge=String(url.searchParams.get('hub.challenge')||'');
  if(mode==='subscribe'&&token&&token===process.env.WHATSAPP_VERIFY_TOKEN)return {ok:true,challenge};
  return {ok:false};
}

function digits(v){return String(v||'').replace(/\D/g,'');}

function inboundMessages(body){
  const out=[];
  for(const entry of body?.entry||[]){
    for(const change of entry?.changes||[]){
      const value=change?.value||{};
      if(String(value.metadata?.phone_number_id||'')!==process.env.WHATSAPP_PHONE_NUMBER_ID)continue;
      for(const m of value.messages||[]){
        if(!Number.isFinite(Number(m.timestamp))||Number(m.timestamp)<=0||Number(m.timestamp)>1e11)continue;
        let text='';
        if(m.type==='text')text=m.text?.body||'';
        else if(m.type==='button')text=m.button?.text||'';
        else if(m.type==='interactive')text=m.interactive?.button_reply?.title||m.interactive?.list_reply?.title||'';
        else text=`[${m.type||'message'} received]`;
        out.push({
          from:digits(m.from),type:m.type,buttonId:m.interactive?.button_reply?.id||m.interactive?.list_reply?.id,
          businessId:String(entry.id||''),
          messageId:String(m.id||''),
          contextId:String(m.context?.id||''),
          timestamp:m.timestamp?new Date(Number(m.timestamp)*1000).toISOString():new Date().toISOString(),
          text:String(text||'').trim()
        });
      }
    }
  }
  return out.filter(x=>x.from&&x.text);
}

async function graphSend(payload){
  if(!whatsappReady())return {ok:false,skipped:'whatsapp_credentials_missing'};
  const graphStartedAt=Date.now();
  let r,raw;
  try{
  r=await fetch(`https://graph.facebook.com/v26.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`,{
    method:'POST',signal:AbortSignal.timeout(8000),
    headers:{
      'Authorization':'Bearer '+process.env.WHATSAPP_ACCESS_TOKEN,
      'Content-Type':'application/json'
    },
    body:JSON.stringify(payload)
  });
  raw=await r.text();
  }catch{return {ok:false,error:'WhatsApp connection failed'};}
  console.log('WhatsApp Graph timing',{ms:Date.now()-graphStartedAt,status:r.status});

  let data={}; try{data=JSON.parse(raw)}catch{}
  if(!r.ok||!data.messages?.[0]?.id)return {ok:false,error:'WhatsApp error '+(Number(data.error?.code)||r.status)};
  return {ok:true,id:data.messages[0].id};
}

export async function sendWhatsAppMessage(to,text){
  const recipient=digits(to);
  if(!recipient)return {ok:false,skipped:'recipient_missing'};
  return graphSend({
    messaging_product:'whatsapp',
    recipient_type:'individual',
    to:recipient,
    type:'text',
    text:{preview_url:false,body:String(text||'').slice(0,4000)}
  });
}

async function failed(id,error){
  console.error('WhatsApp handover failed',{sessionId:id,error});
  const result=await q(`UPDATE chat_sessions SET whatsapp_notify_error=$2,whatsapp_notified_at=NULL
    WHERE id=$1 RETURNING reference,closed_at,needs_human`,[id,error]);
  const session=result.rows[0];
  if(!session?.needs_human||session.closed_at)return;
  // An operator must opt in. Never email customers or include the transcript.
  const backup=await q(`UPDATE chat_sessions SET whatsapp_backup_at=NOW() WHERE id=$1
    AND (whatsapp_backup_at IS NULL OR whatsapp_backup_at<NOW()-INTERVAL '30 minutes')
    AND EXISTS(SELECT 1 FROM chat_settings WHERE id=1 AND whatsapp_backup_email) RETURNING id`,[id]);
  if(!backup.rows.length)return;
  try{
    const {sendEmail}=await import('./email.mjs');
    const sent=await sendEmail({emailType:'STAFF_CHAT_ALERT',
      to:process.env.SIGNUP_NOTIFY_EMAIL||process.env.EMAIL_REPLY_TO||'info@hotend.co.nz',
      subject:'Hotend website chat needs attention',
      html:'<p>WhatsApp could not deliver a staff alert. Open Hotend Hub → Chats to reply to chat #'+Number(id)+'.</p>'});
    if(!sent.ok)console.error('Staff backup email failed',{sessionId:id});
  }catch{console.error('Staff backup email failed',{sessionId:id});}
}

async function handover(sessionId,mode='alert'){
  const settings=(await q('SELECT * FROM chat_settings WHERE id=1')).rows[0]||{};
  const staff=digits(settings.whatsapp_staff_phone||settings.whatsapp_phone||process.env.WHATSAPP_STAFF_PHONE);
  if(!settings.whatsapp_enabled||!staff||!whatsappReady()){
    if(settings.whatsapp_enabled)await failed(sessionId,'Check staff number and WhatsApp credentials.');
    return {ok:false,skipped:'staff_whatsapp_unavailable'};
  }
  const session=(await q(`SELECT s.id,s.reference,c.first_name,c.last_name,c.email
    FROM chat_sessions s
    LEFT JOIN customers c ON c.id=s.customer_id
    WHERE s.id=$1 AND s.closed_at IS NULL AND s.needs_human LIMIT 1`,[Number(sessionId)])).rows[0];
  if(!session)return {ok:false,skipped:'chat_not_found'};

  const inWindow=mode==='view'||(await q(`SELECT 1 FROM whatsapp_staff_inbox
    WHERE staff_phone=$1 AND received_at>NOW()-INTERVAL '23 hours 55 minutes' LIMIT 1`,[staff])).rows.length>0;
  let name=String(settings.whatsapp_template_name||'').trim();
  let language=settings.whatsapp_template_language||'en';
  if(!inWindow&&!name&&settings.whatsapp_template_status==='PENDING'){
    try{
      if(await manageTemplate(settings.whatsapp_business_id)==='APPROVED'){
        const {alertName}=await import('./wa_template.mjs');
        name=alertName;language='en_US';
      }
    }catch{console.warn('WhatsApp approval check unavailable');}
  }
  async function record(sent,kind){
    if(!sent.ok){
      if(kind==='text'&&name&&sent.error==='WhatsApp error 131047')return handover(session.id,'retry');
      await failed(session.id,sent.error||'WhatsApp send failed');
      return sent;
    }
    await q(`INSERT INTO whatsapp_staff_bridges(session_id,outbound_message_id,staff_phone,alert_kind)
       VALUES($1,$2,$3,$4)`,[session.id,sent.id,staff,kind]);
    await q(`UPDATE chat_sessions SET whatsapp_notified_at=NULL,whatsapp_notify_error=NULL WHERE id=$1`,[session.id]);
    // A delivery receipt can beat the API response.
    await q('UPDATE whatsapp_delivery_events SET session_id=$1 WHERE message_id=$2 AND session_id IS NULL',[session.id,sent.id]);
    await reconcile(sent.id);
    return sent;
  }
  if(mode==='retry'&&!name)return {ok:false,skipped:'no_template'};
  if((!inWindow||mode==='retry')&&name){
    if(mode==='followup'&&(await q(`SELECT 1 FROM whatsapp_staff_bridges WHERE session_id=$1
      AND staff_phone=$2 AND alert_kind='template' AND created_at>NOW()-INTERVAL '30 minutes'
      AND NOT EXISTS(SELECT 1 FROM whatsapp_delivery_events WHERE message_id=outbound_message_id AND status='failed')`,[session.id,staff])).rows.length){
      return {ok:true,waitingForStaff:true};
    }
    const sent=await record(await graphSend({messaging_product:'whatsapp',to:staff,type:'template',
      template:{name,language:{code:language}}}),'template');
    return {...sent,viaTemplate:true};
  }
  // With no template, allow a text attempt for existing windows that predate this release.
  const rows=(await q(`SELECT sender,message FROM chat_messages WHERE session_id=$1
    AND ($2::boolean OR sender='CUSTOMER') ORDER BY id DESC LIMIT $3`,
    [session.id,mode!=='followup',mode==='followup'?1:2147483647])).rows.reverse();
  const intro=['Hotend • '+session.reference,'Use Reply on this message to answer. Send CHATS to refresh.',
    'Customer: '+(session.first_name||'Customer')];
  if(mode!=='followup')intro.push('Email: '+(session.email||'No email'));
  const chars=Array.from(rows.map(row=>'['+row.sender+'] '+row.message).join('\n\n')||'(No messages)');
  let sent;
  for(let i=0;i<chars.length;i+=1700){
    const header=i===0?intro.join('\n').slice(0,480):'Hotend • '+session.reference+' (continued)';
    sent=await record(await sendWhatsAppMessage(staff,header+'\n\n'+chars.slice(i,i+1700).join('')),'text');
    if(!sent.ok||sent.viaTemplate)break;
  }
  return sent;
}

export const sendStaffEscalation=id=>handover(id);
export const sendStaffChatMessage=id=>handover(id,'followup');

async function reconcile(messageId){
  const latest=(await q(`SELECT b.session_id,b.alert_kind,e.status,e.error_code FROM whatsapp_staff_bridges b
    JOIN whatsapp_delivery_events e ON e.message_id=b.outbound_message_id
    WHERE b.outbound_message_id=$1 AND NOT EXISTS (
      SELECT 1 FROM whatsapp_staff_bridges newer WHERE newer.session_id=b.session_id AND newer.id>b.id)
    ORDER BY CASE e.status WHEN 'read' THEN 1 WHEN 'delivered' THEN 2 WHEN 'failed' THEN 3 ELSE 4 END LIMIT 1`,[messageId])).rows[0];
  if(!latest)return;
  if(latest.status==='failed'){
    if(latest.alert_kind==='text'&&latest.error_code==='131047'){
      const claimed=await q(`UPDATE whatsapp_staff_bridges SET alert_kind='retried'
        WHERE outbound_message_id=$1 AND alert_kind='text' AND EXISTS (
          SELECT 1 FROM chat_settings WHERE id=1 AND COALESCE(whatsapp_template_name,'')<>'')
        RETURNING session_id`,[messageId]);
      if(claimed.rows.length){
        const result=await handover(latest.session_id,'retry');
        if(result.ok)return;
      }
    }
    if(latest.alert_kind==='retried')return;
    const reason=latest.error_code==='131047'?'131047 • WhatsApp window closed. Send CHATS from the staff phone or configure an approved template.':'WhatsApp delivery failed '+(latest.error_code||'');
    await failed(latest.session_id,reason);
  }else if(['delivered','read'].includes(latest.status)){
    await q(`UPDATE chat_sessions SET whatsapp_notified_at=COALESCE(whatsapp_notified_at,NOW()),whatsapp_notify_error=NULL WHERE id=$1`,[latest.session_id]);
  }
}

export function validWhatsAppSignature(raw,signature){
  const secret=process.env.WHATSAPP_APP_SECRET;
  if(!secret)return true;
  const expected=Buffer.from('sha256='+createHmac('sha256',secret).update(raw).digest('hex'));
  const actual=Buffer.from(String(signature||''));
  return expected.length===actual.length&&timingSafeEqual(expected,actual);
}

export async function processWhatsAppWebhook(rawBody){
  let body={};
  try{body=JSON.parse(rawBody.toString('utf8')||'{}')}
  catch{return {ok:false,error:'INVALID_JSON'};}

  // Meta delivery receipts are status events, not inbound chat messages.
  let statusesSeen=0, statusesMatched=0, statusesFailed=0;
  for(const entry of body?.entry||[]){
    for(const change of entry?.changes||[]){
      if(String(change?.value?.metadata?.phone_number_id||'')!==process.env.WHATSAPP_PHONE_NUMBER_ID)continue;
      for(const status of change?.value?.statuses||[]){
        const messageId=String(status?.id||'').trim();
        const state=String(status?.status||'').trim().toLowerCase();
        if(!messageId||!['sent','delivered','read','failed'].includes(state))continue;
        statusesSeen++;
        const issue=Array.isArray(status.errors)?status.errors[0]:null;
        const code=issue?.code==null?null:String(issue.code).slice(0,80);
        const detail=issue?String(issue.title||issue.message||'WhatsApp delivery failed').slice(0,500):null;
        const at=Number(status.timestamp);
        const statusAt=Number.isFinite(at)&&at>0?new Date(at*1000).toISOString():null;
        const saved=await q(`INSERT INTO whatsapp_delivery_events(message_id,session_id,status,status_at,error_code,error_message)
          VALUES($1,(SELECT session_id FROM whatsapp_staff_bridges WHERE outbound_message_id=$1 ORDER BY id DESC LIMIT 1),$2,$3,$4,$5)
          ON CONFLICT(message_id,status) DO UPDATE SET status_at=COALESCE(EXCLUDED.status_at,whatsapp_delivery_events.status_at),
            session_id=COALESCE(EXCLUDED.session_id,whatsapp_delivery_events.session_id),
            error_code=EXCLUDED.error_code,error_message=EXCLUDED.error_message
          RETURNING session_id`,[messageId,state,statusAt,code,detail]);
        if(saved.rows[0]?.session_id)statusesMatched++;
        if(state==='failed')statusesFailed++;
        if(saved.rows[0]?.session_id){
          await reconcile(messageId);
          if(/^\d{5,30}$/.test(entry.id||''))await q('UPDATE chat_settings SET whatsapp_business_id=$1 WHERE id=1 AND whatsapp_business_id IS NULL',[entry.id]);
        }
      }
    }
  }
  if(statusesSeen)console.log('WhatsApp delivery statuses',{seen:statusesSeen,matched:statusesMatched,failed:statusesFailed});

  const messages=inboundMessages(body);
  if(!messages.length)return {ok:true,stored:0};
  const settings=(await q('SELECT * FROM chat_settings WHERE id=1')).rows[0]||{};
  const staff=digits(settings.whatsapp_staff_phone||settings.whatsapp_phone||process.env.WHATSAPP_STAFF_PHONE);
  const counts={bridged:0,unmapped:0,pending:0,command:0,duplicate:0,senderMismatch:0,stale:0};
  for(const m of messages){
    if(!settings.whatsapp_enabled||!staff||m.from!==staff||!/^\d{5,30}$/.test(m.businessId)||
        (settings.whatsapp_business_id&&settings.whatsapp_business_id!==m.businessId)){
      counts.senderMismatch++;
      continue;
    }
    if(!settings.whatsapp_business_id&&/^\d{5,30}$/.test(m.businessId)){
      await q('UPDATE chat_settings SET whatsapp_business_id=$1 WHERE id=1 AND whatsapp_business_id IS NULL',[m.businessId]);
    }
    const outcome=await routeStaff(m,{
      tell:async text=>{
        const sent=await sendWhatsAppMessage(staff,text);
        if(!sent.ok)console.error('WhatsApp operator notice failed');
      },
      show:id=>handover(id,'view'),
      buttons:(body,buttons)=>graphSend({messaging_product:'whatsapp',to:staff,type:'interactive',
        interactive:buttons.length<=3
          ? {type:'button',body:{text:body},action:{buttons}}
          : {type:'list',body:{text:body},action:{button:'Choose chat',
              sections:[{title:'Open chats',rows:buttons.map(button=>button.reply)}]}}})
    });
    counts[outcome]++;
  }
  console.log('WhatsApp webhook',{messages:messages.length,...counts});
  return {ok:true,stored:counts.bridged,...counts};
}
