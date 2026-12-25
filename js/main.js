import "./runtime-fixes.js?v=20261209-3";
import { $,dom,state,PACKAGE_RE,PACKAGE_PREFIX_RE,PACKAGE_LIKE_RE,transport } from "./common.js?v=20261209-3";
import { setStatus,emptyState } from "./render.js?v=20261209-3";
import { searchApps,selectPackage,resolveSelected,makeApks,makeSingleApk,resetApp } from "./actions.js?v=20261209-3";

const SEARCH_CACHE_MARKER = "gpd:search:transport-version-v2";
function invalidateStaleSearchCache(){
  try{
    const version=String(transport?.version||"unknown");
    if(sessionStorage.getItem(SEARCH_CACHE_MARKER)===version)return;
    for(const key of Object.keys(sessionStorage))if(key.startsWith("gpd:search:"))sessionStorage.removeItem(key);
    sessionStorage.setItem(SEARCH_CACHE_MARKER,version);
    state.searchCache.clear();
  }catch{}
}

let healthGeneration=0;
function transportLabel(mode){return({"cloudflare-workers":"Cloudflare Workers","github-pages-via-cloudflare":"GitHub Pages + Cloudflare","local-via-cloudflare":"Local + Cloudflare","external-cloudflare":"Cloudflare backend"})[mode]||mode||"API"}
async function resetStatus(){const generation=++healthGeneration;
  if(!transport?.isConfigured?.()){setStatus("Нужен API-прокси","error");return}
  setStatus(`Проверяю ${transportLabel(transport.getMode?.())}…`,"loading");
  const health=await transport.health?.();if(generation!==healthGeneration||dom.searchInput.value.trim())return;
  if(!health?.ok){setStatus("Cloudflare Worker недоступен","error");return}
  if(health.authMode==="unconfigured"){setStatus("Worker подключён · Google Play auth не настроен","error");return}
  const authLabel=health.authMode==="direct-google"?"direct Google auth + anonymous fallback":health.authMode==="custom-dispenser"?"custom dispenser":health.authMode;
  setStatus(`API подключён · ${authLabel}`,"ok");
}
function closeSuggestions(){state.suggestionController?.abort();state.suggestionController=null;dom.suggestions.hidden=true}
function submitSearch(){++healthGeneration;closeSuggestions();const q=dom.searchInput.value.trim();if(q.length>=2)void searchApps(q)}
$("#submitSearch").addEventListener("click",submitSearch);
function closeHelpTips(except=null){document.querySelectorAll('.help-tip[aria-expanded="true"]').forEach(button=>{if(button!==except)button.setAttribute("aria-expanded","false")})}
function setupHelpTips(){document.querySelectorAll(".help-tip").forEach(button=>{button.setAttribute("aria-expanded","false");button.addEventListener("click",event=>{event.preventDefault();event.stopPropagation();const open=button.getAttribute("aria-expanded")==="true";closeHelpTips(button);button.setAttribute("aria-expanded",open?"false":"true")})})}

dom.searchInput.addEventListener("input",()=>{const query=dom.searchInput.value.trim();++healthGeneration;dom.clearSearch.classList.toggle("hidden",!query);closeSuggestions();state.query="";resetApp();if(!query){emptyState("Введите название приложения","Название, точный package name или ссылка Google Play.");void resetStatus();return}emptyState("Готов к поиску","Нажмите «Найти» или Enter.");setStatus("Готов к поиску")});
dom.searchInput.addEventListener("keydown",event=>{if(event.key==="Enter"){event.preventDefault();submitSearch()}else if(event.key==="Escape"){closeSuggestions();dom.searchInput.blur()}});
for(const id of ["#country","#locale"]){$(id).addEventListener("change",()=>{closeSuggestions();if(dom.searchInput.value.trim())submitSearch();else{resetApp();void resetStatus()}})}
dom.clearSearch.addEventListener("click",()=>{dom.searchInput.value="";dom.searchInput.dispatchEvent(new Event("input"));dom.searchInput.focus()});
dom.suggestions.addEventListener("click",event=>{const button=event.target.closest("[data-suggestion-package]");if(!button)return;const pkg=button.dataset.suggestionPackage;dom.searchInput.value=pkg;dom.clearSearch.classList.remove("hidden");closeSuggestions();selectPackage(pkg).catch(error=>setStatus(error?.message||"Google Play error","error"))});

document.addEventListener("click",async event=>{if(!event.target.closest(".help-tip"))closeHelpTips();if(!event.target.closest(".search-control"))closeSuggestions();const example=event.target.closest("[data-example]");if(example){dom.searchInput.value=example.dataset.example;dom.searchInput.dispatchEvent(new Event("input"));submitSearch();return}const action=event.target.closest("[data-action]");if(!action)return;try{if(action.dataset.action==="retry-search"){searchApps(state.query);return}if(action.dataset.action==="copy-package"){const packageName=action.closest(".app-card")?.dataset.package||action.textContent.trim();try{await navigator.clipboard.writeText(packageName);const old=action.textContent;action.textContent="Скопировано";setTimeout(()=>{action.textContent=old},900)}catch{window.prompt("Скопируйте package name:",packageName)}return}if(action.dataset.action==="select-app"){const packageName=action.closest(".app-card")?.dataset.package;if(packageName)await selectPackage(packageName);return}if(action.dataset.action==="apk")await makeSingleApk(action.dataset.arch,action);if(action.dataset.action==="apks")await makeApks(action.dataset.arch,action)}catch(error){console.error(error);setStatus(error?.message||"Google Play error","error")}});
$("#resolveButton").addEventListener("click",()=>resolveSelected().catch(error=>{console.error(error);setStatus(error?.message||"Delivery error","error")}));
$("#selectAllArch").addEventListener("click",()=>document.querySelectorAll('input[name="arch"]').forEach(node=>{node.checked=true}));
$("#onlyArm64").addEventListener("click",()=>document.querySelectorAll('input[name="arch"]').forEach(node=>{node.checked=node.value==="arm64"}));
$("#resetApp").addEventListener("click",()=>{resetApp();dom.searchInput.focus()});
document.addEventListener("keydown",event=>{if(event.key==="Escape"){closeSuggestions();closeHelpTips()}});
invalidateStaleSearchCache();
setupHelpTips();
resetStatus();
const packageFromUrl=new URLSearchParams(location.search).get("package");
if(packageFromUrl){dom.searchInput.value=packageFromUrl;dom.clearSearch.classList.remove("hidden");submitSearch()}else emptyState("Введите название приложения","Поиск работает через Google Play FDFE. Полный package name или ссылка Play ищутся точно.");
