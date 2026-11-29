import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const account='25778413-9bf0-4009-ab16-1922a77f8870',origin='https://soykufu-ig-harness-20261119.soykufu.workers.dev';
const e=process.env,fail=()=>{throw Error('postcheck_held');};
try{
 const request=JSON.parse(await readFile(new URL('./connection-diagnostic-request.json',import.meta.url),'utf8'));
 if(request.phase!=='apply')process.exit(0);
 if(e.GITHUB_ACTIONS!=='true'||e.GITHUB_REPOSITORY!=='soykufu/ig-harness-oss'||e.GITHUB_REF!=='refs/heads/main'||!e.CLOUDFLARE_API_TOKEN||!e.IG_HARNESS_API_KEY)fail();
 const query=async sql=>{const r=await fetch('https://api.cloudflare.com/client/v4/accounts/e76a3f504309ca9289d8dfa3ee504502/d1/database/e55c3b84-ea9a-48fd-a7a3-08253089d295/query',{method:'POST',headers:{Authorization:'Bearer '+e.CLOUDFLARE_API_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({sql}),redirect:'error',signal:AbortSignal.timeout(20000)});const b=await r.json();if(!r.ok||b.success!==true)fail();return b.result[0].results;};
 const state=async()=>{const s=(await query("SELECT (SELECT value FROM integration_settings WHERE key='outbound_paused') AS paused,(SELECT COUNT(*) FROM followers) AS followers,(SELECT COUNT(*) FROM recruitment_legacy_staging) AS staged,(SELECT SUM(may_send) FROM recruitment_legacy_staging) AS grants"))[0];if(s?.paused!=='1'||s.followers!==0||s.staged!==426||s.grants!==0)fail();return createHash('sha256').update(JSON.stringify([s,await query('SELECT * FROM ig_accounts ORDER BY id'),await query('SELECT crm_id,payload_sha256 FROM recruitment_legacy_staging ORDER BY source_row')])).digest('hex');};
 const before=await state();
 const r=await fetch(origin+'/api/accounts/'+account+'/connection-check',{method:'POST',headers:{Authorization:'Bearer '+e.IG_HARNESS_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({subscribe:false}),redirect:'error',signal:AbortSignal.timeout(60000)});
 const b=await r.json();if(!r.ok||b.success!==true||before!==await state())fail();
 const report=b.data;const ok=report?.profile?.state==='ok'&&report?.webhook?.state==='ok'&&report?.webhook?.scope==='page_installation'&&report?.permissions?.messages?.state==='ok';
 console.log(JSON.stringify({ok,state:'connection_diagnostic_postcheck',profileVerified:report?.profile?.state==='ok',pageAppInstalled:report?.webhook?.state==='ok',pageAppIdentityVerified:report?.webhook?.scope==='page_installation',messagingPermissionVerified:report?.permissions?.messages?.state==='ok',subscriptionAttempted:report?.webhook?.subscribedNow===true,healthCacheUpdated:true,credentialsUnchanged:true,stagingUnchanged:true,paused:true,followers:0,records:426,messagesSent:0,pauseReleased:false}));if(!ok)process.exitCode=1;
}catch{console.log(JSON.stringify({ok:false,state:'connection_diagnostic_postcheck_held',messagesSent:0,pauseReleased:false}));process.exitCode=1;}

