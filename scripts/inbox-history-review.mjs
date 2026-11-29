import {createDecipheriv,hkdfSync,createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
const REQUEST='9af87b8b-2588-4e74-a005-83e3183e90e1',ACCOUNT='25778413-9bf0-4009-ab16-1922a77f8870';
const hash=x=>createHash('sha256').update(x).digest('hex');
const fail=()=>{throw Error('private_history_unverified');};
/** Historical backup reader only. Never returns or reuses the credential
 * embedded by the older snapshot writer. Credential-transfer expiry remains
 * enforced by openCandidate; this reader cannot authenticate to Meta. */
export function readHistoryOnly(envelope,secret){
 if(envelope?.id!==REQUEST||!Number.isSafeInteger(envelope.expiresAt)||!/^[a-f0-9]{64}$/i.test(secret??''))fail();
 const key=Buffer.from(hkdfSync('sha256',Buffer.from(secret,'hex'),Buffer.from(envelope.salt,'hex'),Buffer.from('soykufu-meta-reconnect-v1'),32));
 const d=createDecipheriv('aes-256-gcm',key,Buffer.from(envelope.iv,'hex'));
 d.setAAD(Buffer.from(REQUEST+':candidate:'+envelope.expiresAt));d.setAuthTag(Buffer.from(envelope.tag,'hex'));
 const raw=JSON.parse(Buffer.concat([d.update(Buffer.from(envelope.ciphertext,'hex')),d.final()]).toString('utf8'));
 if(raw.kind!=='inbox_snapshot'||!Array.isArray(raw.deltas)||raw.deltas.length!==10||raw.summary?.providerConversations!==819)fail();
 // Select historical data explicitly; do not spread raw or return its token.
 return{observedAt:raw.summary.observedAt,deltas:raw.deltas.map(c=>{
  if(typeof c.conversationId!=='string'||!Array.isArray(c.messages)||c.messages.some(m=>typeof m.id!=='string'||typeof m.text!=='string'||!Number.isFinite(Date.parse(m.at))||!['inbound','outbound'].includes(m.direction)))fail();
  if(c.sourceRow!==null&&(!Number.isSafeInteger(c.sourceRow)||typeof c.crmId!=='string'))fail();
  return{sourceRow:c.sourceRow,crmId:c.crmId,messages:c.messages.map(m=>({id:m.id,from:m.from,at:m.at,direction:m.direction,text:m.text}))};
 })};
}
export function summarizeHistory(history,rows){
 const all=new Set(),result={snapshotObservedAt:history.observedAt,conversations:0,inbound:0,historicalOutbound:0,matchedLegacyConversations:0,matchedByExactSenderIdentity:0,unmatchedConversations:0,messageIdsPresentInStaging:0,messagesAlreadyPresentByExactContent:0,matchedMessagesRequiringReview:0,unmatchedMessagesHeld:0,maySend:false,historyReviewGrants:0};
 const official=['1632563283635095','17841402028638204'];
 const prepared=rows.map(r=>({...r,data:JSON.parse(r.payload_json)}));
 const values=(x,id)=>x===id||Boolean(x&&typeof x==='object'&&Object.values(x).some(v=>values(v,id)));
 for(const c of history.deltas){
  result.conversations++;let row=c.crmId?prepared.find(r=>r.crm_id===c.crmId&&r.source_row===c.sourceRow):null;
  if(c.crmId&&!row)fail();
  const peers=[...new Set(c.messages.filter(m=>m.direction==='inbound').map(m=>m.from).filter(x=>typeof x==='string'&&!official.includes(x)))];
  if(!row&&peers.length===1){const matches=prepared.filter(r=>r.data.identity?.igsid===peers[0]);if(matches.length>1)fail();if(matches.length===1){row=matches[0];result.matchedByExactSenderIdentity++;}}
  if(row&&peers.some(id=>id!==row.data.identity?.igsid))fail();
  row?result.matchedLegacyConversations++:result.unmatchedConversations++;
  for(const m of c.messages){if(all.has(m.id))fail();all.add(m.id);m.direction==='inbound'?result.inbound++:result.historicalOutbound++;
   if(!row)result.unmatchedMessagesHeld++;
   else if(values(row.data,m.id))result.messageIdsPresentInStaging++;
   else {
    const old=row.data.liveDelta;
    const matches=Array.isArray(old)?old.filter(v=>typeof m.from==='string'&&v.from===m.from&&typeof v.text==='string'&&v.text===m.text&&Number.isFinite(Date.parse(v.at))&&Date.parse(v.at)===Date.parse(m.at)&&((official.includes(v.from)&&m.direction==='outbound')||(v.from===row.data.identity?.igsid&&m.direction==='inbound'))):[];
    if(matches.length===1)result.messagesAlreadyPresentByExactContent++;else result.matchedMessagesRequiringReview++;
   }
  }
 }
 return result;
}
async function main(e=process.env){
 if(e.GITHUB_ACTIONS!=='true'||e.GITHUB_REPOSITORY!=='soykufu/ig-harness-oss'||e.GITHUB_REF!=='refs/heads/main'||!e.CLOUDFLARE_API_TOKEN||!e.IG_DATABASE_BACKUP_KEY)fail();
 const query=async(sql,params=[])=>{if(!/^SELECT\b/.test(sql)||sql.includes(';'))fail();const r=await fetch('https://api.cloudflare.com/client/v4/accounts/e76a3f504309ca9289d8dfa3ee504502/d1/database/e55c3b84-ea9a-48fd-a7a3-08253089d295/query',{method:'POST',headers:{Authorization:'Bearer '+e.CLOUDFLARE_API_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({sql,params}),redirect:'error',signal:AbortSignal.timeout(20000)});const b=await r.json();if(!r.ok||b.success!==true||!Array.isArray(b.result?.[0]?.results))fail();return b.result[0].results;};
 const state=async()=>{const s=(await query("SELECT (SELECT value FROM integration_settings WHERE key='outbound_paused') AS paused,(SELECT COUNT(*) FROM followers) AS followers,(SELECT SUM(may_send) FROM recruitment_legacy_staging) AS grants"))[0];if(s?.paused!=='1'||s.followers!==0||s.grants!==0)fail();return s;};
 const before=await state();const rows=await query('SELECT crm_id,source_row,payload_json,payload_sha256 FROM recruitment_legacy_staging WHERE account_id=? ORDER BY source_row',[ACCOUNT]);
 if(rows.length!==426||rows.some(r=>hash(r.payload_json)!==r.payload_sha256))fail();
 const stored=(await query('SELECT value FROM integration_settings WHERE key=?',['meta_reconnect:'+REQUEST+':inbox_snapshot']))[0];
 const result=summarizeHistory(readHistoryOnly(JSON.parse(stored?.value??'null'),e.IG_DATABASE_BACKUP_KEY),rows);
 if(JSON.stringify(before)!==JSON.stringify(await state()))fail();
 return{ok:true,state:'historical_inbox_reviewed_stopped',...result,credentialReused:false,metaRequests:0,dbWrites:0,messagesSent:0,pauseReleased:false};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{console.log(JSON.stringify(await main()));}catch{console.log(JSON.stringify({ok:false,state:'historical_inbox_held',messagesSent:0,pauseReleased:false}));process.exitCode=1;}}

