# QMS UNIVERSAL — TEST COVERAGE & RELIABILITY AUDIT

**Document ID**: AUDIT-TEST-2026-V1  
**Target Test Suite**: `tests/` Directory (50 specialized Node.js test suites)  
**Classification**: Test Architecture, Quality Assurance & Reliability Review  
**Status**: Authoritative

---

## 1. Test Harness Architecture Overview

The repository contains **50 specialized Node.js test scripts** in [tests/](file:///C:/Users/bader/Desktop/HITZQMS_Universal%20Version/tests). These tests were developed during branch isolation engineering (Peshawar Branch 2 and Lahore Branch 3) to validate specific regression boundaries.

### Existing Test Categories
1. **Branch Isolation & Environment Safeguards** (12 suites):
   - `lahoreDevIsolation.test.js`, `peshawarDevIsolation.test.js`, `lahorePgPortSelection.test.ps1`.
   - Ensures local dev runs never overwrite system ProgramData or collide on PostgreSQL port 5433.
2. **Local Network & IPC Authentication** (10 suites):
   - `peshawarClientDiscovery.test.js`, `peshawarClientIpcAuth.test.js`, `peshawarLanConnectivity.test.js`.
   - Validates UDP discovery protocol and sender origin verification for Electron IPC.
3. **Cloud Synchronization & Edge Gateway Contracts** (8 suites):
   - `lahoreCloudValidate.test.js`, `lahoreSupabaseDestination.test.js`, `peshawarCloudSyncPayloadRedaction.test.js`.
   - Tests event envelope construction, PII redaction, and mock gateway responses.
4. **Installer, Upgrade Safety & Packaging** (8 suites):
   - `peshawarUnifiedInstaller.test.js`, `peshawarUnifiedInstallerUpgradeSafety.test.js`, `peshawarV2InstallerOrchestration.test.js`.
5. **Hardware & Media Services** (12 suites):
   - `printLatencyOptimizations.test.js`, `test_large_video_upload_and_stream.js`, `test_transfer_concurrency_real_pg.js`, `peshawarFfmpegProvisioning.test.js`.

---

## 2. Test Coverage Audit Findings

### FINDING TEST-01: Absence of a Standardized Test Framework & Unified CI Runner
- **Severity**: **High**
- **Evidence**:
  - The 50 test files in `tests/` are written as standalone executable Node scripts invoking `node tests/<filename>.js`.
  - There is no unified test runner (e.g., Jest, Vitest, or Mocha) configured in root `package.json`.
  - Tests use ad-hoc `console.log` / `process.exit(1)` assertions rather than structured assertion libraries with coverage reporting.
- **Business Impact**: Running all 50 tests requires executing dozens of individual shell commands. Without a unified test runner, regression tests cannot be run automatically in continuous integration (CI) or pre-commit hooks, leading to silent breakage of unmonitored features.
- **Recommended Correction**: Introduce `@playwright/test` or `jest` as the standard test runner. Wrap existing verification scripts into structured test suites with TAP/JUnit reporters and unified `npm test`.
- **Dependencies**: Root `package.json`.
- **Testing Requirements**: Execute complete test suite via a single `npm test` command with consolidated pass/fail exit code.

### FINDING TEST-02: Lack of Native Electron Desktop UI Automation
- **Severity**: **High**
- **Evidence**:
  - `tests/test_electron_runtime_window.js` launches an Electron instance and relies on `mainWindow.webContents.executeJavaScript` writing results to a temporary JSON scratch file (`scratch/qms009_real_electron_results.json`).
  - `tests/test_browser_kiosk_and_counter_switching.js` tests React components in a mocked browser context rather than within the native Electron window.
- **Business Impact**: UI regressions specific to Electron (e.g., native window zoom, multi-screen positioning, kiosk escape keys, modal freeze, or contextBridge deserialization) can slip into production releases undetected.
- **Recommended Correction**: Implement Playwright Electron automated testing (`const { _electron: electron } = require('playwright')`). Launch the packaged Electron runtime, interact directly with DOM elements across multiple windows, and assert state without ad-hoc scratch files.
- **Dependencies**: `playwright`, `main.js`.
- **Testing Requirements**: Automated end-to-end test verifying dispenser ticket button click -> receipt print event -> counter queue update across two simultaneous Electron windows.

### FINDING TEST-03: Zero Chaos and Fault-Injection Testing for Local PostgreSQL Disconnections
- **Severity**: **Medium**
- **Evidence**:
  - While `backend/config/localPgPool.js` implements auto-reconnect with exponential backoff, none of the 50 test suites simulate sudden database crashes, port unbinding, or disk full conditions during an in-flight ticket transaction.
- **Business Impact**: Unverified behavior during sudden Windows service restarts or hospital power fluctuations; potential for unhandled promise rejections or hung Express HTTP connections.
- **Recommended Correction**: Author dedicated database fault-injection tests using a local proxy or containerized PostgreSQL to verify that `localDAL` cleanly rejects requests with HTTP 503 and resumes instantaneously upon reconnection without process death.
- **Dependencies**: `tests/`, `backend/config/localPgPool.js`.
- **Testing Requirements**: Run 50 concurrent ticket generation requests while restarting PostgreSQL service; verify zero corrupted records and complete service recovery.

### FINDING TEST-04: Missing Automated End-to-End Test for Offline Outbox Drainage and Cloud Reconnection
- **Severity**: **Medium**
- **Evidence**:
  - `tests/lahoreSyncReliability.test.js` tests unit logic for outbox queries, but does NOT perform an integrated multi-minute test where:
    1. Cloud gateway is made unreachable.
    2. 100 tickets are issued, called, and completed locally.
    3. Network is restored.
    4. Outbox flushes with exact event ordering, zero data loss, and zero duplicates.
- **Business Impact**: Lack of empirical evidence proving that branch operations survive extended multi-day internet outages without outbox blockage.
- **Recommended Correction**: Create an integrated offline-drainage test suite spinning up local backend, issuing tickets offline, launching a mock HTTPS gateway, and verifying complete monotonic delivery.
- **Dependencies**: `tests/headOfficeMockService.js`, `backend/services/headOfficeSyncPublisher.js`.
- **Testing Requirements**: Execute automated offline outbox drainage test; verify 100% event reconciliation.

---

## 3. Reliability Assessment Matrix

| Operational Capability | Current Test Coverage | Empirical Readiness |
|---|---|---|
| Ticket Issuance & Counter Calling | Moderate (Unit & Integration) | Verified Local Operation |
| Bilingual Urdu/English Voice Audio | High (Latency & Concatenation Suites) | Verified Local Operation |
| Thermal Receipt Printing Spooler | Moderate (Print job tracker & PDF render) | Verified Windows Spooler |
| Video Ads / Waiting Area Display | High (Streaming, Seeking & Upload Suites) | Verified Local Operation |
| Multi-Workstation LAN Discovery | High (UDP Broadcast & Port Probe Suites) | Verified Local LAN |
| Cloud Outbox Publisher | Moderate (Payload Redaction & Envelopes) | Gaps in Multi-Day Outage Recovery |
| Native Electron UI Workflows | Low (Ad-hoc scratch script verification) | Needs Playwright Electron Automation |
