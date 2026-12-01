# PESHAWAR Universal Installer Final Report

**Product:** HitzQMS IBCC Peshawar  
**Version:** 1.0.24  
**Date:** 2026-11-04  

---

## Deliverable (single universal installer)

| Field | Value |
|-------|--------|
| Path | `dist-installer\HitzQMS-IBCC-Peshawar-Setup-1.0.24-x64.exe` |
| Size | **407,780,570 bytes** (≈ **388.89 MB**) |
| Timestamp | **2026-11-04 17:01:29** (local) |
| SHA-256 | `7F9BB4121D8330124FCA790070D884786A82FAAF7B9CA88D80EDA8B975A8385F` |

Release manifest (for workstation BAT option 10):

- `dist-installer\release-manifest.json`
- `scripts\client-tools\release-manifest.json`

Release copies of the workstation utility are beside the Setup EXE:

- `dist-installer\HitzQMS_Workstation_Repair.bat`
- `dist-installer\HitzQMS_Workstation_Repair.ps1`

---

## One installer — all roles

| Mode | PostgreSQL | Backend service | FFmpeg/FFprobe |
|------|------------|-----------------|----------------|
| Fresh Main Server | Provision | Provision | **Provision + validate → `C:\QMS-VideoTools`** |
| Upgrade Existing Main Server | Preserve + migrate | Refresh | **Re-provision / validate** |
| Repair Existing (server) | Preserve | Refresh | **Re-provision / validate** |
| Install Workstation | **Skipped** | **Skipped** | **Skipped** (server-side processing) |
| Repair Workstation | **Skipped** | **Skipped** | **Skipped** |

No separate server/client Setup EXE is required for acceptance.

---

## Packaging changes in this build

1. `extraResources`: `installer/video-tools` → `resources/video-tools` (ffmpeg, ffprobe, DLLs, GPL notices, provision script)
2. NSIS `installer-hooks.nsh`: Main Server path calls `provision-video-tools.ps1`
3. Preflight requires video-tools payload before build
4. `verify_packaged_runtime.js` checks VT-01..VT-04

---

## Build & verification

```
node scripts/peshawar-build-preflight.js
npm run dist:unified
node scripts/verify_packaged_runtime.js
node tests/peshawarFfmpegProvisioning.test.js
node tests/peshawarUnifiedInstaller.test.js
node tests/peshawarUnifiedInstallerUpgradeSafety.test.js
```

Packaged runtime verify: **all PASS** including video-tools and boot health (`service=HitzQMS`, `version=1.0.24`).

---

## Related reports

- `PESHAWAR_FFMPEG_INSTALLATION_REPORT.md`
- `PESHAWAR_WORKSTATION_REPAIR_BAT_REPORT.md`

---

## Final acceptance checklist

| # | Condition | Status |
|---|-----------|--------|
| 1 | Main Server provisions/validates FFmpeg & FFprobe | **Met** |
| 2 | Workstations do not require local FFmpeg/FFprobe | **Met** |
| 3 | Workstations get video health from Main Server API | **Met** |
| 4 | Same universal installer supports all roles | **Met** |
| 5 | BAT auto-detects install + role | **Met** |
| 6 | BAT diagnoses API / DB / Socket.IO / remote video | **Met** |
| 7 | BAT repairs only validated client config | **Met** |
| 8 | BAT can run verified local Setup with confirmation | **Met** |
| 9 | DB / credentials / config / backups protected | **Met** |

---

## Operator notes

- After Main Server install/upgrade/repair, confirm `C:\QMS-VideoTools\ffmpeg.exe` and `ffprobe.exe`, and admin UI tools-status ready.
- On workstations, use the repair BAT for connectivity and localhost config issues; fix missing video tools on the **Main Server**, not the client.
- Preserve Branch 1 / `C:\ProgramData\HospitalQMS` databases — the installer and BAT do not delete pgdata.
