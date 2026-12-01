# HitzQMS IBCC Peshawar — Security Package Audit (Client 1.0.24)

Date: 2026-11-03  
Artifact audited: `dist-installer-client\win-unpacked` + NSIS EXE  
Method: automated `verify:packaged:client`, path presence checks, config review

---

## 1. Secrets and sensitive files in package

| Item | Result |
|------|--------|
| `.env` / `.env.*` under packaged app | ABSENT |
| `supabase.env` | ABSENT |
| `credentials.json` / `pg-credentials.json` | ABSENT |
| `.peshawar-dev` tree | ABSENT |
| Literal `SUPABASE_SERVICE_ROLE_KEY='eyJ…'` assignments | Not found (verifier) |
| PostgreSQL server binaries | ABSENT |
| Frontend hardcoded `10.1.57.125` | ABSENT (source tests) |

**PASS** for packaged secret-file exclusion on the client candidate.

Note: `backend/server.js` assigns `process.env.LOCAL_PG_PASSWORD` from runtime variables when running as a **server**. In CLIENT MODE that code path is not started. No packaged password value was detected.

---

## 2. Client trust boundaries

| Control | Status |
|---------|--------|
| Packaged app forces CLIENT MODE via marker when `app.isPackaged` | PASS (code + marker present) |
| No local Express spawn in client mode | PASS (main.js) |
| No local PG init from client installer hooks | PASS (NSIS client hooks) |
| Client wizard does not collect PG/Supabase credentials | PASS (`db-error.html` client UI) |
| Server URL saved via Electron IPC `save-app-config` (sanitized) | PASS |
| API auth remains on Main Server | Architecture PASS |
| Direct Supabase from client | Not required; secrets not shipped | PASS |
| PostgreSQL not exposed to LAN clients by design | Architecture PASS (loopback PG on server) |

---

## 3. Cloud sync security (server-side; client-compatible)

| Finding | Status |
|---------|--------|
| Sync paused (`QMS_DISABLE_CLOUD_SYNC=1` both files) | PASS |
| Push redaction unit tests | PASS |
| Remote tables still have password/token/PII columns | Known residual risk |
| Historical replicated secrets in cloud | Known from prior audits — **not cleaned** in this work |
| Enabling sync | **Forbidden** without separate authorization |

Client release does **not** depend on enabling sync.

---

## 4. Installer / Branch 1 protection

| Control | Status |
|---------|--------|
| Client NSIS aborts if `pgdata` exists (Main Server PC) | PASS (hooks) |
| Client build does not use Branch 1 ports in source tests | PASS |
| Dev tooling isolation tests | PASS |
| Accessing Branch 1 ProgramData during packaging | Not done for packaging |

---

## 5. Residual risks / honesty

1. Large backend tree (including Puppeteer) remains inside the client package — increases attack surface of on-disk files even though unused at runtime in CLIENT MODE.
2. `asar: false` leaves JS readable on disk — existing project choice; not introduced uniquely for client.
3. Code signing organizational trust **not verified**.
4. Clean-PC install / second-PC abuse testing **NOT TESTED**.
5. Cloud residual sensitive data remains a **server/cloud** remediation item, independent of client EXE.

---

## 6. Audit verdict

**Client package security gate for candidate release: PASS**  
(with cloud sync remaining paused and field install verification still outstanding)
