import {q} from './db.mjs';

export const alertName='hotend_staff_chat_alert';
export const alertText='A Hotend website visitor has requested human support. Reply CHATS to view pending conversations in WhatsApp, or open Chats in Hotend Hub.';
const language='en_US';

async function meta(path,body){
  if(!process.env.WHATSAPP_ACCESS_TOKEN)throw Error('Missing WhatsApp access token.');
  const response=await fetch('https://graph.facebook.com/v26.0/'+path,{
    method:body?'POST':'GET',
    headers:{Authorization:'Bearer '+process.env.WHATSAPP_ACCESS_TOKEN,'Content-Type':'application/json'},
    body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(7000)
  });
  const result=await response.json();
  if(!response.ok||result.error){
    throw Error('Meta error '+(Number(result.error?.code)||response.status)+'. Check the business account ID and whatsapp_business_management permission.');
  }
  return result;
}

// Mutations require the authenticated admin form. Never create templates from webhooks.
export async function manageTemplate(id,submit=false){
  id=String(id||'').trim();
  if(!/^\d{5,30}$/.test(id))throw Error('Enter your WhatsApp Business Account ID.');
  const phones=await meta(id+'/phone_numbers?fields=id&limit=100');
  if(!phones.data?.some(p=>p.id===process.env.WHATSAPP_PHONE_NUMBER_ID)){
    throw Error('This business account does not contain the Hotend phone number.');
  }
  const list=await meta(id+'/message_templates?fields=name,language,status,components&name='+alertName);
  let template=list.data?.find(t=>t.name===alertName&&t.language===language);
  if(!template&&submit){
    template=await meta(id+'/message_templates',{
      name:alertName,language,category:'UTILITY',components:[{type:'BODY',text:alertText}]
    });
  }else if(template){
    if(template.components?.length!==1||template.components[0].type!=='BODY'||template.components[0].text!==alertText){
      throw Error('A template with that name has different content. Review it in WhatsApp Manager.');
    }
  }
  const status=String(template?.status||'NOT_FOUND').toUpperCase();
  const result=await q(`UPDATE chat_settings SET whatsapp_business_id=$1,whatsapp_template_status=$2,
      whatsapp_template_name=CASE WHEN $2='APPROVED' THEN $3 WHEN whatsapp_template_name=$3 THEN NULL ELSE whatsapp_template_name END,
      whatsapp_template_language=CASE WHEN $2='APPROVED' THEN 'en_US' ELSE whatsapp_template_language END
    WHERE id=1 AND (COALESCE(whatsapp_template_name,'') IN ('',$3)) RETURNING id`,[id,status,alertName]);
  if(!result.rows.length)throw Error('An existing custom template was left unchanged.');
  return status;
}
