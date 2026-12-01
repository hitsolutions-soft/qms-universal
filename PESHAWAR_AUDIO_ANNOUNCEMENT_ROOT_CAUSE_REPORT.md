# IBCC Peshawar — Urdu Audio Announcement Root Cause Report

**Product:** HitzQMS IBCC Peshawar Branch 2  
**Date:** 2026-11-07  
**Priority:** Announcement accuracy (never announce the wrong ticket)

---

## 1. Executive summary

Wrong-letter announcements (E heard as A), wrong recalls, missing audio, and truncated playback were caused by **multiple independent defects** in the call → voice resolve → broadcast → display playback pipeline—not by a single filename typo.

The highest-impact accuracy bug was **byte-identical “complete-sentence” MP3 assets** shared by different ticket numbers (e.g. `E001-counter1.mp3` ≡ `A001-counter1.mp3`) that the eligibility manifest still marked playable. The resolver preferred those files over exact `letter_E` segment composition.

A second critical operational issue: **`backend/audio/ur` was missing** at runtime (only `new_ur` remained), so composition/playback could fail with no announcement.

---

## 2. Architecture traced

```
Counter UI (CounterControl)
  → POST /api/counters/:id/call-next | /recall
  → localDAL claim / fn_recall_ticket (DB authoritative ticket)
  → CentralizedVoiceAnnouncementSystem.playUrduAnnouncement(ticketNumber, counter, isRecall)
  → UrduAudioGenerator.resolveAudioFilenameWithDetails
  → Socket.IO emit `urdu-voice-announcement` (authoritative audioUrl + ticket snapshot)
  → WaitingArea handleVoiceAnnouncement
  → universalVoiceService FIFO queue → HTMLAudioElement playback
```

Visual events (`token-called` / `token-recalled`) are separate from audio. Audio must never reconstruct the ticket from React “current” queue state.

---

## 3. Root causes (ranked)

| # | Symptom | Root cause | Severity |
|---|---|---|---|
| 1 | E announced as A | Eligible complete-sentence files cloned across tickets (same SHA). Resolver played `E001-counter1.mp3` that was actually A audio. | Critical |
| 2 | No announcement | Live `backend/audio/ur` directory missing after pack work; segments not present until restored from `new_ur`. | Critical |
| 3 | Incomplete / overlapping speech | Backend `voiceDelay` default **50ms** advanced the server queue long before ~5s MP3 finished; displays cut prior audio. | High |
| 4 | Wrong recall toast / retry ticket | Counter UI used stale `activeTicket` instead of API `result.ticket` for retry metadata. | Medium |
| 5 | False “once again” on first call | `POST /api/tickets/call-specific` forced `isRecall: true`. | Medium |
| 6 | Unsafe compose cache reuse | Cached composed MP3 reused by filename/size only—no fingerprint, no clone rejection. | Medium |
| 7 | Missing recall intro | `phrase_once_again.mp3` not in `new_ur`; must be preserved from prior pack. | Low (recall phrasing) |

---

## 4. Fixes implemented

| Area | Change |
|---|---|
| Asset restore | Re-synced `new_ur` → `backend/audio/ur/segments`; restored `phrase_once_again.mp3` |
| Resolver | Accuracy-first: prefer exact segment composition; reject cross-ticket SHA clones; never substitute another prefix |
| Compose cache | Segment fingerprint + `.meta.json`; discard cloned caches |
| Voice pacing | Default delay 5500ms; wait for display `voice-announcement-completed` ack (timeout guarded) |
| Payload | Immutable fields: `announcementId`, `eventType`, `ticketPrefix`, selected asset diagnostics |
| Recall UI | Uses authoritative `result.ticket.ticketNumber` |
| call-specific | `isRecall: false` for first-time specific calls |
| Frontend queue | Frozen snapshot; status pending→playing→completed/failed; always ack server; failures do not block queue |
| Diagnostics | `GET /api/voice/diagnostics` + in-memory recent diagnostics |
| Packaging | Installers exclude raw `new_ur` (runtime uses synced `ur/segments`) |

---

## 5. Files modified

- `backend/services/urduAudioGenerator.js`
- `backend/services/voiceAnnouncementSystem.js`
- `backend/server.js`
- `backend/routes/tickets.js`
- `frontend/src/services/voiceService.js`
- `frontend/src/components/CounterControl.js`
- `backend/scripts/sync-new-ur-pack.js` (existing sync path)
- `backend/tests/urdu_announcement_accuracy.test.js` (new)
- `backend/tests/urdu_audio_generator.test.js`
- `backend/tests/voice_announcement_system.test.js`
- `package.json` / `electron-builder.client.yml` (audio pack exclusions)
- `backend/audio/ur/segments/*` (synced atoms + manifests)

---

## 6. What was intentionally not changed

- Ticket numbers / department configuration / PostgreSQL data  
- Branch 1 production / ProgramData / Supabase  
- Display assignment architecture  
- Supplied `new_ur` recordings (kept as source of truth)

---

## 7. Known limitations

- `phrase_once_again.mp3` still comes from the prior pack (not in `new_ur`) — recall intro voice may differ slightly from new atoms until a matching clip is supplied.
- Raw MP3 concatenation is not gapless studio mastering; clarity depends on segment boundaries.
- Packaged installer must be rebuilt to ship the restored `ur/segments` set.
- Displays still require one user gesture if the browser/Electron autoplay policy blocks audio.

---

## 8. Verification

See `PESHAWAR_AUDIO_ANNOUNCEMENT_TEST_REPORT.md` and `PESHAWAR_AUDIO_ASSET_MAPPING_REPORT.md`.
