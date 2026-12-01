# HitzQMS Version 2.0.0 — Installation Failure Injection Report

**Date:** 2026-11-04  
**Scope:** Static + orchestrator timeout design. Full OS failure injection on disposable VMs is listed where not executed.

---

## Controls added for failure handling

| Control | Implementation | Status |
|---------|----------------|--------|
| Stage markers | `%ProgramData%\HitzQMS\InstallerLogs\current-stage.txt` (+ legacy last-install-stage) | **PASS** |
| Per-stage process timeouts | `Invoke-ExternalTimed` in orchestrator (PG ≤1200s, backend ≤420s, video ≤180s, backup ≤300s) | **PASS** |
| Timed `icacls` | `Invoke-IcaclsTimed` (root/recursive caps) | **PASS** |
| Stop on failed stage | Orchestrator `Fail-Stage` → NSIS MessageBox + open logs | **PASS** |
| Never delete DB on failure | Explicit in orchestrator / NSIS messages | **PASS** |
| Backend health false-success removed | `/api/health` gate throws → non-zero exit | **PASS** |
| Build concurrency | Exclusive `scratch/peshawar-build.lock` via `peshawar-build-v2.js` | **PASS** |

---

## Injection matrix

| Injected failure | Expected behavior | Classification |
|------------------|-------------------|----------------|
| Insufficient disk (&lt;2 GB) | Stage 1 fail exit 11 | **PASS** (code path) — live inject **NOT TESTED** |
| Fresh over existing pgdata | Abort; data preserved | **PASS** (NSIS + orchestrator) |
| Workstation on pgdata host | Abort; data preserved | **PASS** |
| Missing `install-pg.ps1` | Stage fail exit 15 | **PASS** (code path) |
| PostgreSQL readiness timeout | Stage 8 fail (install-pg) / orchestrator timeout | **PASS** (code) — live **NOT TESTED** |
| Occupied HTTP port (non-QMS) | Port scan / conflict messaging in backend script | **PARTIALLY VERIFIED** |
| DB auth missing on existing cluster | Stage 4 fatal; no initdb | **PASS** (code) |
| Backend never healthy | Install fails after 90s | **PASS** (code) — live **NOT TESTED** |
| Video tools missing | Non-fatal warn; DB preserved | **PASS** (orchestrator) |
| Foreign `qms-runtime.json` for combined | Exit 32; data preserved | **PASS** (combined tests) |
| Locked `dist-installer-v2` during build | Build aborts without killing processes | **PASS** (code) |
| Interrupted mid-install | Stage file records last stage; DB not deleted by Setup | **PASS** (design) — live **NOT TESTED** |
| Missing admin on server install | Stage 1 fail | **PASS** (code) |

---

## Data preservation under failure

Confirmed by design and static tests: failure paths open diagnostic logs and **do not** `Remove-Item` pgdata, credentials, media, or backups.
