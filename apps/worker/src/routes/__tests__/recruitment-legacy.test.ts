import { afterEach, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../../index.js';
import { testDatabase } from '../../test-utils/d1.js';
import { recruitmentLegacy } from '../recruitment-legacy.js';
const close:(()=>void)[]=[];
afterEach(()=>{while(close.length)close.pop()!();vi.unstubAllGlobals();});
async function fixture(){
 const {sqlite,db}=await testDatabase();close.push(()=>sqlite.close());
 sqlite.exec("INSERT INTO ig_accounts(id,ig_user_id,access_token,is_default,created_at,updated_at) VALUES('a','17841402028638204','secret-not-returned',1,'2026-01-01','2026-01-01');");
 const fetch=vi.fn();vi.stubGlobal('fetch',fetch);let role:string|undefined='owner';
 const app=new Hono<Env>().use('*',async(c,next)=>{if(role)c.set('staff',{id:'test',name:'test',role}as never);await next();}).route('/',recruitmentLegacy);
 const get=(query='igsid=12345&kind=material&account_id=a')=>app.fetch(new Request('https://test.invalid/api/recruitment/legacy-decision?'+query),{DB:db,OUTBOUND_PREPARATION_LOCK:'1'});
 return{sqlite,fetch,get,setRole:(r?:string)=>{role=r;}};
}
it('returns a held read-only response if evidence is unavailable, with no credentials, source data or network call',async()=>{
 const {sqlite,fetch,get}=await fixture();const before=sqlite.prepare('SELECT total_changes() n').get()?.n;
 const response=await get();expect(response.status).toBe(200);expect(response.headers.get('Cache-Control')).toBe('no-store');
 const body=await response.json();expect(body).toMatchObject({success:true,data:{recommendation:'hold',maySend:false,reasons:['legacy_history_unavailable']}});expect(JSON.stringify(body)).not.toMatch(/secret-not-returned|12345/);expect(fetch).not.toHaveBeenCalled();expect(sqlite.prepare('SELECT total_changes() n').get()?.n).toBe(before);
});
it.each(['staff',undefined])('denies role %s',async role=>{const f=await fixture();f.setRole(role);expect((await f.get()).status).toBe(403);});
it.each(['igsid=12345&kind=other','igsid=abc&kind=initial','kind=monthly'])('rejects invalid query %s',async q=>{const f=await fixture();expect((await f.get(q+'&account_id=a')).status).toBe(400);});
it('does not fall back to a different account',async()=>{const f=await fixture();expect((await f.get('igsid=12345&kind=material&account_id=missing')).status).toBe(404);});
