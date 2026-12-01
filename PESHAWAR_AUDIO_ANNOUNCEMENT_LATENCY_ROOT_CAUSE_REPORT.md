# Peshawar — Urdu Audio Announcement Latency Root Cause Report

**Date:** 2026-11-08  
**Scope:** Call/Recall → Main Server → Socket.IO → Waiting Display → Audio Queue → Playback  
**Constraint:** No Branch 1 production changes, no Supabase sync, no NSIS rebuild, no ticket/queue/DB logic changes, no replacement of Urdu recordings.

---

## Executive verdict

The dominant delay was **server-side FIFO blocking on full hall playback (or a 5.5–12 s completion timeout) before emitting the next announcement**, compounded by a **500 ms artificial gap** on the display and **cold HTMLAudioElement fetches** that ignored an existing preload cache. Audio **compose/resolve** was already fast (~3–11 ms) and was **not** the primary cause.

---

## Pipeline timing model

```
Counter Call/Recall
  → HTTP returns after enqueue (already non-blocking)
  → Server processVoiceQueue
       → resolveAudioFilenameWithDetails (compose / cache)
       → Socket.IO emit urdu-voice-announcement
       → [BEFORE] await client ack OR voiceDelay/timeout (5.5–12 s)   ← ROOT CAUSE
       → [AFTER]  emit-ahead; display serializes playback
  → Waiting Display addToVoiceQueue (immutable ticket snapshot)
  → playAudioFile (cache reuse + preload)
  → voice-announcement-completed ack (diagnostics; non-blocking)
```

---

## Root causes (measured)

### 1. Server waited for playback before emitting the next event (primary)

**Where:** `backend/services/voiceAnnouncementSystem.js` → `broadcastMP3Announcement`  
**Behavior before fix:** After each Socket.IO emit, the server awaited `waitForAnnouncementCompletion(announcementId, waitMs)` where `waitMs ≥ voiceDelay (5500 ms)` (and up to `completionWaitTimeoutMs` 12000 ms). With no ack, successive calls were held for ~5.5 s each **before the display even received** the next event.

**Evidence** (`scripts/measure-audio-announcement-latency.js`, same machine):

| Mode | Tickets | Total server drain |
|------|---------|--------------------|
| Legacy `emitAhead=false`, no client ack | 3 | **17 338 ms** |
| New `emitAhead=true` | 6 | **31 ms** |

Display already had a serialized FIFO (`voiceService.processVoiceQueue`). Server-side playback wait **double-serialized** the pipeline and delayed Socket delivery of later calls/recalls.

### 2. Artificial 500 ms gap between display announcements (secondary)

**Where:** `frontend/src/services/voiceService.js` process loop  
**Before:** `setTimeout(..., 500)` between queue items even when the player was free.  
**After:** `interAnnouncementGapMs = 80`.

### 3. Cold audio element load; cache unused at play time (secondary)

**Where:** `playAudioFile` always did `new Audio(url)` and never reused `audioCache` entries filled by `preloadAudio`.  
**After:** Reuse cached `HTMLAudioElement`, reset `currentTime`, preload on queue accept and on audio unlock (common segments + A/E composed files).

### 4. Compose path re-read segment files on every resolve (minor)

**Where:** `urduAudioGenerator.composeFromLocalSegments`  
Even on `.meta.json` fingerprint hits, segment buffers were read and hashed before returning cache.  
**After:** In-memory segment buffer/SHA cache; meta+fingerprint hit returns without re-hashing the full composed MP3.

**Resolve timings (measured):**

| Path | min | p50 | p95 | max | mean |
|------|-----|-----|-----|-----|------|
| Cold (6 tickets) | 4 ms | 6 ms | 11 ms | 11 ms | 7 ms |
| Warm (20 repeats) | 2 ms | 3 ms | 4 ms | 5 ms | 3 ms |

Compose was never the multi-second delay.

### 5. Not primary

- Socket.IO connection reuse / polling: events emit immediately after resolve; no extra poll wait in this path.
- `triggerAutoReload` (2 s): targets **counter** rooms only; does not gate announcement emit.
- Ticket accuracy / A vs E: separate prior fix; preserved (see accuracy section).

---

## Fixes applied

| File | Change |
|------|--------|
| `backend/services/voiceAnnouncementSystem.js` | Default `emitAheadWithoutPlaybackWait=true`; emit then advance FIFO; ack tracked async for diagnostics only; `interAnnouncementDelay` 400→80; latency fields on payload (`serverEmittedAt`, `resolveMs`, `latency`); richer diagnostics |
| `backend/services/urduAudioGenerator.js` | Segment buffer/SHA cache; fast meta+fingerprint cache hit |
| `frontend/src/services/voiceService.js` | Gap 500→80; play via `audioCache`; preload on enqueue + unlock; structured `latencyDiagnostics` (event ID, ticket, queue wait, audio start, result; no PII) |
| `scripts/measure-audio-announcement-latency.js` | Reproducible server-side latency/accuracy harness |

**Not modified:** ticket numbering, DB queue functions, department/branch config, Branch 1 production, Urdu source recordings, Supabase sync, NSIS installer.

---

## Ticket accuracy (preserved)

Authoritative Main Server snapshot remains the only source for announced ticket/prefix (`ticketNumber`, `ticketPrefix`, `audioUrl`, `isRecall` / `eventType`). Display freezes that snapshot at queue accept (`snapshotFrozenAt`); no React “current ticket” substitution.

Measurement payload check: **allPrefixesCorrect = true** for A001, A002, E001, E002 + recalls (E≠A URLs).

Unit: `backend/tests/urdu_announcement_accuracy.test.js` — **passed**.

---

## Latency budget after fix (idle display, warm cache, same LAN)

| Stage | Typical |
|-------|---------|
| Server resolve (warm) | ~3–5 ms p95 |
| Socket emit after enqueue | first emit ~6 ms in harness; successive emits ~5 ms apart (+ ≤80 ms pacing) |
| Display queue wait (idle) | ~0 ms |
| Audio start after event (warm cache) | target **≤500 ms p95** (browser); see performance report |
| Successive calls | Display plays FIFO; server no longer holds 5.5 s before next emit |

---

## Residual / packaged Electron notes

- First cold HTTP fetch of a never-cached composed MP3 can still add LAN transfer time; unlock preload mitigates common A/E assets.
- Autoplay still requires one user gesture (`Enable announcements`) on the waiting display.
- Packaged Electron serves the same `/audio/ur` assets; no installer rebuild in this task — validate on existing runtime.
- Optional legacy mode: construct voice system with `emitAheadWithoutPlaybackWait: false` if a site must keep server-side playback gating.

---

## Reproduction

```bash
node scripts/measure-audio-announcement-latency.js
node backend/tests/urdu_announcement_accuracy.test.js
node backend/tests/voice_announcement_system.test.js
```

Raw JSON: `PESHAWAR_AUDIO_ANNOUNCEMENT_LATENCY_MEASUREMENT.json`
