# HitzQMS V2.0.0 — Express / PostgreSQL Runtime Root Cause Report

**Product:** IBCC Peshawar — Development (v2.0.0)  
**Date:** 2026-11-07  
**Scope:** Existing source + `.peshawar-dev` runtime only  
**Installer rebuild:** **Not performed** (per requirement)

---

## 1. Exact root cause

PostgreSQL on **127.0.0.1:5434 was healthy**. Express on **127.0.0.1:5100 was not started** on the failed relaunch.

Failure sequence from `terminals/1.txt` / Electron logs:

1. A previous Peshawar session had spawned the Express child as **PID 10696** (`electron.exe` + `ELECTRON_RUN_AS_NODE` → `backend/server.js`).
2. On relaunch, port **5100** was still occupied by that PID.
3. `isExactWorkspaceDevBackend()` **rejected** the process because WMI owner lookup returned **Unknown**, and the old rule treated “missing owner” as “not ours”.
4. Separately, Peshawar mode **refused to reclaim** even verified workspace backends (`!isPeshawarDevMode && …` kill gate).
5. `validateQmsRuntime(5100)` did not accept the occupant as a healthy QMS runtime.
6. Electron showed the conflict / `db-error.html` screen targeting `http://127.0.0.1:5100` **without starting a new Express**.
7. UI therefore reported **Express Server: Not Reachable** and incorrectly implied **Local Database: Disconnected** even though PostgreSQL was still up.

**Summary:** False “foreign port owner” classification + over-strict Peshawar reclaim policy → Express never started → API health failed → misleading DB “Disconnected”.

---

## 2. Files changed

| File | Change |
|---|---|
| `main.js` | Owner-unknown no longer disqualifies exact workspace backends; Peshawar/unpackaged may reclaim **only** this workspace’s `backend/server.js`; unhealthy own backends are reclaimed; startup banner uses `PENDING_VERIFICATION` until health succeeds |
| `db-error.html` | When API is unreachable, Local Database shows **Unknown (API unreachable)** instead of **Disconnected** |

**Not changed:** ports (5100 / 5434), credentials, installer, Branch 1 ProgramData, Supabase enablement, app version.

---

## 3. Startup sequence

### Original (broken on relaunch)

1. Load config  
2. Log “Database: CONNECTED” / “Socket.IO: CONNECTED” prematurely  
3. If port 5100 busy → often treat as foreign → **conflict screen**  
4. Do **not** start Express  
5. UI probes `127.0.0.1:5100` → fail  

### Corrected

1. Load / validate runtime (`.peshawar-dev`)  
2. Log pending verification  
3. If port busy and PID is **exact workspace** `backend/server.js` → reclaim  
4. If healthy QMS already answers `/api/health` → reuse (no duplicate)  
5. Else start Express child with runtime env  
6. Wait for `/api/health` + DB connected  
7. Only then load login / main UI  
8. If Express unreachable, DB status = **Unknown** (not proven disconnected)

---

## 4. Runtime configuration (authoritative)

| Item | Value |
|---|---|
| Installation mode | Main Server (`deviceRole=server`) |
| Express HTTP | `0.0.0.0:5100` (loopback `127.0.0.1:5100`, LAN `192.168.1.19:5100`) |
| PostgreSQL | `127.0.0.1:5434` / `hospital_qms_peshawar_dev` |
| Runtime | `.peshawar-dev/runtime/qms-runtime.json` |
| Cloud sync | Paused (`QMS_DISABLE_CLOUD_SYNC=1`) |

---

## 5. Actual runtime verification (2026-11-07)

Diagnostic log:  
`.peshawar-dev/runtime/logs/startup-diag-20261107_211701.log`

| Check | Result |
|---|---|
| PostgreSQL listening 5434 | **Pass** |
| `SELECT 1` | **Pass** (`1`) |
| Express start on 5100 | **Pass** |
| `GET /api/health` | **Pass** — `serverStatus: ONLINE`, `databaseStatus: CONNECTED`, `socketStatus: CONNECTED` |
| Socket.IO polling handshake | **Pass** (HTTP 200 + `sid`) |

Example health identity (truncated): `app=hospital-qms`, `service=HitzQMS`, `version=2.0.0`, `databaseProvider=local_postgresql`.

---

## 6. How to run after the fix

```bash
npm run dev:peshawar
```

No NSIS / `dist*` packaging was run.

---

## 7. Remaining limitations

- Reclaim applies only to **unpackaged** workspace backends (exact `backend/server.js` under this tree). Foreign listeners on 5100 still surface a conflict screen (by design).
- Packaged production installers were **not** updated; this fix is for the development/runtime source path as requested.
- If a non-QMS process truly binds 5100, the operator must free that port manually — HitzQMS will not kill unrelated processes.

---

## 8. Acceptance

Main Server / Combined Peshawar development runtime can start (or reclaim) Express on **5100**, keep using existing PostgreSQL on **5434**, pass `/api/health` with DB connected, complete Socket.IO handshake, and avoid false “DB disconnected” when only Express is unreachable.
