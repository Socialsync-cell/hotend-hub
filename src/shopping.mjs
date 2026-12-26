import {riskCtes,riskReasons,exclusionTag} from './cart_safety.mjs';
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const clock=new Intl.DateTimeFormat('en-NZ',{dateStyle:'medium',timeStyle:'short',timeZone:'Pacific/Auckland'});
const stamp=v=>v?clock.format(new Date(v)):'—';
const amount=(v,c)=>v==null?'—':esc(c||'NZD')+' '+Number(v).toFixed(2);
const size=25;
const filters={abandoned:'Abandoned',suspicious:'Suspicious',cart:'Cart only',clicked:'Checkout clicked',started:'Checkout confirmed',active:'Active',complete:'Completed',unknown:'Unlinked',all:'All'};
const profileFields='c.id profile_id,c.first_name,c.last_name,c.phone,c.shopify_customer_id,c.marketing_status,c.total_orders,c.total_spent,c.tags';
const cartQuery=`WITH records AS (
 SELECT b.*,${profileFields},coalesce(b.email,c.email) display_email,
   CASE WHEN completed_at IS NOT NULL THEN 'complete'
        WHEN legacy AND confirmed_at IS NULL THEN 'unknown'
        WHEN imported IS NOT TRUE AND last_at>now()-($5::int * interval '1 minute') THEN 'active'
        WHEN confirmed_at IS NOT NULL THEN 'started'
        WHEN checkout_clicked_at IS NOT NULL THEN 'clicked'
        ELSE 'cart' END stage
 FROM shopping_carts b LEFT JOIN customers c ON c.id=b.customer_id
   OR (b.customer_id IS NULL AND c.email=lower(b.email))
 WHERE ($1::bigint IS NULL OR c.id=$1)
), ${riskCtes}, assessed AS (
  SELECT r.*,s.pair_days,s.simultaneous,s.burst,
    coalesce('${exclusionTag}'=ANY(r.tags),false) AS excluded,
    coalesce('Suspicious'=ANY(r.tags),false) AS manual_flag,
    s.shopper IS NOT NULL AS detected
  FROM records r LEFT JOIN signals s ON s.shopper=lower(btrim(r.display_email))
    AND r.stage='started'
)
SELECT *,count(*) OVER() AS matches FROM assessed
 WHERE ($3='all' OR ($3='suspicious' AND stage IN ('started','cart','clicked') AND (detected OR manual_flag)) OR stage=$3 OR ($3='abandoned' AND stage IN ('cart','clicked','started')))
 AND ($2='' OR strpos(lower(concat_ws(' ',first_name,last_name,phone,display_email,contact::text,items::text,order_name)),$2)>0)
 ORDER BY greatest(completed_at,last_at) DESC,cart_id DESC,checkout_id DESC LIMIT 25 OFFSET $4`;

// Page customers first so search and page boundaries never truncate their history.
const viewsQuery=`WITH selected AS (
 SELECT c.id, max(v.viewed_at) AS latest, count(*) OVER() AS matches
 FROM customers c JOIN behavior_product_views v ON v.customer_id=c.id
 WHERE c.marketing_status='SUBSCRIBED' AND v.viewed_at>=now()-interval '30 days'
   AND ($1::bigint IS NULL OR c.id=$1)
 GROUP BY c.id
 HAVING $2='' OR strpos(lower(concat_ws(' ',c.first_name,c.last_name,c.email,c.phone)),$2)>0
   OR bool_or(strpos(lower(concat_ws(' ',v.product_title,v.product_handle)),$2)>0)
 ORDER BY latest DESC,c.id DESC LIMIT ${size} OFFSET $3
)
SELECT c.id AS profile_id,c.first_name,c.last_name,c.email AS display_email,c.phone,s.matches,
  json_agg(json_build_object('product_title',v.product_title,'product_handle',v.product_handle,
    'image_url',v.image_url,'viewed_at',v.viewed_at) ORDER BY v.viewed_at DESC,v.id DESC) AS visits
 FROM selected s JOIN customers c ON c.id=s.id JOIN behavior_product_views v ON v.customer_id=s.id
 WHERE v.viewed_at>=now()-interval '30 days'
 GROUP BY c.id,s.matches,s.latest ORDER BY s.latest DESC,c.id DESC`;

function thumb(src){
  const url=String(src||'').replace(/^\/\//,'https://');
  return /^https:\/\/(cdn\.shopify\.com|(?:www\.)?hotend\.co\.nz)\//i.test(url)?
    `<img width="52" height="52" alt="" loading="lazy" referrerpolicy="no-referrer" src="${esc(url)}">`:'';
}
function product({item:r,dates}){
  const name=esc(r.product_title);
  const link=/^[\w-]+$/.test(r.product_handle)?`<a href="https://hotend.co.nz/products/${r.product_handle}" target="_blank" rel="noopener noreferrer">${name}</a>`:name;
  const history=dates.length>1?`<details><summary>${dates.length} visits · See times</summary>
    ${dates.map(date=>`<small>${stamp(date)} NZ</small>`).join('')}</details>`:'';
  return `<div class="product">${thumb(r.image_url)}<div><strong>${link}</strong><small>${stamp(r.viewed_at)} NZ</small>${history}</div></div>`;
}
function activity(r){
  const products=new Map();
  for(const item of r.visits){
    if(!products.has(item.product_handle))products.set(item.product_handle,{item,dates:[]});
    products.get(item.product_handle).dates.push(item.viewed_at);
  }
  return `<article class="row activity">
    <div class="customer-head">${person(r)}
      <div class="actions"><span>${products.size} product${products.size===1?'':'s'} · ${r.visits.length} visit${r.visits.length===1?'':'s'}</span>
      <a href="/abandoned-carts?customer=${r.profile_id}&amp;stage=all">View carts →</a></div>
    </div>
    <div class="products">${Array.from(products.values(),product).join('')}</div>
  </article>`;
}
function person(r){
  const a=r.contact||{};
  const name=[r.first_name||a.first_name||r.customer_first_name,r.last_name||a.last_name].filter(Boolean).join(' ');
  const label=esc(name||r.display_email||'Guest');
  return `<div><strong>${r.profile_id?`<a href="/customers?id=${r.profile_id}">${label}</a>`:label}</strong>
    <small>${esc([name&&r.display_email,a.phone||r.phone].filter(Boolean).join(' · ')||(!r.display_email?'No contact details recorded':''))}</small></div>`;
}
function lineItem(x,currency){
  const variant=x.variantTitle||x.variant_title;
  const extra=[variant!=='Default Title'&&variant,x.sku&&'SKU '+x.sku].filter(Boolean);
  return `<div class="product">${thumb(x.imageUrl)}<div><strong>${esc(x.title||'Product')}</strong>
    <small>${esc(extra.join(' · '))}</small></div><div class="price">${Number(x.quantity)} × ${amount(x.unitPrice??x.price,currency)}</div></div>`;
}
function cart(r){
  const reasons=riskReasons(r);
  const risk=r.manual_flag?'Suspicious':r.detected?'Possible bot':'';
  const address=r.contact||{};
  const location=[address.company,address.address1,address.address2,address.city,address.province,address.zip,address.country].filter(Boolean).join(', ');
  const lines=Array.isArray(r.items)?r.items:[];
  const n=lines.reduce((sum,x)=>sum+Number(x.quantity||0),0);
  const checkout=r.confirmed_at?'Yes · confirmed':r.checkout_clicked_at?'Clicked · unconfirmed':r.legacy?'Unknown':'No checkout recorded';
  const label={cart:'Abandoned cart',started:'Abandoned checkout',clicked:'Abandoned cart'}[r.stage]||filters[r.stage];
  return `<details class="row">
    <summary><div class="grid">${person(r)}
      <div><b class="badge ${r.stage}">${label}</b><small>${checkout}</small>
        ${risk?'<small><b class="badge risk">'+risk+'</b></small>':''}
        ${r.excluded?'<small class="excluded">Recovery excluded</small>':''}</div>
      <div><strong>${amount(r.total_price,r.currency)}</strong><small>${n} item${n===1?'':'s'} · ${esc(lines[0]?.title)}${lines.length>1?' +'+(lines.length-1):''}</small></div>
      <div>${stamp(r.completed_at||r.last_at)}<small class="expand">Details</small></div>
    </div></summary>
    <div class="inside">
      <div><h3>Customer</h3>${person(r)}
        ${location?`<p>${esc(location)}</p>`:''}
        ${r.profile_id?`<p>${esc(r.marketing_status)} · ${Number(r.total_orders)} orders · NZD ${Number(r.total_spent).toFixed(2)} spent</p>
          <small>${esc([r.shopify_customer_id,...(r.tags||[])].filter(Boolean).join(' · '))}</small>
          <a href="/customer-activity?customer=${r.profile_id}">Product history →</a>`:''}
        ${risk||r.excluded?`<h3>Review</h3>
          ${r.manual_flag?'<small>Flagged in Shopify</small>':''}
          ${reasons.map(reason=>'<small>'+esc(reason)+'</small>').join('')}
          <small>${r.excluded?'Excluded from cart and checkout reminders.':'Automatic flags do not block reminders.'}</small>`:''}
        <h3>Checkout</h3>${checkout}
        ${r.first_seen_at?`<small>Cart first seen ${stamp(r.first_seen_at)}</small>`:''}
        ${r.checkout_clicked_at?`<small>Clicked ${stamp(r.checkout_clicked_at)}</small>`:''}
        ${r.started?`<small>Started ${stamp(r.started)}</small>`:''}
        ${r.completed_at?`<small>Completed ${stamp(r.completed_at)} ${esc(r.order_name)}</small>`:''}
      </div>
      <div><h3>Products</h3>${lines.map(x=>lineItem(x,r.currency)).join('')||'No product details received.'}
        <p><strong>Total &nbsp; ${amount(r.total_price,r.currency)}</strong></p>
        ${r.imported?'<small>Shopify checkout total. Unit prices are before discounts.</small>':''}</div>
    </div>
  </details>`;
}

export async function recentProducts(q,id){
  const rows=(await q(`SELECT product_title,product_handle,viewed_at,image_url FROM behavior_product_views
    WHERE customer_id=$1 AND viewed_at>=now()-interval '30 days' ORDER BY viewed_at DESC LIMIT 5`,[id])).rows;
  return rows.map(r=>`<div class="entry" style="display:flex;align-items:center;gap:10px">${thumb(r.image_url)}<div><strong>${esc(r.product_title)}</strong><div class="muted">${stamp(r.viewed_at)} NZ</div></div></div>`).join('');
}

export async function shoppingPage(q,url){
  const views=url.pathname==='/customer-activity';
  const p=url.searchParams;
  const title=views?'Customer activity':'Abandoned carts';
  const filter=Object.hasOwn(filters,p.get('stage'))?p.get('stage'):'abandoned';
  const customer=/^[1-9]\d{0,17}$/.test(p.get('customer'))?p.get('customer'):null;
  const term=(p.get('q')||'').trim().slice(0,100);
  const page=Math.max(1,Math.min(100000,parseInt(p.get('page'))||1));
  const offset=(page-1)*size;
  const idle=views?0:Math.max(15,Number((await q("SELECT config FROM automation_rules WHERE key='abandoned-cart'")).rows[0]?.config?.cart_idle_minutes)||120);
  const params=[customer,term.toLowerCase()];
  const {rows}=views?await q(viewsQuery,[...params,offset]):await q(cartQuery,[...params,filter,offset,idle]);
  const total=Number(rows[0]?.matches||0);
  function link(n,stage=filter){
    const qs=new URLSearchParams({page:n});
    if(!views)qs.set('stage',stage);
    if(term)qs.set('q',term);
    if(customer)qs.set('customer',customer);
    return esc(url.pathname+'?'+qs);
  }
  return `<!doctype html><html lang="en-NZ"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="referrer" content="no-referrer"><title>${title} | Hotend Hub</title><style>${css}</style></head>
  <body><header><a href="/" class="brand">HOTEND <span>HUB</span></a><nav>
    <a href="/">Dashboard</a><a href="/customers">Customers</a><a href="/abandoned-carts">Abandoned carts</a><a href="/customer-activity">Customer activity</a>
  </nav></header><main>
  <h1>${title}</h1><p>${views?'Each customer’s products from the last 30 days, most recently viewed first. Repeat views within 30 minutes count as one visit.':
  `Carts are marked abandoned after ${idle} minutes of inactivity or when Shopify lists an abandoned checkout. A click alone does not confirm checkout. Unmatched records can appear separately.`} All times are New Zealand local time.</p>
  <form method="get" action="${url.pathname}"><input name="q" aria-label="Search customers and products" maxlength="100" value="${esc(term)}" placeholder="Name, email, phone or product${views?'':' / SKU'}">
    ${customer?`<input type="hidden" name="customer" value="${customer}">`:''}
    ${views?'':`<input type="hidden" name="stage" value="${filter}">`}
    <button>Search</button><a href="${url.pathname}">Reset</a></form>
  ${customer?`<p>Showing one customer · <a href="/customers?id=${customer}">Back to profile</a></p>`:''}
  ${views?'':`<nav class="filters">${Object.entries(filters).map(([key,label])=>`<a ${filter===key?'aria-current="page"':''} href="${link(1,key)}">${label}</a>`).join('')}</nav>`}
  ${!views&&filter==='suspicious'?`<p>Open carts flagged in Shopify or by repeated matching checkouts over the last 120 days. Expand a row to see why. To stop reminders, add the Shopify customer tag <strong>${exclusionTag}</strong>.</p>`:''}
  <p>${views&&total===1?'1 customer':total?`${offset+1}–${offset+rows.length} of ${total} ${views?'customers':'records'}`:'No matching records.'}</p>
  ${views?'':'<div class="grid heads"><b>Customer</b><b>Status / checkout</b><b>Total / products</b><b>Last activity</b></div>'}
  ${rows.map(views?activity:cart).join('')}
  <nav class="pages">${page>1?`<a href="${link(page-1)}">← Previous</a>`:''}${total>page*size?`<a href="${link(page+1)}">Next →</a>`:''}</nav>
  </main></body></html>`;
}

const css=`*{box-sizing:border-box}body{margin:0;background:#fffcf7;color:#132b43;font:15px/1.45 system-ui,sans-serif}
header,nav,form,.product{display:flex;align-items:center;gap:14px}header,nav,form{flex-wrap:wrap}header{background:#0b2748;padding:16px 4%;justify-content:space-between}
a{color:#075e73;font-weight:650;text-decoration:none}a:hover{text-decoration:underline}header a{color:white}.brand{font-size:24px;font-weight:900}.brand span{color:#f5b51b}
main{max-width:1190px;margin:auto;padding:26px 4% 70px}h1{margin:0;font-size:32px}p,small,.heads{color:#526477}small{display:block;margin:4px 0}
form{margin:22px 0}input,button,.filters a{font:inherit;padding:10px 14px;background:white;border-radius:8px;border:1px solid #ced7dc}
input{flex:1;min-width:130px;max-width:550px}button,[aria-current].active,.filters [aria-current]{background:#0b2748;color:white;cursor:pointer}
.filters{gap:6px}.filters a{font-size:13px;padding:8px 11px;font-weight:650}.row{margin-bottom:9px;border:1px solid #dfe4e8;border-radius:12px;background:white;overflow-wrap:anywhere}
.grid,.inside{display:grid;align-items:center;gap:18px;padding:18px;grid-template-columns:1.3fr 1fr 1.15fr .9fr}
.activity{margin-bottom:18px;overflow:hidden}
.customer-head,.actions{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.customer-head{background:#f3f7fa;padding:15px 20px}.customer-head strong{font-size:17px}.customer-head small{margin-bottom:0}
.actions{font-size:14px;color:#526477;gap:20px}
.products{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}
.products .product{padding:13px 20px;border-top:1px solid #e4eaf0;align-items:flex-start;flex-wrap:nowrap}
.products .product:nth-child(even){border-left:1px solid #e4eaf0}
.products .product img{flex-shrink:0}.products summary{font-size:13px;font-weight:650;color:#075e73}
.products summary:after{content:' ＋'}.products [open] summary:after{content:' −'}
.inside{grid-template-columns:1fr 1.5fr;border-top:1px solid #e9edef;align-items:start;padding-top:0}
.heads{font-size:12px;padding-block:6px}summary{display:block;cursor:pointer}summary::-webkit-details-marker{display:none}
.expand{color:#075e73;font-weight:650}.expand:after{content:' ＋'}[open] .expand:after{content:' −'}
.badge{display:inline-block;background:#fff1ce;color:#74460b;font-size:12px;border-radius:20px;padding:4px 9px}.risk{background:#fff0e4;color:#853008}.excluded{color:#7d271c;font-weight:650}.started{background:#fde5e1;color:#903828}.complete{background:#dff5ea;color:#116247}.active,.unknown{background:#edf3fa;color:#365675}
.product img{object-fit:contain;border-radius:6px}.inside .product{border-bottom:1px solid #edf0f4;padding:10px 0}.price{margin-left:auto;white-space:nowrap;font-size:13px}
.pages{margin-top:24px}@media(max-width:760px){.grid{grid-template-columns:1fr 1fr;gap:12px}.heads{display:none}.inside,.products{grid-template-columns:1fr}.products .product:nth-child(even){border-left:0}.customer-head,.products .product{padding:12px 14px}.actions{width:100%;gap:6px}header nav{font-size:13px;gap:10px}.product{gap:9px;flex-wrap:wrap}main{padding:20px 12px}form{gap:8px}input{width:50%}.price{margin:0}}`;
