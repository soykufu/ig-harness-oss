import {afterEach,expect,it,vi} from 'vitest';
import {Hono} from 'hono';
import {createHash} from 'node:crypto';
import {testDatabase} from '../../test-utils/d1.js';
import {preSendAudit} from '../pre-send-audit.js';
import {InstagramClient} from '@ig-harness/ig-sdk';
vi.mock('../../lib/pre-send-audit-targets.json',async()=>{
 const {createHash}=await import('node:crypto');
 const body='{"identity":{"igsid":"12345"},"sourceRow":354,"historyReviewGrant":false,"maySend":false}';
 return{default:{targets:[{sourceRow:354,kind:'promised_pdf',payloadSha256:createHash('sha256').update(body).digest('hex')}]}};
});
const close:(()=>void)[]=[];afterEach(()=>{while(close.length)close.pop()!();vi.unstubAllGlobals();});
const conversation=(patch:Record<string,unknown>={})=>({id:'t_1',participants:{data:[{id:'17841402028638204'},{id:'12345'}]},updated_time:'2026-11-30T00:00:00Z',messages:{data:[{id:'m1',from:{id:'12345'},created_time:'2026-11-30T00:00:00Z',message:'private customer reply'}]},...patch});
async function fixture(){
 const {sqlite,db}=await testDatabase();close.push(()=>sqlite.close());
 const body='{"identity":{"igsid":"12345"},"sourceRow":354,"historyReviewGrant":false,"maySend":false}';
 sqlite.exec("INSERT INTO ig_accounts(id,ig_user_id,access_token,is_default,connection_type,page_id,created_at,updated_at) VALUES('25778413-9bf0-4009-ab16-1922a77f8870','17841402028638204','fake-token-do-not-return',0,'facebook_login','1632563283635095','2026-01-01','2026-01-01');INSERT INTO integration_settings(key,value) VALUES('outbound_paused','1');CREATE TABLE IF NOT EXISTS recruitment_legacy_staging(account_id TEXT,source_row INTEGER,payload_json TEXT,payload_sha256 TEXT,may_send INTEGER);");
 sqlite.prepare('INSERT INTO recruitment_legacy_staging VALUES(?,?,?,?,0)').run('25778413-9bf0-4009-ab16-1922a77f8870',354,body,createHash('sha256').update(body).digest('hex'));
 let role='owner',lock='1';const app=new Hono<any>().use('*',async(c,n)=>{c.set('staff',{id:'s',name:'s',role});await n();}).route('/',preSendAudit);
 const fetch=vi.fn(async()=>new Response(JSON.stringify({data:[conversation()]})));vi.stubGlobal('fetch',fetch);
 return{sqlite,fetch,get:(path='354')=>app.request('https://test.invalid/api/recruitment/pre-send-review/'+path,{}, {DB:db,OUTBOUND_PREPARATION_LOCK:lock}),role:(r:string)=>{role=r;},lock:(v:string)=>{lock=v;}};
}
it('reads the exact fixed recipient with no send, refresh, receipt, grant or source mutation',async()=>{
 const f=await fixture(),before=f.sqlite.prepare('SELECT total_changes() n').get()?.n;const r=await f.get();expect(r.status).toBe(200);expect(r.headers.get('Cache-Control')).toBe('no-store');const b=await r.json() as any;
 expect(b.data).toMatchObject({sourceRow:354,complete:true,maySend:false,messagesSent:0,messages:[{direction:'inbound',text:'private customer reply'}]});expect(JSON.stringify(b)).not.toContain('fake-token-do-not-return');expect(f.fetch).toHaveBeenCalledTimes(1);const [url,init]=f.fetch.mock.calls[0] as unknown as [string,RequestInit];expect(init.method).toBe('GET');expect(new URL(url).searchParams.get('user_id')).toBe('12345');expect(f.sqlite.prepare('SELECT total_changes() n').get()?.n).toBe(before);
});
it.each(['admin','staff'])('denies %s before source/Graph reads',async role=>{const f=await fixture();f.role(role);expect((await f.get()).status).toBe(403);expect(f.fetch).not.toHaveBeenCalled();});
it('rejects unreviewed rows and changed source hashes before Graph',async()=>{const f=await fixture();expect((await f.get('355')).status).toBe(400);f.sqlite.exec("UPDATE recruitment_legacy_staging SET payload_json='{}'");expect((await f.get()).status).toBe(409);expect(f.fetch).not.toHaveBeenCalled();});
it.each(['pause','preparation'])('requires %s stop',async mode=>{const f=await fixture();if(mode==='pause')f.sqlite.exec("UPDATE integration_settings SET value='0' WHERE key='outbound_paused'");else f.lock('0');expect((await f.get()).status).toBe(409);expect(f.fetch).not.toHaveBeenCalled();});
it('returns a generic held result on provider error without retrying or disclosing provider text',async()=>{const f=await fixture();f.fetch.mockImplementation(async()=>new Response(JSON.stringify({error:{code:190,message:'fake-token-do-not-return'}}),{status:401}));const r=await f.get();expect(r.status).toBe(503);expect(await r.text()).not.toContain('fake-token-do-not-return');expect(f.fetch).toHaveBeenCalledTimes(1);});
it('rejects conversations for another recipient and duplicate results',async()=>{const f=await fixture();for(const data of [[conversation({participants:{data:[{id:'17841402028638204'},{id:'99999'}]}})],[conversation(),conversation()]]){f.fetch.mockImplementation(async()=>new Response(JSON.stringify({data})));expect((await f.get()).status).toBe(503);}});
it('does not return provider pagination URLs containing credentials',async()=>{const f=await fixture();f.fetch.mockImplementation(async()=>new Response(JSON.stringify({data:[conversation({messages:{data:[],paging:{next:'https://foreign.invalid/?access_token=fake-token-do-not-return',cursors:{after:'cursor1'}}}})]})));const b=await(await f.get()).json() as any;expect(b.data).toMatchObject({complete:false,nextCursor:'cursor1'});expect(JSON.stringify(b)).not.toContain('foreign.invalid');expect(JSON.stringify(b)).not.toContain('fake-token-do-not-return');});
it('only uses a cursor with the verified conversation path and rejects a repeating cursor',async()=>{
 const client=new InstagramClient({accessToken:'fake-token',igUserId:'17841402028638204',connectionType:'facebook_login',pageId:'1632563283635095',maxReadRetries:0});const calls:string[]=[];
 vi.stubGlobal('fetch',vi.fn(async(input:string)=>{calls.push(input);return new Response(JSON.stringify(calls.length===1?{data:[conversation()]}:{data:[],paging:{next:'https://bad.invalid',cursors:{after:'same'}}}));}));await expect(client.readConversationAudit('12345','same')).rejects.toThrow('pagination');expect(new URL(calls[1]).pathname).toBe('/v25.0/t_1/messages');expect(new URL(calls[1]).searchParams.get('after')).toBe('same');
});
it('counts recent manual or API outbound identically without returning message text',async()=>{
 const now=Date.now(),client=new InstagramClient({accessToken:'fake-token',igUserId:'17841402028638204',connectionType:'facebook_login',pageId:'1632563283635095',maxReadRetries:0});
 const messages={data:[{id:'a',from:{id:'17841402028638204'},created_time:new Date(now-100).toISOString(),message:'not returned'},{id:'b',from:{id:'12345'},created_time:new Date(now-200).toISOString()}]};const fetch=vi.fn(async(input:string)=>new Response(JSON.stringify(input.includes('/conversations?')?{data:[{id:'t_1',updated_time:new Date(now-100).toISOString()}]}:{messages})));vi.stubGlobal('fetch',fetch);
 const r=await client.readRecentOutboundAudit(now);expect(r.outboundTimes).toEqual([now-100]);expect(r.coverageComplete).toBe(true);expect(JSON.stringify(r)).not.toContain('not returned');expect((fetch.mock.calls[0] as unknown as [string,RequestInit])[1].method).toBe('GET');
});
it('does not call a truncated recent message page complete',async()=>{
 const now=Date.now(),client=new InstagramClient({accessToken:'fake-token',igUserId:'17841402028638204',connectionType:'facebook_login',pageId:'1632563283635095',maxReadRetries:0});vi.stubGlobal('fetch',vi.fn(async(input:string)=>new Response(JSON.stringify(input.includes('/conversations?')?{data:[{id:'t_1',updated_time:new Date(now).toISOString()}]}:{messages:{data:[{id:'a',from:{id:'17841402028638204'},created_time:new Date(now-100).toISOString()}],paging:{next:'private-link'}}}))));expect((await client.readRecentOutboundAudit(now)).coverageComplete).toBe(false);
});
it('does not fetch message history for old conversations in the global hour audit',async()=>{const now=Date.now(),client=new InstagramClient({accessToken:'fake-token',igUserId:'17841402028638204',connectionType:'facebook_login',pageId:'1632563283635095',maxReadRetries:0});const fetch=vi.fn(async()=>new Response(JSON.stringify({data:[{id:'old',updated_time:new Date(now-3600001).toISOString()}]})));vi.stubGlobal('fetch',fetch);const r=await client.readRecentOutboundAudit(now);expect(r).toMatchObject({outboundTimes:[],coverageComplete:true,complete:true});expect(fetch).toHaveBeenCalledTimes(1);expect(new URL((fetch.mock.calls[0] as unknown as [string])[0]).searchParams.get('fields')).toBe('id,updated_time');});

