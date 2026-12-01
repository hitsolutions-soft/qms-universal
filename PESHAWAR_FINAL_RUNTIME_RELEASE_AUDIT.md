# HitzQMS — Final Runtime Release Audit

**Product:** HitzQMS IBCC Peshawar  
**Version:** 1.0.24  
**Audit date:** 2026-11-04  
**Machine policy:** Did **not** modify `C:\ProgramData\HospitalQMS`, Branch 1 databases, or Supabase configuration.

---

## Release readiness verdict

**CONDITIONAL PASS**

| Gate | Result |
|------|--------|
| Automated tests | **14/14 PASS** (audit harness) + regression suites below |
| Packaged-runtime tests | **31/31 PASS** |
| Physical LAN / hardware workstation tests | **0/7 — NOT TESTED** |

The release is **not** declared fully operationally successful. Automated and packaged-runtime gates are green. Onsite Main Server + workstation LAN verification remains mandatory before production rollout.

Machine-readable evidence: `scratch/final-release-audit-result.json`.

---

## Final installer identity

| Field | Value |
|-------|--------|
| Path | `dist-installer\HitzQMS-IBCC-Peshawar-Setup-1.0.24-x64.exe` |
| Size | **407,783,498 bytes** (≈ 388.89 MB) |
| Timestamp | **2026-11-04T17:20:24.8141402+05:00** |
| SHA-256 | `33129FDA9758B1773186FE47F743FE5CBAA1C4A66DA78E5870413A6315F691DA` |

### Package contents spot-check (win-unpacked)

| Artifact | Present |
|----------|---------|
| `resources/app/ipcSenderAuth.js` | Yes |
| `resources/app/db-error.html` | Yes |
| `resources/app/main.js` (requires ipcSenderAuth) | Yes |
| `resources/video-tools/ffmpeg.exe` | Yes |
| `resources/video-tools/ffprobe.exe` | Yes |
| `resources/video-tools/provision-video-tools.ps1` | Yes |
| `resources/video-tools/LICENSE.txt` | Yes |
| `resources/pgsql/bin/postgres.exe` (server role only at install time) | Yes (payload present) |
| `dist-installer/HitzQMS_Workstation_Repair.bat` (+ `.ps1`) | Yes |

---

## Checklist results

### 1. Packaged `ipcSenderAuth.js` trust model — **PASS (packaged-runtime)**

Against `dist-installer/win-unpacked/resources/app/ipcSenderAuth.js`:

| Case | Result |
|------|--------|
| `file://…/db-error.html` | Allowed (`trusted_connection_wizard`) |
| `file://…/frontend/build/**` | Allowed (`trusted_frontend_build`) |
| External `https://evil-attacker.example/...` | Rejected |
| `file://` outside app root | Rejected |
| Unlisted app-root file (`package.json`) | Rejected |

Trusted application pages for `file://` are **only** `db-error.html` and `frontend/build/**`. Unauthorized frames/external sites remain rejected by design.

### 2. No obsolete `192.168.1.100` validation special-case — **PASS (packaged-runtime)**

- `main.js`: no `192.168.1.100` references.
- `db-error.html`: only **UI example/placeholder** text (`placeholder="192.168.1.100"` and “example format only”).
- No obsolete validation branch that treats `192.168.1.100` as a configured server or rejects it as a hardcoded special-case.

### 3. Search Network in packaged Electron — **PASS (packaged-runtime harness)**

Hidden Electron window loaded packaged `db-error.html` + packaged `preload.js`, authorized via packaged `ipcSenderAuth`, invoked `discoverQmsServers` → IPC channel `discover-qms-servers`.

- Result: authorized, no `Unauthorized IPC sender`.
- Note: harness returns a simulated discovery candidate; **real UDP LAN discovery is physicalLan / NOT TESTED**.

### 4. Manual IP/hostname + custom HTTP port without UDP — **PASS (packaged-runtime harness)**

Manual `testServerConnection` against a mock Main Server on an ephemeral local port (custom port, not hardcoded 5000/5100), independent of UDP.

- API / DB-via-API / Socket.IO all required before success.
- Save config only after all layers passed.

### 5. API, database health, Socket.IO independently — **PASS (packaged-runtime harness)**

| Layer | Probe | Result |
|-------|-------|--------|
| QMS API | `GET /api/health` | PASS |
| Server DB | Health payload (`databaseStatus` / `db.connected`) — **no direct PostgreSQL** | PASS |
| Socket.IO | `GET /socket.io/?EIO=4&transport=polling` | PASS |

Independent failure modes on a live Main Server remain **physicalLan / NOT TESTED**.

### 6. Installer provisions FFmpeg/FFprobe on Main Server — **PASS (automated NSIS + packaged dry-run)**

- NSIS Main Server path includes `provision-video-tools.ps1`.
- Workstation path skips video-tools provisioning.
- Dry-run provision of packaged payload to an isolated temp `QMS-VideoTools-out` with `-SkipRuntimeUpdate` (**no ProgramData write**): **PASS**.

**Physical install to `C:\QMS-VideoTools` on a real Main Server PC: NOT TESTED.**

### 7. Execute binaries + metadata + transcoding — **PASS (packaged-runtime)**

Using `dist-installer/win-unpacked/resources/video-tools`:

| Step | Result |
|------|--------|
| `ffmpeg -version` | PASS (exit 0) |
| `ffprobe -version` | PASS (exit 0) |
| Synthesize 2s sample MP4 | PASS |
| `ffprobe` JSON metadata (duration/streams) | PASS |
| Transcode H.264/AAC | PASS |

End-to-end admin video upload on a live Main Server: **NOT TESTED**.

### 8. Workstations do not require local FFmpeg or PostgreSQL — **PASS (automated + packaged contract)**

- NSIS workstation mode skips PostgreSQL and backend Windows service.
- NSIS workstation mode skips video-tools provisioning.
- UI tools-status is Main Server remote (`getToolsStatus`).
- Packaged `main.js` retains client/local-Express refusal paths.

Live workstation install without local FFmpeg/PostgreSQL: **physicalLan / NOT TESTED**.

### 9. `HitzQMS_Workstation_Repair.bat` — **PASS (packaged-runtime + automated)**

| Check | Result |
|-------|--------|
| Exists under `scripts/client-tools/` | Yes |
| Release copy beside Setup in `dist-installer/` | Yes |
| Auto-detect (registry GUID `49d533d3-…`, InstallLocation, shortcuts, process) | Present |
| Diagnostics: API / DB / Socket.IO / remote video tools | Present |
| No pgdata delete; refuse server-mode client repairs; no Supabase enable | Present |
| Non-interactive `-Action Detect` runs read-only | PASS |

Does **not** modify Main Server data / ProgramData pgdata by design.

### 10. Universal installer SHA-256 + package contents — **PASS (packaged-runtime)**

SHA-256 and key payload files verified as listed above.

---

## Category A — Automated tests (source / static / unit)

| Suite | Result |
|-------|--------|
| Final audit automated items | **14/14** |
| `tests/peshawarClientIpcAuth.test.js` | **13/13** |
| `tests/peshawarClientDiscovery.test.js` | **12/12** |
| `tests/peshawarFfmpegProvisioning.test.js` | **12/12** |

These prove contracts and code paths; they are **not** a substitute for LAN hardware.

---

## Category B — Packaged-runtime tests

| Suite | Result |
|-------|--------|
| Final audit packaged-runtime items | **31/31** |
| `scripts/verify_packaged_runtime.js` | All PASS (incl. VT-01..VT-04, BOOT health on isolated port) |
| Packaged Electron wizard harness (Search Network IPC + manual layers) | PASS |
| Packaged FFmpeg/FFprobe execute + probe + transcode | PASS |
| Provision dry-run (isolated target, no ProgramData) | PASS |
| Workstation repair BAT detect (read-only) | PASS |

---

## Category C — Physical workstation / LAN tests (**NOT TESTED**)

| ID | Status |
|----|--------|
| Fresh workstation install → wizard without IPC errors | NOT TESTED |
| Search Network with real UDP on production-like LAN | NOT TESTED |
| Manual connect to live Main Server IP/hostname/port | NOT TESTED |
| Live API / DB-via-API / Socket.IO against real Main Server | NOT TESTED |
| Universal installer Main Server path writing `C:\QMS-VideoTools` | NOT TESTED |
| Live video upload/transcode on Main Server | NOT TESTED |
| Workstation operating without local FFmpeg/PostgreSQL against live server | NOT TESTED |

---

## Protection confirmation

| Action | Done? |
|--------|-------|
| Modify Branch 1 production | **No** |
| Touch `C:\ProgramData\HospitalQMS` for this audit | **No** (`-SkipRuntimeUpdate` on provision dry-run) |
| Reset/modify DB records | **No** |
| Enable Supabase | **No** |
| Disable Windows Firewall | **No** |

---

## Bottom line

1. Packaged IPC auth correctly trusts only the connection wizard / frontend build pages and rejects external/unauthorized senders.  
2. Obsolete `192.168.1.100` validation special-case is absent (placeholder/example only).  
3. Packaged Electron Search Network and manual connection IPC paths work in harness.  
4. API / DB-via-API / Socket.IO are independently exercised in harness.  
5. FFmpeg/FFprobe are packaged, executable, can probe and transcode; Main Server provision path is present and dry-run validated.  
6. Workstation role is designed without local FFmpeg/PostgreSQL requirements.  
7. Workstation repair BAT exists, detects installs, and is constrained to safe client diagnostics.  
8. Installer SHA-256: `33129FDA9758B1773186FE47F743FE5CBAA1C4A66DA78E5870413A6315F691DA`.

**Do not ship as “fully verified in production” until Category C physical LAN/hardware tests are completed onsite.**
