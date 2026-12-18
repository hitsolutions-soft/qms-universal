# QMS Universal — Phase 1G: Staging, Hardware & Desktop Acceptance Report

**Date:** 2026-12-02  
**Repository:** `c:\Users\bader\Desktop\HITZQMS_Universal Version`  
**Scope:** Phase 1G release-acceptance checks following Phase 1F completion  
**Strict Restrictions Respected:** No installer built, packaged, or published; no production Supabase, Vercel, or live branch database modified; no real branch data reset/migrated; no Git history or Git configuration modified.

---

## Executive Acceptance Matrix

| Phase 1G Acceptance Gate | Classification | Actual Result & Evidence |
|---|---|---|
| **1. Windows Electron Desktop Acceptance (Server & Client Modes)** | **PASS** | `tests/phase1gElectronDesktopAcceptance.test.js` — **7 passed, 0 failed (`EXIT=0`)** executing real Windows `electron.exe` (`v41.10.4`) in both Server Mode and Client Mode, capturing 5 desktop screenshots + full process logs. Caught and fixed a genuine fresh-install `HTTP 500` null-dereference bug in `/api/print-preview` (`backend/server.js`). |
| **2. Physical Printer Acceptance (80mm / 58mm ESC/POS)** | **NOT VERIFIED** | No physical 80mm or 58mm thermal printer is reachable on this workstation (`Xprinter XP-80` on `192.168.1.5` reports `ExtendedPrinterStatus: 9` [Offline] and TCP `192.168.1.5:9100` is unreachable; no USB thermal printer connected). Confirmed 58mm is officially supported in `printingService.js`, `receiptTemplates.js`, and `ReceiptSettings.js`. |
| **3. Staging Head Office Acceptance (12-Step Live Portal)** | **BLOCKED** | No approved staging Head Office Portal URL or staging activation credentials are configured or provided in this environment. Per Phase 1G restrictions, production Supabase and Vercel were not touched. |
| **4. Resolve Phase 1F Outstanding Findings** | **PASS** | All 5 Phase 1F suites investigated and classified: 4 suites now **100% PASS** (`headOfficeConnectionSettings.test.js` 12/12, `migration047InstallerSecurity.test.js` 5/5, `headOfficeIntegration.test.js` 18/18, `headOfficeSafetyAndFreshness.test.js` ALL PASS); 1 suite (`verify_isolated_printing_security.test.js`) confirmed obsolete pre-M2.4 dead test referencing deleted `../config/supabase`. |

---

## 1. Windows Electron Desktop Acceptance (`PASS`)

Executed using the actual installed Windows Electron desktop binary (`node_modules/electron/dist/electron.exe`, Electron `v41.10.4`) via `tests/phase1gElectronDesktopAcceptance.test.js` against an isolated disposable PostgreSQL 15.19 cluster (51 migrations applied) and isolated `QMS_RUNTIME_ROOT` / `userData` directories.

### Check-by-Check Results

| # | Check | Classification | Evidence |
|---|---|---|---|
| **1.1** | Server Mode launch, BrowserWindow sandbox (`window.require === undefined`), `preload.js` `window.electronAPI`, `getConfig()`, zero startup/IPC/renderer crashes | **PASS** | Electron spawned its own Express backend child process (`PID` tracked), passed `/api/health`, loaded `http://127.0.0.1:<port>/#/login`, returned `installationMode: 'server'` with zero secret fields and zero `pageerror` events. |
| **1.2** | Login & RBAC (`unauth -> 401`, counter-linked `operator -> 403`, `admin -> 200`) + Admin Dashboard render | **PASS** | Unauthenticated `/api/backup/status` returned `401`; counter-linked `desktop_op` logged in (`200`) and received `403` on `/api/backup/status`; `desktop_admin` logged in via live Electron UI form and rendered the Dashboard (`01_electron_server_admin_dashboard.png`). |
| **1.3** | Navigation & Settings persistence across reload | **PASS** | Updated branch name to `IBCC Persisted Desktop Branch` via `PUT /api/settings`, reloaded Electron window, confirmed persisted name in top bar and Organization Identity input (`02_electron_server_settings.png`). |
| **1.4** | Ticket Dispenser, real ticket issuance (`A001`) & Printing workflow (Electron IPC + backend readiness/preview) | **PASS** | Dispenser rendered live department `Document Attestation` (`03_electron_server_dispenser.png`); `window.electronAPI.getLocalPrinters()` succeeded over IPC; `GET /api/printers` (`200`), `GET /api/printing-status` (`200`), and `POST /api/print-preview` (`200`, returning crisp `qr-code-svg` HTML) all passed; `POST /api/tickets/generate` issued monotonic ticket `A001`. |
| **1.5** | Waiting Area Display (`/waiting`) inside Electron | **PASS** | Rendered cleanly with zero renderer crashes and properly enforced display-identity protection for unregistered display URLs (`DISPLAY UNAVAILABLE` fail-closed guard, `04_electron_server_waiting_display.png`). |
| **1.6** | Client Mode launch (`QMS_CLIENT_PACKAGE=1`) connected to Server Mode | **PASS** | Second real `electron.exe` process launched in `installationMode: 'client'`, did **not** spawn a local backend, connected to Server Mode's HTTP server, enforced `nodeIntegration: false`, and rendered the Ticket Dispenser login screen (`05_electron_client_mode.png`). |
| **1.7** | Graceful shutdown & backend child process cleanup | **PASS** | Both Client Mode and Server Mode Electron exited cleanly with exit code `0` via `window.electronAPI.exitApp()`; Server Mode terminated its spawned backend child process cleanly (verified port closed within seconds, zero lingering backend listeners). |

### Real Production Defect Discovered & Fixed During Desktop Acceptance
- **Defect:** On a fresh database where no custom `receiptCustomization` has been saved yet, `effectiveCust` in `backend/server.js` remained `null`, causing `effectiveCust.showQrTracking !== false` at lines `3021` and `3364` to throw `TypeError: Cannot read properties of null (reading 'showQrTracking')` (`HTTP 500` on `POST /api/print-preview`).
- **Fix Applied:** Updated both locations in `backend/server.js` to use optional chaining: `effectiveCust?.showQrTracking !== false`.
- **Verification:** Re-ran `tests/phase1gElectronDesktopAcceptance.test.js` — `POST /api/print-preview` now returns `HTTP 200` with valid portrait QR receipt HTML, and the full 7/7 Electron suite exited `0`.

### Evidence Artifacts Recorded
Saved outside the Git working tree in `C:\Users\bader\.gemini\antigravity\brain\1cba07fc-e252-4681-a436-546690839ccd\scratch\phase1g-evidence\`:
- `01_electron_server_admin_dashboard.png`
- `02_electron_server_settings.png`
- `03_electron_server_dispenser.png`
- `04_electron_server_waiting_display.png`
- `05_electron_client_mode.png`
- `electron_server_mode.log`
- `electron_client_mode.log`

---

## 2. Physical Printer Acceptance (`NOT VERIFIED`)

### Host Hardware Probe Evidence
Direct OS-level inspection of installed Windows printers (`Get-Printer`, `Win32_Printer`, and TCP socket probe):

| Installed Windows Printer | Port / Type | Status Observed |
|---|---|---|
| `Xprinter XP-80` | `192.168.1.5` (TCP/IP) | `PrinterStatus: 1`, `ExtendedPrinterStatus: 9` (**Offline**); TCP probe to `192.168.1.5:9100` timed out (**UNREACHABLE**). |
| `OneNote for Windows 10`, `OneNote (Desktop)`, `Microsoft XPS Document Writer`, `Microsoft Print to PDF`, `Fax` | Virtual / Software Drivers | Correctly excluded as virtual drivers by `printingService.js`. |
| USB 80mm / 58mm ESC/POS Printer | None detected | No USB thermal printer attached to workstation. |

### Official 58mm Support Confirmation
Inspection of `frontend/src/components/settings/tabs/ReceiptSettings.js` (lines 294, 357, 379), `backend/services/printingService.js` (lines 8, 538, 979, 1128, 1520), and `backend/utils/receiptTemplates.js` (lines 4, 64, 86–121, 166, 183) confirms that **58mm IS officially supported** alongside 80mm (`58mm_80mm_layouts`, `48mm` printable width on 58mm roll, `72mm` printable width on 80mm roll). Therefore, both 80mm and 58mm physical validation belong in the hardware sign-off checklist.

### Physical Hardware Check Matrix

| Physical Printer Check | Classification | Notes |
|---|---|---|
| Real 80mm ESC/POS thermal printer receipt output (portrait layout, margins, alignment, cut) | **NOT VERIFIED** | `Xprinter XP-80` (`192.168.1.5:9100`) unreachable; no local USB 80mm printer connected. |
| Real 58mm thermal printer receipt output (officially supported) | **NOT VERIFIED** | No physical 58mm printer connected. |
| Physical printed QR readability via iOS/Android smartphone cameras | **NOT VERIFIED** | Requires physical thermal receipt paper output. |
| Scanned QR tracking URL resolution on smartphone | **NOT VERIFIED** | Requires physical scan + live staging Portal. |
| Physical USB disconnect/reconnect during active operation (zero duplicate or lost tickets) | **NOT VERIFIED** | Requires live USB thermal printer. *(Logical offline detection & recovery verified in automated `printing_system.test.js` & `verify_hardened_printer_pipeline.test.js`.)* |

---

## 3. Staging Head Office Acceptance (`BLOCKED`)

### Staging Environment Availability Check
- Checked workspace files (`.env*`) and process environment variables (`QMS*`, `HEAD_OFFICE*`, `STAGING*`, `PORTAL*`): **no approved staging Portal URL and no staging activation code/credentials are configured in this environment**.
- Per Phase 1G restrictions, production Supabase and Vercel were not contacted or modified, and no unauthorized endpoints were probed.

### 12-Step Staging Portal Acceptance Matrix

| Step | Staging Lifecycle Requirement | Live Staging Classification | Local Contract Mock Reference (Phase 1F/1G) |
|---|---|---|---|
| 1 | Portal discovery (`/.well-known/qms-head-office.json` / `/api/branch/discover`) | **BLOCKED** *(awaiting staging URL)* | `PASS` (`phase1fElectronAndHeadOfficeE2E.test.js`, `phase1bcSecurityAndDiscovery.test.js`) |
| 2 | Branch activation (real staging `ACT-...` code) | **BLOCKED** *(awaiting staging credentials)* | `PASS` (`phase1fElectronAndHeadOfficeE2E.test.js`, `headOfficeConnectionSettings.test.js`) |
| 3 | Credential protection (Windows DPAPI vault sealing) | **PASS** *(Local OS DPAPI verified)* / **BLOCKED** *(with staging key)* | `PASS` (`m24dStageA1Security.test.js`, `phase1fElectronAndHeadOfficeE2E.test.js`) |
| 4 | Connection test (authenticated staging heartbeat) | **BLOCKED** | `PASS` (`phase1fElectronAndHeadOfficeE2E.test.js`, `headOfficeConnectionSettings.test.js`) |
| 5 | Event publishing (transactional outbox v2 payload) | **BLOCKED** | `PASS` (`phase1fElectronAndHeadOfficeE2E.test.js`, `branchEventMapperSanitizer.test.js`) |
| 6 | Portal event acceptance (live HTTP 2xx & schema check) | **BLOCKED** | `PASS` (local contract mock) |
| 7 | Duplicate/idempotency handling | **BLOCKED** | `PASS` (local contract mock) |
| 8 | Retry after temporary failure (`503`/timeout backoff) | **BLOCKED** | `PASS` (local contract mock) |
| 9 | Feedback synchronization (global questionnaire & cloud submission pull) | **BLOCKED** | `PASS` (local contract mock) |
| 10 | Public ticket tracking (opaque token resolution, zero PII/internal IDs) | **BLOCKED** | `PASS` (`phase1deQrFeedbackUiI18n.test.js`) |
| 11 | Revocation (`403 INSTALLATION_REVOKED` & `/branch-revoke`) | **BLOCKED** | `PASS` (local contract mock) |
| 12 | Re-activation (fresh staging code & resumed sync) | **BLOCKED** | `PASS` (local contract mock) |

---

## 4. Resolution of Phase 1F Outstanding Findings (`PASS`)

All 5 outstanding suites from Phase 1F (3 failed legacy suites + 2 PostgreSQL-blocked suites) were thoroughly investigated to separate obsolete test assertions from actual production defects:

| # | Suite | Phase 1F Status | Root Cause Classification | Action Taken | Phase 1G Re-Run Result |
|---|---|---|---|---|---|
| **1** | `tests/headOfficeConnectionSettings.test.js` | `FAIL` (11/12 — T12) | **Obsolete overly broad test regex** (NOT a production defect). Line 919 checked `/supabase\.co/i` on `branchRegistrationService.js`, false-positiving on the Phase 1C security guard `!hostname.endsWith('.supabase.co')` at line 493. Zero hardcoded Supabase URL exists. | Narrowed T12 line 919 regex to `/https?:\/\/[a-z0-9-]+\.supabase\.co/i` while keeping all zero-secret, zero-storage, and forbidden-ref checks intact. | **PASS — 12 passed, 0 failed (`EXIT=0`)** |
| **2** | `tests/migration047InstallerSecurity.test.js` | `FAIL` (4/5 — Test 3) | **Stale migration list assertion** (NOT a production defect). Line 668 asserted `migRes.applied` equaled `['047_...']`, written before Migrations `048`–`051` existed. All 5 migrations (`047`–`051`) applied cleanly with 0 errors and passed `verifyM23H2SecurityModel`. | Updated Test 3 line 668 to assert `047` applies first on pre-047 DBs and all applied migrations are `>= 047` with zero errors; kept all role-privilege security checks untouched. | **PASS — 5 passed, 0 failed (`EXIT=0`)** |
| **3** | `tests/headOfficeSafetyAndFreshness.test.js` | `BLOCKED` (`5433`) | **Test harness credential precedence** (`tests/testDatabaseIsolation.js` read `C:\ProgramData\HospitalQMS\credentials.json` port `5433` before `LOCAL_PG_*` env overrides; `localPgPool` also needed isolated `QMS_RUNTIME_ROOT`). | Updated `testDatabaseIsolation.js` `getPgCredentials()` to honor explicit `LOCAL_PG_HOST`/`LOCAL_PG_PORT` overrides first (preserving the strict Startup Guard refusing `hospital_qms`), and executed against disposable PostgreSQL 15.19 with isolated `QMS_RUNTIME_ROOT`. | **PASS — ALL PASSED (`EXIT=0`)** *(Groups 1, 2, 3: Honest status, race guards, cross-origin redirect rejection)* |
| **4** | `tests/headOfficeIntegration.test.js` | `BLOCKED` (`5433`) | **Two stale test-only patterns** uncovered once unblocked on disposable PG 15.19: (a) line 434 signed test JWT with obsolete pre-M2.1 `'your-secret-key'` instead of `jwtSecretService.getJwtSecret()` (causing `401` on Tests 13–18); (b) line 491 matched `/embedded credentials/i` against the hardened validator error `Embedded URL credentials (user:pass@) are strictly forbidden` (HTTP `400` was returned properly). Zero production defect. | Updated line 434 to use `getJwtSecret()` and line 491 regex to `/embedded\s+(url\s+)?credentials/i`; re-ran against disposable PG 15.19 with isolated `QMS_RUNTIME_ROOT` & `QMS_TEST_JWT_VAULT_PATH`. | **PASS — 18 passed, 0 failed (`EXIT=0`)** |
| **5** | `backend/tests/verify_isolated_printing_security.test.js` | `FAIL` (`MODULE_NOT_FOUND`) | **Obsolete pre-PostgreSQL / pre-M2.4 dead test file**. Imports deleted `../config/supabase`, calls `supabaseManager.enableOfflineMode()`, and queries legacy mock `'dept-opd-01'`. All 6 targeted risks (lost issuance recovery, idempotent retries, `409` reuse, unauth print rejection, authorized reprint, IPC origin validation) are already verified by modern PG-backed suites (`verify_hardened_printer_pipeline.test.js`, `peshawarClientIpcAuth.test.js`, `phase1gElectronDesktopAcceptance.test.js`). | Intentionally left unedited per Phase 1G restriction (*fix only confirmed defects; do not rewrite unrelated legacy stubs*); flagged for cleanup/retirement in post-acceptance housekeeping. | **FAIL (Obsolete Dead Test — Non-Defect)** |

---

## 5. Unresolved Defects, Visual Observations & Limitations

### Confirmed Production Defects Found & Fixed in Phase 1G
- **`backend/server.js` (lines 3021 & 3364) — FIXED & VERIFIED:** Fresh-install null-dereference `effectiveCust.showQrTracking` causing `HTTP 500` on `POST /api/print-preview` (changed to `effectiveCust?.showQrTracking !== false`, verified `200 OK` inside live Electron).

### Remaining Unresolved Defects
- **Zero P0/P1 production code defects** remain open in automated software, database, security, or Electron desktop acceptance.
- **Minor Non-Blocking UI Observations** noticed during live Electron screenshot review:
  1. `03_electron_server_dispenser.png`: The seeded database default subtitle `Welcome to Hospital QMS` (`005_seed_data.sql`) appears under custom branch names until edited in *Settings -> Organization & General*. Consider making the fresh-install default tagline neutral (`Welcome to Queue Management System`) in a future cleanup pass.
  2. `02_electron_server_settings.png`: At default Electron desktop window width with a long 29-character branch name (`IBCC Persisted Desktop Branch`), the far-right user pill (`desktop_admin`) clips slightly (~2 characters) at the right edge of the top bar. Adding `min-width: 0` / ellipsis truncation on the top-bar brand title would eliminate clipping for long branch names.
- **Legacy Dead Test Cleanup (Non-Blocking):** `backend/tests/verify_isolated_printing_security.test.js` references removed `../config/supabase` and should be retired/archived when approved.

### Remaining Acceptance Blockers (External Environment / Hardware)
1. **Physical Printer Acceptance (`NOT VERIFIED`):** Physical 80mm & 58mm ESC/POS thermal receipt printing, smartphone QR scanning, and live USB disconnect/reconnect recovery require physical printer hardware at a test desk.
2. **Staging Head Office Portal Acceptance (`BLOCKED`):** Live 12-step Portal verification requires an approved staging Portal URL and staging activation credentials.

---

## 6. Final Release-Readiness Recommendation

**Recommendation: HOLD INSTALLER APPROVAL UNTIL PHYSICAL PRINTER & LIVE STAGING PORTAL SIGN-OFF ARE COMPLETED**

- **Software, Database Upgrade Safety, Security, and Windows Electron Desktop Acceptance (Server & Client Modes):** **PASS** — all software and desktop acceptance gates are verified with zero open P0/P1 defects.
- **Blocking Sign-Offs Required Before Building/Approving the Production Installer:**
  1. Connect a physical **80mm** (and **58mm**, since officially supported) ESC/POS thermal printer to a Windows test station and complete physical print, smartphone QR scan, and USB disconnect/reconnect acceptance.
  2. Supply an approved **staging Head Office Portal URL + staging activation code** and execute the 12-step live staging sync, public tracking, feedback pull, revocation, and re-activation checklist.

---

### Files Modified / Created During Phase 1G
- **Fixed (Production Bug):** `backend/server.js` (lines 3021 & 3364 — optional chaining `effectiveCust?.showQrTracking !== false`)
- **Fixed (Stale Test Assertions / Test Isolation):**
  - `tests/headOfficeConnectionSettings.test.js` (T12 regex narrowed to hardcoded `https://*.supabase.co` URLs)
  - `tests/migration047InstallerSecurity.test.js` (Test 3 updated for Migrations `047`–`051`)
  - `tests/testDatabaseIsolation.js` (`getPgCredentials()` honors explicit `LOCAL_PG_*` env overrides before `ProgramData`)
  - `tests/headOfficeIntegration.test.js` (M2.1 `getJwtSecret()` + updated embedded-URL-credentials error regex)
- **Created:**
  - `tests/phase1gElectronDesktopAcceptance.test.js` (Real Windows Electron Server & Client Mode acceptance harness)
  - `docs/phase-03/PHASE_1G_STAGING_AND_HARDWARE_ACCEPTANCE_REPORT.md`
