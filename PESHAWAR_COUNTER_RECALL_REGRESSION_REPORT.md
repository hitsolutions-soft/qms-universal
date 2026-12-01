# Peshawar (Branch 2) — Counter Recall Regression Report

**Date:** 2026-11-08  
**Results JSON:** `PESHAWAR_COUNTER_RECALL_REGRESSION_RESULTS.json`  
**NSIS:** not rebuilt

---

## Honest coverage statement

Automated regression in this pass validates **middleware, idempotency helpers, route presence, announcement accuracy units, and voice FIFO**.  

**Live Recall on every configured physical counter (with an active serving ticket and hall audio) was not claimed as complete** without `QMS_AUTH_TOKEN` + `QMS_COUNTER_IDS` and a backend process restart to load the new code. Operators must verify Counter 1…N after restart before production sign-off.

---

## Automated results (this run)

| Suite | Result |
|-------|--------|
| `scripts/test-counter-recall-regression.js` | **12 passed, 0 failed** |
| `backend/tests/urdu_announcement_accuracy.test.js` | **PASS** |
| `backend/tests/voice_announcement_system.test.js` | **13 passed, 0 failed** |
| Frontend `npm run build` | **PASS** |

### Unit checks covered

- Call Next blocked during 8s cooldown  
- **Recall allowed during Call Next cooldown**  
- Concurrent recall reservation blocked  
- Identical `requestId` reservation pass-through  
- A/E prefix extraction  
- Counter-isolated snapshot identity  
- Backend health + recall route auth gate (401)

---

## Manual / live checklist (required for FINAL ACCEPTANCE)

Restart Branch 2 runtime first so backend picks up `counters.js` / `localDAL` / cooldown changes.

### Per counter (repeat for every configured counter UUID)

| # | Test | Pass? |
|---|------|-------|
| 1 | Call a ticket → **immediately** press Recall → announcement of **same** ticket | ☐ |
| 2 | Clear toast: no active ticket when `current_ticket_id` null | ☐ |
| 3 | Call A001, Call A002 on same counter if workflow allows, Recall still announces **current** ticket only | ☐ |
| 4 | Repeated deliberate Recall (new clicks) → new announcements, same ticket | ☐ |
| 5 | Double-click / network retry same `requestId` → no double `call_count` bump / no double announce | ☐ |
| 6 | Concurrent Recall on Counter A and Counter B → each announces **own** ticket | ☐ |
| 7 | Unauthorized user → 401/403 | ☐ |
| 8 | Disconnect network mid-recall → reconcile without corrupting queue | ☐ |

### Ticket accuracy (spoken)

| Ticket | Call then Recall | After another ticket | Pass? |
|--------|------------------|----------------------|-------|
| A001 | ☐ | ☐ | |
| A002 | ☐ | ☐ | |
| A003 | ☐ | ☐ | |
| E001 | ☐ | ☐ | |
| E002 | ☐ | ☐ | |
| E003 | ☐ | ☐ | |
| Leading zeros (e.g. E001) | ☐ | | |

### Announcement / display

| # | Scenario | Pass? |
|---|----------|-------|
| 1 | Recall while another announcement playing → queued FIFO, correct ticket | ☐ |
| 2 | Multiple waiting displays → same event, no wrong ticket; dedupe by eventId | ☐ |
| 3 | Duplicate Socket delivery → single playback | ☐ |
| 4 | Display reconnect → no stale wrong recall | ☐ |
| 5 | Missing audio asset → failure logged / retry, **not** another ticket’s audio | ☐ |

---

## Acceptance mapping

| Condition | Status |
|-----------|--------|
| Every configured counter has working Recall | **Pending live checklist** after restart |
| Correct counter’s current ticket | Code path uses `fn_recall_ticket` + `current_ticket_id` |
| DB reflects successful Recall | `call_count++`, `called_at`, activity `TICKET_RECALLED` |
| Counter screens update | API + `token-recalled` / `broadcastCounterUpdated` |
| Waiting displays get Recall event | `token-recalled` + `ticket-recalled` + voice event |
| Exact Urdu ticket (A/E) | Accuracy unit PASS; live listen checklist ☐ |
| Prompt start, no unnecessary waits | Emit-ahead preserved; 8s Call block removed for Recall |
| Rapid / ordered | Display FIFO + unique event IDs |
| Socket recovery | Idempotent requestId; display eventId dedupe |

---

## How to finish live sign-off

```bash
# After restarting npm run dev:peshawar / Electron
QMS_RECALL_LIVE=1 ^
QMS_BASE_URL=http://127.0.0.1:5100 ^
QMS_AUTH_TOKEN=<jwt> ^
QMS_COUNTER_IDS=<uuid1,uuid2,uuid3> ^
node scripts/test-counter-recall-regression.js
```

Then walk the hall checklist above and tick each configured counter.

---

## Installer

**Frontend rebuild:** done (source runtime).  
**NSIS rebuild:** **not** performed — run only after live regression checklist passes.
