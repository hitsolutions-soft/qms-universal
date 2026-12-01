# PESHAWAR Workstation Repair BAT Report

**Product:** HitzQMS IBCC Peshawar  
**Version:** 1.0.24  
**Date:** 2026-11-04  

---

## Deliverables

| Location | Files |
|----------|--------|
| Project | `scripts/client-tools/HitzQMS_Workstation_Repair.bat` |
| | `scripts/client-tools/HitzQMS_Workstation_Repair.ps1` |
| | `scripts/client-tools/release-manifest.example.json` |
| | `scripts/client-tools/release-manifest.json` (SHA-256 of current Setup) |
| Release copy | `dist-installer/HitzQMS_Workstation_Repair.bat` |
| | `dist-installer/HitzQMS_Workstation_Repair.ps1` |
| | `dist-installer/release-manifest.json` |

---

## Purpose

Safe **client-side** diagnostics and limited configuration repair for workstation roles:

- `dispenser`, `counter`, `reception`, `waiting`, `department`

(Uses **actual** repository role IDs — not `waiting_display` / `department_display`.)

This is **not** a Main Server admin tool. If `installationMode=server` is detected, client-only repairs are refused.

---

## Usage

1. Copy `HitzQMS_Workstation_Repair.bat` **and** `HitzQMS_Workstation_Repair.ps1` to the technician USB/share (same folder). Optionally include `release-manifest.json` beside them for installer hash checks.
2. On the workstation, double-click the BAT (or run from an elevated/non-elevated cmd).
3. Normal diagnostics do **not** require Administrator.
4. Option 10 (universal installer) may prompt UAC when launching the Setup EXE.

### Menu

```
HITZQMS WORKSTATION MAINTENANCE
1. Automatically Detect HitzQMS Installation
2. Check Installation and Version
3. Check Main Server Connection
4. Check HTTP API and Database Health
5. Check Socket.IO Connectivity
6. Check Video Processing Availability on Main Server
7. Repair Client Server Configuration
8. Repair Workstation Application Configuration
9. Launch HitzQMS
10. Install/Upgrade Using a Local Universal Installer
11. Generate Diagnostic Report
12. Exit
```

CLI passthrough example:

```bat
HitzQMS_Workstation_Repair.bat Detect
```

---

## Detection (no full-disk scan)

Uses:

1. Uninstall registry (HKLM/HKCU) — AppId `com.hospital.queuemanagement`, GUID `49d533d3-ae00-5dfe-befb-40bd93b6479b`, DisplayName matches  
2. `InstallLocation` + `Hospital-QMS.exe`  
3. `%APPDATA%\HitzQMS\qms-config.json`  
4. Read-only `C:\ProgramData\HospitalQMS\installation-mode.txt` / `qms-runtime.json`  
5. Start Menu / Desktop `HitzQMS.lnk`  
6. Running `Hospital-QMS` process  

Multiple installs → technician must select. Never silently modifies an unrelated install.

---

## Diagnostics detail

| Check | Implementation |
|-------|----------------|
| TCP / DNS | From configured `serverUrl` / host / port (no hardcoded 5000/5100) |
| HTTP | `GET /api/health` |
| Database (via API) | `GET /api/health/database` — separate from TCP success |
| Socket.IO | `GET {base}/socket.io/?EIO=4&transport=polling` |
| Video tools | Admin login `POST /api/auth/login` → `accessToken` → `GET /api/media/tools-status` |

Video tools are **never** installed on the workstation. Missing tools → instruct Main Server Repair/Upgrade with the universal installer.

---

## Safe repairs

- Backup `%APPDATA%\HitzQMS\qms-config.json` before write  
- Fix localhost / invalid Main Server URL only after `/api/health` validates  
- Preserve `deviceId`, `deviceRole`, `installationMode`, tokens (never printed), printer and unrelated fields  
- Refuse ambiguous changes  

### Hard prohibitions

- No PostgreSQL/pgdata delete or reset  
- No ProgramData media/backup wipe  
- No Main Server stop/reconfigure  
- No firewall disable  
- No Supabase enable  
- No silent device-role changes  

---

## Installer upgrade (option 10)

1. Finds `HitzQMS-IBCC-Peshawar-Setup-*-x64.exe` beside the BAT / under `dist-installer`  
2. Verifies SHA-256 against `release-manifest.json` or a technician-supplied hash  
3. Asks for explicit confirmation  
4. Launches the universal installer (UAC) — does **not** file-copy replace the EXE  

---

## Diagnostic reports

Written to:

`%LOCALAPPDATA%\HitzQMS\Diagnostics\`

Redacts passwords, tokens, DB credentials, encryption keys.

---

## Tests

Static coverage in `tests/peshawarFfmpegProvisioning.test.js` and `tests/peshawarUnifiedInstaller.test.js` (menu strings, API paths, GUID, safety language, no pgdata deletion).

Live network scenarios should be exercised on a lab workstation against a non-production Main Server.
