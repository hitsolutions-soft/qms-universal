# QMS UNIVERSAL — ENGINEERING RISK REGISTER & THREAT MATRIX

**Document ID**: RISK-REG-2026-V1  
**Target Platform**: QMS Universal (Electron Desktop, Node Backend, PostgreSQL, Cloud Gateway)  
**Classification**: Enterprise Clinical & Operational Risk Assessment  
**Status**: Authoritative

---

## 1. Risk Evaluation Framework

Risks are evaluated across two dimensions:
- **Probability**: 1 (Rare) to 5 (Almost Certain)
- **Impact**: 1 (Negligible) to 5 (Catastrophic: Clinic stoppage, patient safety delay, major data breach)
- **Inherent Risk Score**: $\text{Score} = \text{Probability} \times \text{Impact}$
  - **Critical (20–25)**: Immediate threat to security, data integrity, or hospital queue operations.
  - **High (12–19)**: Significant architectural debt, failure risk during peak load or maintenance.
  - **Medium (6–11)**: Maintainability, performance degradation, or testing gap.
  - **Low (1–5)**: Minor styling clash or informational deviation.

---

## 2. Master Risk Register

| Risk ID | Title | Category | Prob | Imp | Score | Level | Strategy |
|---|---|---|---|---|---|---|---|
| **RSK-01** | Hardcoded JWT Secret Fallback | Security | 4 | 5 | **20** | **Critical** | Mitigate |
| **RSK-02** | Dual Divergent Cloud Synchronizers | Architecture | 4 | 4 | **16** | **High** | Mitigate |
| **RSK-03** | Concurrent Ticket Sequence Race Condition | Data Integrity | 3 | 5 | **15** | **High** | Mitigate |
| **RSK-04** | Command Injection in System Utilities | Security | 3 | 4 | **12** | **High** | Mitigate |
| **RSK-05** | Unbounded Growth of `sync_outbox` Table | Database | 4 | 3 | **12** | **High** | Mitigate |
| **RSK-06** | Hardcoded Branch Logic in Core Codebase | Architecture | 4 | 3 | **12** | **High** | Mitigate |
| **RSK-07** | Absence of Standardized Test Runner & CI | Quality / QA | 4 | 3 | **12** | **High** | Mitigate |
| **RSK-08** | Monolithic Frontend & Re-render Latency | Performance | 3 | 3 | **9** | **Medium** | Mitigate |
| **RSK-09** | Unencrypted Local Area Network Traffic | Security | 3 | 3 | **9** | **Medium** | Mitigate |
| **RSK-10** | Non-Atomic Daily Sequence Resets | Data Integrity | 2 | 4 | **8** | **Medium** | Mitigate |

---

## 3. Detailed Risk Profiles

### RSK-01: Hardcoded JWT Secret Fallback
- **Description**: `auth.js`, `middleware/auth.js`, and `tickets.js` fall back to the static string `'your-jwt-secret-key-here'` when `JWT_SECRET` is unset.
- **Clinical & Business Impact**: Complete authentication bypass on hospital LAN; malicious parties can forge admin tokens, manipulate queues, or issue fake tickets.
- **Existing Controls**: None if `.env` is unconfigured.
- **Treatment Plan**: Enforce cryptographic boot-time validation. Server generates random secret and stores it via DPAPI if missing, or fails closed.
- **Target Milestone**: Phase 02 Security Modernization.

### RSK-02: Dual Divergent Cloud Synchronizers
- **Description**: Two competing sync implementations (`headOfficeSyncPublisher.js` via Edge Functions vs `syncService.js` via direct Supabase table upserts).
- **Clinical & Business Impact**: Redundant network traffic, conflicting sync statuses, potential for schema divergence, and risk of distributing Supabase service-role keys to branches.
- **Existing Controls**: `QMS_DISABLE_CLOUD_SYNC` flag in development modes.
- **Treatment Plan**: Formally decommission `syncService.js` and direct Supabase client calls. Route 100% of cloud sync through `HeadOfficeSyncPublisher`.
- **Target Milestone**: Phase 02 Cloud Gateway Consolidation.

### RSK-03: Concurrent Ticket Sequence Race Condition
- **Description**: Sequential sequence generation relies on reading and updating `departments.current_sequence` with an in-memory process lock.
- **Clinical & Business Impact**: Two patients touching separate dispenser kiosks at the exact same second can receive identical ticket numbers, causing chaos at counter desks and physical disputes in waiting halls.
- **Existing Controls**: `ticketGenerateLock()` middleware (process-local only).
- **Treatment Plan**: Implement `SELECT ... FOR UPDATE` row-level database locking inside an explicit transaction or PostgreSQL atomic sequence.
- **Target Milestone**: Phase 02 Core Queue Hardening.

### RSK-04: Command Injection in System Utilities
- **Description**: PowerShell commands executed via string interpolation in `branchVault.js`, `setupTokenService.js`, and `urduAudioGenerator.js`.
- **Clinical & Business Impact**: Arbitrary code execution with system privileges if input arguments contain unescaped shell metacharacters.
- **Existing Controls**: Internal parameters are largely static.
- **Treatment Plan**: Convert all `exec` and `execSync` calls to `spawn` / `execFile` with explicit argument vectors.
- **Target Milestone**: Phase 02 Security Modernization.

### RSK-05: Unbounded Growth of `sync_outbox` Table
- **Description**: All operational mutations insert rows into `sync_outbox`, but delivered rows are never pruned or archived.
- **Clinical & Business Impact**: After 6–12 months of hospital operation, query degradation on index scans degrades counter calling speed.
- **Existing Controls**: None.
- **Treatment Plan**: Introduce scheduled retention worker purging delivered outbox entries older than 30 days.
- **Target Milestone**: Phase 03 Database Optimization.

### RSK-06: Hardcoded Branch Logic in Core Codebase
- **Description**: Branches (Lahore, Peshawar) are differentiated via hardcoded `if/else` checks across 20+ core files.
- **Clinical & Business Impact**: Severe regression risk when deploying to new facilities; prevents shipping a single unified universal installer.
- **Existing Controls**: Manual batch scripts.
- **Treatment Plan**: Refactor to a clean dynamic configuration model (`qms-runtime.json`) loaded at runtime.
- **Target Milestone**: Phase 03 Architecture Modernization.
