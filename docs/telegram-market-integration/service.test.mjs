import {test} from 'node:test';
import assert from 'node:assert/strict';
import {CatalogSessions} from './catalog-adapter.mjs';
import {CanonicalRegistry} from './canonical-registry.mjs';
import {Journal} from './journal.mjs';
import {QuoteCoordinator,RecoveryInbox} from './quote-coordinator.mjs';
import {ReferenceReadService} from './service.mjs';
import {wireReadRequest} from './wire.mjs';
import {fixture,labPolicy} from './test-fixtures.mjs';

const scope={account:'123',collection:'456'},collectionAddress='synthetic-collection';
const context={...labPolicy,scope,collectionAddress,registryRevision:'r1',query:'all'};
const caps={preview:true,orders:true};
const clock=()=>1000,monotonic=()=>0;
const item=n=>({address:`synthetic-item-${n}`,collectionAddress,kind:'OffchainNft',ownerAddress:'private-owner',actualOwnerAddress:'private-owner',sale:{type:'FixPriceSale',contractType:'offchain',currency:'TON',contractAddress:null,fullPrice:'1000000001',marketplaceFee:'1',marketplaceFeeAddress:'private-fee',royaltyAmount:'2',royaltyAddress:'private-royalty',version:`private-${n}`}});

function lab({orderFactory=()=> 'synthetic-order'}={}) {
  const entries=Array.from({length:101},(_,i)=>({providerAsset:`provider-${i+1}`,collection:'456',collectionAddress,gift:`SyntheticGift-${i+1}`,aliases:[item(i+1).address],nativeDeliveryEligible:true,priceUnit:'nano'}));
  const registry=new CanonicalRegistry({policy:labPolicy,revision:'r1',entries});
  let fetches=0;
  const market=new CatalogSessions({policy:labPolicy,registry,clock,monotonic,fetchPage:({after})=>{
    fetches++;
    const offset=after===null?0:Number(after.slice(7)),end=Math.min(101,offset+50);
    return JSON.stringify({success:true,response:{items:Array.from({length:end-offset},(_,i)=>item(offset+i+1)),cursor:end===101?null:`offset-${end}`}});
  }});
  const journal=new Journal(':memory:',labPolicy);
  const quotes=new QuoteCoordinator({catalogSessions:market,journal,clock,monotonic,orderFactory,fixtureFee:()=> '23',readItem:()=>item(101)});
  const recovery=new RecoveryInbox({journal,clock,monotonic});
  const config={catalogSessions:market,quoteCoordinator:quotes,journal,recoveryInbox:recovery,policy:labPolicy,clock,recoveryLimit:1};
  const make=(capabilities,overrides={})=>new ReferenceReadService({...config,capabilities,...overrides});
  const service=make(caps),read=(kind,body,request='request-1',overrides={})=>service.read({kind,request,context,raw:wireReadRequest(caps,kind,request,scope,body),...overrides});
  return {market,journal,quotes,recovery,service,make,read,fetches:()=>fetches,rotate:revision=>registry.replace(revision,entries)};
}
function reply(result,kind,request='request-1') {
  assert.equal(result.status,'ok');assert.equal(Object.isFrozen(result),true);
  const envelope=JSON.parse(result.wire);
  assert.equal(envelope.kind,kind);assert.equal(envelope.request,request);assert.deepEqual(envelope.scope,scope);
  return envelope.body;
}

test('all four reference reads compose an ordinary synthetic flow',async()=>{
  const l=lab();let handle;
  try {
    const start=reply(await l.read('catalog-request',{handle:null,continuation:null}),'catalog-window');
    handle=start.handle;assert.equal(start.catalog.rows.length,100);assert.equal(start.complete,false);
    const second=reply(await l.read('catalog-request',{handle,continuation:start.continuation},'next'),'catalog-window','next');
    assert.equal(second.complete,true);assert.equal(second.catalog.rows.length,1);
    const shown=second.catalog.rows[0];assert.equal(shown.gift,'SyntheticGift-101');
    const response=await l.read('quote-request',{handle,gift:shown.gift,version:shown.version});
    assert.doesNotMatch(response.wire,/private-|synthetic-item|providerVersion/);
    const quote=reply(response,'quote');assert.equal(quote.total,'1000000024');
    assert.deepEqual(quote.listing,shown);assert.equal(l.journal.read(scope,quote.order),null);
    assert.deepEqual(await l.read('status-request',{order:quote.order}),{status:'missing',wire:null});
    // Fixture-only setup through the existing coordinator, outside the read
    // service, verifies status/recovery without adding any payment route.
    await l.quotes.recordIntent(context,handle,quote);
    const f=fixture(scope.account,'another-order','another-asset');
    l.journal.record(f.scope,f.quote,f.quote,f.issued,()=>f.now);
    const before=l.journal.read(scope,quote.order);
    const state=reply(await l.read('status-request',{order:quote.order}),'status');
    assert.equal(state.status,'intent');assert.equal(state.order,quote.order);
    const inbox=reply(await l.read('recovery-request',{continuation:null}),'recovery');
    assert.equal(inbox.complete,false);assert.equal(inbox.items.length,1);
    const last=reply(await l.read('recovery-request',{continuation:inbox.continuation}),'recovery');
    assert.equal(last.complete,true);assert.equal(last.continuation,null);
    assert.deepEqual([...inbox.items,...last.items].map(x=>x.order),['another-order','synthetic-order']);
    assert.deepEqual(l.journal.read(scope,quote.order),before);
  }finally{if(handle)l.market.close(context,handle);l.journal.close();}
});

test('ordinary disabled, unsupported and cancelled reads do not call the catalog',async()=>{
  const l=lab();try{
    const call={kind:'catalog-request',request:'first',context,raw:wireReadRequest(caps,'catalog-request','first',scope,{handle:null,continuation:null})};
    assert.deepEqual(await l.make({}).read(call),{status:'rejected',wire:null});
    assert.deepEqual(await l.service.read({...call,kind:'unsupported'}),{status:'rejected',wire:null});
    const controller=new AbortController();controller.abort();
    assert.deepEqual(await l.service.read({...call,signal:controller.signal}),{status:'cancelled',wire:null});
    assert.equal(l.fetches(),0);
    const otherScope={...scope,account:'124'};
    assert.deepEqual(await l.service.read({...call,context:{...context,scope:otherScope}}),{status:'rejected',wire:null});
    assert.deepEqual(await l.service.read(null),{status:'rejected',wire:null});
    assert.equal(l.fetches(),0);
  }finally{l.journal.close();}
});

test('ordinary service configuration and environment routing are consistent',async()=>{
  const l=lab(),other=lab();try{
    assert.throws(()=>new ReferenceReadService(null),/reference read configuration/);
    assert.throws(()=>l.make(caps,{catalogSessions:{}}),/reference read configuration/);
    assert.throws(()=>l.make(caps,{quoteCoordinator:{}}),/reference read configuration/);
    assert.throws(()=>l.make(caps,{policy:{...labPolicy,network:'other-lab'}}),/reference read configuration/);
    assert.throws(()=>l.make(caps,{journal:other.journal}),/reference read configuration/);
    assert.throws(()=>l.make(caps,{recoveryInbox:other.recovery}),/reference read configuration/);
    for(const [dependency,method] of [[l.market,'start'],[l.journal,'read'],[l.quotes,'discardUndelivered'],[l.recovery,'close']]){
      Object.defineProperty(dependency,method,{value:undefined,configurable:true});
      try{assert.throws(()=>l.make(caps),/reference read configuration/);}
      finally{delete dependency[method];}
    }
    assert.deepEqual(await l.read('status-request',{order:'unknown-order'},'status',{context:{...context,network:'other-lab'}}),{status:'rejected',wire:null});
    assert.deepEqual(await l.read('recovery-request',{continuation:null},'recovery',{context:{...context,profile:'other-profile'}}),{status:'rejected',wire:null});
    // Recovery does not depend on the catalog revisions or current offer.
    const inbox=reply(await l.read('recovery-request',{continuation:null},'recovery',{context:{...context,registryRevision:'older-revision'}}),'recovery','recovery');
    assert.deepEqual(inbox.items,[]);
    assert.equal(l.fetches(),0);
  }finally{l.journal.close();other.journal.close();}
});

test('ordinary undelivered quote cleanup permits a new review without retained orphan lease',async()=>{
  const fixtureIds=['retained-order','discarded-order','discarded-order','discarded-order'];
  const l=lab({orderFactory:()=>fixtureIds.shift()});let handle;
  try{
    const start=reply(await l.read('catalog-request',{handle:null,continuation:null}),'catalog-window');
    handle=start.handle;
    const last=reply(await l.read('catalog-request',{handle,continuation:start.continuation},'next'),'catalog-window','next');
    const row=last.catalog.rows[0], body={handle,gift:row.gift,version:row.version};
    const retained=reply(await l.read('quote-request',body,'retained'),'quote','retained');
    assert.equal(retained.order,'retained-order');
    const aborter=new AbortController();
    const cancelled=l.make(caps,{clock:()=>{aborter.abort();return clock();}});
    const quoteRaw=wireReadRequest(caps,'quote-request','quote-cancel',scope,body);
    assert.deepEqual(await cancelled.read({kind:'quote-request',request:'quote-cancel',context,raw:quoteRaw,signal:aborter.signal}),{status:'cancelled',wire:null});
    const unavailable=l.make(caps,{clock:()=>{throw Error('clock temporarily unavailable');}});
    assert.deepEqual(await unavailable.read({kind:'quote-request',request:'quote-cancel',context,raw:quoteRaw}),{status:'unavailable',wire:null});
    const quote=reply(await l.read('quote-request',body,'quote'),'quote','quote');
    assert.equal(quote.order,'discarded-order');
    assert.equal(l.journal.read(scope,quote.order),null);
    // The independently handed-off quote remains usable by the synthetic
    // fixture coordinator after a later quote was cleaned up. Neither read
    // has written an order.
    assert.equal(l.journal.read(scope,retained.order),null);
    assert.equal((await l.quotes.recordIntent(context,handle,retained)).status,'intent');
  }finally{if(handle)l.market.close(context,handle);l.journal.close();}
});

test('a selection from an ordinarily closed catalog view requires refresh',async()=>{
  const l=lab();let handle;
  try{
    const start=reply(await l.read('catalog-request',{handle:null,continuation:null}),'catalog-window');
    handle=start.handle;const row=start.catalog.rows[0];
    assert.equal(l.market.close(context,handle),true);
    assert.deepEqual(await l.read('quote-request',{handle,gift:row.gift,version:row.version}),{status:'refresh',wire:null});
  }finally{if(handle)l.market.close(context,handle);l.journal.close();}
});

test('trusted account logout cleans local views, quotes and recovery without changing durable history',async()=>{
  let sequence=0;const l=lab({orderFactory:()=>`logout-quote-${++sequence}`});
  const owner={...labPolicy,account:scope.account},otherContext={...context,scope:{...scope,account:'124'}};
  let first,other;
  try{
    first=await l.market.start(context);
    const last=await l.market.next(context,first.handle,first.continuation);
    const quote=await l.quotes.issue(context,first.handle,last.catalog.rows[0]);
    other=await l.market.start(otherContext);
    const otherLast=await l.market.next(otherContext,other.handle,other.continuation);
    const otherQuote=await l.quotes.issue(otherContext,other.handle,otherLast.catalog.rows[0]);
    const recorded=[];
    for(const account of [scope.account,otherContext.scope.account])for(const index of [1,2]){
      const f=fixture(account,`stored-${account}-${index}`,`asset-${account}-${index}`);
      l.journal.record(f.scope,f.quote,f.quote,f.issued,()=>f.now);
      recorded.push({scope:f.scope,order:f.quote.order,before:l.journal.read(f.scope,f.quote.order)});
    }
    const page=l.recovery.start(scope,1),otherPage=l.recovery.start(otherContext.scope,1);
    assert.equal(l.service.logout({...owner,network:'other-lab'}),false);
    assert.equal(l.service.logout(owner),true);
    assert.equal(l.service.logout(owner),true);
    assert.equal(l.market.close(context,first.handle),false);
    assert.equal(l.quotes.discardUndelivered(context,first.handle,quote),false);
    assert.equal(l.recovery.close(scope,page.continuation),false);
    assert.deepEqual(l.market.resolveSelection(otherContext,{handle:other.handle,gift:otherQuote.listing.gift,version:otherQuote.listing.version}),otherQuote.listing);
    assert.equal(l.quotes.discardUndelivered(otherContext,other.handle,otherQuote),true);
    assert.equal(l.recovery.next(otherContext.scope,otherPage.continuation).complete,true);
    for(const stored of recorded)assert.deepEqual(l.journal.read(stored.scope,stored.order),stored.before);
    assert.equal(l.recovery.start(scope).items.length,2);
  }finally{
    if(first)l.market.close(context,first.handle);
    if(other)l.market.close(otherContext,other.handle);
    l.journal.close();
  }
});

test('ordinary logout retires pending catalogue and quote response handoffs',async()=>{
  const l=lab(),owner={...labPolicy,account:scope.account},otherContext={...context,scope:{...scope,account:'124'}};
  let beforeResponse,other,first,reopened;
  const service=l.make(caps,{clock:()=>{const action=beforeResponse;beforeResponse=null;action?.();return clock();}});
  const read=(bound,kind,request,body)=>service.read({kind,request,context:bound,raw:wireReadRequest(caps,kind,request,bound.scope,body)});
  const open=(bound,request)=>read(bound,'catalog-request',request,{handle:null,continuation:null});
  try{
    const otherResult=await open(otherContext,'other');
    assert.equal(otherResult.status,'ok');other=JSON.parse(otherResult.wire).body;
    const pending=open(context,'pending');
    assert.equal(service.logout(owner),true);
    assert.deepEqual(await pending,{status:'cancelled',wire:null});
    beforeResponse=()=>assert.equal(service.logout(owner),true);
    assert.deepEqual(await open(context,'catalog-handoff'),{status:'cancelled',wire:null});
    first=reply(await open(context,'reopen'),'catalog-window','reopen');
    const last=reply(await read(context,'catalog-request','next',{handle:first.handle,continuation:first.continuation}),'catalog-window','next');
    const shown=last.catalog.rows[0];
    beforeResponse=()=>assert.equal(service.logout(owner),true);
    assert.deepEqual(await read(context,'quote-request','quote-handoff',{handle:first.handle,gift:shown.gift,version:shown.version}),{status:'cancelled',wire:null});
    assert.equal(l.journal.read(scope,'synthetic-order'),null);
    const otherLast=await read(otherContext,'catalog-request','other-next',{handle:other.handle,continuation:other.continuation});
    assert.equal(otherLast.status,'ok');assert.equal(JSON.parse(otherLast.wire).body.complete,true);
    reopened=reply(await open(context,'fresh'),'catalog-window','fresh');
    const reopenedLast=reply(await read(context,'catalog-request','fresh-next',{handle:reopened.handle,continuation:reopened.continuation}),'catalog-window','fresh-next');
    const selected=reopenedLast.catalog.rows[0];
    assert.equal(reply(await read(context,'quote-request','fresh-quote',{handle:reopened.handle,gift:selected.gift,version:selected.version}),'quote','fresh-quote').order,'synthetic-order');
  }finally{
    if(other)l.market.close(otherContext,other.handle);
    if(first)l.market.close(context,first.handle);
    if(reopened)l.market.close(context,reopened.handle);
    l.journal.close();
  }
});

test('ordinary catalogue and quote handoffs follow the current registry and view',async()=>{
  const l=lab(),current={...context,registryRevision:'r2'};
  let beforeResponse,handle;
  const service=l.make(caps,{clock:()=>{const action=beforeResponse;beforeResponse=null;action?.();return clock();}});
  const read=(bound,kind,request,body)=>service.read({kind,request,context:bound,raw:wireReadRequest(caps,kind,request,bound.scope,body)});
  const open=(bound,request)=>read(bound,'catalog-request',request,{handle:null,continuation:null});
  async function lastPage(request){
    const first=reply(await open(current,request),'catalog-window',request);
    handle=first.handle;
    return reply(await read(current,'catalog-request',request+'-next',{handle,continuation:first.continuation}),'catalog-window',request+'-next');
  }
  try{
    // A routine registry revision can arrive while a local response is
    // being prepared. Open a new view against the current revision instead.
    beforeResponse=()=>l.rotate('r2');
    assert.deepEqual(await open(context,'previous-registry'),{status:'refresh',wire:null});
    const page=await lastPage('current-registry'), row=page.catalog.rows[0];
    assert.equal(page.complete,true);
    // Closing a view during response preparation also retires its review.
    beforeResponse=()=>assert.equal(l.market.close(current,handle),true);
    assert.deepEqual(await read(current,'quote-request','closed-review',{handle,gift:row.gift,version:row.version}),{status:'refresh',wire:null});
    assert.equal(l.journal.read(scope,'synthetic-order'),null);
    const fresh=await lastPage('reopened'), selected=fresh.catalog.rows[0];
    const quote=reply(await read(current,'quote-request','current-review',{handle,gift:selected.gift,version:selected.version}),'quote','current-review');
    assert.equal(quote.order,'synthetic-order');
    assert.equal(l.journal.read(scope,quote.order),null);
  }finally{
    if(handle)l.market.close(current,handle);
    l.journal.close();
  }
});

test('ordinary catalogue cleanup retains an independently advanced window',async()=>{
  const l=lab();let handle;
  try{
    const first=await l.market.start(context);
    handle=first.handle;
    l.market.validateWindowHandoff(context,first);
    const last=await l.market.next(context,handle,first.continuation);
    assert.equal(last.complete,true);
    assert.equal(l.market.discardUndeliveredWindow(context,first),false);
    l.market.validateWindowHandoff(context,last);
    assert.equal(l.market.discardUndeliveredWindow(context,last),true);
    assert.equal(l.market.close(context,handle),false);
  }finally{
    if(handle)l.market.close(context,handle);
    l.journal.close();
  }
});

test('unavailable status lookup is distinct from an absent order',async()=>{
  const l=lab();
  assert.deepEqual(await l.read('status-request',{order:'unknown-order'}),{status:'missing',wire:null});
  l.journal.close();
  assert.deepEqual(await l.read('status-request',{order:'unknown-order'}),{status:'unavailable',wire:null});
});
