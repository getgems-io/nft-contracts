import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createBoundedTransport} from './catalog-transport.mjs';

const params={collectionAddress:'synthetic-collection',after:null,limit:50};
async function* chunks(values){for(const value of values)yield Buffer.from(value);}
const reply=(body=chunks(['{"success":true}']),extra={})=>({status:200,contentType:'application/json; charset=utf-8',redirected:false,body,...extra});
test('injected transport uses only an allowlisted GET route and bounded stream',async()=>{
  const calls=[];
  const fetchPage=createBoundedTransport({request:descriptor=>{calls.push(descriptor);return reply(chunks(['{"success":','true}']));}});
  assert.equal(await fetchPage({...params,after:'opaque private'.replace(' ','+')}),'{"success":true}');
  assert.deepEqual(calls[0],{method:'GET',path:'/v1/nfts/offchain/on-sale/synthetic-collection?limit=50&after=opaque%2Bprivate',accept:'application/json',redirect:'error'});
  await assert.rejects(fetchPage({...params,collectionAddress:'invalid/address'}),{code:'TRANSPORT_PARAMETERS'});
  await assert.rejects(fetchPage({...params,collectionAddress:'invalid\n'}),{code:'TRANSPORT_PARAMETERS'});
  assert.equal(calls.length,1);
});

test('response status, MIME, redirects and invalid streaming data fail closed',async()=>{
  for(const extras of [{status:302},{status:500},{contentType:'text/html'},{contentType:'application/json\n'},{redirected:true},{redirected:undefined}]){
    const fetchPage=createBoundedTransport({request:()=>reply(undefined,extras)});
    await assert.rejects(fetchPage(params),{code:'TRANSPORT_BAD_RESPONSE'});
  }
  const invalid=createBoundedTransport({request:()=>reply(chunks([Buffer.from([0xff])]))});
  await assert.rejects(invalid(params),{code:'TRANSPORT_UNAVAILABLE'});
  const unsafe=createBoundedTransport({request:()=>Promise.reject(Error('private provider error details'))});
  await assert.rejects(unsafe(params),{message:'TRANSPORT_UNAVAILABLE'});
});

test('stream is rejected on crossing byte or chunk limit, without reading remainder',async()=>{
  let yielded=0;
  async function* oversized(){yielded++;yield Buffer.alloc(512*1024);yielded++;yield Buffer.alloc(1);yielded++;yield Buffer.alloc(1);}
  const limit=createBoundedTransport({request:()=>reply(oversized())});
  await assert.rejects(limit(params),{code:'TRANSPORT_SIZE'});assert.equal(yielded,2);
  let count=0;
  async function* many(){for(let i=0;i<2049;i++){count++;yield Buffer.alloc(0);}}
  const tooMany=createBoundedTransport({request:()=>reply(many())});
  await assert.rejects(tooMany(params),{code:'TRANSPORT_SIZE'});assert.equal(count,2049);
});

test('local rate budget and Retry-After are honored without automatic retry',async()=>{
  let now=0,calls=0;
  const limited=createBoundedTransport({clock:()=>now,budget:1,request:()=>{calls++;return reply();}});
  await limited(params);await assert.rejects(limited(params),{code:'TRANSPORT_RATE_LIMITED'});assert.equal(calls,1);
  now=300000;await limited(params);assert.equal(calls,2);
  let first=true;now=0;calls=0;
  const serverLimited=createBoundedTransport({clock:()=>now,request:()=>{calls++;if(first){first=false;return reply(undefined,{status:429,retryAfterSeconds:7});}return reply();}});
  await assert.rejects(serverLimited(params),{code:'TRANSPORT_RATE_LIMITED'});
  now=6999;await assert.rejects(serverLimited(params),{code:'TRANSPORT_RATE_LIMITED'});assert.equal(calls,1);
  now=7000;await serverLimited(params);assert.equal(calls,2);
  now=6999;await assert.rejects(serverLimited(params),{code:'TRANSPORT_CLOSED'});
});

test('configured monotonic clock uses the supported numeric domain',async()=>{
  let calls=0;
  const normal=createBoundedTransport({clock:()=>123.5,request:()=>{calls++;return reply();}});
  assert.equal(await normal(params),'{"success":true}');
  const unsupported=createBoundedTransport({clock:()=>Number.MAX_SAFE_INTEGER,request:()=>{calls++;return reply();}});
  await assert.rejects(unsupported(params),{code:'TRANSPORT_CLOSED'});
  assert.equal(calls,1);
});

test('clock availability is required through completion of a normal response',async()=>{
  let available=true;
  async function* body(){yield Buffer.from('{"success":true}');available=false;}
  const transport=createBoundedTransport({clock:()=>{if(!available)throw Error('clock unavailable');return 0;},request:()=>reply(body())});
  await assert.rejects(transport(params),{code:'TRANSPORT_CLOSED'});
  available=true;
  await assert.rejects(transport(params),{code:'TRANSPORT_CLOSED'});
});

test('cancellation and timeout cannot return late data; unresolved IO holds its slot',async()=>{
  let resolve,notify;
  const started=new Promise(done=>{notify=done;});
  let calls=0;
  const stalled=createBoundedTransport({maxInFlight:1,request:()=>{calls++;notify();return new Promise(done=>{resolve=done;});}});
  const controller=new AbortController();const pending=stalled(params,controller.signal);
  await started;controller.abort();await assert.rejects(pending,{code:'TRANSPORT_CLOSED'});
  await assert.rejects(stalled(params),{code:'TRANSPORT_BUSY'});assert.equal(calls,1);
  resolve(reply());
  // Timeout while reading, even when the synthetic iterator ignores abort.
  const makeStalled=()=>({[Symbol.asyncIterator](){return this;},next(){return new Promise(()=>{});}});
  const timed=createBoundedTransport({timeoutMs:20,maxInFlight:1,request:()=>reply(makeStalled())});
  await assert.rejects(timed(params),{code:'TRANSPORT_TIMEOUT'});
  await assert.rejects(timed(params),{code:'TRANSPORT_BUSY'});
});

const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const settled=()=>new Promise(done=>setImmediate(done));

test('ordinary clock unavailability closes the transport and discards a pending reply',async()=>{
  const started=deferred(),response=deferred();
  let clockAvailable=true,calls=0,returns=0;
  const transport=createBoundedTransport({
    clock:()=>{if(!clockAvailable)throw Error('clock unavailable');return 0;},
    request:()=>{calls++;started.resolve();return response.promise;},
  });
  const pending=transport(params);
  await started.promise;clockAvailable=false;
  await assert.rejects(transport(params),{code:'TRANSPORT_CLOSED'});
  clockAvailable=true;
  response.resolve(reply({
    [Symbol.asyncIterator](){return this;},
    async next(){return {done:true};},
    async return(){returns++;return {done:true};},
  }));
  await assert.rejects(pending,{code:'TRANSPORT_CLOSED'});
  await settled();
  assert.equal(returns,1);
  await assert.rejects(transport(params),{code:'TRANSPORT_CLOSED'});
  assert.equal(calls,1);
});

test('late response body is acquired and closed once before its transport slot is released',async()=>{
  const waiting=deferred(),response=deferred(),closing=deferred(),cleanup=deferred();
  let calls=0,acquisitions=0,returns=0;
  const body={
    [Symbol.asyncIterator](){acquisitions++;return this;},
    async next(){return {done:true};},
    async return(){returns++;closing.resolve();await cleanup.promise;return {done:true};},
  };
  const fetchPage=createBoundedTransport({maxInFlight:1,request:()=>{
    if(++calls!==1)return reply();
    waiting.resolve();return response.promise;
  }});
  const control=new AbortController();const pending=fetchPage(params,control.signal);
  await waiting.promise;control.abort();await assert.rejects(pending,{code:'TRANSPORT_CLOSED'});
  response.resolve(reply(body));await closing.promise;
  await assert.rejects(fetchPage(params),{code:'TRANSPORT_BUSY'});
  assert.equal(calls,1);assert.equal(acquisitions,1);assert.equal(returns,1);
  cleanup.resolve();await settled();assert.equal(await fetchPage(params),'{"success":true}');
  assert.equal(returns,1);
});

test('timed-out cooperative read closes acquired body and holds slot pending cleanup',async()=>{
  const closing=deferred(),cleanup=deferred();let calls=0,acquisitions=0,returns=0;
  const fetchPage=createBoundedTransport({maxInFlight:1,timeoutMs:30,request:(_descriptor,signal)=>{
    if(++calls!==1)return reply();
    return reply({
      [Symbol.asyncIterator](){acquisitions++;return this;},
      next(){return new Promise(done=>{
        if(signal.aborted)done({done:true});
        else signal.addEventListener('abort',()=>done({done:true}),{once:true});
      });},
      async return(){returns++;closing.resolve();await cleanup.promise;return {done:true};},
    });
  }});
  await assert.rejects(fetchPage(params),{code:'TRANSPORT_TIMEOUT'});await closing.promise;
  await assert.rejects(fetchPage(params),{code:'TRANSPORT_BUSY'});
  assert.equal(calls,1);assert.equal(acquisitions,1);assert.equal(returns,1);
  cleanup.resolve();await settled();assert.equal(await fetchPage(params),'{"success":true}');
  assert.equal(returns,1);
});
