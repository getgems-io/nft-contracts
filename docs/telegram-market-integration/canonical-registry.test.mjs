import {test} from 'node:test';
import assert from 'node:assert/strict';
import {CanonicalRegistry,canonicalAssetId} from './canonical-registry.mjs';

const policy={domain:'lab',network:'synthetic',profile:'native-reference'};
const entry=(n=1)=>({providerAsset:`provider-asset-${n}`,collection:'456',collectionAddress:'synthetic-collection',gift:`SyntheticGift-${n}`,aliases:[`address-${n}`,`alias-${n}`],nativeDeliveryEligible:true,priceUnit:'nano'});
const ctx=(registryRevision='r1')=>({...policy,collection:'456',collectionAddress:'synthetic-collection',registryRevision});

test('canonical registry aliases resolve the exact same immutable Telegram identity',()=>{
  const item=entry();
  const registry=new CanonicalRegistry({policy,revision:'r1',entries:[item]});
  const original=registry.lookup('address-1',ctx()),alias=registry.lookup('alias-1',ctx());
  assert.equal(original.canonicalAsset,canonicalAssetId('456','SyntheticGift-1'));
  assert.equal(original.canonicalAsset,alias.canonicalAsset);
  assert.equal(original.providerAsset,alias.providerAsset);
  assert.ok(Object.isFrozen(original));
  item.gift='ChangedGift';item.aliases.push('new-unapproved');policy.domain='changed';
  try {
    assert.equal(registry.lookup('address-1',{...ctx(),domain:'lab'}).gift,'SyntheticGift-1');
    assert.equal(registry.lookup('new-unapproved',{...ctx(),domain:'lab'}),null);
    for(const changes of [{domain:'other'},{network:'other'},{profile:'other'},{collection:'999'},{collectionAddress:'wrong'},{registryRevision:'other'}])
      assert.equal(registry.lookup('address-1',{...ctx(),domain:'lab',...changes}),null);
  } finally {policy.domain='lab';}
  assert.notEqual(canonicalAssetId('456','SyntheticGift-1'),canonicalAssetId('457','SyntheticGift-1'));
  assert.throws(()=>canonicalAssetId('0456','SyntheticGift-1'));
});

test('registry rejects duplicate and conflicting immutable mapping atomically',()=>{
  const registry=new CanonicalRegistry({policy,revision:'r1',entries:[entry()]});
  for(const entries of [
    [entry(),{...entry(2),providerAsset:entry().providerAsset}],
    [entry(),{...entry(2),gift:entry().gift}],
    [entry(),{...entry(2),aliases:['address-1']}],
    [entry(),{...entry(2),collectionAddress:'other-collection'}],
    [entry(),{...entry(2),collection:'457'}],
    [{...entry(2),aliases:new Array(1)}],
    [{...entry(2),nativeDeliveryEligible:'true'}],
    new Array(5001).fill(entry()),
  ]) {
    assert.throws(()=>registry.replace('r2',entries));
    assert.equal(registry.revision(),'r1');
    assert.equal(registry.lookup('address-1',ctx()).gift,'SyntheticGift-1');
  }
  registry.replace('r2',[entry(),entry(2)]);
  assert.equal(registry.revision(),'r2');
  assert.equal(registry.lookup('address-2',ctx('r2')).gift,'SyntheticGift-2');
});

test('revision rotation and revocation preserve canonical mapping and never reuse a revision',()=>{
  const registry=new CanonicalRegistry({policy,revision:'r1',entries:[entry()]});
  const canonical=registry.lookup('address-1',ctx()).canonicalAsset;
  registry.replace('r2',[{...entry(),aliases:['new-alias-1']},{...entry(2),nativeDeliveryEligible:false}]);
  assert.equal(registry.lookup('address-1',ctx('r2')),null);
  assert.equal(registry.lookup('new-alias-1',ctx()),null);
  assert.equal(registry.lookup('new-alias-1',ctx('r2')).canonicalAsset,canonical);
  assert.equal(registry.lookup('address-2',ctx('r2')).nativeDeliveryEligible,false);
  assert.throws(()=>registry.replace('r1',[entry()]));
  assert.throws(()=>registry.replace('r3',[{...entry(2),aliases:['address-1']}]),/registry identity conflict/);
  assert.throws(()=>registry.replace('r3',[{...entry(),gift:'OtherGift'}]),/registry identity conflict/);
  assert.throws(()=>registry.replace('r3',[{...entry(),providerAsset:'other-provider'}]),/registry identity conflict/);
  registry.replace('r3',[]);
  assert.equal(registry.lookup('new-alias-1',ctx('r3')),null);
  registry.replace('r4',[entry()]);
  assert.equal(registry.lookup('alias-1',ctx('r4')).canonicalAsset,canonical);
});
