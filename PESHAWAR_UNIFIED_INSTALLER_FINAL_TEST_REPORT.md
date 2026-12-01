# PESHAWAR UNIFIED INSTALLER — FINAL TEST REPORT

**Date:** 2026-11-04  
**Focus:** Existing-data detection fix + safe upgrade / workstation modes  
**Status vocabulary:** PASS · FAIL · NOT TESTED · BLOCKED · PARTIALLY VERIFIED

---

## Rebuild artifact

| Field | Value |
|---|---|
| Path | `dist-installer\HitzQMS-IBCC-Peshawar-Setup-1.0.24-x64.exe` |
| SHA-256 | `AED569A3F59E5C2CA34E1EB4A6EB02090D612B77E5CB7BC07B7F75E615DEDAB3` |
| Size | 352,507,847 bytes (336.18 MB) |
| Timestamp | 2026-11-04T15:50:14.6053924+05:00 |
| Prior Setup retained | `dist-installer\HitzQMS-IBCC-Peshawar-Setup-1.0.24-x64.pre-upgrade-fix.exe` |
| Packaged backup script | `win-unpacked\resources\installer\postgresql\backup-before-upgrade.ps1` **PASS** |
| Fresh-PC abort string removed from source | **PASS** |

Build command: `npm run dist:unified` (NSIS line confirmed in builder log).

---

## Automated results (this session)

| Suite | Result |
|---|---|
| `tests/peshawarUnifiedInstaller.test.js` | **9/9 PASS** |
| `tests/peshawarUnifiedInstallerUpgradeSafety.test.js` | **8/8 PASS** (includes isolated temp backup dry-run) |
| `tests/peshawarClientManualDeploy.test.js` | **11/11 PASS** |
| `tests/peshawarClientDiscovery.test.js` | **12/12 PASS** |
| `npm run verify:packaged` | **25/25 PASS** (port 5017) |

**Total automated this session: 65 PASS, 0 FAIL.**

---

## Requirement matrix (code / package)

| # | Scenario | Result | Notes |
|---|---|---|---|
| 1 | Clean Main Server PC | **PARTIALLY VERIFIED** | Fresh mode enabled when no pgdata (static/UI logic) |
| 2 | Existing Main Server | **PARTIALLY VERIFIED** | Upgrade mode + backup + preserve; live ProgramData upgrade **NOT TESTED** |
| 3 | Clean Dispenser PC | **PARTIALLY VERIFIED** | Workstation mode; no PG start |
| 4 | Clean Counter PC | **PARTIALLY VERIFIED** | Same workstation path |
| 5 | Existing workstation config | **PARTIALLY VERIFIED** | Runtime-only → workstation/repair allowed |
| 6 | Unrelated QMS database present | **PARTIALLY VERIFIED** | Fresh/Workstation disabled; Upgrade requires explicit YES |
| 7 | Protected production ProgramData | **BLOCKED** for live test | Detection finds it; investigation did not modify it |
| 8 | Same-version reinstall | **PARTIALLY VERIFIED** | Repair/Upgrade paths; physical **NOT TESTED** |
| 9 | Earlier version upgrade | **NOT TESTED** | Physical |
| 10 | Failed upgrade / rollback | **PARTIALLY VERIFIED** | Abort preserves pgdata; restore from `upgrade-backups` documented |

| Check | Result |
|---|---|
| Workstation never starts local PostgreSQL | **PASS** (NSIS skips PG; Electron client mode) |
| Main Server upgrade retains DB (code path) | **PASS** (`install-pg.ps1` preserve) |
| Invalid upgrade/fresh/workstation stop safely | **PASS** (static) |
| Device roles unchanged by NSIS upgrade | **PASS** (NSIS does not rewrite deviceRole) |
| Simulated DB preservation ≠ physical upgrade | Acknowledged — physical **NOT TESTED** |

---

## Physical / live installer runs

| Action | Result |
|---|---|
| Run Setup against live `C:\ProgramData\HospitalQMS` | **NOT TESTED** (protection) |
| Multi-PC workstation installs | **NOT TESTED** |
| Thermal / mixed-network | **NOT TESTED** |

---

## Safety confirmation

| Rule | Honored |
|---|---|
| Do not delete ProgramData to make install succeed | Yes |
| Do not reset databases / enable Supabase | Yes |
| Do not modify Branch 1 during tests | Yes |
| Do not disable all protection checks | Yes — detection kept; modes gated |

---

## Verdict

**Package + automated contracts: PASS** for the rebuilt universal Setup with role-aware fresh/upgrade/workstation/repair.  
**Live upgrade of the existing ProgramData Main Server database: NOT TESTED** (intentionally, to protect production-like data on this host).
