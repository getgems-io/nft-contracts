import {test} from 'node:test';
import assert from 'node:assert/strict';
import {loadPreview,revalidateListing,CatalogSessions,matchesIssuedBinding,listingFromIssuedBinding,canonicalAssetId} from './catalog-adapter.mjs';
import {CanonicalRegistry} from './canonical-registry.mjs';
import {createBoundedTransport} from './catalog-transport.mjs';

export const scope={account:'123',collection:'456'}, collectionAddress='synthetic-collection';
export function row(n=1) {
  return {address:`synthetic-nft-${n}`,collectionAddress,kind:'OffchainNft',ownerAddress:'synthetic-owner',actualOwnerAddress:'synthetic-owner',name:'Not canonical',image:'https://example.invalid/untrusted-image',sale:{type:'FixPriceSale',contractType:'offchain',currency:'TON',contractAddress:null,fullPrice:'1000000001',marketplaceFee:'1',marketplaceFeeAddress:'synthetic-fee',royaltyAmount:'2',royaltyAddress:'synthetic-royalty',version:'opaque:version,v1'}};
}
export function registry(address) {
  const n = /^synthetic-nft-([1-9][0-9]*)$/.exec(address)?.[1];
  return n ? {address,collectionAddress,collection:scope.collection,gift:`SyntheticGift-${n}`,nativeDeliveryEligible:true,priceUnit:'nano'} : null;
}
export const response=(items,cursor=null)=>JSON.stringify({success:true,response:{items,cursor}});
export const load=(fetchPage,extra={})=>loadPreview({scope,collectionAddress,fetchPage,identityByAddress:registry,clock:()=>1000,...extra});

test('two-page catalog uses canonical identity and never exports provider fields',async()=>{
  const calls=[];
  const result=await load(params=>{calls.push(params);return params.after===null?response([row(1)],'page2'):response([row(2)]);});
  assert.deepEqual(calls.map(c=>c.after),[null,'page2']);
  assert.equal(result.catalog.rows.length,2);
  assert.equal(result.catalog.rows[0].gift,'SyntheticGift-1');
  assert.equal(result.catalog.rows[0].price,'1000000001');
  assert.equal(result.bindings[0].providerVersion,'opaque:version,v1');
  assert.doesNotMatch(JSON.stringify(result.catalog),/example\.invalid|synthetic-owner|opaque:version/);
  assert.match(result.catalog.rows[0].version,/^[0-9a-f]{64}$/);
});
test('every reviewed provider binding change changes the fingerprint',async()=>{
  const base=(await load(()=>response([row()]))).catalog.rows[0].version;
  for(const change of [{fullPrice:'1000000002'},{version:'v2'},{royaltyAmount:'3'},{marketplaceFeeAddress:'other-fee'},{contractAddress:'different-contract'}]){
    const item=row(); Object.assign(item.sale,change);
    assert.notEqual((await load(()=>response([item]))).catalog.rows[0].version,base);
  }
  const changed=row(); changed.actualOwnerAddress='new-owner';
  assert.notEqual((await load(()=>response([changed]))).catalog.rows[0].version,base);
  assert.notEqual((await load(()=>response([row()]),{scope:{...scope,account:'124'}})).catalog.rows[0].version,base);
});
test('fresh re-read must preserve exact advertisement and never extend expiry',async()=>{
  const issued=await load(()=>response([row()]));
  const selected=issued.catalog.rows[0];
  const input={scope,collectionAddress,selected,issuedBinding:issued.bindings[0],raw:row(),identityByAddress:registry,now:1001};
  assert.deepEqual(revalidateListing(input).listing,selected);
  const changed=row(); changed.sale.fullPrice='1000000002';
  assert.throws(()=>revalidateListing({...input,raw:changed}));
  assert.throws(()=>revalidateListing({...input,scope:{...scope,account:'124'}}));
  assert.throws(()=>revalidateListing({...input,identityByAddress:()=>null}));
  assert.throws(()=>revalidateListing({...input,now:selected.expiresAt}));
  assert.throws(()=>revalidateListing({...input,selected:{...selected,expiresAt:selected.expiresAt+1}}));
});
test('unknown or unsupported inventory is excluded without inferring native delivery',async()=>{
  const item=row(); item.sale.currency='USDT';
  assert.deepEqual((await load(()=>response([item]))).catalog.rows,[]);
  const onchain=row(); onchain.kind='CollectionItem';
  assert.deepEqual((await load(()=>response([onchain]))).catalog.rows,[]);
  const external=row(); external.sale.type='ExternalSale';
  assert.deepEqual((await load(()=>response([external]))).catalog.rows,[]);
  assert.deepEqual((await load(()=>response([row()]),{identityByAddress:()=>null})).catalog.rows,[]);
  assert.deepEqual((await load(()=>response([row()]),{identityByAddress:a=>({...registry(a),nativeDeliveryEligible:false})})).catalog.rows,[]);
  assert.deepEqual((await load(()=>response([row()]),{identityByAddress:a=>({...registry(a),priceUnit:'unknown'})})).catalog.rows,[]);
});
test('wrong collection, conflicting identity and invalid money reject the catalog',async()=>{
  for(const change of [{fullPrice:1},{fullPrice:'01'},{fullPrice:'0'},{fullPrice:'1000000000000001'},{marketplaceFee:'1000000001'},{royaltyAmount:'-1'},{version:'a\n'}]){
    const item=row();Object.assign(item.sale,change);
    await assert.rejects(load(()=>response([item])));
  }
  await assert.rejects(load(()=>response([{...row(),collectionAddress:'different'}])));
  await assert.rejects(load(()=>response([row()]),{identityByAddress:a=>({...registry(a),gift:'<script>'})}));
  await assert.rejects(load(()=>response([row()]),{identityByAddress:a=>({...registry(a),address:'different'})}));
  await assert.rejects(load(()=>response([row(),row(2)]),{identityByAddress:a=>({...registry(a),gift:'SameGift'})}));
});
test('pagination bounds, conflicts, provider failures and raw size',async()=>{
  await assert.rejects(load(()=>response([row(),row()])));
  await assert.rejects(load(p=>p.after===null?response([row()],'x'):response([row(2)],'x')));
  await assert.rejects(load(()=>response([],'next')));
  await assert.rejects(load(()=>response(Array.from({length:51},(_,i)=>row(i+1)))));
  await assert.rejects(load(()=>'{"success":false}'));
  await assert.rejects(load(()=>' '.repeat(512*1024+1)));
  await assert.rejects(load(p=>p.after===null?response([row()],'next'):Promise.reject(Error('network'))));
  let i=0;
  await assert.rejects(load(()=>response([row(++i)],`cursor-${i}`)));
  assert.equal(i,4);
});
test('cancellation, timeout and late response cannot produce a partial catalog',async()=>{
  const controller=new AbortController();let resolve;
  const started=new Promise(done=>{resolve=done;});
  let late;
  const result=load(()=>{resolve();return new Promise(done=>{late=done;});},{signal:controller.signal});
  await started;controller.abort();await assert.rejects(result);late(response([row()]));
  const pre=new AbortController();pre.abort();let calls=0;
  await assert.rejects(load(()=>{calls++;return response([row()]);},{signal:pre.signal}));assert.equal(calls,0);
  await assert.rejects(load(()=>new Promise(()=>{}),{timeoutMs:20}));
  let now=1000;
  await assert.rejects(load(()=>{now=999;return response([row()]);},{clock:()=>now}));
});

// Context is supplied by an independent synthetic server authority; no client
// identity is inferred from a provider response or continuation token.
export const context=Object.freeze({scope,collectionAddress,domain:'lab',network:'synthetic',profile:'native-reference',registryRevision:'registry-v1',query:'all'});
function sessionSource(fetchPage,extra={}) {
  return new CatalogSessions({policy:{domain:context.domain,network:context.network,profile:context.profile},fetchPage,identityByAddress:registry,registryRevision:()=>context.registryRevision,clock:()=>1000,...extra});
}
const pages = count => ({after,limit})=>{
  const offset=after===null?0:Number(after.split('-').at(-1));
  const next=Math.min(count,offset+limit);
  return response(Array.from({length:next-offset},(_,i)=>row(offset+i+1)), next===count?null:`cursor-private-${next}`);
};
test('server-owned continuation serves 250 eligible gifts in bounded windows',async()=>{
  const service=sessionSource(pages(250));
  const first=await service.start(context);
  assert.equal(first.catalog.rows.length,100);assert.equal(first.complete,false);assert.equal(first.capped,false);
  assert.ok(first.continuation);assert.doesNotMatch(JSON.stringify(first),/cursor-private|synthetic-nft|synthetic-owner|opaque:version|registry-v1/);
  const second=await service.next(context,first.handle,first.continuation);
  assert.equal(second.catalog.rows.length,100);assert.notEqual(second.continuation,first.continuation);
  await assert.rejects(service.next(context,first.handle,first.continuation),{code:'CATALOG_REFRESH'});
  const third=await service.next(context,second.handle,second.continuation);
  assert.equal(third.catalog.rows.length,50);assert.equal(third.complete,true);assert.equal(third.capped,false);assert.equal(third.continuation,null);
  const all=[...first.catalog.rows,...second.catalog.rows,...third.catalog.rows];
  assert.equal(new Set(all.map(x=>x.gift)).size,250);
  assert.ok(all.every(x=>x.expiresAt===1120));
  assert.equal(first.handle,second.handle);assert.equal(second.handle,third.handle);
  const issued=service.lookupIssued(context,first.handle,first.catalog.rows[0]);
  const checked=service.revalidate(context,first.handle,first.catalog.rows[0],row());
  assert.deepEqual(issued,checked);
  assert.equal(checked.binding.provider,'getgems');assert.equal(checked.binding.domain,context.domain);
  assert.equal(checked.binding.network,context.network);assert.equal(checked.binding.address,'synthetic-nft-1');
  assert.equal(checked.binding.canonicalAsset,canonicalAssetId(scope.collection,checked.listing.gift));
  assert.ok(Object.isFrozen(checked.binding));assert.ok(Object.isFrozen(checked.binding.scope));
  assert.ok(matchesIssuedBinding(checked.binding,checked.listing));
  assert.deepEqual(listingFromIssuedBinding(checked.binding),checked.listing);
  assert.ok(matchesIssuedBinding(Object.fromEntries(Object.entries(checked.binding).reverse()),checked.listing));
  assert.equal(matchesIssuedBinding({...checked.binding,expiresAt:1121},checked.listing),false);
  assert.equal(matchesIssuedBinding(checked.binding,{...checked.listing,price:'1'}),false);
});

test('an empty eligible window has a continuation; session cap is not completion',async()=>{
  const filtered=sessionSource(pages(150),{identityByAddress:a=>Number(a.split('-').at(-1))>100?registry(a):null});
  const first=await filtered.start(context);
  assert.deepEqual(first.catalog.rows,[]);assert.ok(first.continuation);assert.equal(first.complete,false);
  const terminal=await filtered.next(context,first.handle,first.continuation);
  assert.equal(terminal.catalog.rows.length,50);assert.equal(terminal.complete,true);
  const capped=sessionSource(pages(1001));
  let latest=await capped.start(context),count=latest.catalog.rows.length;
  while(latest.continuation){latest=await capped.next(context,latest.handle,latest.continuation);count+=latest.catalog.rows.length;}
  assert.equal(count,1000);assert.equal(latest.complete,false);assert.equal(latest.capped,true);
});

test('continuations, issued listings and registry revision stay scoped and fresh',async()=>{
  let now=1000,mono=0,revision='registry-v1';
  const service=sessionSource(pages(250),{clock:()=>now,monotonic:()=>mono,registryRevision:()=>revision});
  const first=await service.start(context);
  const selected=first.catalog.rows[0];
  for(const wrong of [{scope:{...scope,account:'124'}},{scope:{...scope,collection:'999'}},{query:'other'},{network:'other'},{profile:'other'},{domain:'other'},{registryRevision:'other'}]){
    await assert.rejects(service.next({...context,...wrong},first.handle,first.continuation),{code:'CATALOG_REFRESH'});
    assert.throws(()=>service.revalidate({...context,...wrong},first.handle,selected,row()),{code:'CATALOG_REFRESH'});
  }
  // The independently created service has no issued state; restarting never
  // reuses or honors previous continuation tokens or advertisements.
  const restart=sessionSource(pages(250));
  await assert.rejects(restart.next(context,first.handle,first.continuation),{code:'CATALOG_REFRESH'});
  assert.throws(()=>restart.revalidate(context,first.handle,selected,row()),{code:'CATALOG_REFRESH'});
  const later=await service.next(context,first.handle,first.continuation);
  now=1001;mono=1000;
  assert.throws(()=>service.revalidate(context,first.handle,{...selected,expiresAt:1121},row()),{code:'CATALOG_REFRESH'});
  assert.equal(service.revalidate(context,first.handle,selected,row()).listing.expiresAt,1120);
  mono=120000;
  assert.throws(()=>service.revalidate(context,first.handle,selected,row()),{code:'CATALOG_REFRESH'});
  await assert.rejects(service.next(context,later.handle,later.continuation),{code:'CATALOG_REFRESH'});
  const another=await service.start(context);
  revision='registry-v2';
  await assert.rejects(service.next(context,another.handle,another.continuation),{code:'CATALOG_REFRESH'});
  assert.throws(()=>service.revalidate({...context,registryRevision:revision},another.handle,another.catalog.rows[0],row()),{code:'CATALOG_REFRESH'});
});

test('competing continuations, late response and close never commit another window',async()=>{
  let pendingResolve,notifyStarted;
  const started=new Promise(done=>{notifyStarted=done;});
  const source=pages(250);
  const service=sessionSource(params=>params.after==='cursor-private-100'?new Promise(done=>{pendingResolve=done;notifyStarted();}):source(params));
  const first=await service.start(context);
  const pending=service.next(context,first.handle,first.continuation);
  await started;
  await assert.rejects(service.next(context,first.handle,first.continuation),{code:'CATALOG_REFRESH'});
  assert.equal(service.close(context,first.handle),true);
  await assert.rejects(pending,{code:'CATALOG_REFRESH'});
  pendingResolve(source({after:'cursor-private-100',limit:50}));
  assert.throws(()=>service.revalidate(context,first.handle,first.catalog.rows[0],row()),{code:'CATALOG_REFRESH'});
  await assert.rejects(service.next(context,first.handle,first.continuation),{code:'CATALOG_REFRESH'});
});

test('only one competing request advances a continuation',async()=>{
  let resume,notify,calls=0;
  const entered=new Promise(done=>{notify=done;});
  const source=pages(250);
  const service=sessionSource(params=>{calls++;return params.after==='cursor-private-100'?new Promise(done=>{resume=()=>done(source(params));notify();}):source(params);});
  const first=await service.start(context);
  const winner=service.next(context,first.handle,first.continuation);await entered;
  await assert.rejects(service.next(context,first.handle,first.continuation),{code:'CATALOG_REFRESH'});
  resume();const second=await winner;
  assert.equal(second.catalog.rows.length,100);assert.equal(calls,4);
  const last=await service.next(context,second.handle,second.continuation);assert.equal(last.catalog.rows.length,50);assert.equal(calls,5);
});

test('cross-window conflict, invalid clock and failed or expired read invalidate issuance',async()=>{
  const source=pages(250);
  for(const nextFailure of [()=>response([row(1)]),()=>response([row(101)],'cursor-private-50'),()=>Promise.reject(Error('private provider data')),()=>new Promise(()=>{})]) {
    const service=sessionSource(params=>params.after==='cursor-private-100'?nextFailure():source(params));
    const first=await service.start(context);
    await assert.rejects(service.next(context,first.handle,first.continuation,{timeoutMs:25}),{message:'catalog refresh required',code:'CATALOG_REFRESH'});
    assert.throws(()=>service.revalidate(context,first.handle,first.catalog.rows[0],row()),{code:'CATALOG_REFRESH'});
  }
  let now=1000;
  const expired=sessionSource(params=>{if(params.after==='cursor-private-100')now=1120;return source(params);},{clock:()=>now});
  const first=await expired.start(context);
  await assert.rejects(expired.next(context,first.handle,first.continuation),{code:'CATALOG_REFRESH'});
  now=1000;
  const corrected=sessionSource(source,{clock:()=>now});
  const saved=await corrected.start(context);now=999;
  await assert.rejects(corrected.next(context,saved.handle,saved.continuation),{code:'CATALOG_REFRESH'});
  const duplicateGift=sessionSource(source,{identityByAddress:a=>({...registry(a),gift:a==='synthetic-nft-101'?'SyntheticGift-1':registry(a).gift})});
  const duplicateFirst=await duplicateGift.start(context);
  await assert.rejects(duplicateGift.next(context,duplicateFirst.handle,duplicateFirst.continuation),{code:'CATALOG_REFRESH'});
  const secondPageFailure=sessionSource(params=>params.after==='cursor-private-150'?Promise.reject(Error('private payload')):source(params));
  const previous=await secondPageFailure.start(context);
  await assert.rejects(secondPageFailure.next(context,previous.handle,previous.continuation),{code:'CATALOG_REFRESH',message:'catalog refresh required'});
  assert.throws(()=>secondPageFailure.revalidate(context,previous.handle,previous.catalog.rows[0],row()),{code:'CATALOG_REFRESH'});
});

test('fresh private issued record rejects price, registry mapping and ownership changes',async()=>{
  let eligible=true,gift='SyntheticGift-1';
  const service=sessionSource(()=>response([row()]),{identityByAddress:a=>({...registry(a),gift,nativeDeliveryEligible:eligible})});
  const first=await service.start(context),selected=first.catalog.rows[0];
  const different=row();different.sale.fullPrice='1000000002';
  assert.throws(()=>service.revalidate(context,first.handle,selected,different),{code:'CATALOG_REFRESH'});
  const owner=row();owner.ownerAddress='other-owner';
  assert.throws(()=>service.revalidate(context,first.handle,selected,owner),{code:'CATALOG_REFRESH'});
  gift='OtherGift';assert.throws(()=>service.revalidate(context,first.handle,selected,row()),{code:'CATALOG_REFRESH'});
  eligible=false;assert.throws(()=>service.revalidate(context,first.handle,selected,row()),{code:'CATALOG_REFRESH'});
});

test('session capacity, clock lease, and private records are released by close or expiry',async()=>{
  let now=1000,mono=0;
  const service=sessionSource(()=>response([row()]),{clock:()=>now,monotonic:()=>mono});
  const old=[];
  for(let i=0;i<4;i++) old.push(await service.start({...context,query:`query-${i}`}));
  await assert.rejects(service.start(context),{code:'CATALOG_REFRESH'});
  assert.equal(service.close({...context,query:'query-0'},old[0].handle),true);
  const newer=await service.start(context);
  assert.throws(()=>service.revalidate({...context,query:'query-0'},old[0].handle,old[0].catalog.rows[0],row()),{code:'CATALOG_REFRESH'});
  now=1001;mono=120001;
  const after=await service.start(context);
  assert.notEqual(after.catalog.rows[0].version,newer.catalog.rows[0].version);
  assert.throws(()=>service.revalidate(context,newer.handle,newer.catalog.rows[0],row()),{code:'CATALOG_REFRESH'});
});

test('bounded continuation uses the streaming boundary without publishing transport details',async()=>{
  const source=pages(250),seen=[];
  const fetchPage=createBoundedTransport({request:descriptor=>{
    seen.push(descriptor.path);
    const query=new URLSearchParams(descriptor.path.split('?')[1]);
    const data=source({after:query.get('after'),limit:Number(query.get('limit'))});
    return {status:200,contentType:'application/json',redirected:false,body:(async function*(){yield Buffer.from(data);})()};
  }});
  const service=sessionSource(fetchPage);
  const first=await service.start(context);
  assert.equal(first.catalog.rows.length,100);assert.equal(seen.length,2);
  assert.doesNotMatch(JSON.stringify(first),/after=|cursor-private|\/v1\/nfts/);
  const next=await service.next(context,first.handle,first.continuation);
  assert.equal(next.catalog.rows.length,100);assert.equal(seen.length,4);
});

const policy={domain:context.domain,network:context.network,profile:context.profile};
const registryEntry=(n=1)=>({providerAsset:`provider-asset-${n}`,collection:'456',collectionAddress,gift:`SyntheticGift-${n}`,aliases:[`synthetic-nft-${n}`,`synthetic-alias-${n}`],nativeDeliveryEligible:true,priceUnit:'nano'});
const owner=(account='123')=>({account,...policy});

test('approved synthetic registry binds provider aliases to one canonical gift and invalidates stale issuance',async()=>{
  const approved=new CanonicalRegistry({policy,revision:context.registryRevision,entries:[registryEntry()]});
  let raw=row();
  const service=new CatalogSessions({policy,registry:approved,fetchPage:()=>response([raw]),clock:()=>1000});
  const direct=await service.start(context),directBinding=service.lookupIssued(context,direct.handle,direct.catalog.rows[0]).binding;
  raw={...row(),address:'synthetic-alias-1'};
  const alias=await service.start(context),aliasBinding=service.lookupIssued(context,alias.handle,alias.catalog.rows[0]).binding;
  assert.equal(aliasBinding.canonicalAsset,directBinding.canonicalAsset);
  assert.notEqual(aliasBinding.address,directBinding.address);
  assert.notEqual(alias.catalog.rows[0].version,direct.catalog.rows[0].version);
  assert.equal(service.revalidate(context,alias.handle,alias.catalog.rows[0],raw).binding.canonicalAsset,directBinding.canonicalAsset);
  assert.throws(()=>service.revalidate(context,direct.handle,direct.catalog.rows[0],raw),{code:'CATALOG_REFRESH'});
  assert.equal(matchesIssuedBinding({...aliasBinding,canonicalAsset:canonicalAssetId('456','OtherGift')},alias.catalog.rows[0]),false);
  assert.doesNotMatch(JSON.stringify(alias),/canonicalAsset|providerAsset|synthetic-alias/);
  approved.replace('registry-v2',[{...registryEntry(),nativeDeliveryEligible:false}]);
  assert.throws(()=>service.lookupIssued(context,direct.handle,direct.catalog.rows[0]),{code:'CATALOG_REFRESH'});
  assert.throws(()=>service.lookupIssued({...context,registryRevision:'registry-v2'},alias.handle,alias.catalog.rows[0]),{code:'CATALOG_REFRESH'});
  assert.deepEqual((await service.start({...context,registryRevision:'registry-v2'})).catalog.rows,[]);
});

test('aliases of the same canonical gift cannot appear as separate listings in one catalog',async()=>{
  const approved=new CanonicalRegistry({policy,revision:context.registryRevision,entries:[registryEntry()]});
  const service=new CatalogSessions({policy,registry:approved,fetchPage:()=>response([row(),{...row(),address:'synthetic-alias-1'}]),clock:()=>1000});
  await assert.rejects(service.start(context),{code:'CATALOG_REFRESH'});
});

test('separate same-query view handles cannot close or advance one another; logout is owner-only',async()=>{
  const service=sessionSource(pages(250));
  const a=await service.start(context),b=await service.start(context);
  const other={...context,scope:{...scope,account:'124'}},c=await service.start(other);
  assert.notEqual(a.handle,b.handle);assert.notEqual(b.handle,c.handle);
  assert.notEqual(a.catalog.rows[0].version,b.catalog.rows[0].version);
  await assert.rejects(service.next(context,b.handle,a.continuation),{code:'CATALOG_REFRESH'});
  assert.throws(()=>service.lookupIssued(context,b.handle,a.catalog.rows[0]),{code:'CATALOG_REFRESH'});
  assert.equal(service.close(other,a.handle),false);
  assert.equal(service.close(context,a.handle),true);
  assert.equal(service.close(context,a.handle),false);
  assert.throws(()=>service.lookupIssued(context,a.handle,a.catalog.rows[0]),{code:'CATALOG_REFRESH'});
  const next=await service.next(context,b.handle,b.continuation);
  assert.equal(next.catalog.rows.length,100);
  assert.throws(()=>service.logout({...owner(),network:'wrong'}),{code:'CATALOG_REFRESH'});
  assert.ok(service.lookupIssued(context,b.handle,b.catalog.rows[0]));
  service.logout(owner());
  assert.throws(()=>service.lookupIssued(context,b.handle,b.catalog.rows[0]),{code:'CATALOG_REFRESH'});
  assert.ok(service.lookupIssued(other,c.handle,c.catalog.rows[0]));
  assert.equal((await service.next(other,c.handle,c.continuation)).catalog.rows.length,100);
});

test('read-only quote selection uses only retained public terms of its exact view',async()=>{
  let revision=context.registryRevision;
  const service=sessionSource(pages(250),{registryRevision:()=>revision});
  const first=await service.start(context),later=await service.next(context,first.handle,first.continuation);
  const other=await service.start(context);
  const selection=(page,row)=>({handle:page.handle,gift:row.gift,version:row.version});
  const saved=selection(later,later.catalog.rows[0]);
  const resolved=service.resolveSelection(context,saved);
  assert.deepEqual(resolved,later.catalog.rows[0]);
  assert.equal(Object.isFrozen(resolved),true);
  assert.deepEqual(Object.keys(resolved).sort(),['expiresAt','gift','price','version']);
  const switched={...context,scope:{...scope,account:'124'}},switchedView=await service.start(switched);
  assert.throws(()=>service.resolveSelection(switched,saved),{code:'CATALOG_REFRESH'});
  assert.deepEqual(service.resolveSelection(switched,selection(switchedView,switchedView.catalog.rows[0])),switchedView.catalog.rows[0]);
  assert.deepEqual(service.resolveSelection(context,saved),resolved);
  service.close(switched,switchedView.handle);
  assert.deepEqual(service.resolveSelection(context,selection(other,other.catalog.rows[0])),other.catalog.rows[0]);
  // The prior selection is not a selection in a separately opened view.
  assert.throws(()=>service.resolveSelection(context,{...saved,handle:other.handle}),{code:'CATALOG_REFRESH'});
  assert.equal(service.close(context,later.handle),true);
  assert.throws(()=>service.resolveSelection(context,saved),{code:'CATALOG_REFRESH'});
  const otherSaved=selection(other,other.catalog.rows[0]);
  assert.deepEqual(service.resolveSelection(context,otherSaved),other.catalog.rows[0]);
  revision='registry-v2';
  assert.throws(()=>service.resolveSelection(context,otherSaved),{code:'CATALOG_REFRESH'});
  const updated={...context,registryRevision:revision},fresh=await service.start(updated);
  assert.deepEqual(service.resolveSelection(updated,selection(fresh,fresh.catalog.rows[0])),fresh.catalog.rows[0]);
  service.close(updated,fresh.handle);
});

test('global retained-catalog limit is separate from the per-account limit',async()=>{
  const service=sessionSource(()=>response([row()]));
  for(let account=123;account<127;account++)for(let i=0;i<4;i++)await service.start({...context,scope:{...scope,account:String(account)},query:`q-${i}`});
  const fifth={...context,scope:{...scope,account:'127'}};
  await assert.rejects(service.start(fifth),{code:'CATALOG_REFRESH'});
  service.logout(owner('123'));
  assert.equal((await service.start(fifth)).catalog.rows.length,1);
});

test('outstanding reads retain per-owner and global capacity even when logout aborts a view',async()=>{
  let entered=[];
  const service=sessionSource(()=>new Promise(resolve=>{entered.push(resolve);}));
  const pending=[];
  const controllers=[];
  for(let account=123;account<127;account++)for(let i=0;i<2;i++){
    const controller=new AbortController();controllers.push(controller);
    const result=service.start({...context,scope:{...scope,account:String(account)},query:`q-${i}`},{signal:controller.signal});
    pending.push(assert.rejects(result,{code:'CATALOG_REFRESH'}));
  }
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(entered.length,8);
  await assert.rejects(service.start(context),{code:'CATALOG_REFRESH'});
  await assert.rejects(service.start({...context,scope:{...scope,account:'127'}}),{code:'CATALOG_REFRESH'});
  service.logout(owner());
  await Promise.all(pending.slice(0,2));
  // The unresolved injected operations have received abort but not settled.
  await assert.rejects(service.start(context),{code:'CATALOG_REFRESH'});
  entered[0](response([row()]));entered[1](response([row()]));
  await new Promise(resolve=>setImmediate(resolve));
  const recovered=service.start(context);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(entered.length,9);
  entered[8](response([row()]));
  assert.equal((await recovered).catalog.rows.length,1);
  controllers.forEach(controller=>controller.abort());
  await Promise.all(pending);entered.slice(2,8).forEach(resolve=>resolve(response([row()])));
});

test('shared clock corrections revoke retained views and require a fresh catalog',async()=>{
  for(const corrected of [{wall:1000,mono:1000},{wall:1001,mono:999},{wall:NaN,mono:1000},{wall:1001,mono:Infinity}]) {
    let wall=1000,mono=0;
    const service=sessionSource(pages(250),{clock:()=>wall,monotonic:()=>mono});
    const other={...context,scope:{...scope,account:'124'}};
    const a=await service.start(context),b=await service.start(other);
    wall=1001;mono=1000;
    assert.ok(service.lookupIssued(context,a.handle,a.catalog.rows[0]));
    ({wall,mono}=corrected);
    assert.throws(()=>service.lookupIssued(context,a.handle,a.catalog.rows[0]),{code:'CATALOG_REFRESH'});
    // After the clock returns to service, interrupted views stay retired in
    // both accounts. A newly opened view uses an independent valid lease.
    wall=1002;mono=2000;
    assert.throws(()=>service.lookupIssued(context,a.handle,a.catalog.rows[0]),{code:'CATALOG_REFRESH'});
    await assert.rejects(service.next(other,b.handle,b.continuation),{code:'CATALOG_REFRESH'});
    assert.equal(service.close(other,b.handle),false);
    const fresh=await service.start(other);
    assert.notEqual(fresh.handle,b.handle);
    assert.equal((await service.next(other,fresh.handle,fresh.continuation)).catalog.rows.length,100);
  }
});

test('observed lease expiry retires only its exact view and registry rotation retires the observed old view',async()=>{
  let wall=1000,mono=0,revision=context.registryRevision;
  const service=sessionSource(pages(250),{clock:()=>wall,monotonic:()=>mono,registryRevision:()=>revision});
  const a=await service.start(context);
  wall=1060;mono=60000;
  const b=await service.start(context);
  wall=1120;mono=120000;
  assert.throws(()=>service.lookupIssued(context,a.handle,a.catalog.rows[0]),{code:'CATALOG_REFRESH'});
  assert.equal(service.close(context,a.handle),false);
  assert.equal((await service.next(context,b.handle,b.continuation)).catalog.rows.length,100);
  revision='registry-v2';
  assert.throws(()=>service.revalidate(context,b.handle,b.catalog.rows[0],row()),{code:'CATALOG_REFRESH'});
  assert.equal(service.close(context,b.handle),false);
  const updated={...context,registryRevision:revision};
  const fresh=await service.start(updated);
  assert.ok(service.lookupIssued(updated,fresh.handle,fresh.catalog.rows[0]));
});

test('scoped closure and logout work while the time source is unavailable and after registry rotation',async()=>{
  let available=true,clockReads=0,revision=context.registryRevision;
  const service=sessionSource(pages(250),{clock:()=>{clockReads++;if(!available)throw Error('clock unavailable');return 1000;},monotonic:()=>0,registryRevision:()=>revision});
  const other={...context,scope:{...scope,account:'124'}};
  const a=await service.start(context),b=await service.start(context),c=await service.start(other),d=await service.start(other);
  available=false;revision='registry-v2';
  const before=clockReads;
  assert.equal(service.close({...context,query:'different'},a.handle),false);
  assert.equal(service.close(other,a.handle),false);
  assert.equal(service.close(context,a.handle),true);
  assert.equal(service.close(context,a.handle),false);
  assert.throws(()=>service.logout({...owner(),profile:'wrong'}),{code:'CATALOG_REFRESH'});
  service.logout(owner());
  assert.equal(service.close(context,b.handle),false);
  // Registry rotation cannot prevent teardown with the original context.
  assert.equal(service.close(other,c.handle),true);
  assert.equal(clockReads,before);
  available=true;
  // Other account's view was not closed by the logout; the old registry will
  // retire it when read, independently of the scoped closure path.
  assert.equal(service.close(other,d.handle),true);
  assert.equal((await service.start({...other,registryRevision:revision})).catalog.rows.length,100);
});
