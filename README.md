# Google Play APK Downloader

[![Release](https://img.shields.io/github/v/release/Basil-AS/google-play-downloader?style=flat-square)](https://github.com/Basil-AS/google-play-downloader/releases/latest)
[![Verify web app](https://github.com/Basil-AS/google-play-downloader/actions/workflows/verify.yml/badge.svg)](https://github.com/Basil-AS/google-play-downloader/actions/workflows/verify.yml)
[![Browser & CLI](https://github.com/Basil-AS/google-play-downloader/actions/workflows/ui-smoke.yml/badge.svg)](https://github.com/Basil-AS/google-play-downloader/actions/workflows/ui-smoke.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg?style=flat-square)](./LICENSE)
[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square&logo=node.js&logoColor=white)](./download_googleplay.mjs)

Неофициальный open-source веб-инструмент для поиска приложений в **Google Play** и получения корректного результата для выбранного Android device profile: одного оригинального APK при монолитной delivery либо локально собранного `.apks` из оригинальных split APK прямо в браузере (без внешних CDN). OBB и другие не-APK extras отображаются отдельно.

**Основной frontend:** https://basil-as.github.io/google-play-downloader/

## Архитектура

Проект приведён к той же схеме, что и `Basil-AS/rustore-downloader`:

```text
GitHub Pages
    ↓
browser UI
    ↓
google-play-downloader.basil-as.workers.dev
    ├─ /api/auth       → self-hosted Google auth или свой dispenser
    ├─ /api/fdfe/*     → android.clients.google.com/fdfe
    └─ /api/download   → Google delivery CDN
```

Cloudflare Worker не является APK-зеркалом: файлы не сохраняются на проекте. Он выполняет server-side auth/transport к Android FDFE и передаёт временные download cookies, которые обычный GitHub Pages JavaScript не может надёжно отправлять напрямую.

## Возможности

- поиск по названию через Google Play FDFE;
- debounce + `AbortController`;
- dropdown-подсказки;
- двухминутный search cache: подсказки и основная выдача переиспользуют один FDFE search;
- локальное ранжирование и отсечение нерелевантного мусора;
- максимум 8 релевантных карточек в обычной выдаче;
- полный package name и Google Play URL ищутся точно;
- package prefix с точкой на конце (`com.google.`) жёстко фильтрует package ID из результатов Google Play search;
- ARM64 (`arm64-v8a`, включая ARMv8/ARMv9 устройства), ARMv7, x86_64, x86 и Android TV;
- country/region, locale и расширенный density override;
- inline `?`-справка по ABI, региону, locale, density, auth cache и формату выдачи;
- self-hosted auth через Cloudflare Worker;
- `details → purchase → delivery`;
- автоматический формат выдачи: монолитная delivery → один APK, split delivery → один SAI-compatible `.apks`;
- состав base/split APK показывается справочно без вводящих в заблуждение отдельных кнопок скачивания;
- OBB и другие не-APK extras доступны отдельно, если Google Play их выдал;
- HTTP Range для больших Google CDN downloads через Worker;
- `/api/health` показывает, настроена ли серверная авторизация.

> В Android нет отдельного ABI `armv9`. Поддерживаемый NDK ABI для 64-bit ARM называется `arm64-v8a`; ARMv9-устройства продолжают использовать его. ARMv9-функции вроде PAC/BTI могут применяться внутри того же `arm64-v8a` build.

> В отличие от RuStore, приватный Play search не предоставляет надёжный публичный способ перечислить **все** приложения по package-prefix. Поэтому prefix-режим здесь строгий по `startsWith`, но ограничен кандидатами, которые вернула поисковая выдача Google Play.

## Cloudflare Worker

Создай Worker из GitHub-репозитория и укажи:

```text
Repository: Basil-AS/google-play-downloader
Production branch: master
Build command: npm run build
Deploy command: npx wrangler deploy
Root directory: /
```

`Protect with Cloudflare Access` не включай.

Ожидаемый production URL:

```text
https://google-play-downloader.basil-as.workers.dev
```

Он уже прописан backend-адресом для GitHub Pages в `api-patch.js`.

### Авторизация Google Play

Публичный `auroraoss.com` больше не используется проектом как backend по умолчанию. Настрой один из вариантов:

**Direct Google auth (рекомендуется для self-hosted инстанса):** в Cloudflare Worker добавь encrypted secrets `GOOGLE_ACCOUNT_EMAIL` и `GOOGLE_AAS_TOKEN`. Используй отдельный технический/одноразовый Google account. AAS token должен начинаться с `aas_et/`. Секреты остаются в Worker и не передаются фронтенду.

**Свой dispenser:** задай Worker variable `PLAY_DISPENSER_URL` со своим HTTPS Aurora-compatible endpoint.

Подробности: [`AUTH_SETUP.md`](AUTH_SETUP.md).

Проверка после deploy:

```text
https://google-play-downloader.basil-as.workers.dev/api/health
```

Должно вернуть `authMode: "direct-google"` либо `authMode: "custom-dispenser"`. `unconfigured` означает, что Worker работает, но поиск ещё не может получить Play auth token.

## Безопасность Worker

Worker не является универсальным proxy. FDFE разрешены только `/fdfe/search`, `/fdfe/details`, `/fdfe/purchase`, `/fdfe/delivery`. Download proxy принимает только HTTPS URL на разрешённых Google-hosts. CORS внешнего frontend разрешён только для `https://basil-as.github.io` и localhost dev origins.

## Протокольный слой и параллельная поддержка с RuStore

`js/play-client.js` сохраняет Google Play FDFE/protobuf реализацию: device profiles, auth bundle, FDFE headers, protobuf decoder, details, purchase и delivery parsers.

`api-patch.js` — transport adapter. Store-specific FDFE/parser обновляется независимо от общего frontend/Worker-кода.

Общие слои с `rustore-downloader` одинаковые по назначению:

```text
index.html
css/base.css + css/components.css
js/common.js + render.js + actions.js + main.js
api-patch.js
worker/site-worker.js
scripts/build.mjs
wrangler.jsonc
CI
```

## Почему не universal APK

App Bundle обычно доставляется набором подписанных APK (`base.apk`, ABI/density/language/feature splits). Склеивание их в новый «universal APK» потребовало бы пересборки и новой подписи. Поэтому проект сохраняет оригинальные артефакты: если Google дал один APK — скачивается он; если Google дал набор splits — браузер упаковывает исходные APK в `.apks` без переподписи.

## Density

`Density` — логическая плотность экрана в dpi, а не физическое разрешение. Google Play использует её для выбора density config split. По умолчанию device profile использует 420 dpi. В UI доступны стандартные buckets (`120/160/213/240/320/480/640`) и распространённые промежуточные значения (`360/400/420/440/560`). Если известна density конкретного устройства, лучше указывать её точно.

## Ограничения

- Google Play FDFE — приватный reverse-engineered Android API и может измениться без уведомления.
- Direct Google auth требует отдельного аккаунта/AAS token или собственного dispenser.
- Аккаунты могут видеть другой регион/staged rollout и не иметь права на конкретный продукт.
- Paid apps не гарантируются.
- Package-prefix поиск не является полным перечислением каталога.
- Большой `.apks` собирается в памяти браузера; очень крупная split-delivery может потребовать много RAM. Монолитный APK скачивается потоково через Worker.

## Разработка

```bash
npm install
npm run build
npm test
```

Live external smoke оставлен ручным, чтобы downtime Google не делал обычный CI красным.

Проект не использует APKCombo, APKPure, APKMirror и другие APK-зеркала.

См. [`LICENSE`](LICENSE), [`NOTICE`](NOTICE), [`AUTH_SETUP.md`](AUTH_SETUP.md) и [`CONTRIBUTORS.md`](CONTRIBUTORS.md).

Google Play является товарным знаком Google LLC. Репозиторий не связан и не аффилирован с Google или Aurora OSS.


## Связанный проект

[RuStore Downloader](https://basil-as.github.io/rustore-downloader/) — оригинальные APK из RuStore.

### Диагностика delivery

DF-DFERH-01 — отказ Google Play, а не доказательство несовместимости ABI. Проверяйте доступность приложения в выбранном storefront и состояние авторизации. Worker v2 поддерживает отдельный anonymous fallback; его наличие не гарантирует выдачу APK. После обновления Worker требуется реальное smoke-тестирование.


Проверка проблемного приложения в реальном API: `PACKAGE=ru.aliexpress.buyer PLAY_COUNTRY=RU node scripts/resolve-live.mjs`. Скрипт запускает браузерные модули, получает delivery и проверяет первые четыре байта APK через HTTP Range. Региональный отказ считается ошибкой smoke, а не успешной сборкой. Если обе сессии ограничены, используйте официально доступный источник; регион запроса не меняет страну аккаунта автоматически.


[AppGallery Downloader](https://basil-as.github.io/appgallery-downloader/) — загрузчик Android APK из Huawei AppGallery.

## Downloader family parity

The three repositories share `js/family.js`, `tests/family.test.mjs` and `scripts/check-family.mjs`. Keep them byte-identical; coordinate changes in all three PRs. Run `npm run check:family` with sibling checkouts or `npm run check:family -- --remote` after all PRs merge. RuStore main is the canonical shared source. Store-specific APIs and existing deployments remain independent. [Target API contract and rollout](https://github.com/Basil-AS/appgallery-downloader/blob/master/docs/store-family.md).


## Downloader Family 2.2 — API, отказоустойчивость и пакетная загрузка

В веб-интерфейсе нажмите **API и скрипты**:
- **API** — актуальные маршруты (`/api/health`, `/api/auth`, `/api/auth?mode=anonymous`, `/api/fdfe/*`, `/api/download`) и примеры `curl`.
- **Пакетная загрузка** — автономный скрипт [download_googleplay.mjs](https://basil-as.github.io/google-play-downloader/download_googleplay.mjs) (`download.mjs` сохранён как совместимый алиас).
- **Транспорт и резерв** — выбор режима отказоустойчивости (`auto`, `worker`, `fallback`, `direct`), добавление резервных Cloudflare Worker-зеркал (также через `?worker=https://mirror.example.workers.dev`), живая диагностика узлов и сброс адаптивного Circuit Breaker (`15s → 30s → 60s`).

В карточке выдачи главная кнопка сразу сохраняет единый финальный файл `<package>-<versionName>-<versionCode>-google-play-<arch>.apk` или `.apks`, а в раскрываемом меню **«Сырые ссылки и данные магазина»** доступны отдельные файлы (Worker + прямой Google CDN), страница Google Play и JSON-метаданные. На стороне Worker поддерживается цепочка резервных анонимных диспенсеров (`PLAY_DISPENSER_URLS`) и транзиентные ретраи FDFE.

Требуется только Node.js 22+ (Windows, macOS, Linux). `zip`, `unzip`, Git Bash, WSL и npm-пакеты не нужны. APK проверяются потоково (ZIP/ZIP64, CRC32 и AndroidManifest.xml); APKS собирается средствами Node.js без изменения исходных байтов.

```bash
node download_googleplay.mjs org.mozilla.firefox --arch arm64
node download_googleplay.mjs --file packages.txt
node download_googleplay.mjs --failed
node download_googleplay.mjs search "Firefox"
node download_googleplay.mjs details org.mozilla.firefox
node download_googleplay.mjs resolve org.mozilla.firefox --arch arm64
node download_googleplay.mjs health
node download_googleplay.mjs org.mozilla.firefox --fallback-worker https://mirror.example.workers.dev
node download_googleplay.mjs --help
```

| Параметр CLI | Назначение |
| --- | --- |
| `--transport MODE` | `auto` (direct CDN + Worker failover), `worker` (только Worker + зеркала), `fallback` (зеркала первыми) |
| `--worker URL` | Переопределить основной Worker origin (HTTPS или `localhost`) |
| `--fallback-worker URL` | Резервные Worker-зеркала (повторяемый или через запятую; также `APK_FAMILY_FALLBACK_WORKERS`) |
| `--arch PROFILE` | Профиль устройства: `arm64`, `armv7`, `x86_64`, `x86`, `tv` |
| `--country CC` | Код региона: `RU`, `DE`, `US`, `GB`, `IN` (по умолчанию авто) |
| `--locale` / `--density` | Локаль (`ru-RU`) и плотность экрана (DPI) |
| `health` | Диагностика доступности и задержки основного и резервных узлов в JSON |

Сборка standalone CLI: `node scripts/build-cli.mjs`, контроль актуальности: `node scripts/build-cli.mjs --check`. Общие модули синхронизируются побайтово через `npm run check:family -- --remote`.
