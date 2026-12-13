import {randomUUID} from 'node:crypto';
import {q} from './db.mjs';

export async function pruneStaffInbox(){
  await q(`UPDATE whatsapp_staff_inbox SET draft=NULL,token=NULL,choices=NULL
    WHERE draft IS NOT NULL AND processed_at<NOW()-INTERVAL '10 minutes'`);
  await q("DELETE FROM whatsapp_staff_inbox WHERE processed_at<NOW()-INTERVAL '8 days'");
}

async function active(staff,context,ref){
  return (await q(`SELECT s.id,s.reference FROM chat_sessions s
    WHERE s.closed_at IS NULL AND s.needs_human
      AND ($2::text IS NULL OR s.reference=$2)
      AND EXISTS (SELECT 1 FROM whatsapp_staff_bridges b WHERE b.staff_phone=$1
        AND b.session_id=s.id AND ($3::text IS NULL OR b.outbound_message_id=$3))
    ORDER BY s.last_activity_at DESC LIMIT 11`,[staff,ref,context])).rows;
}

async function remember(m,token=null,draft=null,choices=null){
  const result=await q(`INSERT INTO whatsapp_staff_inbox(message_id,staff_phone,received_at,token,draft,choices)
    VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING message_id`,
    [m.messageId,m.from,m.timestamp,token,draft,choices]);
  return !!result.rows.length;
}

// Claim the event, consume the optional one-time choice and post in a single transaction.
// No fallback to a different session if a chat closes between selection and submission.
async function post(m,id,body,token=null,automatic=false){
  const result=await q(`WITH target AS (
      SELECT id FROM chat_sessions s WHERE id=$1 AND needs_human AND closed_at IS NULL
        AND EXISTS(SELECT 1 FROM whatsapp_staff_bridges WHERE session_id=s.id AND staff_phone=$2
          AND (NOT $8::boolean OR created_at < $4::timestamptz + INTERVAL '1 second'))
        AND (NOT $8::boolean OR NOT EXISTS (
          SELECT 1 FROM chat_sessions other WHERE other.id<>s.id
            AND other.needs_human AND other.closed_at IS NULL
            AND EXISTS (SELECT 1 FROM whatsapp_staff_bridges b WHERE b.session_id=other.id AND b.staff_phone=$2)
        ))
      FOR UPDATE
    ), claim AS (
      INSERT INTO whatsapp_staff_inbox(message_id,staff_phone,received_at)
      SELECT $3,$2,$4 FROM target ON CONFLICT DO NOTHING RETURNING message_id
    ), consumed AS (
      UPDATE whatsapp_staff_inbox SET token=NULL,draft=NULL,choices=NULL
      WHERE token=$5 AND staff_phone=$2 AND $1=ANY(choices)
        AND processed_at>NOW()-INTERVAL '10 minutes' AND EXISTS(SELECT 1 FROM claim)
      RETURNING message_id
    ), posted AS (
      INSERT INTO chat_messages(session_id,sender,message,created_at)
      SELECT $1,$6,$7,$4 FROM claim WHERE $5::text IS NULL OR EXISTS(SELECT 1 FROM consumed)
      RETURNING session_id
    ), touched AS (
      UPDATE whatsapp_staff_bridges SET last_staff_reply_at=NOW()
      WHERE staff_phone=$2 AND session_id IN (SELECT session_id FROM posted)
    )
    UPDATE chat_sessions SET last_activity_at=NOW(),needs_human=($6<>'SYSTEM'),ai_draft=NULL
    WHERE id IN (SELECT session_id FROM posted) RETURNING reference`,
    [id,m.from,m.messageId,m.timestamp,token,/^(close|close chat|end chat)$/i.test(body)?'SYSTEM':'HOTEND',
      /^(close|close chat|end chat)$/i.test(body)?'Human support has ended. Hotend AI is available if you need anything else.':body,automatic]);
  return result.rows[0]?.reference;
}

export async function routeStaff(m,{tell,buttons,show}){
  if(!m.messageId||Date.now()-Date.parse(m.timestamp)>86400000||Date.parse(m.timestamp)>Date.now()+60000)return 'stale';
  if((await q('SELECT 1 FROM whatsapp_staff_inbox WHERE message_id=$1',[m.messageId])).rows.length)return 'duplicate';
  async function notice(message){
    if(await remember(m))await tell(message);
    return 'unmapped';
  }
  if(m.buttonId){
    const match=/^send:([a-f0-9-]{36}):(\d{1,18})$/.exec(m.buttonId);
    if(!match)return notice('No website reply sent. Use Reply on a Hotend alert.');
    const [,token,id]=match;
    const draft=(await q(`SELECT draft FROM whatsapp_staff_inbox WHERE staff_phone=$1 AND token=$2
      AND $3=ANY(choices) AND processed_at>NOW()-INTERVAL '10 minutes'`,[m.from,token,id])).rows[0]?.draft;
    if(!draft)return notice('This choice has expired or was already used. Check Chats before sending again.');
    const ref=await post(m,id,draft,token);
    if(!ref){await tell('No new reply sent. Check the chat in Hotend Hub.');return 'unmapped';}
    await tell('Updated '+ref+'.');
    return 'bridged';
  }
  if(m.type!=='text')return notice('No website reply sent. Only text replies are supported.');
  if(/^chats$/i.test(m.text)){
    if(!await remember(m))return 'duplicate';
    const rows=(await q(`SELECT s.id FROM chat_sessions s WHERE s.needs_human AND s.closed_at IS NULL
      AND (EXISTS(SELECT 1 FROM whatsapp_staff_bridges b WHERE b.session_id=s.id AND b.staff_phone=$1)
        OR (s.whatsapp_notify_error IS NOT NULL AND NOT EXISTS(SELECT 1 FROM whatsapp_staff_bridges b WHERE b.session_id=s.id)))
      ORDER BY s.last_activity_at DESC LIMIT 4`,[m.from])).rows;
    if(!rows.length)await tell('No active Hotend handovers.');
    for(const row of rows.slice(0,3)){
      const result=await show(row.id);
      if(!result.ok)await tell('Could not load a handover. Check Hotend Hub → Chats.');
    }
    if(rows.length>3)await tell('More conversations are available in Hotend Hub → Chats.');
    return 'command';
  }
  const refs=[...new Set(m.text.toUpperCase().match(/\bCHAT-[A-Z0-9]+\b/g)||[])];
  if(refs.length>1)return notice('No reply sent. Use one chat reference at a time.');
  let rows=await active(m.from,m.contextId||null,refs[0]||null);
  if(!rows.length)return notice('No reply sent. Send CHATS for active handovers or open Hotend Hub → Chats.');
  const body=m.text.replace(/^CHAT-[A-Z0-9]+\b[\s:,-]*/i,'').trim();
  if(!body)return notice('No reply sent. Include your reply after the chat reference.');
  if(rows.length===1){
    if(m.contextId&&(await q("SELECT 1 FROM whatsapp_staff_bridges WHERE outbound_message_id=$1 AND alert_kind='template'",[m.contextId])).rows.length){
      return notice('No reply sent. Send CHATS and reply to the conversation you want to answer.');
    }
    // Only infer a destination for plain messages. Recheck uniqueness at write time.
    const automatic=!m.contextId&&!refs.length;
    const ref=await post(m,rows[0].id,body,null,automatic);
    if(ref)return 'bridged';
    if(!automatic)return notice('This chat is no longer active. Send CHATS to refresh.');
    const original=rows[0].id;
    rows=await active(m.from,null,null);
    // Never silently switch to a different customer after a concurrent close.
    if(rows.length<2||!rows.some(row=>row.id===original)){
      return notice('No reply sent. The active chat changed. Send CHATS to refresh.');
    }
  }
  if(rows.length>10)return notice('More than 10 chats are open. Use Reply on the correct alert or start your message with the chat reference.');
  const token=randomUUID();
  if(!await remember(m,token,body,rows.map(row=>row.id)))return 'duplicate';
  const preview=Array.from(body);
  const prompt=(/^(close|close chat|end chat)$/i.test(body)?'End human support for which chat?':'Send this reply?')+
    '\n“'+preview.slice(0,300).join('')+(preview.length>300?'…':'')+'”\nChoose a chat within 10 minutes. Nothing has been sent yet. Send CHATS to see conversations.';
  const result=await buttons(prompt,rows.map(row=>({type:'reply',reply:{id:'send:'+token+':'+row.id,title:row.reference}})));
  if(!result.ok){
    await tell('No reply sent. Use Reply on the original alert or open Hotend Hub → Chats.');
    return 'unmapped';
  }
  return 'pending';
}
