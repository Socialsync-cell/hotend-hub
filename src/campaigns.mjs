import crypto from 'node:crypto';
import sanitizeHtml from 'sanitize-html';
import {q} from './db.mjs';
import {sendEmail,wrapHotendEmail} from './email.mjs';

function esc(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}

export function cleanCampaignHtml(value){
  return sanitizeHtml(String(value||''),{
    allowedTags:['div','span','p','br','hr','h1','h2','h3','h4','h5','h6','strong','b','em','i','u','s','small','sup','sub','blockquote','ul','ol','li','a','img','table','thead','tbody','tfoot','tr','td','th','caption','center'],
    allowedAttributes:{'*':['style','align','valign','width','height','bgcolor','title','role'],a:['href','target','rel'],img:['src','alt'],table:['border','cellpadding','cellspacing'],td:['colspan','rowspan'],th:['colspan','rowspan']},
    allowedSchemes:['https','http','mailto','tel'],allowedSchemesByTag:{img:['https','http']},allowProtocolRelative:false,
    allowedStyles:{'*':Object.fromEntries(['color','background-color','font-family','font-size','font-weight','font-style','line-height','letter-spacing','text-align','text-decoration','text-transform','vertical-align','width','max-width','min-width','height','max-height','min-height','padding','padding-top','padding-bottom','padding-left','padding-right','margin','margin-top','margin-bottom','margin-left','margin-right','border','border-top','border-bottom','border-left','border-right','border-color','border-width','border-style','border-radius','border-collapse','border-spacing','display','white-space','word-break','table-layout','overflow-wrap'].map(k=>[k,[/^[a-z0-9#.,%() '"\-\s]+$/i]]))},
    nonTextTags:['script','style','textarea','option','noscript','iframe','object','template','svg','math']
  });
}

export function campaignHtml(c,customerId){
  const base=String(process.env.PUBLIC_BASE_URL||'https://hotend-hub.onrender.com').replace(/\/$/,'');
  const secret=process.env.APP_SECRET||process.env.SHOPIFY_CLIENT_SECRET||'';
  const token=secret?crypto.createHmac('sha256',secret).update(String(customerId)).digest('hex'):'';
  const unsub=token?`${base}/unsubscribe?customer=${encodeURIComponent(customerId)}&token=${token}`:'https://hotend.co.nz';
  if(c.content_format==='html'){
    const footer=`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#0b1425" style="width:100%;background-color:#0b1425;font-family:Arial,Helvetica,sans-serif"><tr><td align="center" style="padding:24px 18px;border-top:1px solid #26364b"><div style="font-size:12px;line-height:1.8;color:#b7c0d0">You're receiving this because you subscribed to Hotend marketing emails.<br><a href="${esc(unsub)}" style="color:#ff9220;text-decoration:underline">Unsubscribe</a></div></td></tr></table>`;
    return `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="x-apple-disable-message-reformatting"></head><body style="margin:0;padding:0;background-color:#f1f3f5"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f1f3f5" style="width:100%;background-color:#f1f3f5"><tr><td align="center" style="padding:0"><!--[if mso]><table role="presentation" width="700"><tr><td><![endif]--><table role="presentation" align="center" width="700" cellpadding="0" cellspacing="0" border="0" bgcolor="#0b1425" style="width:100%;max-width:700px;margin:0 auto;background-color:#0b1425;table-layout:fixed"><tr><td style="padding:0">${c.preheader?'<div style="display:none;max-height:0;overflow:hidden;mso-hide:all">'+esc(c.preheader)+'</div>':''}${cleanCampaignHtml(c.body_text)}${footer}</td></tr></table><!--[if mso]></td></tr></table><![endif]--></td></tr></table></body></html>`;
  }
  return wrapHotendEmail(`
    ${c.headline?'<div style="font-size:22px;font-weight:800;line-height:1.3;margin-bottom:9px">'+esc(c.headline)+'</div>':''}
    ${c.content_format==='html'?cleanCampaignHtml(c.body_text):c.body_text?'<div style="color:#657d7a;font-size:12px;line-height:1.65;white-space:pre-wrap">'+esc(c.body_text)+'</div>':''}
    ${c.cta_text&&c.cta_url?'<p style="margin:24px 0;text-align:center"><a href="'+esc(c.cta_url)+'" style="display:inline-block;background:#1c3a52;color:#ffffff;text-decoration:none;padding:12px 28px;border-radius:5px;font-size:10px;font-weight:700;letter-spacing:.5px">'+esc(c.cta_text)+'</a></p>':''}
    <div style="background:#f5f7f7;border:1px solid #d7dfdf;border-left:5px solid #3fc2c2;padding:12px 14px;margin-top:18px;color:#718581;font-size:9px;line-height:1.55">You're receiving this because you subscribed to Hotend marketing emails. <a href="${esc(unsub)}" style="color:#1c3a52">Unsubscribe</a>.</div>
  `,{fullWidth:c.content_format==='html'});
}

function campaignFields(data){
  const name=String(data.name||'').trim();
  const subject=String(data.subject||'').trim();
  if(!name||!subject||!String(data.body_text||'').trim())throw new Error('Campaign name, subject and message are required');
  if(data.cta_url&&!/^https?:\/\//i.test(data.cta_url))throw new Error('Button URL must use HTTP or HTTPS');
  const format=data.content_format==='html'?'html':'text';
  const body=format==='html'?cleanCampaignHtml(data.body_text):String(data.body_text||'').trim();
  if(!body.trim())throw new Error('Email content is empty after sanitization');
  return [name,subject,String(data.preheader||'').trim()||null,String(data.headline||'').trim()||null,body,String(data.cta_text||'').trim()||null,String(data.cta_url||'').trim()||null,String(data.image_url||'').trim()||null,format];
}

export async function createCampaign(data){
  const r=await q(`INSERT INTO marketing_campaigns(name,subject,preheader,headline,body_text,cta_text,cta_url,image_url,content_format,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'DRAFT') RETURNING *`,campaignFields(data));
  return r.rows[0];
}

export async function updateCampaign(id,data){
  const result=await q(`UPDATE marketing_campaigns SET name=$1,subject=$2,preheader=$3,headline=$4,body_text=$5,cta_text=$6,cta_url=$7,image_url=$8,content_format=$9 WHERE id=$10 AND status='DRAFT' AND deleted_at IS NULL RETURNING id`,[...campaignFields(data),id]);
  if(!result.rows.length)throw new Error('Only active drafts can be edited. Duplicate a sent campaign to reuse it.');
}
export async function deleteCampaign(id){
  const result=await q(`UPDATE marketing_campaigns SET deleted_at=NOW() WHERE id=$1 AND status<>'SENDING' AND deleted_at IS NULL RETURNING id`,[id]);
  if(!result.rows.length)throw new Error('Campaign not found or currently sending.');
}
export async function duplicateCampaign(id){
  const result=await q(`INSERT INTO marketing_campaigns(name,subject,preheader,headline,body_text,cta_text,cta_url,image_url,content_format,status) SELECT name||' (copy)',subject,preheader,headline,body_text,cta_text,cta_url,image_url,content_format,'DRAFT' FROM marketing_campaigns WHERE id=$1 AND deleted_at IS NULL RETURNING id`,[id]);
  if(!result.rows.length)throw new Error('Campaign not found.');
  return result.rows[0].id;
}

export async function listCampaigns(){
  return (await q(`SELECT mc.*,
    COUNT(cr.id)::int recipient_count,
    COUNT(cr.id) FILTER (WHERE cr.status='SENT')::int sent_count,
    COUNT(cr.id) FILTER (WHERE cr.status='FAILED')::int failed_count,
    COUNT(cr.id) FILTER (WHERE cr.status IN ('PENDING','PROCESSING'))::int pending_count,
    COUNT(cr.id) FILTER (WHERE cr.status='FAILED' AND cr.error LIKE 'RESEND_429:%')::int retryable_count
    FROM marketing_campaigns mc
    LEFT JOIN campaign_recipients cr ON cr.campaign_id=mc.id
    WHERE mc.deleted_at IS NULL
    GROUP BY mc.id
    ORDER BY mc.id DESC LIMIT 100`)).rows;
}

export async function queueCampaign(campaignId){
  if(!(process.env.APP_SECRET||process.env.SHOPIFY_CLIENT_SECRET))throw new Error('Unsubscribe signing secret is missing');
  const result=await q(`WITH launched AS (
    UPDATE marketing_campaigns SET status='SENDING' WHERE id=$1 AND status='DRAFT' AND deleted_at IS NULL RETURNING id
  ), queued AS (
    INSERT INTO campaign_recipients(campaign_id,customer_id,email)
    SELECT l.id,c.id,c.email FROM launched l CROSS JOIN customers c WHERE c.marketing_status='SUBSCRIBED' AND c.email IS NOT NULL AND c.email<>''
    ON CONFLICT(campaign_id,customer_id) DO NOTHING RETURNING id
  ) SELECT id FROM launched`,[campaignId]);
  if(!result.rows.length)throw new Error('Only active draft campaigns can be launched');
  return true;
}

export async function sendCampaignTest(campaignId,to){
  const campaign=(await q(`SELECT * FROM marketing_campaigns WHERE id=$1 AND deleted_at IS NULL LIMIT 1`,[campaignId])).rows[0];
  if(!campaign)throw new Error('Campaign not found');
  return sendEmail({
    campaignId:campaign.id,emailType:'CAMPAIGN_TEST',to,
    subject:'[TEST] '+campaign.subject,
    html:campaignHtml(campaign,0),
    metadata:{test:true}
  });
}

export async function retryFailedCampaign(campaignId){
  const result=await q(`WITH requeued AS (
    UPDATE campaign_recipients cr SET status='PENDING' FROM marketing_campaigns mc, customers c
    WHERE cr.campaign_id=mc.id AND c.id=cr.customer_id AND cr.status='FAILED' AND cr.error LIKE 'RESEND_429:%'
      AND mc.deleted_at IS NULL AND mc.status IN ('SENT','SENDING') AND mc.id=$1
      AND c.marketing_status='SUBSCRIBED' AND c.email=cr.email
      AND NOT EXISTS (SELECT 1 FROM email_deliveries e WHERE e.campaign_id=cr.campaign_id AND LOWER(e.recipient)=LOWER(cr.email) AND e.email_type='CAMPAIGN' AND (e.status IN ('SENT','QUEUED') OR e.provider_message_id IS NOT NULL OR (e.status='FAILED' AND COALESCE(e.error,'') NOT LIKE 'RESEND_429:%')))
    RETURNING cr.campaign_id,cr.id
  ), reopened AS (UPDATE marketing_campaigns mc SET status='SENDING' WHERE mc.id IN (SELECT campaign_id FROM requeued) RETURNING mc.id) SELECT count(*)::int AS count FROM requeued`,[campaignId]);
  return result.rows[0].count;

}

export async function processCampaignQueue(limit=30){
  const paused=(await q(`SELECT 1 FROM email_deliveries WHERE email_type='CAMPAIGN' AND error LIKE 'RESEND_429:%' AND created_at > NOW() - CASE WHEN error ILIKE '%monthly%' THEN INTERVAL '24 hours' WHEN error ILIKE '%daily%' THEN INTERVAL '1 hour' ELSE INTERVAL '1 minute' END LIMIT 1`)).rows.length;
  if(paused)return {checked:0,sent:0,failed:0};
  await q(`UPDATE campaign_recipients cr SET status='SKIPPED',error='Customer not subscribed' FROM customers c WHERE c.id=cr.customer_id AND cr.status='PENDING' AND c.marketing_status<>'SUBSCRIBED'`);
  const rows=(await q(`SELECT cr.*,mc.subject,mc.preheader,mc.headline,mc.body_text,mc.content_format,mc.cta_text,mc.cta_url
    FROM campaign_recipients cr
    JOIN marketing_campaigns mc ON mc.id=cr.campaign_id
    JOIN customers c ON c.id=cr.customer_id
    WHERE cr.status='PENDING' AND mc.status='SENDING' AND c.marketing_status='SUBSCRIBED'
    ORDER BY cr.id ASC LIMIT $1`,[Math.max(1,Math.min(100,Number(limit)||30))])).rows;
  let sent=0,failed=0;
  for(const row of rows){
    const claimed=await q(`UPDATE campaign_recipients SET status='PROCESSING' WHERE id=$1 AND status='PENDING' RETURNING id`,[row.id]);
    if(!claimed.rows.length)continue;
    const eligible=(await q(`SELECT id FROM customers WHERE id=$1 AND marketing_status='SUBSCRIBED' AND email=$2`,[row.customer_id,row.email])).rows[0];
    if(!eligible){await q(`UPDATE campaign_recipients SET status='SKIPPED',error='Consent or email changed' WHERE id=$1`,[row.id]);continue;}
    const prior=(await q(`SELECT id,status,provider_message_id FROM email_deliveries WHERE campaign_id=$1 AND LOWER(recipient)=LOWER($2) AND email_type='CAMPAIGN' AND (status IN ('SENT','QUEUED') OR provider_message_id IS NOT NULL) ORDER BY (status='SENT' OR provider_message_id IS NOT NULL) DESC,id DESC LIMIT 1`,[row.campaign_id,row.email])).rows[0];
    if(prior){
      if(prior.status==='SENT'||prior.provider_message_id){await q(`UPDATE campaign_recipients SET status='SENT',email_delivery_id=$2,sent_at=COALESCE(sent_at,NOW()),error=NULL WHERE id=$1`,[row.id,prior.id]);}
      else{await q(`UPDATE campaign_recipients SET status='FAILED',error='Uncertain prior delivery; manual review required' WHERE id=$1`,[row.id]);}
      continue;
    }
    const result=await sendEmail({
      customerId:row.customer_id,campaignId:row.campaign_id,emailType:'CAMPAIGN',
      to:row.email,subject:row.subject,
      html:campaignHtml(row,row.customer_id),
      metadata:{campaign_id:row.campaign_id}
    });
    if(result.ok){
      await q(`UPDATE campaign_recipients SET status='SENT',email_delivery_id=$2,sent_at=NOW(),error=NULL WHERE id=$1`,[row.id,result.deliveryId]);sent++;
    }else{
      await q(`UPDATE campaign_recipients SET status='FAILED',error=$2 WHERE id=$1`,[row.id,String(result.error||'').slice(0,2000)]);failed++;
      if(String(result.error||'').startsWith('RESEND_429:'))break;
    }
  }
  await q(`UPDATE marketing_campaigns mc SET status='SENT',sent_at=NOW() WHERE mc.status='SENDING' AND NOT EXISTS (SELECT 1 FROM campaign_recipients cr WHERE cr.campaign_id=mc.id AND cr.status IN ('PENDING','PROCESSING'))`);
  return {checked:rows.length,sent,failed};
}
