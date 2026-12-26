// Only this explicit, merchant-controlled Shopify tag suppresses recovery.
// Detection is advisory. Never infer an exclusion from a domain or a score.
export const exclusionTag='Exclude from cart recovery';
const excludedSql=(id,email)=>`EXISTS (
  SELECT 1 FROM customers blocked
  WHERE '${exclusionTag}' = ANY(blocked.tags)
    AND (blocked.id=${id}::bigint OR
      lower(btrim(blocked.email))=nullif(lower(btrim(${email}::text)),''))
)`;

export async function recoveryExcluded(q,customerId,email){
  return (await q(`SELECT ${excludedSql('$1','$2')} AS excluded`,[customerId??null,email??null])).rows[0].excluded;
}

// Snapshot at import time to avoid a query per checkout. Sends check again.
export async function recoveryBlocklist(q){
  const {rows}=await q('SELECT id,email FROM customers WHERE $1=ANY(tags)',[exclusionTag]);
  const normalize=value=>String(value||'').trim().toLowerCase();
  const ids=new Set(rows.map(r=>String(r.id)));
  const emails=new Set(rows.map(r=>normalize(r.email)).filter(Boolean));
  return (id,email)=>ids.has(String(id))||emails.has(normalize(email));
}

// Leave order history, consent and all unrelated messages alone.
export async function cancelExcludedRecovery(q){
  let cancelled=0;
  for(const [steps,source,key] of [
    ['abandoned_checkout_steps','abandoned_checkouts','abandoned_checkout_id'],
    ['storefront_cart_steps','storefront_carts','storefront_cart_id']
  ]){
    const excluded=excludedSql('a.customer_id','a.email');
    const result=await q(`UPDATE ${steps} s SET status='CANCELLED',cancelled_at=now()
      FROM ${source} a WHERE s.${key}=a.id AND s.status IN ('PENDING','PAUSED')
      AND ${excluded}`);
    cancelled+=result.rowCount;
  }
  return cancelled;
}

// Compute on current records before pagination, without storing personal data
// or counting an imported checkout twice when it matches multiple carts.
export const riskCtes=`
candidates AS (
  SELECT DISTINCT ON (checkout_id) checkout_id, lower(btrim(display_email)) AS shopper,
    started, currency, total_price,
    nullif(btrim(contact->>'address1'),'') IS NULL AS no_address,
    (SELECT jsonb_agg(item ORDER BY item) FROM (
      SELECT jsonb_build_array(
        coalesce(nullif(x->>'variantId',''),nullif(x->>'variant_id',''),
          nullif(x->>'sku',''),concat_ws('/',x->>'title',x->>'variantTitle')),
        x->>'quantity') AS item
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(items)='array' THEN items ELSE '[]' END) AS x
    ) lines) AS basket
  FROM records
  WHERE checkout_id IS NOT NULL AND stage='started'
    AND started >= now()-interval '120 days' AND started <= now()
    AND nullif(btrim(display_email),'') IS NOT NULL AND total_price IS NOT NULL
    AND coalesce(total_orders,0)=0
  ORDER BY checkout_id,started
), timings AS (
  SELECT shopper,started,no_address,
    lag(no_address) OVER w AS previous_empty,
    started-lag(started) OVER w AS gap,
    started-lag(started,2) OVER w AS span
  FROM candidates WHERE basket IS NOT NULL
  WINDOW w AS (PARTITION BY shopper,currency,total_price,basket ORDER BY started,checkout_id)
), signals AS (
  SELECT shopper,
    count(DISTINCT (started AT TIME ZONE 'Pacific/Auckland')::date)::int AS pair_days,
    bool_or(gap=interval '0 seconds' AND no_address AND previous_empty) AS simultaneous,
    bool_or(span<=interval '60 seconds') AS burst
  FROM timings WHERE gap<=interval '60 seconds'
  GROUP BY shopper
  HAVING count(DISTINCT (started AT TIME ZONE 'Pacific/Auckland')::date)>=2
    OR bool_or(gap=interval '0 seconds' AND no_address AND previous_empty)
    OR bool_or(span<=interval '60 seconds')
)`;

export function riskReasons(row){
  const reasons=[];
  if(row.pair_days>=2)reasons.push('Matching checkouts within 60 seconds on '+Number(row.pair_days)+' different days');
  if(row.simultaneous)reasons.push('Identical checkouts at the same time with no street address');
  if(row.burst)reasons.push('Three or more matching checkouts in 60 seconds');
  return reasons;
}
