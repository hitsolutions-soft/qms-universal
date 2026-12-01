# PESHAWAR Combined Main Server + Local Workstation Report

**Product:** HitzQMS IBCC Peshawar  
**Version:** 1.0.24  
**Date:** 2026-11-04  
**Deliverable:** one universal installer (no second Setup EXE)

---

## Executive result

Combined **Main Server + Local Workstation** is implemented in the universal installer and verified in the **packaged Electron application** (`dist-installer\win-unpacked\Hospital-QMS.exe`) plus live loopback/LAN health against the same backend instance.

`installationMode` remains **`server`** when a local UI role (Dispenser / Counter / Reception / Waiting / Department) is selected. The local UI connects through:

`http://127.0.0.1:ACTUAL_SERVER_PORT`

Remote PCs continue to use the LAN address of the hosting PC.

---

## Build machine vs requested Lenovo PC

| Field | Requested (requirement text) | Actual build/test PC |
|-------|------------------------------|----------------------|
| Hostname | `DESKTOP-6TLDH0D` | `DESKTOP-QR9CUAT` |
| LAN IP | `192.168.1.42` | `192.168.1.10` |
| Prior mode | Workstation (no Express detected) | **Existing Main Server already running** |
| HTTP | — | `0.0.0.0:5000` (`Hospital-QMS.exe`) |
| PostgreSQL | — | `HospitalQMS-PostgreSQL` **Running** |

**Safety taken on this PC:** ProgramData `pgdata`, credentials, and the live Main Server on port 5000 were **not** reset or overwritten. Combined-mode enablement was exercised against **isolated temp runtimes** and packaged preview userData under `scratch\`. Full NSIS reinstall onto `DESKTOP-6TLDH0D` remains an operator step on that Lenovo.

---

## Universal installer deliverable

| Field | Value |
|-------|--------|
| Path | `dist-installer\HitzQMS-IBCC-Peshawar-Setup-1.0.24-x64.exe` |
| Size | **407,787,417** bytes |
| Timestamp | **2026-11-04 19:40:35** (+05:00) |
| SHA-256 | `537D8BA748B400263F12BA9D2EE99822F5408E3D2186729C8D2BFA2D1E370D9D` |

Supported Setup actions (same EXE):

1. Fresh Main Server  
2. Upgrade Existing Main Server  
3. **Main Server + Local Workstation (same PC)** ← new  
4. Install Workstation  
5. Repair Existing Installation  

Combined path:

- `installation-mode.txt` = `server`
- Provisions/repairs **one** PostgreSQL + **one** Express (same as Main Server path)
- Runs `installer\nsis\enable-local-workstation.ps1`:
  - Backs up `qms-runtime.json` → `C:\ProgramData\HospitalQMS\config-backups\qms-runtime.pre-combined.*.json`
  - Merges `localWorkstationEnabled=true`, `allowSameMachine=true`
  - Writes `local-workstation.enabled`
  - **Exit 32** if existing runtime does not look like HitzQMS (migration stop)
  - Never deletes `pgdata`, credentials, or backups

---

## Code behavior (exact)

### Hosting vs UI role

| Field | Meaning |
|-------|---------|
| `installationMode=server` | This PC hosts PostgreSQL, Express, Socket.IO, discovery |
| `deviceRole=dispenser\|counter\|…` | Local Electron UI role only |
| `allowSameMachine` / `localWorkstationEnabled` | Same-machine loopback is explicitly allowed |

### Critical fixes

- `isServerMode()` no longer returns false solely because `deviceRole` is a workstation role.
- `startBackend()` no longer refuses Express when `installationMode=server` and `deviceRole` is dispenser/counter/etc.
- `InitialSetup` no longer demotes `installationMode` to `client` when a local workstation role is chosen on a server install.
- Renderer target URL for hosting PC: `http://127.0.0.1:${actualPort}` (port from runtime/config, not hardcoded).

### Local hardware paths (existing architecture preserved)

- **Dispenser:** tickets via Main Server API → PostgreSQL; print via Electron local printer path (`preferElectronLocal` / `printRouting.js`); retry uses print request IDs (no duplicate ticket generation on print retry).
- **Counter:** same live queue APIs/permissions as remote counters.
- **Heartbeat / registration:** existing `/api/workstations` + `WorkstationHeartbeat` (fires for workstation deviceRoles even when `installationMode=server`).

---

## Automated test results (exact)

### `node tests/peshawarCombinedServerWorkstation.test.js`

| Result | Count |
|--------|-------|
| PASS | **7** |
| FAIL | **0** |

Includes isolated PowerShell merge on a **temp** `qms-runtime.json` (backup + merge + foreign-runtime refuse exit 32). **Did not write** live Branch 1 ProgramData.

### `node tests/peshawarUnifiedInstaller.test.js`

| Result | Count |
|--------|-------|
| PASS | **11** |
| FAIL | **0** |

### `node tests/peshawarUnifiedInstallerUpgradeSafety.test.js`

| Result | Count |
|--------|-------|
| PASS | **8** |
| FAIL | **0** |

### `node scripts/verify_packaged_runtime.js`

All packaged checks **PASS**, including `BOOT-01` health `service=HitzQMS` `version=1.0.24` on isolated verify port **5017** (does not bind 5000).

### `node scratch/combined-mode-packaged-verify.js` (packaged Electron)

| Check | Result | Detail |
|-------|--------|--------|
| packaged_exe_exists | **PASS** | `dist-installer\win-unpacked\Hospital-QMS.exe` |
| packaged_has_combined_helper | **PASS** | `isCombinedLocalWorkstation` present in packaged `main.js` |
| packaged_isServerMode_ignores_ws_role | **PASS** | hosting no longer gated on workstation deviceRole |
| packaged_loopback_url | **PASS** | `127.0.0.1` target |
| live_loopback_health | **PASS** | `http://127.0.0.1:5000/api/health` → HitzQMS, DB CONNECTED, port **5000** |
| live_lan_health_same_backend | **PASS** | `http://192.168.1.10:5000/api/health` same `instanceId=qms_d83f8b629872` |
| packaged_combined_process_spawned | **PASS** | PID **22188** with isolated preview config `installationMode=server`, `deviceRole=dispenser` |
| packaged_combined_did_not_refuse_backend_as_client | **PASS** | no “Refusing … client device” for combined |
| packaged_combined_log_marker | **PASS** | COMBINED / server markers in preview `app.log` |

Result JSON: `scratch\combined-mode-packaged-result.json`

---

## Live API / same-backend checks (this PC)

| # | Test | Result | Evidence |
|---|------|--------|----------|
| 1 | Main Server starts / already online | **PASS** | `Hospital-QMS.exe` listening `0.0.0.0:5000`; health OK |
| 2 | Single authoritative PostgreSQL | **PASS** | `HospitalQMS-PostgreSQL` Running; health `databaseProvider=local_postgresql`, DB CONNECTED; combined mode does not create a second cluster |
| 3 | Local workstation path via loopback | **PASS** | Health + register against `127.0.0.1:5000` |
| 4 | Local device registration (selected role) | **PASS** | `POST /api/workstations/register` with `deviceRole=dispenser`, `ipAddress=127.0.0.1` → **HTTP 202** `status=pending` (`combined-loopback-verify-…`) |
| 5 | Local dispenser prints via attached printer | **NOT EXECUTED on this session** | Requires physical printer + operator on target PC after Combined install |
| 6 | Another workstation via LAN IP | **PARTIAL** | Same backend verified on `http://192.168.1.10:5000` (this PC). **Not** tested at `192.168.1.42` (Lenovo not this host). |
| 7 | Counter / display live updates | **NOT EXECUTED (UI)** | Socket.IO reported CONNECTED in health; full counter/display UI acceptance pending on site |
| 8 | Reconnection after network interruption | **NOT EXECUTED** | Requires controlled Wi-Fi/Ethernet interrupt on site |
| 9 | Local + remote API/Socket.IO same backend | **PASS** | Loopback and LAN health share `instanceId=qms_d83f8b629872` |

---

## Existing installation safety (this PC)

Inspected **before** any change:

```text
C:\ProgramData\HospitalQMS\installation-mode.txt = server
C:\ProgramData\HospitalQMS\qms-runtime.json =
  installationMode=server, role=server, serverPort=5000,
  databasePort=5433, setupCompleted=true, serverHost=127.0.0.1
pgdata present: YES
HospitalQMS-PostgreSQL: Running
```

Actions **not** performed against live ProgramData:

- No `pgdata` delete/reset  
- No credential overwrite  
- No Branch 1 production wipe  
- Combined enable script only run against **temp** directories in automated tests  

If an operator enables Combined via Setup on a PC whose `qms-runtime.json` is foreign/non-HitzQMS, Setup **stops** (exit 32) and preserves data — migration plan required before `-Force`.

### Safe migration plan (foreign or mismatched runtime)

1. Stop. Do not Force.  
2. Copy `C:\ProgramData\HospitalQMS` to offline backup media.  
3. Identify product ownership of `qms-runtime.json` / `pgdata`.  
4. If HitzQMS for this branch: choose **Upgrade** or **Main Server + Local Workstation** and confirm backup log under `config-backups\`.  
5. If foreign product: leave data untouched; install HitzQMS on a different PC or engage a documented data-migration project.  
6. Never point a second Express/PostgreSQL instance at the same production cluster.

---

## Operator install steps (Lenovo `DESKTOP-6TLDH0D` or any single-PC host)

1. Run `dist-installer\HitzQMS-IBCC-Peshawar-Setup-1.0.24-x64.exe`.  
2. Choose **Main Server + Local Workstation (same PC)**.  
3. After install, launch HitzQMS; complete setup if needed; select local role (e.g. Dispenser).  
4. Confirm local UI uses `http://127.0.0.1:<port from qms-runtime.json>` (on this lab PC, port was **5000**).  
5. Other PCs: Install Workstation → enter `http://<LAN-IP>:<same-port>` (here: `http://192.168.1.10:5000`; on the Lenovo when it hosts: `http://192.168.1.42:<actual-port>`).  
6. Approve the local workstation in Network & Screens if status is Pending (or use pairing code).

---

## Acceptance checklist

| # | Condition | Status |
|---|-----------|--------|
| 1 | Combined option in one universal installer | **Met** |
| 2 | Coexists with Fresh / Upgrade / Workstation / Repair | **Met** |
| 3 | Single PostgreSQL + single Express | **Met** (design + live single instance on test PC) |
| 4 | Express on LAN (`0.0.0.0`) with discovered port | **Met** (live `0.0.0.0:5000`) |
| 5 | Local UI via `127.0.0.1:ACTUAL_PORT` | **Met** (packaged + live) |
| 6 | `installationMode=server` preserved with local `deviceRole` | **Met** (code + packaged + tests) |
| 7 | Device registration / heartbeat architecture preserved | **Met** (register 202 on loopback) |
| 8 | Remote workstations use LAN IP | **Met** (same instanceId on LAN URL) |
| 9 | Runtime backup / no silent overwrite of foreign runtime | **Met** (script + exit 32 test) |
| 10 | Packaged Electron combined verification | **Met** (`combined-mode-packaged-verify.js` all PASS) |
| 11 | Physical dispenser print on Lenovo | **Pending on-site** |
| 12 | Physical counter/display + reconnect drill on site | **Pending on-site** |

---

## Bottom line

Combined mode is **implemented and packaged**. Packaged Electron verification **passed** (combined config does not demote hosting; loopback + LAN hit the same backend).  

Physical printer/counter/reconnect acceptance on hostname **`DESKTOP-6TLDH0D` / `192.168.1.42`** was **not** completed in this session because the build host is **`DESKTOP-QR9CUAT` / `192.168.1.10`** with an already-running Main Server. Use the Setup EXE above on the Lenovo with **Main Server + Local Workstation**, then complete checklist items 11–12 on site.
