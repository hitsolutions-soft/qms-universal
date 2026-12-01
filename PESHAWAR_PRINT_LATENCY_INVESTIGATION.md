# Branch 2 print delay — running-file verification + measured timings

**Date:** 2026-11-08  
**Claim status:** 2–3s physical paper-start target **not claimed passed** (no operator stopwatch for first paper / both copies).

## 1. Running application verification

| Component | Path / identity | Verdict |
|-----------|-----------------|---------|
| Electron | `...\HITZQMS_IBCC_PESHAWAR_Source_v1.0.24\node_modules\electron\dist\electron.exe . --peshawar-dev` | Source-tree Electron (not a packaged installer exe) |
| Backend on `:5100` (before fix) | `node server.js` **PID 24640**, started **2026-11-07 21:17**, health `runtimeRoot` = this workspace `.peshawar-dev\runtime` | **STALE in memory** — process never restarted after print optimizations |
| Electron main (before fix) | Started **2026-11-08 15:24:17**; `main.js`/`preload.js` mtimes **15:35–15:36** | **STALE** — optimizations not loaded |
| Served frontend | `http://127.0.0.1:5100/` → `static/js/main.a2fb2872.js` (mtime 15:40, contains `preferPrinterCache`) | Bundle on disk was new; Electron IPC opts still irrelevant for this dispenser |
| Print mode | Dispenser `DISP-01` settings: **`printMode: "server_printer"`**, `useLocalPrinter: false`, empty `printerName` | **Server print path** (Puppeteer + Sumatra), **not** Electron IPC |
| Selected device | Windows printer **`Xprinter XP-80`**, port **`192.168.1.5`** (TCP/IP), `PrinterStatus=2` → classified **Error / not ready** | Not a classic `USB00x` port; treat as network/IP queue path |

Electron log repeatedly said port-5100 owner was “NOT this workspace's dev backend” but health directories proved it **was** this workspace’s Peshawar runtime — detection mismatch only; reuse prevented a second Express.

### Deployment performed

1. Stopped stale PID 24640 via `scripts/restart-peshawar-backend.js`.
2. Started fresh `backend/server.js` → instance `qms_e2be9e2c409a`, `connectedAt=2026-11-08T10:58:13.490Z`, Chromium warm-up logged.
3. Restarted Electron (PID 2928) so `main.js`/`preload.js` match disk (still secondary while mode is `server_printer`).

## 2. Measured software timings (same process clock)

Tooling: `scripts/measure-print-latency.js` and a follow-up `executePrintJob` probe.  
**Unavailable:** department-tap → ticket-create → reservation HTTP timings from a live kiosk session (not instrumented in this run).  
**Unavailable:** physical first-paper and both-copies completion (stopwatch).

### Windows PowerShell baseline (standalone)

| Call | Elapsed |
|------|---------|
| `Get-Printer` | **1074 ms** |
| `Get-PrintJob` (Xprinter XP-80) | **1077 ms** |

### Cold vs warm printer list (PrintingSystem)

| Stage | ms | Cache |
|-------|----|-------|
| `getPrinters` cold | **1695** then retest **1143** | miss |
| `getPrinters` immediate warm | **0** | hit |

Preflight vs submission cache share: **yes on warm path** (0 ms second call).  
8s TTL: customer gaps **>8s** force cold enumeration again (~1.1–1.7s). Confirmed by 30s-idle wall time before deferral fix.

### Print stages — before evidence deferral (optimized render, still awaiting Get-PrintJob)

| Job | wallMs | html | PDF render | Sumatra spool | **evidence (blocking)** | notes |
|-----|--------|------|------------|---------------|---------------------------|-------|
| first | **4505** | 1.5 | 810 | 829 | **1220** | + cold getPrinters on failed readiness gate |
| second immediate | **2145** | 0.1 | 497 | 340 | **1283** | |
| after 30s idle | **3427** | 0.3 | 460 | 294 | **1127** | cold getPrinters again |
| two-copy normal | **2292** | 0.2 | 417 | 325 | **1522** | copies=2 |

**Root cause of remaining ~5s software delay on warm/idle tickets:**  
`querySpoolerJobs` used **`execSync(Get-PrintJob)` (~1.1–1.5s)**. A `Promise.race(400ms)` **cannot interrupt `execSync`** (event loop blocked). That wait sat **on the submit response path**. Combined with **cold `Get-Printer` (~1.1–1.7s)** when the 8s cache missed, software alone reached ~3–4.5s before any paper motion.

### Print stages — after measured fix (evidence deferred; 60s cache + 15s background refresh)

| Job | wallMs (spool submit return) | html | PDF | Sumatra | evidence on response |
|-----|------------------------------|------|-----|---------|----------------------|
| first | **881** | 3.7 | 579 | 298 | **0 (deferred)**; async evidence later **1162** |
| second immediate | **2029** | 0.1 | **1594** | 435 | 0; async **1284** |
| after 15s idle | **595** | 0.2 | 300 | 293 | 0; async **1133** |
| two copies | **1709** | 0.2 | **1426** | 282 | 0; async **1149** |

PDF render variance (300–1594 ms) remains a secondary factor; Sumatra ~280–430 ms.

## 3. Code changes driven only by measurements

File: `backend/services/printingService.js`

1. **Do not await spool evidence** before returning success — log `Get-PrintJob` asynchronously (still honest: no physical confirmation).
2. **Printer cache TTL 8s → 60s** + **15s background `getPrinters(true)`** so normal customer gaps do not pay cold enumeration every ticket; invalidate on spool failure / confirm changes.
3. Deployment helpers: `scripts/restart-peshawar-backend.js`, `scripts/measure-print-latency.js`.

Preserved: 2 normal copies / 1 test, reservation & serialization elsewhere, no auto-resubmit, layout unchanged.

## 4. Physical / driver notes (not blindly changed)

- Port **192.168.1.5** ⇒ latency after spool accept can include **network printer / queue / device** time. Software submit ≠ paper start.
- Windows reports **PrinterStatus Error** for XP-80 during measurement; production gate may reject until cleared. Inspect queue/driver in Windows UI; **no Windows setting was changed** by this work.
- Physical first-paper and both-copies timings: **UNAVAILABLE** this session.

## 5. Operator check after deploy

1. Confirm backend `connectedAt` is today’s restart; Electron started after `main.js` mtime.
2. Open dispenser → DevTools → `[QMS PRINT TIMING]` on ticket print (`serverMs` / `serverStages`).
3. Stopwatch: tap → **first paper motion**; separately note **second copy done**.
4. Compare stopwatch to `timings.totalMs` (software only).
