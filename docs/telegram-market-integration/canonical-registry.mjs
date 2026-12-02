import {createHash} from 'node:crypto';

// Synthetic registry only. The approved production mapping must come from an
// authenticated, independently maintained source. Never infer identity from
// provider metadata, its name, or an address spelling.
const MAX_ENTRIES = 5000;
const MAX_ALIASES = 16;
const MAX_HISTORY = 20000;
const MAX_REVISIONS = 32;
const MAX_ID = 18446744073709551615n;
const object = v => v && typeof v === 'object' && !Array.isArray(v);
const invariant = (ok, reason) => { if (!ok) throw Error(reason); };
const token = (v, limit=128) => typeof v==='string' && v.length>0 && v.length<=limit && /^[A-Za-z0-9_-]+$/.test(v) && !/\s/.test(v);
const opaque = v => typeof v==='string' && v.length>0 && v.length<=256 && [...v].every(c=>c.charCodeAt(0)>=33&&c.charCodeAt(0)<=126);
const collectionId = v => typeof v==='string' && v.length<=20 && /^[1-9][0-9]*$/.test(v) && !/\s/.test(v) && BigInt(v)<=MAX_ID;
const same = (a,b) => JSON.stringify(a)===JSON.stringify(b);
const fields = (v,names) => object(v) && Object.keys(v).length===names.length && names.every(k=>Object.hasOwn(v,k));

// Identity is stable across provider address aliases, registry revisions and
// delivery profiles; domain/network are separate reservation namespaces.
export function canonicalAssetId(collection,gift) {
  invariant(collectionId(collection)&&token(gift),'canonical gift identity');
  return 'tg-'+createHash('sha256').update(JSON.stringify([collection,gift])).digest('hex');
}

function policyOf(policy) {
  invariant(fields(policy,['domain','network','profile']) && ['domain','network','profile'].every(k=>token(policy[k],64)),'registry policy');
  return Object.freeze({domain:policy.domain,network:policy.network,profile:policy.profile});
}

function consistent(map,key,value) {
  invariant(!map.has(key)||map.get(key)===value,'registry identity conflict');
  map.set(key,value);
}

export class CanonicalRegistry {
  #policy;
  #current;
  #used = new Set();
  #providerToGift = new Map();
  #giftToProvider = new Map();
  #aliases = new Map();
  #collectionToProvider = new Map();
  #providerToCollection = new Map();

  constructor({policy,revision,entries}) {
    this.#policy=policyOf(policy);
    this.replace(revision,entries);
  }
  isPolicy(policy) {
    try{return same(this.#policy,policyOf(policy));}catch{return false;}
  }
  revision() {return this.#current.revision;}

  // Validate the new snapshot before replacing the current one. Never reuse a
  // revision or reassign a historical alias/provider/gift identity. Absence in
  // the current snapshot revokes eligibility for that identity.
  replace(revision,entries) {
    invariant(token(revision)&&!this.#used.has(revision)&&this.#used.size<MAX_REVISIONS,'registry revision');
    invariant(Array.isArray(entries)&&entries.length<=MAX_ENTRIES,'registry entries');
    const a=new Map(this.#aliases), p=new Map(this.#providerToGift), g=new Map(this.#giftToProvider);
    const c=new Map(this.#collectionToProvider), q=new Map(this.#providerToCollection);
    const byAlias=new Map(),currentProviders=new Set(),currentGifts=new Set();
    for(const item of entries) {
      invariant(fields(item,['providerAsset','collection','collectionAddress','gift','aliases','nativeDeliveryEligible','priceUnit']),'registry entry');
      invariant(token(item.providerAsset)&&collectionId(item.collection)&&opaque(item.collectionAddress)&&token(item.gift),'registry identity');
      invariant(typeof item.nativeDeliveryEligible==='boolean'&&item.priceUnit==='nano','registry eligibility');
      invariant(Array.isArray(item.aliases)&&item.aliases.length>0&&item.aliases.length<=MAX_ALIASES&&item.aliases.every(opaque),'registry aliases');
      const asset=canonicalAssetId(item.collection,item.gift);
      invariant(!currentProviders.has(item.providerAsset)&&!currentGifts.has(asset),'registry duplicate');
      currentProviders.add(item.providerAsset);currentGifts.add(asset);
      consistent(p,item.providerAsset,asset);consistent(g,asset,item.providerAsset);
      consistent(c,item.collection,item.collectionAddress);consistent(q,item.collectionAddress,item.collection);
      const record=Object.freeze({providerAsset:item.providerAsset,collection:item.collection,collectionAddress:item.collectionAddress,gift:item.gift,canonicalAsset:asset,nativeDeliveryEligible:item.nativeDeliveryEligible,priceUnit:item.priceUnit});
      for(const alias of item.aliases) {
        invariant(opaque(alias),'registry alias');
        invariant(!byAlias.has(alias),'registry duplicate alias');
        consistent(a,alias,item.providerAsset);
        byAlias.set(alias,record);
      }
      invariant([a,p,g,c,q].every(m=>m.size<=MAX_HISTORY),'registry history budget');
    }
    this.#aliases=a;this.#providerToGift=p;this.#giftToProvider=g;
    this.#collectionToProvider=c;this.#providerToCollection=q;
    this.#used.add(revision);
    this.#current={revision,byAlias};
  }

  lookup(address,context) {
    if(!opaque(address)||!object(context)||context.registryRevision!==this.revision()
      ||context.domain!==this.#policy.domain||context.network!==this.#policy.network||context.profile!==this.#policy.profile) return null;
    const record=this.#current.byAlias.get(address);
    return record && record.collection===context.collection && record.collectionAddress===context.collectionAddress
      ? Object.freeze({address,...record}) : null;
  }
}
