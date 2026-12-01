# QMS UNIVERSAL — ENGINEERING MODERNIZATION ROADMAP

**Document ID**: ROADMAP-MOD-2026-V1  
**Target Platform**: QMS Universal (Electron Desktop, Node.js Backend, Local PostgreSQL, Cloud Gateway)  
**Execution Governance**: Strict Specification-Driven Development (Spec Kit)  
**Status**: Authoritative

---

## 1. Modernization Principles & Strict Preservation Rules

All future modernization phases must adhere to these non-negotiable engineering constraints:
1. **Zero Disruption to Clinic Operations**: Preserve all existing ticket lifecycle transitions (`waiting` -> `called` -> `serving` -> `completed` / `skipped` / `held` / `transferred`).
2. **Local-First Sanctity**: The local PostgreSQL database is the sole authoritative source of truth for branch queue operations. Network failure must never degrade local ticket issuance, calling, or printing.
3. **Preserve Cloud Ingestion Contract**: Do not alter the Supabase ingestion gateway endpoint or create a secondary cloud synchronization architecture. All cloud events conform to `branchEventMapper.js`.
4. **Zero Unapproved Schema Overhauls**: Schema migrations must be additive and backward-compatible. Existing database records and branch configurations must be preserved.
5. **No Blind Rewrites**: Incremental refactoring guided by GitHub Spec Kit specifications, acceptance criteria, and comprehensive verification tests.

---

## 2. Phased Modernization Schedule

```
+---------------------------------------------------------------------------------------+
|  PHASE 01: Architecture Audit & Baseline Establishment (CURRENT - COMPLETED)         |
|  - Git baseline initialized, sensitive files excluded, complete architecture audits.  |
+---------------------------------------------------------------------------------------+
                                           │
                                           ▼
+---------------------------------------------------------------------------------------+
|  PHASE 02: Critical Security, Concurrency & Gateway Consolidation                    |
|  - Eliminate JWT hardcoded secret fallbacks.                                         |
|  - Parameterize all PowerShell child_process calls.                                  |
|  - Enforce atomic database row locks on ticket issuance.                             |
|  - Decommission legacy syncService.js; standardize on HeadOfficeSyncPublisher.       |
+---------------------------------------------------------------------------------------+
                                           │
                                           ▼
+---------------------------------------------------------------------------------------+
|  PHASE 03: Architecture Decoupling & Unified Branch Runtime                           |
|  - Abstract branch identity (eliminate hardcoded Lahore/Peshawar switches).           |
|  - Decompose server.js and main.js into focused modular controllers.                 |
|  - Implement automated retention pruning for sync_outbox table.                       |
+---------------------------------------------------------------------------------------+
                                           │
                                           ▼
+---------------------------------------------------------------------------------------+
|  PHASE 04: Standardized Test Automation & Reliability Harness                         |
|  - Unify 50 Node test suites under standardized test runner (npm test).              |
|  - Implement native Playwright Electron desktop E2E test suites.                      |
|  - Add database fault-injection and multi-day offline outbox drainage recovery tests. |
+---------------------------------------------------------------------------------------+
                                           │
                                           ▼
+---------------------------------------------------------------------------------------+
|  PHASE 05: Frontend Optimization & Component Decomposition                            |
|  - Decompose CounterControl.js (1,840 lines) and SystemSettings.js into sub-views.    |
|  - Introduce selector-based state management (Zustand) to eliminate render lags.     |
|  - Establish shared TypeScript interfaces for queue events and API contracts.         |
+---------------------------------------------------------------------------------------+
                                           │
                                           ▼
+---------------------------------------------------------------------------------------+
|  PHASE 06: Packaging, Installer Reliability & Production Release                      |
|  - Build unified Windows NSIS installer with robust embedded PostgreSQL service.     |
|  - Enforce automated pre-upgrade backup and rollback safety verification.             |
+---------------------------------------------------------------------------------------+
```

---

## 3. Detailed Phase Breakdown & File Mapping

### Phase 02: Critical Security, Concurrency & Gateway Consolidation
- **Objective**: Eliminate immediate security vulnerabilities and standardize cloud synchronization.
- **Milestones**:
  - `M2.1: JWT Cryptographic Boot Guard`: Generate random 256-bit secrets on first boot; fail closed if `JWT_SECRET` is static default.
  - `M2.2: Shell Command Parameterization`: Replace `exec` string interpolation with `execFile` argument vectors in system services.
  - `M2.3: Atomic Ticket Sequencing`: Implement `SELECT ... FOR UPDATE` inside explicit database transactions for department sequence generation.
  - `M2.4: Cloud Synchronizer Decommissioning`: Retire direct Supabase table upserts (`syncService.js`, `supabaseManager.js`); unify exclusively on `HeadOfficeSyncPublisher`.
- **Target Files & Modules**:
  - `backend/routes/auth.js`
  - `backend/middleware/auth.js`
  - `backend/routes/tickets.js`
  - `backend/config/localDAL.js`
  - `backend/services/branchVault.js`
  - `backend/services/setupTokenService.js`
  - `backend/services/urduAudioGenerator.js`
  - `backend/services/syncService.js` (Decommission)
  - `backend/services/headOfficeSyncPublisher.js`

### Phase 03: Architecture Decoupling & Unified Branch Runtime
- **Objective**: Transform branch-specific code forks into a single Universal application engine.
- **Milestones**:
  - `M3.1: Dynamic Branch Configuration Provider`: Replace `isLahoreProduct()`, `isLahoreDev()`, and `isPeshawarDev()` with clean `qms-runtime.json` capability flags.
  - `M3.2: Electron Main Process Modularization`: Split `main.js` into `WindowManager`, `IpcSupervisor`, `PowerGuard`, and `PrinterBridge`.
  - `M3.3: Express Server Modularization`: Split `server.js` into clean route/middleware/socket bootstrapping pipelines.
  - `M3.4: Outbox Table Retention Pruner`: Automated background worker purging delivered outbox entries older than 30 days.
- **Target Files & Modules**:
  - `main.js`
  - `backend/server.js`
  - `backend/config/qmsRuntimePaths.js`
  - `backend/config/databasePort.js`
  - `backend/config/localPgPool.js`
  - `backend/db/migrations/` (New migration 044 for retention indices)

### Phase 04: Standardized Test Automation & Reliability Harness
- **Objective**: Establish regression-proof automated testing and chaos verification.
- **Milestones**:
  - `M4.1: Unified Test Suite Runner`: Configure standard test runner (`jest` or `@playwright/test`) executing all 50 test suites in parallel with a single command.
  - `M4.2: Playwright Electron Desktop UI Automation`: End-to-end tests driving the native Electron window, asserting DOM state, and verifying print triggers without scratch files.
  - `M4.3: Fault-Injection & Recovery Verification`: Simulate sudden PostgreSQL service termination, network drops, and multi-day offline queue operations.
- **Target Files & Modules**:
  - Root `package.json`
  - `tests/` (all 50 test suites converted to standard assertion runner)
  - `tests/e2e/playwright-electron/` (New native desktop test suites)

### Phase 05: Frontend Optimization & Component Decomposition
- **Objective**: Eliminate operator workstation render latency and establish clean component architecture.
- **Milestones**:
  - `M5.1: Operator Desk Decomposition`: Break down `CounterControl.js` (1,840 lines) into focused atomic components (`QueueList`, `ActionToolbar`, `RecallModal`).
  - `M5.2: State Management with Selector Subscriptions`: Adopt Zustand for queue state, ensuring high-frequency socket chimes re-render only active ticket badges.
  - `M5.3: Type Safety Contracts`: Define shared TypeScript / JSDoc interfaces for all API payloads and WebSocket messages.
- **Target Files & Modules**:
  - `frontend/src/components/CounterControl.js`
  - `frontend/src/components/SystemSettings.js`
  - `frontend/src/components/TicketRegister.js`
  - `frontend/src/context/` or `frontend/src/stores/`
  - `frontend/src/types/`

### Phase 06: Packaging, Installer Reliability & Production Release
- **Objective**: Deliver a rock-solid Windows installer for hospital branch deployment.
- **Milestones**:
  - `M6.1: Unified Multi-Branch NSIS Installer`: Single installer detecting or configuring branch identity, embedding PostgreSQL, and setting up Windows services.
  - `M6.2: Pre-Upgrade Safety & Rollback Verification`: Automated backup of database and credentials before installer files are replaced, with instant rollback on installation failure.
- **Target Files & Modules**:
  - `installer/nsis/`
  - `installer/postgresql/install-pg.ps1`
  - `installer/postgresql/backup-before-upgrade.ps1`
  - `electron-builder.client.yml`
  - `package.json`
