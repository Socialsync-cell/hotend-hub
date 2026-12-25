// Run with node --test tests/shopping.test.mjs after installing @electric-sql/pglite as a temporary test dependency.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFile} from 'node:fs/promises';
import {signupReference,shoppingCustomer} from '../src/shopping-identity.mjs';
import {shoppingPage,recentProducts} from '../src/shopping.mjs';
import {createHash} from 'node:crypto';

test('shopping reports distinguish carts, checkouts and orders, and filter visits',async()=>{
 const db=new PGlite();
 const sql=await readFile(new URL('../sql/001_init.sql',import.meta.url),'utf8');
 const q=(s,p)=>db.query(s,p);
 const render=path=>shoppingPage(q,new URL(path,'https://example.org'));
 const hash=t=>createHash('sha256').update(t).digest('hex');
 const event=(topic,data)=>q('insert into webhook_events(webhook_id,topic,payload) values($1,$2,$3)',[topic+data.id,topic,JSON.stringify(data)]);
 try{
  await db.exec(sql);
  await db.exec(sql);
  await db.exec(`INSERT INTO customers(shopify_customer_id,email,first_name,marketing_status) VALUES
    ('gid://shopify/Customer/9','demo@example.org','Demo','SUBSCRIBED'),('gid://shopify/Customer/8','other@example.org','Other','UNSUBSCRIBED');
    INSERT INTO behavior_product_views(customer_id,email,product_title,product_handle,product_url,viewed_at)
    VALUES (1,'demo@example.org','PLA Blue','pla-blue','javascript:bad',now()),
    (1,'demo@example.org','Too old','abc','',now()-interval '32 days'),(2,'other@example.org','Private','abc','',now());`);
  process.env.SHOPIFY_CLIENT_SECRET='test-only';
  const ref=signupReference(1);
  const proxy=new URL('https://example.org/proxy/behavior');
  assert.equal((await shoppingCustomer(q,proxy,ref)).id,1);
  assert.equal(await shoppingCustomer(q,proxy,'2'+ref.slice(1)),null);
  assert.equal(await shoppingCustomer(q,proxy,signupReference(1,Date.now()-5000)),null);
  proxy.searchParams.set('logged_in_customer_id','8');
  assert.equal((await shoppingCustomer(q,proxy,ref)).id,2);
  for(const key of ['one','two','guest','empty','active']){
    await q(`insert into storefront_carts(visitor_id,customer_id,email,cart_hash,line_items,item_count,last_seen_at)
     values($1,$2,$3,$4,$5,$6,now()-$7::int*interval '1 hour')`,
     [key,key==='guest'?null:1,key==='guest'?null:'demo@example.org',hash(key),
      JSON.stringify([{title:key+' <script>',quantity:2,unitPrice:3,sku:'TEST-'+key}]),key==='empty'?0:2,key==='active'?0:4]);
  }
  await db.exec("update storefront_carts set checkout_clicked_at=now()-interval '3 hours' where visitor_id='two'");
  const checkout={id:123,created_at:new Date(Date.now()-10800000),cart_token:'one',email:'demo@example.org',line_items:[{title:'PLA Red',quantity:2,price:'13.95'}],total_price:'27.90'};
  await event('checkouts/create',checkout);
  let html=await render('/abandoned-carts');
  assert.match(html,/1–3 of 3/);
  assert.match(html,/Yes · confirmed/);
  assert.match(html,/Clicked · unconfirmed/);
  assert.match(html,/No checkout recorded/);
  assert.doesNotMatch(html,/<script>|empty &lt;|active &lt;/);
  assert.match(html,/guest &lt;script&gt;/);
  assert.match(await render('/abandoned-carts?stage=active'),/TEST-active/);
  assert.match(await render('/abandoned-carts?stage=clicked&q=TEST-two'),/1–1 of 1/);
  assert.match(await render('/abandoned-carts?customer=1'),/1–2 of 2/);
  await db.exec(`insert into abandoned_checkouts(shopify_checkout_id,customer_id,created_at_shopify,updated_at_shopify)
    values('gid://shopify/AbandonedCheckout/123',1,now(),now())`);
  assert.match(await render('/abandoned-carts?stage=started'),/1–1 of 1/);
  await event('orders/create',{id:998,checkout_id:123,cart_token:'one',name:'#1001'});
  assert.match(await render('/abandoned-carts?stage=complete'),/#1001/);
  assert.doesNotMatch(await render('/abandoned-carts'),/PLA Red/);
  assert.match(await render('/abandoned-carts'),/TEST-two/);
  await db.exec(`INSERT INTO behavior_product_views(customer_id,email,product_title,product_handle,product_url,viewed_at)
    SELECT 1,'demo@example.org','PETG '||g,'petg-'||g,'',now()-g*interval '1 hour' FROM generate_series(1,28) g;
    INSERT INTO behavior_product_views(customer_id,email,product_title,product_handle,product_url,viewed_at)
    VALUES (1,'demo@example.org','PLA Blue','pla-blue','',now()-interval '2 days');
    INSERT INTO customers(email,first_name,marketing_status)
    SELECT 'test'||g||'@example.org','Demo','SUBSCRIBED' FROM generate_series(1,25) g;
    INSERT INTO behavior_product_views(customer_id,email,product_title,product_handle,product_url,viewed_at)
    SELECT id,email,'Other product','other','',now()-interval '1 day' FROM customers WHERE id>2;`);
  const views=await render('/customer-activity?q=blue');
  assert.match(views,/29 products · 30 visits/);
  assert.equal(views.match(/View carts →/g).length,1);
  assert.equal(views.match(/PLA Blue/g).length,1);
  assert.match(views,/PETG 28/);
  assert.match(views,/2 visits · See times/);
  assert.ok(views.indexOf('PLA Blue')<views.indexOf('PETG 1'));
  assert.doesNotMatch(views,/Other product/);
  const first=await render('/customer-activity');
  assert.match(first,/1–25 of 26 customers/);
  assert.equal(first.match(/View carts →/g).length,25);
  const second=await render('/customer-activity?page=2');
  assert.match(second,/26–26 of 26 customers/);
  assert.doesNotMatch(second,/PLA Blue|PETG 28/);
  assert.doesNotMatch(await render('/customer-activity?customer=1'),/Other product/);
  assert.match(views,/PLA Blue/);
  assert.doesNotMatch(await render('/customer-activity'),/Too old|Private|javascript:/);
  assert.match(await recentProducts(q,1),/PLA Blue/);
  assert.equal((await q('select * from abandoned_checkout_steps')).rows.length,0);
  if(process.env.SHOPPING_PREVIEW){
    const {writeFile}=await import('node:fs/promises');
    await writeFile('/tmp/carts.html',html);
    await writeFile('/tmp/views.html',views);
  }
 }finally{await db.close();}
});
