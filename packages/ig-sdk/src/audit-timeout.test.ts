import {it,expect,vi,afterEach} from 'vitest';
import {InstagramClient} from './client.js';
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});
it('waits beyond eight seconds only for aggregate audit reads; normal reads retain their timeout',async()=>{
 vi.useFakeTimers(); const now=Date.now();
 const fetch=vi.fn((_url,init)=>new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>resolve(new Response(JSON.stringify({data:[]}))),12000);
  init.signal.addEventListener('abort',()=>{clearTimeout(timer);reject(new Error('abort'));});
 }));vi.stubGlobal('fetch',fetch);
 const client=new InstagramClient({accessToken:'fixture',igUserId:'123',pageId:'456',connectionType:'facebook_login',maxReadRetries:0});
 const audit=client.readRecentOutboundAudit(now);await vi.advanceTimersByTimeAsync(12000);
 await expect(audit).resolves.toMatchObject({complete:true,coverageComplete:true,conversationIds:[]});
 const normal=client.getMe().catch(e=>e);await vi.advanceTimersByTimeAsync(8001);
 expect(await normal).toMatchObject({timedOut:true});expect(fetch).toHaveBeenCalledTimes(2);
});
it('uses the audit deadline for recent message timestamps and aborts at thirty seconds without retry',async()=>{
 vi.useFakeTimers();const now=Date.now();
 let index=0; const fetch=vi.fn((_url,init)=>{
  if(index++===0)return Promise.resolve(new Response(JSON.stringify({data:[{id:'c1',updated_time:new Date(now).toISOString()}]})));
  return new Promise((_resolve,reject)=>init.signal.addEventListener('abort',()=>reject(new Error('abort'))));
 });vi.stubGlobal('fetch',fetch);
 const client=new InstagramClient({accessToken:'fixture',igUserId:'123',pageId:'456',connectionType:'facebook_login',maxReadRetries:0});
 const audit=client.readRecentOutboundAudit(now).catch(e=>e);await vi.advanceTimersByTimeAsync(29999);
 expect(fetch).toHaveBeenCalledTimes(2);await vi.advanceTimersByTimeAsync(2);
 expect(await audit).toMatchObject({timedOut:true});expect(fetch).toHaveBeenCalledTimes(2);
});
