# Peshawar (Branch 2) — Counter Recall Performance Report

**Date:** 2026-11-08  
**Harness:** `scripts/test-counter-recall-regression.js`  
**Related:** prior audio latency work (`emitAheadWithoutPlaybackWait`, display FIFO, 80 ms gap, audio cache)

---

## Targets vs measured

| Target | Measured | Status |
|--------|----------|--------|
| Recall API p95 &lt; 300 ms (healthy LAN, idle) | Unit/middleware path: cooldown decision &lt; 5 ms. Full DB+voice enqueue requires live auth run after backend restart — not claimed as p95 without operator-token samples | **Partial** — measure via response `timing.apiMs` / diagnostics after restart |
| Event receipt → audio start idle display p95 &lt; 500 ms | Preserved emit-ahead architecture; no server wait for prior hall playback | **Architecture OK**; confirm with `voiceService.getLatencyDiagnostics()` on waiting display |
| No wait for previous audio before Recall sync | Server emits Socket.IO + updates queue state immediately; voice queue is display-owned | **Met** |

---

## Before / after operator-visible latency

| Scenario | Before | After |
|----------|--------|-------|
| Recall immediately after Call Next | Blocked up to **8 000 ms** (cooldown) before request starts | **Allowed immediately** (2 000 ms anti-spam only after a Recall) |
| Silent UI debounce | Up to **1 500 ms** with **no toast** | **600 ms** with explicit toast |
| Successive Socket emits for announcements | Previously gated by full playback wait (fixed earlier) | Emit-ahead retained |
| Idempotent network retry | Re-ran `fn_recall_ticket` + second announce | Returns cached result; **no** second announce |

---

## Cooldown policy (measured constants)

| Action | Cooldown after success |
|--------|------------------------|
| Call Next | 8000 ms (unchanged) |
| Recall | 2000 ms (`RECALL_COOLDOWN_DURATION_MS`) |
| Recall during Call cooldown | **Bypassed** (regression test ✅) |

---

## Regression harness timing (2026-11-08)

From `PESHAWAR_COUNTER_RECALL_REGRESSION_RESULTS.json`:

- Call cooldown remaining after set ≈ **7999 ms**
- Call-next middleware reject: **429**
- Recall middleware allow during that window: **next=true**
- Backend `/api/health`: **200**
- Unauthenticated recall probe: **401** (route present)

Voice unit suite: **13/13** passed. Accuracy suite: **passed** (A/E + recall filenames).

---

## How to capture live p95 API timings

1. Restart Branch 2 runtime so backend loads these changes.  
2. Authenticate; note each counter UUID.  
3. For each counter with an active ticket:

```bash
QMS_RECALL_LIVE=1 QMS_BASE_URL=http://127.0.0.1:5100 QMS_AUTH_TOKEN=<token> QMS_COUNTER_IDS=<uuid1,uuid2,...> node scripts/test-counter-recall-regression.js
```

4. Or inspect `GET /api/counters/diagnostics/recall` (admin) for `apiMs` / `recallDbMs` / `socketEmittedAt`.  
5. On waiting display console: `voiceService.getLatencyDiagnostics()` → `eventToAudioStartMs`.

Do **not** treat targets as achieved for every physical counter until those samples exist.

---

## Packaging

- Frontend production build refreshed.  
- **NSIS not rebuilt.** Deploy path: restart current source Electron/backend; build installer only after live per-counter acceptance.
