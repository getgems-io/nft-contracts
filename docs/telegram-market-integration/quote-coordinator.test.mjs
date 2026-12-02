import {test} from 'node:test';
import assert from 'node:assert/strict';
import {CatalogSessions} from './catalog-adapter.mjs';
import {CanonicalRegistry} from './canonical-registry.mjs';
import {QuoteCoordinator,RecoveryInbox} from './quote-coordinator.mjs';
import {Journal} from './journal.mjs';
import {fixture,events,labPolicy,applyEvent,projected} from './test-fixtures.mjs';

const policy={domain:'laboratory',network:'test',profile:'offchain-lab'},scope={account:'123',collection:'456'},collectionAddress='synthetic-collection';
const context={...policy,scope,collectionAddress,registryRevision:'r1',query:'all'};
function rawItem(){return {address:'synthetic-item',collectionAddress,kind:'OffchainNft',ownerAddress:'private-owner',actualOwnerAddress:'private-owner',sale:{type:'FixPriceSale',contractType:'offchain',currency:'TON',contractAddress:null,fullPrice:'1000000001',marketplaceFee:'1',marketplaceFeeAddress:'private-fee',royaltyAmount:'2',royaltyAddress:'private-royalty',version:'private-version'}};}
const entry={providerAsset:'canonical-provider',collection:'456',collectionAddress,gift:'SyntheticGift-1',aliases:['synthetic-item'],nativeDeliveryEligible:true,priceUnit:'nano'};
async function lab(orderFactory){
  const state={now:1000,mono:0,quoteNow:null,quoteMono:null,fee:'23',raw:rawItem(),read:null,feeRead:null,clockRead:null};
  const registry=new CanonicalRegistry({policy,revision:'r1',entries:[entry]});
  const market=new CatalogSessions({policy,registry,clock:()=>state.now,monotonic:()=>state.mono,fetchPage:()=>JSON.stringify({success:true,response:{items:[state.raw],cursor:null}})});
  const page=await market.start(context),selected=page.catalog.rows[0];
  const journal=new Journal(':memory:',policy);let order=0;
  const make=()=>new QuoteCoordinator({catalogSessions:market,journal,fixtureFee:()=>{state.feeRead?.();return state.fee;},clock:()=>{state.clockRead?.();return state.quoteNow??state.now;},monotonic:()=>state.quoteMono??state.mono,orderFactory:orderFactory??(()=>`server-order-${++order}`),readItem:(descriptor,signal)=>{assert.equal(descriptor.address,'synthetic-item');return state.read?state.read(descriptor,signal):state.raw;}});
  return {state,registry,market,page,selected,journal,coordinator:make(),make,close(){journal.close();market.close(context,page.handle);}};
}
test('ordinary coordinator configurations require their callbacks and dependency interfaces',async()=>{
  const l=await lab();try{
    const config={catalogSessions:l.market,journal:l.journal,readItem:()=>l.state.raw,fixtureFee:()=> '23',clock:()=>l.state.now,monotonic:()=>l.state.mono};
    assert.ok(new QuoteCoordinator(config).isBoundTo(l.market,l.journal));
    assert.throws(()=>new QuoteCoordinator(null),/quote coordinator configuration/);
    for(const key of ['readItem','fixtureFee','clock','monotonic','orderFactory'])assert.throws(()=>new QuoteCoordinator({...config,[key]:null}),/quote coordinator configuration/);
    assert.throws(()=>new QuoteCoordinator({...config,catalogSessions:{}}),/quote coordinator configuration/);
    assert.throws(()=>new QuoteCoordinator({...config,journal:{}}),/quote coordinator configuration/);
    assert.ok(new RecoveryInbox({journal:l.journal,clock:config.clock}).isBoundTo(l.journal));
    assert.throws(()=>new RecoveryInbox({journal:l.journal,clock:null}),/recovery inbox configuration/);
    assert.throws(()=>new RecoveryInbox({journal:{},clock:config.clock}),/recovery inbox configuration/);
  }finally{l.close();}
});
test('maximum supported coordinator order identifier preserves an ordinary local lifecycle',async()=>{
  const order='o'.repeat(80);
  const first=await lab(()=>order);try{
    const q=await first.coordinator.issue(context,first.page.handle,first.selected);
    assert.equal(q.order,order);
    assert.equal((await first.coordinator.recordIntent(context,first.page.handle,q)).status,'intent');
    assert.equal(first.coordinator.cancelIntent(scope,order).status,'cancelled');
    assert.equal(first.journal.read(scope,order).status,'cancelled');
  }finally{first.close();}
  const second=await lab(()=>order);try{
    const q=await second.coordinator.issue(context,second.page.handle,second.selected);
    assert.equal(q.order,order);
    assert.equal((await second.coordinator.recordIntent(context,second.page.handle,q)).status,'intent');
    assert.equal((await second.coordinator.markUncertain(context,second.page.handle,q)).status,'uncertain');
    assert.equal(second.journal.read(scope,order).progress.operation,`local-${order}-submission`);
    assert.equal(new RecoveryInbox({journal:second.journal,clock:()=>second.state.now}).start(scope).items[0].order,order);
  }finally{second.close();}
});
test('owned quote rejects rewritten terms, changed fee and scope before new record',async()=>{
  const l=await lab();try{
    const q=await l.coordinator.issue(context,l.page.handle,l.selected);
    assert.equal(q.order,'server-order-1');assert.equal(q.total,'1000000024');assert.equal(q.expiresAt,1030);
    await assert.rejects(l.coordinator.recordIntent(context,l.page.handle,{...q,fee:'24',total:'1000000025'}),{code:'QUOTE_REFRESH'});
    await assert.rejects(l.coordinator.recordIntent({...context,scope:{...scope,account:'124'}},l.page.handle,q),{code:'QUOTE_REFRESH'});
    await assert.rejects(l.coordinator.recordIntent(context,'different-view',q),{code:'QUOTE_REFRESH'});
    l.state.fee='24';await assert.rejects(l.coordinator.recordIntent(context,l.page.handle,q),{code:'QUOTE_REFRESH'});
    assert.equal(l.journal.read(scope,q.order),null);
    l.state.fee='23';assert.equal((await l.coordinator.recordIntent(context,l.page.handle,q)).status,'intent');
    assert.equal((await l.coordinator.recordIntent(context,l.page.handle,q)).created,false);
  }finally{l.close();}
});
test('new commitment requires fresh approved item, registry and lease; safe cancel after expiry',async()=>{
  const l=await lab();try{
    const q=await l.coordinator.issue(context,l.page.handle,l.selected);
    await l.coordinator.recordIntent(context,l.page.handle,q);
    l.state.raw.sale.fullPrice='1000000002';await assert.rejects(l.coordinator.markUncertain(context,l.page.handle,q),{code:'QUOTE_REFRESH'});
    assert.equal(l.journal.read(scope,q.order).status,'intent');
    l.state.raw=rawItem();l.state.now=1030;l.state.mono=30000;
    await assert.rejects(l.coordinator.markUncertain(context,l.page.handle,q),{code:'QUOTE_REFRESH'});
    assert.equal(l.coordinator.cancelIntent(scope,q.order).status,'cancelled');
  }finally{l.close();}
  const r=await lab();try{
    const q=await r.coordinator.issue(context,r.page.handle,r.selected);await r.coordinator.recordIntent(context,r.page.handle,q);
    r.registry.replace('r2',[{...entry,nativeDeliveryEligible:false}]);
    await assert.rejects(r.coordinator.markUncertain(context,r.page.handle,q),{code:'QUOTE_REFRESH'});
    assert.equal(r.journal.read(scope,q.order).status,'intent');
  }finally{r.close();}
});
test('restart cannot authorize new marker; uncertain order keeps accepting late role evidence',async()=>{
  const l=await lab();try{
    const q=await l.coordinator.issue(context,l.page.handle,l.selected);await l.coordinator.recordIntent(context,l.page.handle,q);
    const restarted=l.make();await assert.rejects(restarted.markUncertain(context,l.page.handle,q),{code:'QUOTE_REFRESH'});
    assert.equal(new RecoveryInbox({journal:l.journal,clock:()=>l.state.now}).start(scope).items[0].order,q.order);
    assert.equal((await l.coordinator.markUncertain(context,l.page.handle,q)).status,'uncertain');
    assert.equal((await l.coordinator.markUncertain(context,l.page.handle,q)).changed,false);
    l.state.now=1120;l.state.mono=120000;
    await assert.rejects(l.coordinator.markUncertain(context,l.page.handle,q),{code:'QUOTE_REFRESH'});
    const reports=events(q);
    assert.equal(l.journal.observe(scope,q.order,projected(reports.payment,policy)).status,'paid');
    assert.equal(l.journal.observe(scope,q.order,projected(reports.delivery,policy)).status,'delivered');
  }finally{l.close();}
});
test('completed scoped cancellation is stable before and after compaction and coordinator restart',async()=>{
  const l=await lab();try{
    const q=await l.coordinator.issue(context,l.page.handle,l.selected);
    await l.coordinator.recordIntent(context,l.page.handle,q);
    assert.deepEqual(l.coordinator.cancelIntent(scope,q.order),{status:'cancelled',changed:true});
    assert.deepEqual(l.coordinator.cancelIntent(scope,q.order),{status:'cancelled',changed:false});
    assert.equal(l.journal.compact(scope,q.order),true);
    const cancelled=l.journal.read(scope,q.order);
    assert.deepEqual(cancelled,{quote:null,status:'cancelled',progress:null,compacted:true,revision:2});
    assert.deepEqual(l.coordinator.cancelIntent(scope,q.order),{status:'cancelled',changed:false});
    assert.deepEqual(l.make().cancelIntent(scope,q.order),{status:'cancelled',changed:false});
    assert.throws(()=>l.coordinator.cancelIntent({...scope,account:'124'},q.order),{code:'QUOTE_REFRESH'});
    assert.deepEqual(l.journal.read(scope,q.order),cancelled);

    // Existing unresolved or differently completed orders are not reported as
    // cancelled. Their verified history remains exactly as before the request.
    const f=fixture(scope.account,'other-order','other-asset'),reports=events(f.quote);
    l.journal.record(f.scope,f.quote,f.quote,f.issued,()=>f.now);
    for(const item of [reports.submission,reports.payment]){
      applyEvent(l.journal,f,item);
      const before=l.journal.read(f.scope,f.quote.order);
      assert.throws(()=>l.coordinator.cancelIntent(f.scope,f.quote.order));
      assert.deepEqual(l.journal.read(f.scope,f.quote.order),before);
    }
    applyEvent(l.journal,f,reports.delivery);l.journal.compact(f.scope,f.quote.order);
    const delivered=l.journal.read(f.scope,f.quote.order);
    assert.throws(()=>l.coordinator.cancelIntent(f.scope,f.quote.order),{code:'QUOTE_REFRESH'});
    assert.deepEqual(l.journal.read(f.scope,f.quote.order),delivered);
  }finally{l.close();}
});
test('cancelled quote fetch cannot produce a new server-owned quote',async()=>{
  const l=await lab();try{
    let started,late;const launched=new Promise(res=>{started=res;});
    l.state.read=()=>{started();return new Promise(res=>{late=res;});};
    const controller=new AbortController(),pending=l.coordinator.issue(context,l.page.handle,l.selected,{signal:controller.signal});
    await launched;controller.abort();await assert.rejects(pending,{code:'QUOTE_REFRESH'});late(l.state.raw);
    l.state.read=null;assert.equal((await l.coordinator.issue(context,l.page.handle,l.selected)).order,'server-order-1');
  }finally{l.close();}
});
test('ordinary retained review quotas are account-owned and recover after release',async()=>{
  const l=await lab();const otherContext={...context,scope:{...scope,account:'124'}};let otherView;
  try{
    otherView=await l.market.start(otherContext);
    const reviews=[];
    // A fixed synthetic review queue exercises the documented local quota.
    for(let i=0;i<16;i++)reviews.push(await l.coordinator.issue(context,l.page.handle,l.selected));
    await assert.rejects(l.coordinator.issue(context,l.page.handle,l.selected),{code:'QUOTE_REFRESH'});
    const other=await l.coordinator.issue(otherContext,otherView.handle,otherView.catalog.rows[0]);
    assert.equal(other.scope.account,otherContext.scope.account);
    // This trusted fixture never handed off its first review. Retiring its
    // exact ephemeral lease frees one slot without changing either journal.
    assert.equal(l.coordinator.discardUndelivered(context,l.page.handle,reviews[0]),true);
    const renewed=await l.coordinator.issue(context,l.page.handle,l.selected);
    assert.equal(renewed.scope.account,scope.account);
    assert.equal(l.journal.read(scope,renewed.order),null);
    assert.equal(l.journal.read(otherContext.scope,other.order),null);
    l.state.now=1030;l.state.mono=30000;
    assert.equal((await l.coordinator.issue(context,l.page.handle,l.selected)).scope.account,scope.account);
  }finally{if(otherView)l.market.close(otherContext,otherView.handle);l.close();}
});

test('independent account rereads retain their own slots until injected work settles',async()=>{
  const l=await lab();const otherContext={...context,scope:{...scope,account:'124'}};
  let otherView,first,second;const held=[];
  try{
    otherView=await l.market.start(otherContext);
    let bothStarted;const started=new Promise(resolve=>{bothStarted=resolve;});
    l.state.read=()=>new Promise(resolve=>{held.push(resolve);if(held.length===2)bothStarted();});
    const controller=new AbortController();
    first=l.coordinator.issue(context,l.page.handle,l.selected,{signal:controller.signal});first.catch(()=>{});
    second=l.coordinator.issue(context,l.page.handle,l.selected);second.catch(()=>{});
    await started;
    // Ordinary cancellation abandons only the first caller; the injected
    // operation has not settled, so the owner still holds its two slots.
    controller.abort();await assert.rejects(first,{code:'QUOTE_REFRESH'});
    l.state.read=null;
    await assert.rejects(l.coordinator.issue(context,l.page.handle,l.selected),{code:'QUOTE_REFRESH'});
    assert.equal((await l.coordinator.issue(otherContext,otherView.handle,otherView.catalog.rows[0])).scope.account,otherContext.scope.account);
    held[0](l.state.raw);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal((await l.coordinator.issue(context,l.page.handle,l.selected)).scope.account,scope.account);
    held[1](l.state.raw);
    assert.equal((await second).scope.account,scope.account);
  }finally{
    for(const settle of held)settle(l.state.raw);
    await Promise.allSettled([first,second]);
    if(otherView)l.market.close(otherContext,otherView.handle);l.close();
  }
});
test('ordinary account lifecycle retires owned quotes and cancels pending rereads',async()=>{
  const l=await lab(),owner={...policy,account:scope.account},otherContext={...context,scope:{...scope,account:'124'}};
  let otherView,reopened,first,second;const held=[];
  try{
    otherView=await l.market.start(otherContext);
    const previous=await l.coordinator.issue(context,l.page.handle,l.selected);
    const other=await l.coordinator.issue(otherContext,otherView.handle,otherView.catalog.rows[0]);
    let bothStarted;const started=new Promise(resolve=>{bothStarted=resolve;});
    l.state.read=(_,signal)=>new Promise(resolve=>{held.push({resolve,signal});if(held.length===2)bothStarted();});
    first=l.coordinator.issue(context,l.page.handle,l.selected);first.catch(()=>{});
    second=l.coordinator.issue(context,l.page.handle,l.selected);second.catch(()=>{});
    await started;
    l.market.logout(owner);
    assert.equal(l.coordinator.logout(owner),true);
    await Promise.all([assert.rejects(first,{code:'QUOTE_REFRESH'}),assert.rejects(second,{code:'QUOTE_REFRESH'})]);
    assert.ok(held.every(read=>read.signal.aborted));
    assert.equal(l.coordinator.discardUndelivered(context,l.page.handle,previous),false);
    l.state.read=null;
    reopened=await l.market.start(context);
    // The local host has opened a fresh view. Cancelled old operations still
    // hold their occupied slots until the synthetic dependency has settled.
    await assert.rejects(l.coordinator.issue(context,reopened.handle,reopened.catalog.rows[0]),{code:'QUOTE_REFRESH'});
    assert.equal((await l.coordinator.recordIntent(otherContext,otherView.handle,other)).status,'intent');
    for(const read of held)read.resolve(l.state.raw);
    await new Promise(resolve=>setImmediate(resolve));
    const renewed=await l.coordinator.issue(context,reopened.handle,reopened.catalog.rows[0]);
    assert.equal(renewed.scope.account,scope.account);
    assert.equal(l.journal.read(scope,previous.order),null);
    assert.equal(l.journal.read(scope,renewed.order),null);
    assert.equal(l.journal.read(otherContext.scope,other.order).status,'intent');
  }finally{
    for(const read of held)read.resolve(l.state.raw);
    await Promise.allSettled([first,second]);
    if(otherView)l.market.close(otherContext,otherView.handle);
    if(reopened)l.market.close(context,reopened.handle);
    l.close();
  }
});
test('clock correction or expiry during fresh read cannot extend commitment',async()=>{
  const l=await lab();try{
    const q=await l.coordinator.issue(context,l.page.handle,l.selected);
    l.state.read=()=>{l.state.quoteNow=1030;l.state.quoteMono=30000;return l.state.raw;};
    await assert.rejects(l.coordinator.recordIntent(context,l.page.handle,q),{code:'QUOTE_REFRESH'});
    assert.equal(l.journal.read(scope,q.order),null);
    l.state.read=null;l.state.quoteNow=1000;l.state.quoteMono=0;
    await assert.rejects(l.coordinator.recordIntent(context,l.page.handle,q),{code:'QUOTE_REFRESH'});
    const fresh=await l.coordinator.issue(context,l.page.handle,l.selected);
    assert.notEqual(fresh.order,q.order);
    assert.equal((await l.coordinator.recordIntent(context,l.page.handle,fresh)).status,'intent');
  }finally{l.close();}
});
test('an observed clock correction retires an outstanding review while another valid view remains usable',async()=>{
  const l=await lab();try{
    const q=await l.coordinator.issue(context,l.page.handle,l.selected);
    const otherContext={...context,scope:{...scope,account:'124'}};
    const otherView=await l.market.start(otherContext);
    const other=await l.coordinator.issue(otherContext,otherView.handle,otherView.catalog.rows[0]);
    l.state.now=1001;l.state.mono=1000;
    let launched,finish;
    const started=new Promise(resolve=>{launched=resolve;});
    l.state.read=()=>{launched();return new Promise(resolve=>{finish=resolve;});};
    const pending=l.coordinator.recordIntent(context,l.page.handle,q);pending.catch(()=>{});
    await started;
    l.state.quoteNow=1000;l.state.quoteMono=0;
    await assert.rejects(l.coordinator.recordIntent(context,l.page.handle,q),{code:'QUOTE_REFRESH'});
    l.state.quoteNow=1001;l.state.quoteMono=1000;finish(l.state.raw);
    await assert.rejects(pending,{code:'QUOTE_REFRESH'});l.state.read=null;
    assert.equal(l.journal.read(scope,q.order),null);
    await assert.rejects(l.coordinator.recordIntent(context,l.page.handle,q),{code:'QUOTE_REFRESH'});
    const renewed=await l.coordinator.issue(context,l.page.handle,l.selected);
    assert.notEqual(renewed.order,q.order);
    assert.equal((await l.coordinator.recordIntent(otherContext,otherView.handle,other)).status,'intent');
    assert.equal(l.coordinator.cancelIntent(otherContext.scope,other.order).status,'cancelled');
    assert.equal((await l.coordinator.recordIntent(context,l.page.handle,renewed)).status,'intent');
    l.market.close(otherContext,otherView.handle);
  }finally{l.close();}
});
test('an invalid quote clock requires a new review even after the clock is valid again',async()=>{
  const l=await lab();try{
    const q=await l.coordinator.issue(context,l.page.handle,l.selected);
    await l.coordinator.recordIntent(context,l.page.handle,q);
    l.state.quoteMono=NaN;
    await assert.rejects(l.coordinator.markUncertain(context,l.page.handle,q),{code:'QUOTE_REFRESH'});
    l.state.quoteMono=0;
    await assert.rejects(l.coordinator.markUncertain(context,l.page.handle,q),{code:'QUOTE_REFRESH'});
    assert.equal(l.journal.read(scope,q.order).status,'intent');
    assert.equal(l.coordinator.cancelIntent(scope,q.order).status,'cancelled');
    const next=await l.coordinator.issue(context,l.page.handle,l.selected);
    assert.equal((await l.coordinator.recordIntent(context,l.page.handle,next)).status,'intent');
  }finally{l.close();}
});
test('cancelled local quote and confirmation stop before publishing or committing new state',async()=>{
  const l=await lab();try{
    const quoteAbort=new AbortController();l.state.feeRead=()=>quoteAbort.abort();
    await assert.rejects(l.coordinator.issue(context,l.page.handle,l.selected,{signal:quoteAbort.signal}),{code:'QUOTE_REFRESH'});
    assert.equal(l.journal.read(scope,'server-order-1'),null);
    l.state.feeRead=null;
    const q=await l.coordinator.issue(context,l.page.handle,l.selected);
    const confirmAbort=new AbortController();l.state.feeRead=()=>confirmAbort.abort();
    await assert.rejects(l.coordinator.recordIntent(context,l.page.handle,q,{signal:confirmAbort.signal}),{code:'QUOTE_REFRESH'});
    assert.equal(l.journal.read(scope,q.order),null);
    // Cancellation at the final journal freshness read leaves the insert
    // rolled back (the first callback precedes BEGIN IMMEDIATE).
    const intentAbort=new AbortController();let reads=0;
    l.state.feeRead=()=>{l.state.clockRead=()=>{if(++reads===2)intentAbort.abort();};};
    await assert.rejects(l.coordinator.recordIntent(context,l.page.handle,q,{signal:intentAbort.signal}));
    l.state.feeRead=null;l.state.clockRead=null;
    assert.equal(intentAbort.signal.aborted,true);assert.equal(l.journal.read(scope,q.order),null);
    await l.coordinator.recordIntent(context,l.page.handle,q);
    // Cancellation at the marker's commitment gate also keeps the observed
    // journal state at intent; a later fresh ordinary request can continue.
    const markerAbort=new AbortController();l.state.feeRead=()=>{l.state.clockRead=()=>markerAbort.abort();};
    await assert.rejects(l.coordinator.markUncertain(context,l.page.handle,q,{signal:markerAbort.signal}));
    l.state.feeRead=null;l.state.clockRead=null;
    assert.equal(markerAbort.signal.aborted,true);assert.equal(l.journal.read(scope,q.order).status,'intent');
    assert.equal((await l.coordinator.markUncertain(context,l.page.handle,q)).status,'uncertain');
  }finally{l.close();}
});
test('scope-bound recovery with no local IDs: page, restart, terminal exclusion, no private values',()=>{
  const journal=new Journal(':memory:',labPolicy);try{
    const a=fixture('123','a','asset-a'),b=fixture('123','b','asset-b'),c=fixture('123','c','asset-c'),other=fixture('124','x','asset-x');
    for(const f of [a,b,c,other])journal.record(f.scope,f.quote,f.quote,f.issued,()=>f.now);
    applyEvent(journal,b,events(b.quote).submission);applyEvent(journal,c,events(c.quote).cancel);
    let now=1000;const inbox=new RecoveryInbox({journal,clock:()=>now});
    const first=inbox.start(scope,1);assert.deepEqual(first.items,[{order:'a',status:'intent',revision:0}]);assert.ok(first.continuation);
    assert.throws(()=>inbox.next(other.scope,first.continuation),{code:'RECOVERY_REFRESH'});
    const next=inbox.next(scope,first.continuation);assert.deepEqual(next.items,[{order:'b',status:'uncertain',revision:1}]);assert.equal(next.complete,true);
    assert.throws(()=>inbox.next(scope,first.continuation),{code:'RECOVERY_REFRESH'});
    const restarted=new RecoveryInbox({journal,clock:()=>now});assert.equal(restarted.start(scope).items.length,2);
    assert.doesNotMatch(JSON.stringify(restarted.start(scope)),/asset-a|private_binding|quote|registry/);
    const expired=inbox.start(scope,1);now=1120;assert.throws(()=>inbox.next(scope,expired.continuation),{code:'RECOVERY_REFRESH'});
    assert.equal(restarted.start({account:'125',collection:'456'}).items.length,0);
  }finally{journal.close();}
});

test('recovery lease does not slide across pages and invalid or backward clocks revoke pending cursors',()=>{
  const journal=new Journal(':memory:',labPolicy);try{
    for(const name of ['a','b','c']){const f=fixture('123',name,'asset-'+name);journal.record(f.scope,f.quote,f.quote,f.issued,()=>f.now);}
    let now=1000,mono=0;const inbox=new RecoveryInbox({journal,clock:()=>now,monotonic:()=>mono});
    let page=inbox.start(scope,1);now=1010;mono=119000;
    page=inbox.next(scope,page.continuation);assert.equal(page.items[0].order,'b');
    mono=120000;assert.throws(()=>inbox.next(scope,page.continuation),{code:'RECOVERY_REFRESH'});
    page=inbox.start(scope,1);now=1011;mono=120001;
    const forward=inbox.next(scope,page.continuation);now=1010;
    assert.throws(()=>inbox.next(scope,forward.continuation),{code:'RECOVERY_REFRESH'});
    now=1011;assert.throws(()=>inbox.next(scope,forward.continuation),{code:'RECOVERY_REFRESH'});
    page=inbox.start(scope,1);mono=120000;assert.throws(()=>inbox.next(scope,page.continuation),{code:'RECOVERY_REFRESH'});
    mono=120001;assert.throws(()=>inbox.next(scope,page.continuation),{code:'RECOVERY_REFRESH'});
    page=inbox.start(scope,1);now=NaN;assert.throws(()=>inbox.next(scope,page.continuation),{code:'RECOVERY_REFRESH'});
    now=1012;assert.throws(()=>inbox.next(scope,page.continuation),{code:'RECOVERY_REFRESH'});
    assert.equal(inbox.start(scope).items.length,3);
  }finally{journal.close();}
});

test('recovery cursor quotas and close/logout are independent for each authenticated account and scope',()=>{
  const journal=new Journal(':memory:',labPolicy);try{
    const scopes=[scope,{...scope,collection:'457'},{...scope,account:'124'},{...scope,account:'125'},{...scope,account:'126'},{...scope,account:'127'}];
    for(const [i,bound] of scopes.entries())for(const j of [1,2]){const f=fixture(bound.account,`order-${i}-${j}`,`asset-${i}-${j}`,bound.collection);journal.record(f.scope,f.quote,f.quote,f.issued,()=>f.now);}
    const inbox=new RecoveryInbox({journal,clock:()=>1000,monotonic:()=>0});
    const a=Array.from({length:4},()=>inbox.start(scope,1));
    assert.throws(()=>inbox.start(scopes[1],1),{code:'RECOVERY_REFRESH'});
    const b=Array.from({length:4},()=>inbox.start(scopes[2],1));
    assert.equal(inbox.close(scopes[2],a[0].continuation),false);assert.equal(inbox.close(scopes[1],a[0].continuation),false);
    assert.equal(inbox.close(scope,a[0].continuation),true);assert.equal(inbox.close(scope,a[0].continuation),false);
    assert.throws(()=>inbox.next(scope,a[0].continuation),{code:'RECOVERY_REFRESH'});
    const sameAccountOtherCollection=inbox.start(scopes[1],1);
    for(const bound of scopes.slice(3,5))for(let i=0;i<4;i++)inbox.start(bound,1);
    assert.throws(()=>inbox.start(scopes[5],1),{code:'RECOVERY_REFRESH'});
    assert.equal(inbox.logout(scope.account),4);
    assert.throws(()=>inbox.next(scopes[1],sameAccountOtherCollection.continuation),{code:'RECOVERY_REFRESH'});
    assert.throws(()=>inbox.next(scope,a[1].continuation),{code:'RECOVERY_REFRESH'});
    assert.equal(inbox.next(scopes[2],b[0].continuation).complete,true);
    assert.ok(inbox.start(scopes[5],1).continuation);
    assert.equal(inbox.start(scope).items.length,2);
  }finally{journal.close();}
});
