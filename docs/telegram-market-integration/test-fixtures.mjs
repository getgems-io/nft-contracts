// Synthetic values shared by the offline journal/reference test programs.
import {listingFromIssuedBinding,canonicalAssetId} from './catalog-adapter.mjs';
import {EvidenceIngress} from './evidence-ingress.mjs';
export const labPolicy={domain:'laboratory',network:'test',profile:'offchain-lab'};
export function fixture(account='123',order='order-1',address='synthetic-asset',collection='456',domain='laboratory',network='test',gift=address==='synthetic-asset'?'SyntheticGift-1':`Synthetic-${address}`) {
  const scope={account,collection};
  const binding={scope,provider:'getgems',domain,network,profile:'offchain-lab',registryRevision:'r1',query:'all',generation:'g1',expiresAt:1100,gift,canonicalAsset:canonicalAssetId(collection,gift),address,collectionAddress:'synthetic-collection',nativeDeliveryEligible:true,priceUnit:'nano',kind:'OffchainNft',saleType:'FixPriceSale',ownerAddress:'synthetic-owner',actualOwnerAddress:'synthetic-owner',providerVersion:'opaque-v1',currency:'TON',contractType:'offchain',contractAddress:null,price:'1000000001',marketplaceFee:'1',marketplaceFeeAddress:'synthetic-fee',royaltyAmount:'2',royaltyAddress:'synthetic-royalty'};
  const listing=listingFromIssuedBinding(binding);
  const quote={scope,listing,order,fee:'23',total:'1000000024',expiresAt:1050};
  return {scope,listing,quote,issued:{listing,binding},now:1000};
}
export function event(quote,kind,id,ref=null) {
  return {quote,kind,event:id,ref,amount:kind==='payment'||kind==='refund'?quote.total:null,
    currency:kind==='payment'||kind==='refund'?'TON':null,recipient:quote.scope.account,
    gift:quote.listing.gift,ownership:kind==='delivery'?'native':null};
}
export function events(quote) {
  const op='local-'+quote.order+'-submission',pay='payment-'+quote.order+'-pay';
  return {submission:event(quote,'submission',op),cancel:event(quote,'cancel','local-'+quote.order+'-cancel'),
    payment:event(quote,'payment',pay,op),delivery:event(quote,'delivery','telegram-'+quote.order+'-delivery',pay),
    refund:event(quote,'refund','refund-'+quote.order+'-refund',pay)};
}
export function projected(evidence,policy,scope=evidence.quote.scope,order=evidence.quote.order) {
  const ingress=new EvidenceIngress({policy,payment:()=>({authority:'payment',evidence}),delivery:()=>({authority:'telegram-native',evidence}),refund:()=>({authority:'refund',evidence})});
  return ingress.read(evidence.kind,scope,order,evidence.event);
}
export function applyEvent(journal,fixture,evidence) {
  const {scope,quote,issued,now}=fixture;
  if(evidence.kind==='submission')return journal.markUncertain(scope,quote.order,evidence,quote,issued,()=>now);
  if(evidence.kind==='cancel')return journal.cancelIntent(scope,quote.order,evidence);
  const {domain,network,profile}=issued.binding;
  return journal.observe(scope,quote.order,projected(evidence,{domain,network,profile},scope,quote.order));
}
