import {createHash,randomBytes} from 'node:crypto';
import {catalog} from './reference.mjs';
import {CanonicalRegistry, canonicalAssetId} from './canonical-registry.mjs';
export {canonicalAssetId} from './canonical-registry.mjs';

// Read-only laboratory adapter for the documented off-chain collection feed.
// Provider metadata never establishes canonical Telegram identity or delivery.
const MAX_PAGES = 4;
const PAGE_SIZE = 50;
const MAX_BYTES = 512 * 1024;
const MAX_AMOUNT = 1000000000000000n;
const WINDOW_PAGES = 2;
const SESSION_PAGES = 20;
const MAX_SESSIONS = 16;
const MAX_ACCOUNT_SESSIONS = 4;
const MAX_FETCHES = 8;
const MAX_ACCOUNT_FETCHES = 2;
const LEASE_SECONDS = 120;
const invariant = (ok, reason) => { if (!ok) throw new Error(reason); };
const object = v => v && typeof v === 'object' && !Array.isArray(v);
const opaque = (v, limit=256) => typeof v === 'string' && v.length > 0 && v.length <= limit && [...v].every(c=>c.charCodeAt(0)>=33 && c.charCodeAt(0)<=126);
const token = (v, limit=128) => opaque(v,limit) && /^[A-Za-z0-9_-]+$/.test(v);
const collectionKey = v => opaque(v) && /^[A-Za-z0-9_:-]+$/.test(v);
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const validClock = v => Number.isSafeInteger(v) && v >= 0;
const privateContext = Object.freeze({domain:'offline',network:'synthetic',profile:'offchain-fixed-native',registryRevision:'fixture-v1',query:'all',generation:'legacy-preview'});
const bindingKeys = Object.freeze(['scope','provider','domain','network','profile','registryRevision','query','generation','expiresAt','gift','canonicalAsset','address','collectionAddress','nativeDeliveryEligible','priceUnit','kind','saleType','ownerAddress','actualOwnerAddress','providerVersion','currency','contractType','contractAddress','price','marketplaceFee','marketplaceFeeAddress','royaltyAmount','royaltyAddress']);
const randomToken = () => randomBytes(24).toString('base64url');
const refreshError = () => Object.assign(new Error('catalog refresh required'),{code:'CATALOG_REFRESH'});
function amount(v, positive=false) {
  invariant(typeof v === 'string' && v.length <= 16 && /^(0|[1-9][0-9]*)$/.test(v) && !/\s/.test(v), 'amount');
  const n = BigInt(v);
  invariant(n <= MAX_AMOUNT && (!positive || n > 0n), 'amount range');
  return n;
}
function normalizedBinding(binding) {
  invariant(object(binding) && Object.keys(binding).length===bindingKeys.length && bindingKeys.every(k=>Object.hasOwn(binding,k)),'binding fields');
  const {expiresAt}=binding;
  invariant(validClock(expiresAt) && expiresAt>0,'binding expiry');
  const scope=catalog({scope:binding.scope,rows:[]},binding.scope,expiresAt-1).scope;
  invariant(binding.provider==='getgems' && binding.nativeDeliveryEligible===true && binding.priceUnit==='nano' && binding.kind==='OffchainNft' && binding.saleType==='FixPriceSale' && binding.currency==='TON' && binding.contractType==='offchain','binding profile');
  invariant(['domain','network','profile','registryRevision','query','generation','gift'].every(k=>token(binding[k])),'binding identity');
  invariant(binding.canonicalAsset===canonicalAssetId(scope.collection,binding.gift),'canonical asset identity');
  invariant(['address','collectionAddress','ownerAddress','actualOwnerAddress','marketplaceFeeAddress','royaltyAddress'].every(k=>opaque(binding[k])) && opaque(binding.providerVersion,512) && (binding.contractAddress===null || opaque(binding.contractAddress)),'binding provider identity');
  invariant(amount(binding.marketplaceFee)+amount(binding.royaltyAmount)<=amount(binding.price,true),'binding accounting');
  return Object.freeze(Object.fromEntries(bindingKeys.map(k=>[k,k==='scope'?scope:binding[k]])));
}
function listingForBinding(binding) {
  return Object.freeze({gift:binding.gift,version:createHash('sha256').update(JSON.stringify(binding)).digest('hex'),price:binding.price,expiresAt:binding.expiresAt});
}

// Deterministic fixture/readback helper; not a trusted issuance operation.
export function listingFromIssuedBinding(binding) {
  return listingForBinding(normalizedBinding(binding));
}

// Pure consistency check of an already trusted server-private record. A valid
// fingerprint is not a signature, source authentication or authorization.
export function matchesIssuedBinding(binding,listing) {
  try {
    const normalized=normalizedBinding(binding),expected=listingForBinding(normalized);
    const {rows}=catalog({scope:normalized.scope,rows:[listing]},normalized.scope,normalized.expiresAt-1);
    return same(rows[0],expected);
  } catch{return false;}
}
function page(raw) {
  invariant(typeof raw === 'string' && Buffer.byteLength(raw,'utf8') <= MAX_BYTES, 'page size');
  const data = JSON.parse(raw);
  invariant(object(data) && data.success === true && object(data.response), 'provider response');
  const {items,cursor} = data.response;
  invariant(Array.isArray(items) && items.length <= PAGE_SIZE, 'page count');
  invariant(cursor === null || opaque(cursor,512), 'cursor');
  invariant(items.length > 0 || cursor === null, 'empty nonterminal page');
  return {items,cursor};
}

function candidate(raw, collectionAddress, scope, identityByAddress, expiresAt, context=privateContext) {
  invariant(object(raw) && opaque(raw.address) && raw.collectionAddress === collectionAddress, 'provider identity');
  const identity = identityByAddress(raw.address,Object.freeze({
    collectionAddress,collection:scope.collection,domain:context.domain,
    network:context.network,profile:context.profile,registryRevision:context.registryRevision,
  }));
  // The registry is a separate trusted input, not a provider row or name parser.
  if (identity === null || identity === undefined) return null;
  invariant(object(identity) && identity.address === raw.address && identity.collectionAddress === collectionAddress && identity.collection === scope.collection, 'registry mismatch');
  if (identity.nativeDeliveryEligible !== true || identity.priceUnit !== 'nano') return null;
  if (raw.kind !== 'OffchainNft' || raw.sale?.type !== 'FixPriceSale' || raw.sale?.contractType !== 'offchain' || raw.sale?.currency !== 'TON') return null;
  if (raw.warning !== null && raw.warning !== undefined) return null;
  const sale = raw.sale;
  invariant(opaque(raw.ownerAddress) && opaque(raw.actualOwnerAddress) && opaque(sale.version,512), 'sale identity');
  const price = amount(sale.fullPrice,true);
  const marketplaceFee = amount(sale.marketplaceFee);
  const royalty = amount(sale.royaltyAmount);
  invariant(marketplaceFee + royalty <= price, 'fee accounting');
  invariant(opaque(sale.marketplaceFeeAddress) && opaque(sale.royaltyAddress), 'fee identity');
  invariant(sale.contractAddress === null || opaque(sale.contractAddress), 'contract identity');
  const canonicalAsset=canonicalAssetId(scope.collection,identity.gift);
  invariant(identity.canonicalAsset===undefined || identity.canonicalAsset===canonicalAsset,'registry canonical identity');
  const binding = normalizedBinding({
    scope, provider:'getgems', domain:context.domain, network:context.network,
    profile:context.profile, registryRevision:context.registryRevision,
    query:context.query, generation:context.generation, expiresAt,
    gift:identity.gift, canonicalAsset, address:raw.address, collectionAddress,
    nativeDeliveryEligible:true, priceUnit:'nano', kind:raw.kind, saleType:sale.type,
    ownerAddress:raw.ownerAddress, actualOwnerAddress:raw.actualOwnerAddress,
    providerVersion:sale.version, currency:sale.currency, contractType:sale.contractType,
    contractAddress:sale.contractAddress, price:sale.fullPrice,
    marketplaceFee:sale.marketplaceFee, marketplaceFeeAddress:sale.marketplaceFeeAddress,
    royaltyAmount:sale.royaltyAmount, royaltyAddress:sale.royaltyAddress,
  });
  const listing = listingForBinding(binding);
  return {listing,binding};
}

// Re-read the exact item through an approved server adapter before quoting.
// This compares a fresh provider observation; it is not an atomic execution
// guarantee and does not extend the previously advertised expiry.
export function revalidateListing({scope,collectionAddress,selected,issuedBinding,raw,identityByAddress,now}) {
  // issuedBinding is a trusted private record from issuance, not client input.
  try {
    const issued=normalizedBinding(issuedBinding);
    const before = catalog({scope,rows:[selected]},scope,now);
    const current = candidate(raw,collectionAddress,before.scope,identityByAddress,issued.expiresAt,issued);
    invariant(current && same(current.binding,issued) && same(current.listing,before.rows[0]), 'listing changed');
    return Object.freeze(current);
  } catch {throw refreshError();}
}

// A bounded request whose late result is ignored even when the injected
// transport does not honor AbortSignal. Errors are not exposed to the client.
async function boundedWindow(signal,timeoutMs,run) {
  invariant(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 5000, 'timeout');
  const deadline = performance.now()+timeoutMs;
  const controller = new AbortController();
  const cancel = ()=>controller.abort();
  if (signal?.aborted) cancel();
  signal?.addEventListener('abort',cancel,{once:true});
  const timer = setTimeout(cancel,timeoutMs);
  function check() {
    controller.signal.throwIfAborted();
    invariant(performance.now() < deadline,'catalog timeout');
  }
  async function read(fetchPage,params) {
    check();
    let listener;
    try {
      const aborted = new Promise((_,reject)=>{
        listener=()=>reject(controller.signal.reason);
        controller.signal.addEventListener('abort',listener,{once:true});
      });
      const result = await Promise.race([Promise.resolve().then(()=>{controller.signal.throwIfAborted();return fetchPage(params,controller.signal);}),aborted]);
      check();
      return page(result);
    } finally {controller.signal.removeEventListener('abort',listener);}
  }
  try {check();const result=await run(check,read);check();return result;} finally {clearTimeout(timer);signal?.removeEventListener('abort',cancel);}
}

// fetchPage accepts typed parameters for the documented collection endpoint.
// No URL or credentials are generated here. A production adapter must enforce
// streaming body limits and rate limits before handing a response to this model.
export async function loadPreview({scope, collectionAddress, fetchPage, identityByAddress, clock, signal, timeoutMs=5000}) {
  const started = clock();
  invariant(Number.isSafeInteger(started) && started >= 0 && started <= Number.MAX_SAFE_INTEGER-120, 'clock');
  const validated = catalog({scope,rows:[]},scope,started).scope;
  invariant(opaque(collectionAddress), 'collection address');
  const expiresAt = started+120;
  const bindings = new Map(), versions = new Map(), addresses = new Set(), cursors = new Set();
  let cursor = null;
  return boundedWindow(signal,timeoutMs,async(check,read)=>{
    for (let i=0;i<MAX_PAGES;i++) {
      const result = await read(fetchPage,Object.freeze({collectionAddress,after:cursor,limit:PAGE_SIZE}));
      for (const raw of result.items) {
        check();
        invariant(object(raw) && opaque(raw.address) && !addresses.has(raw.address), 'duplicate provider item');
        addresses.add(raw.address);
        const value = candidate(raw,collectionAddress,validated,identityByAddress,expiresAt);
        if (!value) continue;
        invariant(!bindings.has(value.listing.gift) && bindings.size < 100, 'duplicate or excess gift');
        bindings.set(value.listing.gift,value.binding);
        versions.set(value.listing.gift,value.listing);
      }
      if (result.cursor === null) {
        check();
        const now = clock();
        invariant(Number.isSafeInteger(now) && now >= started && now < expiresAt, 'clock moved or expired');
        return Object.freeze({catalog:catalog({scope:validated,rows:[...versions.values()]},validated,now),bindings:Object.freeze([...bindings.values()])});
      }
      invariant(!cursors.has(result.cursor), 'repeated cursor');
      cursors.add(result.cursor); cursor=result.cursor;
    }
    throw new Error('catalog page budget exhausted');
  }).catch(()=>{throw refreshError();});
}

// Laboratory server-owned issuance and continuation table. The authenticated
// context and policy inputs must be obtained independently of client values.
// Restart invalidates all outstanding tokens and advertisements; no persistence,
// real registry, authorization, network or payment operation is implemented.
export class CatalogSessions {
  #sessions = new Map();
  #tokens = new Map();
  #advertisements = new Map();
  #fetches = new Map();
  #fetchCount = 0;
  #policy;
  #fetchPage;
  #identityByAddress;
  #registryRevision;
  #clock;
  #monotonic;
  #lastClock = null;
  constructor({policy,registry,fetchPage,identityByAddress,registryRevision,clock,monotonic=()=>performance.now()}) {
    invariant(object(policy) && ['domain','network','profile'].every(k=>token(policy[k],64)), 'catalog policy');
    if(registry!==undefined) {
      invariant(registry instanceof CanonicalRegistry && registry.isPolicy(policy) && identityByAddress===undefined && registryRevision===undefined,'catalog registry');
      identityByAddress=(address,context)=>registry.lookup(address,context);
      registryRevision=()=>registry.revision();
    }
    // The callback form is retained for older synthetic fixtures, not an
    // approved registry or production provider identity authority.
    invariant([fetchPage,identityByAddress,registryRevision,clock,monotonic].every(f=>typeof f==='function'), 'catalog adapters');
    this.#policy=Object.freeze({domain:policy.domain,network:policy.network,profile:policy.profile});
    this.#fetchPage=fetchPage;
    this.#identityByAddress=identityByAddress;
    this.#registryRevision=registryRevision;
    this.#clock=clock;
    this.#monotonic=monotonic;
  }
  matchesPolicy(policy) {
    return !!object(policy)&&Object.keys(policy).length===3
      &&['domain','network','profile'].every(k=>Object.hasOwn(policy,k)&&policy[k]===this.#policy[k]);
  }
  #context(value) {
    invariant(object(value) && Object.keys(value).length===7 && ['scope','collectionAddress','domain','network','profile','registryRevision','query'].every(k=>Object.hasOwn(value,k)), 'catalog context');
    const scope = catalog({scope:value.scope,rows:[]},value.scope,0).scope;
    invariant(collectionKey(value.collectionAddress) && token(value.query) && token(value.registryRevision), 'catalog context');
    invariant(value.domain===this.#policy.domain && value.network===this.#policy.network && value.profile===this.#policy.profile, 'catalog policy');
    return Object.freeze({scope,collectionAddress:value.collectionAddress,domain:value.domain,network:value.network,profile:value.profile,registryRevision:value.registryRevision,query:value.query});
  }
  // The clock is shared by every view in this adapter. A correction or invalid
  // sample invalidates retained leases rather than allowing them to revive.
  #time() {
    try {
      const wall=this.#clock(),mono=this.#monotonic();
      invariant(validClock(wall) && wall<=Number.MAX_SAFE_INTEGER-LEASE_SECONDS && Number.isFinite(mono) && mono>=0 && mono<=Number.MAX_SAFE_INTEGER-LEASE_SECONDS*1000,'catalog clock');
      invariant(!this.#lastClock || (wall>=this.#lastClock.wall && mono>=this.#lastClock.mono),'catalog clock');
      this.#lastClock={wall,mono};return this.#lastClock;
    } catch(error) {
      this.#lastClock=null;
      for(const session of [...this.#sessions.values()])this.#drop(session);
      throw error;
    }
  }
  #check(session,{wall,mono}=this.#time()) {
    try {
      invariant(session.active && this.#registryRevision()===session.context.registryRevision,'registry changed');
      invariant(wall>=session.lastWall && wall<session.expiresAt && mono>=session.lastMono && mono-session.startedMono<LEASE_SECONDS*1000,'catalog expired');
      session.lastWall=wall;session.lastMono=mono;
      return wall;
    } catch(error) {
      // A lease/revision failure is final for this view, including lookups.
      this.#drop(session);throw error;
    }
  }
  #drop(session) {
    if(!session.active)return;
    session.active=false;
    if(session.continuation) this.#tokens.delete(session.continuation);
    for(const version of session.ads) this.#advertisements.delete(version);
    this.#sessions.delete(session.handle);
    session.controller.abort();
  }
  #prune(sample) {
    for (const session of this.#sessions.values()) {
      try {this.#check(session,sample);} catch {/* the invalid view was dropped */}
    }
  }
  async start(context,{signal,timeoutMs=5000}={}) {
    let session;
    try {
      const sample=this.#time(), {wall:started,mono:startedMono}=sample;
      const normalized=this.#context(context);
      this.#prune(sample);
      invariant(normalized.registryRevision===this.#registryRevision(),'registry changed');
      invariant(this.#sessions.size<MAX_SESSIONS && [...this.#sessions.values()].filter(s=>s.context.scope.account===normalized.scope.account).length<MAX_ACCOUNT_SESSIONS, 'catalog session budget');
      const handle=randomToken(),generation=randomToken();
      invariant(!this.#sessions.has(handle) && ![...this.#sessions.values()].some(s=>s.generation===generation),'catalog generation');
      session={context:normalized,handle,generation,expiresAt:started+LEASE_SECONDS,
        lastWall:started,lastMono:startedMono,startedMono,cursor:null,pages:0,
        addresses:new Set(),gifts:new Set(),cursors:new Set(),ads:new Set(),
        active:true,busy:true,continuation:null,window:null,controller:new AbortController()};
      this.#sessions.set(handle,session);
      return await this.#window(session,signal,timeoutMs);
    } catch {if(session) this.#drop(session);throw refreshError();}
  }
  async next(context,handle,continuation,{signal,timeoutMs=5000}={}) {
    let session;
    try {
      const sample=this.#time();const normalized=this.#context(context);
      const found=token(continuation) && this.#tokens.get(continuation);
      // Wrong context or a competing request cannot invalidate another caller's
      // active session. A consumed token requires an explicit fresh lookup.
      invariant(found && found.handle===handle && !found.busy && same(found.context,normalized),'continuation');
      session=found;
      this.#check(session,sample);
      session.busy=true;
      return await this.#window(session,signal,timeoutMs);
    } catch {if(session) this.#drop(session);throw refreshError();}
  }
  async #fetch(session,params,signal) {
    // Keep a slot until the injected operation actually settles. A late or
    // ignored cancellation cannot release transport capacity prematurely.
    const account=session.context.scope.account;
    const used=this.#fetches.get(account)??0;
    this.#check(session);signal.throwIfAborted();
    invariant(this.#fetchCount<MAX_FETCHES && used<MAX_ACCOUNT_FETCHES,'catalog fetch budget');
    this.#fetchCount++;this.#fetches.set(account,used+1);
    try {return await this.#fetchPage(params,signal);}
    finally {
      this.#fetchCount--;
      const remaining=this.#fetches.get(account)-1;
      if(remaining)this.#fetches.set(account,remaining);else this.#fetches.delete(account);
    }
  }
  async #window(session,signal,timeoutMs) {
    const combined=signal ? AbortSignal.any([signal,session.controller.signal]) : session.controller.signal;
    // Stage all page state, including deduplication and bindings. A failure or
    // abort never commits a partial window and invalidates the old session.
    const addresses=new Set(session.addresses),gifts=new Set(session.gifts),cursors=new Set(session.cursors);
    const issued=[];
    let cursor=session.cursor,pages=session.pages;
    const context=session.context;
    const result=await boundedWindow(combined,timeoutMs,async(check,read)=>{
      for(let i=0;i<WINDOW_PAGES && pages<SESSION_PAGES;i++) {
        this.#check(session);
        const response=await read((params,signal)=>this.#fetch(session,params,signal),Object.freeze({collectionAddress:context.collectionAddress,after:cursor,limit:PAGE_SIZE}));
        this.#check(session);pages++;
        for (const raw of response.items) {
          check();this.#check(session);
          invariant(object(raw) && opaque(raw.address) && !addresses.has(raw.address), 'duplicate provider item');
          addresses.add(raw.address);
          const value=candidate(raw,context.collectionAddress,context.scope,this.#identityByAddress,session.expiresAt,{...context,generation:session.generation});
          if (!value) continue;
          invariant(!gifts.has(value.listing.gift), 'duplicate gift');
          gifts.add(value.listing.gift);issued.push(Object.freeze(value));
        }
        cursor=response.cursor;
        if(cursor===null) break;
        invariant(!cursors.has(cursor),'repeated cursor');cursors.add(cursor);
      }
      check();const now=this.#check(session);
      const snapshot=catalog({scope:context.scope,rows:issued.map(v=>v.listing)},context.scope,now);
      const complete=cursor===null, capped=!complete && pages===SESSION_PAGES;
      const continuation=complete || capped ? null : randomToken();
      return Object.freeze({catalog:snapshot,handle:session.handle,continuation,complete,capped});
    });
    // Check cancellation and expiry again after the awaited window, before the
    // synchronous commit. No external effects are involved.
    combined.throwIfAborted();this.#check(session);
    invariant(issued.every(v=>!this.#advertisements.has(v.listing.version)), 'issuance conflict');
    invariant(!result.continuation || !this.#tokens.has(result.continuation),'continuation conflict');
    if(session.continuation) this.#tokens.delete(session.continuation);
    session.cursor=cursor;session.pages=pages;
    session.addresses=addresses;session.gifts=gifts;session.cursors=cursors;
    session.continuation=result.continuation;session.window=result;session.busy=false;
    if(result.continuation) this.#tokens.set(result.continuation,session);
    for(const entry of issued){session.ads.add(entry.listing.version);this.#advertisements.set(entry.listing.version,{session,entry});}
    return result; // public projection only; no provider cursor/binding escapes
  }
  // Trusted in-process handoff validation. Recheck the retained lease after
  // the awaited window and response preparation, without a provider read.
  validateWindowHandoff(context,window) {
    try {
      const normalized=this.#context(context);
      const session=token(window?.handle)&&this.#sessions.get(window.handle);
      invariant(session&&same(session.context,normalized),'unknown window');
      this.#check(session);
      invariant(session.active&&this.#sessions.get(session.handle)===session&&
        !session.busy&&session.window===window&&session.continuation===window.continuation,'window changed');
    }catch{throw refreshError();}
  }
  // Exact undelivered-result cleanup is narrower than the host's whole-view
  // close operation and must not retire a newer continuation/window.
  discardUndeliveredWindow(context,window) {
    try {
      const normalized=this.#context(context);
      const session=token(window?.handle)&&this.#sessions.get(window.handle);
      if(!session||!same(session.context,normalized)||session.busy||session.window!==window)return false;
      this.#drop(session);return true;
    }catch{return false;}
  }
  #lookupSelection(context,handle,gift,version) {
    const sample=this.#time(),normalized=this.#context(context);
    const session=token(handle)&&this.#sessions.get(handle);
    invariant(session && same(session.context,normalized),'unknown issuance');
    const now=this.#check(session,sample);
    invariant(token(gift)&&token(version),'selection identity');
    const found=this.#advertisements.get(version);
    invariant(found && found.session===session && found.entry.listing.gift===gift,'unknown issuance');
    return {entry:found.entry,now,scope:normalized.scope};
  }
  #lookup(context,handle,selected) {
    const {entry,now,scope}=this.#lookupSelection(context,handle,selected?.gift,selected?.version);
    const {rows}=catalog({scope,rows:[selected]},scope,now);
    invariant(same(rows[0],entry.listing),'listing changed');
    return {entry,now};
  }
  // The canonical read-only quote request identifies a retained selection
  // without carrying its price or expiry. Resolve only the server-held public
  // listing in the independently supplied context; private bindings remain in
  // lookupIssued/revalidate for the trusted coordinator. No request dispatch.
  resolveSelection(context,request) {
    try {
      invariant(object(request)&&Object.keys(request).length===3&&['handle','gift','version'].every(k=>Object.hasOwn(request,k)),'quote selection');
      const {entry,now,scope}=this.#lookupSelection(context,request.handle,request.gift,request.version);
      return catalog({scope,rows:[entry.listing]},scope,now).rows[0];
    }catch {throw refreshError();}
  }
  lookupIssued(context,handle,selected) {
    try {return this.#lookup(context,handle,selected).entry;}
    catch {throw refreshError();}
  }
  revalidate(context,handle,selected,raw) {
    try {
      const {entry:issued,now}=this.#lookup(context,handle,selected);
      const result=revalidateListing({scope:issued.binding.scope,collectionAddress:issued.binding.collectionAddress,selected:issued.listing,issuedBinding:issued.binding,raw,identityByAddress:this.#identityByAddress,now});
      this.#lookup(context,handle,selected);
      return Object.freeze(result); // server-private result for journal/quote boundary
    } catch {throw refreshError();}
  }
  close(context,handle) {
    try {
      // Closure uses the view's original authenticated context. It remains
      // available after clock failure or registry rotation.
      const normalized=this.#context(context);
      const session=token(handle)&&this.#sessions.get(handle);
      if(!session||!same(session.context,normalized)) return false;
      this.#drop(session);return true;
    } catch {return false;}
  }
  logout(owner) {
    try {
      invariant(object(owner)&&Object.keys(owner).length===4&&['account','domain','network','profile'].every(k=>Object.hasOwn(owner,k)),'catalog owner');
      const {account}=catalog({scope:{account:owner.account,collection:'1'},rows:[]},{account:owner.account,collection:'1'},0).scope;
      invariant(owner.domain===this.#policy.domain&&owner.network===this.#policy.network&&owner.profile===this.#policy.profile,'catalog owner');
      for(const session of this.#sessions.values())if(session.context.scope.account===account)this.#drop(session);
    } catch {throw refreshError();}
  }
}
