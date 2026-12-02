// Generates an offline cross-language fixture; no networking or real assets.
import {loadPreview,revalidateListing} from './catalog-adapter.mjs';
import {encodeCatalog,encodeQuote,encodeObservation,encodeStatus,wireCatalogWindow,wireQuote,wireObservation,wireStatus,wireRecovery,wireReadRequest} from './wire.mjs';
import {initialProgress,advance} from './reference.mjs';
import {Journal} from './journal.mjs';
import {events,applyEvent} from './test-fixtures.mjs';
import {RecoveryInbox} from './quote-coordinator.mjs';
import assert from 'node:assert/strict';
const scope={account:'123',collection:'456'}, collectionAddress='synthetic-collection', now=1000;
const raw={address:'synthetic-nft-1',collectionAddress,kind:'OffchainNft',ownerAddress:'synthetic-owner',actualOwnerAddress:'synthetic-owner',sale:{type:'FixPriceSale',contractType:'offchain',currency:'TON',contractAddress:null,fullPrice:'1000000001',marketplaceFee:'1',marketplaceFeeAddress:'synthetic-fee',royaltyAmount:'2',royaltyAddress:'synthetic-royalty',version:'opaque:version,v1'}};
const preview=await loadPreview({scope,collectionAddress,clock:()=>now,fetchPage:()=>JSON.stringify({success:true,response:{items:[raw],cursor:null}}),identityByAddress:address=>({address,collectionAddress,collection:'456',gift:'SyntheticGift-1',nativeDeliveryEligible:true,priceUnit:'nano'})});
const selected=preview.catalog.rows[0];
const quote={scope,listing:selected,order:'synthetic-order',fee:'23',total:'1000000024',expiresAt:1050};
const checked=revalidateListing({scope,collectionAddress,selected,issuedBinding:preview.bindings[0],raw,identityByAddress:address=>({address,collectionAddress,collection:'456',gift:'SyntheticGift-1',nativeDeliveryEligible:true,priceUnit:'nano'}),now});
const reports=events(quote), intent=initialProgress(), uncertain=advance(intent,quote,reports.submission),paid=advance(uncertain,quote,reports.payment);
const journal=new Journal(':memory:',{domain:checked.binding.domain,network:checked.binding.network,profile:checked.binding.profile});
const caps={preview:true,orders:true},f={scope,quote,issued:checked,now};
let paidSnapshot,compactedSnapshot,paidEnvelope,recoveryEnvelope;
try {
  assert.equal(journal.record(scope,quote,quote,checked,()=>now).status,'intent');
  assert.equal(applyEvent(journal,f,reports.submission).status,'uncertain');
  assert.equal(applyEvent(journal,f,reports.payment).status,'paid');
  paidSnapshot=encodeStatus(journal,scope,quote.order);
  paidEnvelope=wireStatus(caps,'status-1',journal,scope,quote.order);
  recoveryEnvelope=wireRecovery(caps,'recovery-1',new RecoveryInbox({journal,clock:()=>now}).start(scope),scope);
  assert.equal(applyEvent(journal,f,reports.delivery).status,'delivered');
  assert.equal(journal.compact(scope,quote.order),true);
  compactedSnapshot=encodeStatus(journal,scope,quote.order);
} finally {journal.close();}
const maxScope={account:'18446744073709551615',collection:'18446744073709551615'};
const maxRows=Array.from({length:100},(_,i)=>({gift:'A'.repeat(125)+String(i).padStart(3,'0'),version:'B'.repeat(128),price:'1000000000000000',expiresAt:Number.MAX_SAFE_INTEGER}));
const maxQuote={scope:maxScope,listing:maxRows[0],order:'Z'.repeat(128),fee:'0',total:maxRows[0].price,expiresAt:Number.MAX_SAFE_INTEGER};
for(const line of [encodeCatalog(preview.catalog,scope,now),encodeQuote(quote,scope,selected,now),
  encodeObservation(intent,quote,reports.submission),encodeObservation(intent,quote,reports.cancel),
  encodeObservation(uncertain,quote,reports.payment),encodeObservation(paid,quote,reports.delivery),encodeObservation(paid,quote,reports.refund),
  encodeCatalog({scope:maxScope,rows:maxRows},maxScope,Number.MAX_SAFE_INTEGER-120),encodeQuote(maxQuote,maxScope,maxRows[0],Number.MAX_SAFE_INTEGER-120),paidSnapshot,compactedSnapshot,
  wireCatalogWindow(caps,'catalog-window-1',{catalog:preview.catalog,handle:'view-1',continuation:'next-1',complete:false,capped:false},scope,now),
  wireQuote(caps,'quote-1',quote,scope,selected,now),wireObservation(caps,'payment-1',uncertain,quote,reports.payment),paidEnvelope,recoveryEnvelope,
  wireReadRequest(caps,'catalog-request','catalog-2',scope,{handle:'view-1',continuation:'next-1'}),
  wireReadRequest(caps,'quote-request','quote-2',scope,{handle:'view-1',gift:selected.gift,version:selected.version}),
  wireReadRequest(caps,'status-request','status-2',scope,{order:quote.order}),
  wireReadRequest(caps,'recovery-request','recovery-2',scope,{continuation:null})]) console.log(line);
assert.throws(()=>wireReadRequest({},'status-request','status-2',scope,{order:quote.order}));
assert.throws(()=>wireReadRequest(caps,'catalog-request','catalog-2',scope,{handle:'view-1',continuation:null}));
assert.throws(()=>wireReadRequest(caps,'submit-request','submit-1',scope,{}));
