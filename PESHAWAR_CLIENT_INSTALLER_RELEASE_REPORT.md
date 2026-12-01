# HitzQMS IBCC Peshawar — Client Installer Release Report

**Product:** HitzQMS — IBCC Peshawar Branch 2  
**Version:** 1.0.24  
**Artifact:** `HitzQMS-IBCC-Peshawar-Client-1.0.24-x64.exe`  
**Architecture:** Windows x64  
**Report date:** 2026-11-03  
**Release class:** **CLIENT CANDIDATE** (LAN client package; cloud sync not required)

---

## 1. Build artifact

| Field | Value |
|-------|--------|
| Path | `dist-installer-client\HitzQMS-IBCC-Peshawar-Client-1.0.24-x64.exe` |
| Size | 325,728,661 bytes (**310.64 MB**) |
| Unpacked exe | `dist-installer-client\win-unpacked\Hospital-QMS-Client.exe` |
| electron-builder config | `electron-builder.client.yml` |
| App ID | `com.hospital.queuemanagement.client` |
| Shortcut name | HitzQMS Client |
| Code signing | electron-builder invoked `signtool.exe` during pack. **Do not treat as a trusted organization certificate** unless a hospital code-signing cert was configured in the build environment. Treat as **CONDITIONAL / unverified organizational signature**. |

Main Server package (`npm run dist` → `HitzQMS-IBCC-Peshawar-1.0.24-x64.exe`) remains unchanged and separate.

---

## 2. What this client package is

Client PCs (counter, dispenser, waiting/reception displays, admin workstations in client mode):

1. Connect to the Main Server HTTP/Socket.IO URL over LAN.
2. Do **not** spawn a local Express backend.
3. Do **not** initialize or start PostgreSQL.
4. Do **not** require Supabase credentials.
5. Persist `deviceRole: client` + server host/port in Electron userData / machine runtime JSON.

First launch without a configured LAN server opens `db-error.html` in **Client Workstation** mode (server address + port, `/api/health` + DB + Socket.IO probe, save, relaunch).

---

## 3. Bundled vs excluded

### Bundled (high level)

- Electron 41.x runtime + `Hospital-QMS-Client.exe`
- `main.js`, `preload.js`, `db-error.html` (client connection wizard)
- `packaging/client-package.marker` (forces packaged CLIENT MODE)
- React production frontend (`frontend/build`)
- Backend JS tree required by Electron print helpers / shared modules (Express tree present but **not started** in client mode)
- SumatraPDF, audio assets, icons/branding
- Puppeteer Chromium (present in tree; used by server-side PDF paths — retained for shared backend module graph)

### Explicitly excluded

- PostgreSQL binaries (`resources/pgsql` **absent** — verified)
- `.peshawar-dev/**`, development databases and backups
- `.env*`, `supabase.env`, `credentials.json`, `pg-credentials.json`
- Supabase service-role keys / DB passwords as packaged files
- Branch 1 ProgramData contents
- Audit/report markdown, tests, scratch, most scripts
- Installer PostgreSQL provisioning scripts (`installer/**` excluded from client files)

---

## 4. Database verification results

### A. Local PostgreSQL (authoritative — Main Server / Peshawar isolated dev)

| Check | Result |
|-------|--------|
| Isolated DB `hospital_qms_peshawar_dev` @ `127.0.0.1:5434` | **PASS** (read-only connect) |
| Migrations applied | **PASS** (35) |
| Public tables / FKs | **PASS** (36 tables, 47 FKs) |
| Ticket count (fresh reset state) | 0 |
| Branch 1 `5433` / `hospital_qms` | Untouched by this check |
| Production ProgramData server install on this PC | **NOT TESTED** as a fresh Main Server install in this session |

Client installer does **not** use this database; it only consumes Main Server `/api/*`.

### B. Supabase (cloud replica)

| Check | Result |
|-------|--------|
| Project URL | `https://gyfhbulsjpzbretqykjy.supabase.co` (provisioned) |
| Credentials present in isolated runtime | YES (server-side only) |
| Effective `QMS_DISABLE_CLOUD_SYNC` | **1 — PAUSED** (both `.env` + `supabase.env`) |
| Live sync worker | Not running during status check (dev server was down) |
| Remote sensitive columns still present | **YES** (password/token/PII columns — confirmed by read-only RLS probe) |
| End-to-end sync verification | **NOT claimed PASS** — sync remains paused by design |
| Cloud nullable schema / RLS remediation | Prior audits: proposed; **not applied** in this release work |
| Outbox #51 / #52 disposition | **Not executed** (preserved per safety rules) |

**Verdict:** Two-database replication is **not** fully operational. Client package is compatible with a Main Server whose cloud sync is paused.

---

## 5. Tests executed in this release effort

See `PESHAWAR_RELEASE_TEST_MATRIX.md` for full matrix.

Summary of automated suites run successfully:

- Peshawar isolation, LAN connectivity, UM LAN links
- Cloud sync flag / launch env / payload redaction
- Sequence reset + skipped tickets
- Waiting display branding, Universal WAT video (incl. Range 206), fresh banner removal, Karachi day comparison
- Client package content verification (`npm run verify:packaged:client`) — **PASS**

---

## 6. Hardware / multi-PC / clean Windows

| Item | Status |
|------|--------|
| Physical thermal printer | **NOT TESTED** |
| Physical 60-minute video playback | **NOT TESTED** (3600s gate automated only) |
| Clean Windows 10/11 VM fresh install of client EXE | **NOT TESTED** in this session |
| Second hospital PC LAN connect with packaged client | **NOT TESTED** in this session |
| Packaged client EXE launch smoke on build PC | **NOT TESTED** (build + unpacked verify only) |
| Uninstall / upgrade / reboot persistence | **NOT TESTED** |

These remain release blockers for **field certification**, not for producing the candidate EXE.

---

## 7. Fixes implemented before packaging

1. Dedicated client electron-builder target (`electron-builder.client.yml`, `dist:client`, `BUILD_PESHAWAR_CLIENT_INSTALLER.bat`).
2. Client-only NSIS hooks (no PG, no backend service; blocks install on PC that already hosts `pgdata`).
3. Client connection wizard in `db-error.html` when `role=client`.
4. Packaged client marker + `isClientPackageBuild()` (gated to `app.isPackaged` so `dev:peshawar` is unaffected).
5. Real Socket.IO polling probe in `test-server-connection` IPC.
6. `after-pack-optimize.js` client-aware required/forbidden PG checks.
7. Ensured cloud sync remains **paused** (`QMS_DISABLE_CLOUD_SYNC=1` in both Peshawar runtime files).

---

## 8. Known issues / remaining blockers

### Candidate OK (client can ship for controlled pilot)

- Client EXE builds, excludes PostgreSQL, includes client marker, secret filenames absent.

### Field / full-release blockers

1. **Clean Windows install + second-PC LAN verification not executed** — required before hospital-wide rollout.
2. **Cloud sync still paused**; remote schema still holds sensitive column types; historical cloud data may contain prior secrets — **do not enable sync** without separate authorized remediation.
3. Frontend eslint warnings remain (unused vars / hook deps) — non-blocking for packaging; lint did not fail the CRA build.
4. Client package still embeds a large backend/puppeteer tree (size ~311 MB) even though Express is not started — acceptable for candidate; future size reduction is optional.
5. Organizational code-signing certificate status **unverified**.

---

## 9. Operator install notes

1. Install on a **separate** Counter / Display / Reception PC (not the Main Server).
2. Ensure Main Server is reachable, e.g. `http://<server-lan-ip>:5100` (Peshawar) or the production HTTP port in use.
3. On first launch, enter QMS Server Address → Test & Save.
4. Do not enter PostgreSQL or Supabase credentials on the client.
5. Keep Main Server cloud sync paused until a separate security remediation is approved.

---

## 10. Final statement

A dedicated Windows x64 **client candidate installer** was produced:

`dist-installer-client\HitzQMS-IBCC-Peshawar-Client-1.0.24-x64.exe`

It is suitable for controlled LAN pilot against a Main Server with **paused** Supabase sync. It is **not** a claim that both database replication paths or physical hardware/second-PC certification have fully passed.
