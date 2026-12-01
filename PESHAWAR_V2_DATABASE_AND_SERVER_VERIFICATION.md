# HitzQMS Version 2.0.0 — Database & Server Verification

**Product:** HitzQMS — IBCC Peshawar  
**Date:** 2026-11-04  
**Artifact:** `dist-installer-v2\HitzQMS-IBCC-Peshawar-Setup-v2.0.0-x64.exe`

---

## Packaged identity

| Check | Result |
|-------|--------|
| Packaged `package.json` version | **2.0.0** — PASS |
| `displayVersion` | **Version 2** — PASS |
| Health `displayVersion` string in packaged `server.js` | **Version 2** — PASS |
| `qmsLanDiscovery.js` packaged | **PASS** |
| `install-pg.ps1` with timed NTFS ACL | **PASS** (`Invoke-IcaclsTimed`) |
| Backend readiness gate in packaged script | **PASS** (`/api/health` wait ≤90s) |

---

## Database gates (code + prior host log evidence)

| Gate | Classification | Notes |
|------|----------------|-------|
| Fresh cluster only when no `PG_VERSION` | **PASS** | NSIS + orchestrator refuse Fresh over existing pgdata |
| Never `initdb` over existing cluster | **PASS** | `install-pg.ps1` Stage 5 |
| Preserve credentials on upgrade | **PASS** | Stage 4 |
| Authenticated `SELECT 1` / role verify | **PASS** | Stage 8 (prior successful log 2026-11-04 16:20) |
| Ordered migrations | **PASS** | Stage 10; 031–036 applied on last upgrade log |
| Service `HospitalQMS-PostgreSQL` required | **PASS** | Orchestrator fails if missing after PG script |
| Timed icacls (no infinite hang) | **PASS** | New Stage 6 timeouts + skip-if-satisfied |
| Destructive reset of ProgramData | **Not performed** | Protection rule |

---

## Express / Socket.IO readiness

| Gate | Classification | Notes |
|------|----------------|-------|
| Backend scheduled task registration | **PASS** (script) | `HospitalQMS-Backend` |
| Stop prior QMS listener before health | **PASS** (script) | Avoid stale process |
| HTTP `/api/health` readiness gate | **PASS** (script) | Fail install if not healthy in 90s |
| DB connected required in health | **PASS** (script) | `db.connected` / `databaseStatus` |
| Live install of V2 Setup on clean VM | **NOT TESTED** | Requires isolated VM |
| Live Socket.IO handshake after V2 Setup | **NOT TESTED** | Onsite after install |

---

## Acceptance vs production ProgramData

This build host still holds Branch 1 / shared `C:\ProgramData\HospitalQMS`. V2 verification **did not** re-run destructive Fresh Main Server against that path. Upgrade/repair path remains the supported action when `pgdata` exists.
