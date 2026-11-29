import {createCipheriv,createDecipheriv,generateKeyPairSync,hkdfSync,randomBytes,privateDecrypt,publicEncrypt,createPublicKey,constants,createHash,createHmac} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {readStoppedRuntimeSnapshot,isStoppedRuntimeReadPath} from './stopped-runtime-snapshot.mjs';
const A='e76a3f504309ca9289d8dfa3ee504502',D='e55c3b84-ea9a-48fd-a7a3-08253089d295';
const ACCOUNT='25778413-9bf0-4009-ab16-1922a77f8870',APP='2224712165014101',PAGE='1632563283635095',IG='17841402028638204';
const ORIGIN='https://soykufu-ig-harness-20261119.soykufu.workers.dev';
const FINGERPRINT='9c074222c4824d2c7194ff1c042b7520993706389aa8bc8614529366dbec81ae';
const SCOPES=['business_management','instagram_basic','instagram_manage_messages','pages_manage_metadata','pages_read_engagement','pages_show_list'];
const sha=x=>createHash('sha256').update(x).digest('hex');
const fail=message=>{throw Error(message);};
const uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);
const keyName=(id,kind)=>'meta_reconnect:'+id+':'+kind;
const tokenFormat=x=>typeof x==='string'&&/^EAA[A-Za-z0-9_-]{30,8000}$/.test(x);
function wrappingKey(secret,salt){if(!/^[a-f0-9]{64}$/i.test(secret??''))fail('wrapping_key_missing');return Buffer.from(hkdfSync('sha256',Buffer.from(secret,'hex'),salt,Buffer.from('soykufu-meta-reconnect-v1'),32));}
export function prepareTransfer(secret,id,now=Date.now()){
 if(!uuid(id)||!Number.isSafeInteger(now))fail('request_invalid');
 const pair=generateKeyPairSync('rsa',{modulusLength:4096,publicExponent:65537});
 const jwk=pair.publicKey.export({format:'jwk'}),salt=randomBytes(32),iv=randomBytes(12),expiresAt=now+2*3600000;
 const cipher=createCipheriv('aes-256-gcm',wrappingKey(secret,salt),iv);cipher.setAAD(Buffer.from(id+':'+expiresAt));
 const pem=pair.privateKey.export({format:'pem',type:'pkcs8'});
 const ciphertext=Buffer.concat([cipher.update(pem),cipher.final()]);
 return{publicTransfer:{id,expiresAt,modulusHex:Buffer.from(jwk.n,'base64url').toString('hex'),exponentHex:Buffer.from(jwk.e,'base64url').toString('hex')},sealed:{id,expiresAt,salt:salt.toString('hex'),iv:iv.toString('hex'),tag:cipher.getAuthTag().toString('hex'),ciphertext:ciphertext.toString('hex')}};
}
export function openTransfer(sealed,payload,secret,now=Date.now()){
 if(!uuid(sealed?.id)||payload?.id!==sealed.id||!Number.isSafeInteger(sealed.expiresAt)||now>=sealed.expiresAt||sealed.expiresAt>now+2*3600000||!/^[a-f0-9]{1024}$/.test(payload?.ciphertext??''))fail('transfer_unverified');
 try{
  const decipher=createDecipheriv('aes-256-gcm',wrappingKey(secret,Buffer.from(sealed.salt,'hex')),Buffer.from(sealed.iv,'hex'));
  decipher.setAAD(Buffer.from(sealed.id+':'+sealed.expiresAt));decipher.setAuthTag(Buffer.from(sealed.tag,'hex'));
  const pem=Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext,'hex')),decipher.final()]);
  // Fixed-size RSA block with PKCS#1 v1.5 encryption padding. No decryption
  // oracle: all failures are generic, one fixed tenant/request, single claim.
  const block=privateDecrypt({key:pem,padding:constants.RSA_NO_PADDING},Buffer.from(payload.ciphertext,'hex'));
  const zero=block.indexOf(0,2);
  if(block.length!==512||block[0]!==0||block[1]!==2||zero<10)fail('transfer_unverified');
  const token=block.subarray(zero+1).toString('utf8');if(!tokenFormat(token))fail('transfer_unverified');
  return token;
 }catch{fail('transfer_unverified');}
}
export function reencryptTransfer(sealed,payload,secret,next,now=Date.now()){
 const token=openTransfer(sealed,payload,secret,now),p=next.publicTransfer;
 const publicKey=createPublicKey({format:'jwk',key:{kty:'RSA',n:Buffer.from(p.modulusHex,'hex').toString('base64url'),e:Buffer.from(p.exponentHex,'hex').toString('base64url')}});
 return{id:p.id,ciphertext:publicEncrypt({key:publicKey,padding:constants.RSA_PKCS1_PADDING},Buffer.from(token)).toString('hex')};
}
export function sealCandidate(value,secret,id,now=Date.now()){
 const salt=randomBytes(32),iv=randomBytes(12),expiresAt=now+2*3600000;
 const cipher=createCipheriv('aes-256-gcm',wrappingKey(secret,salt),iv);cipher.setAAD(Buffer.from(id+':candidate:'+expiresAt));
 const ciphertext=Buffer.concat([cipher.update(JSON.stringify(value)),cipher.final()]);
 return{id,expiresAt,salt:salt.toString('hex'),iv:iv.toString('hex'),tag:cipher.getAuthTag().toString('hex'),ciphertext:ciphertext.toString('hex')};
}
export function openCandidate(value,secret,id,now=Date.now()){
 try{if(!uuid(id)||value?.id!==id||!Number.isSafeInteger(value.expiresAt)||now>=value.expiresAt||value.expiresAt>now+7200000)fail('transfer_unverified');const d=createDecipheriv('aes-256-gcm',wrappingKey(secret,Buffer.from(value.salt,'hex')),Buffer.from(value.iv,'hex'));d.setAAD(Buffer.from(id+':candidate:'+value.expiresAt));d.setAuthTag(Buffer.from(value.tag,'hex'));const result=JSON.parse(Buffer.concat([d.update(Buffer.from(value.ciphertext,'hex')),d.final()]).toString('utf8'));if(!tokenFormat(result.token))fail('transfer_unverified');return result;}catch{fail('transfer_unverified');}
}
export function verifyDebug(data,now=Math.floor(Date.now()/1000),allowProviderZero=false){
 // Facebook Login adds its standard public_profile grant to the six explicit
 // requested permissions. It was shown in the user's approved login dialog.
 const explicit=(data?.scopes??[]).filter(s=>s!=='public_profile');
 const expirationVerified=Number.isSafeInteger(data?.expires_at)&&((allowProviderZero&&data.expires_at===0)||(data.expires_at>now+900&&data.expires_at<=now+61*86400));
 if(data?.is_valid!==true||data.app_id!==APP||data.type!=='USER'||typeof data.user_id!=='string'||!data.user_id||!expirationVerified||!Number.isSafeInteger(data.data_access_expires_at)||data.data_access_expires_at<=now+7*86400||!Array.isArray(data.scopes)||new Set(data.scopes).size!==data.scopes.length||JSON.stringify([...explicit].sort())!==JSON.stringify(SCOPES))fail('token_metadata_unverified');
 return true;
}
export function verifyReplacementMetadata(before,after,now=Math.floor(Date.now()/1000)){
 verifyDebug(before,now);verifyDebug(after,now,true);
 const granular=value=>{
  if(!Array.isArray(value))fail('candidate_unverified');const seen=new Set();
  return value.map(row=>{
   if(!row||![...SCOPES,'public_profile'].includes(row.scope)||seen.has(row.scope))fail('candidate_unverified');seen.add(row.scope);
   // Meta legitimately omits target_ids for non-asset-specific permissions.
   // Preserve that absence; never replace it with an inferred asset list.
   if(row.target_ids===undefined)return[row.scope,null];
   if(!Array.isArray(row.target_ids)||row.target_ids.some(x=>typeof x!=='string'||!/^\d+$/.test(x))||new Set(row.target_ids).size!==row.target_ids.length)fail('candidate_unverified');
   return[row.scope,[...row.target_ids].sort()];
  }).sort((a,b)=>a[0].localeCompare(b[0]));
 };
 // Facebook's own SDK deliberately does not interpret expires_at=0 as an
 // expired timestamp. Keep current validity plus the unchanged, finite data
 // access expiry; never claim permanent access from this marker.
 const lifetimeVerified=after.expires_at===0||(after.expires_at>before.expires_at&&after.expires_at>now+7*86400);
 if(before.user_id!==after.user_id||!lifetimeVerified||before.data_access_expires_at!==after.data_access_expires_at||JSON.stringify([...before.scopes].sort())!==JSON.stringify([...after.scopes].sort())||JSON.stringify(granular(before.granular_scopes))!==JSON.stringify(granular(after.granular_scopes)))fail('candidate_unverified');
 return true;
}
export function selectVerifiedPage(pages){
 if(!Array.isArray(pages?.data))fail('candidate_unverified');
 const matches=pages.data.filter(row=>row.id===PAGE);
 if(matches.length!==1||matches[0].instagram_business_account?.id!==IG||matches[0].instagram_business_account?.username!=='soykufu'||!tokenFormat(matches[0].access_token))fail('candidate_unverified');
 return matches[0].access_token;
}
export async function reconnectOnce(io){
 const result={ok:false,state:'meta_reconnect_held',phase:'preflight',claimAccepted:false,exchangeAttempted:false,credentialWriteAttempted:false,credentialWriteAccepted:false,messagesSent:0,pauseReleased:false,ownerTransferred:false};
 try{
  const before=await io.snapshot();const candidate=await io.inspect();
  if(candidate?.verified!==true)fail('token_metadata_unverified');
  if(JSON.stringify(before)!==JSON.stringify(await io.snapshot()))fail('baseline_changed');
  if(await io.claim()!==true)fail('request_consumed');result.claimAccepted=true;
  result.phase='exchange';result.exchangeAttempted=candidate.exchangeNeeded===true;
  const replacement=await io.replaceCandidate(candidate);
  result.phase='recheck';if(await io.verifyCandidate(replacement)!==true)fail('candidate_unverified');
  if(JSON.stringify(before)!==JSON.stringify(await io.snapshot()))fail('baseline_changed');
  result.phase='credential_write';result.credentialWriteAttempted=true;
  if(await io.update(replacement)!==true)fail('credential_write_unknown');result.credentialWriteAccepted=true;
  result.phase='postcheck';const evidence=await io.verify(before);
  if(evidence?.ok!==true)fail('postcheck_failed');await io.complete();
  return{...result,...evidence,ok:true,state:'meta_reconnected_stopped'};
 }catch(e){const reasons=['token_metadata_unverified','baseline_changed','request_consumed','candidate_unverified','credential_write_unknown','postcheck_failed','transfer_unverified','provider_failed','meta_failed','runtime_unverified'];return{...result,reason:reasons.includes(e?.message)?e.message:'precondition_failed'};}
}
async function boundedJson(response){
 if(!response.body)fail('provider_failed');const reader=response.body.getReader(),parts=[];let size=0;
 try{for(;;){const {value,done}=await reader.read();if(done)break;size+=value.byteLength;if(size>262144)fail('provider_failed');parts.push(value);}}finally{await reader.cancel();}
 const data=JSON.parse(Buffer.concat(parts).toString('utf8'));if(!response.ok||data.error){const error=Error('provider_failed');error.providerHttpStatus=response.status;error.providerCode=Number.isSafeInteger(data.error?.code)?data.error.code:null;error.providerSubcode=Number.isSafeInteger(data.error?.error_subcode)?data.error.error_subcode:null;throw error;}return data;
}
export async function main(e=process.env){
 if(e.GITHUB_ACTIONS!=='true'||e.GITHUB_REPOSITORY!=='soykufu/ig-harness-oss'||e.GITHUB_REF!=='refs/heads/main'||!['push','workflow_dispatch'].includes(e.GITHUB_EVENT_NAME)||!e.CLOUDFLARE_API_TOKEN||!e.IG_HARNESS_API_KEY||!e.IG_META_APP_SECRET)fail('official_runner_required');
 const request=JSON.parse(await readFile(new URL('./meta-reconnect-request.json',import.meta.url),'utf8'));
 if(!uuid(request.id)||!['prepare','apply','resume','audit','restore_webhook','subscription_audit'].includes(request.phase))fail('request_invalid');
 const cf=async(path,init={})=>{const body=await boundedJson(await fetch('https://api.cloudflare.com/client/v4'+path,{...init,headers:{Authorization:'Bearer '+e.CLOUDFLARE_API_TOKEN,...init.headers},redirect:'error',signal:AbortSignal.timeout(20000)}));if(body.success!==true)fail('provider_failed');return body.result;};
 const query=async(sql,params=[])=>{const r=await cf(`/accounts/${A}/d1/database/${D}/query`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sql,params})});if(r[0]?.success===false)fail('provider_failed');return r[0]?.results??[];};
 const readSetting=async kind=>(await query('SELECT value FROM integration_settings WHERE key=?',[keyName(request.id,kind)]))[0]?.value;
 const app=async(path,body)=>{const r=await boundedJson(await fetch(ORIGIN+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+e.IG_HARNESS_API_KEY,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),redirect:'error',signal:AbortSignal.timeout(25000)}));if(r.success!==true)fail('provider_failed');return r.data;};
 const snapshot=async()=>{
  const runtime=await readStoppedRuntimeSnapshot({read:path=>{if(!isStoppedRuntimeReadPath(path))fail('runtime_unverified');return cf(path);}});
  if(!runtime.deploymentStable||!runtime.preparationLockVerified||!runtime.extraFlagsVerified||!runtime.deployedBindingsVerified||runtime.deploymentFingerprint!==FINGERPRINT)fail('runtime_unverified');
  const row=(await query("SELECT (SELECT value FROM integration_settings WHERE key='outbound_paused') AS paused,(SELECT COUNT(*) FROM ig_accounts) AS accounts,(SELECT COUNT(*) FROM followers) AS followers,(SELECT COUNT(*) FROM recruitment_legacy_staging) AS staged,(SELECT SUM(may_send) FROM recruitment_legacy_staging) AS grants"))[0];
  if(row?.paused!=='1'||row.accounts!==1||row.followers!==0||row.staged!==426||row.grants!==0)fail('runtime_unverified');
  const credentials=await query('SELECT access_token FROM ig_accounts WHERE id=?',[ACCOUNT]);
  const rows=await query('SELECT id,ig_user_id,username,is_active,is_default,connection_type,page_id,app_secret,verify_token FROM ig_accounts');
  if(rows[0]?.id!==ACCOUNT||rows[0]?.ig_user_id!==IG||rows[0]?.page_id!==PAGE||rows[0]?.connection_type!=='facebook_login')fail('runtime_unverified');
  const payloads=await query('SELECT crm_id,payload_sha256,may_send FROM recruitment_legacy_staging ORDER BY source_row');
  return{runtime:runtime.deploymentFingerprint,state:row,accountSha:sha(JSON.stringify(rows)),stagingSha:sha(JSON.stringify(payloads)),credentialSha:sha(JSON.stringify(credentials))};
 };
 const initialSnapshot=await snapshot();
 if(request.phase==='prepare'){
  if(await readSetting('key')!==undefined||await readSetting('status')!==undefined)fail('request_exists');
  const prepared=prepareTransfer(e.IG_DATABASE_BACKUP_KEY,request.id);
  await query('INSERT INTO integration_settings(key,value) VALUES(?,?),(?,?)',[keyName(request.id,'key'),JSON.stringify(prepared.sealed),keyName(request.id,'status'),'prepared']);
  if(await readSetting('key')!==JSON.stringify(prepared.sealed)||await readSetting('status')!=='prepared')fail('provider_failed');
  let encryptedPayloadReady=false;
  if(request.sourceTransferId!==undefined){
   if(!uuid(request.sourceTransferId)||request.sourceTransferId===request.id)fail('request_invalid');
   const source=async kind=>(await query('SELECT value FROM integration_settings WHERE key=?',[keyName(request.sourceTransferId,kind)]))[0]?.value;
   if(await source('status')!=='attempted')fail('request_invalid');
   const payload=reencryptTransfer(JSON.parse(await source('key')??'null'),JSON.parse(await source('payload')??'null'),e.IG_DATABASE_BACKUP_KEY,prepared);
   await query('INSERT INTO integration_settings(key,value) VALUES(?,?)',[keyName(request.id,'payload'),JSON.stringify(payload)]);
   encryptedPayloadReady=await readSetting('payload')===JSON.stringify(payload);if(!encryptedPayloadReady)fail('provider_failed');
  }
  return{ok:true,state:'meta_transfer_prepared',...prepared.publicTransfer,privateKeyEncrypted:true,encryptedPayloadReady,messagesSent:0,pauseReleased:false,productionCredentialUpdated:false};
 }
 let original,metadata,pageToken,replacementDiagnostics,afterMetadata,cached;
 const graph=async(path,token,params={},post=false)=>{
  const url=new URL('https://graph.facebook.com/v25.0/'+path);
  const form=new URLSearchParams(params);form.set('appsecret_proof',createHmac('sha256',e.IG_META_APP_SECRET).update(token).digest('hex'));
  if(!post)url.search=form.toString();
  return boundedJson(await fetch(url,{method:post?'POST':'GET',headers:{Authorization:'Bearer '+token,...(post?{'Content-Type':'application/x-www-form-urlencoded'}:{})},...(post?{body:form.toString()}:{}),redirect:'error',signal:AbortSignal.timeout(20000)}));
 };
 const debug=async token=>(await graph('debug_token',APP+'|'+e.IG_META_APP_SECRET,{input_token:token})).data;
 if(['audit','restore_webhook','subscription_audit'].includes(request.phase)){
  if(await readSetting('status')!=='completed')fail('request_consumed');
  const saved=openCandidate(JSON.parse(await readSetting('candidate')??'null'),e.IG_DATABASE_BACKUP_KEY,request.id);
  const current=await debug(saved.token);verifyDebug(current,Math.floor(Date.now()/1000),true);
  if(current.user_id!==saved.metadata.user_id)fail('candidate_unverified');
  const pageToken=selectVerifiedPage(await graph('me/accounts',saved.token,{fields:'id,instagram_business_account{id,username},access_token',limit:'10'}));
  const required=['messages','messaging_postbacks','messaging_referrals'];
  const subscription=async()=>{
   const body=await graph(PAGE+'/subscribed_apps',pageToken);
   if(!Array.isArray(body.data))fail('provider_failed');
   const rows=body.data.filter(row=>row.id===APP);if(rows.length>1)fail('provider_failed');
   if(rows.length&&!Array.isArray(rows[0].subscribed_fields))return{appSubscribed:true,fields:[],missing:required,fieldsVerified:false};
   const fields=rows[0]?.subscribed_fields??[];
   if(!Array.isArray(fields)||fields.some(f=>typeof f!=='string'||!/^[a-z_]{1,64}$/.test(f)))fail('provider_failed');
   return{appSubscribed:rows.length===1,fields:[...fields].sort(),missing:required.filter(f=>!fields.includes(f)),fieldsVerified:true};
  };
  const subscribed=await subscription();
  if(request.phase==='subscription_audit'){
   const appSubscriptions=await graph(APP+'/subscriptions',APP+'|'+e.IG_META_APP_SECRET);
   if(!Array.isArray(appSubscriptions.data))fail('provider_failed');
   const instagram=appSubscriptions.data.filter(row=>row.object==='instagram');
   if(instagram.length>1)fail('provider_failed');
   const igFields=(instagram[0]?.fields??[]).map(f=>typeof f==='string'?f:f.name);
   if(igFields.some(f=>typeof f!=='string'||!/^[a-z_]{1,64}$/.test(f)))fail('provider_failed');
   const instagramAppSubscription={active:instagram[0]?.active===true,callbackMatches:instagram[0]?.callback_url===ORIGIN+'/webhook',fields:igFields.sort(),requiredMessagingFieldsPresent:['messages','messaging_postbacks','messaging_referral'].every(f=>igFields.includes(f))};
   const cached=await app('/api/accounts/'+ACCOUNT+'/connection');const status=await readSetting('subscription');
   const receiverQueue=(await query("SELECT COUNT(*) AS total,SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending,MAX(received_at) AS latestReceivedAt,SUM(CASE WHEN julianday(received_at)>=julianday('2026-11-29T14:24:36Z') THEN 1 ELSE 0 END) AS receivedSinceReconnect FROM webhook_events WHERE account_id=?",[ACCOUNT]))[0];
   if(JSON.stringify(await snapshot())!==JSON.stringify(initialSnapshot))fail('baseline_changed');
   return{ok:true,state:'meta_subscription_audited_stopped',appSubscribed:subscribed.appSubscribed,fieldsVerified:subscribed.fieldsVerified,subscribedFields:subscribed.fields,missingFields:subscribed.missing,instagramAppSubscription,receiverQueue,previousAttemptState:['writing','completed'].includes(status)?status:'none',cachedWebhookState:['ok','missing','error','skipped'].includes(cached?.webhook?.state)?cached.webhook.state:'unknown',cachedWebhookCode:Number(cached?.webhook?.message?.match(/code (\d+)/)?.[1])||null,messagesSent:0,pauseReleased:false};
  }
  if(request.phase==='restore_webhook'){
   if(!subscribed.fieldsVerified)fail('subscription_fields_unverified');
   let attempted=false;
   if(!subscribed.appSubscribed||subscribed.missing.length){
    if(!(await query("INSERT INTO integration_settings(key,value) VALUES(?,'writing') ON CONFLICT(key) DO NOTHING RETURNING key",[keyName(request.id,'subscription')])).length)fail('request_consumed');
    attempted=true;const result=await graph(PAGE+'/subscribed_apps',pageToken,{subscribed_fields:[...new Set([...subscribed.fields,...required])].join(',')},true);
    if(result.success!==true)fail('provider_failed');
   }
   const after=await subscription();if(!after.appSubscribed||after.missing.length)fail('postcheck_failed');
   if(attempted||await readSetting('subscription')==='writing')await query("UPDATE integration_settings SET value='completed' WHERE key=? AND value='writing'",[keyName(request.id,'subscription')]);
   const report=await app('/api/accounts/'+ACCOUNT+'/connection-check',{subscribe:false});
   const final=await snapshot();const {credentialSha:a,...x}=initialSnapshot,{credentialSha:b,...y}=final;
   if(a!==b||JSON.stringify(x)!==JSON.stringify(y))fail('baseline_changed');
   return{ok:true,state:'meta_webhook_restored_stopped',subscriptionAttempted:attempted,webhookVerified:report.webhook?.state==='ok',profileVerified:report.profile?.state==='ok',messagingPermissionVerified:report.permissions?.messages?.state==='ok',subscribedFields:after.fields,messagesSent:0,pauseReleased:false};
  }
  const cutoff=Date.parse('2026-11-27T04:18:55.719Z');
  const identities=await query("SELECT crm_id,source_row,json_extract(payload_json,'$.identity.igsid') AS igsid FROM recruitment_legacy_staging WHERE account_id=?",[ACCOUNT]);
  const ids=new Map(identities.filter(r=>typeof r.igsid==='string').map(r=>[r.igsid,r]));
  const seen=new Set(),conversations=[];let after;
  for(let page=0;page<20;page++){
   const body=await graph(PAGE+'/conversations',pageToken,{platform:'instagram',fields:'id,participants{id},updated_time',limit:'100',...(after?{after}:{})});
   if(!Array.isArray(body.data))fail('provider_failed');
   for(const row of body.data){if(typeof row.id!=='string'||seen.has(row.id)||!Number.isFinite(Date.parse(row.updated_time)))fail('provider_failed');seen.add(row.id);conversations.push(row);}
   if(!body.paging?.next){after=null;break;}after=body.paging?.cursors?.after;if(typeof after!=='string'||after.length>4096)fail('provider_failed');
  }
  if(after)fail('inbox_pagination_incomplete');
  const changed=conversations.filter(c=>Date.parse(c.updated_time)>cutoff),deltas=[],matched=new Set();
  let inbound=0,outbound=0,unknownDirection=0,latestAt=null;
  for(const conversation of changed){
   const peers=(conversation.participants?.data??[]).map(p=>p.id).filter(id=>ids.has(id));
   if(peers.length>1)fail('candidate_unverified');const source=peers.length===1?ids.get(peers[0]):null;if(source)matched.add(source.crm_id);
   const messages=[];let cursor;
   for(let page=0;page<20;page++){
    const body=await graph(encodeURIComponent(conversation.id)+'/messages',pageToken,{fields:'id,from{id},created_time,message',limit:'50',...(cursor?{after:cursor}:{})});
    if(!Array.isArray(body.data))fail('provider_failed');messages.push(...body.data);
    if(!body.paging?.next){cursor=null;break;}cursor=body.paging?.cursors?.after;if(typeof cursor!=='string'||cursor.length>4096)fail('provider_failed');
   }
   if(cursor)fail('inbox_pagination_incomplete');
   const observed=[];for(const message of messages){const at=Date.parse(message.created_time);if(!Number.isFinite(at))fail('provider_failed');if(at<=cutoff)continue;const official=[PAGE,IG].includes(message.from?.id),peer=typeof message.from?.id==='string'&&(conversation.participants?.data??[]).some(p=>p.id===message.from.id);const direction=official?'outbound':peer?'inbound':'unknown';if(official)outbound++;else if(peer)inbound++;else unknownDirection++;if(!latestAt||at>Date.parse(latestAt))latestAt=new Date(at).toISOString();observed.push({id:message.id,from:message.from?.id,at:new Date(at).toISOString(),direction,text:message.message??''});}
   deltas.push({conversationId:conversation.id,sourceRow:source?.source_row??null,crmId:source?.crm_id??null,updatedAt:conversation.updated_time,messages:observed});
  }
  const summary={observedAt:new Date().toISOString(),providerConversations:conversations.length,changedSinceArchive:changed.length,matchedLegacyRecords:matched.size,inboundSinceArchive:inbound,outboundSinceArchive:outbound,unknownDirectionMessages:unknownDirection,latestMessageAt:latestAt,sourceRows:deltas.filter(d=>d.sourceRow!==null).map(d=>d.sourceRow).sort((a,b)=>a-b),paginationComplete:true,atomicSnapshot:false,appSubscribed:subscribed.appSubscribed,missingWebhookFields:subscribed.missing};
  if(JSON.stringify(deltas).length>262144)fail('snapshot_too_large');
  const sealed=sealCandidate({token:saved.token,kind:'inbox_snapshot',summary,deltas},e.IG_DATABASE_BACKUP_KEY,request.id);
  if(await readSetting('inbox_snapshot')!==undefined)fail('snapshot_already_saved');
  await query('INSERT INTO integration_settings(key,value) VALUES(?,?)',[keyName(request.id,'inbox_snapshot'),JSON.stringify(sealed)]);
  if(JSON.stringify(initialSnapshot)!==JSON.stringify(await snapshot()))fail('baseline_changed');
  return{ok:true,state:'meta_inbox_audited_stopped',...summary,privateSnapshotEncrypted:true,messagesSent:0,pauseReleased:false,productionCredentialUpdated:false};
 }
 const outcome=await reconnectOnce({snapshot,
  inspect:async()=>{if(request.phase==='resume'){if(await readSetting('status')!=='candidate')fail('request_consumed');cached=openCandidate(JSON.parse(await readSetting('candidate')??'null'),e.IG_DATABASE_BACKUP_KEY,request.id);if(JSON.stringify(cached.baseline)!==JSON.stringify(initialSnapshot))fail('baseline_changed');metadata=cached.metadata;return{verified:true,exchangeNeeded:false};}if(await readSetting('status')!=='prepared')fail('request_consumed');const sealed=JSON.parse(await readSetting('key')??'null'),payload=JSON.parse(await readSetting('payload')??'null');original=openTransfer(sealed,payload,e.IG_DATABASE_BACKUP_KEY);metadata=await debug(original);verifyDebug(metadata);return{verified:true,exchangeNeeded:metadata.expires_at-Math.floor(Date.now()/1000)<=7*86400};},
  claim:async()=>request.phase==='resume'?await readSetting('status')==='candidate':Boolean((await query("UPDATE integration_settings SET value='attempted' WHERE key=? AND value='prepared' RETURNING key",[keyName(request.id,'status')])).length),
  replaceCandidate:async candidate=>{if(cached)return cached.token;let token=original;if(candidate.exchangeNeeded){const exchanged=await graph('oauth/access_token',APP+'|'+e.IG_META_APP_SECRET,{grant_type:'fb_exchange_token',client_id:APP,client_secret:e.IG_META_APP_SECRET,fb_exchange_token:original},true);if(!tokenFormat(exchanged.access_token))fail('candidate_unverified');token=exchanged.access_token;}const sealed=sealCandidate({token,metadata,baseline:initialSnapshot},e.IG_DATABASE_BACKUP_KEY,request.id);await query('INSERT INTO integration_settings(key,value) VALUES(?,?)',[keyName(request.id,'candidate'),JSON.stringify(sealed)]);await query("UPDATE integration_settings SET value='candidate' WHERE key=? AND value='attempted'",[keyName(request.id,'status')]);if(await readSetting('status')!=='candidate')fail('provider_failed');return token;},
  verifyCandidate:async token=>{const after=await debug(token);afterMetadata=after;replacementDiagnostics={sameSubject:metadata.user_id===after.user_id,lifetimeExtended:after.expires_at>metadata.expires_at,longerThan7Days:after.expires_at>Math.floor(Date.now()/1000)+7*86400,sameDataAccessExpiry:metadata.data_access_expires_at===after.data_access_expires_at,beforeGranularWithoutTargets:metadata.granular_scopes?.filter(r=>r.target_ids===undefined).length??null,afterGranularWithoutTargets:after.granular_scopes?.filter(r=>r.target_ids===undefined).length??null};verifyDebug(after,Math.floor(Date.now()/1000),true);if(metadata.expires_at-Math.floor(Date.now()/1000)<=7*86400)verifyReplacementMetadata(metadata,after);if(metadata.user_id!==after.user_id)fail('candidate_unverified');const pages=await graph('me/accounts',token,{fields:'id,instagram_business_account{id,username},access_token',limit:'10'});replacementDiagnostics.pageCount=pages.data?.length??null;replacementDiagnostics.targetPageMatches=pages.data?.filter(p=>p.id===PAGE).length??0;pageToken=selectVerifiedPage(pages);return true;},
  update:async()=>{if(!(await query("UPDATE integration_settings SET value='writing' WHERE key=? AND value='candidate' RETURNING key",[keyName(request.id,'status')])).length)fail('request_consumed');const response=await boundedJson(await fetch(ORIGIN+'/api/accounts/'+ACCOUNT,{method:'PATCH',headers:{Authorization:'Bearer '+e.IG_HARNESS_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({accessToken:pageToken,connectionType:'facebook_login'}),redirect:'error',signal:AbortSignal.timeout(25000)}));return response.success===true&&response.data?.id===ACCOUNT&&response.data?.igUserId===IG&&response.data?.pageId===PAGE;},
  verify:async before=>{const after=await snapshot();const {credentialSha:oldCredential,...oldState}=before,{credentialSha:newCredential,...newState}=after;if(JSON.stringify(oldState)!==JSON.stringify(newState)||oldCredential===newCredential)return{ok:false};const report=await app('/api/accounts/'+ACCOUNT+'/connection-check',{subscribe:false});const guard=await app('/api/delivery-guardrails?account_id='+ACCOUNT);if(report.profile?.state!=='ok'||guard?.paused!==true)return{ok:false};return{ok:true,paused:true,preparationLocked:true,profileVerified:true,messagingPermissionVerified:report.permissions?.messages?.state==='ok',webhookVerified:report.webhook?.state==='ok',commentsPermissionVerified:report.permissions?.comments?.state==='ok',records:426,followers:0};},
  complete:async()=>{await query("UPDATE integration_settings SET value='completed' WHERE key=? AND value='writing'",[keyName(request.id,'status')]);},
 });
 if(!outcome.ok&&metadata){
  const now=Math.floor(Date.now()/1000);
  outcome.tokenDiagnostics={valid:metadata.is_valid===true,appMatches:metadata.app_id===APP,type:metadata.type==='USER'?'USER':metadata.type==='PAGE'?'PAGE':'other',expiryKnown:Number.isSafeInteger(metadata.expires_at),expiryZero:metadata.expires_at===0,expiresWithin15Minutes:metadata.expires_at>0&&metadata.expires_at<=now+900,expiresBeyond61Days:metadata.expires_at>now+61*86400,dataAccessBeyond7Days:metadata.data_access_expires_at>now+7*86400,missingScopes:SCOPES.filter(s=>!metadata.scopes?.includes(s)),extraScopes:(metadata.scopes??[]).filter(s=>!SCOPES.includes(s)).map(s=>s==='public_profile'?s:'other')};
 }
 if(!outcome.ok&&replacementDiagnostics)outcome.replacementDiagnostics=replacementDiagnostics;
 if(!outcome.ok&&afterMetadata){const now=Math.floor(Date.now()/1000);outcome.afterTokenDiagnostics={valid:afterMetadata.is_valid===true,appMatches:afterMetadata.app_id===APP,type:afterMetadata.type==='USER'?'USER':afterMetadata.type==='PAGE'?'PAGE':'other',expiryZero:afterMetadata.expires_at===0,expiresWithin15Minutes:afterMetadata.expires_at>0&&afterMetadata.expires_at<=now+900,expiresBeyond61Days:afterMetadata.expires_at>now+61*86400,dataAccessBeyond7Days:afterMetadata.data_access_expires_at>now+7*86400,missingScopes:SCOPES.filter(s=>!afterMetadata.scopes?.includes(s)),extraScopes:(afterMetadata.scopes??[]).filter(s=>!SCOPES.includes(s)).map(s=>s==='public_profile'?s:'other')};}
 return outcome;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){let result;try{result=await main();}catch(error){result={ok:false,state:'meta_reconnect_held',reason:['subscription_fields_unverified','request_consumed','postcheck_failed','baseline_changed','provider_failed'].includes(error?.message)?error.message:'precondition_failed',credentialWriteAttempted:false,messagesSent:0,pauseReleased:false,...(Number.isSafeInteger(error?.providerHttpStatus)?{providerHttpStatus:error.providerHttpStatus,providerCode:error.providerCode,providerSubcode:error.providerSubcode}:{})};}console.log(JSON.stringify(result));if(!result.ok)process.exitCode=1;}

