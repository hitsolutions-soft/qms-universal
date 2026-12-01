# IBCC Peshawar — Urdu Audio Announcement Test Report

**Date:** 2026-11-07  
**Environment:** Source tree `HITZQMS_IBCC_PESHAWAR_Source_v1.0.24`  
**Segments:** `backend/audio/ur/segments` (synced from `new_ur`)

---

## 1. Automated results

| Suite | Result |
|---|---|
| `backend/tests/urdu_announcement_accuracy.test.js` | **PASS** (A≠E, leading zeros, recall exact ticket, clone rejection, broadcast identity) |
| `backend/tests/urdu_audio_generator.test.js` | **PASS** 17/17 |
| `backend/tests/voice_announcement_system.test.js` | **PASS** 13/13 |

### Accuracy cases covered

- Call A001 → segments include `letter_A` only (not E)
- Call E001 → segments include `letter_E` only (not A)
- Composed A001 and E001 byte hashes differ
- E001 keeps leading zeros (`digit_0` ×2 + `digit_1`)
- After composing A002, recall A001 still targets A001 + `phrase_once_again`
- Manifest SHA shared by A001/E001 is rejected for both when used as complete-sentence
- Broadcast payload `ticketNumber=E001`, `ticketPrefix=E`, audio URL contains E001 not A001

---

## 2. Real segment pipeline check

Composer exercised against live `new_ur`-synced atoms:

| Operation | Output | Segment identity |
|---|---|---|
| E025 → Counter 5 | `E025-counter5.mp3` | `letter_E` + digits 0,2,5 + counter 5 |
| A001 recall → Counter 2 | `A001-counter2-recall.mp3` | `phrase_once_again` + `letter_A` + … |

---

## 3. Playback / queue reliability (code-level)

| Requirement | Status |
|---|---|
| FIFO server queue | Preserved |
| Client completion ack pacing | Implemented (`voice-announcement-completed`) |
| Default server advance no longer 50ms | Default **5500ms** + ack/timeout |
| Failed item does not block queue | Client always acks; shifts failed items |
| Duplicate `announcementId` suppressed | Existing dedupe retained |
| Intentional recall new ID | Retained (`recall-…` / fresh ID on fallback) |
| Immutable client snapshot | Ticket/prefix/audioUrl frozen at enqueue |

---

## 4. Manual listening checklist (operator)

Perform on a waiting display after `npm run dev:peshawar` and enabling announcements:

1. Call **A001** → must hear letter **A**, not E  
2. Call **E001** → must hear letter **E**, not A  
3. Call **A002**, then recall **A001** → must hear **A001** (with “once again”)  
4. Call **E002**, then recall **E001** → must hear **E001**  
5. Ten rapid calls across two counters → ordered, non-overlapping speech  
6. Mute/unmute and reconnect display → no wrong replay of old IDs  

Diagnostics: `GET /api/voice/diagnostics`

---

## 5. Packaged application

| Check | Status |
|---|---|
| `backend/audio/ur/segments` present in source for packaging | Yes |
| `new_ur` excluded from installer payload | Yes (`package.json` + client yml) |
| Full NSIS rebuild | Required after this fix to ship restored segments + code |

Rebuild using existing release process:

```bash
npm run audio:sync-new-ur
npm run dist:v2
```

(or `npm run dist` / `npm run dist:client` as appropriate)

---

## 6. Residual risks

- Autoplay may still block until the display “Enable announcements” gesture  
- Recall intro voice (`phrase_once_again`) is prior-pack audio until a matching `new_ur` clip is provided  
- Hall listening sign-off still recommended for composed segment joins
