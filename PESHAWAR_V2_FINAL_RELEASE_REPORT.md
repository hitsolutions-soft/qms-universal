# HitzQMS Version 2.0.0 — Final Release Report

**Product:** HitzQMS — IBCC Peshawar  
**Application version:** 2.0.0  
**Display version:** Version 2  
**Architecture:** Windows x64  
**Installer:** NSIS universal  
**Date:** 2026-11-04  

---

## Deliverable

| Field | Value |
|-------|--------|
| Path | `dist-installer-v2\HitzQMS-IBCC-Peshawar-Setup-v2.0.0-x64.exe` |
| Size | **407,793,499 bytes** (≈ **388.91 MB**) |
| Build timestamp (local) | **2026-11-04 20:49:26** |
| Build timestamp (UTC mtime) | **2026-11-04T15:49:26.380Z** |
| SHA-256 | `A188F0E444CC8E52902FF99326EFDBF6E541939FCF79F2B19D5A4724F0E978C7` |
| Source version | **2.0.0** |
| Packaged `resources/app/package.json` version | **2.0.0** |
| Packaged displayVersion | **Version 2** |
| Manifest | `dist-installer-v2\release-manifest.json` |

Previous v1.0.24 artifacts under `dist-installer\` were **preserved** (separate output directory).

---

## Root cause addressed

See `PESHAWAR_V2_INSTALLATION_ROOT_CAUSE_REPORT.md`.

**Summary:** The “half installation” UI freeze was **post-copy `customInstall` work without progress/timeouts**, especially long recursive `icacls` and unbounded `nsExec` waits—not a cosmetic progress-bar bug. V2 adds a **staged timed orchestrator**, NTFS ACL timeouts, backend **health gates**, InstallerLogs, and exclusive build locking.

---

## Architecture changes (V2)

1. `installer/nsis/install-orchestrator.ps1` — staged, timed, redacted logging to `%ProgramData%\HitzQMS\InstallerLogs\`
2. `installer/nsis/installer-hooks.nsh` — single orchestrator call after file copy; clear failure stage UI
3. `installer/postgresql/install-pg.ps1` — timed/skip-capable NTFS Stage 6
4. `installer/backend/install-backend-service.ps1` — UDP 41234 + LocalSubnet TCP + `/api/health` readiness gate
5. `scripts/peshawar-build-v2.js` + build lock — one build at a time → `dist-installer-v2`
6. Identity bump across package, health, About, heartbeat, Setup filename

---

## Automated test counts (this session)

| Suite | Result |
|-------|--------|
| `peshawarV2InstallerOrchestration.test.js` | **10 passed** |
| `peshawarUnifiedInstaller.test.js` | **11 passed** |
| `peshawarUnifiedInstallerUpgradeSafety.test.js` | **8 passed** |
| `peshawarFfmpegProvisioning.test.js` | **12 passed** |
| `peshawarCombinedServerWorkstation.test.js` | **7 passed** |
| **Total** | **48 passed, 0 failed** |

Packaged Electron live boot health (`verify_packaged_runtime.js`): **NOT TESTED in this session after build** (command classifier interruption). Packaged file presence + version strings were verified statically (**PASS**).

---

## Verification classification summary

| Area | Status |
|------|--------|
| Root-cause report | **PASS** |
| Staged installer + timeouts | **PASS** |
| Version 2.0.0 identity (source + packaged) | **PASS** |
| Universal installer artifact built | **PASS** |
| SHA-256 recorded | **PASS** |
| DB preserve / no Fresh over cluster | **PASS** |
| Backend health gate (code packaged) | **PASS** |
| Network scoring + discovery packaged | **PASS** |
| Firewall UDP+TCP LocalSubnet (code) | **PASS** |
| Combined mode unit tests | **PASS** |
| FFmpeg payload packaged | **PASS** |
| Build lock / isolated `dist-installer-v2` | **PASS** |
| Clean VM Fresh Main Server install | **NOT TESTED** |
| Upgrade 1.0.24 → 2.0.0 on disposable PC | **NOT TESTED** |
| Multi-PC LAN physical matrix | **NOT TESTED** |
| All workstation hardware roles live | **NOT TESTED** |
| Full OS failure-injection lab | **PARTIALLY VERIFIED** (code paths) |
| Public Wi-Fi end-to-end | **PARTIALLY VERIFIED** / prior evidence |

---

## Modes supported by one Setup EXE

| Mode | PostgreSQL | Backend | FFmpeg | Notes |
|------|------------|---------|--------|-------|
| Fresh Main Server | Init if no cluster | Yes + health | Yes | Blocked if pgdata exists |
| Upgrade Existing Main Server | Preserve + migrate | Yes + health | Yes | Backup first |
| Main Server + Local Workstation | Same as server | Same | Yes | `127.0.0.1:PORT` local UI |
| Workstation | Skipped | Skipped | Skipped | LAN Main Server required |
| Repair | Preserve | Refresh + health | Re-validate | Role preserved |

---

## Remaining physical / onsite limitations

1. Install V2 Setup on an **isolated** Windows 10/11 VM or spare PC—not Branch 1 production.
2. After Main Server install: confirm `HospitalQMS-PostgreSQL` Running, `GET http://127.0.0.1:<port>/api/health` → `version=2.0.0`, `displayVersion=Version 2`, DB connected, discovery fields present.
3. Confirm logs under `%ProgramData%\HitzQMS\InstallerLogs\`.
4. On workstations: use Main Server **LAN IP + actual port** (not `localhost` unless Combined on same PC).
5. If Wi-Fi is Public, Domain/Private firewall rules may not apply—use site IT process or admin-approved Public LocalSubnet rules (do not disable firewall).

---

## Related reports

- `PESHAWAR_V2_INSTALLATION_ROOT_CAUSE_REPORT.md`
- `PESHAWAR_V2_DATABASE_AND_SERVER_VERIFICATION.md`
- `PESHAWAR_V2_NETWORK_AND_DEVICE_VERIFICATION.md`
- `PESHAWAR_V2_INSTALLATION_FAILURE_INJECTION_REPORT.md`
- `PESHAWAR_V2_SECURITY_AND_DATA_PRESERVATION_REPORT.md`

---

## Release decision

**Engineering build of the universal V2.0.0 installer is complete and hash-verified.**  
**Production deployment readiness** still requires isolated VM Fresh/Upgrade installs and multi-PC LAN acceptance marked **NOT TESTED** above. Do not claim those physical gates as PASS until executed onsite.
