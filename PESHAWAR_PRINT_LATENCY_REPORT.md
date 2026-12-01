# IBCC Peshawar Branch 2 — Ticket Print Latency

**Date:** 2026-11-08  
**Target:** physical paper starts moving within ~2–3s after department tap (software goal, not a guarantee).  
**Copies:** normal tickets still print **2**; calibration/test prints remain **1**.

## Root cause

On the Electron local path (dispenser + USB printer on the same Windows host), each ticket paid a repeated fixed cost:

1. **Double printer enumeration** — dispenser preflight called `getPrintersAsync`, then `print-local-receipt` called it again (often **1–3s** each on Windows).
2. **New hidden `BrowserWindow` per ticket** — Chromium process/window creation + `loadURL(data:…)` before every silent print.
3. **No readiness wait for fonts/images** — print fired on `did-finish-load` only; assets could race or force slower recovery paths.
4. On the **server_printer** path: synchronous **PowerShell `Get-Printer`** every job, **new Puppeteer page** every job, and a blocking **`Get-PrintJob`** evidence query after Sumatra already exited successfully.

Successful Electron/Sumatra callbacks still only mean **Windows spool acceptance**, not that paper has started moving.

## Changes

| File | Change |
|------|--------|
| `main.js` | 8s printer list cache; reusable hidden print window; serialize jobs; wait for fonts/images; stage timings + `printRequestId`; keep 2 copies / 1 test |
| `preload.js` | Forward `getLocalPrinters(options)` (force refresh / cache) |
| `frontend/src/pages/TicketDispenser.js` | Preflight short-TTL cache; `preferPrinterCache` on submit; client stage timings logged as `[QMS PRINT TIMING]` |
| `backend/services/printingService.js` | Get-Printer TTL cache; logo data-URI cache; reusable Puppeteer page + `setContent`; ≤400ms spooler evidence; timings; logo path bugfix (`filePath`) |
| `backend/server.js` | Peshawar Chromium warm-up default **2.5s** (was 15s) |
| `tests/printLatencyOptimizations.test.js` | Static regression checks (no printer required) |

## Expected stage timings (software / spool submission)

Values below are **expected ranges after the fix**, from code-path analysis and prior observed Windows costs. They are **not** USB-measured pass/fail results from this session.

| Stage | Before (typical) | After (expected) | Notes |
|-------|------------------|------------------|-------|
| Electron preflight `getPrintersAsync` | 1000–3000 ms | 0–300 ms warm / first still cold | Cache shared with print IPC |
| Electron print `getPrintersAsync` | 1000–3000 ms (duplicate) | ~0–50 ms when cache hit | `preferPrinterCache` |
| New BrowserWindow + load | 800–2000 ms | 50–400 ms reused window + inject | First job may still create window |
| `webContents.print` callback | 500–2000 ms | similar (hardware/driver) | Spool accept ≠ paper start |
| **Electron software total** | **~5–6 s** | **~1.5–3.5 s** warm path | Paper start adds driver/feed time |
| Server `Get-Printer` | 500–2000 ms | ~0–50 ms cache hit | 8s TTL |
| Server PDF render (`newPage`+goto) | 800–2500 ms | 200–800 ms reused `setContent` | Cold Chromium still expensive |
| Server spool evidence `Get-PrintJob` | 500–3000 ms | ≤400 ms budget | Optional correlation only |
| Server Sumatra submit | driver-dependent | unchanged method | Still 2 copies |

## What was tested here

| Check | Result |
|-------|--------|
| Static path / copy / cache / serialization tests | `node tests/printLatencyOptimizations.test.js` |
| Frontend production build | `npm run build:frontend` |
| Actual USB thermal printer consecutive prints | **Not claimed** — no hardware timing pass in this session |
| Offline/recovery / mixed receipts | Code paths preserve fail-closed + cache invalidation on missing/not-ready; physical verification still required on site |

## Client USB verification procedure

1. Restart Peshawar Electron (`npm run dev:peshawar` or packaged build with these assets).
2. Open dispenser DevTools → Console; filter `QMS PRINT TIMING` / main-process `ELECTRON PRINT`.
3. **Cold:** first ticket after boot — note `printersFromCache`, `renderMs`, `spoolSubmitMs`, and stopwatch to first paper motion.
4. **Warm:** 10 consecutive tickets — confirm two physical copies each, matching ticket numbers, no blank/clipped/mixed content.
5. **Rapid taps:** ensure serialization (no mixed tickets) and duplicate protection still holds.
6. Unplug USB → tap → expect clear failure, no auto-resubmit; reconnect → next ticket prints correctly.
7. Compare stopwatch **paper start** to `timings.totalMs` (software). Paper start may still exceed software total by feeder latency.

## Remaining limitations

- Physical paper-start cannot be proven in software without hardware sensors.
- First print after long idle may still cold-start Chromium/window (~extra 1–3s).
- Windows spooler/driver latency is outside app control.
- Printer cache TTL (8s) may briefly mask an offline transition until refresh/failure invalidates it.
- 2–3s paper-start remains a **target**, not a warranty, on all printers/drivers.
