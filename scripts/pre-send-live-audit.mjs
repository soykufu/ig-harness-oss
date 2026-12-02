import {readFile} from 'node:fs/promises';
import {createHash,createCipheriv,publicEncrypt,randomBytes,constants} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {readStoppedRuntimeSnapshot,isStoppedRuntimeReadPath} from './stopped-runtime-snapshot.mjs';
const ACCOUNT='25778413-9bf0-4009-ab16-1922a77f8870',A='e76a3f504309ca9289d8dfa3ee504502',D='e55c3b84-ea9a-48fd-a7a3-08253089d295',ORIGIN='https://soykufu-ig-harness-20261119.soykufu.workers.dev';
const sha=v=>createHash('sha256').update(v).digest('hex');
export async function readHourPageOnce(path,{read,healthy,allow,onReread,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),now=Date.now,deadline=now()+270000}){
 // At most three identical GETs. Recover consecutive transport failures in
 // place instead of discarding the verified prefix and restarting page one.
 const waits=[15000,30000];
 const budget=()=>{if(now()>=deadline)throw Error('hour_read_budget_exceeded');};
 for(let attempt=0;;attempt++){
  budget();
  try{const result=await read(path);budget();return result;}catch(error){
   if(error?.auditReason!=='transport'||allow!==true||attempt>=waits.length||!await healthy())throw error;
   const wait=waits[attempt];
   if(now()+wait>=deadline)throw Error('hour_read_budget_exceeded');
   await sleep(wait);budget();
   if(!await healthy())throw error;
   budget();onReread();
  }
 }
}
export async function collectHourAudit(asOf,{read,healthy,allow,onReread=()=>{},sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),now=Date.now}){
 const hour={asOf:new Date(asOf).toISOString(),complete:false,coverageComplete:true,conversations:0,pagesRead:0,transportOnlyRereads:0,outboundCount:0,lastOutboundAt:null,pageTimings:[]};
 const seen=new Set(),cursors=new Set();let after=null;const started=now(),deadline=started+270000;let pageStarted=null;
 try{
  for(let page=0;page<20;page++){
   // Space the read-only pages instead of sending a burst to the provider.
   if(page)await sleep(1000);
   if(now()-started>270000)throw Error('hour_read_budget_exceeded');
   if(!await healthy())throw Object.assign(Error('provider_unavailable'),{auditReason:'read_held'});
   const path='/api/recruitment/pre-send-hour-audit?asOf='+asOf+(after?'&after='+encodeURIComponent(after):'');
   pageStarted=now();let rereads=0;
   const b=await readHourPageOnce(path,{read,healthy,allow,sleep,now,deadline,onReread:()=>{rereads++;hour.transportOnlyRereads++;onReread();}});
   if(b?.asOf!==asOf||b.maySend!==false||!Array.isArray(b.conversationIds)||b.conversationIds.length>100||!Array.isArray(b.outboundTimes)||typeof b.coverageComplete!=='boolean'||typeof b.complete!=='boolean')throw Error('hour_page_unverified');
   const pageIds=new Set();for(const id of b.conversationIds){if(typeof id!=='string'||!id||seen.has(id)||pageIds.has(id))throw Error('duplicate_or_invalid_conversation');pageIds.add(id);}
   for(const at of b.outboundTimes)if(!Number.isSafeInteger(at)||at<=asOf-3600000||at>asOf)throw Error('outbound_time_unverified');
   const next=b.nextCursor;
   if(b.complete?next!==null:typeof next!=='string'||!next||next.length>4096||next===after||cursors.has(next))throw Error('hour_cursor_unverified');
   // Commit only a fully validated page, so a failed reread cannot double-count.
   for(const id of pageIds)seen.add(id);
   hour.conversations=seen.size;hour.pagesRead++;hour.coverageComplete&&=b.coverageComplete;hour.outboundCount+=b.outboundTimes.length;
   for(const at of b.outboundTimes)if(hour.lastOutboundAt===null||at>Date.parse(hour.lastOutboundAt))hour.lastOutboundAt=new Date(at).toISOString();
   hour.pageTimings.push({page:page+1,elapsedMs:Math.max(0,now()-pageStarted),rereads});
   if(b.complete){hour.complete=true;break;}
   cursors.add(next);after=next;
  }
 }catch(error){hour.complete=false;hour.reason='global_recent_outbound_read_held';hour.diagnostic=['provider_error','transport','evidence_unverified','read_held'].includes(error?.auditReason)?error.auditReason:'local_or_transport';hour.httpStatus=Number.isSafeInteger(error?.httpStatus)?error.httpStatus:null;hour.providerCode=Number.isSafeInteger(error?.providerCode)?error.providerCode:null;hour.failedPage=hour.pagesRead+1;hour.failedPageElapsedMs=pageStarted===null?0:Math.max(0,now()-pageStarted);}
 return hour;
}
export function assessLiveDraft(target,messages,source,now){
 const reasons=[],ids=new Set();for(const m of messages){if(ids.has(m.id)||!Number.isFinite(Date.parse(m.at))||Date.parse(m.at)>now+5000)throw Error('message_evidence_invalid');ids.add(m.id);}
 const actualInbound=messages.filter(m=>m.direction==='inbound'&&m.textAvailable&&!/^(Reacted |Liked a message|You liked )/.test(m.text));
 const inbound=actualInbound.sort((a,b)=>Date.parse(b.at)-Date.parse(a.at))[0];
 const outbound=messages.filter(m=>m.direction==='outbound');
 const month=at=>new Date(at+9*3600000).toISOString().slice(0,7);
 const exactCopyAlreadySent=outbound.some(m=>sha(m.text)===target.copySha256);
 const specifiedPdfAlreadySent=target.kind==='promised_pdf'&&(source.approvedPdfReceipts?.some(r=>r.status==='sent'&&r.materialKey==='student16')||outbound.some(m=>m.text.includes('drive.google.com/file/d/19ayfzqPC5qeWDimchS74iE3D-qgemO-v/')));
 const decemberOutgoing=target.kind==='monthly_december'?outbound.filter(m=>month(Date.parse(m.at))==='2026-12').length:0;
 const normalApiWindowOpen=Boolean(inbound&&now-Date.parse(inbound.at)>=0&&now-Date.parse(inbound.at)<86400000);
 if(messages.some(m=>m.direction==='unknown'||!m.textAvailable))reasons.push('non_text_or_unknown_message_requires_review');
 if(exactCopyAlreadySent||specifiedPdfAlreadySent)reasons.push('already_sent_do_not_repeat');
 if(decemberOutgoing&&!exactCopyAlreadySent)reasons.push('december_outbound_purpose_requires_review');
 if(!normalApiWindowOpen)reasons.push('normal_api_24h_window_closed_or_unverified');
 if(target.kind==='monthly_december'&&month(now)!=='2026-12')reasons.push('target_month_not_started_or_elapsed');
 if(target.kind==='visit_reply_template')reasons.push('requires_new_customer_message_and_human_scheduling');
 if(source.classifiedHolds?.length)reasons.push('source_hold');
 reasons.push('outbound_paused','preparation_locked','owner_cutover_not_authorized','history_review_not_granted','send_not_approved');
 return{sourceRow:target.sourceRow,kind:target.kind,observedMessages:messages.length,lastInboundAt:inbound?.at??null,lastOutboundAt:outbound.sort((a,b)=>Date.parse(b.at)-Date.parse(a.at))[0]?.at??null,normalApiWindowOpen,exactCopyAlreadySent,specifiedPdfAlreadySent,decemberOutgoing,reasons,maySend:false};
}
export function encryptAuditReport(report,publicKey,requestId){
 const key=randomBytes(32),iv=randomBytes(12),plain=Buffer.from(JSON.stringify(report)),aad=Buffer.from('soykufu-pre-send-audit:'+requestId),c=createCipheriv('aes-256-gcm',key,iv);c.setAAD(aad);
 const bytes=Buffer.concat([c.update(plain),c.final()]);return{requestId,algorithm:'RSA-OAEP-SHA256+AES-256-GCM',wrappedKey:publicEncrypt({key:publicKey,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},key).toString('base64'),iv:iv.toString('base64'),tag:c.getAuthTag().toString('base64'),aad:aad.toString('base64'),plaintextSha256:sha(plain),ciphertext:bytes.toString('base64')};
}
async function main(e=process.env){
 const request=JSON.parse(await readFile(new URL(e.PRE_SEND_QUOTA==='1'?'./pre-send-quota-fix-request.json':e.PRE_SEND_REFRESH==='1'?'./pre-send-live-refresh-request.json':'./pre-send-audit-request.json',import.meta.url),'utf8'));if(!['apply','audit'].includes(request.phase))return{ok:true,state:'live_audit_waiting_for_exact_candidate',messagesSent:0};
 if(e.GITHUB_ACTIONS!=='true'||e.GITHUB_REPOSITORY!=='soykufu/ig-harness-oss'||e.GITHUB_REF!=='refs/heads/main'||!e.CLOUDFLARE_API_TOKEN||!e.IG_HARNESS_API_KEY)throw Error('official_runner_required');
 const allTargets=JSON.parse(await readFile(new URL('../apps/worker/src/lib/pre-send-audit-targets.json',import.meta.url),'utf8')).targets;
 const targets=Array.isArray(request.sourceRows)?allTargets.filter(t=>request.sourceRows.includes(t.sourceRow)):allTargets;
 if(!targets.length&&!request.auditOnlyQuota||request.sourceRows&&(new Set(request.sourceRows).size!==request.sourceRows.length||targets.length!==request.sourceRows.length))throw Error('target_scope_unverified');
 const encryption=JSON.parse(await readFile(new URL('./pre-send-audit-output-key.json',import.meta.url),'utf8'));
 const cf=async(path,sql)=>{const r=await fetch('https://api.cloudflare.com/client/v4'+path,{method:sql?'POST':'GET',headers:{Authorization:'Bearer '+e.CLOUDFLARE_API_TOKEN,...(sql?{'Content-Type':'application/json'}:{})},...(sql?{body:JSON.stringify({sql})}:{}),redirect:'error',signal:AbortSignal.timeout(20000)});const b=await r.json();if(!r.ok||b.success!==true)throw Error('provider_read_failed');return b.result;};
 const query=async sql=>{if(!/^SELECT\b/.test(sql)||sql.includes(';'))throw Error('read_only');return(await cf(`/accounts/${A}/d1/database/${D}/query`,sql))[0].results;};
 const snapshot=async()=>{const runtime=await readStoppedRuntimeSnapshot({read:path=>{if(!isStoppedRuntimeReadPath(path))throw Error('runtime_path');return cf(path);}});if(!runtime.deploymentStable||!runtime.deployedBindingsVerified||!runtime.preparationLockVerified||!runtime.extraFlagsVerified)throw Error('runtime_unverified');const state=(await query("SELECT (SELECT value FROM integration_settings WHERE key='outbound_paused') AS paused,(SELECT COUNT(*) FROM ig_accounts) AS accounts,(SELECT COUNT(*) FROM followers) AS followers,(SELECT COUNT(*) FROM recruitment_legacy_staging) AS staged,(SELECT SUM(may_send) FROM recruitment_legacy_staging) AS grants"))[0];if(state?.paused!=='1'||state.accounts!==1||state.followers!==0||state.staged!==426||state.grants!==0)throw Error('stopped_state_unverified');return{runtime:runtime.deploymentFingerprint,state,credentialSha:sha(JSON.stringify(await query('SELECT * FROM ig_accounts ORDER BY id'))),stagingSha:sha(JSON.stringify(await query('SELECT crm_id,payload_sha256,may_send FROM recruitment_legacy_staging ORDER BY source_row'))),ownership:await query('SELECT owner,reconciled_at_ms FROM recruitment_outbound_control')};};
 const before=await snapshot(),startedAt=Date.now();
 const readHealth=async()=>{const rows=await query("SELECT key,value FROM integration_settings WHERE key IN ('health:graph_backoff_until:25778413-9bf0-4009-ab16-1922a77f8870','health:token_valid:25778413-9bf0-4009-ab16-1922a77f8870','health:graph_usage:25778413-9bf0-4009-ab16-1922a77f8870')");let invalid=false,backoff=false,exhausted=false;for(const r of rows){if(r.key.includes('token_valid')){try{invalid=JSON.parse(r.value).ok===false;}catch{invalid=true;}}if(r.key.includes('backoff_until'))backoff=Number(r.value)>Date.now();if(r.key.includes('graph_usage')){const walk=x=>{if(!x||typeof x!=='object')return;for(const[k,v]of Object.entries(x)){if(['call_count','total_cputime','total_time'].includes(k)&&typeof v==='number'&&v>=100)exhausted=true;else if(v&&typeof v==='object')walk(v);}};try{walk(JSON.parse(r.value));}catch{exhausted=true;}}}return{tokenKnownInvalid:invalid,providerBackoffActive:backoff,providerUsageExhausted:exhausted,available:!invalid&&!backoff&&!exhausted};};
 const initialHealth=await readHealth();
 const app=async path=>{const r=await fetch(ORIGIN+path,{headers:{Authorization:'Bearer '+e.IG_HARNESS_API_KEY},redirect:'error',signal:AbortSignal.timeout(60000)});const b=await r.json();if(!r.ok||b.success!==true){const error=Error('live_read_held');error.auditReason=['provider_error','transport','evidence_unverified','read_held'].includes(b.reason)?b.reason:'unclassified';error.providerCode=Number.isSafeInteger(b.providerCode)?b.providerCode:null;error.httpStatus=r.status;throw error;}return b.data;};
 const sources=await query('SELECT source_row,payload_json,payload_sha256 FROM recruitment_legacy_staging ORDER BY source_row');
 if(sources.length!==426||sources.some(s=>sha(s.payload_json)!==s.payload_sha256))throw Error('source_integrity_unverified');
 const observations=[],held=[];let halted=!initialHealth.available;
 for(const target of targets){
  if(halted){held.push({sourceRow:target.sourceRow,reason:'audit_halted_after_provider_failure'});continue;}
  try{
   const source=sources.find(s=>s.source_row===target.sourceRow);if(source?.payload_sha256!==target.payloadSha256)throw Error('source_changed');
   const messages=[],seen=new Set();let after=null,conversationId=null,firstAt=null,lastAt=null;
   for(let page=0;page<20;page++){
    const b=await app('/api/recruitment/pre-send-review/'+target.sourceRow+(after?'?after='+encodeURIComponent(after):''));
    if(b.sourceRow!==target.sourceRow||b.maySend!==false||conversationId&&conversationId!==b.conversationId)throw Error('identity_changed');conversationId=b.conversationId;firstAt??=b.observedAt;lastAt=b.observedAt;
    for(const m of b.messages){if(seen.has(m.id))throw Error('duplicate_message');seen.add(m.id);messages.push(m);}
    after=b.nextCursor;if(b.complete){after=null;break;}if(!after)throw Error('incomplete_cursor');
   }
   if(after)throw Error('pagination_incomplete');
   observations.push({...assessLiveDraft(target,messages,JSON.parse(source.payload_json),Date.now()),firstObservedAt:firstAt,lastObservedAt:lastAt,messages});
  }catch{held.push({sourceRow:target.sourceRow,reason:'live_read_or_identity_held'});halted=!(await readHealth()).available;}
 }
 const hourAsOf=Date.now();
 const hour=halted?{asOf:new Date(hourAsOf).toISOString(),complete:false,coverageComplete:false,conversations:0,pagesRead:0,transportOnlyRereads:0,outboundCount:0}:await collectHourAudit(hourAsOf,{read:app,healthy:async()=>(await readHealth()).available,allow:request.transportReobserve===1});
 const after=await snapshot();if(JSON.stringify(before)!==JSON.stringify(after))throw Error('baseline_changed');
 const finalHealth=await readHealth();
 const report={requestId:encryption.requestId,startedAt:new Date(startedAt).toISOString(),finishedAt:new Date().toISOString(),atomicSnapshot:false,targets:targets.length,observations,held,hour,initialHealth,finalHealth,paused:true,preparationLocked:true,sourceAndCredentialsUnchanged:true,ownership:before.ownership,messagesSent:0,maySend:false};
 const encrypted=encryptAuditReport(report,encryption.publicKey,encryption.requestId),{ciphertext,...metadata}=encrypted;
 console.log('ENCRYPTED_AUDIT_METADATA '+JSON.stringify(metadata));const chunks=ciphertext.match(/.{1,3000}/g)??[];chunks.forEach((value,i)=>console.log('ENCRYPTED_AUDIT_CHUNK '+i+'/'+chunks.length+' '+value));
 return{ok:held.length===0&&hour.complete&&hour.coverageComplete&&finalHealth.available,state:'live_pre_send_audited_stopped',targets:targets.length,conversationsChecked:observations.length,heldTargets:held.length,normalApi24hOpen:observations.filter(x=>x.normalApiWindowOpen).length,exactCopyAlreadySent:observations.filter(x=>x.exactCopyAlreadySent).length,pdfAlreadySent:observations.filter(x=>x.specifiedPdfAlreadySent).length,decemberOutgoingReview:observations.filter(x=>x.decemberOutgoing>0).length,hour,startedAt:report.startedAt,finishedAt:report.finishedAt,providerHealth:finalHealth,privateReportEncrypted:true,credentialsUnchanged:true,stagingUnchanged:true,paused:true,preparationLocked:true,messagesSent:0,pauseReleased:false,ownerTransferred:false};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{const r=await main();console.log(JSON.stringify(r));if(!r.ok)process.exitCode=1;}catch{console.log(JSON.stringify({ok:false,state:'live_pre_send_audit_held',messagesSent:0,pauseReleased:false}));process.exitCode=1;}}


