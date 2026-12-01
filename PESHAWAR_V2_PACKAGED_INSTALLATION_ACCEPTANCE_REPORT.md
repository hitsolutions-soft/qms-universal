# HitzQMS V2.0.0 — Packaged Installation Acceptance Report

**Product:** HitzQMS — IBCC Peshawar  
**Artifact under test:** `dist-installer-v2\HitzQMS-IBCC-Peshawar-Setup-v2.0.0-x64.exe`  
**Date:** 2026-11-04  
**Host used for verification:** `DESKTOP-QR9CUAT` (build/dev PC)  
**Installer rebuilt for this report?** **No** (existing V2 artifact only)

---

## Protection posture (enforced)

| Rule | Action taken |
|------|----------------|
| Do not use Branch 1 / `C:\ProgramData\HospitalQMS` as disposable test env | **Setup.exe was NOT executed on this host** (`pgdata\PG_VERSION` present) |
| Do not delete data / modify production credentials | **No ProgramData writes** for acceptance; FFmpeg temp work under `%TEMP%` only |
| Do not claim production readiness until install/upgrade gates pass | **Production readiness: NOT claimed** |

---

## Environment capability

| Capability | Result |
|------------|--------|
| Hyper-V / `Get-VM` | **NOT FOUND** |
| VirtualBox / VMware / QEMU | **NOT FOUND** |
| Windows Sandbox executable | **NOT FOUND** |
| Second physical PC for LAN matrix | **Not available to this session** |

Therefore gates that require a **clean Fresh Main Server Setup**, **Windows restart service recovery**, **second-machine Dispenser**, or **1.0.24 → 2.0.0 upgrade** are **NOT TESTED** here. Exact onsite/VM instructions are at the end of this report.

---

## 1. SHA-256 vs release manifest

| Check | Result |
|-------|--------|
| Manifest path | `dist-installer-v2\release-manifest.json` |
| Manifest SHA-256 | `A188F0E444CC8E52902FF99326EFDBF6E541939FCF79F2B19D5A4724F0E978C7` |
| On-disk SHA-256 | `A188F0E444CC8E52902FF99326EFDBF6E541939FCF79F2B19D5A4724F0E978C7` |
| Size (bytes) | **407,793,499** (matches manifest) |
| Classification | **PASS** |

---

## Verification class legend

| Class | Meaning |
|-------|---------|
| **Packaged-runtime** | Tests against `dist-installer-v2\win-unpacked` / packaged binaries without running Setup |
| **Isolated VM** | Clean Windows + running the Setup EXE |
| **Physical hardware** | Real multi-PC LAN / printers / displays |

---

## Requested gate matrix

| # | Gate | Class possible here | Status | Evidence / blocker |
|---|------|---------------------|--------|--------------------|
| 1 | SHA-256 vs manifest | Packaged-runtime | **PASS** | Hash match above |
| 2 | Install on clean Win10/11 x64 VM | Isolated VM | **NOT TESTED** | No hypervisor/Sandbox on this host; Setup blocked on production ProgramData host |
| 3 | Select Fresh Main Server | Isolated VM | **NOT TESTED** | Depends on #2 |
| 4 | PostgreSQL service install/start | Isolated VM | **NOT TESTED** | Depends on #2; packaged `pgsql\bin\postgres.exe` present only |
| 5 | Authenticated DB + `SELECT 1` | Isolated VM | **NOT TESTED** | Would require isolated cluster; must not use live ProgramData |
| 6 | Required migrations applied | Isolated VM / Packaged inventory | **PARTIALLY VERIFIED** | **36** SQL files packaged `001`…`036_registered_workstations.sql`; apply-on-install **NOT TESTED** |
| 7 | Express `/api/health` + version 2.0.0 | Packaged-runtime | **PASS** | `verify_packaged_runtime.js` BOOT-01/02; socket harness health |
| 8 | Socket.IO handshake | Packaged-runtime | **PASS** | Engine.IO polling returned `sid` on port 5027 (`scratch/v2-packaged-socket-accept.json`) |
| 9 | Automatic IP + HTTP port detection | Packaged-runtime | **PASS** (advertisement fields) | Health showed `serverIP=192.168.1.10`, `port=5027` (forced test port), `discoveryPort=41234`, `lanUrl=http://192.168.1.10:5027` |
| 10 | FFmpeg/FFprobe install + transcode | Packaged-runtime (tools payload) / Isolated VM (provision to `C:\QMS-VideoTools`) | **PARTIALLY VERIFIED** | Packaged tools: `-version` OK; generate + ffprobe metadata + remux/transcode exit 0 in `%TEMP%`. **Setup provision to `C:\QMS-VideoTools` NOT TESTED** (would alter host tools dir) |
| 11 | Installation logs + stage completion | Isolated VM | **NOT TESTED** | Orchestrator targets `%ProgramData%\HitzQMS\InstallerLogs\` after Setup |
| 12 | Windows restart service recovery | Isolated VM | **NOT TESTED** | No disposable OS |
| 13 | Second machine Dispenser install | Physical / Isolated VM | **NOT TESTED** | No second machine |
| 14 | LAN connect, registration, tickets, live queue | Physical / Isolated VM | **NOT TESTED** | Depends on #2+#13 |
| 15 | Disposable 1.0.24 → 2.0.0 upgrade | Isolated VM | **NOT TESTED** | No disposable prior install; must not upgrade live ProgramData |

---

## Packaged-runtime results (executed)

### A. `node scripts/verify_packaged_runtime.js dist-installer-v2\win-unpacked`

All checks **PASS**, including:

- Packaged version **2.0.0**
- Live boot `/api/health` → `service=HitzQMS`, `version=2.0.0`, `displayVersion=Version 2`, `environment=EXECUTABLE`
- Video-tools payload (ffmpeg/ffprobe/provision script/LICENSE)
- `qmsLanDiscovery.js` packaged + imported
- Report: `scratch/packaged_runtime_verify.json`

**Note:** This boot uses `ELECTRON_RUN_AS_NODE` on the packaged exe with isolated HTTP port **5017**. It is **not** a full NSIS Setup. Database connectivity during packaged boot may still resolve machine runtime paths if present; **no credentials were printed or modified**. A later socket harness run on port **5027** observed `db.connected=false` while Socket.IO still succeeded — treat DB auth/`SELECT 1` as **NOT TESTED** for a Fresh install.

### B. Socket.IO packaged handshake

| Field | Value |
|-------|--------|
| Result | **PASS** |
| Transport | Engine.IO polling |
| Evidence | `scratch/v2-packaged-socket-accept.json` |
| Sample | `sid` issued, upgrades include `websocket` |

### C. Packaged FFmpeg/FFprobe functional test (no `C:\QMS-VideoTools` write)

| Step | Exit | Status |
|------|------|--------|
| `ffmpeg -version` | 0 | **PASS** (`N-128293-…-20261102`) |
| `ffprobe -version` | 0 | **PASS** |
| Generate 1s test MP4 | 0 | **PASS** |
| `ffprobe` JSON metadata | 0 | **PASS** |
| Transcode remux | 0 | **PASS** |
| Temp cleanup | done | No production paths touched |

### D. Packaged migration inventory

| Item | Value |
|------|--------|
| Count | **36** |
| First | `001_initial_schema.sql` |
| Last | `036_registered_workstations.sql` |
| Applied by Fresh/Upgrade Setup | **NOT TESTED** |

### E. Packaged installer scripts (static)

| Item | Status |
|------|--------|
| Backend readiness gate + `/api/health` wait | Present in packaged `install-backend-service.ps1` |
| UDP **41234** firewall provisioning | Present |
| Timed NTFS / orchestrator in source NSIS | Present (`install-orchestrator.ps1` embedded at build) |

---

## Isolated VM / physical gates — status

| Gate group | Status |
|------------|--------|
| Fresh Main Server via Setup EXE | **NOT TESTED** |
| PostgreSQL Windows service + auth + `SELECT 1` after Setup | **NOT TESTED** |
| Migration apply during Setup | **NOT TESTED** |
| InstallerLogs stage completion | **NOT TESTED** |
| Reboot recovery | **NOT TESTED** |
| Dispenser on second PC + LAN ticket flow | **NOT TESTED** |
| 1.0.24 → 2.0.0 disposable upgrade | **NOT TESTED** |

**No failed Setup stage** was observed because Setup was intentionally **not** run on the production-bearing host.

---

## Production readiness verdict

| Question | Answer |
|----------|--------|
| Artifact integrity (SHA-256 / size) | **PASS** |
| Packaged Electron identity + health + Socket.IO (unpacked) | **PASS** |
| Packaged FFmpeg/FFprobe executable quality | **PASS** (payload) |
| Clean-VM Fresh install acceptance | **NOT TESTED** |
| Multi-PC LAN acceptance | **NOT TESTED** |
| Upgrade acceptance | **NOT TESTED** |
| **Declare production-ready?** | **NO** — pending isolated VM Fresh + upgrade + second-PC gates |

---

## Exact onsite / VM instructions (required to close NOT TESTED)

### Prerequisites

1. Provision a **disposable** Windows 10/11 x64 VM (or spare PC) with **empty** `C:\ProgramData\HospitalQMS` (or no such folder).
2. Copy only:
   - `dist-installer-v2\HitzQMS-IBCC-Peshawar-Setup-v2.0.0-x64.exe`
   - Confirm SHA-256 = `A188F0E444CC8E52902FF99326EFDBF6E541939FCF79F2B19D5A4724F0E978C7`
3. **Do not** point the VM at Branch 1 production storage.

### Fresh Main Server (VM A)

1. Run Setup as Administrator → **Fresh Main Server**.
2. Confirm progress completes (not stuck mid-bar) and note stages in:
   - `%ProgramData%\HitzQMS\InstallerLogs\`
   - `%ProgramData%\HospitalQMS\pg-install.log` / `install.log`
3. `sc query HospitalQMS-PostgreSQL` → RUNNING.
4. Authenticated `psql` / app path: `SELECT 1;` against `hospital_qms`.
5. Confirm migrations through `036_…` in DB tracking table.
6. `GET http://127.0.0.1:<port>/api/health` → `version=2.0.0`, `displayVersion=Version 2`, DB connected.
7. Socket.IO polling/websocket handshake.
8. Confirm advertised LAN IP/port; UDP 41234 listening; firewall rules present.
9. Confirm `C:\QMS-VideoTools\ffmpeg.exe` / `ffprobe.exe` + short transcode.
10. Reboot VM; confirm PostgreSQL task/service + backend recover; health OK.

### Dispenser (VM B / second PC)

1. Same Setup → **Install Workstation** → Dispenser on first launch.
2. Connect to VM A LAN IP + actual HTTP port (not `localhost`).
3. Register device; admin-approve; create ticket; observe live queue update.

### Upgrade (VM C disposable)

1. Install **1.0.24** Setup into the disposable VM; create sample data.
2. Run **2.0.0** Setup → **Upgrade Existing Main Server**.
3. Confirm data preserved; migrations applied; health `2.0.0`; no Fresh over cluster.

Record each step as PASS/FAIL with log paths. Only then update this report’s Isolated VM / Physical rows and reconsider production readiness.

---

## Related artifacts

| File | Role |
|------|------|
| `dist-installer-v2\release-manifest.json` | SHA-256 / size |
| `scratch/packaged_runtime_verify.json` | Packaged boot verify |
| `scratch/v2-packaged-socket-accept.json` | Socket.IO accept |
| `PESHAWAR_V2_FINAL_RELEASE_REPORT.md` | Build summary |
| `PESHAWAR_V2_INSTALLATION_ROOT_CAUSE_REPORT.md` | Half-install root cause |
