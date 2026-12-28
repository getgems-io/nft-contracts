import {catalog, catalogWindow, review, advance, observation, restoreQuote, validProgress, statusRevision} from './reference.mjs';

// Canonical laboratory JSON: sorted ASCII object keys, compact, no whitespace.
// Accepted protocol strings are ASCII tokens or exact decimal integers.
function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key=>[key,ordered(value[key])]));
  }
  return value;
}
const encode = value=>JSON.stringify(ordered(value));
export const encodeCatalog = (value,scope,now)=>encode(catalog(value,scope,now));
export const encodeQuote = (value,scope,selected,now)=>encode(review(value,scope,selected,now));
export function encodeObservation(current,reviewed,evidence) {
  advance(current,reviewed,evidence);
  return encode(observation(reviewed,evidence));
}

// Only a trusted journal lookup may supply recovery state. A compacted order
// exposes a minimal terminal status, not old gift or provider details.
export function encodeStatus(journal,scope,order) {
  const bound=catalog({scope,rows:[]},scope,0).scope;
  if(typeof order!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(order)||/\s/.test(order))throw Error('order');
  const value=journal.read(bound,order);
  if(value===null)return null;
  if(value.revision!==statusRevision(value.status,value.compacted))throw Error('status revision');
  if(value.compacted===true) {
    if(value.quote!==null||value.progress!==null||!['delivered','refunded','cancelled'].includes(value.status))throw Error('terminal status');
    return encode({scope:bound,order,status:value.status,compacted:true,quote:null,progress:null,revision:value.revision});
  }
  const quote=restoreQuote(value.quote),progress=validProgress(value.progress);
  if(value.compacted!==false||quote.scope.account!==bound.account||quote.scope.collection!==bound.collection||quote.order!==order||value.status!==progress.status)throw Error('status identity');
  return encode({scope:bound,order,status:progress.status,compacted:false,quote,progress,revision:value.revision});
}

const token=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value)&&!/\s/.test(value);
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
const boundScope=scope=>catalog({scope,rows:[]},scope,0).scope;
export const encodeCatalogWindow=(value,scope,now)=>encode(catalogWindow(value,scope,now));
export function encodeRecovery(value,scope) {
  const bound=boundScope(scope);
  if(!exact(value,['scope','items','continuation','complete'])||JSON.stringify(boundScope(value.scope))!==JSON.stringify(bound)
      ||typeof value.complete!=='boolean'||(value.complete?value.continuation!==null:!token(value.continuation))
      ||!Array.isArray(value.items)||value.items.length>100||(!value.complete&&!value.items.length))throw Error('recovery shape');
  const items=[];
  for(const row of value.items){
    if(!exact(row,['order','status','revision'])||!token(row.order)||!['intent','uncertain','paid'].includes(row.status)
        ||row.revision!==statusRevision(row.status,false)||(items.length&&items.at(-1).order>=row.order))throw Error('recovery item');
    items.push({order:row.order,status:row.status,revision:row.revision});
  }
  return encode({scope:bound,items,continuation:value.continuation,complete:value.complete});
}

// Versioned local reference envelopes. Capabilities come from independently
// configured adapters, default off. TON/9 is an explicit synthetic denomination,
// not an approved TON/GRAM conversion or production economics guarantee.
function envelope(caps,kind,request,scope,body) {
  const capability=['catalog-window','catalog-request'].includes(kind)?'preview':'orders';
  if(caps?.[capability]!==true||!token(request)||typeof body!=='string')throw Error('reference capability');
  return encode({version:1,kind,capability,request,scope:boundScope(scope),denomination:{currency:'TON',scale:9},body:JSON.parse(body)});
}
export const wireCatalogWindow=(caps,request,value,scope,now)=>envelope(caps,'catalog-window',request,scope,encodeCatalogWindow(value,scope,now));
export const wireQuote=(caps,request,value,scope,selected,now)=>envelope(caps,'quote',request,scope,encodeQuote(value,scope,selected,now));
export const wireObservation=(caps,request,current,reviewed,evidence)=>envelope(caps,'observation',request,reviewed.scope,encodeObservation(current,reviewed,evidence));
export function wireStatus(caps,request,journal,scope,order) {
  if(caps?.orders!==true||!token(request))throw Error('reference capability');
  const body=encodeStatus(journal,scope,order);return body===null?null:envelope(caps,'status',request,scope,body);
}
export const wireRecovery=(caps,request,value,scope)=>envelope(caps,'recovery',request,scope,encodeRecovery(value,scope));

function readRequestBody(kind,body) {
  const nullable=value=>value===null||token(value);
  const valid=kind==='catalog-request' ? exact(body,['handle','continuation'])&&nullable(body.handle)&&nullable(body.continuation)&&((body.handle===null)===(body.continuation===null))
    :kind==='quote-request' ? exact(body,['handle','gift','version'])&&token(body.handle)&&token(body.gift)&&token(body.version)
    :kind==='status-request' ? exact(body,['order'])&&token(body.order)
    :kind==='recovery-request' ? exact(body,['continuation'])&&nullable(body.continuation):false;
  if(!valid)throw Error('reference request');
  return Object.freeze({...body});
}

// Read-only reference requests; there is deliberately no submission request.
export function wireReadRequest(caps,kind,request,scope,body) {
  return envelope(caps,kind,request,scope,encode(readRequestBody(kind,body)));
}

// Receive-side counterpart for the local reference. Expected request identity,
// kind, scope and capabilities come from the independent trusted caller. This
// validates a message only; it is not authentication or request dispatch.
export function decodeReadRequest(raw,caps,kind,request,scope) {
  const maxBytes=64*1024;
  try {
    let text;
    if(typeof raw==='string' && raw.length<=maxBytes && Buffer.byteLength(raw,'utf8')<=maxBytes)text=raw;
    else if(raw instanceof Uint8Array && raw.byteLength<=maxBytes)text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw);
    else throw Error('reference size');
    const value=JSON.parse(text), bound=boundScope(scope);
    if(!exact(value,['version','kind','capability','request','scope','denomination','body'])
      ||value.kind!==kind||value.request!==request
      ||JSON.stringify(boundScope(value.scope))!==JSON.stringify(bound))throw Error('reference identity');
    const body=readRequestBody(kind,value.body);
    // Compare the canonical validated message, not the unchecked parsed object.
    // This also requires version, denomination and capability to match exactly.
    if(wireReadRequest(caps,kind,request,bound,body)!==text)throw Error('reference representation');
    return body;
  } catch {throw Error('reference request');}
}
