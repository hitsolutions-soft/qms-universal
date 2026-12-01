# HitzQMS — IBCC Peshawar Branch

**Product:** Hospital Queue Management System (HitzQMS)  
**Branch package:** IBCC Peshawar  
**Version:** 1.0.24  
**Package type:** Windows Electron desktop app + local Express API + PostgreSQL (optional Supabase cloud replica)  
**Document purpose:** Single reference for structure, design, architecture, operational understanding, and known gaps / unverified areas.

---

## 1. What this software is

HitzQMS is an on-premises hospital queue system for issuing tickets, calling patients to counters, showing waiting/display screens, printing thermal receipts, announcing calls (Urdu/English audio), administering departments/users/devices, and optionally syncing operational data to a branch-specific Supabase cloud project.

This tree is the **IBCC Peshawar (Branch 2)** source/build candidate. It is intentionally isolated from an existing Branch 1 install that may already own:

| Concern | Branch 1 (do not touch) | Peshawar isolated dev |
|--------|-------------------------|------------------------|
| HTTP | port **5000** | port **5100** |
| PostgreSQL | port **5433**, DB `hospital_qms` | port **5434**, DB `hospital_qms_peshawar_dev` |
| Runtime / secrets | `C:\ProgramData\HospitalQMS` | `.peshawar-dev\runtime\` |
| Electron user data | normal AppData | `.peshawar-dev\electron-user-data\` |
| Cloud | Branch 1 Supabase | **New** Peshawar-only Supabase (never reuse Branch 1 keys) |

**Authoritative database is always local PostgreSQL.** Supabase is a cloud replica / sync target, not the live queue engine.

---

## 2. High-level architecture

```
┌─────────────────────────────────────────────────────────────────┐
│ Windows PC(s)                                                   │
│                                                                 │
│  Electron (main.js + preload.js)                                │
│    • App shell, device role (server/client), config, IPC        │
│    • Spawns Express backend on main-server machines             │
│    • Loads React UI from http://localhost:<port>/#/...          │
│                          │                                      │
│                          ▼                                      │
│  Express + Socket.IO (backend/server.js)                        │
│    • REST /api/*                                                │
│    • Real-time events (calls, displays, settings, presence)     │
│    • Serves frontend/build static assets                        │
│    • Printing (Puppeteer PDF → SumatraPDF / spooler)            │
│    • Voice announcement queue                                   │
│    • Media processing (needs external FFmpeg)                   │
│                          │                                      │
│                          ▼                                      │
│  Local PostgreSQL                                               │
│    • Schema via backend/db/migrations/001…035                   │
│    • Accessed through localDAL (Supabase-like query API shape)  │
│                                                                 │
│  Optional: syncService → Supabase (outbox pattern)              │
│  Optional: Head Office pairing worker                           │
└─────────────────────────────────────────────────────────────────┘

LAN clients (browsers / other Electron installs in client mode)
  → same HTTP + Socket.IO host (main server IP:port)
  → optional UDP LAN discovery (default port 41234) to learn IP + HTTP port
```

### Runtime modes

1. **Main server** — Electron starts local Express + uses bundled/local PostgreSQL; other PCs connect over LAN. Starts a UDP discovery advertiser that announces the **actual** HTTP listen port (not a hard-coded 5000/5100).
2. **Client** — Electron never starts local Express/PostgreSQL. Fresh installs are **unconfigured** (not `localhost`). They auto-discover Main Servers on the LAN, validate `/api/health`, then save `serverHost`/`serverPort`. Manual URL entry remains the fallback. Loopback addresses are rejected unless the user explicitly allows same-machine.
3. **Peshawar isolated development** — `npm run dev:peshawar`; cloud sync disabled by default; never uses ProgramData Branch 1 paths.

### Client LAN discovery (summary)

- Protocol module: `backend/utils/qmsLanDiscovery.js`
- UDP channel: `41234` (`QMS_DISCOVERY_PORT`), independent of HTTP
- Client IPC: `electronAPI.discoverQmsServers()` (main process only)
- Wizard UI: `db-error.html` → **Search Network**
- Firewall: `scripts/setup-peshawar-lan-firewall.ps1` opens TCP HTTP **and** UDP discovery (Private/Domain, LocalSubnet)
- Full verification report: `PESHAWAR_CLIENT_CONNECTIVITY_DISCOVERY_REPORT.md`
- Limitation: UDP does not cross VLANs / guest Wi-Fi / AP isolation — use manual `http://host:port`

Device roles (configured per machine) drive the default UI route:

| Role | Default route |
|------|----------------|
| `server` / default | `/admin` |
| `counter` | `/counter/select` |
| `dispenser` | `/dispenser` |
| `waiting` | `/waiting` |
| `department` | `/department/MAIN` |
| `reception` | `/reception` |

---

## 3. Repository structure (meaningful tree)

```
HITZQMS_IBCC_PESHAWAR_Source_v1.0.24/
├── main.js                    # Electron main process (~91 KB)
├── preload.js                 # contextBridge → window.electronAPI
├── db-error.html              # Fallback UI when DB/backend fails
├── package.json               # Root app + electron-builder (v1.0.24)
├── BUILD_PESHAWAR_INSTALLER.bat
├── START_HERE_PESHAWAR.txt    # Operator / builder entry notes
├── SUPABASE_PESHAWAR_CONNECT.txt
├── LICENSE / THIRD-PARTY-LICENSES.md
│
├── frontend/                  # React 18 CRA UI
│   ├── src/
│   │   ├── App.js             # HashRouter, roles, setup gate
│   │   ├── pages/             # Screens (admin, counter, displays…)
│   │   ├── components/        # Feature UI + settings tabs
│   │   ├── context/           # Auth, Socket, Settings, Appearance
│   │   ├── services/          # HTTP API clients
│   │   ├── hooks/
│   │   ├── styles/            # Per-feature CSS
│   │   └── utils/             # Base URL, print, branding, themes
│   └── build/                 # Production static bundle (served by backend)
│
├── backend/
│   ├── server.js              # Express + Socket.IO monolith (~200 KB)
│   ├── package.json
│   ├── routes/                # REST modules
│   ├── services/              # Queue, print, voice, sync, media…
│   ├── config/                # DAL, PG pool, Supabase, paths
│   ├── db/migrations/         # 001…035 SQL migrations
│   ├── middleware/            # JWT auth, action locks
│   ├── utils/                 # Receipts, backup, voice helpers…
│   ├── audio/                 # Urdu (and related) announcement assets
│   ├── views/                 # Server-side templates if any
│   ├── manual_tickets/
│   ├── dist/puppeteer/        # Bundled Chromium for PDF receipts
│   └── SumatraPDF-3.4.6-32.exe
│
├── installer/
│   ├── nsis/                  # NSIS hooks for Windows installer
│   ├── postgresql/            # Bundled PG binaries + PS scripts
│   ├── backend/               # Installer-side helpers
│   └── update_package/
│
├── scripts/                   # Dev launchers, verifiers, deploy/hotfix scripts
├── tests/                     # Isolation + integration tests
├── supabase/                  # Extra cloud SQL notes / history fields
├── .peshawar-dev/             # Local isolated runtime (not packaged)
│   ├── runtime/               # .env, credentials, uploads, logs, supabase.env
│   ├── pgdata/                # Isolated PG data
│   └── electron-user-data/
├── dist-installer/            # electron-builder output
├── verification-results/      # Packaged verification PASS logs
├── build/                     # App icons
└── scratch/                   # Temporary / audit scratch (not product code)
```

**Not shipped in the Windows installer (by design):** `.peshawar-dev`, scripts, tests, source `frontend/src`, secrets (`.env*`, `supabase.env`, credentials), and various audit/report markdown files.

---

## 4. Technology stack

| Layer | Tech |
|-------|------|
| Desktop shell | Electron 41.x |
| Packaging | electron-builder → NSIS (`HitzQMS-IBCC-Peshawar-1.0.24-x64.exe`) |
| UI | React 18, react-router-dom (HashRouter), lucide-react, recharts |
| API | Express 4, Socket.IO 4 |
| Auth | JWT (`jsonwebtoken`), bcryptjs, session family revocation |
| DB | PostgreSQL (`pg`), migrations SQL |
| Cloud | `@supabase/supabase-js` (replica sync only for ops) |
| Print | Puppeteer (HTML→PDF), SumatraPDF, pdf-to-printer, ESC/POS USB options |
| Reports | exceljs, fast-csv, PDF helpers |
| Media | multer disk uploads (up to 2 GB / 60 min); FFmpeg/FFprobe provisioned on Main Server installs to `C:\QMS-VideoTools\` (bundled GPL payload); discovery via env, runtime config, packaged resources, standard path, or `.peshawar-dev\runtime\video-tools\` |

---

## 5. Backend design

### 5.1 Entry and HTTP surface

`backend/server.js` creates HTTP + Socket.IO, serves `frontend/build`, mounts APIs:

| Mount | Module | Responsibility |
|-------|--------|----------------|
| `/api/tickets` | `routes/tickets.js` | Issue, call, complete, transfer, hold, skip |
| `/api/dispensers` | `routes/dispensers.js` | Kiosk / ticket dispenser devices |
| `/api/counters` | `routes/counters.js` | Counter CRUD + operator ops |
| `/api/departments` | `routes/departments.js` | Departments / queue prefixes |
| `/api/displays` | `routes/displays.js` | Waiting / reception / department displays |
| `/api/analytics` | `routes/analytics.js` | Reports metrics |
| `/api/activities` | `routes/activities.js` | Audit / activity log |
| `/api/settings` | `routes/settings.js` | System settings, branding, themes |
| `/api/settings/head-office` | `routes/headOffice.js` | Head Office pairing |
| `/api/pending-queue` | `routes/pendingQueue.js` | Clear pending tickets (preferred reset path) |
| `/api/system` | `routes/system.js` | System health / ops |
| `/api/auth` | `routes/auth.js` | Login, refresh, lockout |
| `/api/backup` | `routes/backup.js` | Backup / restore helpers |
| `/api/sync` | `routes/sync.js` | Cloud sync status / control |
| `/api/media` | `routes/media.js` | Ads / video upload & processing |

**Intentionally disabled (HTTP 410):**  
`/api/settings/reset-all-tickets`, `/api/settings/reset-ticket-numbers`, `/api/system/reset` — destructive “reset all tickets” is retired; operators should use **Clear Pending Tickets** instead.

Static: `/uploads`, `/audio`, large JSON body limits (200mb) for media.

### 5.2 Data access layer (DAL)

- **`config/dal.js`** always routes operational reads/writes to **`localDAL`** (local PostgreSQL).
- **`localDAL.js`** is a large Supabase-client-shaped wrapper over `localPgPool` / SQL (tickets, counters, departments, users, settings, locks, maintenance).
- **`supabaseDAL` / `supabase.js`** remain for **syncService** cloud replication, not for live queue authority.
- **`qmsRuntimePaths.js`** centralizes Branch 1 vs Peshawar path/port safety rules.

### 5.3 Core services

| Service | Role |
|---------|------|
| `ultraFastQueueSystem.js` | High-throughput / optimized queue call paths |
| `pendingQueueService.js` | Clear waiting tickets while retaining history |
| `sequenceResetService.js` | Restart ticket numbering without wiping history |
| `printingService.js` | Receipt HTML → PDF → Windows print (80mm/58mm) |
| `printJobTracker.js` | Durable print job state |
| `voiceAnnouncementSystem.js` | Centralized call audio queue + Socket broadcast |
| `urduAudioGenerator.js` | Urdu segment / announcement assembly |
| `syncService.js` | Transactional outbox → Supabase push |
| `mediaProcessingService.js` / `mediaValidationService.js` | Video ads pipeline |
| `loginLockoutService.js` | Configurable login lockout policy |
| `setupTokenService.js` | One-time first-admin setup token |
| `recoveryService.js` | DB / runtime recovery helpers |
| `analyticsReportService.js` | Report generation |
| `headOfficeClient.js` / `headOfficeWorker.js` | Optional HO integration |

### 5.4 Real-time (Socket.IO)

Authenticated handshake attaches `socket.data.user`. Rooms include users, session families, counters, displays. Typical events:

- Ticket / queue: `ticket-status-updated`, `active-ticket-updated`, `counter-immediate-update`, `queue-count-updated`, call-request events  
- Infra: `database-status`, `database-reconnected`, `network-status`  
- Config: `settings-updated`, display presence / heartbeat  
- Print test: `print-dispenser-test-receipt`  
- Security: `user-session-revoked`

### 5.5 Auth model

- Roles in schema: `admin`, `operator`, `dispenser`, `display`, `counter`, `reception`, `user`
- JWT + refresh tokens; session family revocation; token version bumps on password reset
- Login lockout policy (migration `032`)
- Setup permanently locks after first administrator completion (setup token under ProgramData or Peshawar runtime)

Default JWT fallback secret exists in code (`your-jwt-secret-key-here`) if `JWT_SECRET` is unset — production installs must set a real secret via env/credentials.

---

## 6. Database model

Migrations live in `backend/db/migrations/` (**001 → 035**). Fresh Peshawar branding is applied only when the install is still empty (`034_peshawar_fresh_branding.sql`): hospital name **IBCC Peshawar Branch**, `auto_call=FALSE` (manual calling default).

### Core entities

| Table | Purpose |
|-------|---------|
| `hospitals` | Branch / hospital identity |
| `system_settings` | Branding, themes, ads, voice, dispenser, backup, setup flag |
| `departments` | Queues with `prefix`, sequence, pause/end status |
| `counters` | Service windows linked to departments |
| `dispensers` | Ticket kiosks |
| `displays` | Waiting / reception / department / universal screens |
| `devices` | Device identity / presence |
| `tickets` | Queue tokens (status lifecycle below) |
| `patients` | Optional patient demographics |
| `users` / `roles` | Accounts and permissions |
| `user_refresh_tokens` / `user_sessions` | Auth sessions |
| `temporary_call_requests` | Call pipeline / voice request queue |
| `activities` | Audit trail |
| `sync_outbox` (+ backoff) | Cloud sync transactional outbox |
| Media / HO / lockout / pending-clear tables | Added in later migrations |

**Ticket statuses:** `waiting` → `called` → `serving` → `completed` (also `skipped`, `cancelled`, `transferred`, `hold`).

**Important behaviors encoded in migrations/services:**

- Transfer can **preserve ticket number** (`035`)
- Sequence formatting beyond 999 (`014`)
- Soft-delete uniqueness for counters (`019`)
- Pending clear keeps history (`031`)
- Branch UUID / ingestion safety (`024`)
- Cloud ticket-reset boundary (`022`)

Timezone defaulting in schema leans **Asia/Karachi**.

---

## 7. Frontend design

### 7.1 App shell

- **HashRouter** so Electron/`file` and static Express hosting work without server-side route rewrites.
- Providers: `AuthProvider`, `SocketProvider`, `SettingsProvider`, `AppearanceProvider`.
- If `isSetupComplete` is false → **InitialSetup** wizard; else role-based routes.
- Peshawar-dev shows a sticky red banner when `window.__QMS_CONFIG__.PESHAWAR_DEV` is set.

### 7.2 Page map

| Route | Screen |
|-------|--------|
| `/login/*` | UniversalLogin (admin/counter/dispenser/waiting/display) |
| `/admin/*` | AdminDashboard (tabbed workspace) |
| `/queue-control`, `/queue` | Admin → Queue Control |
| `/counter/select`, `/counter/:id`, `/counter-control/:id?` | Counter operator UI |
| `/dispenser/:id?` | Ticket dispenser kiosk |
| `/waiting`, `/waiting-area`, `/display/:id` | Waiting displays |
| `/reception` | Reception display |
| `/department/:deptCode` | Department display |
| `/waiting/counter/:counterId` | Individual counter waiting screen |
| `/setup` | Setup wizard |

Public display routes intentionally skip login for TV/kiosk clients.

### 7.3 Admin sidebar (feature inventory)

**Operations**

- Dashboard — live stats, counters, displays, activity  
- Queue Control — call / manage live queues  
- Departments — CRUD, prefixes, pause/end  
- Counters — create/edit, link operators  

**Devices / screens**

- Screen Connections — Connection Center  
- Ticket Dispensers  
- Waiting Displays  

**Administration**

- User Management  
- Reports & Analytics  
- Settings & Maintenance  

Settings tabs include: General, Queue, Display, Voice, Theme, Advertisements, Receipts, Login Lockout, Head Office, Maintenance (danger zone: pending clear, backups, sequence restart — not legacy wipe-all).

### 7.4 UI / design language

- Custom CSS per feature under `frontend/src/styles/` (not a single design-system package).
- Appearance themes via `AppearanceContext` + `appearance-themes.css` / `AppearanceSelector`.
- Admin chrome: Lucide icons, collapsible sidebar, connection status chips, Socket-driven refresh.
- Patient/counter and waiting screens use dedicated theme settings (including patient counter theme migration `027`).
- Organization branding utilities: `organizationBranding.js`, `OrganizationBrand.js`.

### 7.5 Frontend ↔ backend integration

- Base URLs from `utils/getBaseUrl.js`, preferring `window.__QMS_CONFIG__` injected by Electron/backend.
- HTTP services in `frontend/src/services/*` (`authService`, `ticketService`, `counterService`, …).
- Socket client via `SocketContext`.
- Electron-only features via `window.electronAPI` (printers, kiosk window, setup token, config, relaunch).

---

## 8. Electron shell design

`main.js` responsibilities:

- Detect **Peshawar dev** / setup-preview isolation; refuse incomplete isolation env.
- Load/save machine config (server vs client, setup completed, target URL).
- Spawn Express backend in server mode; wait on `/api/health`.
- IPC handlers exposed through `preload.js`: config, printers, local receipt print, kiosk windows, backup folders, setup token (loopback-origin hardened), relaunch/exit.
- Power-save blocker for kiosk reliability; LAN address logging.

Production data root is typically `C:\ProgramData\HospitalQMS`. Peshawar development must never write there.

---

## 9. Printing, voice, and media

### Printing

- Normal ticket submission requests **2 copies**; calibration/test prints **1**.
- Pipeline: receipt HTML templates → Puppeteer PDF → SumatraPDF / Windows spooler.
- Paper widths: 80mm (primary) and 58mm.
- Unit checks in verification: Electron copies=2, Sumatra invocation with 2×, calibration copies=1. **Physical printer output was not validated in the packaged verification suite.**

### Voice

- Centralized queue; Urdu MP3 segments under `backend/audio`; English TTS/message fallbacks.
- Broadcast to clients over Socket.IO for waiting screens / speakers.

### Media / ads

- Upload and process videos for Universal WAT / waiting displays (broad containers → normalized H.264/AAC MP4, max 60 minutes, continuous loop).
- **FFmpeg and FFprobe are bundled (BtbN win64-gpl-shared) and provisioned on Main Server** installs/upgrades/repairs to `C:\QMS-VideoTools\` (GPLv3 notices included). Workstations do not install local video tools. Discovery order: env → runtime config → packaged resources → `C:\QMS-VideoTools\` → dev runtime → PATH. Admin UI reports Main Server readiness via authenticated `GET /api/media/tools-status`.

---

## 10. Cloud sync & Head Office

### Supabase (branch cloud replica)

1. Local PG remains source of truth.  
2. Mutations enqueue `sync_outbox`.  
3. `syncService` pushes whitelisted columns in FK-safe order; retries with backoff; pauses offline.  
4. Peshawar workflow: `peshawar:supabase:init` → edit `.peshawar-dev/runtime/supabase.env` → `migrate` → `connect` → `connect --enable`.  
5. Default Peshawar/dev: `QMS_DISABLE_CLOUD_SYNC=1`.

**Critical rule:** never reuse Branch 1 Supabase URL/keys/DB password for Peshawar.

### Head Office

Optional pairing via settings + `headOfficeWorker` / `headOfficeClient`. Local queues continue when HO is disabled/offline. Status model includes disabled / pairing / reconnecting states (some legacy status aliases remain in UI).

---

## 11. Installer & packaging

- Root `npm run dist` / `BUILD_PESHAWAR_INSTALLER.bat` builds frontend then NSIS installer into `dist-installer/`.
- Artifact name: `HitzQMS-IBCC-Peshawar-${version}-x64.exe`.
- Bundles app files + PostgreSQL binaries as `extraResources` (`pgsql`).
- Fresh-only posture: existing QMS data/configuration blocks this fresh installer path; do not delete a live DB to “bypass” detection.
- First run: select main-server mode, complete administrator setup, create Peshawar departments/devices/users from scratch (no imported users/tickets).

---

## 12. Development workflow (Peshawar)

```text
npm install
cd backend && npm install && cd ..
cd frontend && npm install && cd ..
npm run dev:peshawar:init-db    # optional first-time DB init
npm run dev:peshawar            # PG 5434 + HTTP 5100 + Electron
```

Do **not** use `npm run electron:dev` while Branch 1 owns port 5000.

Useful scripts:

| Script | Purpose |
|--------|---------|
| `dev:peshawar` | Isolated Electron+backend |
| `peshawar:supabase:*` | Init/status/migrate/connect cloud |
| `test:peshawar-isolation` | Isolation regression |
| `reset-admin` | Admin password reset helper |
| `provision-cloud` | Cloud sync provision/disable |
| `verify:packaged` | Packaged runtime checks |

---

## 13. Typical operational flows

1. **Setup** — Install / first launch → setup token → create admin → branding → departments → counters → dispensers → displays → users.  
2. **Issue ticket** — Dispenser or reception issues ticket → print 2× → ticket `waiting`.  
3. **Call** — Counter (or queue control) calls next / specific → status `called`/`serving` → voice + display update.  
4. **Complete / skip / hold / transfer** — Lifecycle transitions; transfer may keep number.  
5. **Pending clear** — Clears waiting queue for ops reset; history retained for reports.  
6. **Sequence restart** — New numbering day/policy without destroying historical ticket rows.  
7. **Reports** — Analytics from local DB (and cloud if synced).  
8. **Backup** — Settings-driven backup path; Electron can open/select folders.

---

## 14. Validation already performed (this package)

From `START_HERE_PESHAWAR.txt` and `verification-results/`:

| Area | Result / note |
|------|----------------|
| Frontend production build | Passed (lint warnings may remain) |
| Migrations 001–035 | PASS under isolated PGlite |
| Fresh branding / empty users-tickets / manual call | PASS |
| Sequence reset retains history | PASS |
| Pending clear + history | PASS |
| Sync retry / acknowledgement / destructive-reset blocked | PASS (isolated) |
| Print submission unit checks | PASS — **no physical printer** |
| Secrets scan | No embedded runtime credentials in source tree |

Execution logs: `verification-results/*.txt`.

---

## 15. Things that are not working properly, incomplete, or unverified

This section is the honest “gaps & risks” list for Peshawar handover and further engineering.

### 15.1 Explicitly unverified on Windows / site

- **Windows EXE/NSIS compilation and real packaged runtime** — source package notes that installer compilation/runtime were **not verified** in the rebuild environment that produced the verification logs. Always build and smoke-test the EXE on a clean Windows PC/VM before handover.
- **Physical thermal printers** — logic/unit paths tested; live 80mm dual-copy output on site hardware is not certified here.
- **Live Supabase sync** — isolated outbox tests passed; end-to-end push against a real Peshawar Supabase project must still be proven after `migrate` + `--enable`.
- **LAN / Wi-Fi / multi-counter load** — package **does not certify** ten-counter performance or fix router/client isolation issues. Onsite simultaneous counter + display testing is required.
- **PGlite ≠ production PostgreSQL/Electron** — migration/behavior tests are necessary but not sufficient for production confidence.

### 15.2 Known environmental / feature gaps

- **FFmpeg/FFprobe on Main Server** — universal installer provisions tools under `C:\QMS-VideoTools\`; if validation fails, run Repair/Upgrade on the Main Server (not on workstations).
- **Cloud sync off by default in Peshawar/dev** — appears “not working” until deliberately provisioned and enabled; this is intentional safety, not a silent bug.
- **IPv6 / DNS issues with Supabase direct hosts** — `db.<ref>.supabase.co` can fail with `ENOTFOUND` on networks without IPv6; prefer Session pooler URI or fixed DB URL encoding (`peshawar:supabase:fix-db-url`).
- **Password special characters in `SUPABASE_DB_URL`** — unescaped `@ # ] : /` break URIs; use the fix-db-url script or URL-encoding.
- **`.peshawar-dev\runtime\.env` EPERM** — Windows ACL issues can block `dev:peshawar`; fix permissions with `icacls` as documented in `SUPABASE_PESHAWAR_CONNECT.txt`.

### 15.3 Product / API intentional removals (look “broken” if old docs used)

- **Reset All Tickets / global ticket wipe endpoints return 410.** UI and docs must use **Clear Pending Tickets** and sequence restart instead. Legacy modals like `ResetAllTicketsModal.js` may still exist in the tree for maintenance UX history — do not re-enable destructive cloud-unsafe wipes casually.
- **Existing Branch 1 databases cannot be “relabeled” by migration 034** — branding only applies to empty, unconfigured installs. Trying to force Peshawar identity onto a live Branch 1 DB is unsupported and unsafe.

### 15.4 Architecture / maintainability risks

- **Monolith size** — `server.js`, `localDAL.js`, and `main.js` are very large single files; high change risk and hard review surface.
- **Dual historical cloud/local paths** — DAL still speaks a Supabase-shaped API locally; leftover cloud-oriented patterns can confuse new contributors.
- **Default JWT secret fallback** — insecure if production env does not set `JWT_SECRET`.
- **Frontend lint warnings** — build can pass while ESLint warnings remain; treat clean lint as unfinished hardening.
- **Head Office** — optional integration; status aliases and pairing edge cases need live HO environment to validate (mock/isolation tests exist under `tests/headOffice*.js`).
- **Legacy / parallel components** — e.g. both `components/SystemSettings.js` and `components/settings/SystemSettings.js`; prefer the settings package used by AdminDashboard.
- **Scripts sprawl** — hundreds of one-off verify/deploy/capture scripts under `scripts/`; many are historical audit tools, not the supported operator path.

### 15.5 Safety mistakes that will cause real incidents

- Reusing Branch 1 Supabase or ProgramData credentials for Peshawar.  
- Running `electron:dev` against Branch 1 ports while developing Peshawar.  
- Deleting a production database to bypass the fresh-only installer guard.  
- Shipping `service_role` keys inside an installer (packaging excludes `.peshawar-dev` / secrets — keep it that way).  
- Enabling cloud sync before remote migrations through 035 are applied.

### 15.6 Current observed local state (dev)

When launched via `npm run dev:peshawar`, a healthy isolated stack typically reports:

- HTTP **5100**, DB **hospital_qms_peshawar_dev@5434**  
- Cloud sync **DISABLED**  
- Setup already completed → login view  
- Branch 1 on 5000/5433 left untouched if present  

Any failure to reach health on 5100, migration errors, or Electron loading the wrong port usually means isolation env vars / PG binaries / port conflicts — not “random React bugs.”

---

## 16. Security notes (summary)

- Setup token readable only from trusted local/loopback renderer origins via Electron IPC.  
- Socket auth runs in `io.use` before connection handlers.  
- Session revocation and identity-mismatch kill sockets.  
- Soft-deleted / disabled users rejected by middleware.  
- Action locks (`middleware/actionLock.js`) reduce double-submit races on sensitive ops.  
- Never commit `.peshawar-dev/runtime/supabase.env`, `credentials.json`, or ProgramData secrets.  
- Prefer service_role only on the server; anon key is not a substitute for server sync.

---

## 17. Quick command cheatsheet

```bash
# Isolated Peshawar app
npm run dev:peshawar:init-db
npm run dev:peshawar

# Cloud (new Peshawar Supabase project only)
npm run peshawar:supabase:init
npm run peshawar:supabase:status
npm run peshawar:supabase:migrate
npm run peshawar:supabase:connect
npm run peshawar:supabase:connect -- --enable

# Build Windows installer (on a Windows build PC)
BUILD_PESHAWAR_INSTALLER.bat
# → dist-installer\HitzQMS-IBCC-Peshawar-1.0.24-x64.exe
```

---

## 18. Suggested onsite acceptance checklist

1. Fresh Windows install of the built EXE (or clean VM).  
2. Main-server mode + admin setup + Peshawar branding.  
3. Create departments, counters, dispensers, displays, users.  
4. Issue ticket → dual 80mm print → call → complete; repeat with transfer (number preserved).  
5. Manual next-call (auto_call off by default for fresh Peshawar).  
6. Pending clear; confirm reports still show history.  
7. Sequence/numbering restart; issue again; distinct ticket IDs retained.  
8. Login lockout policy smoke test.  
9. Waiting display layouts + video loops (after FFmpeg install).  
10. Multiple counters + LAN clients concurrently.  
11. Optional: Peshawar-only Supabase migrate + enable + confirm outbox drain.  
12. Backup/restore path sanity check.

---

## 19. Document maintenance

- **Source of truth for day-to-day ops:** this file + `START_HERE_PESHAWAR.txt` + `SUPABASE_PESHAWAR_CONNECT.txt`.  
- When bumping version, update `package.json` version, installer artifact name, and the version header in this document.  
- When adding migrations, extend section 6 and re-run isolated migration verification.

---

*Generated from the v1.0.24 Peshawar source tree as a consolidated engineering and handover reference.*
