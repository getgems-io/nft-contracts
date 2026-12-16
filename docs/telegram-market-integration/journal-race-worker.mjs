import {Journal} from './journal.mjs';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {labPolicy,applyEvent} from './test-fixtures.mjs';

let journal;
process.on('message', msg=>{
  try {
    if(msg.type==='init') {journal=new Journal(msg.path,labPolicy,'open-existing');process.send({type:'ready'});return;}
    if(msg.type!=='go')return;
    const {action,fixture:f,evidence}=msg;
    if(action==='uncommitted') {
      journal.close();journal=null;
      const location=pathToFileURL(msg.path);
      location.searchParams.set('mode','rw');
      const db=new DatabaseSync(location.href);
      db.exec('BEGIN IMMEDIATE');
      db.prepare('UPDATE orders SET status=? WHERE order_id=?').run('uncertain',f.quote.order);
      process.exit(0); // synthetic process death before COMMIT
    }
    let value;
    if(action==='record'||action==='lost-reply')value=journal.record(f.scope,f.quote,f.quote,f.issued,()=>f.now);
    else if(action==='observe')value=applyEvent(journal,f,evidence);
    else throw Error('unknown test action');
    if(action==='lost-reply')process.exit(0); // synthetic committed operation, no reply
    journal.close();journal=null;
    process.send({type:'result',ok:true,value},()=>process.disconnect());
  } catch(error) {
    try{journal?.close();}catch{}
    journal=null;
    process.send({type:'result',ok:false,code:error.code??'TEST_ERROR'},()=>process.disconnect());
  }
});
