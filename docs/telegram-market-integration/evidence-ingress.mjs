import {catalog, observation} from './reference.mjs';

// Process-local brand for synthetic authority adapters; not authentication,
// signature validation, chain finality, or evidence of an actual delivery.
const projected = new WeakMap();
const authorities = Object.freeze({payment:'payment',delivery:'telegram-native',refund:'refund'});
const token=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v)&&!/\s/.test(v);
function policySnapshot(policy) {
  if(!policy||typeof policy!=='object'||Array.isArray(policy)||Object.keys(policy).length!==3
    ||!['domain','network','profile'].every(k=>Object.hasOwn(policy,k)&&token(policy[k])))throw Error('evidence configuration');
  return Object.freeze({domain:policy.domain,network:policy.network,profile:policy.profile});
}
export function isProjectedEvidence(value,policy) {
  try {
    const stored=projected.get(value);
    return !!stored&&JSON.stringify(stored)===JSON.stringify(policySnapshot(policy));
  }catch{return false;}
}
export class EvidenceIngress {
  #sources;#policy;
  constructor({policy,payment,delivery,refund}={}) {
    this.#policy=policySnapshot(policy);
    this.#sources=Object.freeze({payment,delivery,refund});
  }
  read(kind,scope,order,reference) {
    try {
      const bound=catalog({scope,rows:[]},scope,0).scope;
      if(!Object.hasOwn(authorities,kind)||!token(order)||!token(reference)||typeof this.#sources[kind]!=='function')throw Error();
      const result=this.#sources[kind](Object.freeze({policy:this.#policy,scope:bound,order,reference}));
      if(!result||Object.keys(result).length!==2||result.authority!==authorities[kind]||result.evidence?.kind!==kind)throw Error();
      const evidence=observation(result.evidence.quote,result.evidence);
      if(evidence.event!==reference||evidence.quote.order!==order||evidence.quote.scope.account!==bound.account||evidence.quote.scope.collection!==bound.collection)throw Error();
      projected.set(evidence,this.#policy);
      return evidence;
    }catch{throw Object.assign(Error('EVIDENCE_UNAVAILABLE'),{code:'EVIDENCE_UNAVAILABLE'});}
  }
}
