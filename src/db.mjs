import pg from 'pg';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const {Pool}=pg;
const __dirname=path.dirname(fileURLToPath(import.meta.url));
let pool=null;
function getPool(){
  if(pool)return pool;
  if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL_MISSING');
  pool=new Pool({
    connectionString:process.env.DATABASE_URL,
    ssl:process.env.DATABASE_URL.includes('localhost')?false:{rejectUnauthorized:false},
    options:'-c search_path=hotend_hub,public'
  });
  return pool;
}
export async function migrate(){
  const sql=await fs.readFile(path.join(__dirname,'..','sql','001_init.sql'),'utf8');
  await getPool().query(sql);
}
export async function q(text,params=[]){return getPool().query(text,params);}

// Serialize the welcome/promo delivery claim across all server instances.
export async function claimSignupDelivery({customerId,campaignId,emailType,recipient,subject,metadata}){
  const client=await getPool().connect();
  try{
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text,0))',[emailType+':'+recipient]);
    const prior=await client.query("SELECT id FROM email_deliveries WHERE email_type=$1 AND LOWER(BTRIM(recipient))=$2 AND (status IN ('QUEUED','SENT') OR provider_message_id IS NOT NULL) LIMIT 1",[emailType,recipient]);
    let result;
    if(prior.rows.length)result={already:prior.rows[0].id};
    else{
      const inserted=await client.query("INSERT INTO email_deliveries(customer_id,campaign_id,email_type,recipient,subject,status,metadata) VALUES($1,$2,$3,$4,$5,'QUEUED',$6::jsonb) ON CONFLICT DO NOTHING RETURNING id",[customerId,campaignId,emailType,recipient,subject,JSON.stringify(metadata||{})]);
      result=inserted.rows.length?{id:inserted.rows[0].id}:{already:true};
    }
    await client.query('COMMIT');
    return result;
  }catch(e){await client.query('ROLLBACK');throw e;}
  finally{client.release();}
}
