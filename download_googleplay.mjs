#!/usr/bin/env node
// Downloader family: standalone batch client. Generated entry point; shared core is scripts/batch-core.mjs.
import { parseArgs } from "node:util";
import { readFile,writeFile,mkdir,rename,rm,rmdir,stat,lstat,open } from "node:fs/promises";
import { createReadStream,createWriteStream } from "node:fs";
import { createHash,webcrypto } from "node:crypto";
import { resolve,join,basename } from "node:path";
import * as zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Readable, Writable } from "node:stream";
import { createContext,runInContext } from "node:vm";
import { setTimeout as sleep } from "node:timers/promises";
export const ORIGINS=Object.freeze({rustore:"https://rustore-downloader.basil-as.workers.dev","google-play":"https://google-play-downloader.basil-as.workers.dev",appgallery:"https://appgallery-downloader.basil-as.workers.dev"});
export const PACKAGE=/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
const PREFIX=/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*\.$/;
const ARCHES=["arm64","armv7","x86_64","x86","tv"];
const ABIS={arm64:"arm64-v8a",armv7:"armeabi-v7a",x86_64:"x86_64",x86:"x86",tv:"tv"};
const sha=s=>createHash("sha256").update(s).digest("hex");
export function parsePackages(s){return String(s).replace(/^\uFEFF/,"").split(/\r?\n/).flatMap(l=>l.split("#",1)[0].split(/[\s,;]+/).filter(Boolean))}
const AG_ID=/^C\d{1,20}$/;
function appGalleryIdentifier(input){
  const value=String(input).trim();
  if(PACKAGE.test(value))return {package:value};
  if(AG_ID.test(value.toUpperCase()))return {id:value.toUpperCase()};
  if(/^https:\/\//i.test(value)){
    const u=new URL(value);
    if(u.username||u.password||u.port||!["appgallery.huawei.com","appgallery.cloud.huawei.com","appgallery.huawei.ru"].includes(u.hostname))throw new Error("Untrusted AppGallery link");
    const path=u.hash.startsWith("#/")?u.hash.slice(1).split("?")[0]:u.pathname;
    const id=path.match(/^\/(?:app|appdl|outGoingApp|marketshare\/app)\/(C\d{1,20})\/?$/i)?.[1];
    if(id)return {id:id.toUpperCase()};
    const pkg=path==="/app/detail"?u.searchParams.get("id"):u.searchParams.get("pkgName");
    if(["/appDetail","/app/detail"].includes(path)&&PACKAGE.test(pkg||""))return {package:pkg};
  }
  throw new Error("Specify an exact Android package, AppGallery C-ID or HTTPS link");
}
function confirmIdentifier(store,app,input){
  if(store!=="appgallery")return confirmApp(app,input);
  const q=appGalleryIdentifier(input);
  if(!PACKAGE.test(app.packageName||"")||(q.id?app.appId!==q.id:app.packageName!==q.package))throw new TransferError("AppGallery identity mismatch",409);
  return app;
}
function storeInputs(store,source){
  if(store!=="appgallery")return parsePackages(source);
  const out=[];
  for(const line of String(source).replace(/^\uFEFF/,"").split(/\r?\n/)){
    for(const token of line.split(/[\s,;]+/).filter(Boolean)){
      if(token.startsWith("#"))break;
      const isLink=/^https:\/\//i.test(token);
      const value=isLink?token:token.split("#",1)[0];
      if(value){const q=appGalleryIdentifier(value);out.push(q.id||q.package);}
      if(!isLink&&token.includes("#"))break;
    }
  }
  return out;
}
function nonempty(v){return typeof v==="string"&&v.trim()?v.trim():null}
function safeInt(v){const n=Number(v);return Number.isSafeInteger(n)&&n>0?n:null}
function partName(s){const x=String(s??"").replace(/[^A-Za-z0-9._-]/g,"_").slice(0,120);if(!x||x==="."||x==="..")throw new Error("Invalid file or version name");return x}
function safeName(s,extension){const name=partName(s);if(name!==s||!name.toLowerCase().endsWith(extension)||basename(name)!==name)throw new Error("Invalid delivery file name");return name}
function trustedGoogleCdn(s,redirect=false){
  try{const u=new URL(s),h=u.hostname;
    return u.protocol==="https:"&&!u.username&&!u.password&&!u.port&&(
      h==="play.googleapis.com"||h==="android.clients.google.com"||h.endsWith(".googleusercontent.com")||
      (redirect&&(h.endsWith(".gvt1.com")||h==="dl.google.com"||h==="dl-ssl.google.com")));
  }catch{return false;}
}
function publicGoogleFile(f,opts){return opts.transport!=="worker"&&!f.cookies?.length&&trustedGoogleCdn(f.url)?f.url:null;}
export function secureUrl(s,store){
  const u=new URL(s);
  if(u.protocol!=="https:"||u.username||u.password||u.port)throw new Error("Unsafe download URL");
  if(store==="appgallery"&&!["dbankcloud.com","dbankcloud.ru","dbankcloud.cn","dbankcdn.com","dbankcdn.ru"].some(d=>u.hostname===d||u.hostname.endsWith("."+d)))throw new Error("Untrusted Huawei CDN");
  if(store==="google-play"&&u.origin!==ORIGINS["google-play"])throw new Error("Untrusted Google Play download transport");
  if(store==="rustore"&&(!u.hostname.includes(".")||/^[\d.]+$/.test(u.hostname)||u.hostname==="localhost"||/\.(local|internal|localhost)$/.test(u.hostname)))throw new Error("Invalid RuStore download host");
  return u.href
}
function digestValue(value){
  if(typeof value!=="string")return null;
  const v=value.trim();if(/^[a-f\d]{64}$/i.test(v))return {algorithm:"sha256",hex:v.toLowerCase()};
  if(/^[a-f\d]{40}$/i.test(v))return {algorithm:"sha1",hex:v.toLowerCase()};
  if(/^[A-Za-z0-9_+/-]+={0,2}$/.test(v)){
    const b=Buffer.from(v,"base64");if(b.length===32||b.length===20)return{algorithm:b.length===32?"sha256":"sha1",hex:b.toString("hex")}
  }
  return null
}
export function fileIdentity(store,app,file){return sha(JSON.stringify([store,app.packageName,app.versionName,app.versionCode,file.name,file.size,file.digest||sha(file.url)]))}
export class TransferError extends Error{constructor(message,status=0,retryAfter=0){super(message);this.status=status;this.retryAfter=retryAfter}}
function retryAfter(r){const value=r.headers.get("retry-after");if(!value)return 0;const n=Number(value);return Number.isFinite(n)?Math.min(120,Math.max(0,n)):Math.min(120,Math.max(0,(Date.parse(value)-Date.now())/1000||0))}
function cleanError(e){return String(e?.message||e).replace(/https?:\/\/[^\s"'<>]+/g,"[URL]").replace(/[\u0000-\u001f\u007f]/g," ").slice(0,400)}
function apiURL(store,path,params,origin=ORIGINS[store]){const url=new URL(path,origin);for(const[k,v]of Object.entries(params||{}))if(v!=null)url.searchParams.set(k,String(v));return url}
const TRANSPORTS=["auto","direct","worker","fallback"];
const transportError=e=>!e.status||[408,500,502,503,504,520,521,522,523,524,525,526].includes(e.status);
function normalizeWorkerOrigin(value){
  const raw=String(value||"").trim();if(!raw)return null;
  try{const u=new URL(raw);const local=u.hostname==="localhost"||u.hostname==="127.0.0.1";if((u.protocol!=="https:"&&!(u.protocol==="http:"&&local))||u.username||u.password)return null;return u.origin}catch{return null}
}
export function workerOriginsFor(store,opts={}){
  const primary=normalizeWorkerOrigin(opts.worker)||ORIGINS[store];
  const envList=String(process.env.APK_FAMILY_FALLBACK_WORKERS||"").split(/[\s,;]+/);
  const cliList=(Array.isArray(opts["fallback-worker"])?opts["fallback-worker"]:[opts["fallback-worker"]]).flatMap(v=>String(v||"").split(/[\s,;]+/));
  const fallbacks=[...new Set([...cliList,...envList].map(normalizeWorkerOrigin).filter(Boolean))].filter(o=>o!==primary);
  return opts.transport==="fallback"?[...fallbacks,primary]:[primary,...fallbacks];
}
async function request(store,path,params={},body,fetcher=fetch,{direct=false,local=null,origin=ORIGINS[store]}={}){
  const url=apiURL(store,path,params,origin);
  if(direct&&store==="rustore"){url.hostname="backapi.rustore.ru";url.pathname=url.pathname.slice(4);}
  let response;
  try{
    response=await (local?local(url):fetcher(url,{method:body===undefined?"GET":"POST",headers:{Accept:"application/json",...(body===undefined?{}:{"Content-Type":"application/json"}),...(store==="rustore"?{ruStoreVerCode:"110802"}:{})},body:body===undefined?undefined:JSON.stringify(body),redirect:"error",signal:AbortSignal.timeout(direct?15000:60000)}));
  }catch{throw new TransferError("Store API connection failed",502);}
  let data;
  try{data=await response.json()}catch{throw new TransferError("Store API invalid JSON (HTTP "+response.status+")",response.ok?502:response.status,retryAfter(response))}
  if(!response.ok){
    if(store==="appgallery")throw new TransferError("AppGallery "+(data?.error?.code||"HTTP "+response.status)+": "+(data?.error?.message||"API request failed"),response.status,retryAfter(response));
    throw new TransferError("RuStore API HTTP "+response.status,response.status,retryAfter(response));
  }
  if(store==="rustore"){
    if(data?.code!=="OK"||data.body==null)throw new TransferError("RuStore API: "+String(data?.code||"invalid_response"),["NOT_FOUND","APP_NOT_FOUND"].includes(data?.code)?404:422);
    return data.body;
  }
  if(!data?.ok)throw new TransferError("AppGallery API: "+String(data?.error?.code||"invalid_response"),422);
  return data
}
const AG_MODULES=["js/family.js","js/common.js","worker/appgallery.js","worker/search-relevance.js","worker/site-worker.js"];
async function localAppGallery(sources,fetcher){
  const sourceMap=new Map(sources),urls=new Map();
  for(const name of AG_MODULES){
    const original=sourceMap.get(name);
    if(typeof original!=="string")throw new Error("Local AppGallery runtime is not bundled");
    let source=original;
    for(const [dep,url]of urls){
      const relative=dep.startsWith("js/")?(name.startsWith("js/")?"./"+dep.slice(3):"../"+dep):"./"+dep.split("/").at(-1);
      source=source.replaceAll('from "'+relative+'"','from "'+url+'"');
    }
    source=source.replaceAll("console.info(","console.warn(");
    urls.set(name,"data:text/javascript;base64,"+Buffer.from(source).toString("base64"));
  }
  const {createClient}=await import(urls.get("worker/appgallery.js"));
  const {createWorker}=await import(urls.get("worker/site-worker.js"));
  return createWorker(null,(region,opts)=>createClient(fetcher,{region,...opts}));
}
function makeStoreRequest(store,opts,sources,fetcher){
  const mode=opts.transport||"auto";
  if(!TRANSPORTS.includes(mode))throw new Error("Invalid transport");
  const directAvailable=store==="rustore"||store==="appgallery"&&AG_MODULES.every(p=>sources.some(x=>x[0]===p));
  const cooldown=new Map();
  const originCooldown=new Map();
  const origins=workerOriginsFor(store,opts);
  let localPromise;
  if(mode==="direct"&&!directAvailable)throw new Error("Direct metadata transport is unavailable for this store");
  return async(path,params,body)=>{
    const key=(body===undefined?"GET ":"POST ")+path.replace(/(\/overallInfo|\/allAppVersionWhatsNew)\/[^/]+$/,"$1/:id");
    if((mode==="auto"||mode==="direct")&&directAvailable&&(mode==="direct"||!(cooldown.get(key)>Date.now()))){
      try{
        const local=store==="appgallery"?async url=>(await (localPromise??=localAppGallery(sources,fetcher))).fetch(new Request(url)):null;
        const data=await request(store,path,params,body,fetcher,{direct:true,local});
        cooldown.delete(key);return data;
      }catch(e){
        if(mode==="direct"||!transportError(e))throw e;
        cooldown.set(key,Date.now()+30000);
        console.warn("  Direct API unavailable; using configured Worker");
      }
    }
    const ordered=[...origins.filter(o=>!(originCooldown.get(o)>Date.now())),...origins.filter(o=>originCooldown.get(o)>Date.now())];
    let lastError;
    for(let i=0;i<ordered.length;i++){
      const origin=ordered[i];
      try{
        const data=await request(store,path,params,body,fetcher,{origin});
        originCooldown.delete(origin);return data;
      }catch(e){
        lastError=e;
        if(!transportError(e)||i===ordered.length-1)throw e;
        originCooldown.set(origin,Date.now()+30000);
        console.warn(`  Worker ${origin} unavailable; failing over to next mirror`);
      }
    }
    throw lastError||new TransferError("All configured Workers unavailable",502);
  };
}
function ruApp(a){return{packageName:a.packageName,name:a.appName||a.name||a.packageName,appId:a.appId,versionName:nonempty(a.versionName),versionCode:safeInt(a.versionCode),size:safeInt(a.fileSize)}}
function gpApp(a){return{packageName:a.package,name:a.title||a.package,appId:a.package,versionName:nonempty(a.version),versionCode:safeInt(a.versionCode),size:null}}
function agApp(a){return{packageName:a.packageName,name:a.name,appId:a.appId,versionName:nonempty(a.versionName),versionCode:safeInt(a.versionCode),size:safeInt(a.size)}}
function confirmApp(app,pkg){if(app.packageName!==pkg)throw new TransferError("Package identity mismatch",409);return app}
function normalizedFile(store,name,url,size,digest,kind="apk"){return{name:safeName(name,kind==="apk"?".apk":".obb"),url:secureUrl(url,store),size:safeInt(size),digest:digestValue(digest),kind}}
function normalizedResult(store,app,files,storefront=null,arch=null){if(!app.versionName&&!app.versionCode)throw new TransferError("No confirmed version",422);if(!files.some(f=>f.kind==="apk"))throw new TransferError("No APK files",422);if(new Set(files.map(f=>f.name)).size!==files.length)throw new Error("Duplicate delivery file names");return{store,app,storefront,arch,files,format:files.filter(f=>f.kind==="apk").length>1?"apks":"apk"}}
function makePlay(sources,opts,fetcher){
  if(!Array.isArray(sources)||sources.length!==3)throw new Error("Google Play runtime is not bundled in this script");
  const origins=workerOriginsFor("google-play",opts);
  const storage=()=>{const m=new Map();return{getItem:k=>m.get(k)||null,setItem:(k,v)=>m.set(k,v),removeItem:k=>m.delete(k)}};
  class MutationObserver{observe(){}}
  const ctx=createContext({fetch:fetcher,URL,URLSearchParams,Headers,Request,Response,AbortController,AbortSignal,TextEncoder,TextDecoder,Uint8Array,DOMException,setTimeout,clearTimeout,btoa,atob,crypto:webcrypto,console,MutationObserver,sessionStorage:storage(),localStorage:storage(),location:new URL(origins[0]),document:{documentElement:{},querySelectorAll:()=>[]}});
  ctx.window=ctx;ctx.PLAY_FALLBACK_WORKERS=origins.slice(1);
  for(const [name,source]of sources)runInContext(source,ctx,{filename:name});
  ctx.PlayTransport.setProfileOptions({country:opts.country,locale:opts.locale,density:opts.density});
  if(ctx.PlayTransport.setFallbackOrigins&&origins.length>1)ctx.PlayTransport.setFallbackOrigins(origins.slice(1));
  return{client:ctx.GooglePlayClient,transport:ctx.PlayTransport}
}
export function createAdapter(store,opts={},sources=[],fetcher=fetch){
  const req=store==="google-play"?null:makeStoreRequest(store,opts,sources,fetcher);
  if(store==="rustore"){
    async function details(pkg){return confirmApp(ruApp(await req("/api/applicationData/overallInfo/"+encodeURIComponent(pkg))),pkg)}
    return {details,async search(q){
      if(PACKAGE.test(q))return[await details(q)];let a=[];const prefix=PREFIX.test(q);
      for(let page=0;page<(prefix?3:1);page++){const r=await req("/api/applicationData/apps",{query:q,pageNumber:page,pageSize:25});const rows=Array.isArray(r.content)?r.content:[];a.push(...rows.map(ruApp));if(!rows.length||page+1>=Number(r.totalPages||1))break}
      return [...new Map(a.filter(x=>PACKAGE.test(x.packageName||"")&&(!prefix||x.packageName.startsWith(q))).map(x=>[x.packageName,x])).values()]
    },async resolve(pkg){
      const app=await details(pkg);if(!app.appId)throw new TransferError("RuStore returned no appId",422);
      const profile={appId:app.appId,firstInstall:true,mobileServices:["GMS","HMS"],supportedAbis:["arm64-v8a","armeabi-v7a","x86_64","x86"],screenDensity:640,supportedLocales:["ru_RU","en_US"],sdkVersion:35,withoutSplits:false,signatureFingerprint:null};
      let d;try{d=await req("/api/applicationData/v2/download-link",{},profile)}catch(e){if([401,403,429].includes(e.status)||e.status>=500)throw e;d=null}
      let rows=d?.downloadUrls;
      if((!Array.isArray(rows)||!rows.length)&&d?.apkUrl)rows=[{url:d.apkUrl}];
      if(!Array.isArray(rows)||!rows.length){d=await req("/api/applicationData/download-link",{},{appId:app.appId,firstInstall:true});rows=d.downloadUrls}
      if((!Array.isArray(rows)||!rows.length)&&d.apkUrl)rows=[{url:d.apkUrl}];
      if(!Array.isArray(rows)||!rows.length)throw new TransferError("RuStore returned no APK links",422);
      if(app.versionCode&&safeInt(d.versionCode)&&app.versionCode!==safeInt(d.versionCode))throw new TransferError("RuStore version changed; resolve again",409);
      app.versionCode=safeInt(d.versionCode)||app.versionCode;
      const entries=[...new Map(rows.map(entry=>{const f=typeof entry==="string"?{url:entry}:entry;return [secureUrl(f.url,store),f]})).values()];
      return normalizedResult(store,app,entries.map((f,i)=>normalizedFile(store,`${pkg}${i?"-"+(i+1):""}.apk`,f.url,f.size,f.sha256||f.hash)))
    }}
  }
  if(store==="appgallery"){
    const region=(opts.region||"auto").toLowerCase();
    if(!["auto","eu","ru","cn","asia"].includes(region))throw new Error("Invalid AppGallery regional server");
    async function regional(path,params){
      const d=await req(path,{...params,...(region==="auto"?{}:{region})});
      if(region!=="auto"&&(d.requestedRegion!==region||d.serverRegion!==region))throw new TransferError("AppGallery regional server was not confirmed",409);
      return d;
    }
    const meta=d=>({requestedRegion:d.requestedRegion||region,serverRegion:d.serverRegion||null,storefront:d.storefront||null});
    return {
      async details(pkg){const d=await regional("/api/v1/details",appGalleryIdentifier(pkg));return {...confirmIdentifier(store,agApp(d.app),pkg),...meta(d)}},
      async search(q){const d=await regional("/api/v1/search",{q});return d.apps.map(a=>({...agApp(a),...meta(d)}))},
      async resolve(pkg){const d=await regional("/api/v1/resolve",appGalleryIdentifier(pkg)),app=confirmIdentifier(store,agApp(d.app),pkg);return {...normalizedResult(store,app,d.delivery.files.map(f=>normalizedFile(store,f.name,f.url,f.size,f.sha256)),d.storefront),...meta(d)}}
    };
  }
  if(store==="google-play"){
    if(opts.transport==="direct")throw new Error("Google Play metadata requires the configured authorization transport; use auto for direct CDN where available");
    const {client,transport}=makePlay(sources,opts,fetcher);
    const config=()=>({country:opts.country||"",locale:opts.locale||"ru-RU",density:opts.density||"",signal:AbortSignal.timeout(120000)});
    const arch=opts.arch||"arm64";
    return {async details(pkg){return confirmApp(gpApp((await client.details(pkg,arch,config())).app),pkg)},
      async search(q){if(PACKAGE.test(q))return [confirmApp(gpApp((await client.details(q,arch,config())).app),q)];const prefix=PREFIX.test(q),search=prefix?q.replace(/\.$/,"").split(".").at(-1):q;return (await client.search(search,arch,config())).map(gpApp).filter(a=>!prefix||a.packageName.startsWith(q))},
      async resolve(pkg){
        const {app:pre}=await client.details(pkg,arch,config());confirmApp(gpApp(pre),pkg);
        const price=String(pre.formattedAmount||"").trim();if(price&&!/^(?:free|бесплатно|gratuit|kostenlos|0(?:[.,]0+)?(?:\s*[A-Z]{3})?)$/i.test(price))throw new TransferError("Paid or unrecognized offer; automatic acquisition disabled",422);
        const r=await client.resolve(pkg,arch,config()),app=confirmApp(gpApp(r.app),pkg);
        if(app.versionCode&&safeInt(r.delivery.versionCode)&&app.versionCode!==safeInt(r.delivery.versionCode))throw new TransferError("Google Play version mismatch",409);
        app.versionCode=safeInt(r.delivery.versionCode)||app.versionCode;
        const files=[r.delivery.base,...(r.delivery.splits||[])].filter(f=>f?.url).map((f,i)=>{
          const name=partName(f.name||`${pkg}-${i}.apk`);const out=normalizedFile(store,name,transport.downloadUrl(f,name),f.size,f.sha256||f.sha1);
          const directUrl=publicGoogleFile(f,opts);return directUrl?{...out,directUrl}:out;
        });
        for(const [i,f]of (r.delivery.additional||[]).entries()){if(!f.url)continue;const kind=String(f.kind||"asset");const name=`${pkg}-${app.versionCode||"latest"}-${partName(kind)}-${i}.${kind.includes("obb")?"obb":"apk"}`;files.push(normalizedFile(store,name,transport.downloadUrl(f,name),f.size,f.sha256||f.sha1,kind.includes("obb")?"obb":"apk"))}
        return normalizedResult(store,app,files,opts.country||null,ABIS[arch])
      }}
  }
  throw new Error("Unknown store")
}
async function exists(p){try{return(await stat(p)).isFile()}catch(e){if(e.code==="ENOENT")return false;throw e}}
async function fileHash(p,algorithm){const h=createHash(algorithm);for await(const chunk of createReadStream(p))h.update(chunk);return h.digest("hex")}
// Portable ZIP/APK validation and stored APKS writer. No subprocesses or external packages.
// Read central directory (including ZIP64); APK signing blocks between data and directory are allowed.
const ZIP32=0xffffffff, ZIP16=0xffff, ZIP_LIMIT=64*1024**3, ZIP_ENTRIES=200000, ZIP_DIRECTORY_LIMIT=128*1024**2;
const crcTable=Uint32Array.from({length:256},(_,i)=>{let n=i;for(let j=0;j<8;j++)n=(n>>>1)^((n&1)?0xedb88320:0);return n>>>0});
export function zipCrc32(chunk,previous=0){
  if(typeof zlib.crc32==="function")return zlib.crc32(chunk,previous);
  let c=(previous^ZIP32)>>>0;for(const b of chunk)c=(crcTable[(c^b)&255]^(c>>>8))>>>0;return(c^ZIP32)>>>0;
}
function zipCheck(ok,message){if(!ok)throw new Error("Invalid ZIP: "+message)}
function zip64Number(b,p){zipCheck(p+8<=b.length,"truncated ZIP64 value");const n=b.readBigUInt64LE(p);zipCheck(n<=BigInt(Number.MAX_SAFE_INTEGER),"ZIP64 value too large");return Number(n)}
async function zipRead(fd,offset,length,limit){
  zipCheck(Number.isSafeInteger(offset)&&Number.isSafeInteger(length)&&offset>=0&&length>=0&&offset+length<=limit,"record out of bounds");
  const b=Buffer.alloc(length);let n=0;while(n<length){const r=await fd.read(b,n,length-n,offset+n);zipCheck(r.bytesRead>0,"truncated file");n+=r.bytesRead}return b;
}
function zipExtra64(extra,fields){
  if(!fields.some(Boolean))return [];
  for(let i=0;i+4<=extra.length;){const id=extra.readUInt16LE(i),size=extra.readUInt16LE(i+2);i+=4;zipCheck(i+size<=extra.length,"truncated extra field");if(id===1){const x=extra.subarray(i,i+size);let p=0;return fields.map(needed=>{if(!needed)return null;const n=zip64Number(x,p);p+=8;return n})}i+=size}
  throw new Error("Invalid ZIP: missing ZIP64 extra field");
}
async function scanZip(path,requireManifest,hashEntries){
  const fd=await open(path,"r");
  try{
    const {size}=await fd.stat();zipCheck(size>=22&&size<=ZIP_LIMIT,"unsupported file size");
    const tailOffset=Math.max(0,size-65557),tail=await zipRead(fd,tailOffset,size-tailOffset,size);
    let at=-1;
    for(let i=tail.length-22;i>=0;i--){if(tail.readUInt32LE(i)===0x06054b50&&i+22+tail.readUInt16LE(i+20)===tail.length){at=i;break}}
    zipCheck(at>=0,"missing end of central directory");const e=tail.subarray(at),eoff=tailOffset+at;
    zipCheck(e.readUInt16LE(4)===0&&e.readUInt16LE(6)===0,"multi-disk archive");
    let count=e.readUInt16LE(10),centralSize=e.readUInt32LE(12),centralOffset=e.readUInt32LE(16),centralEnd=eoff;
    if(count===ZIP16||centralSize===ZIP32||centralOffset===ZIP32){
      const loc=await zipRead(fd,eoff-20,20,size);
      zipCheck(loc.readUInt32LE(0)===0x07064b50&&loc.readUInt32LE(4)===0&&loc.readUInt32LE(16)===1,"invalid ZIP64 locator");
      const p=zip64Number(loc,8),z=await zipRead(fd,p,56,size);
      zipCheck(z.readUInt32LE(0)===0x06064b50&&zip64Number(z,4)>=44&&p+12+zip64Number(z,4)===eoff-20,"invalid ZIP64 end record");
      zipCheck(z.readUInt32LE(16)===0&&z.readUInt32LE(20)===0,"multi-disk ZIP64");
      count=zip64Number(z,32);zipCheck(zip64Number(z,24)===count,"inconsistent ZIP64 entry count");
      centralSize=zip64Number(z,40);centralOffset=zip64Number(z,48);centralEnd=p;
    }else zipCheck(e.readUInt16LE(8)===count,"inconsistent entry count");
    zipCheck(count<=ZIP_ENTRIES&&centralSize<=ZIP_DIRECTORY_LIMIT&&centralOffset+centralSize===centralEnd,"central directory bounds or entry limit");
    let cursor=centralOffset,total=0,manifest=false;const entries=[],names=new Set();
    for(let i=0;i<count;i++){
      const c=await zipRead(fd,cursor,46,centralEnd);zipCheck(c.readUInt32LE(0)===0x02014b50,"bad central header");
      const flags=c.readUInt16LE(8),method=c.readUInt16LE(10),crc=c.readUInt32LE(16),nl=c.readUInt16LE(28),xl=c.readUInt16LE(30),cl=c.readUInt16LE(32);
      zipCheck(!(flags&0x2041)&&(method===0||method===8)&&c.readUInt16LE(34)===0,"encrypted, multi-disk or unsupported compression");
      let compressed=c.readUInt32LE(20),plain=c.readUInt32LE(24),local=c.readUInt32LE(42);
      const data=await zipRead(fd,cursor+46,nl+xl+cl,centralEnd);cursor+=46+data.length;
      const name=data.subarray(0,nl),key=name.toString("hex");
      zipCheck(nl>0&&!name.includes(0)&&!names.has(key),"empty or duplicate entry");names.add(key);
      const z=zipExtra64(data.subarray(nl,nl+xl),[plain===ZIP32,compressed===ZIP32,local===ZIP32]);
      plain=z[0]??plain;compressed=z[1]??compressed;local=z[2]??local;
      total+=plain;zipCheck(total<=ZIP_LIMIT&&(method!==0||plain===compressed),"uncompressed size limit or stored size mismatch");
      const l=await zipRead(fd,local,30,centralOffset);
      zipCheck(l.readUInt32LE(0)===0x04034b50&&l.readUInt16LE(6)===flags&&l.readUInt16LE(8)===method,"local header mismatch");
      const ln=l.readUInt16LE(26),lx=l.readUInt16LE(28),localData=await zipRead(fd,local+30,ln+lx,centralOffset);
      zipCheck(localData.subarray(0,ln).equals(name),"local filename mismatch");
      if(!(flags&8)){
        let lc=l.readUInt32LE(18),lp=l.readUInt32LE(22);
        const zz=zipExtra64(localData.subarray(ln),[lp===ZIP32,lc===ZIP32]);lp=zz[0]??lp;lc=zz[1]??lc;
        zipCheck(l.readUInt32LE(14)===crc&&lc===compressed&&lp===plain,"local CRC or size mismatch");
      }
      const start=local+30+ln+lx,end=start+compressed;
      zipCheck(end<=centralOffset,"entry data out of bounds");
      if(name.equals(Buffer.from("AndroidManifest.xml"))&&plain>0)manifest=true;
      entries.push({name:name.toString("utf8"),local,start,end,compressed,plain,method,crc});
    }
    zipCheck(cursor===centralEnd,"central directory size mismatch");
    entries.sort((a,b)=>a.local-b.local);
    for(let i=1;i<entries.length;i++)zipCheck(entries[i-1].end<=entries[i].local,"overlapping entries");
    if(requireManifest)zipCheck(manifest,"AndroidManifest.xml missing or empty");
    for(const entry of entries){
      let bytes=0,crc=0;const hashes=hashEntries?{sha1:createHash("sha1"),sha256:createHash("sha256")}:null;
      const sink=new Writable({write(chunk,enc,done){bytes+=chunk.length;if(bytes>entry.plain)return done(new Error("Invalid ZIP: uncompressed size exceeded"));crc=zipCrc32(chunk,crc);if(hashes)for(const h of Object.values(hashes))h.update(chunk);done()}});
      const source=entry.compressed?createReadStream(path,{start:entry.start,end:entry.end-1}):Readable.from([]);
      if(entry.method===8){const inflate=zlib.createInflateRaw();await pipeline(source,inflate,sink);zipCheck(inflate.bytesWritten===entry.compressed,"compressed size mismatch")}
      else await pipeline(source,sink);
      zipCheck(bytes===entry.plain&&crc===entry.crc,"CRC32 or uncompressed size mismatch");
      if(hashes)for(const [algorithm,h] of Object.entries(hashes))entry[algorithm]=h.digest("hex");
    }
    return entries.map(({name,plain,crc,sha1,sha256})=>({name,size:plain,crc,...(hashEntries?{sha1,sha256}:{})}));
  }finally{await fd.close()}
}
export async function verifyZip(path,{requireManifest=false,hashEntries=false}={}){return scanZip(path,requireManifest,hashEntries)}
function put64(b,p,n){b.writeBigUInt64LE(BigInt(n),p)}
function extra64(values){if(!values.length)return Buffer.alloc(0);const b=Buffer.alloc(4+8*values.length);b.writeUInt16LE(1);b.writeUInt16LE(8*values.length,2);values.forEach((v,i)=>put64(b,4+8*i,v));return b}
export async function writeStoredZip(path,files){
  zipCheck(files.length>0&&files.length<=ZIP_ENTRIES,"entry count limit");
  const fd=await open(path,"wx");let offset=0,success=false;const central=[],names=new Set();
  async function write(b){let p=0;while(p<b.length){const r=await fd.write(b,p,b.length-p,offset);zipCheck(r.bytesWritten>0,"write failed");p+=r.bytesWritten;offset+=r.bytesWritten;zipCheck(offset<=ZIP_LIMIT,"archive size limit")}}
  try{
    for(const file of files){
      const name=Buffer.from(file.name,"utf8");zipCheck(name.length>0&&name.length<=ZIP16&&!file.name.includes("/")&&!file.name.includes("\\")&&!file.name.includes("\0")&&file.name!=="."&&file.name!==".."&&!names.has(file.name),"unsafe or duplicate output entry");names.add(file.name);
      const memory=Buffer.isBuffer(file.data)?file.data:null,source=()=>memory?Readable.from([memory]):createReadStream(file.path);
      let size=0,crc=0;for await(const chunk of source()){size+=chunk.length;zipCheck(size<=ZIP_LIMIT,"entry size limit");crc=zipCrc32(chunk,crc)}
      const local=offset,large=size>=ZIP32,far=local>=ZIP32,lx=extra64(large?[size,size]:[]),cx=extra64([...(large?[size,size]:[]),...(far?[local]:[])]);
      const l=Buffer.alloc(30);l.writeUInt32LE(0x04034b50);l.writeUInt16LE(large?45:20,4);l.writeUInt16LE(0x800,6);l.writeUInt16LE(33,12);l.writeUInt32LE(crc,14);l.writeUInt32LE(large?ZIP32:size,18);l.writeUInt32LE(large?ZIP32:size,22);l.writeUInt16LE(name.length,26);l.writeUInt16LE(lx.length,28);
      await write(l);await write(name);await write(lx);
      let actual=0,actualCrc=0;for await(const chunk of source()){actual+=chunk.length;actualCrc=zipCrc32(chunk,actualCrc);await write(chunk)}zipCheck(actual===size&&actualCrc===crc,"input changed during packaging");
      const c=Buffer.alloc(46);c.writeUInt32LE(0x02014b50);c.writeUInt16LE(45,4);c.writeUInt16LE(large||far?45:20,6);c.writeUInt16LE(0x800,8);c.writeUInt16LE(33,14);c.writeUInt32LE(crc,16);c.writeUInt32LE(large?ZIP32:size,20);c.writeUInt32LE(large?ZIP32:size,24);c.writeUInt16LE(name.length,28);c.writeUInt16LE(cx.length,30);c.writeUInt32LE(far?ZIP32:local,42);central.push(c,name,cx);
    }
    const start=offset;for(const b of central)await write(b);zipCheck(offset-start<=ZIP_DIRECTORY_LIMIT,"central directory size limit");const length=offset-start,count=files.length,large=count>=ZIP16||start>=ZIP32||length>=ZIP32;
    if(large){
      const p=offset,z=Buffer.alloc(56);z.writeUInt32LE(0x06064b50);put64(z,4,44);z.writeUInt16LE(45,12);z.writeUInt16LE(45,14);put64(z,24,count);put64(z,32,count);put64(z,40,length);put64(z,48,start);await write(z);
      const loc=Buffer.alloc(20);loc.writeUInt32LE(0x07064b50);put64(loc,8,p);loc.writeUInt32LE(1,16);await write(loc);
    }
    const e=Buffer.alloc(22);e.writeUInt32LE(0x06054b50);e.writeUInt16LE(large?ZIP16:count,8);e.writeUInt16LE(large?ZIP16:count,10);e.writeUInt32LE(large?ZIP32:length,12);e.writeUInt32LE(large?ZIP32:start,16);await write(e);success=true;
  }finally{await fd.close();if(!success)await rm(path,{force:true})}
}
async function valid(p,f){
  try{const s=await stat(p);if(!s.isFile()||s.size<=0||(f.size&&s.size!==f.size))return false;
    if(f.digest&&await fileHash(p,f.digest.algorithm)!==f.digest.hex)return false;
    if(f.kind==="apk")await verifyZip(p,{requireManifest:true});
    else if(!f.size&&!f.digest)return false;
    return true
  }catch{return false}
}
async function atomic(p,value){const temp=p+"."+webcrypto.randomUUID()+".tmp";try{await writeFile(temp,value,{mode:0o600,flag:"wx"});await rename(temp,p)}finally{await rm(temp,{force:true})}}
export function validRange(value,offset){const m=String(value||"").match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/);return Boolean(m&&Number(m[1])===offset&&Number(m[2])>=offset)}
async function openTransfer(store,url,offset,{googleDirect=false}={}){
  for(let i=0;i<6;i++){
    if(googleDirect){if(store!=="google-play"||!trustedGoogleCdn(url,i>0))throw new TransferError("Untrusted Google CDN redirect",409);}
    else url=secureUrl(url,store);
    let response;try{response=await fetch(url,{headers:offset?{Range:`bytes=${offset}-`}:{},redirect:"manual",signal:AbortSignal.timeout(1800000)})}catch{throw new TransferError("Download connection failed")}
    if([301,302,303,307,308].includes(response.status)){const loc=response.headers.get("location");await response.body?.cancel();if(!loc)throw new TransferError("Invalid redirect");url=new URL(loc,url).href;continue}
    if(!response.ok||!response.body){await response.body?.cancel();throw new TransferError(`Download HTTP ${response.status}`,response.status,retryAfter(response))}
    return response
  }
  throw new TransferError("Too many download redirects")
}
async function transfer(result,file,folder){
  const p=join(folder,file.name),part=p+".part",identity=part+".json",key=fileIdentity(result.store,result.app,file),verified=p+".verified.json";
  if(await exists(p)&&await readFile(verified,"utf8").catch(()=>"")===key&&await valid(p,file)){console.log("  SKIP",file.name);return p}
  if(await readFile(identity,"utf8").catch(()=>"")!==key)await rm(part,{force:true});await atomic(identity,key);
  let offset=await exists(part)?(await stat(part)).size:0;
  if(file.size&&offset>=file.size){if(await valid(part,file)){await rename(part,p);await atomic(verified,key);await rm(identity,{force:true});return p}await rm(part,{force:true});offset=0}
  console.log("  GET",file.name,offset?`(resume ${offset} bytes)`:"");
  let response;
  try{
    if(file.directUrl&&result.store==="google-play"){
      try{response=await openTransfer(result.store,file.directUrl,offset,{googleDirect:true});}
      catch(e){if(!transportError(e))throw e;console.warn("  Direct CDN unavailable; using configured delivery transport");}
    }
    if(!response)response=await openTransfer(result.store,file.url,offset);
  }catch(e){if(e.status===416){await rm(part,{force:true});}throw e}
  if(offset&&response.status===206){if(!validRange(response.headers.get("content-range"),offset)){await response.body.cancel();await rm(part,{force:true});throw new TransferError("Incorrect Content-Range")}}
  else if(response.status===200)offset=0;
  else if(response.status===206&&!validRange(response.headers.get("content-range"),0)){await response.body.cancel();throw new TransferError("Incorrect initial Content-Range")}
  await pipeline(Readable.fromWeb(response.body),createWriteStream(part,{flags:offset?"a":"w",mode:0o600}));
  if(!(await valid(part,file))){await rm(part,{force:true});throw new TransferError("APK/file integrity or size mismatch")}
  await rename(part,p);await atomic(verified,key);await rm(identity,{force:true});return p
}
function bundleMetadata(result){
  return Buffer.from(JSON.stringify({label:result.app.name,version_name:result.app.versionName||"",version_code:result.app.versionCode||0},null,2));
}
async function archive(result,folder,paths){
  if(result.format!=="apks")return null;
  const apk=paths.filter((p,i)=>result.files[i].kind==="apk"),out=join(folder,"bundle.apks"),temp=join(folder,"bundle."+webcrypto.randomUUID()+".tmp");
  try{
    await writeStoredZip(temp,[...apk.map(path=>({name:basename(path),path})),{name:"meta.sai_v1.json",data:bundleMetadata(result)}]);
    const entries=await verifyZip(temp);
    if(entries.length!==apk.length+1||!entries.some(e=>e.name==="meta.sai_v1.json"))throw new Error("Incomplete APKS");
    await rename(temp,out);return out;
  }finally{await rm(temp,{force:true})}
}
export function outputStem(result,opts={}){
  const app=result.app,version=(app.versionName||"version")+(app.versionCode?"-"+app.versionCode:"");
  const profile=result.store==="google-play"?[result.arch||"arm64-v8a",opts.country||result.storefront||"auto",opts.locale||"ru-RU",opts.density||"default"]:
    result.store==="appgallery"?[result.requestedRegion||"auto",result.storefront||"unknown"]:[];
  const raw=[app.packageName,version,result.store,...profile].join("-");
  const clean=raw.replace(/[^A-Za-z0-9._-]/g,"_").replace(/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?=\.)/i,"_$1");
  return clean===raw&&clean.length<=180?clean:clean.slice(0,160)+"-"+sha(raw).slice(0,16);
}
export function outputPaths(result,root,opts={}){
  const stem=outputStem(result,opts),workRoot=join(root,".apk-downloader-work");
  return {stem,workRoot,folder:opts["keep-files"]?join(root,stem+".parts"):join(workRoot,sha(stem)),final:join(root,stem+"."+result.format)};
}
async function checkedDirectory(path){
  await mkdir(path,{recursive:true});
  if(!(await lstat(path)).isDirectory())throw new TransferError("Work directory must not be a symbolic link",400);
}
async function removeEmpty(path){try{await rmdir(path)}catch(e){if(!["ENOENT","ENOTEMPTY","EEXIST"].includes(e.code))throw e}}
async function existingOutputMatches(path,result){
  // Without an upstream content hash, filename/version and CRC alone cannot establish identity.
  try{
    if(!await exists(path))return false;
    const files=result.files.filter(f=>f.kind==="apk");
    if(!files.every(f=>f.digest))return false;
    if(result.format==="apk")return valid(path,files[0]);
    const entries=await verifyZip(path,{hashEntries:true});
    if(entries.length!==files.length+1)return false;
    const meta=entries.find(e=>e.name==="meta.sai_v1.json");
    if(!meta||meta.sha256!==sha(bundleMetadata(result)))return false;
    return files.every(f=>{const entry=entries.find(e=>e.name===f.name);return entry&&(!f.size||entry.size===f.size)&&entry[f.digest.algorithm]===f.digest.hex});
  }catch{return false}
}
export async function download(adapter,pkg,root,store,opts={}){
  for(let attempt=0;attempt<4;attempt++){
    try{
      const r=await adapter.resolve(pkg);confirmIdentifier(store,r.app,pkg);
      const {stem,workRoot,folder,final}=outputPaths(r,root,opts),extra=r.files.filter(f=>f.kind!=="apk");
      if(!opts["keep-files"]&&extra.length===0&&await existingOutputMatches(final,r)){
        console.log("  SKIP",basename(final));return final;
      }
      if(!opts["keep-files"])await checkedDirectory(workRoot);
      await checkedDirectory(folder);
      const paths=[];for(const f of r.files)paths.push(await transfer(r,f,folder));
      const bundle=await archive(r,folder,paths),primary=bundle||paths[r.files.findIndex(f=>f.kind==="apk")];
      if(!primary)throw new Error("No final APK/APKS");
      if(opts["keep-files"]){
        const kept=bundle?join(folder,stem+".apks"):primary;
        if(bundle)await rename(bundle,kept);
        const manifest={...r,files:await Promise.all(r.files.map(async(f,i)=>({name:f.name,size:(await stat(paths[i])).size,sha256:await fileHash(paths[i],"sha256"),kind:f.kind}))),zipIntegrity:true,publisherSignatureVerified:false};
        await atomic(join(folder,"delivery.json"),JSON.stringify(manifest,null,2)+"\n");
        console.log("  SAVED",kept);return kept;
      }
      // Required non-APK assets must not be discarded. Keep them separately with the same profile.
      for(const f of extra){
        const i=r.files.indexOf(f),source=paths[i],target=join(root,stem+"-"+f.name),tmp=join(folder,"asset-"+webcrypto.randomUUID()+".tmp");
        try{await pipeline(createReadStream(source),createWriteStream(tmp,{flags:"wx"}));await rename(tmp,target)}finally{await rm(tmp,{force:true})}
      }
      // Publish only verified artifacts. Failed/interrupted transfers remain resumable.
      await rename(primary,final);
      await rm(folder,{recursive:true,force:true});await removeEmpty(workRoot);
      console.log("  SAVED",basename(final));return final;
    }catch(e){if(attempt===3||[400,401,403,404,409,422].includes(e.status))throw e;const delay=Math.max(e.retryAfter||0,Math.min(30,(e.status===429?10:2)*2**attempt));console.warn("  RETRY",cleanError(e),"in "+delay+"s");await sleep(delay*1000)}
  }
}
function help(store){const filename=store==="google-play"?"download_googleplay.mjs":`download_${store}.mjs`;return `APK Downloader / ${store}
Node.js 22+ only. Windows, macOS, Linux; no external ZIP tools or npm packages.

  node ${filename} [download] PACKAGE [PACKAGE ...] [--output DIR]
  node ${filename} --file packages.txt
  node ${filename} --failed
  node ${filename} search "app name"
  node ${filename} details PACKAGE
  node ${filename} resolve PACKAGE
  node ${filename} health [--fallback-worker URL]

--file, -f FILE        Read packages (repeatable); # comments, whitespace/comma/semicolon
--output, -o DIR       Output directory (default: current working directory)
--failed               Retry packages from failed-<store>.txt (only present for pending/failed work)
--keep-files           Keep individual APKs and metadata in a .parts folder (opt-in)
--transport MODE       auto (direct-first), direct (no Worker), worker (forced), fallback (mirrors first)
--worker URL           Override primary Worker origin (HTTPS or localhost)
--fallback-worker URL  Fallback Worker mirror(s) (repeatable or comma-separated; env APK_FAMILY_FALLBACK_WORKERS)
--arch PROFILE         Google Play: arm64 (default), armv7, x86_64, x86, tv
--country CC           Google Play: RU, DE, US, GB, IN (default automatic)
--region SERVER        AppGallery: auto, eu, ru, cn, asia (server, not account country)
AppGallery also accepts C-IDs and official HTTPS links for details, resolve and download.
--locale LOCALE        Google Play: default ru-RU
--density DPI          Google Play: optional screen density
--help, -h             Show help

Default: one final APK or APKS per package/version/store/profile directly in the current directory. Required OBB assets remain separate. Completed work files are removed; existing legacy directories are not modified.
Without packages, read a list from stdin (pipe or paste and EOF).
resolve returns JSON with temporary delivery URLs; do not share or persist them.
APK ZIP/size/hash verification is not independent publisher signature verification.`}
export function parseCli(argv){
  const {values,positionals}=parseArgs({args:argv,allowPositionals:true,options:{help:{type:"boolean",short:"h"},file:{type:"string",short:"f",multiple:true},output:{type:"string",short:"o",default:"."},failed:{type:"boolean"},"keep-files":{type:"boolean"},transport:{type:"string",default:"auto"},worker:{type:"string",default:""},"fallback-worker":{type:"string",multiple:true},arch:{type:"string",default:"arm64"},country:{type:"string",default:""},region:{type:"string",default:"auto"},locale:{type:"string",default:"ru-RU"},density:{type:"string",default:""}}});
  let command="download",args=[...positionals];if(["download","search","details","resolve","health"].includes(args[0]))command=args.shift();
  if(!TRANSPORTS.includes(values.transport))throw new Error("Invalid transport: use auto, direct, worker or fallback");
  if(values.worker&&!normalizeWorkerOrigin(values.worker))throw new Error("Invalid --worker origin (must be HTTPS or localhost)");
  values.region=values.region.toLowerCase();if(!["auto","eu","ru","cn","asia"].includes(values.region))throw new Error("Invalid AppGallery regional server");
  values.country=values.country.toUpperCase();if(!ARCHES.includes(values.arch)||!["","RU","DE","US","GB","IN"].includes(values.country)||!/^[a-z]{2}(?:-[A-Z]{2})?$/.test(values.locale)||!/^$|^\d{2,4}$/.test(values.density))throw new Error("Invalid device profile");
  return{command,args,values}
}
async function checkHealth(store,values,fetcher=fetch){
  const origins=workerOriginsFor(store,values);
  const probes=await Promise.all(origins.map(async origin=>{
    const started=Date.now();
    try{
      const r=await fetcher(`${origin}/api/health`,{headers:{Accept:"application/json"},signal:AbortSignal.timeout(8000)});
      const latencyMs=Date.now()-started;
      let data=null;try{data=await r.json()}catch{}
      return {origin,ok:Boolean(r.ok&&data?.ok===true),status:r.status,latencyMs,data};
    }catch(e){
      return {origin,ok:false,status:0,latencyMs:Date.now()-started,error:cleanError(e)};
    }
  }));
  const healthy=probes.find(p=>p.ok);
  return {store,transport:values.transport,ok:Boolean(healthy),activeOrigin:healthy?.origin||null,probes};
}
export async function run(store,sources,argv=process.argv.slice(2),adapterOverride=null){
  try{
    const {command,args,values}=parseCli(argv);
    if(values.help){console.log(help(store));return}
    if(command==="health"){const report=await checkHealth(store,values);console.log(JSON.stringify(report,null,2));if(!report.ok)process.exitCode=1;return}
    if(store!=="appgallery"&&values.region!=="auto")throw new Error("--region is specific to AppGallery; Google Play uses --country");
    if(store==="appgallery"&&values.country)throw new Error("AppGallery uses --region (server), not --country");
    const adapter=adapterOverride||createAdapter(store,values,sources);
    if(command==="search"){const q=args.join(" ").trim();if(!q||q.length>300)throw new Error("Specify a valid search query");console.log(JSON.stringify(await adapter.search(q),null,2));return}
    if(command==="details"||command==="resolve"){if(args.length!==1)throw new Error("Specify one exact app identifier");if(store==="appgallery")appGalleryIdentifier(args[0]);else if(!PACKAGE.test(args[0]))throw new Error("Specify an exact Android package name");console.log(JSON.stringify(await adapter[command](args[0]),null,2));return}
    const root=resolve(values.output),report=join(root,"failed-"+store+".txt");
    let list=args.flatMap(arg=>storeInputs(store,arg));
    for(const f of values.file||[])list.push(...storeInputs(store,await readFile(f,"utf8")));
    const previous=await readFile(report,"utf8").catch(e=>{if(e.code==="ENOENT")return "";throw e});
    const prior=storeInputs(store,previous);
    if(prior.some(p=>!PACKAGE.test(p)&&!(store==="appgallery"&&AG_ID.test(p))))throw new Error("Existing failure report is not a package list; use another --output directory");
    if(values.failed){list.push(...prior);if(!list.length){console.log("No failed packages.");return}}
    if(!list.length&&!values.file&&!values.failed){if(process.stdin.isTTY)console.log("Paste package names, then "+(process.platform==="win32"?"Ctrl-Z, Enter":"Ctrl-D")+" (EOF):");let chunks=[];for await(const c of process.stdin)chunks.push(c);list.push(...storeInputs(store,Buffer.concat(chunks).toString("utf8")))}
    list=[...new Set(list)];if(!list.length)throw new Error("No package names");if(list.some(p=>!PACKAGE.test(p)&&!(store==="appgallery"&&AG_ID.test(p))))throw new Error("Invalid app identifier");
    await mkdir(root,{recursive:true});let failed=[...new Set(prior.filter(p=>!list.includes(p)))],success=0;
    async function savePending(pending){if(pending.length)await atomic(report,[...new Set(pending)].join("\n")+"\n");else await rm(report,{force:true})}
    for(const[i,pkg]of list.entries()){
      await savePending([...failed,...list.slice(i)]);console.log(`\n[${i+1}/${list.length}] ${pkg}`);
      try{await download(adapter,pkg,root,store,values);success++;console.log("  OK",pkg)}catch(e){failed.push(pkg);console.error("  FAILED",cleanError(e))}
      await savePending([...failed,...list.slice(i+1)]);
      if(i+1<list.length)await sleep(1000)
    }
    console.log(`Success: ${success}/${list.length}; failed: ${list.length-success}; output: ${root}`);if(success!==list.length)process.exitCode=1
  }catch(e){console.error(cleanError(e));process.exitCode=1}
}

// Embedded, exact browser protocol sources (Google Play only).
const PLAY_SOURCES = [["api-patch.js","(() => {\n  \"use strict\";\n\n  const VERSION = \"20261209-2\";\n  const WORKER_ORIGIN = \"https://google-play-downloader.basil-as.workers.dev\";\n  const nativeFetch = window.fetch.bind(window);\n  const COUNTRY_MCC = Object.freeze({\n    US: [\"310\", \"38\"], IN: [\"404\", \"20\"], GB: [\"234\", \"30\"],\n    DE: [\"262\", \"01\"], RU: [\"250\", \"01\"]\n  });\n  const PROFILE_SIGNATURE_KEY = \"gpd:play-auth-profile\";\n\n  let profileOptions = { locale: \"ru-RU\", density: \"\", country: \"\" };\n\n  function clearAuthCache() {\n    try {\n      Object.keys(localStorage).filter(key => key.startsWith(\"gpd:play-auth:v1:\")).forEach(key => localStorage.removeItem(key));\n    } catch {}\n  }\n\n  function clearCachesForVersion() {\n    try {\n      const versionKey = \"gpd:transport-version\";\n      if (localStorage.getItem(versionKey) !== VERSION) {\n        clearAuthCache();\n        localStorage.removeItem(PROFILE_SIGNATURE_KEY);\n        localStorage.setItem(versionKey, VERSION);\n      }\n      Object.keys(sessionStorage)\n        .filter(key => key.startsWith(\"gpd:search:\"))\n        .forEach(key => sessionStorage.removeItem(key));\n    } catch {}\n  }\n  clearCachesForVersion();\n\n  const RETRYABLE_HTTP = new Set([408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526]);\n  const circuitState = new Map();\n  let memoryMode = null;\n  let memoryFallbacks = null;\n  let lastActiveOrigin = null;\n\n  function normalizeOrigin(value) {\n    const raw = String(value || \"\").trim();\n    if (!raw) return null;\n    try {\n      const u = new URL(raw);\n      const local = u.hostname === \"localhost\" || u.hostname === \"127.0.0.1\";\n      if ((u.protocol !== \"https:\" && !(u.protocol === \"http:\" && local)) || u.username || u.password) return null;\n      return u.origin;\n    } catch { return null; }\n  }\n  function parseOriginList(value) {\n    const items = Array.isArray(value) ? value : String(value || \"\").split(/[\\s,;]+/);\n    const out = [];\n    for (const item of items) {\n      const origin = normalizeOrigin(item);\n      if (origin && !out.includes(origin)) out.push(origin);\n    }\n    return out;\n  }\n  function getTransportMode() {\n    if (memoryMode) return memoryMode;\n    try {\n      const stored = localStorage.getItem(\"apk-family:google-play:mode\") || \"\";\n      if ([\"auto\", \"direct\", \"worker\", \"fallback\"].includes(stored)) return stored;\n    } catch {}\n    return \"auto\";\n  }\n  function setTransportMode(next) {\n    if (![\"auto\", \"direct\", \"worker\", \"fallback\"].includes(next)) throw new Error(\"Unknown transport mode\");\n    memoryMode = next;\n    try { localStorage.setItem(\"apk-family:google-play:mode\", next); } catch {}\n    circuitState.clear();\n    return next;\n  }\n  function getFallbackOrigins() {\n    const list = [];\n    if (memoryFallbacks) list.push(...memoryFallbacks);\n    else {\n      try { list.push(...parseOriginList(localStorage.getItem(\"apk-family:google-play:fallbacks\") || \"\")); } catch {}\n    }\n    try {\n      const urlParam = new URLSearchParams(location?.search || \"\").get(\"worker\");\n      if (urlParam) list.unshift(...parseOriginList(urlParam));\n    } catch {}\n    if (Array.isArray(window.PLAY_FALLBACK_WORKERS)) list.push(...parseOriginList(window.PLAY_FALLBACK_WORKERS));\n    return parseOriginList(list);\n  }\n  function setFallbackOrigins(value) {\n    const parsed = parseOriginList(value);\n    memoryFallbacks = parsed;\n    try {\n      if (parsed.length) localStorage.setItem(\"apk-family:google-play:fallbacks\", parsed.join(\"\\n\"));\n      else localStorage.removeItem(\"apk-family:google-play:fallbacks\");\n    } catch {}\n    circuitState.clear();\n    return parsed;\n  }\n  function isCircuitOpen(origin) {\n    const entry = circuitState.get(origin);\n    return Boolean(entry && entry.until > Date.now());\n  }\n  function markOriginSuccess(origin) {\n    circuitState.delete(origin);\n    lastActiveOrigin = origin;\n  }\n  function markOriginFailure(origin) {\n    const prev = circuitState.get(origin);\n    const failures = (prev?.failures || 0) + 1;\n    const delay = Math.min(60000, 15000 * (2 ** Math.min(failures - 1, 2)));\n    circuitState.set(origin, { failures, until: Date.now() + delay });\n  }\n  function orderedOrigins() {\n    const baseOrigin = hostname().endsWith(\".workers.dev\") ? location.origin : WORKER_ORIGIN;\n    const fallbacks = getFallbackOrigins();\n    const raw = getTransportMode() === \"fallback\" ? [...fallbacks, baseOrigin] : [baseOrigin, ...fallbacks];\n    const unique = parseOriginList(raw);\n    return [...unique.filter(o => !isCircuitOpen(o)), ...unique.filter(o => isCircuitOpen(o))];\n  }\n\n  function hostname() { return String(location?.hostname || \"\"); }\n  function mode() {\n    const host = hostname();\n    if (host.endsWith(\".workers.dev\")) return \"cloudflare-workers\";\n    if (host === \"basil-as.github.io\") return \"github-pages-via-cloudflare\";\n    if (host === \"localhost\" || host === \"127.0.0.1\") return \"local-via-cloudflare\";\n    return \"external-cloudflare\";\n  }\n  function apiOrigin() {\n    const origins = orderedOrigins();\n    if (lastActiveOrigin && origins.includes(lastActiveOrigin) && !isCircuitOpen(lastActiveOrigin)) return lastActiveOrigin;\n    return origins[0] || (hostname().endsWith(\".workers.dev\") ? location.origin : WORKER_ORIGIN);\n  }\n  function apiUrl(path, origin = apiOrigin()) { return `${origin}${path}`; }\n\n  function utf8ToB64(value) {\n    const bytes = new TextEncoder().encode(String(value));\n    let binary = \"\";\n    bytes.forEach(byte => { binary += String.fromCharCode(byte); });\n    return btoa(binary).replaceAll(\"+\", \"-\").replaceAll(\"/\", \"_\").replace(/=+$/g, \"\");\n  }\n  function encodeHeaders(headers) { return utf8ToB64(JSON.stringify(headers || {})); }\n  function parseForwardedHeaders(url) {\n    const headers = {};\n    for (const item of url.searchParams.getAll(\"reqHeaders\")) {\n      const colon = item.indexOf(\":\");\n      if (colon <= 0) continue;\n      headers[item.slice(0, colon)] = item.slice(colon + 1);\n    }\n    return headers;\n  }\n\n  function mergeProfile(body) {\n    if (!body || typeof body !== \"string\") return body;\n    try {\n      const profile = JSON.parse(body);\n      if (profileOptions.locale) {\n        const primary = profileOptions.locale;\n        const fallback = primary.toLowerCase().startsWith(\"ru\") ? \"en-US\" : \"ru-RU\";\n        profile.Locales = `${primary},${fallback}`;\n      }\n      if (profileOptions.density) profile[\"Screen.Density\"] = profileOptions.density;\n      const operator = COUNTRY_MCC[profileOptions.country];\n      if (operator) {\n        const mccMnc = `${operator[0]}${operator[1]}`;\n        profile.CellOperator = mccMnc;\n        profile.SimOperator = mccMnc;\n      } else {\n        // Auto must not silently inherit a country-specific MCC/MNC from a\n        // previous cached profile. Keep the base device values untouched.\n      }\n      return JSON.stringify(profile);\n    } catch {\n      return body;\n    }\n  }\n\n  function relayTarget(url) {\n    if (url.hostname !== \"corsproxy.io\") return null;\n    const raw = url.searchParams.get(\"url\");\n    if (!raw) return null;\n    try { return new URL(raw); } catch { return null; }\n  }\n  function isLegacyAuth(url) { return url.hostname === \"auroraoss.com\" && url.pathname === \"/api/auth\"; }\n  function isFdfe(url) { return url.hostname === \"android.clients.google.com\" && url.pathname.startsWith(\"/fdfe/\"); }\n  function applyCountry(url) {\n    if (profileOptions.country && isFdfe(url) && !url.searchParams.has(\"gl\")) url.searchParams.set(\"gl\", profileOptions.country);\n    return url;\n  }\n  function isGoogleDownload(url) {\n    const host = url.hostname.toLowerCase();\n    return url.protocol === \"https:\" && (\n      host === \"play.googleapis.com\" || host === \"android.clients.google.com\" ||\n      host.endsWith(\".googleusercontent.com\") || host.endsWith(\".ggpht.com\") || host.endsWith(\".googleapis.com\")\n    );\n  }\n\n  async function workerFetch(path, init = {}) {\n    const headers = new Headers(init.headers || {});\n    if (profileOptions.country) headers.set(\"X-Play-Country\", profileOptions.country);\n    const origins = orderedOrigins();\n    let lastError = null;\n    for (let i = 0; i < origins.length; i++) {\n      const origin = origins[i];\n      init.signal?.throwIfAborted?.();\n      const timeout = AbortSignal.timeout(30000);\n      const signal = init.signal && typeof AbortSignal.any === \"function\" ? AbortSignal.any([init.signal, timeout]) : (init.signal || timeout);\n      try {\n        const response = await nativeFetch(apiUrl(path, origin), { ...init, headers, signal, cache: \"no-store\", referrerPolicy: \"no-referrer\" });\n        if (RETRYABLE_HTTP.has(response.status) && i < origins.length - 1) {\n          markOriginFailure(origin);\n          void response.body?.cancel?.().catch(() => {});\n          continue;\n        }\n        if (response.ok || response.status < 500) markOriginSuccess(origin);\n        else markOriginFailure(origin);\n        return response;\n      } catch (error) {\n        if (init.signal?.aborted) throw error;\n        markOriginFailure(origin);\n        lastError = error;\n        if (i === origins.length - 1) throw error;\n      }\n    }\n    throw lastError || new Error(\"Google Play Worker unavailable\");\n  }\n\n  async function authFetch(body, init = {}) {\n    const headers = new Headers(init.headers || {});\n    headers.set(\"Content-Type\", \"application/json\");\n    return workerFetch(\"/api/auth\", { ...init, method: \"POST\", headers, body: mergeProfile(body) });\n  }\n\n  async function patchedFetch(input, init = {}) {\n    const sourceUrl = (() => {\n      try { return new URL(typeof input === \"string\" || input instanceof URL ? input : input.url); }\n      catch { return null; }\n    })();\n    if (!sourceUrl) return nativeFetch(input, init);\n\n    if (isLegacyAuth(sourceUrl)) return authFetch(init.body, init);\n\n    const target = relayTarget(sourceUrl);\n    if (!target) return nativeFetch(input, init);\n    const forwarded = parseForwardedHeaders(sourceUrl);\n    const headers = new Headers(init.headers || {});\n    headers.set(\"X-Play-Headers\", encodeHeaders(forwarded));\n\n    if (isLegacyAuth(target)) return authFetch(init.body, { ...init, headers });\n    if (isFdfe(target)) {\n      applyCountry(target);\n      const suffix = `${target.pathname.slice(\"/fdfe\".length)}${target.search}`;\n      return workerFetch(`/api/fdfe${suffix}`, { ...init, headers });\n    }\n    if (isGoogleDownload(target)) {\n      const params = new URLSearchParams({ url: target.href, h: encodeHeaders(forwarded) });\n      return workerFetch(`/api/download?${params}`, { method: \"GET\", headers: {} });\n    }\n    throw new Error(`Blocked legacy relay target: ${target.hostname}`);\n  }\n\n  function downloadHeaders(file) {\n    const headers = {};\n    if (Array.isArray(file?.cookies) && file.cookies.length) {\n      headers.Cookie = file.cookies.filter(item => item?.name).map(item => `${item.name}=${item.value || \"\"}`).join(\"; \");\n    }\n    return headers;\n  }\n  function downloadUrl(file, name = \"\") {\n    if (!file?.url) return \"#\";\n    const params = new URLSearchParams({ url: file.url, h: encodeHeaders(downloadHeaders(file)) });\n    if (name) params.set(\"name\", name);\n    return apiUrl(`/api/download?${params}`);\n  }\n\n  // A cookie-free delivery URL is eligible for a direct, credential-free\n  // request. Existing authorization and signed delivery are unchanged.\n  function directDownloadUrl(file) {\n    if(file?.cookies?.length||!file?.url)return null;\n    try{\n      const u=new URL(file.url),h=u.hostname;\n      if(u.protocol!==\"https:\"||u.port||u.username||u.password||!(h===\"play.googleapis.com\"||h===\"android.clients.google.com\"||h.endsWith(\".googleusercontent.com\")))return null;\n      return u.href;\n    }catch{return null;}\n  }\n  async function fetchDownload(file,{signal,forceWorker=false}={}) {\n    const modePref = getTransportMode();\n    const direct = (!forceWorker && modePref !== \"worker\") ? directDownloadUrl(file) : null;\n    const init = { cache: \"no-store\", referrerPolicy: \"no-referrer\", credentials: \"omit\" };\n    const tryDirect = async () => {\n      if (!direct) return null;\n      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 4500);\n      try {\n        const r = await nativeFetch(direct, { ...init, redirect: \"error\", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(600000), ...(signal ? [signal] : [])]) });\n        if (r.ok) return r;\n        void r.body?.cancel().catch(() => {});\n      } catch (e) { if (signal?.aborted) throw e; }\n      finally { clearTimeout(timer); }\n      return null;\n    };\n    const tryWorkers = async () => {\n      const origins = orderedOrigins();\n      const params = new URLSearchParams({ url: file.url, h: encodeHeaders(downloadHeaders(file)) });\n      if (file.name) params.set(\"name\", file.name);\n      let lastError = null;\n      for (let i = 0; i < origins.length; i++) {\n        const origin = origins[i];\n        try {\n          const r = await nativeFetch(`${origin}/api/download?${params}`, { ...init, signal: AbortSignal.any([AbortSignal.timeout(600000), ...(signal ? [signal] : [])]) });\n          if (RETRYABLE_HTTP.has(r.status) && i < origins.length - 1) {\n            markOriginFailure(origin);\n            void r.body?.cancel().catch(() => {});\n            continue;\n          }\n          if (r.ok) { markOriginSuccess(origin); return r; }\n          if (i < origins.length - 1) { void r.body?.cancel().catch(() => {}); continue; }\n          return r;\n        } catch (e) {\n          if (signal?.aborted) throw e;\n          markOriginFailure(origin);\n          lastError = e;\n        }\n      }\n      if (lastError) throw lastError;\n      return null;\n    };\n\n    if (!forceWorker && modePref === \"direct\") {\n      // Browser-first with automatic fallback to Worker if direct CDN fails\n      const directRes = await tryDirect();\n      if (directRes) return directRes;\n      const workerRes = await tryWorkers();\n      if (workerRes) return workerRes;\n      throw new Error(\"Google Play download unavailable\");\n    }\n\n    // Worker-first (auto / worker / fallback) with automatic fallback to direct CDN if all Workers fail\n    let workerError = null;\n    try {\n      const workerRes = await tryWorkers();\n      if (workerRes && workerRes.ok) return workerRes;\n      if (workerRes && !direct) return workerRes;\n      if (workerRes) void workerRes.body?.cancel().catch(() => {});\n    } catch (e) {\n      if (signal?.aborted) throw e;\n      workerError = e;\n    }\n    if (direct) {\n      const directRes = await tryDirect();\n      if (directRes) return directRes;\n    }\n    throw workerError || new Error(\"Google Play download unavailable\");\n  }\n  function profileSignature(value) {\n    return `${value.country}|${value.locale}|${value.density}`;\n  }\n  function setProfileOptions(next = {}) {\n    const normalized = {\n      locale: String(next.locale || \"ru-RU\"),\n      density: next.density ? String(next.density) : \"\",\n      country: String(next.country || \"\").trim().toUpperCase()\n    };\n    const signature = profileSignature(normalized);\n    let persisted = \"\";\n    try { persisted = localStorage.getItem(PROFILE_SIGNATURE_KEY) || \"\"; } catch {}\n    const changed = signature !== profileSignature(profileOptions) || signature !== persisted;\n    profileOptions = normalized;\n    if (changed) clearAuthCache();\n    try { localStorage.setItem(PROFILE_SIGNATURE_KEY, signature); } catch {}\n    return changed;\n  }\n\n  async function probeOrigins() {\n    const origins = orderedOrigins();\n    return Promise.all(origins.map(async origin => {\n      const started = Date.now();\n      try {\n        const response = await nativeFetch(apiUrl(\"/api/health\", origin), { cache: \"no-store\", referrerPolicy: \"no-referrer\", signal: AbortSignal.timeout(8000) });\n        const latencyMs = Date.now() - started;\n        let data = null;\n        try { data = await response.json(); } catch {}\n        const ok = Boolean(response.ok && data?.ok === true);\n        if (ok) markOriginSuccess(origin);\n        else if (RETRYABLE_HTTP.has(response.status)) markOriginFailure(origin);\n        return { origin, ok, status: response.status, latencyMs, data };\n      } catch (error) {\n        markOriginFailure(origin);\n        return { origin, ok: false, status: 0, latencyMs: Date.now() - started, error: error?.message || String(error) };\n      }\n    }));\n  }\n\n  async function health() {\n    const origins = orderedOrigins();\n    let last = { ok: false, authMode: \"unreachable\" };\n    for (const origin of origins) {\n      try {\n        const response = await nativeFetch(apiUrl(\"/api/health\", origin), { cache: \"no-store\", referrerPolicy: \"no-referrer\", signal: AbortSignal.timeout(8000) });\n        if (!response.ok) {\n          markOriginFailure(origin);\n          last = { ok: false, status: response.status, authMode: \"unknown\" };\n          continue;\n        }\n        const data = await response.json();\n        if (data?.ok) {\n          markOriginSuccess(origin);\n          return { ...data, activeOrigin: origin, fallbackCount: getFallbackOrigins().length };\n        }\n        last = data || last;\n      } catch (error) {\n        markOriginFailure(origin);\n        last = { ok: false, authMode: \"unreachable\", error: error?.message || String(error) };\n      }\n    }\n    return last;\n  }\n\n  const familyControl = Object.freeze({\n    getMode: getTransportMode,\n    setMode: setTransportMode,\n    getFallbacks: getFallbackOrigins,\n    setFallbacks: setFallbackOrigins,\n    orderedWorkerOrigins: orderedOrigins,\n    activeOrigin: apiOrigin,\n    probeOrigins,\n    reset: () => { circuitState.clear(); lastActiveOrigin = null; }\n  });\n\n  window.fetch = patchedFetch;\n  window.ApkFamilyTransport = familyControl;\n  window.PlayTransport = Object.freeze({\n    version: VERSION,\n    workerOrigin: WORKER_ORIGIN,\n    getMode: mode,\n    getTransportMode,\n    setTransportMode,\n    getFallbackOrigins,\n    setFallbackOrigins,\n    probeOrigins,\n    getApiOrigin: apiOrigin,\n    isConfigured: () => Boolean(apiOrigin()),\n    authUrl: () => apiUrl(\"/api/auth\"),\n    health,\n    downloadUrl,\n    directDownloadUrl,\n    fetchDownload,\n    setProfileOptions,\n    clearAuthCache,\n    nativeFetch\n  });\n})();\n"],["js/play-client.js","(function (root, factory) {\n  const api = factory();\n  if (typeof module === 'object' && module.exports) module.exports = api;\n  if (root) root.GooglePlayClient = api;\n})(typeof globalThis !== 'undefined' ? globalThis : this, function () {\n  'use strict';\n\n  const DISPENSER_URL = 'https://auroraoss.com/api/auth';\n  const FDFE = 'https://android.clients.google.com/fdfe';\n  const RELAY = 'https://corsproxy.io/';\n  const AUTH_CACHE_PREFIX = 'gpd:play-auth:v1:';\n  const AUTH_TTL_MS = 20 * 60 * 1000;\n  const REQUEST_TIMEOUT_MS = 22000;\n  const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z][A-Za-z0-9_]*)+$/;\n\n  const BASE_PROFILE = Object.freeze({\n    UserReadableName: 'Browser Google Play Client',\n    'Build.HARDWARE': 'tegu', 'Build.RADIO': 'g5300t', 'Build.BOOTLOADER': 'tegu',\n    'Build.FINGERPRINT': 'google/tegu/tegu:15/BD4A.250405.003/13238919:user/release-keys',\n    'Build.BRAND': 'google', 'Build.DEVICE': 'tegu', 'Build.VERSION.SDK_INT': '35',\n    'Build.VERSION.RELEASE': '15', 'Build.MODEL': 'Pixel 9a', 'Build.MANUFACTURER': 'Google',\n    'Build.PRODUCT': 'tegu', 'Build.ID': 'BD4A.250405.003', 'Build.TYPE': 'user', 'Build.TAGS': 'release-keys',\n    'Screen.Density': '420', 'Screen.Width': '1080', 'Screen.Height': '2424', Locales: 'en-US,ru-RU',\n    SharedLibraries: 'android.ext.shared,android.test.base,android.test.mock,android.test.runner,com.android.future.usb.accessory,com.android.location.provider,com.google.android.gms,javax.obex,org.apache.http.legacy',\n    Features: 'android.hardware.audio.output,android.hardware.bluetooth,android.hardware.bluetooth_le,android.hardware.camera,android.hardware.camera.autofocus,android.hardware.camera.flash,android.hardware.camera.front,android.hardware.faketouch,android.hardware.fingerprint,android.hardware.location,android.hardware.location.gps,android.hardware.location.network,android.hardware.microphone,android.hardware.nfc,android.hardware.screen.landscape,android.hardware.screen.portrait,android.hardware.sensor.accelerometer,android.hardware.sensor.compass,android.hardware.sensor.gyroscope,android.hardware.sensor.light,android.hardware.sensor.proximity,android.hardware.telephony,android.hardware.touchscreen,android.hardware.touchscreen.multitouch,android.hardware.usb.host,android.hardware.wifi,android.hardware.wifi.direct,android.software.app_widgets,android.software.backup,android.software.home_screen,android.software.input_methods,android.software.live_wallpaper,android.software.print,android.software.webview',\n    'GSF.version': '251333035', 'Vending.version': '84582130', 'Vending.versionString': '45.8.21-31 [0] [PR] 747433787',\n    Roaming: 'mobile-notroaming', TimeZone: 'UTC', CellOperator: '310', SimOperator: '38', Client: 'android-google',\n    'GL.Version': '196610', 'GL.Extensions': 'GL_OES_EGL_image,GL_OES_EGL_image_external,GL_OES_EGL_sync,GL_OES_framebuffer_object,GL_OES_rgb8_rgba8,GL_OES_texture_npot,GL_OES_vertex_array_object',\n    HasHardKeyboard: 'false', HasFiveWayNavigation: 'false', TouchScreen: '3', Keyboard: '1', Navigation: '1', ScreenLayout: '2'\n  });\n\n  const ARCH = Object.freeze({\n    arm64: { platforms: 'arm64-v8a,armeabi-v7a,armeabi', name: 'ARM64' },\n    armv7: { platforms: 'armeabi-v7a,armeabi', name: 'ARMv7' },\n    x86_64: { platforms: 'x86_64,x86', name: 'x86_64' },\n    x86: { platforms: 'x86', name: 'x86' },\n    tv: { platforms: 'arm64-v8a,armeabi-v7a', name: 'Android TV', tv: true }\n  });\n\n  function profileFor(arch) {\n    const cfg = ARCH[arch] || ARCH.arm64;\n    return { ...BASE_PROFILE, UserReadableName: `Browser ${cfg.name}`, Platforms: cfg.platforms,\n      'Build.SUPPORTED_ABIS': cfg.platforms,\n      Features: cfg.tv ? `${BASE_PROFILE.Features},android.hardware.type.television,android.software.leanback` : BASE_PROFILE.Features };\n  }\n\n  function extractPackage(input) {\n    const value = String(input || '').trim();\n    if (PACKAGE_RE.test(value)) return value;\n    try { const url=new URL(value); if(url.protocol!=='https:'||url.hostname!=='play.google.com'||url.pathname!=='/store/apps/details')return '';const id=url.searchParams.get('id');return id&&PACKAGE_RE.test(id)?id:''; } catch { return ''; }\n  }\n\n  function timeoutSignal(ms, externalSignal) {\n    const controller = new AbortController();\n    const timer = setTimeout(() => controller.abort(new DOMException('Timeout', 'AbortError')), ms);\n    const abort = () => controller.abort(externalSignal?.reason);\n    if (externalSignal) { if (externalSignal.aborted) abort(); else externalSignal.addEventListener('abort', abort, { once: true }); }\n    return { signal: controller.signal, clear: () => { clearTimeout(timer); externalSignal?.removeEventListener('abort', abort); } };\n  }\n\n  function relayUrl(target, forwardedHeaders = {}) {\n    const url = new URL(RELAY); url.searchParams.set('url', target);\n    for (const [name, value] of Object.entries(forwardedHeaders)) if (value !== undefined && value !== null && String(value) !== '') url.searchParams.append('reqHeaders', `${name}:${value}`);\n    return url.toString();\n  }\n\n  async function relayFetch(target, init = {}, options = {}) {\n    const forwarded = {}; const sourceHeaders = new Headers(init.headers || {});\n    sourceHeaders.forEach((value, name) => { forwarded[name] = value; });\n    const timeout = timeoutSignal(options.timeoutMs || REQUEST_TIMEOUT_MS, options.signal || init.signal);\n    const requestHeaders = new Headers();\n    if (sourceHeaders.get('content-type')) requestHeaders.set('Content-Type', sourceHeaders.get('content-type'));\n    if (sourceHeaders.get('accept')) requestHeaders.set('Accept', sourceHeaders.get('accept'));\n    try {\n      const response = await fetch(relayUrl(target, forwarded), { method: init.method || 'GET', body: init.body, headers: requestHeaders, signal: timeout.signal, cache: 'no-store', referrerPolicy: 'no-referrer' });\n      if (!response.ok) { const text = await response.text().catch(() => '');const err=new Error(`HTTP ${response.status}${text ? `: ${text.slice(0, 140)}` : ''}`);err.status=response.status;throw err; }\n      return response;\n    } catch (error) {\n      if ((options.signal || init.signal)?.aborted) throw error;\n      if (error?.name === 'AbortError') throw new Error(`Timeout при запросе ${new URL(target).hostname}`);\n      throw error;\n    } finally { timeout.clear(); }\n  }\n\n  async function dispenserFetch(profile, signal) {\n    const body = JSON.stringify(profile);\n    const attempts = [\n      async () => fetch(DISPENSER_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal, cache: 'no-store' }),\n      async () => relayFetch(DISPENSER_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'com.aurora.store-4.6.1-70' }, body }, { signal, timeoutMs: 30000 })\n    ];\n    let last;\n    for (const attempt of attempts) {\n      try { const response = await attempt(); if (!response.ok) throw new Error(`HTTP ${response.status}`); const data = await response.json(); if (!data?.authToken || !data?.gsfId) throw new Error('dispenser не вернул authToken/gsfId'); return data; }\n      catch (error) { if (signal?.aborted) throw error; last = error; }\n    }\n    throw new Error(`Не удалось получить anonymous Google Play auth: ${last?.message || last}`);\n  }\n\n  function storageGet(key) { try { return localStorage.getItem(key); } catch { return null; } }\n  function storageSet(key, value) { try { localStorage.setItem(key, value); } catch { } }\n\n  async function getAuth(arch = 'arm64', options = {}) {\n    options.signal?.throwIfAborted();\n    const key = AUTH_CACHE_PREFIX + [arch, options.country || \"\", options.locale || \"\", options.density || \"\"].join(\"|\");\n    if (!options.fresh) { const raw = storageGet(key); if (raw) try { const cached = JSON.parse(raw); if (cached?.expiresAt > Date.now() && cached?.data?.authToken) return cached.data; } catch { } }\n    const data = await dispenserFetch(profileFor(arch), options.signal);\n    storageSet(key, JSON.stringify({ expiresAt: Date.now() + AUTH_TTL_MS, data })); return data;\n  }\n\n  function buildHeaders(auth, country = '') {\n    const device = auth.deviceInfoProvider || {}; const locale = country?.toUpperCase() === 'RU' ? 'ru_RU' : 'en_US';\n    const headers = {\n      Authorization: `Bearer ${auth.authToken}`,\n      'User-Agent': device.userAgentString || 'Android-Finsky/45.8.21-31 [0] [PR] 747433787 (api=3,versionCode=84582130,sdk=35,device=tegu,hardware=tegu,product=tegu,platformVersionRelease=15,model=Pixel%209a,buildId=BD4A.250405.003,isWideScreen=0,supportedAbis=arm64-v8a)',\n      'X-DFE-Device-Id': auth.gsfId || '', 'Accept-Language': locale.replace('_', '-'),\n      'X-DFE-Encoded-Targets': 'CAESN/qigQYC2AMBFfUbyA7SM5Ij/CvfBoIDgxHqGP8R3xzIBvoQtBKFDZ4HAY4FrwSVMasHBO0O2Q8akgYRAQECAQO7AQEpKZ0CnwECAwRrAQYBr9PPAoK7sQMBAQMCBAkIDAgBAwEDBAICBAUZEgMEBAMLAQEBBQEBAcYBARYED+cBfS8CHQEKkAEMMxcBIQoUDwYHIjd3DQ4MFk0JWGYZEREYAQOLAYEBFDMIEYMBAgICAgICOxkCD18LGQKEAcgDBIQBAgGLARkYCy8oBTJlBCUocxQn0QUBDkkGxgNZQq0BZSbeAmIDgAEBOgGtAaMCDAOQAZ4BBIEBKUtQUYYBQscDDxPSARA1oAEHAWmnAsMB2wFyywGLAxol+wImlwOOA80CtwN26A0WjwJVbQEJPAH+BRDeAfkHK/ABASEBCSAaHQemAzkaRiu2Ad8BdXeiAwEBGBUBBN4LEIABK4gB2AFLfwECAdoENq0CkQGMBsIBiQEtiwGgA1zyAUQ4uwS8AwhsvgPyAcEDF27vApsBHaICGhl3GSKxAR8MC6cBAgItmQYG9QIeywLvAeYBDArLAh8HASI4ELICDVmVBgsY/gHWARtcAsMBpALiAdsBA7QBpAJmIArpByn0AyAKBwHTARIHAX8D+AMBcRIBBbEDmwUBMacCHAciNp0BAQF0OgQLJDuSAh54kwFSP0eeAQQ4M5EBQgMEmwFXywFo0gFyWwMcapQBBugBPUW2AVgBKmy3AR6PAbMBGQxrUJECvQR+8gFoWDsYgQNwRSczBRXQAgtRswEW0ALMAREYAUEBIG6yATYCRE8OxgER8gMBvQEDRkwLc8MBTwHZAUOnAXiiBakDIbYBNNcCIUmuArIBSakBrgFHKs0EgwV/G3AD0wE6LgECtQJ4xQFwFbUCjQPkBS6vAQqEAUZF3QIM9wEhCoYCQhXsBCyZArQDugIziALWAdIBlQHwBdUErQE6qQaSA4EEIvYBHir9AQVLmgMCApsCKAwHuwgrENsBAjNYswEVmgIt7QJnN4wDEnta+wGfAcUBxgEtEFXQAQWdAUAeBcwBAQM7rAEJATJ0LENrdh73A6UBhAE+qwEeASxLZUMhDREuH0CGARbd7K0GlQo', 'X-DFE-Phenotype': 'H4sIAAAAAAAAAB3OO3KjMAAA0KRNuWXukBkBQkAJ2MhgAZb5u2GCwQZbCH_EJ77QHmgvtDtbv-Z9_H63zXXU0NVPB1odlyGy7751Q3CitlPDvFd8lxhz3tpNmz7P92CFw73zdHU2Ie0Ad2kmR8lxhiErTFLt3RPGfJQHSDy7Clw10bg8kqf2owLokN4SecJTLoSwBnzQSd652_MOf2d1vKBNVedzg4ciPoLz2mQ8efGAgYeLou-l-PXn_7Sna1MfhHuySxt-4esulEDp8Sbq54CPPKjpANW-lkU2IZ0F92LBI-ukCKSptqeq1eXU96LD9nZfhKHdtjSWwJqUm_2r6pMHOxk01saVanmNopjX3YxQafC4iC6T55aRbC8nTI98AF_kItIQAJb5EQxnKTO7TZDWnr01HVPxelb9A2OWX6poidMWl16K54kcu_jhXw-JSBQkVcD_fPsLSZu6joIBAAA',\n      'X-DFE-Client-Id': 'am-android-google', 'X-DFE-Network-Type': '4', 'X-DFE-Content-Filters': '',\n      'X-Limit-Ad-Tracking-Enabled': 'false', 'X-Ad-Id': '', 'X-DFE-UserLanguages': locale,\n      'X-DFE-Request-Params': 'timeoutMs=4000', 'X-DFE-Cookie': auth.dfeCookie || '', 'X-DFE-No-Prefetch': 'true', Accept: 'application/x-protobuf'\n    };\n    if (auth.deviceCheckInConsistencyToken) headers['X-DFE-Device-Checkin-Consistency-Token'] = auth.deviceCheckInConsistencyToken;\n    if (auth.deviceConfigToken) headers['X-DFE-Device-Config-Token'] = auth.deviceConfigToken;\n    if (device.mccMnc) headers['X-DFE-MCCMNC'] = device.mccMnc;\n    return headers;\n  }\n\n  class ProtoDecoder {\n    constructor(input) { this.data = input instanceof Uint8Array ? input : new Uint8Array(input || []); this.pos = 0; }\n    varint() { let shift = 0n, value = 0n; for (let i = 0; i < 10; i += 1) { if (this.pos >= this.data.length) throw new Error('EOF varint'); const b = BigInt(this.data[this.pos++]); value |= (b & 0x7fn) << shift; if ((b & 0x80n) === 0n) return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value; shift += 7n; } throw new Error('Invalid varint'); }\n    readAll() { const out = []; while (this.pos < this.data.length) { const key = this.varint(); const keyNum = typeof key === 'bigint' ? Number(key) : key; const field = keyNum >>> 3, wt = keyNum & 7; let value; if (wt === 0) value = this.varint(); else if (wt === 1) { if (this.pos + 8 > this.data.length) throw new Error('EOF fixed64'); value = this.data.slice(this.pos, this.pos + 8); this.pos += 8; } else if (wt === 2) { const lr = this.varint(); const len = typeof lr === 'bigint' ? Number(lr) : lr; if (len < 0 || this.pos + len > this.data.length) throw new Error('EOF bytes'); value = this.data.slice(this.pos, this.pos + len); this.pos += len; } else if (wt === 5) { if (this.pos + 4 > this.data.length) throw new Error('EOF fixed32'); value = this.data.slice(this.pos, this.pos + 4); this.pos += 4; } else throw new Error(`Unsupported protobuf wire type ${wt}`); out.push([field, wt, value]); } return out; }\n  }\n\n  const utf8 = new TextDecoder();\n  function str(bytes) { if (!(bytes instanceof Uint8Array)) return ''; try { return utf8.decode(bytes); } catch { return ''; } }\n  function firstBytes(fields, n) { return fields.find(([fn, wt, v]) => fn === n && wt === 2 && v instanceof Uint8Array)?.[2] || null; }\n  function allBytes(fields, n) { return fields.filter(([fn, wt, v]) => fn === n && wt === 2 && v instanceof Uint8Array).map((x) => x[2]); }\n  function firstString(fields, n) { return str(firstBytes(fields, n)); }\n  function firstInt(fields, n) { const row = fields.find(([fn, wt, v]) => fn === n && wt === 0 && (typeof v === 'number' || typeof v === 'bigint')); return row ? Number(row[2]) : 0; }\n  function navigate(raw, ...path) { let data = raw instanceof Uint8Array ? raw : new Uint8Array(raw); for (const n of path) { let fields; try { fields = new ProtoDecoder(data).readAll(); } catch { return []; } const sub = firstBytes(fields, n); if (!sub) return []; data = sub; } try { return new ProtoDecoder(data).readAll(); } catch { return []; } }\n\n  function safeGoogleUrl(value) { try { const u = new URL(value), h = u.hostname; if (u.protocol === 'https:' && (h === 'android.clients.google.com' || h.endsWith('.google.com') || h.endsWith('.googleapis.com') || h.endsWith('.ggpht.com') || h.endsWith('.googleusercontent.com'))) return u.href; } catch { } return ''; }\n\n  function parseDetails(raw) {\n    const doc = navigate(raw, 1, 2, 4); if (!doc.length) return null;\n    const dd = firstBytes(doc, 13), ad = dd ? firstBytes(new ProtoDecoder(dd).readAll(), 1) : null, app = ad ? new ProtoDecoder(ad).readAll() : [];\n    return { package: firstString(doc, 1), title: firstString(doc, 5), developer: firstString(doc, 6), versionCode: firstInt(app, 3), version: firstString(app, 4), playUrl: firstString(doc, 17) };\n  }\n  function parsePurchase(raw) { const buy = navigate(raw, 1, 4); return buy.length ? firstString(buy, 55) : ''; }\n  function parseCookie(raw) { const f = new ProtoDecoder(raw).readAll(), name = firstString(f, 1); return name ? { name, value: firstString(f, 2) } : null; }\n\n  function extractDelivery(fields) {\n    const result = { versionCode: firstInt(fields, 29), base: { name: 'base.apk', url: safeGoogleUrl(firstString(fields, 3)), size: firstInt(fields, 1), sha1: firstString(fields, 2), sha256: firstString(fields, 19), cookies: [] }, splits: [], additional: [] };\n    for (const c of allBytes(fields, 5)) { const cookie = parseCookie(c); if (cookie) result.base.cookies.push(cookie); }\n    for (const s of allBytes(fields, 15)) { const f = new ProtoDecoder(s).readAll(), url = safeGoogleUrl(firstString(f, 5)); if (url) result.splits.push({ name: firstString(f, 1) || `split${result.splits.length}`, url, size: firstInt(f, 2), sha1: firstString(f, 4), sha256: firstString(f, 9), cookies: [] }); }\n    for (const x of allBytes(fields, 4)) { const f = new ProtoDecoder(x).readAll(), first = f.find(([fn]) => fn === 1); if (first?.[1] === 2) { const cookie = parseCookie(x); if (cookie) result.base.cookies.push(cookie); } else if (first?.[1] === 0) { const url = safeGoogleUrl(firstString(f, 4)); if (url) result.additional.push({ kind: firstInt(f, 1) === 2 ? 'asset' : (firstInt(f, 1) === 1 ? 'patch-obb' : 'main-obb'), versionCode: firstInt(f, 2), size: firstInt(f, 3), url, cookies: [] }); } }\n    return result;\n  }\n\n  function extractStrings(raw, depth = 0, out = []) { if (depth > 8) return out; let fields; try { fields = new ProtoDecoder(raw).readAll(); } catch { return out; } for (const [, wt, v] of fields) { if (wt !== 2 || !(v instanceof Uint8Array)) continue; const s = str(v); if (/^[\\x20-\\x7e]{4,}$/.test(s)) out.push(s); if (v.length > 4) extractStrings(v, depth + 1, out); } return out; }\n  function parseDelivery(raw) { for (const payload of [21, 5, 4, 6]) { const fields = navigate(raw, 1, payload, 2); if (fields.length && safeGoogleUrl(firstString(fields, 3))) return extractDelivery(fields); } const url = ''; return { versionCode: 0, base: { name: 'base.apk', url, size: 0, sha1: '', sha256: '', cookies: [] }, splits: [], additional: [] }; }\n\n  function findDocs(raw, depth = 0, out = []) { if (depth > 10) return out; let fields; try { fields = new ProtoDecoder(raw).readAll(); } catch { return out; } const pkg = firstString(fields, 1), title = firstString(fields, 5); if (PACKAGE_RE.test(pkg) && title) { out.push({ package: pkg, title, developer: firstString(fields, 6) }); return out; } for (const [, wt, v] of fields) if (wt === 2 && v instanceof Uint8Array && v.length > 20) findDocs(v, depth + 1, out); return out; }\n\n  function parseSearch(raw) {\n    let rootFields;\n    try { rootFields = new ProtoDecoder(raw).readAll(); } catch { return []; }\n    const rows = [];\n    for (const item of allBytes(rootFields, 11)) {\n      const packageFields = navigate(item, 2, 1);\n      const titleFields = navigate(item, 2, 2, 1);\n      const developerFields = navigate(item, 2, 3, 14);\n      const pkg = firstString(packageFields, 1);\n      const title = firstString(titleFields, 1);\n      if (!PACKAGE_RE.test(pkg) || !title) continue;\n      rows.push({ package: pkg, title, developer: firstString(developerFields, 1) });\n    }\n    if (rows.length) return rows;\n    return findDocs(raw);\n  }\n\n  async function fdfe(path, auth, options = {}) {\n    const headers = buildHeaders(auth, options.country); if (options.method === 'POST') headers['Content-Type'] = options.contentType || 'application/x-www-form-urlencoded';\n    const target=new URL(`${FDFE}${path}`);if(options.country)target.searchParams.set('gl',String(options.country).toUpperCase());\n    const response = await relayFetch(target.href, { method: options.method || 'GET', headers, body: options.body }, { signal: options.signal, timeoutMs: options.timeoutMs || REQUEST_TIMEOUT_MS });\n    return new Uint8Array(await response.arrayBuffer());\n  }\n\n  function verifyProtocol(raw) {\n    try { new ProtoDecoder(raw).readAll(); }\n    catch { const error=new Error(\"Google Play вернул некорректный protobuf\");error.code=\"INVALID_RESPONSE\";throw error; }\n    const message=new TextDecoder().decode(raw).match(/DF-[A-Z0-9]+-\\d{2}/)?.[0];\n    return message||\"\";\n  }\n  async function withAuthRetry(arch,options,operation){\n    for(let attempt=0;attempt<2;attempt++){\n      options.signal?.throwIfAborted();\n      try{\n        const auth=options.auth||await getAuth(arch,{...options,fresh:options.fresh||attempt>0});\n        return await operation(auth);\n      }catch(error){\n        if(options.signal?.aborted||options.auth||attempt||!(error.status===401||error.code===\"DF-DFERH-01\"))throw error;\n        options.signal?.throwIfAborted();\n      }\n    }\n  }\n  async function details(packageName, arch = 'arm64', options = {}) {\n    return withAuthRetry(arch,options,async auth=>{\n      const raw=await fdfe('/details?doc='+encodeURIComponent(packageName),auth,options);\n      const message=verifyProtocol(raw),app=parseDetails(raw);\n      if(!app?.package){\n        const error=new Error(message?'Google Play: '+message:'Google Play не вернул карточку приложения для этого профиля');\n        error.code=message||\"NOT_FOUND\";throw error;\n      }\n      if(app.package!==packageName){const error=new Error(\"Google Play вернул другой package name\");error.code=\"PACKAGE_MISMATCH\";throw error;}\n      return {auth,app,raw};\n    });\n  }\n  async function search(query, arch = 'arm64', options = {}) {\n    const packageName=extractPackage(query);\n    if(packageName){const {app}=await details(packageName,arch,options);return [app]}\n    return withAuthRetry(arch,options,async auth=>{\n      const raw=await fdfe('/search?q='+encodeURIComponent(query)+'&c=3',auth,options);\n      const message=verifyProtocol(raw),seen=new Set(),rows=parseSearch(raw).filter(d=>!seen.has(d.package)&&seen.add(d.package)).slice(0,15);\n      if(!rows.length&&message){const error=new Error(\"Google Play: \"+message);error.code=message;throw error;}\n      return rows;\n    });\n  }\n  async function resolve(packageName, arch = 'arm64', options = {}) { const { auth, app } = await details(packageName, arch, options); const body = `doc=${encodeURIComponent(packageName)}&ot=1&vc=${encodeURIComponent(app.versionCode)}`; const purchaseRaw = await fdfe('/purchase', auth, { ...options, method: 'POST', body, contentType: 'application/x-www-form-urlencoded' }); const token = parsePurchase(purchaseRaw); const deliveryRaw = await fdfe(`/delivery?doc=${encodeURIComponent(packageName)}&ot=1&vc=${encodeURIComponent(app.versionCode)}${token ? `&dtok=${encodeURIComponent(token)}` : ''}`, auth, options); const delivery = parseDelivery(deliveryRaw); if (!delivery.base.url) throw new Error('Google Play не вернул download URL для этого профиля/версии'); delivery.versionCode ||= app.versionCode; delivery.base.name = `${packageName}-${delivery.versionCode}.apk`; delivery.splits.forEach((s) => { s.name = `${packageName}-${delivery.versionCode}-${s.name}.apk`; }); return { arch, app, delivery }; }\n  function downloadRelayUrl(file) { const headers = {}; if (file.cookies?.length) headers.Cookie = file.cookies.map((c) => `${c.name}=${c.value}`).join('; '); return relayUrl(file.url, headers); }\n\n  return Object.freeze({ ARCH: Object.keys(ARCH), profileFor, extractPackage, relayUrl, getAuth, buildHeaders, ProtoDecoder, parseDetails, parsePurchase, parseDelivery, parseSearch, search, details, resolve, downloadRelayUrl });\n});\n"],["js/runtime-fixes.js","const B = window.GooglePlayClient;\nconst F = window.fetch.bind(window);\nconst icons = new Map();\nconst searchIcons = new Map();\nconst anonymousAuthCache = new Map();\nconst dec = new TextDecoder();\nconst enc = new TextEncoder();\nconst V = \"20261203-7\";\n\n// Synced with pyplay/Aurora GPlayApi 3.6.4 (2026). Google can answer\n// DF-DFERH-01 when these capability blobs are stale or absent.\nconst DFE_TARGETS = \"CAESN/qigQYC2AMBFfUbyA7SM5Ij/CvfBoIDgxHqGP8R3xzIBvoQtBKFDZ4HAY4FrwSVMasHBO0O2Q8akgYRAQECAQO7AQEpKZ0CnwECAwRrAQYBr9PPAoK7sQMBAQMCBAkIDAgBAwEDBAICBAUZEgMEBAMLAQEBBQEBAcYBARYED+cBfS8CHQEKkAEMMxcBIQoUDwYHIjd3DQ4MFk0JWGYZEREYAQOLAYEBFDMIEYMBAgICAgICOxkCD18LGQKEAcgDBIQBAgGLARkYCy8oBTJlBCUocxQn0QUBDkkGxgNZQq0BZSbeAmIDgAEBOgGtAaMCDAOQAZ4BBIEBKUtQUYYBQscDDxPSARA1oAEHAWmnAsMB2wFyywGLAxol+wImlwOOA80CtwN26A0WjwJVbQEJPAH+BRDeAfkHK/ABASEBCSAaHQemAzkaRiu2Ad8BdXeiAwEBGBUBBN4LEIABK4gB2AFLfwECAdoENq0CkQGMBsIBiQEtiwGgA1zyAUQ4uwS8AwhsvgPyAcEDF27vApsBHaICGhl3GSKxAR8MC6cBAgItmQYG9QIeywLvAeYBDArLAh8HASI4ELICDVmVBgsY/gHWARtcAsMBpALiAdsBA7QBpAJmIArpByn0AyAKBwHTARIHAX8D+AMBcRIBBbEDmwUBMacCHAciNp0BAQF0OgQLJDuSAh54kwFSP0eeAQQ4M5EBQgMEmwFXywFo0gFyWwMcapQBBugBPUW2AVgBKmy3AR6PAbMBGQxrUJECvQR+8gFoWDsYgQNwRSczBRXQAgtRswEW0ALMAREYAUEBIG6yATYCRE8OxgER8gMBvQEDRkwLc8MBTwHZAUOnAXiiBakDIbYBNNcCIUmuArIBSakBrgFHKs0EgwV/G3AD0wE6LgECtQJ4xQFwFbUCjQPkBS6vAQqEAUZF3QIM9wEhCoYCQhXsBCyZArQDugIziALWAdIBlQHwBdUErQE6qQaSA4EEIvYBHir9AQVLmgMCApsCKAwHuwgrENsBAjNYswEVmgIt7QJnN4wDEnta+wGfAcUBxgEtEFXQAQWdAUAeBcwBAQM7rAEJATJ0LENrdh73A6UBhAE+qwEeASxLZUMhDREuH0CGARbd7K0GlQo\";\nconst DFE_PHENOTYPE = \"H4sIAAAAAAAAAB3OO3KjMAAA0KRNuWXukBkBQkAJ2MhgAZb5u2GCwQZbCH_EJ77QHmgvtDtbv-Z9_H63zXXU0NVPB1odlyGy7751Q3CitlPDvFd8lxhz3tpNmz7P92CFw73zdHU2Ie0Ad2kmR8lxhiErTFLt3RPGfJQHSDy7Clw10bg8kqf2owLokN4SecJTLoSwBnzQSd652_MOf2d1vKBNVedzg4ciPoLz2mQ8efGAgYeLou-l-PXn_7Sna1MfhHuySxt-4esulEDp8Sbq54CPPKjpANW-lkU2IZ0F92LBI-ukCKSptqeq1eXU96LD9nZfhKHdtjSWwJqUm_2r6pMHOxk01saVanmNopjX3YxQafC4iC6T55aRbC8nTI98AF_kItIQAJb5EQxnKTO7TZDWnr01HVPxelb9A2OWX6poidMWl16K54kcu_jhXw-JSBQkVcD_fPsLSZu6joIBAAA\";\nconst COUNTRY_MCC = Object.freeze({ US: [\"310\", \"38\"], IN: [\"404\", \"20\"], GB: [\"234\", \"30\"], DE: [\"262\", \"01\"], RU: [\"250\", \"01\"] });\n\nfunction vi(d, s) {\n  let sh = 0n, v = 0n;\n  for (let i = 0; i < 10; i++) {\n    if (s.p >= d.length) throw Error(\"EOF\");\n    const b = BigInt(d[s.p++]);\n    v |= (b & 127n) << sh;\n    if (!(b & 128n)) return Number(v);\n    sh += 7n;\n  }\n  throw Error(\"varint\");\n}\nfunction sg(d, s, g) {\n  while (s.p < d.length) {\n    const k = vi(d, s), f = k >>> 3, w = k & 7;\n    if (w === 4) { if (f !== g) throw Error(\"group\"); return; }\n    if (w === 0) vi(d, s); else if (w === 1) s.p += 8; else if (w === 2) s.p += vi(d, s); else if (w === 3) sg(d, s, f); else if (w === 5) s.p += 4; else throw Error(\"wire\");\n    if (s.p > d.length) throw Error(\"EOF\");\n  }\n  throw Error(\"group EOF\");\n}\nfunction fs(x) {\n  const d = x instanceof Uint8Array ? x : new Uint8Array(x || []), s = { p: 0 }, o = [];\n  while (s.p < d.length) {\n    const k = vi(d, s), f = k >>> 3, w = k & 7;\n    let v;\n    if (w === 0) v = vi(d, s);\n    else if (w === 1) { v = d.slice(s.p, s.p + 8); s.p += 8; }\n    else if (w === 2) { const n = vi(d, s); v = d.slice(s.p, s.p + n); s.p += n; }\n    else if (w === 3) { sg(d, s, f); continue; }\n    else if (w === 4) break;\n    else if (w === 5) { v = d.slice(s.p, s.p + 4); s.p += 4; }\n    else throw Error(\"wire\");\n    o.push([f, w, v]);\n  }\n  return o;\n}\nconst fb = (a, n) => a.find(([f, w, v]) => f === n && w === 2 && v instanceof Uint8Array)?.[2] || null;\nconst ab = (a, n) => a.filter(([f, w, v]) => f === n && w === 2 && v instanceof Uint8Array).map(x => x[2]);\nconst st = (a, n) => { const v = fb(a, n); try { return v ? dec.decode(v) : \"\"; } catch { return \"\"; } };\nconst ii = (a, n) => { const r = a.find(([f, w]) => f === n && w === 0); return r ? Number(r[2]) : 0; };\nfunction nav(x, ...p) {\n  let d = x instanceof Uint8Array ? x : new Uint8Array(x || []);\n  for (const n of p) { let a; try { a = fs(d); } catch { return []; } d = fb(a, n); if (!d) return []; }\n  try { return fs(d); } catch { return []; }\n}\nfunction img(u) { try { const x = new URL(u); return x.protocol === \"https:\" && x.hostname.endsWith(\".googleusercontent.com\") ? x.href : \"\"; } catch { return \"\"; } }\nfunction detailIcon(raw) {\n  const d = nav(raw, 1, 2, 4);\n  for (const x of ab(d, 10)) { try { const a = fs(x); if (ii(a, 1) === 4) { const u = img(st(a, 5)); if (u) return u; } } catch {} }\n  return \"\";\n}\nfunction detailMeta(raw) {\n  const doc = nav(raw, 1, 2, 4); let offer = [], availability = [];\n  try { const ob = fb(doc, 8), av = fb(doc, 9); if (ob) offer = fs(ob); if (av) availability = fs(av); } catch {}\n  return { offerType: ii(offer, 8) || ii(availability, 6) || 1, currency: st(offer, 2), formattedAmount: st(offer, 3), availabilityRestriction: ii(availability, 5) };\n}\nfunction parseSearch(raw) {\n  let r; try { r = fs(raw); } catch { return new Map(); }\n  const m = new Map();\n  for (const x of ab(r, 11)) { const p = st(nav(x, 2, 1), 1), u = img(st(nav(x, 2, 2, 2, 1, 6), 1)); if (p && u) m.set(p, u); }\n  return m;\n}\nfunction readableStrings(raw, depth = 0, out = []) {\n  if (depth > 8) return out;\n  let rows; try { rows = fs(raw); } catch { return out; }\n  for (const [, w, v] of rows) {\n    if (w !== 2 || !(v instanceof Uint8Array)) continue;\n    try { const s = dec.decode(v); if (s && /[\\p{L}\\p{N}]/u.test(s) && s.length >= 4) out.push(s); } catch {}\n    if (v.length > 3) readableStrings(v, depth + 1, out);\n  }\n  return out;\n}\nfunction playMessage(raw) {\n  const list = readableStrings(raw).filter(s => /DF-|Google Play|Ошибка|Error|country|стране|purchase/i.test(s));\n  return list.map(s => s.replace(/[\\x00-\\x1f\\x7f-\\x9f]/g, \" \").trim()).sort((a, b) => b.length - a.length)[0]?.slice(0, 400) || \"\";\n}\nfunction target(i) {\n  try { const u = new URL(typeof i === \"string\" || i instanceof URL ? i : i.url); if (u.hostname === \"corsproxy.io\") { const t = u.searchParams.get(\"url\"); return t ? new URL(t) : u; } return u; } catch { return null; }\n}\nfunction currentHeaders(auth, country = \"\") {\n  const headers = B.buildHeaders(auth, country);\n  headers[\"X-DFE-Encoded-Targets\"] = DFE_TARGETS;\n  headers[\"X-DFE-Phenotype\"] = DFE_PHENOTYPE;\n  return headers;\n}\nfunction pv(n) { let x = BigInt(n), out = []; while (x > 0x7fn) { out.push(Number((x & 0x7fn) | 0x80n)); x >>= 7n; } out.push(Number(x)); return new Uint8Array(out); }\nfunction join(...parts) { const size = parts.reduce((n, p) => n + p.length, 0), out = new Uint8Array(size); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; }\nconst pvi = (field, value) => join(pv(field << 3), pv(value));\nconst pbytes = (field, value) => { const b = value instanceof Uint8Array ? value : new Uint8Array(value || []); return join(pv((field << 3) | 2), pv(b.length), b); };\nconst pstr = (field, value) => pbytes(field, enc.encode(String(value)));\nfunction acquireNonce() {\n  const bytes = new Uint8Array(256); if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes); else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);\n  let binary = \"\"; for (const byte of bytes) binary += String.fromCharCode(byte);\n  return `nonce=${btoa(binary).replaceAll(\"+\", \"-\").replaceAll(\"/\", \"_\").replace(/=+$/g, \"\")}`;\n}\nfunction acquireRequest(packageName, versionCode, offerType = 1) {\n  const payload = join(pstr(1, packageName), pvi(2, 1), pvi(3, 3));\n  const pkg = join(pbytes(1, payload), pvi(2, 1));\n  const version = join(pvi(1, versionCode), pvi(3, 0));\n  const m30 = join(pvi(1, 2), pvi(2, 0));\n  return join(pbytes(1, pkg), pbytes(12, version), pvi(13, offerType), pvi(15, 0), pstr(22, acquireNonce()), pvi(25, 2), pbytes(30, m30));\n}\nasync function relayPlay(url, auth, options = {}, init = {}) {\n  const headers = currentHeaders(auth, options.country);\n  if (init.contentType) headers[\"Content-Type\"] = init.contentType;\n  const response = await F(B.relayUrl(url, headers), { method: init.method || \"GET\", headers: init.contentType ? { \"Content-Type\": init.contentType } : {}, body: init.body, cache: \"no-store\", referrerPolicy: \"no-referrer\", signal: options.signal });\n  const raw = new Uint8Array(await response.arrayBuffer());\n  return { response, raw };\n}\nasync function acquireApp(packageName, versionCode, offerType, auth, options = {}) {\n  return relayPlay(\"https://android.clients.google.com/fdfe/acquire\", auth, options, { method: \"POST\", contentType: \"application/x-protobuf\", body: acquireRequest(packageName, versionCode, offerType) });\n}\nfunction deliveryUrl(packageName, versionCode, offerType, token = \"\") {\n  const u = new URL(\"https://android.clients.google.com/fdfe/delivery\");\n  u.searchParams.set(\"doc\", packageName); u.searchParams.set(\"ot\", String(offerType)); u.searchParams.set(\"vc\", String(versionCode)); if (token) u.searchParams.set(\"dtok\", token); return u.toString();\n}\nasync function tryDelivery(packageName, versionCode, offerType, auth, options = {}, token = \"\") {\n  const { response, raw } = await relayPlay(deliveryUrl(packageName, versionCode, offerType, token), auth, options);\n  if (!response.ok) return { delivery: null, response, raw };\n  const delivery = B.parseDelivery(raw);\n  return { delivery: delivery?.base?.url ? delivery : null, response, raw };\n}\nasync function purchase(packageName, versionCode, offerType, auth, options = {}) {\n  const u = new URL(\"https://android.clients.google.com/fdfe/purchase\");\n  u.searchParams.set(\"doc\", packageName); u.searchParams.set(\"ot\", String(offerType)); u.searchParams.set(\"vc\", String(versionCode));\n  const result = await relayPlay(u.toString(), auth, options, { method: \"POST\" });\n  const token = result.response.ok ? B.parsePurchase(result.raw) : \"\";\n  return { ...result, token };\n}\nfunction profileForAnonymous(arch, options = {}) {\n  const p = { ...B.profileFor(arch) };\n  const locale = String(options.locale || \"ru-RU\");\n  p.Locales = `${locale},${locale.toLowerCase().startsWith(\"ru\") ? \"en-US\" : \"ru-RU\"}`;\n  if (options.density) p[\"Screen.Density\"] = String(options.density);\n  const cc = String(options.country || \"\").toUpperCase(), op = COUNTRY_MCC[cc];\n  if (op) { p.CellOperator = `${op[0]}${op[1]}`; p.SimOperator = `${op[0]}${op[1]}`; }\n  return p;\n}\nasync function anonymousAuth(arch, options = {}) {\n  const country = String(options.country || \"\").toUpperCase();\n  const key = `${arch}|${country}|${options.locale || \"\"}|${options.density || \"\"}`;\n  options.signal?.throwIfAborted();\n  const cached = anonymousAuthCache.get(key); if (!options.fresh && cached?.expiresAt > Date.now()) return cached.data;\n  const origin = window.PlayTransport?.getApiOrigin?.(); if (!origin) throw new Error(\"anonymous auth backend недоступен\");\n  const headers = { \"Content-Type\": \"application/json\" }; if (country) headers[\"X-Play-Country\"] = country;\n  const response = await F(`${origin}/api/auth?mode=anonymous`, { method: \"POST\", headers, body: JSON.stringify(profileForAnonymous(arch, options)), cache: \"no-store\", referrerPolicy: \"no-referrer\", signal: options.signal });\n  const text = await response.text();\n  if (!response.ok) throw new Error(`anonymous auth HTTP ${response.status}${text ? `: ${text.slice(0, 160)}` : \"\"}`);\n  const data = JSON.parse(text); if (!data?.authToken || !data?.gsfId) throw new Error(\"anonymous dispenser не вернул authToken/gsfId\");\n  anonymousAuthCache.set(key, { expiresAt: Date.now() + 20 * 60 * 1000, data }); return data;\n}\nfunction finalize(packageName, arch, app, delivery) {\n  delivery.versionCode ||= app.versionCode;\n  delivery.base.name = `${packageName}-${delivery.versionCode}.apk`;\n  delivery.splits.forEach(s => { s.name = `${packageName}-${delivery.versionCode}-${s.name}.apk`; });\n  return { arch, app, delivery };\n}\nasync function resolveWithAuth(packageName, arch, options, auth, existingDetails) {\n  const pre = existingDetails || await B.details(packageName, arch, { ...options, auth });\n  options.signal?.throwIfAborted();\n  const meta = detailMeta(pre.raw), offerType = meta.offerType || 1, vc = pre.app.versionCode;\n\n  if (pre.app.package !== packageName || !Number.isSafeInteger(vc) || vc <= 0) throw new Error(\"Google Play вернул некорректный package или versionCode\");\n\n  // Current playfetch first asks delivery directly. Already-acquired free apps can\n  // succeed here without touching the purchase endpoint at all.\n  const direct = await tryDelivery(packageName, vc, offerType, auth, options);\n  if (direct.delivery) return finalize(packageName, arch, { ...pre.app, ...meta, icon: detailIcon(pre.raw) || \"\" }, direct.delivery);\n\n  // Modern Aurora performs acquire best-effort: its error is informative but\n  // must not prevent the normal purchase/delivery path.\n  if (meta.availabilityRestriction === 2) {\n    const error = new Error(`Региональное ограничение Google Play (restriction=2, выбранный регион: ${options.country || \"Auto\"}, delivery HTTP ${direct.response.status})`);\n    error.code = \"GEO_RESTRICTED\";\n    throw error;\n  }\n  const acquired = await acquireApp(packageName, vc, offerType, auth, options).catch(error => {\n    if (options.signal?.aborted || error?.name === \"AbortError\") throw error;\n    return null;\n  });\n  if (acquired?.response.ok) {\n    const acquiredToken = B.parsePurchase(acquired.raw);\n    if (acquiredToken) {\n      const afterAcquire = await tryDelivery(packageName, vc, offerType, auth, options, acquiredToken);\n      if (afterAcquire.delivery) return finalize(packageName, arch, { ...pre.app, ...meta, icon: detailIcon(pre.raw) || \"\" }, afterAcquire.delivery);\n    }\n  }\n  options.signal?.throwIfAborted();\n  const purchaseResult = await purchase(packageName, vc, offerType, auth, options);\n  if (!purchaseResult.response.ok) {\n    const pmsg = playMessage(purchaseResult.raw);\n    const amsg = acquired ? playMessage(acquired.raw) : \"\";\n    const message = pmsg || amsg || `Google Play purchase HTTP ${purchaseResult.response.status}`;\n    const error = new Error(message); error.playStatus = purchaseResult.response.status; error.playMessage = message; throw error;\n  }\n\n  // Some free-app purchase responses carry delivery data directly. The core\n  // parser may find a URL in that response; otherwise redeem encodedDeliveryToken.\n  const purchaseDelivery = B.parseDelivery(purchaseResult.raw);\n  if (purchaseDelivery?.base?.url) return finalize(packageName, arch, { ...pre.app, ...meta, icon: detailIcon(pre.raw) || \"\" }, purchaseDelivery);\n  const delivered = await tryDelivery(packageName, vc, offerType, auth, options, purchaseResult.token);\n  if (!delivered.delivery) {\n    const msg = playMessage(delivered.raw) || \"Google Play не вернул download URL для этого профиля/версии\";\n    throw new Error(msg);\n  }\n  return finalize(packageName, arch, { ...pre.app, ...meta, icon: detailIcon(pre.raw) || \"\" }, delivered.delivery);\n}\n\nwindow.fetch = async (i, n = {}) => {\n  const t = target(i), r = await F(i, n);\n  if (t?.hostname === \"android.clients.google.com\" && t.pathname === \"/fdfe/search\" && r.ok) {\n    try { searchIcons.set(t.searchParams.get(\"q\") || \"\", parseSearch(new Uint8Array(await r.clone().arrayBuffer()))); } catch {}\n  }\n  return r;\n};\n\nwindow.GooglePlayClient = Object.freeze({\n  ...B,\n  buildHeaders: currentHeaders,\n  async details(...a) {\n    const r = await B.details(...a), u = detailIcon(r.raw), meta = detailMeta(r.raw); if (u) icons.set(r.app.package, u);\n    return { ...r, app: { ...r.app, ...meta, icon: u || r.app.icon || \"\" } };\n  },\n  async search(q, ...a) {\n    const r = await B.search(q, ...a), m = searchIcons.get(String(q || \"\")) || new Map();\n    for (const x of r) { const u = m.get(x.package) || x.icon || \"\"; if (u) icons.set(x.package, u); }\n    return r.map(x => ({ ...x, icon: icons.get(x.package) || x.icon || \"\" }));\n  },\n  async resolve(packageName, arch = \"arm64\", options = {}) {\n    let primaryError, primary;\n    try {\n      primary = await B.details(packageName, arch, options);\n      return await resolveWithAuth(packageName, arch, options, primary.auth, primary);\n    } catch (error) {\n      if (options.signal?.aborted || error?.name === \"AbortError\") throw error;\n      primaryError = error;\n    }\n\n    // A billing/storefront-bound account can return the localized\n    // \"purchases are not supported in your country\" even for a free app.\n    // Retry with an Aurora anonymous account; file delivery still comes only\n    // from Google's FDFE/CDN and no APK mirror is involved.\n    const retryable = primaryError?.code === \"GEO_RESTRICTED\" ||\n      /DF-DFERH-01|purchase|country|стране|покуп|storefront|401|403|auth/i.test(String(primaryError?.message || \"\"));\n    if (retryable) {\n      try {\n        const alternative = await anonymousAuth(arch, { ...options, fresh: true });\n        if (primary?.auth?.authToken === alternative.authToken &&\n            String(primary.auth.gsfId) === String(alternative.gsfId)) {\n          throw new Error(\"другой режим вернул ту же сессию Google Play\");\n        }\n        return await resolveWithAuth(packageName, arch, options, alternative);\n      } catch (anonymousError) {\n        if (options.signal?.aborted || anonymousError?.name === \"AbortError\") throw anonymousError;\n        const error = new Error(`Основная сессия: ${primaryError?.message || \"Google Play delivery failed\"}; альтернативная сессия: ${anonymousError?.message || anonymousError}`);\n        error.code = \"PLAY_FALLBACK_FAILED\";\n        throw error;\n      }\n    }\n    throw primaryError;\n  }\n});\n\nfunction paint(root = document) {\n  root.querySelectorAll?.(\".app-card[data-package]\").forEach(c => {\n    const u = icons.get(c.dataset.package), h = c.querySelector(\".app-icon-placeholder\"); if (!u || !h || h.dataset.realIcon) return;\n    const i = document.createElement(\"img\"); i.className = \"app-icon\"; i.src = u; i.alt = \"\"; i.loading = \"lazy\"; i.referrerPolicy = \"no-referrer\"; i.dataset.realIcon = \"1\"; i.addEventListener(\"error\", () => i.replaceWith(h)); h.replaceWith(i);\n  });\n}\nnew MutationObserver(ms => ms.forEach(m => m.addedNodes.forEach(n => { if (n.nodeType === 1) paint(n); }))).observe(document.documentElement, { childList: true, subtree: true });\ntry {\n  if (sessionStorage.getItem(\"gpd:runtime-fix\") !== V) {\n    for (const k of Object.keys(sessionStorage)) if (k.startsWith(\"gpd:search:\")) sessionStorage.removeItem(k);\n    sessionStorage.setItem(\"gpd:runtime-fix\", V);\n  }\n} catch {}\n"]];
await run("google-play", PLAY_SOURCES);
