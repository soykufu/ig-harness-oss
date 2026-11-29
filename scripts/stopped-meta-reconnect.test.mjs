import test from 'node:test';
import assert from 'node:assert/strict';
import {publicEncrypt,createPublicKey,constants,randomUUID} from 'node:crypto';
import {prepareTransfer,openTransfer,reencryptTransfer,sealCandidate,openCandidate,verifyDebug,verifyReplacementMetadata,selectVerifiedPage,reconnectOnce} from './stopped-meta-reconnect.mjs';
import {encryptTransferToken} from './rsa-transfer-public.mjs';
const secret='ab'.repeat(32),now=1795960800000;
test('only encrypted private key persists; native RSA encryption round trip',()=>{
 const prepared=prepareTransfer(secret,randomUUID(),now),p=prepared.publicTransfer;
 const publicKey=createPublicKey({format:'jwk',key:{kty:'RSA',n:Buffer.from(p.modulusHex,'hex').toString('base64url'),e:Buffer.from(p.exponentHex,'hex').toString('base64url')}});
 const token='EAA'+'x'.repeat(180),ciphertext=publicEncrypt({key:publicKey,padding:constants.RSA_PKCS1_PADDING},Buffer.from(token)).toString('hex');
 assert.equal(openTransfer(prepared.sealed,{id:p.id,ciphertext},secret,now),token);
 const uiCipher=encryptTransferToken(token,p.modulusHex,p.exponentHex,'a5'.repeat(512));
 assert.equal(openTransfer(prepared.sealed,{id:p.id,ciphertext:uiCipher},secret,now),token);
 assert.throws(()=>encryptTransferToken(token,p.modulusHex,p.exponentHex,'00'.repeat(512)));
 const next=prepareTransfer(secret,randomUUID(),now),rewrapped=reencryptTransfer(prepared.sealed,{id:p.id,ciphertext},secret,next,now);
 assert.equal(openTransfer(next.sealed,rewrapped,secret,now),token);
 assert(!JSON.stringify(rewrapped).includes(token));
 assert(!JSON.stringify(prepared).includes('PRIVATE KEY'));
 assert.throws(()=>openTransfer(prepared.sealed,{id:p.id,ciphertext},'cd'.repeat(32),now));
 assert.throws(()=>openTransfer(prepared.sealed,{id:p.id,ciphertext},secret,now+7200000));
 assert.throws(()=>openTransfer(prepared.sealed,{id:randomUUID(),ciphertext},secret,now));
});
const scopes=['business_management','instagram_basic','instagram_manage_messages','pages_manage_metadata','pages_read_engagement','pages_show_list'];
const metadata={is_valid:true,app_id:'2224712165014101',type:'USER',user_id:'private-subject',expires_at:2000003600,data_access_expires_at:2000900000,scopes};
test('wrong app, missing or expanded permission and expired token never authorize',()=>{
 assert(verifyDebug(metadata,2000000000));
 assert(verifyDebug({...metadata,scopes:[...scopes,'public_profile']},2000000000));
 for(const patch of [{app_id:'other'},{scopes:scopes.slice(1)},{scopes:[...scopes,'email']},{expires_at:2000000010},{type:'PAGE'}])assert.throws(()=>verifyDebug({...metadata,...patch},2000000000));
});
test('exchanged candidate is recoverable only with matching private key, ID and live expiry',()=>{const id=randomUUID(),token='EAA'+'x'.repeat(180),value={token,metadata,baseline:{paused:true}},sealed=sealCandidate(value,secret,id,now);assert.deepEqual(openCandidate(sealed,secret,id,now),value);assert(!JSON.stringify(sealed).includes(token));assert.throws(()=>openCandidate(sealed,secret,randomUUID(),now));assert.throws(()=>openCandidate(sealed,secret,id,now+7200000));});
test('replacement preserves absent non-asset targets and rejects changed assets',()=>{
 const before={...metadata,granular_scopes:[{scope:'business_management'},{scope:'pages_show_list',target_ids:['123']}]};
 const after={...before,expires_at:2000000000+50*86400};assert(verifyReplacementMetadata(before,after,2000000000));
 assert(verifyReplacementMetadata(before,{...after,expires_at:0},2000000000));
 assert.throws(()=>verifyDebug({...metadata,expires_at:0},2000000000));
 assert.throws(()=>verifyReplacementMetadata(before,{...after,granular_scopes:[{scope:'business_management'},{scope:'pages_show_list',target_ids:['456']}]},2000000000));
 assert.throws(()=>verifyReplacementMetadata(before,{...after,data_access_expires_at:after.data_access_expires_at+1},2000000000));
});
test('select only fixed Soykufu Page even when another managed Page is listed first',()=>{
 const token='EAA'+'x'.repeat(180),target={id:'1632563283635095',access_token:token,instagram_business_account:{id:'17841402028638204',username:'soykufu'}};
 assert.equal(selectVerifiedPage({data:[{id:'other'},target]}),token);
 assert.throws(()=>selectVerifiedPage({data:[target,target]}));
 assert.throws(()=>selectVerifiedPage({data:[{...target,instagram_business_account:{id:'other',username:'soykufu'}}]}));
 assert.throws(()=>selectVerifiedPage({data:[{id:'other'}]}));
});
function fixture(overrides={}){const calls=[];const io={snapshot:async()=>({paused:true}),inspect:async()=>({verified:true,exchangeNeeded:true}),claim:async()=>true,replaceCandidate:async()=>({private:true}),verifyCandidate:async()=>true,update:async()=>{calls.push('update');return true;},verify:async()=>({ok:true,paused:true}),complete:async()=>{calls.push('complete');},...overrides};return{io,calls};}
test('successful update is once-only and retains pause',async()=>{const f=fixture(),r=await reconnectOnce(f.io);assert(r.ok&&r.credentialWriteAccepted&&r.paused);assert.deepEqual(f.calls,['update','complete']);assert.equal(r.messagesSent,0);assert.equal(r.pauseReleased,false);});
test('wrong candidate cannot claim or update',async()=>{const f=fixture({inspect:async()=>({verified:false})});assert.equal((await reconnectOnce(f.io)).credentialWriteAttempted,false);assert.deepEqual(f.calls,[]);});
test('consumed request cannot exchange or update',async()=>{const f=fixture({claim:async()=>false,replaceCandidate:async()=>{throw Error('must not exchange');}}),r=await reconnectOnce(f.io);assert.equal(r.reason,'request_consumed');assert.equal(r.credentialWriteAttempted,false);});
test('baseline change blocks mutation',async()=>{let n=0;const f=fixture({snapshot:async()=>({version:++n})}),r=await reconnectOnce(f.io);assert.equal(r.reason,'baseline_changed');assert.equal(r.credentialWriteAttempted,false);});
test('unknown patch outcome is never retried or completed',async()=>{let n=0;const f=fixture({update:async()=>{n++;throw Error('private-token-value');}}),r=await reconnectOnce(f.io);assert.equal(n,1);assert(r.credentialWriteAttempted&&!r.credentialWriteAccepted);assert(!JSON.stringify(r).includes('private-token-value'));assert.deepEqual(f.calls,[]);});
test('postcheck failure preserves accepted/attempted flags without retry',async()=>{const f=fixture({verify:async()=>({ok:false})}),r=await reconnectOnce(f.io);assert(r.credentialWriteAccepted&&!r.ok);assert.equal(r.reason,'postcheck_failed');assert.deepEqual(f.calls,['update']);});

