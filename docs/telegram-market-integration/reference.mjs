// Reference model for a proposed partner protocol. No network, credentials,
// signing, payment, custody, or provider calls. Do not deploy as a service.
const MAX = 1000000000000000n;
const MAX_ID = 18446744073709551615n;
const require = (condition, reason) => { if (!condition) throw new Error(reason); };
function fields(value, names) {
  require(value !== null && typeof value === 'object' && !Array.isArray(value), 'object');
  require(Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value, k)), 'fields');
}
function token(value) {
  require(typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) && !/\s/.test(value), 'token');
  return value;
}
function eventToken(value,prefix) {
  token(value);require(value.startsWith(prefix)&&value.length>prefix.length,'event namespace');return value;
}
function integer(value, max, positive = false) {
  require(typeof value === 'string' && value.length <= 20 && /^(0|[1-9][0-9]*)$/.test(value) && !/\s/.test(value), 'integer');
  const n = BigInt(value);
  require(n <= max && (!positive || n > 0n), 'range');
  return n;
}
function timestamp(value) {
  require(Number.isSafeInteger(value) && value >= 0, 'timestamp');
  return value;
}
function fresh(value, now) {
  timestamp(value); timestamp(now);
  require(value > now && value - now <= 120, 'expired');
}
function scope(value) {
  fields(value, ['account', 'collection']);
  integer(value.account, MAX_ID, true); integer(value.collection, MAX_ID, true);
  return Object.freeze({account: value.account, collection: value.collection});
}
function listing(value, now) {
  fields(value, ['gift', 'version', 'price', 'expiresAt']);
  token(value.gift); token(value.version); integer(value.price, MAX, true); fresh(value.expiresAt, now);
  return Object.freeze({gift: value.gift, version: value.version, price: value.price, expiresAt: value.expiresAt});
}
const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);

export function catalog(value, authenticatedScope, now) {
  timestamp(now);
  fields(value, ['scope', 'rows']);
  const bound = scope(authenticatedScope);
  require(equal(scope(value.scope), bound), 'scope');
  require(Array.isArray(value.rows) && value.rows.length <= 100, 'rows');
  const rows = Array.from(value.rows, v => listing(v, now));
  require(new Set(rows.map(r => r.gift)).size === rows.length, 'duplicate gift');
  return Object.freeze({scope: bound, rows: Object.freeze(rows)});
}

export function catalogWindow(value,authenticatedScope,now) {
  fields(value,['catalog','handle','continuation','complete','capped']);
  const {handle,continuation,complete,capped}=value;token(handle);
  require(typeof complete==='boolean'&&typeof capped==='boolean'&&!(complete&&capped),'window flags');
  if(complete||capped)require(continuation===null,'window complete');else token(continuation);
  const page=catalog(value.catalog,authenticatedScope,now);
  require(new Set(page.rows.map(r=>r.version)).size===page.rows.length,'duplicate window version');
  return Object.freeze({catalog:page,handle,continuation,complete,capped});
}

// Only construct a review from a trusted server-side inventory read and a
// provider quote. The auth context and authoritative listing are disjoint from
// client arguments. The upstream service must enforce version/total atomically.
export function review(value, authenticatedScope, authoritativeListing, now) {
  fields(value, ['scope','listing','order','fee','total','expiresAt']);
  const bound = scope(authenticatedScope), row = listing(authoritativeListing, now);
  require(equal(scope(value.scope), bound) && equal(listing(value.listing, now), row), 'changed identity or price');
  token(value.order); fresh(value.expiresAt, now);
  require(value.expiresAt <= row.expiresAt, 'quote outlives listing');
  const fee = integer(value.fee, MAX), total = integer(value.total, MAX, true);
  require(total === BigInt(row.price) + fee, 'price accounting');
  return Object.freeze({scope: bound, listing: row, order: value.order, fee: value.fee, total: value.total, expiresAt: value.expiresAt});
}

export function confirm(reviewed, current, authenticatedScope, authoritativeListing, now) {
  const original = review(reviewed, authenticatedScope, authoritativeListing, now);
  const latest = review(current, authenticatedScope, authoritativeListing, now);
  require(equal(original, latest), 'new review required');
  return latest;
}

// Restore the exact previously reviewed quote without extending its deadline.
export function restoreQuote(reviewed) {
  require(reviewed && Number.isSafeInteger(reviewed.expiresAt) && reviewed.expiresAt > 0, 'reviewed quote');
  return review(reviewed, reviewed.scope, reviewed.listing, reviewed.expiresAt - 1);
}

export const initialProgress = ()=>Object.freeze({status:'intent',operation:null,payment:null});
export function validProgress(value) {
  fields(value,['status','operation','payment']);
  const {status,operation,payment}=value;
  if(status==='intent'||status==='cancelled') require(operation===null&&payment===null,'progress');
  else if(status==='uncertain') {eventToken(operation,'local-');require(payment===null,'progress');}
  else if(['paid','delivered','refunded'].includes(status)){eventToken(operation,'local-');eventToken(payment,'payment-');require(operation!==payment,'progress');}
  else throw Error('progress');
  return Object.freeze({status,operation,payment});
}

export function statusRevision(status,compacted=false) {
  require(typeof compacted==='boolean','compacted');
  const revisions={intent:0,uncertain:1,paid:2,delivered:3,refunded:3,cancelled:1};
  require(Object.hasOwn(revisions,status)&&(!compacted||['delivered','refunded','cancelled'].includes(status)),'status revision');
  return revisions[status]+Number(compacted);
}

// Each kind describes separate synthetic authority evidence. A provider success
// flag, blockchain transfer, or profile-hosted gift is not native ownership.
// No actual evidence source, signing, dispatch or settlement is implemented.
export function observation(reviewed,evidence) {
  const saved=restoreQuote(reviewed);
  fields(evidence,['quote','kind','event','ref','amount','currency','recipient','gift','ownership']);
  require(equal(restoreQuote(evidence.quote),saved),'different order');
  token(evidence.event);
  require(evidence.recipient===saved.scope.account && evidence.gift===saved.listing.gift,'recipient or gift');
  const {kind,event,ref,amount,currency,recipient,gift,ownership}=evidence;
  if(kind==='submission'||kind==='cancel') {
    eventToken(event,'local-');
    require(ref===null && amount===null && currency===null && ownership===null,'marker shape');
  } else if(kind==='payment'||kind==='refund') {
    eventToken(event,kind==='payment'?'payment-':'refund-');eventToken(ref,kind==='payment'?'local-':'payment-');
    require(event!==ref && amount===saved.total && currency==='TON' && ownership===null,'amount or reference');
  } else if(kind==='delivery') {
    eventToken(event,'telegram-');eventToken(ref,'payment-');
    require(event!==ref && amount===null && currency===null && ownership==='native','ownership');
  } else throw Error('evidence kind');
  return Object.freeze({quote:saved,kind,event,ref,amount,currency,recipient,gift,ownership});
}

// The journal handles exact-event replay. This pure function only advances a
// new observation: definitely-unsubmitted intent -> uncertain -> paid -> final.
// The uncertain marker precedes any hypothetical submission; it is not authority
// to submit. Only an intent with no marker can be safely cancelled in this model.
export function advance(current, reviewed, evidence) {
  const progress=validProgress(current), o=observation(reviewed,evidence);
  require(o.event!==progress.operation && o.event!==progress.payment,'reused event');
  if(progress.status==='intent'&&o.kind==='submission')return Object.freeze({status:'uncertain',operation:o.event,payment:null});
  if(progress.status==='intent'&&o.kind==='cancel')return Object.freeze({status:'cancelled',operation:null,payment:null});
  if(progress.status==='uncertain'&&o.kind==='payment'&&o.ref===progress.operation)return Object.freeze({status:'paid',operation:progress.operation,payment:o.event});
  if(progress.status==='paid'&&o.ref===progress.payment&&(o.kind==='delivery'||o.kind==='refund'))return Object.freeze({status:o.kind==='delivery'?'delivered':'refunded',operation:progress.operation,payment:progress.payment});
  throw Error('transition');
}
