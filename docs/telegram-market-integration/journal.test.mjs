import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, unlinkSync, rmdirSync, existsSync, writeFileSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {fork} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {Journal as ReferenceJournal} from './journal.mjs';
import {fixture,event,events,labPolicy,applyEvent,projected} from './test-fixtures.mjs';
class Journal extends ReferenceJournal {constructor(path,policy=labPolicy,mode){super(path,policy,mode);}}
const createJournal=(path,policy=labPolicy)=>new Journal(path,policy,'create-new');
const openJournal=(path,policy=labPolicy)=>new Journal(path,policy,'open-existing');

const data=fixture(), {scope,quote,now}=data, reports=events(quote);
const record=(j,f=data)=>j.record(f.scope,f.quote,f.quote,f.issued,()=>f.now);
const observe=(j,kind,f=data)=>applyEvent(j,f,events(f.quote)[kind]);
const code=(fn,wanted)=>assert.throws(fn,e=>e.code===wanted&&e.message===wanted);
async function withFile(action) {
  const dir=mkdtempSync(join(tmpdir(),'getgems-journal-lab-')), path=join(dir,'orders.sqlite');
  try{return await action(path);}finally{
    for(const suffix of ['', '-journal','-wal','-shm'])if(existsSync(path+suffix))unlinkSync(path+suffix);
    rmdirSync(dir);
  }
}
function worker(path) {
  const child=fork(fileURLToPath(new URL('./journal-race-worker.mjs',import.meta.url)),[],{windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});
  let readyResolve,readyReject,resultResolve,resultReject,finished=false;
  const ready=new Promise((res,rej)=>{readyResolve=res;readyReject=rej;});
  const result=new Promise((res,rej)=>{resultResolve=res;resultReject=rej;});
  // Prevent unexpected early exit from becoming an unhandled rejection before
  // the test awaits both worker promises.
  ready.catch(()=>{});result.catch(()=>{});
  const timer=setTimeout(()=>{child.kill();readyReject(Error('worker timeout'));resultReject(Error('worker timeout'));},12000);
  child.on('message',m=>{
    if(m.type==='ready')readyResolve(true);
    if(m.type==='result'){finished=true;readyResolve(false);resultResolve(m);}
  });
  child.on('error',e=>{readyReject(e);resultReject(e);});
  child.on('exit',n=>{clearTimeout(timer);if(!finished){readyResolve(false);resultResolve({type:'exit',code:n});}});
  child.send({type:'init',path});
  return {ready,result,go:msg=>child.send({type:'go',path,...msg}),stop:()=>{if(child.exitCode===null)child.kill();}};
}
async function race(path,one,two) {
  const a=worker(path),b=worker(path);
  try {
    assert.deepEqual(await Promise.all([a.ready,b.ready]),[true,true]);
    a.go(one);b.go(two);
    return await Promise.all([a.result,b.result]);
  } finally {a.stop();b.stop();}
}

test('explicit durable startup separates creation and reopening from unavailable history',()=>withFile(async path=>{
  code(()=>new Journal(path),'INVALID_INPUT');
  code(()=>openJournal(path),'JOURNAL_UNAVAILABLE');
  assert.equal(existsSync(path),false);
  let j=createJournal(path);
  try {assert.deepEqual(record(j),{created:true,status:'intent'});}finally{j.close();}
  code(()=>createJournal(path),'JOURNAL_UNAVAILABLE');
  j=openJournal(path);
  try {assert.equal(j.read(scope,quote.order).status,'intent');}finally{j.close();}
}));

test('opening an ordinary empty durable file leaves it unavailable and unchanged',()=>withFile(async path=>{
  writeFileSync(path,'',{flag:'wx'});
  code(()=>openJournal(path),'JOURNAL_UNAVAILABLE');
  code(()=>createJournal(path),'JOURNAL_UNAVAILABLE');
  assert.equal(statSync(path).size,0);
}));

test('verified journal inventory retains scoped empty reads, ordered recovery, and independent history',()=>{
  const j=new Journal(':memory:');
  const first=fixture('123','order-a','asset-a'), second=fixture('123','order-b','asset-b');
  const finished=fixture('123','order-c','asset-c'), other=fixture('124','order-d','asset-d');
  const otherCollection=fixture('123','order-e','asset-e','789');
  try {
    assert.equal(j.read(first.scope,first.quote.order),null);
    assert.deepEqual(j.listUnresolved(first.scope),{items:[],after:null,complete:true});
    for(const f of [other,second,finished,otherCollection,first])assert.equal(record(j,f).created,true);
    observe(j,'submission',second);
    observe(j,'cancel',finished);assert.equal(j.compact(finished.scope,finished.quote.order),true);
    assert.equal(j.read(first.scope,other.quote.order),null);
    assert.equal(j.read(first.scope,otherCollection.quote.order),null);
    assert.equal(j.read(other.scope,other.quote.order).status,'intent');
    assert.equal(j.read(finished.scope,finished.quote.order).compacted,true);
    const page=j.listUnresolved(first.scope,{limit:1});
    assert.deepEqual(page,{items:[{order:first.quote.order,status:'intent',revision:0}],after:first.quote.order,complete:false});
    assert.deepEqual(j.listUnresolved(first.scope,{limit:1,after:page.after}),{items:[{order:second.quote.order,status:'uncertain',revision:1}],after:null,complete:true});
    assert.deepEqual(j.listUnresolved(other.scope),{items:[{order:other.quote.order,status:'intent',revision:0}],after:null,complete:true});
    assert.deepEqual(j.listUnresolved(otherCollection.scope),{items:[{order:otherCollection.quote.order,status:'intent',revision:0}],after:null,complete:true});
  }finally{j.close();}
});

test('bounded event inventory remains consistent through ordinary order compaction and reopen',()=>withFile(async path=>{
  const cancelled=fixture('123','event-cancel','event-asset-cancel');
  const delivered=fixture('123','event-delivery','event-asset-delivery');
  const refunded=fixture('124','event-refund','event-asset-refund');
  const pending=fixture('123','event-pending','event-asset-pending');
  let j=createJournal(path);
  try {
    assert.equal(j.read(cancelled.scope,cancelled.quote.order),null);
    assert.deepEqual(j.listUnresolved(cancelled.scope),{items:[],after:null,complete:true});
    for(const f of [cancelled,delivered,refunded])assert.equal(record(j,f).created,true);
    observe(j,'cancel',cancelled);
    assert.equal(j.compact(cancelled.scope,cancelled.quote.order),true);
    for(const [f,kind] of [[delivered,'delivery'],[refunded,'refund']]) {
      observe(j,'submission',f);observe(j,'payment',f);observe(j,kind,f);
    }
    // Both un-compacted three-event history and compacted one-event history
    // have valid scoped terminal readbacks; compaction does not add an event.
    assert.equal(j.read(delivered.scope,delivered.quote.order).revision,3);
    assert.equal(j.read(cancelled.scope,cancelled.quote.order).revision,2);
    assert.equal(j.compact(delivered.scope,delivered.quote.order),true);
    assert.equal(j.compact(refunded.scope,refunded.quote.order),true);
    assert.equal(record(j,pending).created,true);
    observe(j,'submission',pending);
    assert.deepEqual(j.listUnresolved(pending.scope),{items:[{order:pending.quote.order,status:'uncertain',revision:1}],after:null,complete:true});
    j.close();j=null;
    j=openJournal(path);
    assert.equal(j.read(delivered.scope,delivered.quote.order).status,'delivered');
    assert.equal(j.read(refunded.scope,refunded.quote.order).status,'refunded');
    assert.equal(j.read(pending.scope,refunded.quote.order),null);
    assert.deepEqual(j.listUnresolved(refunded.scope),{items:[],after:null,complete:true});
    assert.equal(j.read(pending.scope,pending.quote.order).status,'uncertain');
  }finally{j?.close();}
}));

test('bounded stored projection preserves valid maximum identifiers and compacted history',()=>withFile(async path=>{
  const maxId='18446744073709551615';
  const policy={...labPolicy,domain:'D'.repeat(128),network:'N'.repeat(128)};
  const f=fixture(maxId,'O'.repeat(128),'A'.repeat(256),maxId,policy.domain,policy.network,'G'.repeat(128));
  const operation='local-'+'S'.repeat(122),payment='payment-'+'P'.repeat(120),delivery='telegram-'+'T'.repeat(119);
  let j=createJournal(path,policy);
  try {
    assert.equal(record(j,f).created,true);
    assert.equal(j.read(f.scope,f.quote.order).quote.listing.gift,f.quote.listing.gift);
    assert.equal(applyEvent(j,f,event(f.quote,'submission',operation)).status,'uncertain');
    assert.deepEqual(j.listUnresolved(f.scope),{items:[{order:f.quote.order,status:'uncertain',revision:1}],after:null,complete:true});
    assert.equal(applyEvent(j,f,event(f.quote,'payment',payment,operation)).status,'paid');
    assert.equal(applyEvent(j,f,event(f.quote,'delivery',delivery,payment)).status,'delivered');
    assert.equal(j.read(f.scope,f.quote.order).status,'delivered');
    assert.equal(j.compact(f.scope,f.quote.order),true);
    j.close();j=null;
    j=openJournal(path,policy);
    assert.deepEqual(j.read(f.scope,f.quote.order),{quote:null,status:'delivered',progress:null,compacted:true,revision:4});
    assert.deepEqual(j.listUnresolved(f.scope),{items:[],after:null,complete:true});
    assert.deepEqual(applyEvent(j,f,event(f.quote,'delivery',delivery,payment)),{status:'delivered',changed:false});
  }finally{j?.close();}
}));

test('durable intent, uncertain restart, exact replay and late credit',()=>withFile(async path=>{
  let a=createJournal(path),b;
  try {
    assert.deepEqual(record(a),{created:true,status:'intent'});
    b=openJournal(path);assert.deepEqual(record(b),{created:false,status:'intent'});
    code(()=>record(b,fixture('124','order-other')),'ORDER_CONFLICT');
    assert.equal(b.read({...scope,account:'124'},quote.order),null);
    code(()=>b.markUncertain({...scope,account:'124'},quote.order,reports.submission,quote,data.issued,()=>now),'UNKNOWN_ORDER');
    assert.deepEqual(observe(a,'submission'),{status:'uncertain',changed:true});
    a.close();a=null;b.close();b=null;
    a=openJournal(path);assert.equal(a.read(scope,quote.order).status,'uncertain');
    code(()=>a.compact(scope,quote.order),'ORDER_UNRESOLVED');
    code(()=>observe(a,'cancel'),'INVALID_INPUT');
    code(()=>a.record(scope,quote,quote,data.issued,()=>1050),'INVALID_INPUT');
    assert.equal(a.read(scope,quote.order).status,'uncertain');
    assert.deepEqual(observe(a,'payment'),{status:'paid',changed:true});
    a.close();a=null;b=openJournal(path);
    assert.deepEqual(observe(b,'payment'),{status:'paid',changed:false});
    code(()=>applyEvent(b,data,{...reports.delivery,ownership:'hosted'}),'EVIDENCE_UNAVAILABLE');
    assert.equal(b.read(scope,quote.order).status,'paid');
    assert.deepEqual(observe(b,'delivery'),{status:'delivered',changed:true});
    assert.deepEqual(observe(b,'submission'),{status:'delivered',changed:false});
    code(()=>observe(b,'refund'),'INVALID_INPUT');
    assert.equal(b.compact(scope,quote.order),true);
    assert.equal(b.compact(scope,quote.order),false);
    assert.deepEqual(b.read(scope,quote.order),{quote:null,status:'delivered',progress:null,compacted:true,revision:4});
    assert.deepEqual(observe(b,'delivery'),{status:'delivered',changed:false});
    code(()=>applyEvent(b,data,{...reports.delivery,event:'telegram-new-event'}),'ORDER_FINAL');
    assert.deepEqual(record(b),{created:false,status:'delivered'});
    assert.equal(b.read({...scope,collection:'789'},quote.order),null);
  } finally {a?.close();b?.close();}
}));

test('only definite cancellation or terminal evidence releases synthetic asset lock',()=>{
  const j=new Journal(':memory:');
  try {
    record(j);const other=fixture('124','order-2');
    code(()=>record(j,other),'ORDER_CONFLICT');
    const different=fixture('124','order-3','other-asset');
    assert.equal(record(j,different).created,true);
    const otherNetwork=fixture('124','order-4','synthetic-asset','456','laboratory','test-2');
    code(()=>record(j,otherNetwork),'ENVIRONMENT_MISMATCH');
    const alias=fixture('124','alias-order','alternate-address','456','laboratory','test','SyntheticGift-1');
    code(()=>record(j,alias),'ORDER_CONFLICT');
    observe(j,'cancel');assert.equal(record(j,other).created,true);
    observe(j,'submission',other);code(()=>observe(j,'cancel',other),'INVALID_INPUT');
    observe(j,'payment',other);observe(j,'refund',other);
    code(()=>observe(j,'delivery',other),'INVALID_INPUT');
    assert.equal(record(j,fixture('125','order-5')).created,true);
  }finally{j.close();}
});

test('two separate processes: same-order dedup and cross-account asset exclusivity',()=>withFile(async path=>{
  const j=createJournal(path);j.close();
  const same=await race(path,{action:'record',fixture:data},{action:'record',fixture:data});
  assert.ok(same.every(x=>x.ok));assert.equal(same.filter(x=>x.value.created).length,1);
  const a=fixture('124','order-a','asset-2'),b=fixture('125','order-b','asset-2');
  const results=await race(path,{action:'record',fixture:a},{action:'record',fixture:b});
  assert.equal(results.filter(x=>x.ok&&x.value.created).length,1);
  assert.equal(results.filter(x=>!x.ok&&x.code==='ORDER_CONFLICT').length,1);
}));

test('two-process cancellation vs durable uncertainty marker is mutually exclusive',()=>withFile(async path=>{
  const j=createJournal(path);record(j);j.close();
  const results=await race(path,{action:'observe',fixture:data,evidence:reports.cancel},{action:'observe',fixture:data,evidence:reports.submission});
  assert.equal(results.filter(x=>x.ok).length,1);
  const recovered=openJournal(path);try{
    const status=recovered.read(scope,quote.order).status;
    assert.ok(['uncertain','cancelled'].includes(status));
    assert.equal(status,results.find(x=>x.ok).value.status);
    if(status==='uncertain')code(()=>record(recovered,fixture('124','new-order')),'ORDER_CONFLICT');
    else assert.equal(record(recovered,fixture('124','new-order')).created,true);
  }finally{recovered.close();}
}));

test('recover after transaction process death and committed lost reply',()=>withFile(async path=>{
  const j=createJournal(path);record(j);j.close();
  const a=worker(path);try{assert.equal(await a.ready,true);a.go({action:'uncommitted',fixture:data});assert.deepEqual(await a.result,{type:'exit',code:0});}finally{a.stop();}
  const r=openJournal(path);try{assert.equal(r.read(scope,quote.order).status,'intent');}finally{r.close();}
  const fresh=fixture('124','other-order','other-asset');
  const b=worker(path);try{assert.equal(await b.ready,true);b.go({action:'lost-reply',fixture:fresh});assert.deepEqual(await b.result,{type:'exit',code:0});}finally{b.stop();}
  const after=openJournal(path);try{assert.deepEqual(record(after,fresh),{created:false,status:'intent'});}finally{after.close();}
}));

test('lock contention returns stable error; retry only local record after lock release',()=>withFile(async path=>{
  const j=createJournal(path);j.close();
  const lock=new DatabaseSync(path);lock.exec('BEGIN IMMEDIATE');
  const a=worker(path);try{assert.equal(await a.ready,false);const result=await a.result;assert.equal(result.code,'JOURNAL_BUSY');}finally{a.stop();lock.exec('ROLLBACK');lock.close();}
  const r=openJournal(path);try{assert.equal(record(r).created,true);}finally{r.close();}
}));

test('legacy schema fails closed and corrupted readback cannot advance',()=>withFile(async path=>{
  const old=new DatabaseSync(path);old.exec("CREATE TABLE orders(status TEXT); INSERT INTO orders VALUES ('pending');");old.close();
  code(()=>openJournal(path),'SCHEMA_INCOMPATIBLE');
  const verify=new DatabaseSync(path);assert.equal(verify.prepare('SELECT status FROM orders').get().status,'pending');verify.close();
}));

test('journal verifies stored quote, row metadata, event replay and schema',()=>withFile(async path=>{
  const j=createJournal(path);record(j);observe(j,'submission');j.close();
  const raw=new DatabaseSync(path);raw.prepare('UPDATE orders SET status=? WHERE order_id=?').run('paid',quote.order);raw.close();
  const recovered=openJournal(path);try{code(()=>recovered.read(scope,quote.order),'JOURNAL_CORRUPT');code(()=>observe(recovered,'payment'),'JOURNAL_CORRUPT');code(()=>record(recovered,fixture('124','new-order')),'JOURNAL_CORRUPT');}finally{recovered.close();}
}));

test('private reservation binding is checked on readback before another intent',()=>withFile(async path=>{
  const j=createJournal(path);record(j);j.close();
  const raw=new DatabaseSync(path);raw.prepare('UPDATE orders SET asset_key=? WHERE order_id=?').run('0'.repeat(64),quote.order);raw.close();
  const recovered=openJournal(path);try{
    code(()=>recovered.read(scope,quote.order),'JOURNAL_CORRUPT');
    code(()=>record(recovered,fixture('124','new-order')),'JOURNAL_CORRUPT');
  }finally{recovered.close();}
}));

test('same schema version without required uniqueness/index shape fails closed',()=>withFile(async path=>{
  const j=createJournal(path);j.close();
  const raw=new DatabaseSync(path);raw.exec('DROP INDEX one_active_asset; CREATE INDEX one_active_asset ON orders(asset_key)');raw.close();
  code(()=>openJournal(path),'SCHEMA_INCOMPATIBLE');
}));

test('an open journal refuses ordinary incompatible schema migration before each runtime operation',async()=>{
  // Use independent synthetic databases to model a version bump and an
  // unexpected schema addition while an older reference connection is open.
  for(const migration of ['PRAGMA user_version = 4','CREATE TABLE migration_notes(note TEXT)'])await withFile(async path=>{
    const j=createJournal(path);
    try {
      record(j);
      const other=new DatabaseSync(path);
      try{other.exec(migration);}finally{other.close();}
      code(()=>j.read(scope,quote.order),'SCHEMA_INCOMPATIBLE');
      code(()=>j.listUnresolved(scope),'SCHEMA_INCOMPATIBLE');
      code(()=>record(j,fixture('124','new-order','other-asset')),'SCHEMA_INCOMPATIBLE');
      code(()=>observe(j,'submission'),'SCHEMA_INCOMPATIBLE');
      code(()=>observe(j,'cancel'),'SCHEMA_INCOMPATIBLE');
      code(()=>j.compact(scope,quote.order),'SCHEMA_INCOMPATIBLE');
      const saved=new DatabaseSync(path);
      try {
        const rows=saved.prepare('SELECT order_id,status,revision FROM orders').all();
        assert.equal(rows.length,1);assert.equal(rows[0].order_id,quote.order);
        assert.equal(rows[0].status,'intent');assert.equal(rows[0].revision,0);
        assert.equal(saved.prepare('SELECT count(*) AS total FROM events').get().total,0);
      }finally{saved.close();}
    }finally{j.close();}
    code(()=>openJournal(path),'SCHEMA_INCOMPATIBLE');
  });
});

test('sanitized conflict and invalid inputs do not return stored provider metadata',()=>{
  const j=new Journal(':memory:');try{
    record(j);code(()=>j.read({account:'bad',collection:'456'},quote.order),'INVALID_INPUT');
    code(()=>j.read(scope,'bad order'),'INVALID_INPUT');
    code(()=>applyEvent(j,data,{...reports.submission,gift:'private-unknown'}),'INVALID_INPUT');
    assert.doesNotMatch(JSON.stringify(j.read(scope,quote.order)),/synthetic-asset|registryRevision|asset_key|profile/);
    observe(j,'submission');
    const distinct=fixture('124','other-order','other-asset');record(j,distinct);
    const collision={...events(distinct.quote).submission,event:reports.submission.event};
    code(()=>applyEvent(j,distinct,collision),'EVENT_CONFLICT');
  }finally{j.close();}
});

test('new markers require current quote at transaction boundary; late evidence is separate',()=>{
  const j=new Journal(':memory:');try{
    record(j);
    code(()=>j.markUncertain(scope,quote.order,reports.submission,quote,data.issued,()=>1050),'INVALID_INPUT');
    assert.equal(j.read(scope,quote.order).status,'intent');
    code(()=>j.observe(scope,quote.order,reports.submission),'EVIDENCE_UNAVAILABLE');
    observe(j,'submission');
    assert.deepEqual(j.markUncertain(scope,quote.order,reports.submission,quote,data.issued,()=>1099),{status:'uncertain',changed:false});
    code(()=>observe(j,'cancel'),'INVALID_INPUT');
    code(()=>j.observe(scope,quote.order,reports.payment),'EVIDENCE_UNAVAILABLE');
    assert.equal(observe(j,'payment').status,'paid');
    assert.equal(j.read(scope,quote.order).revision,2);
  }finally{j.close();}
});

test('journal environment is explicit at reopen and checked on subsequent operations',()=>withFile(async path=>{
  const j=createJournal(path);record(j);j.close();
  code(()=>openJournal(path,{...labPolicy,network:'another'}),'ENVIRONMENT_MISMATCH');
  const r=openJournal(path);try{
    assert.equal(r.read(scope,quote.order).status,'intent');
    const raw=new DatabaseSync(path);raw.prepare('UPDATE journal_meta SET policy=?').run(JSON.stringify({...labPolicy,network:'another'}));raw.close();
    code(()=>r.read(scope,quote.order),'ENVIRONMENT_MISMATCH');
  }finally{r.close();}
}));

test('terminal tombstone readback binds scoped order and retained event digests',()=>withFile(async path=>{
  const j=createJournal(path);record(j);observe(j,'cancel');j.compact(scope,quote.order);j.close();
  const r=openJournal(path);try{
    assert.equal(r.read(scope,quote.order).revision,2);
    const raw=new DatabaseSync(path);raw.prepare('UPDATE orders SET tombstone_hash=?').run('0'.repeat(64));raw.close();
    code(()=>r.read(scope,quote.order),'JOURNAL_CORRUPT');
    code(()=>record(r,fixture('124','new-order')),'JOURNAL_CORRUPT');
  }finally{r.close();}
}));
