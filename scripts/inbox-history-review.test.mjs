import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sealCandidate} from './stopped-meta-reconnect.mjs';
import {readHistoryOnly,summarizeHistory} from './inbox-history-review.mjs';
const id='9af87b8b-2588-4e74-a005-83e3183e90e1',secret='aa'.repeat(32);
const data=()=>({kind:'inbox_snapshot',token:'private-expired-credential',summary:{providerConversations:819,observedAt:'2026-11-29T14:31:26.998Z'},deltas:Array.from({length:10},(_,i)=>({conversationId:'conversation-'+i,sourceRow:i===0?355:null,crmId:i===0?'crm':null,messages:[{id:'m'+i,at:'2026-11-28T01:00:00Z',direction:'inbound',text:'private customer text'}]}))});
test('historical reader discards credentials even for an old envelope',()=>{
 const envelope=sealCandidate(data(),secret,id,Date.parse('2026-11-29T14:00:00Z'));
 const history=readHistoryOnly(envelope,secret);
 assert.equal(history.deltas.length,10);assert.equal('token' in history,false);assert.equal(JSON.stringify(history).includes('private-expired-credential'),false);
 const summary=summarizeHistory(history,[{crm_id:'crm',source_row:355,payload_json:JSON.stringify({existing:{id:'m0'}})}]);
 assert.equal(summary.messageIdsPresentInStaging,1);assert.equal(summary.unmatchedConversations,9);assert.equal(summary.unmatchedMessagesHeld,9);assert.equal(summary.maySend,false);assert.equal(JSON.stringify(summary).includes('private customer text'),false);
});
test('credential candidate cannot be read as history',()=>{const d=data();delete d.kind;assert.throws(()=>readHistoryOnly(sealCandidate(d,secret,id),secret));});
test('wrong key and tampered envelope do not disclose data',()=>{const e=sealCandidate(data(),secret,id);assert.throws(()=>readHistoryOnly(e,'bb'.repeat(32)));assert.throws(()=>readHistoryOnly({...e,expiresAt:e.expiresAt+1},secret));});
test('duplicate message IDs and conflicting row identity remain held',()=>{const h=readHistoryOnly(sealCandidate(data(),secret,id),secret);assert.throws(()=>summarizeHistory(h,[]));h.deltas[1].messages=h.deltas[0].messages;assert.throws(()=>summarizeHistory(h,[{crm_id:'crm',source_row:355,payload_json:'{}'}]));});

