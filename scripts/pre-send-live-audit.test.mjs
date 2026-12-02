import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,privateDecrypt,createDecipheriv,constants} from 'node:crypto';
import {assessLiveDraft,encryptAuditReport,readHourPageOnce,collectHourAudit} from './pre-send-live-audit.mjs';
const now=Date.parse('2026-11-30T01:00:00Z'),hash=x=>createHash('sha256').update(x).digest('hex');
const target={sourceRow:354,kind:'promised_pdf',copySha256:hash('copy')};
const message=(patch={})=>({id:'a',at:new Date(now-1000).toISOString(),direction:'inbound',text:'normal customer message',textAvailable:true,...patch});
test('open API window is observation only; stop, ownership, review and approval still hold',()=>{const r=assessLiveDraft(target,[message()],{},now);assert.equal(r.normalApiWindowOpen,true);assert.equal(r.maySend,false);for(const reason of ['outbound_paused','preparation_locked','owner_cutover_not_authorized','history_review_not_granted','send_not_approved'])assert(r.reasons.includes(reason));});
test('reactions and old messages do not create a standard API window',()=>{for(const m of [message({text:'Reacted 👍 to your message'}),message({text:'Liked a message'}),message({at:new Date(now-86400000).toISOString()})])assert.equal(assessLiveDraft(target,[m],{},now).normalApiWindowOpen,false);});
test('exact copy or specified PDF in any manual/API outbound suppresses repetition',()=>{const r=assessLiveDraft(target,[message({direction:'outbound',text:'copy'})],{},now);assert(r.exactCopyAlreadySent);assert(r.reasons.includes('already_sent_do_not_repeat'));const pdf=assessLiveDraft(target,[message({direction:'outbound',text:'https://drive.google.com/file/d/19ayfzqPC5qeWDimchS74iE3D-qgemO-v/view'})],{},now);assert(pdf.specifiedPdfAlreadySent);});
test('positive legacy PDF receipt suppresses even if current message page has no URL',()=>{assert(assessLiveDraft(target,[],{approvedPdfReceipts:[{status:'sent',materialKey:'student16'}]},now).specifiedPdfAlreadySent);});
test('November does not authorize December monthly copy and unrelated outbound is not monthly proof',()=>{const r=assessLiveDraft({...target,kind:'monthly_december'},[],{},now);assert(r.reasons.includes('target_month_not_started_or_elapsed'));const dec=Date.parse('2026-12-01T01:00:00Z');const s=assessLiveDraft({...target,kind:'monthly_december'},[message({at:new Date(dec-1000).toISOString(),direction:'outbound',text:'unrelated reply'})],{},dec);assert(s.reasons.includes('december_outbound_purpose_requires_review'));assert.equal(s.exactCopyAlreadySent,false);});
test('non-text content, unknown directions, duplicate IDs and future evidence remain held',()=>{assert(assessLiveDraft(target,[message({textAvailable:false,text:''})],{},now).reasons.includes('non_text_or_unknown_message_requires_review'));assert.throws(()=>assessLiveDraft(target,[message(),message()],{},now));assert.throws(()=>assessLiveDraft(target,[message({at:new Date(now+6000).toISOString()})],{},now));});
test('only local private key recovers customer data from the public encrypted receipt',()=>{const pair=generateKeyPairSync('rsa',{modulusLength:2048}),report={privateMessage:'customer data',credentialIncluded:false},requestId='test-request';const e=encryptAuditReport(report,pair.publicKey,requestId);assert(!JSON.stringify(e).includes('customer data'));const key=privateDecrypt({key:pair.privateKey,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},Buffer.from(e.wrappedKey,'base64'));const d=createDecipheriv('aes-256-gcm',key,Buffer.from(e.iv,'base64'));d.setAAD(Buffer.from(e.aad,'base64'));d.setAuthTag(Buffer.from(e.tag,'base64'));assert.deepEqual(JSON.parse(Buffer.concat([d.update(Buffer.from(e.ciphertext,'base64')),d.final()])),report);});
test('one transport-only reread can recover the same read-only page',async()=>{let calls=0,repeats=0;const result=await readHourPageOnce('/safe',{allow:true,healthy:async()=>true,onReread:()=>repeats++,sleep:async()=>{},read:async path=>{assert.equal(path,'/safe');if(++calls===1)throw Object.assign(Error('timeout'),{auditReason:'transport'});return{complete:true};}});assert.equal(calls,2);assert.equal(repeats,1);assert(result.complete);});
test('provider errors and cooldown never cause a reread',async()=>{for(const [reason,healthy]of[['provider_error',true],['transport',false]]){let calls=0;await assert.rejects(readHourPageOnce('/safe',{allow:true,healthy:async()=>healthy,onReread:()=>assert.fail(),read:async()=>{calls++;throw Object.assign(Error('held'),{auditReason:reason});}}));assert.equal(calls,1);}});
test('a third transport failure is returned without a fourth attempt',async()=>{let calls=0;await assert.rejects(readHourPageOnce('/safe',{allow:true,healthy:async()=>true,onReread(){},sleep:async()=>{},read:async()=>{calls++;throw Object.assign(Error('timeout'),{auditReason:'transport'});}}));assert.equal(calls,3);});


test('transport recovery waits before rereading the identical page and checks health again',async()=>{
 const sequence=[];let reads=0;const path='/safe?asOf=123&after=opaque';
 const result=await readHourPageOnce(path,{allow:true,healthy:async()=>{sequence.push('health');return true;},sleep:async ms=>{assert.equal(ms,15000);sequence.push('cooldown');},onReread:()=>sequence.push('reread'),read:async p=>{assert.equal(p,path);sequence.push('read');if(++reads===1)throw Object.assign(Error('transport'),{auditReason:'transport'});return {complete:true};}});
 assert.deepEqual(sequence,['read','health','cooldown','health','reread','read']);assert.equal(result.complete,true);
});
test('a backoff beginning during cooldown prevents the second request',async()=>{
 let reads=0,health=0,sleeps=0;const failure=Object.assign(Error('transport'),{auditReason:'transport'});
 await assert.rejects(readHourPageOnce('/safe',{allow:true,healthy:async()=>++health===1,sleep:async()=>sleeps++,onReread:()=>assert.fail('must not reread'),read:async()=>{reads++;throw failure;}}),e=>e===failure);
 assert.equal(reads,1);assert.equal(sleeps,1);assert.equal(health,2);
});
test('successful reads and non-transport failures never enter cooldown',async()=>{
 assert.deepEqual(await readHourPageOnce('/safe',{allow:true,read:async()=>({complete:true}),healthy:()=>assert.fail(),sleep:()=>assert.fail(),onReread:()=>assert.fail()}),{complete:true});
 for(const auditReason of ['provider_error','evidence_unverified','read_held']){let calls=0;await assert.rejects(readHourPageOnce('/safe',{allow:true,read:async()=>{calls++;throw Object.assign(Error('held'),{auditReason});},healthy:()=>assert.fail(),sleep:()=>assert.fail(),onReread:()=>assert.fail()}));assert.equal(calls,1);}
});

const hourPage=(i,patch={})=>({asOf:now,maySend:false,conversationIds:[`conversation-${i}`],outboundTimes:i===0?[now-1000]:[],coverageComplete:true,nextCursor:i===1?null:`cursor-${i+1}`,complete:i===1,...patch});
test('paced full traversal recovers page 12 without skipping or double-counting it',async()=>{
 const attempts=new Map(),waits=[];let index=0;
 const result=await collectHourAudit(now,{allow:true,healthy:async()=>true,sleep:async ms=>waits.push(ms),now:()=>now,read:async path=>{
  const url=new URL(path,'https://example.invalid');assert.equal(Number(url.searchParams.get('asOf')),now);assert.equal(url.searchParams.get('after'),index?`cursor-${index}`:null);
  const n=(attempts.get(path)??0)+1;attempts.set(path,n);if(index===11&&n===1)throw Object.assign(Error('transport'),{auditReason:'transport'});
  const i=index++;return hourPage(i,{conversationIds:Array.from({length:i===16?20:50},(_,j)=>`${i}-${j}`),nextCursor:i===16?null:`cursor-${i+1}`,complete:i===16});
 }});
 assert.equal(result.complete,true);assert.equal(result.coverageComplete,true);assert.equal(result.conversations,820);assert.equal(result.pagesRead,17);assert.equal(result.outboundCount,1);assert.equal(result.lastOutboundAt,new Date(now-1000).toISOString());assert.equal(result.transportOnlyRereads,1);assert.equal(waits.filter(x=>x===1000).length,16);assert.equal(waits.filter(x=>x===15000).length,1);assert.equal(attempts.size,17);assert.equal([...attempts.values()].filter(x=>x===2).length,1);
 assert(!JSON.stringify(result).includes('cursor-'));assert(!JSON.stringify(result).includes('conversation-'));
});
test('three failures on page 12 leave the whole audit held with only 11 committed pages',async()=>{
 let index=0,failedReads=0;
 const result=await collectHourAudit(now,{allow:true,healthy:async()=>true,sleep:async()=>{},read:async()=>{if(index===11){failedReads++;throw Object.assign(Error('transport'),{auditReason:'transport',httpStatus:503});}const i=index++;return hourPage(i,{conversationIds:Array.from({length:50},(_,j)=>`${i}-${j}`),complete:false,nextCursor:`cursor-${i+1}`});}});
 assert.equal(result.complete,false);assert.equal(result.conversations,550);assert.equal(result.pagesRead,11);assert.equal(result.failedPage,12);assert.equal(result.httpStatus,503);assert.equal(result.diagnostic,'transport');assert.equal(failedReads,3);assert.equal(result.transportOnlyRereads,2);assert.equal(result.outboundCount,1);
});
test('new provider backoff after page spacing stops before the next read',async()=>{
 let reads=0,health=true;
 const result=await collectHourAudit(now,{allow:true,healthy:async()=>health,sleep:async ms=>{assert.equal(ms,1000);health=false;},read:async()=>{reads++;return hourPage(0);}});
 assert.equal(result.complete,false);assert.equal(result.pagesRead,1);assert.equal(reads,1);assert.equal(result.diagnostic,'read_held');
});
test('changed interval, duplicate identity, cursor cycles and invalid times cannot complete an audit',async()=>{
 for(const patch of [{asOf:now+1},{conversationIds:['same','same']},{outboundTimes:[now+1]},{outboundTimes:[now-3600000]},{outboundTimes:['not-a-time']},{complete:false,nextCursor:''},{complete:true,nextCursor:'unexpected'},{maySend:true}]){
  const result=await collectHourAudit(now,{allow:true,healthy:async()=>true,sleep:async()=>{},read:async()=>hourPage(0,patch)});
  assert.equal(result.complete,false);assert.equal(result.pagesRead,0);assert.equal(result.outboundCount,0);
 }
 let i=0;const cycle=await collectHourAudit(now,{allow:true,healthy:async()=>true,sleep:async()=>{},read:async()=>hourPage(i++,{complete:false,nextCursor:'repeat'})});assert.equal(cycle.complete,false);assert.equal(cycle.pagesRead,1);
});
test('audit wall-time budget stops traversal rather than carrying stale evidence forward',async()=>{
 let elapsed=0,reads=0;const result=await collectHourAudit(now,{allow:true,healthy:async()=>true,now:()=>now+elapsed,sleep:async()=>{elapsed=270001;},read:async()=>{reads++;return hourPage(0);}});
 assert.equal(result.complete,false);assert.equal(result.pagesRead,1);assert.equal(reads,1);
});
test('complete pagination still preserves incomplete message coverage and provider failures never retry',async()=>{
 const partial=await collectHourAudit(now,{allow:true,healthy:async()=>true,sleep:async()=>{},read:async()=>hourPage(0,{complete:true,nextCursor:null,coverageComplete:false})});assert.equal(partial.complete,true);assert.equal(partial.coverageComplete,false);
 let reads=0;const held=await collectHourAudit(now,{allow:true,healthy:async()=>true,sleep:async()=>assert.fail(),read:async()=>{reads++;throw Object.assign(Error('provider'),{auditReason:'provider_error',providerCode:4});}});assert.equal(held.complete,false);assert.equal(held.providerCode,4);assert.equal(reads,1);assert.equal(held.transportOnlyRereads,0);
});

test('consecutive page-12 transport failures recover in place with the same interval and no duplicate totals',async()=>{
 let page=0,failures=0;const waits=[],paths=[];
 const result=await collectHourAudit(now,{allow:true,healthy:async()=>true,now:()=>now,sleep:async ms=>waits.push(ms),read:async path=>{
  paths.push(path);const url=new URL(path,'https://example.invalid');
  assert.equal(Number(url.searchParams.get('asOf')),now);assert.equal(url.searchParams.get('after'),page?`cursor-${page}`:null);
  if(page===11&&failures++<2)throw Object.assign(Error('timeout'),{auditReason:'transport',httpStatus:503});
  const i=page++;return hourPage(i,{conversationIds:Array.from({length:i===16?20:50},(_,j)=>`${i}-${j}`),outboundTimes:i===11?[now-100]:i===0?[now-1000]:[],nextCursor:i===16?null:`cursor-${i+1}`,complete:i===16});
 }});
 assert.equal(result.complete,true);assert.equal(result.conversations,820);assert.equal(result.pagesRead,17);assert.equal(result.outboundCount,2);assert.equal(result.lastOutboundAt,new Date(now-100).toISOString());assert.equal(result.transportOnlyRereads,2);
 assert.deepEqual(waits.filter(ms=>ms>1000),[15000,30000]);assert.equal(paths.length,19);assert.equal(paths[11],paths[12]);assert.equal(paths[12],paths[13]);
});
test('a successful page returned after the shared deadline is never committed',async()=>{
 let elapsed=0;const result=await collectHourAudit(now,{allow:true,healthy:async()=>true,now:()=>now+elapsed,sleep:async()=>{},read:async()=>{elapsed=270000;return hourPage(0,{complete:true,nextCursor:null});}});
 assert.equal(result.complete,false);assert.equal(result.pagesRead,0);assert.equal(result.outboundCount,0);assert.equal(result.failedPageElapsedMs,270000);
});
test('the second cooldown cannot exceed the shared budget or ignore a new provider hold',async()=>{
 for(const mode of ['budget','health']){let elapsed=0,reads=0,healthCalls=0;const waits=[];
  await assert.rejects(readHourPageOnce('/safe',{allow:true,deadline:now+40000,now:()=>now+elapsed,healthy:async()=>mode==='budget'||++healthCalls<3,sleep:async ms=>{waits.push(ms);elapsed+=ms;},onReread(){},read:async()=>{reads++;throw Object.assign(Error('timeout'),{auditReason:'transport'});}}));
  assert.equal(reads,2);assert.deepEqual(waits,[15000]);
 }
});
test('a provider refusal after a transport reread stops without the remaining retry',async()=>{
 let reads=0;const waits=[];await assert.rejects(readHourPageOnce('/safe',{allow:true,healthy:async()=>true,onReread(){},sleep:async ms=>waits.push(ms),read:async()=>{throw Object.assign(Error('held'),{auditReason:++reads===1?'transport':'provider_error'});}}));assert.equal(reads,2);assert.deepEqual(waits,[15000]);
 let disabledReads=0;await assert.rejects(readHourPageOnce('/safe',{allow:false,healthy:()=>assert.fail(),sleep:()=>assert.fail(),onReread:()=>assert.fail(),read:async()=>{disabledReads++;throw Object.assign(Error('held'),{auditReason:'transport'});}}));assert.equal(disabledReads,1);
});

