# QMS UNIVERSAL — ARCHITECTURE & COMPONENT INVENTORY AUDIT

**Document ID**: AUDIT-ARCH-2026-V1  
**Target Repository**: `C:\Users\bader\Desktop\HITZQMS_Universal Version`  
**Classification**: Engineering Baseline & Diagnostic Architecture  
**Status**: Authoritative

---

## 1. Executive Architecture Summary

Hospital Queue Management System (QMS Universal) is an on-premise, mission-critical healthcare queuing platform designed to operate with continuous reliability across hospital branches. The codebase currently under review is an Electron-based desktop application integrating a local Node.js/Express backend, a React single-page frontend, a local embedded/standalone PostgreSQL database, and background synchronization capabilities to a central cloud Head Office Portal.

### Architectural Archetype
- **Operational Model**: Local-First Hybrid. All ticket generation, counter calling, audio announcements, display updates, and printing operate directly against a local PostgreSQL database (`localDAL.js`).
- **Cloud Model**: Asynchronous Event-Driven and Snapshot Hybrid. Designed to stream anonymized operational events via a Transactional Outbox (`sync_outbox`) to a central Supabase Edge Function (`branch-sync-ingest`).
- **Deployment Environments**: Windows Desktop (standalone workstations, server nodes, or client-only workstations linked via local LAN).

---

## 2. Comprehensive Component & Process Inventory

```
+---------------------------------------------------------------------------------+
|                               ELECTRON MAIN PROCESS                             |
|  - main.js (Window Management, Tray, Single Instance, IPC Routing)              |
|  - ipcSenderAuth.js (Frame & Origin Verification)                              |
|  - Preload: preload.js (contextBridge: electronAPI)                             |
+---------------------------------------------------------------------------------+
       |                                                 |
       | IPC (contextBridge)                             | IPC / HTTP (LAN API)
       v                                                 v
+-------------------------------+               +---------------------------------+
|       RENDERER PROCESS        |               |      LOCAL BACKEND PROCESS      |
|  - React 18.2 SPA             |               |  - Node.js / Express Server     |
|  - Socket.IO Client           | <---HTTP/WS-> |  - Socket.IO Server             |
|  - React Router v6            |               |  - localDAL (Local PostgreSQL)  |
|  - Tailwind / CSS Modules     |               |  - Windows Printing Service     |
|  - Local Storage Auth State   |               |  - Urdu Voice Announcement      |
+-------------------------------+               +---------------------------------+
                                                                 |
                                              +------------------+------------------+
                                              |                                     |
                                              v                                     v
                                   +---------------------+               +---------------------+
                                   |  LOCAL POSTGRESQL   |               | CLOUD SYNCHRONIZER  |
                                   |  - Port 5433/5435   |               | - HeadOfficeSync-   |
                                   |  - 43 Migrations    |               |   Publisher (HTTPS) |
                                   |  - sync_outbox      | <-----------+ | - branchVault.js    |
                                   |  - ACID Transaction | (Reads Outbox)|   (Windows DPAPI)   |
                                   +---------------------+               +---------------------+
                                                                                    |
                                                                                    | HTTPS POST
                                                                                    v
                                                                         +---------------------+
                                                                         |  HEAD OFFICE CLOUD  |
                                                                         |  - Supabase Edge Fn |
                                                                         |  - Head Office Web  |
                                                                         +---------------------+
```

### 2.1 Electron Runtime Architecture
- **Main File**: [main.js](file:///C:/Users/bader/Desktop/HITZQMS_Universal%20Version/main.js) (3,173 lines).
  - Handles application lifecycle (`ready`, `before-quit`, `window-all-closed`).
  - Spawns background backend Express server or manages in-process Node backend.
  - Creates specialized BrowserWindows:
    - Primary Navigation Window (`mainWindow`).
    - Hidden Background Thermal Receipt Printer Window (`_receiptPrintWin`).
    - Full-Screen Kiosk Windows (`open-kiosk-window`).
    - Public Waiting Area Display Screens.
  - Manages Windows native hooks: `powerSaveBlocker` (prevents display sleep during clinic hours), system tray, single instance lock (`requestSingleInstanceLock`).
- **Preload Isolation**: [preload.js](file:///C:/Users/bader/Desktop/HITZQMS_Universal%20Version/preload.js).
  - Uses `contextBridge.exposeInMainWorld('electronAPI', { ... })`.
  - Exposes 18 discrete, parameterized asynchronous methods invoking `ipcRenderer.invoke`.
  - Strict absence of raw Node `require`, `Buffer`, or `child_process` in renderer.

### 2.2 Node.js Backend Architecture
- **Server Entry**: [backend/server.js](file:///C:/Users/bader/Desktop/HITZQMS_Universal%20Version/backend/server.js) (5,588 lines).
  - Instantiates Express HTTP application and Socket.IO server on dynamically resolved port (default 5000, 5100, 5200 depending on branch profile).
  - Binds HTTP API routes across 17 modules:
    - `/api/tickets`: Ticket generation, calling, recall, hold, resume, transfer, complete.
    - `/api/counters`: Operator login/logout, status management, active ticket assignment.
    - `/api/departments`: Department queues, prefix assignment, priority weightings.
    - `/api/dispensers`: Kiosk status, ping heartbeats, dispenser authentication.
    - `/api/displays`: Waiting area display configurations, themes, screen bindings.
    - `/api/auth`: Operator, admin, dispenser, and display session authentication.
    - `/api/feedback`: Patient rating and category collection.
    - `/api/media`: Video file upload, validation, streaming, and display advertising.
    - `/api/settings/head-office`: Cloud synchronization connection configuration.
- **Service Layer**:
  - `printingService.js`: Renders HTML receipts, compiles PDF via prewarmed Puppeteer Chromium, submits raw print spooling jobs via SumatraPDF CLI.
  - `urduAudioGenerator.js`: Synthesizes bilingual Urdu/English audio announcements using localized MP3 audio token concatenation and FFmpeg.
  - `branchVault.js`: Hardware-bound credential store utilizing Windows DPAPI (`System.Security.Cryptography.ProtectedData`).
  - `sequenceResetService.js`: Daily sequence reset orchestrator enforcing atomic ticket numbering resets.

### 2.3 React Frontend Architecture
- **Structure**: Located in `frontend/src/`. Created via React Scripts (Create React App), React v18.2.0, React Router DOM v6.8.0.
- **Key Views**:
  - `CounterControl.js`: Comprehensive operator desk workstation.
  - `TicketRegister.js` / `TicketDispenser.js`: Patient touch-screen ticket dispenser.
  - `UniversalDisplay.js` / `WaitingArea.js`: High-definition waiting hall TV display.
  - `Dashboard.js` & `SystemSettings.js`: Administrative portal for clinic configuration.
- **Communication Flow**:
  - REST API calls to backend endpoints via `fetch` / `getBaseUrl()`.
  - Real-time bidirectional push via Socket.IO events (`ticketGenerated`, `ticketCalled`, `ticketCompleted`, `counterUpdated`).

### 2.4 Local PostgreSQL Architecture
- **Driver & Pooling**: `pg.Pool` via [backend/config/localPgPool.js](file:///C:/Users/bader/Desktop/HITZQMS_Universal%20Version/backend/config/localPgPool.js).
- **Port Strategy**: Dynamic isolation port resolver ([backend/config/databasePort.js](file:///C:/Users/bader/Desktop/HITZQMS_Universal%20Version/backend/config/databasePort.js)). Standardizes on 5433 (Peshawar / default) and 5435 (Lahore) to prevent port collisions with system-wide PostgreSQL installations.
- **Schema Management**: 43 sequential SQL migrations in `backend/db/migrations/` tracked by migration table `migration_version`.

---

## 3. Architecture Audit Findings

### FINDING ARCH-01: Multiple Divergent Synchronization Architectures Coexisting in Source
- **Severity**: **Critical**
- **Evidence**:
  - `backend/services/headOfficeSyncPublisher.js`: Outbox-based domain event mapper targeting Supabase Edge Function `branch-sync-ingest`.
  - `backend/services/syncService.js`: Direct table upserting directly into remote Supabase database tables using `supabaseManager` (`@supabase/supabase-js`).
  - `backend/services/headOfficeWorker.js` & `backend/services/headOfficeClient.js`: Legacy REST pairing client pushing aggregate snapshots.
- **Business Impact**: Confusing operational state, redundant network requests, risk of duplicate synchronization, and failure to present a single unified cloud status indicator to branch operators.
- **Recommended Correction**: Formally deprecate `syncService.js` direct PostgREST upserts and legacy `headOfficeWorker.js`. Standardize exclusively on `HeadOfficeSyncPublisher` using the Transactional Outbox pattern.
- **Dependencies**: Database migration 042 (`head_office_sync_delivery`).
- **Testing Requirements**: Verify single outbox consumer loop with mock HTTP gateway.

### FINDING ARCH-02: Monolithic Architectural Files (`server.js` and `main.js`)
- **Severity**: **High**
- **Evidence**:
  - `backend/server.js`: 5,588 lines containing inline middleware, route logic, socket handlers, and audio routines.
  - `main.js`: 3,173 lines combining window management, power monitor, updater checks, diagnostic scripts, and print spooling IPC.
- **Business Impact**: High defect regression risk during maintenance, severe cognitive overload for engineers, and fragile module boundaries.
- **Recommended Correction**: Modularize `main.js` into distinct sub-controllers (`WindowManager`, `IpcRegistry`, `PowerManager`, `ProcessSupervisor`). Modularize `server.js` by extracting socket event routers and bootstrap configuration into clean pipeline modules.
- **Dependencies**: None.
- **Testing Requirements**: Comprehensive regression tests of Electron window startup and Express route binding.

### FINDING ARCH-03: Hardcoded Branch-Specific Conditional Logic Scattered Across Core Modules
- **Severity**: **High**
- **Evidence**:
  - `main.js`: Lines 46-129 (`isLahoreDevMode`, `isPeshawarDevMode`, `isLahoreProduct`).
  - `backend/config/qmsRuntimePaths.js`: Hardcoded branch path checks (`assertNotBranch1Path`, `assertNotForeignBranchPath`).
  - `backend/services/syncService.js`: `LAHORE_CLOUD_OMIT_FIELDS` hardcoded field exclusions.
- **Business Impact**: Prevents true multi-branch "Universal" packaging. Codebase requires dedicated compile flags or environment hacks to deploy to new hospital branches (e.g., Karachi, Quetta, Islamabad).
- **Recommended Correction**: Abstract branch identity into a clean runtime configuration entity loaded from `qms-runtime.json` or local database settings. Replace branch-name switch statements with feature capability flags.
- **Dependencies**: `qmsRuntimePaths.js`, `databasePort.js`.
- **Testing Requirements**: Verify dynamic branch initialization without environmental branching hacks.

### FINDING ARCH-04: Dual Frontend Package Layout and Missing Production Bundling Standards
- **Severity**: **Medium**
- **Evidence**:
  - Root `package.json` vs `frontend/package.json` vs `backend/package.json`.
  - `frontend/package.json` defines critical runtime packages (`react`, `react-dom`, `react-router-dom`) inside `devDependencies` rather than `dependencies`.
  - Frontend packaging in `electron-builder` config sets `"asar": false`.
- **Business Impact**: Risk of missing runtime modules during fresh CI builds, exposed plain-text frontend source files on client disk, and inconsistent dependency resolution across tools.
- **Recommended Correction**: Consolidate dependencies properly. Re-enable ASAR packaging with appropriate unpacked exclusions for external binaries (`SumatraPDF`, `ffmpeg`).
- **Dependencies**: `package.json`, `electron-builder.client.yml`.
- **Testing Requirements**: Packaged installer verification on clean Windows 10/11 VMs.

---

## 4. Architectural Target State Verification

The verified target architecture requires no alteration of business contracts:
1. **Branch Local Core**: Local PostgreSQL (`localDAL.js`) is the **sole authoritative operational datastore**.
2. **Offline Immunity**: Zero operational blocking on network status. Ticket generation, calling, display screens, and receipts function 100% locally when disconnected.
3. **Outbox Synchronization**: Background publisher delivers domain events to the existing Head Office Supabase Ingestion Gateway without direct table manipulation.
