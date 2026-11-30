import {createHash} from 'node:crypto';
import {readFile,writeFile,mkdtemp,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {readStoppedInstallationSnapshot} from './stopped-installation-snapshot.mjs';
import {readStoppedRuntimeSnapshot,isStoppedRuntimeReadPath} from './stopped-runtime-snapshot.mjs';
import {summarizeWorkerBundle} from './stopped-backup-preflight.mjs';
import {buildEnvironment} from './stopped-deployment-candidate.mjs';
const CANDIDATE_BASELINE_FINGERPRINT='3bbd716a76b8b12db57b14ff75dee76fade6420cb485223db452cefd95b45c52';
import {backendEntry} from './stopped-receiving-backend-once.mjs';
const RECEIVING_INDEX_SHA256='755117137478407a262a345e360e6dc1fd234032b033e0c24555458d8cdfa0f5';

const A='e76a3f504309ca9289d8dfa3ee504502',D='e55c3b84-ea9a-48fd-a7a3-08253089d295';
const NAME='soykufu-ig-harness-20261119',W=`/accounts/${A}/workers/scripts/${NAME}`;
const ACCOUNT='25778413-9bf0-4009-ab16-1922a77f8870',BATCH='soykufu-legacy-20261129-b9c7d3123fc0';
const ORIGIN=`https://${NAME}.soykufu.workers.dev`;
const EXPECTED_ROWS='81c5bf477dc18657e4eeea014379a6d505f345d27000668bcadc32bb3c101acb';
const hash=x=>createHash('sha256').update(x).digest('hex');
const fail=reason=>{throw Error(reason);};

/** One code-only request; no retry, config write, credential write, DB write,
 * queue processing, account adoption or outbound operation is available here.
 */
export async function deployLegacyBridgeOnce({phase,expectedHash,snapshot,build,backup,replace,verify}){
 const result={ok:false,state:'legacy_bridge_held',phase:'snapshot',replacementAttempted:false,replacementAccepted:false,messagesSent:0,dbChanges:0,configChanges:0};
 try{
  if(!['candidate','apply'].includes(phase))fail('invalid_phase');
  const before=await snapshot(true);result.phase='build';const candidate=await build(before);
  if(!/^[a-f0-9]{64}$/.test(candidate.sha256))fail('invalid_candidate');
  if(phase==='candidate')return{...result,ok:true,state:'legacy_bridge_candidate',candidateSha256:candidate.sha256,fullPayloadVerified:true};
  if(candidate.sha256!==expectedHash)fail('candidate_changed');
  result.phase='backup';await backup(before);
  if(JSON.stringify(before)!==JSON.stringify(await snapshot(true)))fail('baseline_changed');
  result.phase='replace';result.replacementAttempted=true;
  if(await replace(candidate)!==true)fail('replacement_unknown');
  result.replacementAccepted=true;
  result.phase='postcheck';const evidence=await verify(before,candidate);
  if(evidence?.ok!==true)fail('verification_failed');
  return{...result,ok:true,state:'legacy_bridge_deployed_stopped',candidateSha256:candidate.sha256,...evidence};
 }catch(e){return{...result,reason:['invalid_phase','invalid_candidate','candidate_changed','baseline_changed','replacement_unknown','verification_failed','payload_changed','baseline','bundle_failed','bundle_format','build_failed','provider_failed','worker_failed','backup_failed'].includes(e?.message)?e.message:'precondition_failed'};}
}

async function main(){
 const e=process.env;
 if(e.GITHUB_REPOSITORY!=='soykufu/ig-harness-oss'||e.GITHUB_REF!=='refs/heads/main'||!['workflow_dispatch','push'].includes(e.GITHUB_EVENT_NAME)||!e.CLOUDFLARE_API_TOKEN||!e.IG_HARNESS_API_KEY)fail('official_runner_required');
 const recordedRequest=JSON.parse(await readFile(new URL('./pre-send-quota-fix-request.json',import.meta.url),'utf8'));
 const phase=e.GITHUB_EVENT_NAME==='workflow_dispatch'?e.LEGACY_BRIDGE_PHASE:recordedRequest.phase;
 const expectedHash=e.GITHUB_EVENT_NAME==='workflow_dispatch'?e.LEGACY_BRIDGE_EXPECTED_SHA256:recordedRequest.candidate_sha256;
 const request=(path,init={})=>fetch('https://api.cloudflare.com/client/v4'+path,{...init,redirect:'error',headers:{Authorization:'Bearer '+e.CLOUDFLARE_API_TOKEN,...init.headers},signal:AbortSignal.timeout(30000)});
 const parse=async response=>{const b=await response.json();if(!response.ok||b.success!==true)fail('provider_failed');return b.result;};
 const read=async path=>{if(!isStoppedRuntimeReadPath(path)&&path!==W+'/settings')fail('read_path');return parse(await request(path));};
 const query=async sql=>{if(!/^\s*(SELECT|PRAGMA)\b/i.test(sql)||sql.includes(';'))fail('read_only');return(await parse(await request(`/accounts/${A}/d1/database/${D}/query`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sql})})))[0].results;};
 const readPayloads=async()=>{
  const rows=await query(`SELECT crm_id,payload_sha256,payload_json,may_send FROM recruitment_legacy_staging WHERE batch_id='${BATCH}' AND account_id='${ACCOUNT}' ORDER BY source_row`);
  if(rows.length!==426||rows.some(r=>r.may_send!==0||hash(r.payload_json)!==r.payload_sha256)||hash(rows.map(r=>r.crm_id+':'+r.payload_sha256).join('\n'))!==EXPECTED_ROWS)fail('payload_changed');
  const data=rows.map(r=>JSON.parse(r.payload_json));
  if(data.filter(r=>r.identity).length!==401||data.filter(r=>r.classifiedHolds.length).length!==44||data.filter(r=>r.approvedPdfReceipts.length).length!==290||data.some(r=>r.historyReviewGrant!==false||r.maySend!==false))fail('payload_changed');
  return{rowsSha256:EXPECTED_ROWS,records:426,fullPayloadVerified:true};
 };
 const readBundle=async()=>{
  const response=await request(W+'/content/v2');if(!response.ok)fail('bundle_failed');
  const bytes=Buffer.from(await response.arrayBuffer()),type=response.headers.get('content-type'),entrypoint=response.headers.get('cf-entrypoint');
  const summary=await summarizeWorkerBundle(bytes,type,entrypoint);
  if(!/^multipart\/form-data\b/.test(type??''))fail('bundle_format');
  const form=await new Response(bytes,{headers:{'Content-Type':type}}).formData();
  return{bytes,type,entrypoint,summary,form};
 };
 const guardSha=hash(await readFile(new URL('./recovery-bucket-guard.mjs',import.meta.url)));
 const expectedModules=index=>[{name:'index.js',type:'application/javascript+module',sha256:index},{name:'backend-entry.js',type:'application/javascript+module',sha256:hash(backendEntry)},{name:'recovery-bucket-guard.mjs',type:'application/javascript+module',sha256:guardSha}].sort((a,b)=>a.name.localeCompare(b.name,'en'));
 let original;
 const snapshot=async baseline=>{
  const runtime=await readStoppedRuntimeSnapshot({read}),installation=await readStoppedInstallationSnapshot({repoDir:process.cwd(),registeredAccount:true,query});
  if(!runtime.deploymentStable||!runtime.deployedBindingsVerified||!runtime.preparationLockVerified||!runtime.extraFlagsVerified||!runtime.r2DirectPublicAccessDisabled||!installation.schemaReady||!installation.registeredAccountVerified)fail('baseline');
  if(baseline&&runtime.deploymentFingerprint!==CANDIDATE_BASELINE_FINGERPRINT)fail('baseline');
  const bundle=await readBundle();
  if(baseline&&(bundle.entrypoint!=='backend-entry.js'||JSON.stringify(bundle.summary.modules)!==JSON.stringify(expectedModules(RECEIVING_INDEX_SHA256))))fail('baseline');
  if(baseline)original=bundle;
  const settings=await read(W+'/settings');
  return{deploymentFingerprint:runtime.deploymentFingerprint,settings,credentialSha256:hash(JSON.stringify(await query('SELECT * FROM ig_accounts ORDER BY id'))),payload:await readPayloads(),modules:bundle.summary.modules,entrypoint:bundle.entrypoint};
 };
 const build=async before=>{
  const dir=await mkdtemp(join(tmpdir(),'legacy-bridge-'));
  const cfg={name:NAME,main:resolve('apps/worker/src/index.ts'),compatibility_date:before.settings.compatibility_date,compatibility_flags:before.settings.compatibility_flags??[]};
  await writeFile(join(dir,'wrangler.json'),JSON.stringify(cfg));
  const built=spawnSync('pnpm',['exec','wrangler','deploy','--dry-run','--outdir',join(dir,'out'),'--config',join(dir,'wrangler.json')],{cwd:resolve('apps/worker'),env:buildEnvironment(e),encoding:'utf8',timeout:180000,maxBuffer:16*1024*1024});
  if(built.error||built.status!==0)fail('build_failed');
  const code=await readFile(join(dir,'out/index.js'));
  return{sha256:hash(code),code};
 };
 const worker=async path=>{const response=await fetch(ORIGIN+path,{redirect:'error',headers:{Authorization:'Bearer '+e.IG_HARNESS_API_KEY},signal:AbortSignal.timeout(20000)});if(!response.ok)fail('worker_failed');return response.json();};
 return deployLegacyBridgeOnce({phase,expectedHash,snapshot,build,
  backup:async before=>{
   const dir=join(e.RUNNER_TEMP,'legacy-bridge-backup');await mkdir(dir,{recursive:true});
   await writeFile(join(dir,'worker.multipart'),original.bytes,{flag:'wx',mode:0o600});
   await writeFile(join(dir,'receipt.json'),JSON.stringify({contentType:original.type,entrypoint:original.entrypoint,bundleSha256:hash(original.bytes),deploymentFingerprint:before.deploymentFingerprint,modules:before.modules}),{flag:'wx',mode:0o600});
   if(!Buffer.from(await readFile(join(dir,'worker.multipart'))).equals(original.bytes))fail('backup_failed');
  },
  replace:async candidate=>{
   const form=new FormData();form.set('metadata',new Blob([JSON.stringify({main_module:'backend-entry.js'})],{type:'application/json'}));
   for(const [name,file]of original.form){if(typeof file==='string')fail('bundle_format');form.set(name,new Blob([name==='index.js'?candidate.code:await file.arrayBuffer()],{type:file.type}),name);}
   const response=await request(W+'/content',{method:'PUT',body:form});await parse(response);return true;
  },
  verify:async(before,candidate)=>{
   const after=await snapshot(false);
   if(after.credentialSha256!==before.credentialSha256)return{ok:false};
   if(JSON.stringify(after.settings)!==JSON.stringify(before.settings)||JSON.stringify(after.payload)!==JSON.stringify(before.payload)||after.entrypoint!=='backend-entry.js'||JSON.stringify(after.modules)!==JSON.stringify(expectedModules(candidate.sha256)))return{ok:false};
   const guard=await worker('/api/delivery-guardrails?account_id='+ACCOUNT);if(guard.data?.paused!==true)return{ok:false};
   const records=await query(`SELECT payload_json FROM recruitment_legacy_staging WHERE batch_id='${BATCH}' AND account_id='${ACCOUNT}' AND json_array_length(json_extract(payload_json,'$.approvedPdfReceipts'))>0 LIMIT 1`);
   const igsid=JSON.parse(records[0].payload_json).identity.igsid;
   const decision=await worker('/api/recruitment/legacy-decision?account_id='+ACCOUNT+'&kind=material&igsid='+igsid);
   if(decision.data?.maySend!==false||decision.data?.recommendation!=='already_done')return{ok:false};
   return{ok:true,paused:true,preparationLocked:true,records:426,fullPayloadVerified:true,legacyDecisionVerified:true,deploymentFingerprint:after.deploymentFingerprint};
  }});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){let result;try{result=await main();}catch{result={ok:false,state:'legacy_bridge_held',reason:'precondition_failed',replacementAttempted:false};}console.log(JSON.stringify(result));if(!result.ok)process.exitCode=1;}


