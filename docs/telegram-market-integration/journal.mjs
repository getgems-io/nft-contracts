import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {openSync,closeSync,lstatSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {advance, catalog, confirm, initialProgress, observation, restoreQuote, statusRevision} from './reference.mjs';
import {matchesIssuedBinding,canonicalAssetId} from './catalog-adapter.mjs';
import {isProjectedEvidence} from './evidence-ingress.mjs';

const SCHEMA = 3;
const MAX_REFERENCE_ORDERS = 1000;
const MAX_STORED_JSON = 8192;
// These expressions contain only fixed schema column names and the reference's
// existing field limits. Bound the text before returning it to JavaScript.
// Empty text is deliberately invalid, unlike a legitimate compacted NULL.
const boundedText=(column,bytes)=>`CASE WHEN ${column} IS NULL OR length(CAST(${column} AS BLOB))<=${bytes} THEN ${column} ELSE '' END AS ${column}`;
const orderProjection=[boundedText('order_id',128),boundedText('account',20),boundedText('collection',20),
  boundedText('gift',128),boundedText('quote',MAX_STORED_JSON),boundedText('private_binding',MAX_STORED_JSON),
  boundedText('quote_hash',64),boundedText('asset_key',64),boundedText('status',9),'compacted','revision',boundedText('tombstone_hash',64)].join(',');
const eventProjection=[boundedText('event_id',128),boundedText('kind',10),boundedText('payload',MAX_STORED_JSON),
  boundedText('payload_hash',64)].join(',');
const eventIdentityProjection=[boundedText('order_id',128),boundedText('payload_hash',64)].join(',');
const definitions = Object.freeze({
  journal_meta:'CREATE TABLE journal_meta (id INTEGER PRIMARY KEY CHECK(id=1), policy TEXT NOT NULL) STRICT',
  orders:`CREATE TABLE orders (
    order_id TEXT PRIMARY KEY NOT NULL, account TEXT NOT NULL, collection TEXT NOT NULL,
    gift TEXT, quote TEXT, private_binding TEXT, quote_hash TEXT NOT NULL, asset_key TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('intent','uncertain','paid','delivered','refunded','cancelled')),
    compacted INTEGER NOT NULL CHECK(compacted IN (0,1)),
    revision INTEGER NOT NULL CHECK(revision BETWEEN 0 AND 4), tombstone_hash TEXT,
    CHECK((compacted=0 AND gift IS NOT NULL AND quote IS NOT NULL AND private_binding IS NOT NULL AND tombstone_hash IS NULL) OR
      (compacted=1 AND gift IS NULL AND quote IS NULL AND private_binding IS NULL AND tombstone_hash IS NOT NULL AND status IN ('delivered','refunded','cancelled')))
  ) STRICT`,
  one_active_asset:"CREATE UNIQUE INDEX one_active_asset ON orders(asset_key) WHERE status IN ('intent','uncertain','paid')",
  events:`CREATE TABLE events (
    seq INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, order_id TEXT NOT NULL REFERENCES orders(order_id),
    kind TEXT NOT NULL CHECK(kind IN ('submission','cancel','payment','delivery','refund')),
    payload TEXT, payload_hash TEXT NOT NULL
  ) STRICT`,
  order_events:'CREATE INDEX order_events ON events(order_id,seq)',
});
const normalizedSql=s=>typeof s==='string'?s.replace(/\s+/g,' ').trim():null;
const terminal = status=>['delivered','refunded','cancelled'].includes(status);
const statuses = ['intent','uncertain','paid','delivered','refunded','cancelled'];
const digest = value=>createHash('sha256').update(value).digest('hex');
const hash = value=>typeof value==='string' && value.length===64 && /^[a-f0-9]{64}$/.test(value);
const token = value=>typeof value==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) && !/\s/.test(value);
const opaque = value=>typeof value==='string' && value.length>0 && value.length<=256 && [...value].every(c=>c.charCodeAt(0)>=33&&c.charCodeAt(0)<=126);
class JournalError extends Error { constructor(code){super(code);this.code=code;} }
const check = (ok,code='INVALID_INPUT')=>{if(!ok)throw new JournalError(code);};
function sanitized(error) {
  if(error instanceof JournalError)return error;
  if(error?.code==='ERR_SQLITE_ERROR') {
    const base=Number(error.errcode)&255;
    if(base===5||base===6)return new JournalError('JOURNAL_BUSY');
    if(base===19)return new JournalError('ORDER_CONFLICT');
  }
  return new JournalError('JOURNAL_UNAVAILABLE');
}
function input(action){try{return action();}catch(error){if(error instanceof JournalError)throw error;throw new JournalError('INVALID_INPUT');}}
function scopeInput(scope,order) {
  check(token(order));
  return input(()=>catalog({scope,rows:[]},scope,0).scope);
}
function policyInput(policy) {
  check(policy&&Object.keys(policy).length===3&&['domain','network','profile'].every(k=>Object.hasOwn(policy,k)&&token(policy[k])));
  return Object.freeze({domain:policy.domain,network:policy.network,profile:policy.profile});
}
function assetKey(quote,binding,policy) {
  check(binding && binding.provider==='getgems' && opaque(binding.domain) && opaque(binding.network)
    && opaque(binding.address) && opaque(binding.profile) && opaque(binding.registryRevision)
    && binding.scope?.account===quote.scope.account && binding.scope?.collection===quote.scope.collection
    && binding.gift===quote.listing.gift && binding.price===quote.listing.price
    && binding.expiresAt===quote.listing.expiresAt && matchesIssuedBinding(binding,quote.listing)
    && binding.canonicalAsset===canonicalAssetId(quote.scope.collection,quote.listing.gift));
  check(binding.domain===policy.domain&&binding.network===policy.network&&binding.profile===policy.profile,'ENVIRONMENT_MISMATCH');
  // No account/profile in the exclusivity key: the same provider asset in the
  // same domain/network conflicts across accounts and delivery profiles.
  return digest(JSON.stringify([binding.provider,binding.domain,binding.network,binding.canonicalAsset]));
}
function tombstoneHash(policy,row,events,revision=row.revision) {
  return digest(JSON.stringify([policy,row.order_id,row.account,row.collection,row.asset_key,row.quote_hash,row.status,revision,
    events.map(e=>[e.event_id,e.kind,e.payload_hash])]));
}

// Offline SQLite reference; all use is synthetic. No payment/dispatch authority.
export class Journal {
  #db;
  #policy;
  constructor(path,policy,mode=path===':memory:'?'memory':null) {
    this.#policy=policyInput(policy);
    try {
      check(mode==='memory'&&path===':memory:'||
        (mode==='create-new'||mode==='open-existing')&&typeof path==='string'&&isAbsolute(path),'INVALID_INPUT');
      let location=path;
      if(mode!=='memory') {
        if(mode==='create-new') {
          // Reserve only an absent path. A failed initialization leaves the
          // reserved artifact for explicit operator resolution; no unlink or
          // replacement of an existing durable journal is performed here.
          closeSync(openSync(path,'wx',0o600));
        }
        const file=lstatSync(path);
        check(file.isFile()&&(mode==='create-new'||file.size>0),'JOURNAL_UNAVAILABLE');
        // SQLite URL mode=rw is a writable *non-creating* open. Even if the
        // file becomes unavailable between the ordinary check and open, do
        // not let SQLite silently create another blank durable data store.
        const url=pathToFileURL(path);
        url.searchParams.set('mode','rw');
        location=url.href;
      }
      this.#db = new DatabaseSync(location);
      this.#db.exec('PRAGMA busy_timeout = 2000; PRAGMA foreign_keys = ON;');
      this.#transaction(()=>{
        const v=this.#db.prepare('PRAGMA user_version').get().user_version;
        const existing=this.#db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'").all();
        if(mode!=='open-existing') {
          check(v===0&&existing.length===0&&
            this.#db.prepare("SELECT count(*) AS total FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").get().total===0,'SCHEMA_INCOMPATIBLE');
          this.#db.exec(Object.values(definitions).join(';')+'; PRAGMA user_version = 3;');
          this.#db.prepare('INSERT INTO journal_meta(id,policy) VALUES(1,?)').run(JSON.stringify(this.#policy));
        } else {
          check(v===SCHEMA && existing.length===3 && existing.some(x=>x.name==='orders') && existing.some(x=>x.name==='events') && existing.some(x=>x.name==='journal_meta'),'SCHEMA_INCOMPATIBLE');
        }
        this.#verifySchema();
        const integrity=this.#db.prepare('PRAGMA quick_check').all();
        check(integrity.length===1&&integrity[0].quick_check==='ok'&&this.#db.prepare('PRAGMA foreign_key_check').all().length===0,'JOURNAL_CORRUPT');
        this.#verifyPolicy();
      },true);
    } catch(error) {try{this.#db?.close();}catch{}throw sanitized(error);}
  }
  close() { this.#db.close(); }
  matchesPolicy(policy) {
    try {return JSON.stringify(policyInput(policy))===JSON.stringify(this.#policy);}catch{return false;}
  }
  #verifySchema() {
    check(this.#db.prepare('PRAGMA user_version').get().user_version===SCHEMA,'SCHEMA_INCOMPATIBLE');
    const objects=this.#db.prepare("SELECT name,sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").all();
    check(objects.length===Object.keys(definitions).length && objects.every(x=>Object.hasOwn(definitions,x.name)&&normalizedSql(x.sql)===normalizedSql(definitions[x.name])),'SCHEMA_INCOMPATIBLE');
    check(this.#db.prepare('PRAGMA foreign_keys').get().foreign_keys===1,'SCHEMA_INCOMPATIBLE');
  }
  #verifyPolicy() {
    const expected=JSON.stringify(this.#policy);
    const rows=this.#db.prepare(`SELECT id,${boundedText('policy',Buffer.byteLength(expected,'utf8'))} FROM journal_meta LIMIT 2`).all();
    check(rows.length===1&&rows[0].id===1&&rows[0].policy===expected,'ENVIRONMENT_MISMATCH');
  }
  #transaction(action,initializing=false) {
    try {
      this.#db.exec('BEGIN IMMEDIATE');
      try {
        // Multi-process laboratory use requires the pinned schema to remain
        // valid for each transaction, not just at connection open. The same
        // lock covers verification and local reads/writes; bootstrap verifies
        // immediately after initialization instead.
        if(!initializing){this.#verifySchema();this.#verifyPolicy();}
        const result=action();this.#db.exec('COMMIT');return result;
      }
      catch(error){try{this.#db.exec('ROLLBACK');}catch{}throw error;}
    } catch(error){throw sanitized(error);}
  }
  #row(scope,order) {
    return this.#db.prepare(`SELECT ${orderProjection} FROM orders WHERE orders.order_id=? AND orders.account=? AND orders.collection=?`).get(order,scope.account,scope.collection);
  }
  #events(order) {
    return this.#db.prepare(`SELECT ${eventProjection} FROM events WHERE events.order_id=? ORDER BY seq LIMIT 4`).all(order);
  }
  #verified(row) {
    try {
      check(row && token(row.order_id) && hash(row.asset_key) && hash(row.quote_hash) && statuses.includes(row.status)
        && row.revision===statusRevision(row.status,row.compacted===1),'JOURNAL_CORRUPT');
      scopeInput({account:row.account,collection:row.collection},row.order_id);
      const events=this.#events(row.order_id);
      check(events.length<=3 && events.every(e=>token(e.event_id)&&hash(e.payload_hash)),'JOURNAL_CORRUPT');
      if(row.compacted===1) {
        const kinds=row.status==='cancelled'?'cancel':`submission,payment,${row.status==='delivered'?'delivery':'refund'}`;
        check(terminal(row.status)&&row.quote===null&&row.gift===null&&row.private_binding===null&&events.every(e=>e.payload===null)
          && events.map(e=>e.kind).join(',')===kinds&&row.tombstone_hash===tombstoneHash(this.#policy,row,events),'JOURNAL_CORRUPT');
        return {quote:null,status:row.status,progress:null,compacted:true,revision:row.revision};
      }
      check(row.compacted===0 && row.tombstone_hash===null && typeof row.quote==='string'&&row.quote.length<=MAX_STORED_JSON && digest(row.quote)===row.quote_hash,'JOURNAL_CORRUPT');
      const quote=restoreQuote(JSON.parse(row.quote));
      check(JSON.stringify(quote)===row.quote && quote.order===row.order_id && quote.scope.account===row.account
        && quote.scope.collection===row.collection && quote.listing.gift===row.gift,'JOURNAL_CORRUPT');
      check(typeof row.private_binding==='string' && row.private_binding.length<=MAX_STORED_JSON,'JOURNAL_CORRUPT');
      check(assetKey(quote,JSON.parse(row.private_binding),this.#policy)===row.asset_key,'JOURNAL_CORRUPT');
      let progress=initialProgress();
      for(const event of events) {
        check(typeof event.payload==='string'&&event.payload.length<=MAX_STORED_JSON&&digest(event.payload)===event.payload_hash,'JOURNAL_CORRUPT');
        const item=observation(quote,JSON.parse(event.payload));
        check(item.event===event.event_id&&item.kind===event.kind&&JSON.stringify(item)===event.payload,'JOURNAL_CORRUPT');
        progress=advance(progress,quote,item);
      }
      check(progress.status===row.status&&events.length===row.revision,'JOURNAL_CORRUPT');
      return {quote,status:progress.status,progress,compacted:false,revision:row.revision};
    } catch {throw new JournalError('JOURNAL_CORRUPT');}
  }
  read(scope,order) {
    const bound=scopeInput(scope,order);
    return this.#transaction(()=>{
      const entry=this.#verifiedInventory().find(({row})=>row.order_id===order&&row.account===bound.account&&row.collection===bound.collection);
      return entry?entry.saved:null;
    });
  }
  listUnresolved(scope,{limit=100,after=null}={}) {
    const bound=scopeInput(scope,'recovery');
    check(Number.isSafeInteger(limit)&&limit>=1&&limit<=100&&(after===null||token(after)));
    return this.#transaction(()=>{
      const items=[];
      for(const {row,saved:value} of this.#verifiedInventory()) {
        if(row.account===bound.account&&row.collection===bound.collection&&!terminal(value.status)&&(after===null||row.order_id>after)) {
          items.push({order:row.order_id,status:value.status,revision:value.revision});
        }
      }
      const complete=items.length<=limit, page=items.slice(0,limit);
      return {items:page,after:complete?null:page.at(-1).order,complete};
    });
  }
  #verifiedInventory() {
    // In this bounded laboratory journal, an absence or complete recovery page
    // requires the same semantic consistency as an individual stored order.
    // Keep the entire check inside the current transaction and return only
    // scoped public results to callers. Production requires a scalable strategy.
    const rows=this.#db.prepare(`SELECT ${orderProjection} FROM orders ORDER BY orders.order_id LIMIT ?`).all(MAX_REFERENCE_ORDERS+1);
    check(rows.length<=MAX_REFERENCE_ORDERS,'JOURNAL_LIMIT');
    const inventory=rows.map(row=>({row,saved:this.#verified(row)}));
    // Per-order verification proves each retained event sequence. Reconcile
    // that complete inventory with the event table too, in this transaction.
    // The compaction revision is a local metadata step, not another event.
    const expected=inventory.reduce((count,{saved})=>count+saved.revision-Number(saved.compacted),0);
    // At most three events per order; stop counting after the first extra
    // row, rather than materializing an unexpectedly large event inventory.
    const actual=this.#db.prepare('SELECT count(*) AS total FROM (SELECT seq FROM events LIMIT ?)').get(expected+1).total;
    check(actual===expected,'JOURNAL_CORRUPT');
    return inventory;
  }
  #verifyBeforeNewOrder() {
    // Reading a full journal remains possible; only new admissions require
    // free capacity. Never overlook a damaged prior reservation.
    check(this.#verifiedInventory().length<MAX_REFERENCE_ORDERS,'JOURNAL_LIMIT');
  }
  // 'issued' is an internal trusted result from the independently scoped
  // catalog adapter. It is not a client DTO or proof of provider exclusivity.
  record(scope,reviewed,current,issued,clock) {
    check(typeof clock==='function');
    const quote=input(()=>confirm(reviewed,current,scope,issued.listing,clock()));
    const bound=scopeInput(scope,quote.order), key=assetKey(quote,issued.binding,this.#policy);
    const serialized=JSON.stringify(quote), quoteHash=digest(serialized), privateBinding=JSON.stringify(issued.binding);
    check(privateBinding.length<=MAX_STORED_JSON);
    return this.#transaction(()=>{
      const old=this.#row(bound,quote.order);
      if(old) {
        const saved=this.#verified(old);
        check(old.quote_hash===quoteHash&&old.asset_key===key,'ORDER_CONFLICT');
        return {created:false,status:saved.status};
      }
      this.#verifyBeforeNewOrder();
      input(()=>confirm(reviewed,current,bound,issued.listing,clock()));
      this.#db.prepare('INSERT INTO orders(order_id,account,collection,gift,quote,private_binding,quote_hash,asset_key,status,compacted,revision,tombstone_hash) VALUES(?,?,?,?,?,?,?,?,?,0,0,NULL)')
        .run(quote.order,bound.account,bound.collection,quote.listing.gift,serialized,privateBinding,quoteHash,key,'intent');
      return {created:true,status:'intent'};
    });
  }
  markUncertain(scope,order,evidence,current,issued,clock) {
    check(evidence?.kind==='submission'&&typeof clock==='function');
    return this.#apply(scope,order,evidence,(saved,row)=>{
      const quote=input(()=>confirm(saved.quote,current,scope,issued.listing,clock()));
      check(assetKey(quote,issued.binding,this.#policy)===row.asset_key,'ORDER_CONFLICT');
    });
  }
  cancelIntent(scope,order,evidence) {
    check(evidence?.kind==='cancel');
    return this.#apply(scope,order,evidence);
  }
  observe(scope,order,evidence) {
    check(isProjectedEvidence(evidence,this.#policy),'EVIDENCE_UNAVAILABLE');
    return this.#apply(scope,order,evidence);
  }
  #apply(scope,order,evidence,validateNew=null) {
    const bound=scopeInput(scope,order);
    return this.#transaction(()=>{
      const row=this.#row(bound,order);
      check(row,'UNKNOWN_ORDER');
      const saved=this.#verified(row);
      const quote=saved.quote??input(()=>restoreQuote(evidence.quote));
      check(digest(JSON.stringify(quote))===row.quote_hash,'ORDER_CONFLICT');
      const item=input(()=>observation(quote,evidence)), payload=JSON.stringify(item), payloadHash=digest(payload);
      const old=this.#db.prepare(`SELECT ${eventIdentityProjection} FROM events WHERE event_id=?`).get(item.event);
      if(old) {
        check(old.order_id===order && old.payload_hash===payloadHash,'EVENT_CONFLICT');
        return {status:saved.status,changed:false};
      }
      check(!saved.compacted,'ORDER_FINAL');
      if(validateNew)validateNew(saved,row);
      const next=input(()=>advance(saved.progress,quote,item));
      this.#db.prepare('INSERT INTO events(event_id,order_id,kind,payload,payload_hash) VALUES(?,?,?,?,?)').run(item.event,order,item.kind,payload,payloadHash);
      const result=this.#db.prepare('UPDATE orders SET status=?,revision=revision+1 WHERE order_id=? AND account=? AND collection=? AND status=? AND revision=?')
        .run(next.status,order,bound.account,bound.collection,saved.status,saved.revision);
      check(result.changes===1,'ORDER_CONFLICT');
      return {status:next.status,changed:true};
    });
  }
  // Explicit synthetic terminal compaction, never age-delete unresolved intents.
  // Retains scoped order/status and event/quote digests for deduplication.
  compact(scope,order) {
    const bound=scopeInput(scope,order);
    return this.#transaction(()=>{
      const row=this.#row(bound,order);check(row,'UNKNOWN_ORDER');
      const saved=this.#verified(row);check(terminal(saved.status),'ORDER_UNRESOLVED');
      if(saved.compacted)return false;
      const compactHash=tombstoneHash(this.#policy,row,this.#events(order),row.revision+1);
      this.#db.prepare('UPDATE events SET payload=NULL WHERE order_id=?').run(order);
      this.#db.prepare('UPDATE orders SET quote=NULL,gift=NULL,private_binding=NULL,compacted=1,revision=revision+1,tombstone_hash=? WHERE order_id=?').run(compactHash,order);
      return true;
    });
  }
}
