import {catalog} from './reference.mjs';
import {decodeReadRequest,wireCatalogWindow,wireQuote,wireStatus,wireRecovery} from './wire.mjs';

const kinds=['catalog-request','quote-request','status-request','recovery-request'];
const outcome=(status,wire=null)=>Object.freeze({status,wire});
// Local wrapper lifetimes mirror the underlying catalogue session and quote
// read budgets. Immediate status/recovery do not compete with those budgets.
const handoffBounds=Object.freeze({catalog:[16,4],quote:[8,2],immediate:[1,1]});
const handoffClass=kind=>kind==='catalog-request'?'catalog':kind==='quote-request'?'quote':'immediate';
const hasMethods=(dependency,methods)=>methods.every(method=>typeof dependency?.[method]==='function');

// In-process composition of the offline reference only. The caller supplies
// context, request identity and kind independently of the encoded message.
// No transport listener, authentication, payment or journal write is exposed.
export class ReferenceReadService {
  #market;#quotes;#journal;#recovery;#caps;#clock;#recoveryLimit;#policy;#reads=new Set();
  constructor(config) {
    if(!config||typeof config!=='object'||Array.isArray(config))throw Error('reference read configuration');
    const {catalogSessions,quoteCoordinator,journal,recoveryInbox,policy,capabilities={},clock,recoveryLimit=100}=config;
    if(typeof clock!=='function'||!Number.isInteger(recoveryLimit)||recoveryLimit<1||recoveryLimit>100)throw Error('reference read configuration');
    const policyKeys=['domain','network','profile'];
    if(!policy||typeof policy!=='object'||Array.isArray(policy)||Object.keys(policy).length!==3
        ||!policyKeys.every(key=>Object.hasOwn(policy,key)&&typeof policy[key]==='string'))throw Error('reference read configuration');
    const boundPolicy=Object.freeze({domain:policy.domain,network:policy.network,profile:policy.profile});
    if(!hasMethods(catalogSessions,['matchesPolicy','logout','start','next','resolveSelection','validateWindowHandoff','discardUndeliveredWindow'])
        ||!hasMethods(journal,['matchesPolicy','read'])
        ||!hasMethods(quoteCoordinator,['isBoundTo','logout','issue','validateQuoteHandoff','discardUndelivered'])
        ||!hasMethods(recoveryInbox,['isBoundTo','logout','start','next','close'])
        ||catalogSessions.matchesPolicy(boundPolicy)!==true||journal.matchesPolicy(boundPolicy)!==true
        ||quoteCoordinator.isBoundTo(catalogSessions,journal)!==true||recoveryInbox.isBoundTo(journal)!==true)throw Error('reference read configuration');
    this.#policy=boundPolicy;
    this.#market=catalogSessions;
    this.#quotes=quoteCoordinator;
    this.#journal=journal;
    this.#recovery=recoveryInbox;
    this.#caps=Object.freeze({preview:capabilities?.preview===true,orders:capabilities?.orders===true});
    this.#clock=clock;
    this.#recoveryLimit=recoveryLimit;
  }
  // Trusted host invokes this only after independently authenticating the
  // owner and stopping that account's requests. There is deliberately no
  // corresponding wire kind. Existing journal orders are never removed.
  logout(owner) {
    let bound;
    try {
      if(!owner||typeof owner!=='object'||Array.isArray(owner)||Object.keys(owner).length!==4
        ||!['account','domain','network','profile'].every(key=>Object.hasOwn(owner,key)))return false;
      const {account}=catalog({scope:{account:owner.account,collection:'1'},rows:[]},{account:owner.account,collection:'1'},0).scope;
      bound=Object.freeze({account,domain:owner.domain,network:owner.network,profile:owner.profile});
      if(!['domain','network','profile'].every(key=>bound[key]===this.#policy[key]))return false;
    }catch{return false;}
    // Retire this account's pending wrapper handoffs before cancelling or
    // closing dependencies. Keep the bounded entries until wrapper settlement.
    for(const read of this.#reads)if(read.account===bound.account)read.retired=true;
    // Close the catalogs first, then retire quote state and clear recovery
    // continuations. Attempt every scoped cleanup even if one reports failure.
    let complete=true;
    try{this.#market.logout(bound);}catch{complete=false;}
    try{if(this.#quotes.logout(bound)!==true)complete=false;}catch{complete=false;}
    try{this.#recovery.logout(bound.account);}catch{complete=false;}
    return complete;
  }
  #beginRead(kind,account) {
    const category=handoffClass(kind),[totalLimit,accountLimit]=handoffBounds[category];
    let total=0,owned=0;
    for(const read of this.#reads)if(read.category===category){total++;if(read.account===account)owned++;}
    if(total>=totalLimit||owned>=accountLimit)return null;
    const ticket={account,category,retired:false};
    this.#reads.add(ticket);return ticket;
  }
  async read(input) {
    let body,bound,kind,request,context,raw,signal;
    try {
      if(!input||typeof input!=='object'||Array.isArray(input))return outcome('rejected');
      ({kind,request,context,raw,signal}=input);
      if(!kinds.includes(kind))return outcome('rejected');
      const scope=catalog({scope:context.scope,rows:[]},context.scope,0).scope;
      bound=Object.freeze({...context,scope});
      if(!['domain','network','profile'].every(key=>Object.hasOwn(bound,key)&&bound[key]===this.#policy[key]))return outcome('rejected');
      body=decodeReadRequest(raw,this.#caps,kind,request,scope);
      if(signal!==undefined&&!(signal instanceof AbortSignal))return outcome('rejected');
    }catch{return outcome('rejected');}
    if(signal?.aborted)return outcome('cancelled');
    const ticket=this.#beginRead(kind,bound.scope.account);
    if(!ticket)return outcome(handoffClass(kind)==='immediate'?'unavailable':'refresh');
    const active=()=>!ticket.retired&&!signal?.aborted;

    let window,page,quote,handedOff=false;
    try {
      let wire;
      switch(kind) {
        case 'catalog-request':
          window=body.handle===null
            ?await this.#market.start(bound,{signal})
            :await this.#market.next(bound,body.handle,body.continuation,{signal});
          if(!active())return outcome('cancelled');
          wire=wireCatalogWindow(this.#caps,request,window,bound.scope,this.#clock());
          break;
        case 'quote-request': {
          const selected=this.#market.resolveSelection(bound,body);
          quote=await this.#quotes.issue(bound,body.handle,selected,{signal});
          if(!active())return outcome('cancelled');
          wire=wireQuote(this.#caps,request,quote,bound.scope,selected,this.#clock());
          break;
        }
        case 'status-request':
          wire=wireStatus(this.#caps,request,this.#journal,bound.scope,body.order);
          break;
        case 'recovery-request':
          page=body.continuation===null
            ?this.#recovery.start(bound.scope,this.#recoveryLimit)
            :this.#recovery.next(bound.scope,body.continuation);
          if(!active())return outcome('cancelled');
          wire=wireRecovery(this.#caps,request,page,bound.scope);
          break;
      }
      if(!active())return outcome('cancelled');
      // The dependency can have prepared a result before a normal registry,
      // view or lease change. Recheck its exact retained state after encoding
      // (including the service clock sample), immediately before handoff.
      if(window)this.#market.validateWindowHandoff(bound,window);
      if(quote)this.#quotes.validateQuoteHandoff(bound,body.handle,quote);
      if(!active())return outcome('cancelled');
      handedOff=true;
      // These outcome labels are local caller results, not a wire extension.
      return wire===null?outcome('missing'):outcome('ok',wire);
    }catch(error){
      if(!active())return outcome('cancelled');
      const refresh=kind==='catalog-request'?'CATALOG_REFRESH':kind==='quote-request'?'QUOTE_REFRESH':kind==='recovery-request'?'RECOVERY_REFRESH':null;
      return outcome((refresh!==null&&error?.code===refresh)||(kind==='quote-request'&&error?.code==='CATALOG_REFRESH')?'refresh':'unavailable');
    }finally{
      // If serialization/cancellation prevents delivery, discard the view or
      // newly issued recovery continuation instead of leaving an orphan lease.
      // Discard only the exact newly issued, undelivered quote lease. No order
      // has been recorded or submitted here.
      if(!handedOff){
        if(window)try{this.#market.discardUndeliveredWindow(bound,window);}catch{}
        if(page?.continuation)try{this.#recovery.close(bound.scope,page.continuation);}catch{}
        if(quote)try{this.#quotes.discardUndelivered(bound,body.handle,quote);}catch{}
      }
      this.#reads.delete(ticket);
    }
  }
}
