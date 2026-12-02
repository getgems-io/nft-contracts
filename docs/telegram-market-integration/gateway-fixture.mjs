// Offline request/response transcript produced by the actual reference service.
// Every source is synthetic. No network, signing or external effects.
import assert from 'node:assert/strict';
import {CatalogSessions} from './catalog-adapter.mjs';
import {CanonicalRegistry} from './canonical-registry.mjs';
import {createBoundedTransport} from './catalog-transport.mjs';
import {Journal} from './journal.mjs';
import {QuoteCoordinator,RecoveryInbox} from './quote-coordinator.mjs';
import {ReferenceReadService} from './service.mjs';
import {events,projected} from './test-fixtures.mjs';
import {wireReadRequest} from './wire.mjs';

const scope={account:'123',collection:'456'}, collectionAddress='synthetic-collection';
const policy={domain:'lab',network:'synthetic',profile:'offchain-native'};
const context={...policy,scope,collectionAddress,registryRevision:'r1',query:'all'};
const capabilities={preview:true,orders:true}, clock=()=>1000, monotonic=()=>0;
const order='synthetic-fixture-order';
const rows=101;
const item=n=>({address:`synthetic-item-${n}`,collectionAddress,kind:'OffchainNft',ownerAddress:'synthetic-owner',actualOwnerAddress:'synthetic-owner',sale:{type:'FixPriceSale',contractType:'offchain',currency:'TON',contractAddress:null,fullPrice:'1000000001',marketplaceFee:'1',marketplaceFeeAddress:'synthetic-fee',royaltyAmount:'2',royaltyAddress:'synthetic-royalty',version:`synthetic-version-${n}`}});
const entries=Array.from({length:rows},(_,i)=>({providerAsset:`synthetic-provider-${i+1}`,collection:'456',collectionAddress,gift:`SyntheticGift-${i+1}`,aliases:[item(i+1).address],nativeDeliveryEligible:true,priceUnit:'nano'}));
const registry=new CanonicalRegistry({policy,revision:'r1',entries});
const fetchPage=createBoundedTransport({request:descriptor=>{
  assert.equal(descriptor.method,'GET');
  // Parse the locally generated descriptor; no request is sent.
  const search=new URL('https://example.invalid'+descriptor.path).searchParams;
  const start=search.has('after')?Number(search.get('after').slice(7)):0;
  assert.ok(Number.isInteger(start)&&start>=0&&start<rows);
  const end=Math.min(rows,start+50);
  const items=Array.from({length:end-start},(_,i)=>item(start+i+1));
  const response=JSON.stringify({success:true,response:{items,cursor:end===rows?null:`offset-${end}`}});
  return {status:200,contentType:'application/json',redirected:false,body:(async function*(){yield Buffer.from(response);})()};
}});
const market=new CatalogSessions({policy,fetchPage,registry,clock,monotonic});
const journal=new Journal(':memory:',policy);
const coordinator=new QuoteCoordinator({catalogSessions:market,journal,readItem:descriptor=>{
  assert.equal(descriptor.address,'synthetic-item-101');
  return item(101);
},fixtureFee:()=> '23',clock,monotonic,orderFactory:()=>order});
const recovery=new RecoveryInbox({journal,clock,monotonic});
const service=new ReferenceReadService({catalogSessions:market,quoteCoordinator:coordinator,journal,recoveryInbox:recovery,policy,capabilities,clock});
const transcript=[];
let handle=null;

async function exchange(kind,request,body) {
  const raw=wireReadRequest(capabilities,kind,request,scope,body);
  const before=journal.read(scope,order);
  const result=await service.read({kind,request,context,raw});
  assert.equal(result.status,'ok');
  assert.equal(journal.read(scope,order)?.status,before?.status);
  assert.deepEqual(journal.read(scope,order),before);
  assert.equal(typeof result.wire,'string');
  const decoded=JSON.parse(result.wire);
  assert.equal(decoded.request,request);
  assert.deepEqual(decoded.scope,scope);
  transcript.push(raw,result.wire);
  return decoded.body;
}

try {
  const first=await exchange('catalog-request','catalog-start',{handle:null,continuation:null});
  handle=first.handle;
  assert.equal(first.catalog.rows.length,100);
  assert.equal(first.complete,false);
  const next=await exchange('catalog-request','catalog-next',{handle,continuation:first.continuation});
  assert.equal(next.handle,handle);
  assert.equal(next.complete,true);
  assert.equal(next.catalog.rows.length,1);
  const selected=next.catalog.rows[0];
  assert.equal(selected.gift,'SyntheticGift-101');
  const quote=await exchange('quote-request','quote-1',{handle,gift:selected.gift,version:selected.version});
  assert.deepEqual(quote.listing,selected);
  assert.equal(quote.order,order);
  assert.equal(quote.fee,'23');
  assert.equal(quote.total,'1000000024');
  assert.equal(journal.read(scope,order),null);

  // The quote is not yet a recorded order. Missing status is a local service
  // outcome, not a fabricated wire status or delivery claim.
  const missingRequest='status-before-intent';
  const missing=await service.read({kind:'status-request',request:missingRequest,context,
    raw:wireReadRequest(capabilities,'status-request',missingRequest,scope,{order})});
  assert.deepEqual(missing,{status:'missing',wire:null});
  assert.equal(journal.read(scope,order),null);

  // Fixture-only state changes, separate from the reference read service.
  // The typed observations below are synthetic, not delivery/payment evidence.
  assert.equal((await coordinator.recordIntent(context,handle,quote)).status,'intent');
  assert.equal((await coordinator.markUncertain(context,handle,quote)).status,'uncertain');
  const reports=events(quote);
  assert.equal(journal.observe(scope,order,projected(reports.payment,policy)).status,'paid');

  const unresolved=await exchange('recovery-request','recovery-1',{continuation:null});
  assert.equal(unresolved.complete,true);
  assert.deepEqual(unresolved.items,[{order,status:'paid',revision:2}]);
  const paid=await exchange('status-request','status-1',{order:unresolved.items[0].order});
  assert.equal(paid.status,'paid');
  assert.equal(paid.compacted,false);
  assert.equal(paid.revision,2);
  assert.deepEqual(paid.quote,quote);

  assert.equal(journal.observe(scope,order,projected(reports.delivery,policy)).status,'delivered');
  const delivered=await exchange('status-request','status-2',{order:paid.order});
  assert.equal(delivered.status,'delivered');
  assert.equal(delivered.compacted,false);
  assert.equal(delivered.revision,3);

  assert.equal(journal.compact(scope,order),true);
  const compacted=await exchange('status-request','status-3',{order:delivered.order});
  assert.equal(compacted.status,'delivered');
  assert.equal(compacted.revision,4);
  assert.equal(compacted.compacted,true);
  assert.equal(compacted.quote,null);
  assert.equal(compacted.progress,null);
  const empty=await exchange('recovery-request','recovery-2',{continuation:null});
  assert.equal(empty.complete,true);
  assert.deepEqual(empty.items,[]);
  assert.equal(transcript.length,16);
} finally {
  if(handle!==null)market.close(context,handle);
  journal.close();
}

// Emit nothing until the complete local scenario has passed.
for(const line of transcript)console.log(line);
