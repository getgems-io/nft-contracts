import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EvidenceIngress,isProjectedEvidence} from './evidence-ingress.mjs';
import {Journal} from './journal.mjs';
import {fixture,events,labPolicy,applyEvent} from './test-fixtures.mjs';

const {scope,quote}=fixture(), reports=events(quote);
test('separate role adapters project only exact scoped synthetic observations',()=>{
  const ingress=new EvidenceIngress({policy:labPolicy,payment:()=>({authority:'payment',evidence:reports.payment}),delivery:()=>({authority:'telegram-native',evidence:reports.delivery}),refund:()=>({authority:'refund',evidence:reports.refund})});
  for(const kind of ['payment','delivery','refund']){
    const e=ingress.read(kind,scope,quote.order,reports[kind].event);
    assert.ok(isProjectedEvidence(e,labPolicy));assert.ok(Object.isFrozen(e));assert.equal(e.kind,kind);
    assert.equal(isProjectedEvidence(JSON.parse(JSON.stringify(e)),labPolicy),false);
  }
  assert.throws(()=>ingress.read('delivery',{...scope,account:'124'},quote.order,reports.delivery.event),{code:'EVIDENCE_UNAVAILABLE'});
  assert.throws(()=>ingress.read('delivery',scope,'different-order',reports.delivery.event),{code:'EVIDENCE_UNAVAILABLE'});
  assert.throws(()=>ingress.read('submission',scope,quote.order,reports.submission.event),{code:'EVIDENCE_UNAVAILABLE'});
});
test('authority, native ownership and role-specific event namespace cannot be conflated',()=>{
  for(const result of [{authority:'payment',evidence:reports.delivery},{authority:'telegram-native',evidence:{...reports.delivery,ownership:'hosted'}},{authority:'telegram-native',evidence:{...reports.delivery,event:'payment-credit'}},{authority:'telegram-native',evidence:{...reports.delivery,ref:'local-submit'}}]){
    const ingress=new EvidenceIngress({policy:labPolicy,delivery:()=>result});
    assert.throws(()=>ingress.read('delivery',scope,quote.order,result.evidence.event),{code:'EVIDENCE_UNAVAILABLE'});
  }
});

test('ordinary synthetic projections retain their independently configured environment',()=>{
  assert.throws(()=>new EvidenceIngress({}),/evidence configuration/);
  assert.throws(()=>new EvidenceIngress({policy:{domain:'laboratory',network:'test'}}),/evidence configuration/);
  const otherPolicy={...labPolicy,network:'second-test'};
  const configured={...labPolicy};
  const a=fixture('123','order-a'),b=fixture('124','order-b','synthetic-asset','456',otherPolicy.domain,otherPolicy.network);
  const firstReports=events(a.quote),secondReports=events(b.quote);
  const first=new EvidenceIngress({policy:configured,payment:request=>{
    assert.deepEqual(request.policy,labPolicy);assert.ok(Object.isFrozen(request.policy));assert.ok(Object.isFrozen(request));
    return {authority:'payment',evidence:firstReports.payment};
  }});
  const second=new EvidenceIngress({policy:otherPolicy,payment:request=>{
    assert.deepEqual(request.policy,otherPolicy);return {authority:'payment',evidence:secondReports.payment};
  }});
  configured.network='changed-after-configure';
  const x=first.read('payment',a.scope,a.quote.order,firstReports.payment.event);
  const y=second.read('payment',b.scope,b.quote.order,secondReports.payment.event);
  assert.ok(isProjectedEvidence(x,{...labPolicy}));assert.ok(isProjectedEvidence(y,otherPolicy));
  assert.equal(isProjectedEvidence(x,otherPolicy),false);assert.equal(isProjectedEvidence(y,labPolicy),false);
  assert.equal(isProjectedEvidence(x),false);
  const journalA=new Journal(':memory:',labPolicy),journalB=new Journal(':memory:',otherPolicy);
  try {
    for(const [journal,f,eventsForOrder,projection] of [[journalA,a,firstReports,x],[journalB,b,secondReports,y]]) {
      assert.equal(journal.record(f.scope,f.quote,f.quote,f.issued,()=>f.now).status,'intent');
      assert.equal(applyEvent(journal,f,eventsForOrder.submission).status,'uncertain');
      assert.equal(journal.observe(f.scope,f.quote.order,projection).status,'paid');
    }
  }finally{journalA.close();journalB.close();}
});
