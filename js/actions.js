import {
  P, transport, state, dom,
  PACKAGE_RE, PACKAGE_PREFIX_RE, PACKAGE_LIKE_RE,
  normalize, extractPackage, escapeHtml,
  fileRows, selectedArchitectures, settings
} from "./common.js?v=2.3.2";
import {
  setStatus, emptyState, loadingState, showError,
  startProgress, progress, stopProgress,
  renderResults, renderSelectedApp, renderResolved
} from "./render.js?v=2.3.2";
import { canonicalDownloadName } from "./family.js";
import { storedZipBlob, readStreamWithProgress, triggerBlobDownload, createProgressWidget } from "./family-apks.js";

const SEARCH_TTL_MS = 2 * 60 * 1000;
const SEARCH_CACHE_PREFIX = `gpd:search:${String(transport?.version || "unknown")}:`;
const MAX_VISIBLE_RESULTS = 15;
const ARCH_LABELS = {
  arm64: "ARM64", armv7: "ARMv7", x86_64: "x86_64", x86: "x86", tv: "Android TV"
};
const GENERIC_PACKAGE_PARTS = new Set(["com", "ru", "org", "net", "io", "app", "android"]);

function profileSignature(cfg) {
  return `${cfg.country || ""}|${cfg.locale || ""}|${cfg.density || ""}`;
}

function configureTransport(cfg) {
  return transport.setProfileOptions({
    country: cfg.country,
    locale: cfg.locale,
    density: cfg.density
  });
}

function cacheKey(query, cfg) {
  return `${normalize(query)}|${profileSignature(cfg)}`;
}

function sessionRead(key) {
  try {
    const raw = sessionStorage.getItem(`${SEARCH_CACHE_PREFIX}${key}`);
    if (!raw) return null;
    const value = JSON.parse(raw);
    return value?.expiresAt > Date.now() && Array.isArray(value.rows) ? value.rows : null;
  } catch {
    return null;
  }
}

function sessionWrite(key, rows) {
  try {
    sessionStorage.setItem(`${SEARCH_CACHE_PREFIX}${key}`, JSON.stringify({
      expiresAt: Date.now() + SEARCH_TTL_MS,
      rows
    }));
  } catch {}
}

async function cachedSearch(query, signal, cfg, fresh = false) {
  const key = cacheKey(query, cfg);
  const memory = state.searchCache.get(key);
  signal?.throwIfAborted();
  if (!fresh && memory?.expiresAt > Date.now()) return memory.rows;

  const stored = sessionRead(key);
  if (!fresh && stored) {
    state.searchCache.set(key, { expiresAt: Date.now() + SEARCH_TTL_MS, rows: stored });
    return stored;
  }

  const rows = await P.search(query, "arm64", {
    signal,
    country: cfg.country,
    locale: cfg.locale,
    density: cfg.density,
    fresh
  });
  if(rows.length){state.searchCache.set(key, { expiresAt: Date.now() + SEARCH_TTL_MS, rows });sessionWrite(key, rows)}
  return rows;
}

function cleanResults(rows) {
  const seen = new Set();
  return rows
    .filter(row => row?.package && !seen.has(row.package) && seen.add(row.package))
    .slice(0, MAX_VISIBLE_RESULTS);
}

function packagePrefixSeed(prefix) {
  const parts = normalize(prefix).replace(/\.$/, "").split(".").filter(Boolean);
  return [...parts].reverse().find(part => part.length >= 3 && !GENERIC_PACKAGE_PARTS.has(part)) ||
    parts.at(-1) || prefix;
}

async function searchPrefix(prefix, signal, cfg, fresh) {
  const normalizedPrefix = normalize(prefix);
  const seed = packagePrefixSeed(prefix);
  const queries = [...new Set([prefix, seed])];
  const batches = [];
  for (const query of queries) batches.push(await cachedSearch(query, signal, cfg, fresh));

  const seen = new Set();
  return batches.flat()
    .filter(row => normalize(row?.package).startsWith(normalizedPrefix))
    .filter(row => row.package && !seen.has(row.package) && seen.add(row.package))
    .sort((a, b) => String(a.title || a.package).localeCompare(String(b.title || b.package), "ru"));
}

export async function selectPackage(packageName, options = {}) {
  abortResolve();
  const pkg = extractPackage(packageName) || packageName;
  if (!PACKAGE_RE.test(pkg)) throw new Error("Некорректный package name");

  let signal = options.signal;
  if (!signal) {
    state.searchController?.abort();
    state.searchController = new AbortController();
    signal = state.searchController.signal;
  }

  state.query = pkg;
  const cfg = settings();
  const profileChanged = configureTransport(cfg);
  startProgress(`Получаю карточку ${pkg} из Google Play…`);
  setStatus("Google Play: details…", "loading");

  try {
    const { app } = await P.details(pkg, "arm64", {
      signal,
      country: cfg.country,
      locale: cfg.locale,
      density: cfg.density,
      fresh: cfg.fresh || profileChanged
    });
    signal?.throwIfAborted();
    if (!app?.package || normalize(app.package) !== normalize(pkg)) {
      throw new Error("Google Play не вернул точное совпадение package");
    }
    state.app = app;
    state.resolved = [];
    renderSelectedApp(app);
    dom.variantsCard.hidden = true;
    renderResults([app]);
    setStatus("Точное совпадение", "ok");
    dom.appCard.scrollIntoView({ behavior: "smooth", block: "start" });
    return app;
  } finally {
    stopProgress();
  }
}

export async function searchApps(query) {
  const trimmed = String(query || "").trim();
  if (trimmed.length < 2) return;

  abortResolve();
  state.app = null;
  state.searchController?.abort();
  const controller = new AbortController();
  state.searchController = controller;
  state.query = trimmed;
  dom.appCard.hidden = true;
  dom.variantsCard.hidden = true;

  const exact = extractPackage(trimmed);
  if (exact) {
    loadingState("Проверяем точный package name…");
    try {
      await selectPackage(exact, { signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted || state.searchController!==controller || error?.name === "AbortError") return;
      const missing=error?.code==="NOT_FOUND"||error?.status===404;
      showError(missing?"Package недоступен в выбранном профиле":"Не удалось получить карточку Google Play", error?.message || String(error));
      setStatus(missing?"Точного совпадения нет":"Ошибка Google Play API", "error");
    }
    return;
  }

  const cfg = settings();
  const profileChanged = configureTransport(cfg);
  loadingState(PACKAGE_PREFIX_RE.test(trimmed)
    ? `Ищем package prefix ${trimmed}*…`
    : "Ищем приложения в Google Play…");
  setStatus("Google Play: search…", "loading");
  startProgress("Google Play auth → FDFE search…");

  try {
    let rows;
    if (PACKAGE_PREFIX_RE.test(trimmed)) {
      rows = await searchPrefix(trimmed, controller.signal, cfg, cfg.fresh || profileChanged);
      if (controller.signal.aborted || state.query !== trimmed) return;
      if (!rows.length) {
        emptyState("Совпадений по package prefix нет",
          `Google Play search не вернул пакеты, начинающиеся на ${trimmed}`);
        setStatus("Prefix: 0");
        return;
      }
      renderResults(rows);
      setStatus(`По префиксу: ${rows.length}`, "ok");
      return;
    }

    rows = await cachedSearch(trimmed, controller.signal, cfg, cfg.fresh || profileChanged);
    if (controller.signal.aborted || state.query !== trimmed) return;
    const apps = cleanResults(rows);
    if (!apps.length) {
      emptyState("Google Play не вернул карточки приложений",
        "Попробуйте другой запрос или полный package name / ссылку Google Play.");
      setStatus("Результатов нет");
      return;
    }
    renderResults(apps);
    setStatus(`Google Play вернул: ${apps.length}`, "ok");
  } catch (error) {
    if (controller.signal.aborted || state.searchController!==controller || error?.name === "AbortError") return;
    console.error(error);
    showError("Не удалось обратиться к Google Play", `${error?.message || error}. Попробуйте ещё раз.`);
    setStatus("Google Play: error", "error");
  } finally {
    stopProgress();
  }
}

export async function updateSuggestions(query) {
  state.suggestionController?.abort();
  const controller = new AbortController();
  state.suggestionController = controller;
  if (query.length < 2 || PACKAGE_LIKE_RE.test(query)) {
    dom.suggestions.hidden = true;
    return;
  }

  try {
    const cfg = settings();
    const profileChanged = configureTransport(cfg);
    const rows = await cachedSearch(query, controller.signal, cfg, cfg.fresh || profileChanged);
    if (controller.signal.aborted ||
        dom.searchInput.value.trim() !== query ||
        document.activeElement !== dom.searchInput) return;

    const suggestions = cleanResults(rows).slice(0, 5);
    dom.suggestions.innerHTML = suggestions.map(item =>
      `<button type="button" data-suggestion-package="${escapeHtml(item.package)}">` +
      `<span>${escapeHtml(item.title || item.package)}</span>` +
      `<small>${escapeHtml(item.package)}</small></button>`
    ).join("");
    dom.suggestions.hidden = !suggestions.length;
  } catch (error) {
    if (error?.name !== "AbortError") dom.suggestions.hidden = true;
  }
}

function abortResolve() {
  state.resolveController?.abort();
  state.resolveController = null;
}

async function resolveOne(packageName, arch, cfg, signal, fresh) {
  const opts = { signal, fresh, country: cfg.country, locale: cfg.locale, density: cfg.density };
  try {
    return await P.resolve(packageName, arch, opts);
  } catch (error) {
    if (signal.aborted) throw error;
    const message = String(error?.message || error);
    if (error?.code === "PLAY_FALLBACK_FAILED" || error?.code === "GEO_RESTRICTED") throw error;
    if (!fresh && /(?:401|403|auth|token|credential)/i.test(message)) {
      transport.clearAuthCache();
      return P.resolve(packageName, arch, { ...opts, fresh: true });
    }
    throw error;
  }
}

export async function resolveSelected() {
  if (!state.app) return;
  const packageName = state.app.package;
  const arches = selectedArchitectures();
  if (!arches.length) throw new Error("Выберите хотя бы одну архитектуру");

  abortResolve();
  const controller = new AbortController();
  state.resolveController = controller;
  state.resolved = [];
  const cfg = settings();
  const profileChanged = configureTransport(cfg);
  const button = document.querySelector("#resolveButton");
  button.disabled = true;
  dom.variantsCard.hidden = true;
  startProgress("Получаю delivery из Google Play…");
  const failures = [];

  try {
    for (let index = 0; index < arches.length; index++) {
      const arch = arches[index];
      progress(`${ARCH_LABELS[arch] || arch}: details → delivery → acquire/purchase fallback (${index + 1}/${arches.length})`);
      try {
        const result = await resolveOne(
          packageName,
          arch,
          cfg,
          controller.signal,
          cfg.fresh || profileChanged
        );
        if (controller.signal.aborted || state.resolveController !== controller) return;
        result.arch = arch;
        result.archLabel = ARCH_LABELS[arch] || arch;
        state.resolved.push(result);
      } catch (error) {
        if (controller.signal.aborted) return;
        failures.push(`${ARCH_LABELS[arch] || arch}: ${error?.message || error}`);
      }
    }

    renderResolved();
    dom.variantsCard.hidden = false;
    dom.variantCount.textContent = String(state.resolved.length);
    dom.diagnostics.textContent = failures.join("\n");
    dom.diagnosticsBlock.hidden = failures.length === 0;
    dom.diagnosticsBlock.open = failures.length > 0 && state.resolved.length === 0;
    setStatus(
      state.resolved.length ? `Google Play: ${state.resolved.length} profiles` : "Google Play: delivery error",
      state.resolved.length ? "ok" : "error"
    );
    dom.variantsCard.scrollIntoView({ behavior: "smooth", block: "start" });
  } finally {
    if (!state.resolveController || state.resolveController === controller) button.disabled = false;
    if (state.resolveController === controller) stopProgress();
  }
}

export async function makeApks(arch, button) {
  const result = state.resolved.find(item => item.arch === arch);
  if (!result) return;

  const files = fileRows(result).filter(file => /\.apk$/i.test(file.name) && file.url);
  if (!files.length) throw new Error("Google Play не отдал APK-файлы для этого профиля");
  const total = files.reduce((sum, file) => sum + Number(file.size || 0), 0);
  if (total > 500 * 1024 * 1024 &&
      !window.confirm(`Для APKS браузеру нужно обработать около ${Math.round(total / 1024 / 1024)} МБ в памяти. Продолжить?`)) return;

  const variantEl = button.closest(".variant");
  let widget = variantEl?.querySelector(".family-progress")?.__widget;
  if (!widget && variantEl) {
    widget = createProgressWidget(variantEl.querySelector(".variant-head") || variantEl);
    widget.element.__widget = widget;
  }

  button.disabled = true;
  widget?.start(`Сборка APKS (${files.length} APK) в браузере…`);
  startProgress(`${ARCH_LABELS[arch] || arch}: собираю APKS прямо в браузере…`);
  try {
    const zipEntries = [];
    const loadedPerFile = new Array(files.length).fill(0);
    const fetchPartBlob = async (file, index, stepLabel) => {
      const attempt = async (forceWorker) => {
        const response = await transport.fetchDownload(file, { forceWorker });
        if (!response.ok) throw new Error(`${file.name}: HTTP ${response.status}`);
        const blob = await readStreamWithProgress(response, {
          expectedSize: Number(file.size || 0),
          onProgress: loaded => {
            loadedPerFile[index] = loaded;
            const sumLoaded = loadedPerFile.reduce((a, b) => a + b, 0);
            widget?.update({ label: stepLabel, loaded: sumLoaded, total, detail: forceWorker ? "Worker" : "Прямой CDN / Worker" });
          }
        });
        const expected = String(file.sha256 || file.sha1 || "");
        if (/^(?:[a-f0-9]{64}|[a-f0-9]{40})$/i.test(expected)) {
          const bytes = await blob.arrayBuffer();
          const digest = await crypto.subtle.digest(expected.length === 64 ? "SHA-256" : "SHA-1", bytes);
          const actual = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
          if (actual !== expected.toLowerCase()) throw new Error(`${file.name}: контрольная сумма не совпала`);
        }
        return blob;
      };
      try {
        return await attempt(false);
      } catch (firstErr) {
        if (transport.getTransportMode?.() === "worker") throw firstErr;
        loadedPerFile[index] = 0;
        widget?.update({ label: `${stepLabel} (повтор через Worker…)`, loaded: loadedPerFile.reduce((a, b) => a + b, 0), total, detail: "Worker" });
        return await attempt(true);
      }
    };
    for (let index = 0; index < files.length; index++) {
      const file = files[index];
      const stepLabel = `Загрузка ${index + 1}/${files.length}: ${file.name}`;
      progress(`${ARCH_LABELS[arch] || arch}: ${stepLabel}`);
      const blob = await fetchPartBlob(file, index, stepLabel);
      zipEntries.push({ name: file.name, blob });
    }
    zipEntries.push({
      name: "meta.sai_v1.json",
      blob: new Blob([JSON.stringify({
        label: `${result.app.title || result.app.package} ${result.app.version || ""}`.trim(),
        version_name: result.app.version || "",
        version_code: result.delivery.versionCode || result.app.versionCode || 0
      }, null, 2)], { type: "application/json" })
    });

    const archive = await storedZipBlob(zipEntries, {
      onProgress: (done, count, name) => {
        widget?.update({ label: `Упаковка APKS (${done}/${count}): ${name}`, percent: Math.round((done / count) * 100) });
      }
    });
    const finalName = canonicalDownloadName({
      packageName: result.app.package,
      versionName: result.app.version,
      versionCode: result.delivery.versionCode || result.app.versionCode,
      store: "google-play",
      arch,
      ext: "apks"
    });
    triggerBlobDownload(archive, finalName);
    widget?.done("APKS собран в браузере", finalName);
  } catch (error) {
    widget?.fail("Ошибка сборки APKS", error?.message || String(error));
    throw error;
  } finally {
    button.disabled = false;
    stopProgress();
  }
}

export async function makeSingleApk(arch, button) {
  const result = state.resolved.find(item => item.arch === arch);
  if (!result) return;
  const files = fileRows(result).filter(file => /\.apk$/i.test(file.name) && file.url);
  const file = files[0];
  if (!file) throw new Error("Google Play не отдал APK-файл для этого профиля");
  const finalName = canonicalDownloadName({
    packageName: result.app.package,
    versionName: result.app.version,
    versionCode: result.delivery.versionCode || result.app.versionCode,
    store: "google-play",
    arch,
    ext: "apk"
  });
  if (Number(file.size || 0) > 500 * 1024 * 1024) {
    const a = document.createElement("a");
    a.href = transport.downloadUrl(file, finalName);
    a.download = finalName;
    a.rel = "noopener noreferrer";
    a.click();
    return;
  }
  const variantEl = button.closest(".variant");
  let widget = variantEl?.querySelector(".family-progress")?.__widget;
  if (!widget && variantEl) {
    widget = createProgressWidget(variantEl.querySelector(".variant-head") || variantEl);
    widget.element.__widget = widget;
  }
  button.disabled = true;
  widget?.start(`Загрузка APK: ${finalName}`);
  startProgress(`${ARCH_LABELS[arch] || arch}: загружаю APK напрямую в браузере…`);
  try {
    const downloadOnce = async (forceWorker) => {
      const response = await transport.fetchDownload(file, { forceWorker });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await readStreamWithProgress(response, {
        expectedSize: Number(file.size || 0),
        onProgress: (loaded, total) => widget?.update({ label: `Загрузка APK: ${finalName}`, loaded, total, detail: forceWorker ? "Worker" : "Прямой CDN / Worker" })
      });
    };
    let blob;
    try {
      blob = await downloadOnce(false);
    } catch (firstErr) {
      if (transport.getTransportMode?.() === "worker") throw firstErr;
      widget?.update({ label: `Повтор через Worker: ${finalName}`, loaded: 0, total: Number(file.size || 0), detail: "Worker" });
      blob = await downloadOnce(true);
    }
    triggerBlobDownload(blob, finalName);
    widget?.done("APK загружен в браузере", finalName);
  } catch (error) {
    widget?.fail("Ошибка загрузки APK", error?.message || String(error));
    throw error;
  } finally {
    button.disabled = false;
    stopProgress();
  }
}

export function resetApp() {
  state.searchController?.abort();
  abortResolve();
  state.app = null;
  state.resolved = [];
  dom.appCard.hidden = true;
  dom.variantsCard.hidden = true;
}
