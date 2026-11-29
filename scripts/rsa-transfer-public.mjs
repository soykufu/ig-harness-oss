// Pure public-key arithmetic for a read-only UI runtime. Padding entropy is
// provided by node:crypto.randomBytes outside the UI; no plaintext is returned.
export function encryptTransferToken(token,modulusHex,exponentHex,paddingHex){
 if(typeof token!=='string'||!/^EAA[A-Za-z0-9_-]{30,498}$/.test(token)||!/^[a-f0-9]{1024}$/.test(modulusHex)||exponentHex!=='010001'||!/^(?:[a-f0-9]{2}){512}$/.test(paddingHex))throw Error('Transfer format invalid');
 const padLength=512-token.length-3,pad=paddingHex.slice(0,padLength*2);
 if(padLength<8||pad.match(/../g).some(b=>b==='00'))throw Error('Transfer padding invalid');
 const body=Array.from(token,c=>c.charCodeAt(0).toString(16).padStart(2,'0')).join('');
 const modulus=BigInt('0x'+modulusHex);let base=BigInt('0x0002'+pad+'00'+body),power=BigInt('0x'+exponentHex),value=1n;
 while(power>0n){if(power&1n)value=value*base%modulus;base=base*base%modulus;power>>=1n;}
 return value.toString(16).padStart(1024,'0');
}

