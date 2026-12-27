(() => {
  "use strict";

  const VERSION = "20261209-2";
  const WORKER_ORIGIN = "https://google-play-downloader.basil-as.workers.dev";
  const nativeFetch = window.fetch.bind(window);
  const COUNTRY_MCC = Object.freeze({
    US: ["310", "38"], IN: ["404", "20"], GB: ["234", "30"],
    DE: ["262", "01"], RU: ["250", "01"]
  });
  const PROFILE_SIGNATURE_KEY = "gpd:play-auth-profile";

  let profileOptions = { locale: "ru-RU", density: "", country: "" };

  function clearAuthCache() {
    try {
      Object.keys(localStorage).filter(key => key.startsWith("gpd:play-auth:v1:")).forEach(key => localStorage.removeItem(key));
    } catch {}
  }

  function clearCachesForVersion() {
    try {
      const versionKey = "gpd:transport-version";
      if (localStorage.getItem(versionKey) !== VERSION) {
        clearAuthCache();
        localStorage.removeItem(PROFILE_SIGNATURE_KEY);
        localStorage.setItem(versionKey, VERSION);
      }
      Object.keys(sessionStorage)
        .filter(key => key.startsWith("gpd:search:"))
        .forEach(key => sessionStorage.removeItem(key));
    } catch {}
  }
  clearCachesForVersion();

  const RETRYABLE_HTTP = new Set([408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526]);
  const circuitState = new Map();
  let memoryMode = null;
  let memoryFallbacks = null;
  let lastActiveOrigin = null;

  function normalizeOrigin(value) {
    const raw = String(value || "").trim();
    if (!raw) return null;
    try {
      const u = new URL(raw);
      const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
      if ((u.protocol !== "https:" && !(u.protocol === "http:" && local)) || u.username || u.password) return null;
      return u.origin;
    } catch { return null; }
  }
  function parseOriginList(value) {
    const items = Array.isArray(value) ? value : String(value || "").split(/[\s,;]+/);
    const out = [];
    for (const item of items) {
      const origin = normalizeOrigin(item);
      if (origin && !out.includes(origin)) out.push(origin);
    }
    return out;
  }
  function getTransportMode() {
    if (memoryMode) return memoryMode;
    try {
      const stored = localStorage.getItem("apk-family:google-play:mode") || "";
      if (["auto", "direct", "worker", "fallback"].includes(stored)) return stored;
    } catch {}
    return "auto";
  }
  function setTransportMode(next) {
    if (!["auto", "direct", "worker", "fallback"].includes(next)) throw new Error("Unknown transport mode");
    memoryMode = next;
    try { localStorage.setItem("apk-family:google-play:mode", next); } catch {}
    circuitState.clear();
    return next;
  }
  function getFallbackOrigins() {
    const list = [];
    if (memoryFallbacks) list.push(...memoryFallbacks);
    else {
      try { list.push(...parseOriginList(localStorage.getItem("apk-family:google-play:fallbacks") || "")); } catch {}
    }
    try {
      const urlParam = new URLSearchParams(location?.search || "").get("worker");
      if (urlParam) list.unshift(...parseOriginList(urlParam));
    } catch {}
    if (Array.isArray(window.PLAY_FALLBACK_WORKERS)) list.push(...parseOriginList(window.PLAY_FALLBACK_WORKERS));
    return parseOriginList(list);
  }
  function setFallbackOrigins(value) {
    const parsed = parseOriginList(value);
    memoryFallbacks = parsed;
    try {
      if (parsed.length) localStorage.setItem("apk-family:google-play:fallbacks", parsed.join("\n"));
      else localStorage.removeItem("apk-family:google-play:fallbacks");
    } catch {}
    circuitState.clear();
    return parsed;
  }
  function isCircuitOpen(origin) {
    const entry = circuitState.get(origin);
    return Boolean(entry && entry.until > Date.now());
  }
  function markOriginSuccess(origin) {
    circuitState.delete(origin);
    lastActiveOrigin = origin;
  }
  function markOriginFailure(origin) {
    const prev = circuitState.get(origin);
    const failures = (prev?.failures || 0) + 1;
    const delay = Math.min(60000, 15000 * (2 ** Math.min(failures - 1, 2)));
    circuitState.set(origin, { failures, until: Date.now() + delay });
  }
  function orderedOrigins() {
    const baseOrigin = hostname().endsWith(".workers.dev") ? location.origin : WORKER_ORIGIN;
    const fallbacks = getFallbackOrigins();
    const raw = getTransportMode() === "fallback" ? [...fallbacks, baseOrigin] : [baseOrigin, ...fallbacks];
    const unique = parseOriginList(raw);
    return [...unique.filter(o => !isCircuitOpen(o)), ...unique.filter(o => isCircuitOpen(o))];
  }

  function hostname() { return String(location?.hostname || ""); }
  function mode() {
    const host = hostname();
    if (host.endsWith(".workers.dev")) return "cloudflare-workers";
    if (host === "basil-as.github.io") return "github-pages-via-cloudflare";
    if (host === "localhost" || host === "127.0.0.1") return "local-via-cloudflare";
    return "external-cloudflare";
  }
  function apiOrigin() {
    const origins = orderedOrigins();
    if (lastActiveOrigin && origins.includes(lastActiveOrigin) && !isCircuitOpen(lastActiveOrigin)) return lastActiveOrigin;
    return origins[0] || (hostname().endsWith(".workers.dev") ? location.origin : WORKER_ORIGIN);
  }
  function apiUrl(path, origin = apiOrigin()) { return `${origin}${path}`; }

  function utf8ToB64(value) {
    const bytes = new TextEncoder().encode(String(value));
    let binary = "";
    bytes.forEach(byte => { binary += String.fromCharCode(byte); });
    return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
  }
  function encodeHeaders(headers) { return utf8ToB64(JSON.stringify(headers || {})); }
  function parseForwardedHeaders(url) {
    const headers = {};
    for (const item of url.searchParams.getAll("reqHeaders")) {
      const colon = item.indexOf(":");
      if (colon <= 0) continue;
      headers[item.slice(0, colon)] = item.slice(colon + 1);
    }
    return headers;
  }

  function mergeProfile(body) {
    if (!body || typeof body !== "string") return body;
    try {
      const profile = JSON.parse(body);
      if (profileOptions.locale) {
        const primary = profileOptions.locale;
        const fallback = primary.toLowerCase().startsWith("ru") ? "en-US" : "ru-RU";
        profile.Locales = `${primary},${fallback}`;
      }
      if (profileOptions.density) profile["Screen.Density"] = profileOptions.density;
      const operator = COUNTRY_MCC[profileOptions.country];
      if (operator) {
        const mccMnc = `${operator[0]}${operator[1]}`;
        profile.CellOperator = mccMnc;
        profile.SimOperator = mccMnc;
      } else {
        // Auto must not silently inherit a country-specific MCC/MNC from a
        // previous cached profile. Keep the base device values untouched.
      }
      return JSON.stringify(profile);
    } catch {
      return body;
    }
  }

  function relayTarget(url) {
    if (url.hostname !== "corsproxy.io") return null;
    const raw = url.searchParams.get("url");
    if (!raw) return null;
    try { return new URL(raw); } catch { return null; }
  }
  function isLegacyAuth(url) { return url.hostname === "auroraoss.com" && url.pathname === "/api/auth"; }
  function isFdfe(url) { return url.hostname === "android.clients.google.com" && url.pathname.startsWith("/fdfe/"); }
  function applyCountry(url) {
    if (profileOptions.country && isFdfe(url) && !url.searchParams.has("gl")) url.searchParams.set("gl", profileOptions.country);
    return url;
  }
  function isGoogleDownload(url) {
    const host = url.hostname.toLowerCase();
    return url.protocol === "https:" && (
      host === "play.googleapis.com" || host === "android.clients.google.com" ||
      host.endsWith(".googleusercontent.com") || host.endsWith(".ggpht.com") || host.endsWith(".googleapis.com")
    );
  }

  async function workerFetch(path, init = {}) {
    const headers = new Headers(init.headers || {});
    if (profileOptions.country) headers.set("X-Play-Country", profileOptions.country);
    const origins = orderedOrigins();
    let lastError = null;
    for (let i = 0; i < origins.length; i++) {
      const origin = origins[i];
      init.signal?.throwIfAborted?.();
      const timeout = AbortSignal.timeout(30000);
      const signal = init.signal && typeof AbortSignal.any === "function" ? AbortSignal.any([init.signal, timeout]) : (init.signal || timeout);
      try {
        const response = await nativeFetch(apiUrl(path, origin), { ...init, headers, signal, cache: "no-store", referrerPolicy: "no-referrer" });
        if (RETRYABLE_HTTP.has(response.status) && i < origins.length - 1) {
          markOriginFailure(origin);
          void response.body?.cancel?.().catch(() => {});
          continue;
        }
        if (response.ok || response.status < 500) markOriginSuccess(origin);
        else markOriginFailure(origin);
        return response;
      } catch (error) {
        if (init.signal?.aborted) throw error;
        markOriginFailure(origin);
        lastError = error;
        if (i === origins.length - 1) throw error;
      }
    }
    throw lastError || new Error("Google Play Worker unavailable");
  }

  async function authFetch(body, init = {}) {
    const headers = new Headers(init.headers || {});
    headers.set("Content-Type", "application/json");
    return workerFetch("/api/auth", { ...init, method: "POST", headers, body: mergeProfile(body) });
  }

  async function patchedFetch(input, init = {}) {
    const sourceUrl = (() => {
      try { return new URL(typeof input === "string" || input instanceof URL ? input : input.url); }
      catch { return null; }
    })();
    if (!sourceUrl) return nativeFetch(input, init);

    if (isLegacyAuth(sourceUrl)) return authFetch(init.body, init);

    const target = relayTarget(sourceUrl);
    if (!target) return nativeFetch(input, init);
    const forwarded = parseForwardedHeaders(sourceUrl);
    const headers = new Headers(init.headers || {});
    headers.set("X-Play-Headers", encodeHeaders(forwarded));

    if (isLegacyAuth(target)) return authFetch(init.body, { ...init, headers });
    if (isFdfe(target)) {
      applyCountry(target);
      const suffix = `${target.pathname.slice("/fdfe".length)}${target.search}`;
      return workerFetch(`/api/fdfe${suffix}`, { ...init, headers });
    }
    if (isGoogleDownload(target)) {
      const params = new URLSearchParams({ url: target.href, h: encodeHeaders(forwarded) });
      return workerFetch(`/api/download?${params}`, { method: "GET", headers: {} });
    }
    throw new Error(`Blocked legacy relay target: ${target.hostname}`);
  }

  function downloadHeaders(file) {
    const headers = {};
    if (Array.isArray(file?.cookies) && file.cookies.length) {
      headers.Cookie = file.cookies.filter(item => item?.name).map(item => `${item.name}=${item.value || ""}`).join("; ");
    }
    return headers;
  }
  function downloadUrl(file, name = "") {
    if (!file?.url) return "#";
    const params = new URLSearchParams({ url: file.url, h: encodeHeaders(downloadHeaders(file)) });
    if (name) params.set("name", name);
    return apiUrl(`/api/download?${params}`);
  }

  // A cookie-free delivery URL is eligible for a direct, credential-free
  // request. Existing authorization and signed delivery are unchanged.
  function directDownloadUrl(file) {
    if(file?.cookies?.length||!file?.url)return null;
    try{
      const u=new URL(file.url),h=u.hostname;
      if(u.protocol!=="https:"||u.port||u.username||u.password||!(h==="play.googleapis.com"||h==="android.clients.google.com"||h.endsWith(".googleusercontent.com")))return null;
      return u.href;
    }catch{return null;}
  }
  async function fetchDownload(file,{signal,forceWorker=false}={}) {
    const modePref = getTransportMode();
    const direct = (!forceWorker && modePref !== "worker") ? directDownloadUrl(file) : null;
    const init = { cache: "no-store", referrerPolicy: "no-referrer", credentials: "omit" };
    const tryDirect = async () => {
      if (!direct) return null;
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 4500);
      try {
        const r = await nativeFetch(direct, { ...init, redirect: "error", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(600000), ...(signal ? [signal] : [])]) });
        if (r.ok) return r;
        void r.body?.cancel().catch(() => {});
      } catch (e) { if (signal?.aborted) throw e; }
      finally { clearTimeout(timer); }
      return null;
    };
    const tryWorkers = async () => {
      const origins = orderedOrigins();
      const params = new URLSearchParams({ url: file.url, h: encodeHeaders(downloadHeaders(file)) });
      if (file.name) params.set("name", file.name);
      let lastError = null;
      for (let i = 0; i < origins.length; i++) {
        const origin = origins[i];
        try {
          const r = await nativeFetch(`${origin}/api/download?${params}`, { ...init, signal: AbortSignal.any([AbortSignal.timeout(600000), ...(signal ? [signal] : [])]) });
          if (RETRYABLE_HTTP.has(r.status) && i < origins.length - 1) {
            markOriginFailure(origin);
            void r.body?.cancel().catch(() => {});
            continue;
          }
          if (r.ok) { markOriginSuccess(origin); return r; }
          if (i < origins.length - 1) { void r.body?.cancel().catch(() => {}); continue; }
          return r;
        } catch (e) {
          if (signal?.aborted) throw e;
          markOriginFailure(origin);
          lastError = e;
        }
      }
      if (lastError) throw lastError;
      return null;
    };

    if (!forceWorker && modePref === "direct") {
      // Browser-first with automatic fallback to Worker if direct CDN fails
      const directRes = await tryDirect();
      if (directRes) return directRes;
      const workerRes = await tryWorkers();
      if (workerRes) return workerRes;
      throw new Error("Google Play download unavailable");
    }

    // Worker-first (auto / worker / fallback) with automatic fallback to direct CDN if all Workers fail
    let workerError = null;
    try {
      const workerRes = await tryWorkers();
      if (workerRes && workerRes.ok) return workerRes;
      if (workerRes && !direct) return workerRes;
      if (workerRes) void workerRes.body?.cancel().catch(() => {});
    } catch (e) {
      if (signal?.aborted) throw e;
      workerError = e;
    }
    if (direct) {
      const directRes = await tryDirect();
      if (directRes) return directRes;
    }
    throw workerError || new Error("Google Play download unavailable");
  }
  function profileSignature(value) {
    return `${value.country}|${value.locale}|${value.density}`;
  }
  function setProfileOptions(next = {}) {
    const normalized = {
      locale: String(next.locale || "ru-RU"),
      density: next.density ? String(next.density) : "",
      country: String(next.country || "").trim().toUpperCase()
    };
    const signature = profileSignature(normalized);
    let persisted = "";
    try { persisted = localStorage.getItem(PROFILE_SIGNATURE_KEY) || ""; } catch {}
    const changed = signature !== profileSignature(profileOptions) || signature !== persisted;
    profileOptions = normalized;
    if (changed) clearAuthCache();
    try { localStorage.setItem(PROFILE_SIGNATURE_KEY, signature); } catch {}
    return changed;
  }

  async function probeOrigins() {
    const origins = orderedOrigins();
    return Promise.all(origins.map(async origin => {
      const started = Date.now();
      try {
        const response = await nativeFetch(apiUrl("/api/health", origin), { cache: "no-store", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(8000) });
        const latencyMs = Date.now() - started;
        let data = null;
        try { data = await response.json(); } catch {}
        const ok = Boolean(response.ok && data?.ok === true);
        if (ok) markOriginSuccess(origin);
        else if (RETRYABLE_HTTP.has(response.status)) markOriginFailure(origin);
        return { origin, ok, status: response.status, latencyMs, data };
      } catch (error) {
        markOriginFailure(origin);
        return { origin, ok: false, status: 0, latencyMs: Date.now() - started, error: error?.message || String(error) };
      }
    }));
  }

  async function health() {
    const origins = orderedOrigins();
    let last = { ok: false, authMode: "unreachable" };
    for (const origin of origins) {
      try {
        const response = await nativeFetch(apiUrl("/api/health", origin), { cache: "no-store", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(8000) });
        if (!response.ok) {
          markOriginFailure(origin);
          last = { ok: false, status: response.status, authMode: "unknown" };
          continue;
        }
        const data = await response.json();
        if (data?.ok) {
          markOriginSuccess(origin);
          return { ...data, activeOrigin: origin, fallbackCount: getFallbackOrigins().length };
        }
        last = data || last;
      } catch (error) {
        markOriginFailure(origin);
        last = { ok: false, authMode: "unreachable", error: error?.message || String(error) };
      }
    }
    return last;
  }

  const familyControl = Object.freeze({
    getMode: getTransportMode,
    setMode: setTransportMode,
    getFallbacks: getFallbackOrigins,
    setFallbacks: setFallbackOrigins,
    orderedWorkerOrigins: orderedOrigins,
    activeOrigin: apiOrigin,
    probeOrigins,
    reset: () => { circuitState.clear(); lastActiveOrigin = null; }
  });

  window.fetch = patchedFetch;
  window.ApkFamilyTransport = familyControl;
  window.PlayTransport = Object.freeze({
    version: VERSION,
    workerOrigin: WORKER_ORIGIN,
    getMode: mode,
    getTransportMode,
    setTransportMode,
    getFallbackOrigins,
    setFallbackOrigins,
    probeOrigins,
    getApiOrigin: apiOrigin,
    isConfigured: () => Boolean(apiOrigin()),
    authUrl: () => apiUrl("/api/auth"),
    health,
    downloadUrl,
    directDownloadUrl,
    fetchDownload,
    setProfileOptions,
    clearAuthCache,
    nativeFetch
  });
})();
