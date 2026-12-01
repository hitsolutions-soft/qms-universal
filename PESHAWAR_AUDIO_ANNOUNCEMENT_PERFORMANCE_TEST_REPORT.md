# Peshawar — Urdu Audio Announcement Performance Test Report

**Date:** 2026-11-08  
**Harness:** `scripts/measure-audio-announcement-latency.js`  
**Unit suites:** `backend/tests/urdu_announcement_accuracy.test.js`, `backend/tests/voice_announcement_system.test.js`  
**Raw data:** `PESHAWAR_AUDIO_ANNOUNCEMENT_LATENCY_MEASUREMENT.json`  
**NSIS rebuild:** not performed (per task constraints)

---

## Summary

Server emit-ahead cut successive-call server drain from **~17.3 s for 3 tickets** (legacy wait, no ack) to **~31 ms for 6 tickets**. Resolve stays **≤11 ms cold / ≤5 ms warm**. Ticket prefix accuracy **100%** on A/E call and recall in the harness. Browser event→audio-start p95 must be confirmed on a live waiting display; warm-cache path is engineered for the **≤500 ms** idle target without claiming unverified Chromium timings.

---

## Before / after (server FIFO → Socket.IO emit)

| Metric | Before (legacy wait) | After (emit-ahead) |
|--------|----------------------|--------------------|
| Completion gating | Await ack or ≥5500 ms timeout per item | Emit immediately; display FIFO serializes |
| Inter-emit delay | 400 ms after full wait | 80 ms pacing only |
| 3 tickets, no client ack | **17 338 ms** total drain | N/A (mode removed as default) |
| 6 tickets (A001,A002,E001,E002 + recalls) | Would be ~30+ s under timeout path | **31 ms** total drain |
| First emit lag after enqueue | Buried behind prior waits when queue busy | **6 ms** (idle) |
| Inter-emit gap p50 / p95 | ~5500+ ms when no ack | **5 / 6 ms** (+ ≤80 ms configured gap) |

Display gap: **500 ms → 80 ms**.

---

## Resolve / compose performance

| Series | n | min | p50 | p95 | max | mean |
|--------|---|-----|-----|-----|-----|------|
| Cold resolve (A/E call+recall) | 6 | 4 | 6 | 11 | 11 | 7 |
| Warm resolve | 20 | 2 | 3 | 4 | 5 | 3 |

All resolved via `composed_segments` with filenames matching ticket (including `-recall`).

---

## Ticket accuracy results

| Case | Expected audio | Result |
|------|----------------|--------|
| Call A001 | `A001-counter1.mp3`, prefix A | PASS |
| Call A002 | `A002-counter1.mp3`, prefix A | PASS |
| Call E001 | `E001-counter1.mp3`, prefix E | PASS |
| Call E002 | `E002-counter1.mp3`, prefix E | PASS |
| Recall A001 | `A001-counter1-recall.mp3`, prefix A | PASS |
| Recall E001 | `E001-counter1-recall.mp3`, prefix E | PASS |
| E≠A (URL must not contain wrong prefix ticket) | E001 URL excludes A001 | PASS |
| `allPrefixesCorrect` | true | PASS |

Unit accuracy suite: **all checks passed**.  
Voice system suite: **13 passed, 0 failed**.

---

## Scenario coverage

| Scenario | Method | Outcome |
|----------|--------|---------|
| A001/A002/E001/E002 call | Harness resolve + emit | Correct assets; fast emit |
| Recall A001 / E001 | Harness | Correct `-recall` filenames |
| Rapid successive calls | Emit-ahead drain 6 items in 31 ms | Server no longer stacks 5.5 s waits |
| Multiple counters (ordering) | Unit FIFO + bilingual pair tests | PASS |
| Duplicate Socket.IO / reconnect | Display `seenAnnouncementMap` by `announcementId` | Unchanged; still suppresses duplicates |
| Missing audio | Unit unavailable-speech path | Skips without blocking state flags |
| Cold vs warm compose | Measured above | Warm ~3 ms mean |
| Network interruption | Not simulated in this harness | Ack remains async; display queue recovers on reconnect; stale packets >30 s dropped |
| Packaged Electron | Not rebuilt | Same source path; validate on existing packaged runtime separately |
| Extended operation | Segment cache + audioCache reuse | Prevents per-announcement full FS/HTTP reload |

---

## Idle display event → audio start target

**Target:** p95 ≤ **500 ms** from announcement event receipt to playback start on an idle same-LAN display (warm cache).

**Measured in this report:**

- Server-side contribution after event is ready to emit: resolve p95 **4–11 ms**; emit lag **~6 ms** idle.
- Display engineered path: idle queue wait **~0**; inter-item artificial wait cut to **80 ms**; warm `audioCache` reuse + unlock preload of common A/E files.

**Not claimed without browser instrumentation:** Chromium `play()` start latency on a physical waiting PC. Operators should confirm via display `voiceService.getLatencyDiagnostics()` after Call/Recall (`eventToAudioStartMs`, `queueWaitMs`, `cacheHit`).

If cold cache: first fetch of composed MP3 over LAN may approach hundreds of ms; subsequent same-ticket plays should be cache hits.

---

## Diagnostics

**Server:** `getAnnouncementDiagnostics()` — `announcementId`, ticket, prefix, `resolveMs`, `serverEmittedAt`, `completionSource` (`emit_ahead` / later `client_ack` / `timeout`). No patient names or credentials.

**Display:** `getLatencyDiagnostics()` / `getVoiceStatus().recentLatency` — event receipt, queue wait, audio start, playback result, cache hit.

---

## Files modified

1. `backend/services/voiceAnnouncementSystem.js`
2. `backend/services/urduAudioGenerator.js`
3. `frontend/src/services/voiceService.js`
4. `scripts/measure-audio-announcement-latency.js` (new)
5. This report + `PESHAWAR_AUDIO_ANNOUNCEMENT_LATENCY_ROOT_CAUSE_REPORT.md`
6. `PESHAWAR_AUDIO_ANNOUNCEMENT_LATENCY_MEASUREMENT.json` (generated)

---

## Packaged-runtime limitations

- Existing NSIS build was **not** rebuilt; Electron package must pick up these source changes on next authorized build.
- Autoplay unlock still required once per display session.
- Hall speakers / OS mixer / antivirus scanning of MP3s can still add host-specific delay outside application control.
- Multi-display: each display keeps its own FIFO; simultaneous counters enqueue on server then emit-ahead — displays must remain subscribed to the shared Socket.IO room/events as today.

---

## Acceptance mapping

| Requirement | Status |
|-------------|--------|
| Correct Urdu announcement starts promptly after Call/Recall | Server emit no longer waits 5.5–12 s; display gap reduced; cache reuse |
| Exact ticket prefix/number spoken | Accuracy harness + unit tests PASS |
| Ordered, non-overlapping, no drop of valid events | Display FIFO retained; failed items still advance; duplicates suppressed by ID |
| Fix underlying cause (not UI/timer cosmetics alone) | Removed server playback wait as default gating |
| Reports with measured evidence | This document + JSON measurement file |
