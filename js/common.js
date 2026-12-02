export const P = window.GooglePlayClient;
export const transport = window.PlayTransport;

export const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]*)+$/;
export const PACKAGE_PREFIX_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+\.$/;
export const PACKAGE_LIKE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]*)+$/;

export const state = { query:"", app:null, resolved:[], searchController:null, suggestionController:null, resolveController:null, searchCache:new Map(), startedAt:0, timer:null, progressDepth:0 };
export const $ = selector => document.querySelector(selector);
export const dom = { searchInput:$("#searchInput"), clearSearch:$("#clearSearch"), suggestions:$("#searchSuggestions"), results:$("#searchResults"), apiStatus:$("#apiStatus"), progressCard:$("#progressCard"), progressText:$("#progressText"), progressTime:$("#progressTime"), appCard:$("#appCard"), appTitle:$("#appTitle"), appPackage:$("#appPackage"), appMeta:$("#appMeta"), openPlay:$("#openPlay"), variantsCard:$("#variantsCard"), variants:$("#variants"), diagnostics:$("#diagnostics"), diagnosticsBlock:$("#diagnosticsBlock"), variantCount:$("#variantCount") };
export { escapeHtml, formatBytes } from "./family.js";
export function normalize(value){return String(value||"").normalize("NFKC").toLocaleLowerCase("ru-RU").trim()}
export function extractPackage(input){return P?.extractPackage?.(input)||""}
export function searchTokens(value){return normalize(value).split(/[^\p{L}\p{N}._-]+/u).filter(token=>token.length>=2)}
export function fileRows(result){const base=result?.delivery?.base?.url?[{...result.delivery.base,name:result.delivery.base.name||`${result.app.package}-${result.delivery.versionCode}.apk`,kind:"BASE"}]:[];const splits=(result?.delivery?.splits||[]).map((item,index)=>({...item,name:item.name?.endsWith(".apk")?item.name:`${result.app.package}-${result.delivery.versionCode}-${item.name||`split${index}`}.apk`,kind:"SPLIT"}));const additional=(result?.delivery?.additional||[]).map((item,index)=>{const kind=String(item.kind||"EXTRA").toUpperCase();const obb=kind.includes("OBB");return{...item,name:item.name||`${result.app.package}-${result.delivery.versionCode}-${String(item.kind||`extra${index}`).replaceAll("/","-")}${obb?".obb":".apk"}`,kind}});return[...base,...splits,...additional]}
export function selectedArchitectures(){return[...document.querySelectorAll('input[name="arch"]:checked')].map(node=>node.value)}
export function settings(){return{country:($("#country")?.value||"").trim().toUpperCase(),locale:$("#locale")?.value||"ru-RU",density:$("#density")?.value||"",fresh:Boolean($("#freshAuth")?.checked)}}
