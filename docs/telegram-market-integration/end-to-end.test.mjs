import {test} from 'node:test';
import assert from 'node:assert/strict';
import {CatalogSessions} from './catalog-adapter.mjs';
import {CanonicalRegistry} from './canonical-registry.mjs';
import {createBoundedTransport} from './catalog-transport.mjs';
import {wireCatalogWindow,wireQuote,wireObservation,wireStatus,wireRecovery,wireReadRequest,decodeReadRequest} from './wire.mjs';
import {initialProgress,advance} from './reference.mjs';
import {Journal} from './journal.mjs';
import {QuoteCoordinator,RecoveryInbox} from './quote-coordinator.mjs';
import {events,projected} from './test-fixtures.mjs';

test('offline path: later window, owned quote, commitment gate, scoped recovery and native delivery',async()=>{
  const scope={account:'123',collection:'456'}, collectionAddress='synthetic-collection';
  const policy={domain:'lab',network:'synthetic',profile:'offchain-native'}, context={...policy,scope,collectionAddress,registryRevision:'r1',query:'all'};
  const caps={preview:true,orders:true};let now=1000,mono=0;
  const raw=n=>({address:`synthetic-item-${n}`,collectionAddress,kind:'OffchainNft',ownerAddress:'private-owner',actualOwnerAddress:'private-owner',sale:{type:'FixPriceSale',contractType:'offchain',currency:'TON',contractAddress:null,fullPrice:'1000000001',marketplaceFee:'1',marketplaceFeeAddress:'private-fee',royaltyAmount:'2',royaltyAddress:'private-royalty',version:`private-${n}`}});
  const entries=Array.from({length:101},(_,i)=>({providerAsset:`provider-${i+1}`,collection:'456',collectionAddress,gift:`SyntheticGift-${i+1}`,aliases:[raw(i+1).address],nativeDeliveryEligible:true,priceUnit:'nano'}));
  const registry=new CanonicalRegistry({policy,revision:'r1',entries});
  const fetchPage=createBoundedTransport({request:request=>{
    assert.equal(request.method,'GET');const params=new URL('https://example.invalid'+request.path).searchParams;
    const offset=params.has('after')?Number(params.get('after').slice(7)):0;
    const end=Math.min(101,offset+50),items=Array.from({length:end-offset},(_,i)=>raw(offset+i+1));
    const response=JSON.stringify({success:true,response:{items,cursor:end===101?null:`offset-${end}`}});
    return {status:200,contentType:'application/json',redirected:false,body:(async function*(){yield Buffer.from(response);})()};
  }});
  const market=new CatalogSessions({policy,fetchPage,registry,clock:()=>now,monotonic:()=>mono});
  const first=await market.start(context),window=await market.next(context,first.handle,first.continuation),selected=window.catalog.rows[0];
  assert.equal(first.catalog.rows.length,100);assert.equal(window.complete,true);assert.equal(selected.gift,'SyntheticGift-101');
  assert.throws(()=>wireCatalogWindow({},'request-1',first,scope,now));
  const publicWindow=wireCatalogWindow(caps,'request-2',window,scope,now);
  assert.doesNotMatch(publicWindow,/private-|synthetic-item|registryRevision|providerVersion/);
  assert.equal(JSON.parse(publicWindow).denomination.currency,'TON');
  const journal=new Journal(':memory:',policy);try {
    const coordinator=new QuoteCoordinator({catalogSessions:market,journal,readItem:descriptor=>{assert.equal(descriptor.address,'synthetic-item-101');return raw(101);},fixtureFee:()=> '23',clock:()=>now,monotonic:()=>mono,orderFactory:()=> 'order-e2e'});
    const published=JSON.parse(publicWindow).body,shown=published.catalog.rows[0];
    const request=wireReadRequest(caps,'quote-request','quote-1',scope,{handle:published.handle,gift:shown.gift,version:shown.version});
    const decoded=decodeReadRequest(request,caps,'quote-request','quote-1',scope);
    assert.deepEqual(Object.keys(decoded).sort(),['gift','handle','version']);
    const retained=market.resolveSelection(context,decoded);
    assert.deepEqual(retained,selected);assert.equal(Object.isFrozen(retained),true);
    const quote=await coordinator.issue(context,decoded.handle,retained);
    const responseQuote=JSON.parse(wireQuote(caps,'quote-1',quote,scope,retained,now)).body;
    assert.deepEqual(responseQuote.listing,retained);assert.equal(responseQuote.total,'1000000024');
    assert.equal((await coordinator.recordIntent(context,window.handle,quote)).status,'intent');
    const recovery=new RecoveryInbox({journal,clock:()=>now});
    assert.equal(JSON.parse(wireRecovery(caps,'rec-1',recovery.start(scope),scope)).body.items[0].order,quote.order);
    assert.equal((await coordinator.markUncertain(context,window.handle,quote)).status,'uncertain');
    const reports=events(quote);let progress=advance(initialProgress(),quote,reports.submission);
    for(const k of ['payment','delivery']){
      const event=reports[k],wire=wireObservation(caps,'update-'+k,progress,quote,event);
      progress=advance(progress,quote,JSON.parse(wire).body);
      assert.equal(journal.observe(scope,quote.order,projected(event,policy)).status,progress.status);
      assert.equal(JSON.parse(wireStatus(caps,'status-'+k,journal,scope,quote.order)).body.status,progress.status);
    }
    assert.equal(journal.read(scope,quote.order).status,'delivered');
    assert.equal(journal.observe(scope,quote.order,projected(reports.payment,policy)).changed,false);
    assert.equal(journal.read({account:'124',collection:'456'},quote.order),null);
    assert.equal(wireStatus(caps,'missing',journal,{account:'124',collection:'456'},quote.order),null);
    assert.equal(recovery.start(scope).items.length,0);
    assert.equal(journal.compact(scope,quote.order),true);
    const status=JSON.parse(wireStatus(caps,'done',journal,scope,quote.order)).body;
    assert.equal(status.status,'delivered');assert.equal(status.quote,null);assert.equal(status.progress,null);assert.equal(status.revision,4);
    registry.replace('r2',entries);assert.throws(()=>market.revalidate(context,window.handle,selected,raw(101)),{code:'CATALOG_REFRESH'});
    now=1120;mono=120000;assert.equal(journal.read(scope,quote.order).status,'delivered');
  }finally{journal.close();market.close(context,window.handle);}
});
