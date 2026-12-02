// Injected laboratory transport for the documented off-chain collection feed.
// No URL opening, credentials, network client or provider execution here.
const MAX_BYTES=512*1024;
const MAX_CHUNKS=2048;
const MAX_BUDGET=400;
const PERIOD=300000;
const MAX_RETRY_SECONDS=86400;
const MAX_CLOCK=Number.MAX_SAFE_INTEGER-MAX_RETRY_SECONDS*1000;
const fail=code=>Object.assign(new Error(code),{code});
const check=(ok,code)=>{if(!ok)throw fail(code);};
const collectionKey=v=>typeof v==='string' && /^[A-Za-z0-9_:-]{1,256}$/.test(v) && !/\s/.test(v);
const cursorKey=v=>v===null || (typeof v==='string' && v.length>0 && v.length<=512 && [...v].every(c=>c.charCodeAt(0)>=33 && c.charCodeAt(0)<=126));
const localErrorCodes=new Set(['TRANSPORT_PARAMETERS','TRANSPORT_BUSY','TRANSPORT_RATE_LIMITED','TRANSPORT_CLOSED','TRANSPORT_TIMEOUT','TRANSPORT_BAD_RESPONSE','TRANSPORT_SIZE','TRANSPORT_UNAVAILABLE']);
const ownErrors=new WeakSet();
function problem(code){const error=fail(code);ownErrors.add(error);return error;}
function require(ok,code){if(!ok)throw problem(code);}

// Await with cancellation even when the synthetic source ignores the signal.
async function untilAborted(signal,call) {
  signal.throwIfAborted();
  let listener;
  try {
    const aborted=new Promise((_,reject)=>{
      listener=()=>reject(signal.reason);
      signal.addEventListener('abort',listener,{once:true});
    });
    return await Promise.race([Promise.resolve().then(()=>{signal.throwIfAborted();return call();}),aborted]);
  } finally {signal.removeEventListener('abort',listener);}
}

// request receives a frozen, allowlisted GET descriptor and returns a synthetic
// response {status,contentType,redirected,retryAfterSeconds?,body:AsyncIterable<Uint8Array>}
// A real transport must implement the redirect policy and stream without first
// materializing an oversized response. This reference cannot prove that behavior.
export function createBoundedTransport({request,clock=()=>performance.now(),budget=MAX_BUDGET,timeoutMs=5000,maxInFlight=4}={}) {
  check(typeof request==='function' && typeof clock==='function','TRANSPORT_PARAMETERS');
  check(Number.isSafeInteger(budget) && budget>0 && budget<=MAX_BUDGET,'TRANSPORT_PARAMETERS');
  check(Number.isSafeInteger(timeoutMs) && timeoutMs>0 && timeoutMs<=5000,'TRANSPORT_PARAMETERS');
  check(Number.isSafeInteger(maxInFlight) && maxInFlight>0 && maxInFlight<=4,'TRANSPORT_PARAMETERS');
  const requests=[];
  let notBefore=0,previousClock=0,inFlight=0,closed=false;
  function time(){
    require(!closed,'TRANSPORT_CLOSED');
    let now;
    try {now=clock();} catch {closed=true;throw problem('TRANSPORT_CLOSED');}
    if(!Number.isFinite(now)||now<0||now>MAX_CLOCK||now<previousClock) closed=true;
    require(!closed,'TRANSPORT_CLOSED');previousClock=now;return now;
  }
  return async function fetchPage(params,signal) {
    const controller=new AbortController();
    const cancel=()=>controller.abort(problem('TRANSPORT_CLOSED'));
    let timer,iterator,counted=false,pending=0,finished=false;
    function release(){if(finished && counted && pending===0){inFlight--;counted=false;}}
    function track(call){
      pending++;
      return Promise.resolve().then(call).finally(()=>{pending--;release();});
    }
    async function closeBody(){
      // Transfer ownership before calling an iterator method, so either the
      // late response path or the outer finally closes it, never both.
      const owned=iterator;iterator=null;
      try {if(owned && typeof owned.return==='function')await owned.return();} catch {}
    }
    try {
      require(params && Object.keys(params).length===3 && collectionKey(params.collectionAddress) && cursorKey(params.after) && Number.isSafeInteger(params.limit) && params.limit>0 && params.limit<=50,'TRANSPORT_PARAMETERS');
      if(signal?.aborted) cancel();
      controller.signal.throwIfAborted();
      signal?.addEventListener('abort',cancel,{once:true});
      const now=time();
      require(now>=notBefore,'TRANSPORT_RATE_LIMITED');
      while(requests.length && now-requests[0]>=PERIOD) requests.shift();
      require(requests.length<budget,'TRANSPORT_RATE_LIMITED');
      require(inFlight<maxInFlight,'TRANSPORT_BUSY');
      requests.push(now);inFlight++;counted=true;
      const deadline=performance.now()+timeoutMs;
      timer=setTimeout(()=>controller.abort(problem('TRANSPORT_TIMEOUT')),timeoutMs);
      function checkDeadline(){
        controller.signal.throwIfAborted();
        // A clock failure observed by this adapter retires its budget and
        // all still-pending handoffs, without prematurely releasing IO.
        require(!closed,'TRANSPORT_CLOSED');
        require(performance.now()<deadline,'TRANSPORT_TIMEOUT');
      }
      const query=new URLSearchParams({limit:String(params.limit)});
      if(params.after!==null) query.set('after',params.after);
      const descriptor=Object.freeze({method:'GET',path:`/v1/nfts/offchain/on-sale/${encodeURIComponent(params.collectionAddress)}?${query}`,accept:'application/json',redirect:'error'});
      const response=await untilAborted(controller.signal,()=>track(async()=>{
        controller.signal.throwIfAborted();
        const result=await request(descriptor,controller.signal);
        // Own the body as soon as the source returns it, even if the caller's
        // cancellation/deadline has already made this response unusable.
        if(result?.body && typeof result.body[Symbol.asyncIterator]==='function')iterator=result.body[Symbol.asyncIterator]();
        if(controller.signal.aborted||finished){
          await closeBody();
          controller.signal.throwIfAborted();
        }
        return result;
      }));
      checkDeadline();
      require(response && typeof response==='object','TRANSPORT_BAD_RESPONSE');
      require(Number.isInteger(response.status) && response.redirected===false,'TRANSPORT_BAD_RESPONSE');
      if(response.status===429){
        const retry=response.retryAfterSeconds;
        const delay=Number.isSafeInteger(retry) && retry>=1 && retry<=MAX_RETRY_SECONDS ? retry*1000 : (retry===undefined ? PERIOD : Infinity);
        notBefore=Math.max(notBefore,time()+delay);
        throw problem('TRANSPORT_RATE_LIMITED'); // no automatic retry
      }
      require(response.status===200 && typeof response.contentType==='string' && !/[\r\n]/.test(response.contentType) && /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*utf-8)?$/i.test(response.contentType),'TRANSPORT_BAD_RESPONSE');
      require(iterator && typeof iterator.next==='function','TRANSPORT_BAD_RESPONSE');
      const buffers=[];
      let bytes=0,chunks=0;
      while(true) {
        const item=await untilAborted(controller.signal,()=>track(()=>{controller.signal.throwIfAborted();return iterator.next();}));
        checkDeadline();require(item && typeof item.done==='boolean','TRANSPORT_BAD_RESPONSE');
        if(item.done){iterator=null;break;}
        require(++chunks<=MAX_CHUNKS && item.value instanceof Uint8Array,'TRANSPORT_SIZE');
        require(item.value.byteLength<=MAX_BYTES-bytes,'TRANSPORT_SIZE');
        bytes+=item.value.byteLength;
        buffers.push(Buffer.from(item.value));
      }
      const decoded=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(buffers,bytes));
      time();
      checkDeadline();
      return decoded;
    } catch(error) {
      // Never return a provider error, body, header value or path to the caller.
      if(error && ownErrors.has(error) && localErrorCodes.has(error.code)) throw error;
      throw problem('TRANSPORT_UNAVAILABLE');
    } finally {
      clearTimeout(timer);signal?.removeEventListener('abort',cancel);
      controller.abort(problem('TRANSPORT_CLOSED'));
      // Cleanup is best-effort; an uncooperative iterator cannot delay the caller's return.
      if(iterator)track(closeBody).catch(()=>{});
      // An ignored cancellation does not free the concurrency slot until its
      // pending synthetic IO and cleanup actually settle.
      finished=true;release();
    }
  };
}
