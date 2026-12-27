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
test("auto mode is Worker-first and falls back to direct Google CDN if Worker fails",async()=>{
 const calls=[];const t=transport(async url=>{calls.push(String(url));return new Response(new Uint8Array([80,75,3,4]))});
 await t.fetchDownload(file);assert.equal(calls.length,1);assert.match(calls[0],/^https:\/\/google-play-downloader\.basil-as\.workers\.dev\/api\/download/);
 const fb=[];const fallback=transport(async url=>{fb.push(String(url));if(fb.length===1)throw new TypeError("worker down");return new Response("ok")});
 await fallback.fetchDownload(file);assert.equal(fb.length,2);assert.equal(fb[1],file.url);
 assert.equal(t.directDownloadUrl({...file,cookies:[{name:"test",value:"test"}]}),null);
 assert.equal(t.directDownloadUrl({url:"https://play.googleapis.com.evil.example/a.apk"}),null);
});
test("direct mode tries Google CDN first and falls back to Worker /api/download on 403 or network error",async()=>{
 const calls=[];const t=transport(async url=>{calls.push(String(url));return calls.length===1?new Response(null,{status:403}):new Response("ok",{status:200})});
 t.setTransportMode("direct");
 const res=await t.fetchDownload(file);assert.equal(res.status,200);assert.equal(calls.length,2);assert.equal(calls[0],file.url);assert.match(calls[1],/^https:\/\/google-play-downloader\.basil-as\.workers\.dev\/api\/download/);
});
