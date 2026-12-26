import test from 'node:test';
import assert from 'node:assert/strict';
import {riskReasons,recoveryBlocklist,cancelExcludedRecovery,recoveryExcluded} from '../src/cart_safety.mjs';
import {shoppingPage} from '../src/shopping.mjs';

test('only an explicit tag suppresses scheduled recovery by customer or exact email',async()=>{
  const excluded=await recoveryBlocklist(async(sql,args)=>{
    assert.deepEqual(args,['Exclude from cart recovery']);
    return {rows:[{id:'7',email:' Example+shop@example.org '},{id:'8',email:null}]};
  });
  assert.equal(excluded(7,'new@example.org'),true);
  assert.equal(excluded(null,'example+shop@EXAMPLE.ORG'),true);
  assert.equal(excluded(12,'example@example.org'),false);
  assert.equal(excluded(null,null),false);
});

test('both queues cancel pending and paused reminders, never sent steps',async()=>{
  const sources=[];
  const count=await cancelExcludedRecovery(async sql=>{
    sources.push(sql.match(/UPDATE (\w+)/)[1]);
    assert.match(sql,/status IN \('PENDING','PAUSED'\)/);
    assert.match(sql,/Exclude from cart recovery/);
    assert.match(sql,/blocked.id=a.customer_id/);
    assert.match(sql,/btrim\(a.email/);
    return {rowCount:2};
  });
  assert.deepEqual(sources,['abandoned_checkout_steps','storefront_cart_steps']);
  assert.equal(count,4);
});

test('send gate looks up current exclusion even when customer is missing',async()=>{
  const q=async(sql,args)=>{
    assert.deepEqual(args,[null,'test@example.org']);
    assert.match(sql,/Exclude from cart recovery/);
    return {rows:[{excluded:true}]};
  };
  assert.equal(await recoveryExcluded(q,null,'test@example.org'),true);
});

test('automatic review shows evidence separately from explicit suppression',async()=>{
  const report=extra=>shoppingPage(async(sql,params)=>{
    if(!params)return {rows:[]};
    assert.equal(params[2],'suspicious');
    return {rows:[{matches:1,stage:'started',detected:true,pair_days:3,simultaneous:true,items:[],...extra}]};
  },new URL('https://example.org/abandoned-carts?stage=suspicious'));
  const automatic=await report({});
  assert.match(automatic,/Possible bot/);
  assert.match(automatic,/on 3 different days/);
  assert.doesNotMatch(automatic,/Recovery excluded/);
  const tagged=await report({manual_flag:true,excluded:true});
  assert.match(tagged,/Recovery excluded/);
  assert.match(tagged,/Flagged in Shopify/);
  assert.deepEqual(riskReasons({}),[]);
});
