# Peshawar (Branch 2) — Counter Recall Root Cause Report

**Date:** 2026-11-08  
**Scope:** Complete Recall workflow — Counter UI → API → PostgreSQL → Socket.IO → Display → Urdu audio  
**Constraints honored:** Branch 2 source only; no Branch 1 / ProgramData destructive changes; no PG reset; no ticket renumbering; no Supabase sync; no Urdu recording replacement; no NSIS rebuild in this phase.

---

## Executive verdict

Recall failures were **not** primarily missing Urdu files. Multiple independent defects stacked:

1. **Shared 8-second Call/Recall cooldown** blocked Recall immediately after Call Next (UI disabled + HTTP 429) — the most common “Recall does nothing” report.
2. **Silent UI debounce** (1.5 s shared lock) returned without a toast.
3. **Legacy socket recall paths** could announce a **client-supplied** ticket without `fn_recall_ticket`, causing wrong/no DB recall.
4. **Waiting display dedupe** keyed on `calledAt`, suppressing legitimate repeated Recall visuals.
5. **No `broadcastCounterUpdated` on recall** — counter/display sync weaker than Call Next.
6. **No requestId idempotency** for recall — network retries could double-increment `call_count` and double-announce.

Audio emit-ahead / cache work from the prior latency fix is preserved and remains necessary for timely playback after a successful recall event.

---

## Architecture (authoritative path)

```
CounterControl.handleRecall
  → POST /api/counters/:id/recall  (+ requestId)
       authenticateToken, requireCounterAccess
       checkCounterCooldownMiddleware  [Recall bypasses 8s Call cooldown]
       counterActionLock('recall')
  → localDAL.recallTicket → fn_recall_ticket(p_counter_id)
       uses counters.current_ticket_id ONLY (this counter)
       UPDATE tickets SET call_count++, called_at=NOW() WHERE status IN ('called','serving')
  → Socket: token-recalled / ticket-recalled / counter-ticket-recalled
       + broadcastCounterUpdated
       immutable snapshot: eventId, ticketId, ticketNumber, ticketPrefix, counterId, departmentId, eventType=RECALL
  → playUrduAnnouncement(ticketNumber, counterNumber, isRecall=true, { announcementId, … })
       emit-ahead urdu-voice-announcement (display FIFO)
```

**Ticket selection rule:** PostgreSQL `counters.current_ticket_id` for the authenticated counter UUID. Never React waiting-queue head, never another counter’s ticket, never client body ticket number.

---

## Root causes mapped to symptoms

| Symptom | Root cause | Fix |
|---------|------------|-----|
| Recall button does nothing after Call | Shared 8s cooldown disabled button + 429 | Recall bypasses Call cooldown; button no longer disabled for Call cooldown |
| Click ignored, no message | Silent 1.5s `isExecutingActionRef` return | Toast on in-flight / short debounce |
| No announcement | Voice failure treated as overall success without clear UX; legacy paths skipped DB | Voice retry UX retained; socket paths call `dal.recallTicket` then announce DB ticket |
| Wrong ticket announced | `request-voice-recall` used `data.ticket.ticketNumber` from client | Authoritative DB ticket only |
| Some counters OK, others not | Access/UUID mismatch + stale UI; cooldown after call felt random per timing | Per-counter `current_ticket_id`; clearer NO_ACTIVE_TICKET; sync on socket |
| Displays out of sync | Missing `broadcastCounterUpdated`; dedupe on `calledAt` | Broadcast + eventId-based dedupe; listen `ticket-recalled` |
| Slow recall | Prior voice wait (already fixed) + 8s cooldown perception | Preserve emit-ahead; short 2s recall anti-spam only |

---

## Files modified

| File | Change |
|------|--------|
| `backend/utils/counterCooldown.js` | Recall bypasses 8s Call cooldown; `RECALL_COOLDOWN_DURATION_MS=2000`; reservation `bypassCooldown` |
| `backend/config/localDAL.js` | Idempotent `requestId` replay; store `lastRecallRequestId` / `lastRecallTicketId`; timing |
| `backend/routes/counters.js` | Immutable event snapshot; `broadcastCounterUpdated`; short cooldown; diagnostics; skip re-announce on idempotent replay |
| `backend/server.js` | `request-voice-recall` / `request-direct-recall` use authoritative `dal.recallTicket` |
| `backend/services/ultraFastQueueSystem.js` | `updateDatabaseForRecall` → `dal.recallTicket` |
| `frontend/src/services/counterService.js` | Send `requestId` on recall |
| `frontend/src/components/CounterControl.js` | Allow Recall during Call cooldown; toasts; sync active ticket from socket + API |
| `frontend/src/pages/WaitingArea.js` | Event-id dedupe; subscribe `ticket-recalled` |
| `scripts/test-counter-recall-regression.js` | Regression harness |

**Not modified:** ticket numbering, queue priority SQL, department/counter assignments, Urdu source recordings, Branch 1, Supabase sync, NSIS.

---

## Schema

No migration required. Existing `fn_recall_ticket` already locks the counter row and updates the current ticket. Idempotency metadata is stored in `counters.settings` JSON (`lastRecallRequestId`, `lastRecallTicketId`, `lastRecallAt`).

---

## Diagnostics

- In-memory: `GET /api/counters/diagnostics/recall` (admin) — requestId, ticketId/number/prefix, counterId, departmentId, timings, success/failure reason (no patient PII).
- Display: existing voice latency diagnostics from prior work.
- Counter response: `timing.apiMs`, `event` snapshot, `voiceDelivery`.

---

## Deployment note

Source + `frontend` production build updated. **Restart** the Branch 2 Electron/backend process to load backend changes. **NSIS installer not rebuilt** — required only when packaging for site deployment after live per-counter sign-off.
