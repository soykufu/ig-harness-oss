import {Hono} from 'hono';
import type {Env} from '../index.js';
import {getIgAccountById} from '@ig-harness/db';
import {getAccountClient} from '../lib/accounts.js';
import {requireRole} from '../middleware/role-guard.js';
import {sha256} from '../lib/security.js';
import targets from '../lib/pre-send-audit-targets.json';
import {InstagramApiError,InstagramTransportError} from '@ig-harness/ig-sdk';
const ACCOUNT='25778413-9bf0-4009-ab16-1922a77f8870';
export const preSendAudit=new Hono<Env>();
preSendAudit.get('/api/recruitment/pre-send-hour-audit',requireRole('owner'),async c=>{
 c.header('Cache-Control','no-store');
 const asOf=Number(c.req.query('asOf')),after=c.req.query('after');
 if(!Number.isSafeInteger(asOf)||asOf>Date.now()+5000||asOf<Date.now()-600000||after!==undefined&&(!after||after.length>4096))return c.json({success:false,error:'invalid interval'},400);
 try{
  const stopped=async()=>c.env.OUTBOUND_PREPARATION_LOCK==='1'&&(await c.env.DB.prepare("SELECT value FROM integration_settings WHERE key='outbound_paused'").first<{value:string}>())?.value==='1';
  if(!await stopped())return c.json({success:false,error:'stopped audit requires both locks'},409);
  const account=await getIgAccountById(c.env.DB,ACCOUNT);
  if(!account||account.ig_user_id!=='17841402028638204'||account.page_id!=='1632563283635095'||account.connection_type!=='facebook_login')return c.json({success:false,error:'fixed account unavailable'},409);
  const client=await getAccountClient(c.env,c.env.DB,account,{forHealthProbe:true,skipTokenRefresh:true,noReadRetry:true});
  const data=await client.readRecentOutboundAudit(asOf,after);
  if(!await stopped())return c.json({success:false,error:'stopped state changed'},409);
  return c.json({success:true,data:{...data,maySend:false}});
 }catch(error){const reason=error instanceof InstagramApiError?'provider_error':error instanceof InstagramTransportError?'transport':['Recent conversation listing is unverified','Recent message listing is unverified','Conversation time is unverified','Recent message time is unverified','Recent conversation pagination is unverified'].includes(error instanceof Error?error.message:'')?'evidence_unverified':'read_held';return c.json({success:false,error:'hour audit held; no retry or send performed',reason,...(error instanceof InstagramApiError?{providerCode:error.code??null}:{})},503);}
});
// A stopped, owner-only observation of the reviewed candidates. No credential
// rotation, follower creation, receipt, claim, subscription or sending path.
preSendAudit.get('/api/recruitment/pre-send-review/:sourceRow',requireRole('owner'),async c=>{
 c.header('Cache-Control','no-store');c.header('Referrer-Policy','no-referrer');
 const row=Number(c.req.param('sourceRow')),target=targets.targets.find(t=>t.sourceRow===row);
 const after=c.req.query('after');
 if(!target||(after!==undefined&&(!after||after.length>4096)))return c.json({success:false,error:'invalid audit target'},400);
 try{
  const stopped=async()=>c.env.OUTBOUND_PREPARATION_LOCK==='1'&&(await c.env.DB.prepare("SELECT value FROM integration_settings WHERE key='outbound_paused'").first<{value:string}>())?.value==='1';
  if(!await stopped())return c.json({success:false,error:'stopped audit requires both locks'},409);
  const account=await getIgAccountById(c.env.DB,ACCOUNT);
  if(!account||account.ig_user_id!=='17841402028638204'||account.page_id!=='1632563283635095'||account.connection_type!=='facebook_login')return c.json({success:false,error:'fixed account unavailable'},409);
  const source=await c.env.DB.prepare('SELECT payload_json,payload_sha256,may_send FROM recruitment_legacy_staging WHERE account_id=? AND source_row=?').bind(ACCOUNT,row).all<{payload_json:string;payload_sha256:string;may_send:number}>();
  if(source.results.length!==1)return c.json({success:false,error:'source unavailable'},409);
  const s=source.results[0]!;
  if(s.may_send!==0||s.payload_sha256!==target.payloadSha256||await sha256(s.payload_json)!==target.payloadSha256)return c.json({success:false,error:'reviewed source changed'},409);
  const data=JSON.parse(s.payload_json);
  if(!/^\d{5,32}$/.test(data.identity?.igsid??'')||data.sourceRow!==row||data.historyReviewGrant!==false||data.maySend!==false)return c.json({success:false,error:'reviewed source unavailable'},409);
  const client=await getAccountClient(c.env,c.env.DB,account,{forHealthProbe:true,skipTokenRefresh:true,noReadRetry:true});
  const observed=await client.readConversationAudit(data.identity.igsid,after);
  if(!await stopped())return c.json({success:false,error:'stopped state changed'},409);
  return c.json({success:true,data:{sourceRow:row,kind:target.kind,observedAt:new Date().toISOString(),...observed,maySend:false,messagesSent:0}});
 }catch{return c.json({success:false,error:'live audit held; no retry or send performed'},503);}
});

