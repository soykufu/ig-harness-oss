export function patchAuditTimeout(source){
 const once=(s,from,to)=>{if(s.split(from).length!==2)throw Error('patch_anchor_unverified');return s.replace(from,to);};
 let s=once(source,'async requestTransport(method, path, body, beforeFetch) {','async requestTransport(method, path, body, beforeFetch, timeoutMs = this.timeoutMs) {');
 s=once(s,'setTimeout(() => controller.abort(), this.timeoutMs)','setTimeout(() => controller.abort(), timeoutMs)');
 const start=s.indexOf('async readRecentOutboundAudit(asOf, after) {');if(start<0||s.indexOf('async readRecentOutboundAudit(asOf, after) {',start+1)>=0)throw Error('audit_anchor_unverified');
 const end=s.indexOf('async probeMediaComments(',start);if(end<0)throw Error('audit_end_unverified');
 let audit=s.slice(start,end);
 const expression=/this\.request\("GET", (`[^`]+`)\)/g;
 let count=0;audit=audit.replace(expression,(_match,path)=>{count++;return 'this.requestTransport("GET", '+path+', void 0, void 0, 30000)';});
 if(count!==2||!audit.includes('/conversations?')||!audit.includes('messages.limit(50)'))throw Error('audit_calls_unverified');
 return s.slice(0,start)+audit+s.slice(end);
}
