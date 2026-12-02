import {test} from 'node:test';
import assert from 'node:assert/strict';
import {catalog, catalogWindow, review, confirm, advance, initialProgress, restoreQuote, validProgress} from './reference.mjs';
import {fixture,events} from './test-fixtures.mjs';

const {scope,listing,quote,now}=fixture();
const reviewed=review(quote,scope,listing,now), reports=events(quote);
test('exact price and review identity',()=>{
  assert.deepEqual(reviewed,quote);
  assert.equal(catalog({scope,rows:[listing]},scope,now).rows[0].price,'1000000001');
  assert.ok(Object.isFrozen(reviewed.listing));
});
test('catalog windows distinguish version identity and permit empty eligible continuation',()=>{
  const second={...listing,gift:'OtherGift',version:'other-version'};
  const page={catalog:{scope,rows:[listing,second]},handle:'view',continuation:'next',complete:false,capped:false};
  assert.equal(catalogWindow(page,scope,now).catalog.rows.length,2);
  assert.equal(catalogWindow({...page,catalog:{scope,rows:[]}},scope,now).catalog.rows.length,0);
  assert.throws(()=>catalogWindow({...page,catalog:{scope,rows:[listing,{...second,version:listing.version}]}},scope,now),/duplicate window version/);
});
test('scope, duplicate and size rejection',()=>{
  assert.throws(()=>catalog({scope,rows:[listing,listing]},scope,now));
  assert.throws(()=>catalog({scope,rows:Array(101).fill(listing)},scope,now));
  assert.throws(()=>catalog({scope,rows:[listing]},{...scope,account:'124'},now));
  assert.throws(()=>catalog({scope,rows:[]},scope,-1));
  assert.throws(()=>catalog({scope,rows:[]},scope,Number.MAX_SAFE_INTEGER+1));
});
test('invalid amount, identity, expiry and extra fields',()=>{
  for(const change of [{price:1},{price:'01'},{price:'-1'},{price:'1000000000000001'},{price:'1\n'},{gift:'<script>'},{version:'https://external.example'},{expiresAt:1000},{expiresAt:1121},{payload:'no'}])
    assert.throws(()=>catalog({scope,rows:[{...listing,...change}]},scope,now));
});
test('quote changed, fee overflow or expiration',()=>{
  for(const change of [{fee:'-1'},{total:'1000000025'},{fee:'1000000000000000'},{expiresAt:1101},{listing:{...listing,version:'v2'}},{listing:{...listing,price:'1'}},{scope:{...scope,account:'124'}}])
    assert.throws(()=>review({...quote,...change},scope,listing,now));
  assert.throws(()=>review(quote,scope,listing,1050));
});
test('confirmation requires identical current terms, including fees and order',()=>{
  assert.deepEqual(confirm(reviewed,quote,scope,listing,now),quote);
  for(const changed of [{fee:'24',total:'1000000025'},{order:'order-2'},{expiresAt:1049}])
    assert.throws(()=>confirm(reviewed,{...quote,...changed},scope,listing,now));
  assert.throws(()=>confirm(reviewed,quote,scope,listing,1050));
});
test('all six states and five evidence kinds match finite transition matrix',()=>{
  const intent=initialProgress(),uncertain=advance(intent,reviewed,reports.submission),paid=advance(uncertain,reviewed,reports.payment);
  const states=[intent,uncertain,paid,advance(paid,reviewed,reports.delivery),advance(paid,reviewed,reports.refund),advance(intent,reviewed,reports.cancel)];
  const allowed={intent:{submission:'uncertain',cancel:'cancelled'},uncertain:{payment:'paid'},paid:{delivery:'delivered',refund:'refunded'}};
  for(const state of states)for(const [kind,report] of Object.entries(reports)){
    const expected=allowed[state.status]?.[kind];
    if(expected)assert.equal(advance(state,reviewed,report).status,expected);
    else assert.throws(()=>advance(state,reviewed,report));
  }
});
test('typed authority boundaries, order identity and exact amount',()=>{
  const uncertain=advance(initialProgress(),reviewed,reports.submission),paid=advance(uncertain,reviewed,reports.payment);
  for(const change of [{ref:'different-op'},{amount:'1'},{currency:'USDT'},{recipient:'124'},{gift:'OtherGift'},{quote:{...quote,order:'other'}}])
    assert.throws(()=>advance(uncertain,reviewed,{...reports.payment,...change}));
  for(const change of [{ownership:'hosted'},{ownership:null},{recipient:'124'},{gift:'OtherGift'},{ref:'wrong-paid'},{event:paid.operation}])
    assert.throws(()=>advance(paid,reviewed,{...reports.delivery,...change}));
  assert.throws(()=>advance(paid,reviewed,{...reports.refund,amount:'1'}));
  assert.throws(()=>advance({status:'uncertain',operation:null,payment:null},reviewed,reports.payment));
  assert.throws(()=>restoreQuote({...quote,total:'1'}));
  assert.deepEqual(restoreQuote(JSON.parse(JSON.stringify(quote))),quote);
  assert.equal(validProgress(paid).payment,reports.payment.event);
});
test('valid exact limits and safe integer time',()=>{
  const maxScope={account:'18446744073709551615',collection:'18446744073709551615'};
  const maxRow={gift:'A'.repeat(128),version:'B'.repeat(128),price:'1000000000000000',expiresAt:Number.MAX_SAFE_INTEGER};
  const at=Number.MAX_SAFE_INTEGER-120;
  const maxQuote={scope:maxScope,listing:maxRow,order:'Z'.repeat(128),fee:'0',total:maxRow.price,expiresAt:maxRow.expiresAt};
  assert.deepEqual(review(maxQuote,maxScope,maxRow,at),maxQuote);
  assert.equal(catalog({scope:maxScope,rows:Array.from({length:100},(_,i)=>({...maxRow,gift:`Gift-${i}`}))},maxScope,at).rows.length,100);
  assert.throws(()=>review({...maxQuote,fee:'1'},maxScope,maxRow,at));
});
