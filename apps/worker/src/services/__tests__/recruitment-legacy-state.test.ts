import { afterEach, expect, it, vi } from 'vitest';
import { InstagramClient } from '@ig-harness/ig-sdk';
import { testDatabase } from '../../test-utils/d1.js';
import { sha256 } from '../../lib/security.js';
import { evaluateLegacyRecord, readLegacyDecision, assertLegacyRecruitmentReadiness, LEGACY_BATCH } from '../recruitment-legacy-state.js';
import { recruitmentMessageLifecycle } from '../recruitment-message-lifecycle.js';
import { getAccountClient } from '../../lib/accounts.js';
import { getIgAccountById } from '@ig-harness/db';
const now=Date.parse('2026-11-29T03:00:00Z'), id='11111111-1111-4111-8111-111111111111';
const close:(()=>void)[]=[];
afterEach(()=>{while(close.length)close.pop()!();vi.unstubAllGlobals();});
function payload(){return {crmId:id,sourceRow:5,identity:{igsid:'12345'},rawLegacyCells:Array.from({length:22},(_,i)=>i===21?id:''),archivePath:'archive/thread',historyReviewGrant:false,classifiedHolds:[],initialReceipts:[],approvedPdfReceipts:[],monthlyReceipts:[]};}
async function stored(data:any=payload()){const body=JSON.stringify(data);return{crm_id:id,source_row:5,payload_sha256:await sha256(body),payload_json:body,may_send:0};}
async function fixture(){
 const {sqlite,db}=await testDatabase();close.push(()=>sqlite.close());
 sqlite.exec("INSERT INTO ig_accounts(id,ig_user_id,access_token,created_at,updated_at) VALUES('a','17841402028638204','test','2026-01-01','2026-01-01'),('b','other','test','2026-01-01','2026-01-01');CREATE TABLE recruitment_legacy_staging(batch_id TEXT,crm_id TEXT,account_id TEXT,source_row INTEGER,payload_sha256 TEXT,payload_json TEXT,may_send INTEGER,PRIMARY KEY(batch_id,crm_id));");
 const row=await stored();sqlite.prepare('INSERT INTO recruitment_legacy_staging VALUES(?,?,?,?,?,?,?)').run(LEGACY_BATCH,id,'a',5,row.payload_sha256,row.payload_json,0);
 return{sqlite,db};
}
it.each(['initial','material','monthly'] as const)('keeps observed %s receipts non-sendable without granting a history review',async kind=>{
 const data:any=payload(),receipt={kind,status:'sent',at:now-1000,materialKey:'student16',month:'2026-11'};
 data[kind==='initial'?'initialReceipts':kind==='material'?'approvedPdfReceipts':'monthlyReceipts']=[receipt];
 expect(await evaluateLegacyRecord(await stored(data),'12345',kind,now)).toMatchObject({recommendation:'already_done',observedSent:true,maySend:false,reasons:expect.arrayContaining(['history_review_required','send_authorization_not_granted'])});
});
it('uses JST month boundaries, never archive absence as an unsent assertion',async()=>{
 const data:any=payload();data.monthlyReceipts=[{kind:'monthly',status:'sent',month:'2026-11',at:Date.parse('2026-11-30T14:59:59Z')}];
 expect((await evaluateLegacyRecord(await stored(data),'12345','monthly',Date.parse('2026-11-30T15:00:00Z'))).observedSent).toBe(false);
 expect((await evaluateLegacyRecord(await stored(),'12345','material',now)).recommendation).toBe('hold');
});
it.each(['new_graduate','student_crm','recipient','identity_relation','source_sync'])('preserves %s scope without upgrading it to a global DM stop',async scope=>{
 const data:any=payload();data.classifiedHolds=[{scope,reason:'recorded'}];
 const result=await evaluateLegacyRecord(await stored(data),'12345','initial',now);
 expect(result.reasons).toContain('legacy_hold:'+scope);expect(result.reasons).not.toContain('legacy_hold:all_dm');expect(result.maySend).toBe(false);
});
it.each(['hash','id','row','identity','cells','holds'])('rejects altered %s evidence',async change=>{
 const data:any=payload();if(change==='id')data.crmId='other';if(change==='row')data.sourceRow=6;if(change==='identity')data.identity.igsid='foreign';if(change==='cells')data.rawLegacyCells=[];if(change==='holds')data.classifiedHolds=null;
 const row=await stored(data);if(change==='hash')row.payload_json+=' ';
 expect((await evaluateLegacyRecord(row,'12345','material',now)).reasons[0]).toMatch(/unverified/);
});
it('does not mistake a different document, an uncertain result or a future receipt for the approved PDF',async()=>{
 const data:any=payload();data.approvedPdfReceipts=[{kind:'material',status:'sent',materialKey:'other',at:now-1},{kind:'material',status:'uncertain',materialKey:'student16',at:now-1},{kind:'material',status:'sent',materialKey:'student16',at:now+1}];
 expect((await evaluateLegacyRecord(await stored(data),'12345','material',now)).observedSent).toBe(false);
});
it('does not allow a reviewed flag to create transport authorization',async()=>{
 const data:any=payload();data.historyReviewGrant=true;const result=await evaluateLegacyRecord(await stored(data),'12345','initial',now);expect(result.maySend).toBe(false);expect(result.reasons).toContain('send_authorization_not_granted');
});
it('scopes the reader to one account and requires exactly one identity, without database writes',async()=>{
 const {sqlite,db}=await fixture();const before=sqlite.prepare('SELECT total_changes() n').get()?.n;
 expect((await readLegacyDecision(db,'b','12345','initial',now)).reasons).toContain('recipient_identity_unverified_or_conflicting');
 expect((await readLegacyDecision(db,'a','12345','initial',now)).reasons).toContain('history_review_required');
 expect(sqlite.prepare('SELECT total_changes() n').get()?.n).toBe(before);
 sqlite.exec("INSERT INTO recruitment_legacy_staging SELECT batch_id,'second',account_id,6,payload_sha256,payload_json,0 FROM recruitment_legacy_staging");
 expect((await readLegacyDecision(db,'a','12345','initial',now)).reasons).toContain('recipient_identity_unverified_or_conflicting');
});
it('holds a missing table and a recipient absent from the legacy ledger',async()=>{
 const{sqlite,db}=await fixture();expect((await readLegacyDecision(db,'a','55555','initial',now)).recommendation).toBe('hold');sqlite.exec('DROP TABLE recruitment_legacy_staging');expect((await readLegacyDecision(db,'a','12345','initial',now)).reasons).toContain('legacy_history_unavailable');
 await expect(assertLegacyRecruitmentReadiness(db,'a','12345')).rejects.toThrow('Legacy recruitment held');await expect(assertLegacyRecruitmentReadiness(db,'b','12345')).resolves.toBeUndefined();
});
it('blocks an actual SDK send before reservation or network even when the surrounding guard permits it',async()=>{
 const {sqlite,db}=await fixture();const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
 const client=new InstagramClient({accessToken:'test',igUserId:'17841402028638204',appSecret:'test',messageLifecycle:recruitmentMessageLifecycle(db,'a',{key:'manual:test',ownerEpoch:'epoch'},async()=>{},()=>now)});
 await expect(client.sendText('12345','test')).rejects.toThrow('Legacy recruitment held');expect(fetch).not.toHaveBeenCalled();expect(sqlite.prepare('SELECT count(*) n FROM recruitment_outbound_operations').get()?.n).toBe(0);
});
it.each([undefined,'0','1'])('cannot bypass legacy suppression with ledger-enforcement flag %s',async flag=>{
 const {sqlite,db}=await fixture();sqlite.exec("INSERT INTO integration_settings(key,value) VALUES('outbound_paused','0');");
 const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
 const account=(await getIgAccountById(db,'a'))!;
 const client=await getAccountClient({IG_USER_ID:'17841402028638204',IG_ACCESS_TOKEN:'test',RECRUITMENT_LEDGER_ENFORCEMENT:flag},db,account,{skipTokenRefresh:true,recruitmentOperation:{key:'manual:test',ownerEpoch:'epoch'}});
 await expect(client.sendText('12345','test')).rejects.toThrow('Legacy recruitment held');expect(fetch).not.toHaveBeenCalled();
});
