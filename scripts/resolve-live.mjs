import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";

// Run the actual browser client, not a second copy of the delivery protocol.
const origin = new URL(process.env.WORKER_ORIGIN || "https://google-play-downloader.basil-as.workers.dev");
const pkg = process.env.PACKAGE || "ru.aliexpress.buyer";
const country = process.env.PLAY_COUNTRY || "RU";
const storage = () => ({ getItem:()=>null, setItem:()=>{}, removeItem:()=>{} });
class MutationObserver { observe(){} }
const context = vm.createContext({
  fetch, URL, URLSearchParams, Headers, Request, Response, AbortController, AbortSignal,
  TextEncoder, TextDecoder, Uint8Array, DOMException, setTimeout, clearTimeout, btoa, atob,
  crypto:webcrypto, console, MutationObserver, sessionStorage:storage(), localStorage:storage(),
  location:origin, document:{documentElement:{},querySelectorAll:()=>[]}
});
context.window = context;
for (const path of ["api-patch.js","js/play-client.js","js/runtime-fixes.js"]) {
  vm.runInContext(fs.readFileSync(new URL("../"+path,import.meta.url),"utf8"),context,{filename:path});
}
const health = await context.PlayTransport.health();
console.log(JSON.stringify({type:"worker-health",ok:health.ok,authMode:health.authMode}));
assert.equal(health.ok,true,"Worker unavailable");
context.PlayTransport.setProfileOptions({country,locale:"ru-RU",density:""});
const signal = AbortSignal.timeout(90000);
try {
  const result=await context.GooglePlayClient.resolve(pkg,"arm64",{country,locale:"ru-RU",fresh:true,signal});
  assert.equal(result.app.package,pkg);
  assert.ok(result.delivery.base.url,"Missing base APK URL");
  const response=await fetch(context.PlayTransport.downloadUrl(result.delivery.base,result.delivery.base.name),{
    headers:{Range:"bytes=0-3"},signal
  });
  assert.ok(response.ok,"APK download HTTP "+response.status);
  const reader=response.body.getReader();
  let prefix=[];
  try {
    while(prefix.length<4) {
      const {value,done}=await reader.read();
      if(done)break;
      prefix.push(...value.subarray(0,4-prefix.length));
    }
  } finally {await reader.cancel();}
  assert.deepEqual(prefix,[80,75,3,4],"APK response is not a ZIP local header");
  console.log(JSON.stringify({type:"apk-verified",package:pkg,country,versionCode:result.delivery.versionCode,splits:result.delivery.splits.length,httpStatus:response.status}));
} catch(error) {
  // Avoid printing signed URLs or credential-bearing request headers.
  console.error(JSON.stringify({type:"delivery-error",package:pkg,country,code:error?.code||"",message:String(error?.message||error).replace(/https?:\/\/[^\s]+/g,"[URL]")}));
  process.exitCode=1;
}
