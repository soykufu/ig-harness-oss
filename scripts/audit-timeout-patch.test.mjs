import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,realpathSync} from 'node:fs';
import {createRequire} from 'node:module';
const testRequire=createRequire(realpathSync(new URL('../packages/ig-sdk/node_modules/vitest/package.json',import.meta.url)));
const {transformSync}=createRequire(testRequire.resolve('vite/package.json'))('esbuild');
import {patchAuditTimeout} from './audit-timeout-patch.mjs';
const current=readFileSync(new URL('../packages/ig-sdk/src/client.ts',import.meta.url),'utf8').replaceAll('\r\n','\n');
const old=current.replace('    timeoutMs = this.timeoutMs,\n','').replace('setTimeout(() => controller.abort(), timeoutMs)','setTimeout(() => controller.abort(), this.timeoutMs)').replaceAll("this.requestTransport<any>('GET',`/${encodeURIComponent(this.webhookNode())}/conversations?${qs}`,undefined,undefined,30000)","this.request<any>('GET',`/${encodeURIComponent(this.webhookNode())}/conversations?${qs}`)").replaceAll("this.requestTransport<any>('GET',`/${encodeURIComponent(c.id)}?fields=messages.limit(50){id,from{id},created_time}`,undefined,undefined,30000)","this.request<any>('GET',`/${encodeURIComponent(c.id)}?fields=messages.limit(50){id,from{id},created_time}`)");
const compile=s=>transformSync(s,{loader:'ts',target:'es2022',format:'esm'}).code;
test('live bundle patch has exactly the compiled source change and preserves unrelated code',()=>{
 const before=compile(old),after=compile(current);
 assert.notEqual(before,after);
 assert.equal(compile(patchAuditTimeout(before)),after);
});
test('refuses missing, repeated, or already patched anchors',()=>{
 const before=compile(old);assert.throws(()=>patchAuditTimeout('unrecognized'));
 assert.throws(()=>patchAuditTimeout(before+before));
 assert.throws(()=>patchAuditTimeout(patchAuditTimeout(before)));
});
