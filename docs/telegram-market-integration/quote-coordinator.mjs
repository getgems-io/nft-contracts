import {randomBytes} from 'node:crypto';
import {catalog,review,confirm} from './reference.mjs';

const randomToken=()=>randomBytes(24).toString('base64url');
const token=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(v)&&!/\s/.test(v);
const require=(ok)=>{if(!ok)throw Error('quote');};
const refresh=()=>Object.assign(Error('QUOTE_REFRESH'),{code:'QUOTE_REFRESH'});
const requireActive=signal=>{if(signal?.aborted)throw refresh();};
const scopeOf=scope=>catalog({scope,rows:[]},scope,0).scope;
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const hasMethods=(dependency,methods)=>methods.every(method=>typeof dependency?.[method]==='function');
const marker=(quote,kind)=>Object.freeze({quote,kind,event:`local-${quote.order}-${kind}`,ref:null,amount:null,currency:null,recipient:quote.scope.account,gift:quote.listing.gift,ownership:null});
// Fixture-only budgets, independent from any future negotiated service limits.
const MAX_QUOTE_LEASES=500,MAX_ACCOUNT_QUOTE_LEASES=16;
const MAX_ITEM_READS=8,MAX_ACCOUNT_ITEM_READS=2;

// All sources are injected synthetic laboratory dependencies. No dispatch or
// real quote, financial authorization, fee policy or provider operation exists.
export class QuoteCoordinator {
  #catalog;#journal;#readItem;#fee;#clock;#mono;#orderFactory;#entries=new Map();#issuing=new Set();#inFlight=0;#inFlightByAccount=new Map();
  constructor(config) {
    if(!config||typeof config!=='object'||Array.isArray(config))throw Error('quote coordinator configuration');
    const {catalogSessions,journal,readItem,fixtureFee,clock,monotonic=()=>performance.now(),orderFactory=randomToken}=config;
    if(![readItem,fixtureFee,clock,monotonic,orderFactory].every(callback=>typeof callback==='function')
        ||!hasMethods(catalogSessions,['lookupIssued','revalidate','matchesPolicy'])
        ||!hasMethods(journal,['read','record','markUncertain','cancelIntent']))throw Error('quote coordinator configuration');
    this.#catalog=catalogSessions;this.#journal=journal;this.#readItem=readItem;this.#fee=fixtureFee;this.#clock=clock;this.#mono=monotonic;this.#orderFactory=orderFactory;
  }
  isBoundTo(catalogSessions,journal){return this.#catalog===catalogSessions&&this.#journal===journal;}
  #now(){const wall=this.#clock(),mono=this.#mono();require(Number.isSafeInteger(wall)&&wall>=0&&wall<=Number.MAX_SAFE_INTEGER-120&&Number.isFinite(mono)&&mono>=0&&mono<=Number.MAX_SAFE_INTEGER-30000);return {wall,mono};}
  #lease(entry){
    const order=entry.quote.order;
    try {
      // A pending caller may still hold the old object after retirement.
      // Neither that object nor a corrected clock can revive the lease.
      require(this.#entries.get(order)===entry);
      const now=this.#now();
      require(this.#entries.get(order)===entry&&now.wall>=entry.lastWall&&now.mono>=entry.lastMono&&now.wall<entry.quote.expiresAt&&now.mono<entry.deadline);
      entry.lastWall=now.wall;entry.lastMono=now.mono;return now.wall;
    }catch(error){
      if(this.#entries.get(order)===entry)this.#entries.delete(order);
      throw error;
    }
  }
  async #freshItem(context,handle,selected,signal) {
    const issued=this.#catalog.lookupIssued(context,handle,selected);
    const account=issued.binding.scope.account,active=this.#inFlightByAccount.get(account)??new Set();
    require(this.#inFlight<MAX_ITEM_READS&&active.size<MAX_ACCOUNT_ITEM_READS);const controller=new AbortController();
    const abort=()=>controller.abort();if(signal?.aborted)abort();signal?.addEventListener('abort',abort,{once:true});
    const timer=setTimeout(abort,5000),deadline=performance.now()+5000;let listener;
    try {
      controller.signal.throwIfAborted();this.#inFlight++;active.add(controller);this.#inFlightByAccount.set(account,active);
      const pending=Promise.resolve().then(()=>{controller.signal.throwIfAborted();return this.#readItem(Object.freeze({address:issued.binding.address,collectionAddress:issued.binding.collectionAddress,domain:issued.binding.domain,network:issued.binding.network,profile:issued.binding.profile}),controller.signal);});
      // Retain both capacities until the injected operation actually settles,
      // even after an individual caller stops waiting for its result.
      pending.finally(()=>{this.#inFlight--;active.delete(controller);
        if(!active.size&&this.#inFlightByAccount.get(account)===active)this.#inFlightByAccount.delete(account);}).catch(()=>{});
      const aborted=new Promise((_,reject)=>{listener=()=>reject(controller.signal.reason);controller.signal.addEventListener('abort',listener,{once:true});});
      const raw=await Promise.race([pending,aborted]);controller.signal.throwIfAborted();require(performance.now()<deadline);
      return this.#catalog.revalidate(context,handle,selected,raw);
    }finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);if(listener)controller.signal.removeEventListener('abort',listener);}
  }
  #terms(scope,listing,order,expiresAt,issued,now) {
    const fee=this.#fee(issued.binding);
    require(typeof fee==='string'&&/^(0|[1-9][0-9]{0,15})$/.test(fee)&&!/\s/.test(fee));
    return review({scope,listing,order,fee,total:(BigInt(listing.price)+BigInt(fee)).toString(),expiresAt},scope,listing,now);
  }
  #prune(){for(const entry of this.#entries.values()){try{this.#lease(entry);}catch{/* retired by the lease check */}}}
  #hasLeaseCapacity(account){
    return this.#entries.size<MAX_QUOTE_LEASES
      &&[...this.#entries.values()].filter(entry=>entry.quote.scope.account===account).length<MAX_ACCOUNT_QUOTE_LEASES;
  }
  async issue(context,handle,selected,{signal}={}) {
    let ticket;
    try {
      requireActive(signal);
      const scope=scopeOf(context.scope);this.#prune();require(this.#hasLeaseCapacity(scope.account));
      ticket={account:scope.account};this.#issuing.add(ticket);
      const issued=await this.#freshItem(context,handle,selected,signal),now=this.#now();
      requireActive(signal);require(this.#issuing.has(ticket));
      const order=this.#orderFactory();require(token(order)&&!this.#entries.has(order)&&this.#hasLeaseCapacity(scope.account));
      require(this.#journal.read(scope,order)===null);
      const expiry=Math.min(selected.expiresAt,now.wall+30),quote=this.#terms(scope,issued.listing,order,expiry,issued,now.wall);
      requireActive(signal);
      this.#catalog.lookupIssued(context,handle,selected);
      require(this.#issuing.has(ticket));requireActive(signal);
      require(!this.#entries.has(order)&&this.#hasLeaseCapacity(scope.account));
      this.#entries.set(order,{quote,handle,lastWall:now.wall,lastMono:now.mono,deadline:now.mono+(expiry-now.wall)*1000});
      return quote;
    }catch{throw refresh();}finally{if(ticket)this.#issuing.delete(ticket);}
  }
  // Trusted in-process handoff validation, separate from a real confirmation
  // or reread. The exact local quote identity and its retained selection must
  // still be current; no journal write or provider operation is performed.
  validateQuoteHandoff(context,handle,quote) {
    try {
      const entry=this.#entries.get(quote?.order);
      require(entry&&entry.quote===quote&&entry.handle===handle&&equal(entry.quote.scope,scopeOf(context.scope)));
      this.#lease(entry);
      this.#catalog.lookupIssued(context,handle,quote.listing);
      require(this.#entries.get(quote.order)===entry);
    }catch{throw refresh();}
  }
  // Trusted host lifecycle only, separate from read requests and durable
  // orders. Remove the owner's ephemeral review identities and ask its
  // pending rereads to stop; each occupied read slot is released on settlement.
  logout(owner) {
    try {
      require(owner&&typeof owner==='object'&&!Array.isArray(owner)&&Object.keys(owner).length===4
        &&['account','domain','network','profile'].every(key=>Object.hasOwn(owner,key)));
      const {account}=scopeOf({account:owner.account,collection:'1'});
      require(this.#catalog.matchesPolicy({domain:owner.domain,network:owner.network,profile:owner.profile}));
      for(const ticket of this.#issuing)if(ticket.account===account)this.#issuing.delete(ticket);
      for(const [order,entry] of this.#entries)if(entry.quote.scope.account===account)this.#entries.delete(order);
      for(const controller of [...(this.#inFlightByAccount.get(account)??[])])controller.abort();
      return true;
    }catch{return false;}
  }
  // Trusted caller cleanup for an exact issued quote that never reached the
  // response handoff. This retires only an in-memory lease, not an order or
  // any journal state; do not call it on a successfully handed-off quote.
  discardUndelivered(context,handle,quote) {
    try {
      const entry=this.#entries.get(quote?.order);
      if(!entry||entry.quote!==quote||entry.handle!==handle||!equal(entry.quote.scope,scopeOf(context.scope))
          ||!this.#catalog.matchesPolicy({domain:context.domain,network:context.network,profile:context.profile}))return false;
      return this.#entries.delete(quote.order);
    }catch{return false;}
  }
  async #current(context,handle,reviewed,signal) {
    try {
      requireActive(signal);
      const entry=this.#entries.get(reviewed?.order),scope=scopeOf(context.scope);
      require(entry&&entry.handle===handle&&equal(entry.quote.scope,scope));this.#lease(entry);
      const issued=await this.#freshItem(context,handle,entry.quote.listing,signal),now=this.#lease(entry);
      requireActive(signal);
      const current=this.#terms(scope,issued.listing,entry.quote.order,entry.quote.expiresAt,issued,now);
      confirm(reviewed,entry.quote,scope,issued.listing,now);confirm(entry.quote,current,scope,issued.listing,now);
      requireActive(signal);
      // The journal invokes this gate at the local commitment boundary. An
      // abort observed before that synchronous gate is never a new commitment;
      // cancellation after a completed write must instead use journal status.
      return {entry,issued,current,clock:()=>{
        requireActive(signal);require(this.#entries.get(entry.quote.order)===entry);
        this.#catalog.lookupIssued(context,handle,entry.quote.listing);
        const now=this.#lease(entry);requireActive(signal);return now;
      }};
    }catch{throw refresh();}
  }
  async recordIntent(context,handle,reviewed,{signal}={}) {
    const {entry,issued,current,clock}=await this.#current(context,handle,reviewed,signal);
    requireActive(signal);if(this.#entries.get(entry.quote.order)!==entry)throw refresh();
    return this.#journal.record(entry.quote.scope,entry.quote,current,issued,clock);
  }
  async markUncertain(context,handle,reviewed,{signal}={}) {
    const {entry,issued,current,clock}=await this.#current(context,handle,reviewed,signal);
    requireActive(signal);if(this.#entries.get(entry.quote.order)!==entry)throw refresh();
    return this.#journal.markUncertain(entry.quote.scope,entry.quote.order,marker(entry.quote,'submission'),current,issued,clock);
  }
  // Status/cancel are independent of the expired or restarted quote session.
  cancelIntent(scope,order) {
    if(!token(order))throw refresh();
    const bound=scopeOf(scope),saved=this.#journal.read(bound,order);
    // Compaction intentionally removes the quote. For an already completed
    // cancellation, the verified scoped status suffices: no new marker or
    // write is needed. Other compacted terminal states remain noncancellable.
    if(saved?.compacted&&saved.status==='cancelled')return {status:'cancelled',changed:false};
    if(!saved?.quote)throw refresh();
    return this.#journal.cancelIntent(bound,order,marker(saved.quote,'cancel'));
  }
}

// Bounded private continuation for a live status-only scan (not a persistent
// exhaustive snapshot). Refresh to see orders added during the scan. No quote,
// provider pointer, marker or external effect. Restart drops all tokens.
export class RecoveryInbox {
  #journal;#clock;#mono;#tokens=new Map();#last=null;
  constructor(config){
    if(!config||typeof config!=='object'||Array.isArray(config))throw Error('recovery inbox configuration');
    const {journal,clock,monotonic=()=>performance.now()}=config;
    if(typeof clock!=='function'||typeof monotonic!=='function'||!hasMethods(journal,['listUnresolved']))throw Error('recovery inbox configuration');
    this.#journal=journal;this.#clock=clock;this.#mono=monotonic;
  }
  isBoundTo(journal){return this.#journal===journal;}
  #refresh(){return Object.assign(Error('RECOVERY_REFRESH'),{code:'RECOVERY_REFRESH'});}
  #now(){
    try {
      const wall=this.#clock(),mono=this.#mono();
      require(Number.isSafeInteger(wall)&&wall>=0&&wall<=Number.MAX_SAFE_INTEGER-120&&Number.isFinite(mono)&&mono>=0&&mono<=Number.MAX_SAFE_INTEGER-120000);
      require(!this.#last||(wall>=this.#last.wall&&mono>=this.#last.mono));
      this.#last={wall,mono};return this.#last;
    }catch{this.#tokens.clear();this.#last=null;throw this.#refresh();}
  }
  #fresh(lease,now){return now.wall<lease.wallExpiry&&now.mono<lease.monoExpiry;}
  #prune(now){for(const [k,v] of this.#tokens)if(!this.#fresh(v,now))this.#tokens.delete(k);}
  #page(scope,limit,after,lease){
    const result=this.#journal.listUnresolved(scope,{limit,after});let continuation=null;
    const now=this.#now();this.#prune(now);
    if(!this.#fresh(lease,now))throw this.#refresh();
    if(!result.complete){
      const owned=Array.from(this.#tokens.values()).filter(v=>v.scope.account===scope.account).length;
      if(this.#tokens.size>=16||owned>=4)throw this.#refresh();
      continuation=randomToken();if(this.#tokens.has(continuation))throw this.#refresh();
      this.#tokens.set(continuation,{scope,limit,after:result.after,...lease});
    }
    return Object.freeze({scope,items:Object.freeze(result.items.map(Object.freeze)),continuation,complete:result.complete});
  }
  start(scope,limit=100){const bound=scopeOf(scope),now=this.#now();this.#prune(now);return this.#page(bound,limit,null,{wallExpiry:now.wall+120,monoExpiry:now.mono+120000});}
  next(scope,continuation){
    const bound=scopeOf(scope),now=this.#now();this.#prune(now);const session=this.#tokens.get(continuation);
    if(!session||!equal(bound,session.scope))throw this.#refresh();
    this.#tokens.delete(continuation);return this.#page(bound,session.limit,session.after,{wallExpiry:session.wallExpiry,monoExpiry:session.monoExpiry});
  }
  // Lifecycle operations are scoped by the trusted adapter, independent of
  // clock validity, and do not alter the underlying journal.
  close(scope,continuation){
    const bound=scopeOf(scope),session=this.#tokens.get(continuation);
    return !!session&&equal(bound,session.scope)&&this.#tokens.delete(continuation);
  }
  logout(account){
    const owner=scopeOf({account,collection:'1'}).account;let count=0;
    for(const [k,v] of this.#tokens)if(v.scope.account===owner){this.#tokens.delete(k);count++;}
    return count;
  }
}
