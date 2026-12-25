import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {readFile} from "node:fs/promises";
const code=await readFile(new URL("../api-patch.js",import.meta.url),"utf8");
const store=()=>({getItem:()=>null,setItem(){},removeItem(){}});
function transport(fetch){
 const ctx={fetch,location:new URL("https://basil-as.github.io/google-play-downloader/"),URL,URLSearchParams,Headers,Request,Response,AbortController,AbortSignal,TextEncoder,TextDecoder,Uint8Array,btoa,atob,setTimeout,clearTimeout,localStorage:store(),sessionStorage:store()};
 ctx.window=ctx;vm.runInNewContext(code,ctx);return ctx.PlayTransport;
}
const file={url:"https://play.googleapis.com/download/fixture.apk",name:"base.apk"};
test("cookie-free Google CDN reads use direct transport; network error uses existing Worker",async()=>{
 const calls=[];const t=transport(async url=>{calls.push(String(url));return new Response(new Uint8Array([80,75,3,4]))});
 await t.fetchDownload(file);assert.deepEqual(calls,[file.url]);
 const next=[];const fallback=transport(async url=>{next.push(String(url));if(next.length===1)throw new TypeError("network");return new Response("ok")});
 await fallback.fetchDownload(file);assert.equal(next.length,2);assert.match(next[1],/^https:\/\/google-play-downloader\.basil-as\.workers\.dev\/api\/download/);
 assert.equal(t.directDownloadUrl({...file,cookies:[{name:"test",value:"test"}]}),null);
 assert.equal(t.directDownloadUrl({url:"https://play.googleapis.com.evil.example/a.apk"}),null);
});
test("direct HTTP 403 falls back to Worker /api/download",async()=>{
 const calls=[];const t=transport(async url=>{calls.push(String(url));return calls.length===1?new Response(null,{status:403}):new Response("ok",{status:200})});
 const res=await t.fetchDownload(file);assert.equal(res.status,200);assert.equal(calls.length,2);assert.match(calls[1],/^https:\/\/google-play-downloader\.basil-as\.workers\.dev\/api\/download/);
});
