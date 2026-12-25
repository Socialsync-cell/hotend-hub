import crypto from 'node:crypto';

// A short-lived signup reference is for writing activity only. Never use it
// to read a profile or to authenticate a shopper.
export function signupReference(id,expires=Date.now()+30*86400000){
  if(!id||!process.env.SHOPIFY_CLIENT_SECRET)return '';
  const value=id+'.'+expires;
  return value+'.'+crypto.createHmac('sha256',process.env.SHOPIFY_CLIENT_SECRET)
    .update('shopping:'+value).digest('base64url');
}

export async function shoppingCustomer(q,url,reference){
  const account=url.searchParams.get('logged_in_customer_id');
  let field,value;
  if(account){
    if(!/^\d{1,18}$/.test(account))return null;
    field='shopify_customer_id';
    value='gid://shopify/Customer/'+account;
  }else{
    const ref=String(reference||'');
    if(!/^\d{1,18}\.\d{13}\.[\w-]{43}$/.test(ref))return null;
    const [id,expires]=ref.split('.');
    const expected=signupReference(id,expires);
    if(Number(expires)<=Date.now()||!expected||!crypto.timingSafeEqual(Buffer.from(ref),Buffer.from(expected)))return null;
    field='id';
    value=id;
  }
  return (await q('SELECT id,email,marketing_status FROM customers WHERE '+field+'=$1',[value])).rows[0]||null;
}
