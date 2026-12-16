import {test} from 'node:test';
import assert from 'node:assert/strict';
import {wireReadRequest,decodeReadRequest,encodeRecovery} from './wire.mjs';

const caps={preview:true,orders:true};
const scope={account:'123',collection:'456'};
const request='request1';
const requests=[
  ['catalog-request',{handle:null,continuation:null}],
  ['catalog-request',{handle:'view1',continuation:'next1'}],
  ['quote-request',{handle:'view1',gift:'gift1',version:'version1'}],
  ['status-request',{order:'order1'}],
  ['recovery-request',{continuation:null}],
  ['recovery-request',{continuation:'next1'}],
];

test('recovery page continuation represents actual progress, completed empty page is valid',()=>{
  const complete={scope,items:[],continuation:null,complete:true};
  assert.deepEqual(JSON.parse(encodeRecovery(complete,scope)),complete);
  const continued={...complete,items:[{order:'order1',status:'intent',revision:0}],continuation:'next1',complete:false};
  assert.deepEqual(JSON.parse(encodeRecovery(continued,scope)),continued);
  assert.throws(()=>encodeRecovery({...continued,items:[]},scope),/recovery shape/);
});

test('canonical read requests roundtrip through an independent receive boundary',()=>{
  for(const [kind,body] of requests){
    const raw=wireReadRequest(caps,kind,request,scope,body);
    for(const input of [raw,Buffer.from(raw,'utf8')]){
      const decoded=decodeReadRequest(input,caps,kind,request,scope);
      assert.deepEqual(decoded,body);assert.ok(Object.isFrozen(decoded));
    }
  }
});

test('receive boundary requires matching scope, request, kind and enabled capability',()=>{
  const raw=wireReadRequest(caps,'status-request',request,scope,{order:'order1'});
  const reject=(...args)=>assert.throws(()=>decodeReadRequest(raw,...args),{message:'reference request'});
  reject(caps,'status-request','request2',scope);
  reject(caps,'status-request',request,{...scope,account:'124'});
  reject(caps,'status-request',request,{...scope,collection:'457'});
  reject(caps,'recovery-request',request,scope);
  reject({preview:true,orders:false},'status-request',request,scope);
  reject(caps,'submit-request',request,scope);
});

test('receive boundary checks exact version, denomination, body and canonical representation',()=>{
  const raw=wireReadRequest(caps,'status-request',request,scope,{order:'order1'});
  const reject=input=>assert.throws(()=>decodeReadRequest(input,caps,'status-request',request,scope),{message:'reference request'});
  reject(raw.replace('"version":1','"version":2'));
  reject(raw.replace('"scale":9','"scale":8'));
  reject(raw.replace('"TON"','"unknown"'));
  reject(raw.replace('"order1"','null'));
  reject(raw+'\n');
  reject('');
  reject(' '.repeat(65537));
  reject(Buffer.alloc(65537));
});
