# PESHAWAR FFmpeg / FFprobe Installation Report

**Product:** HitzQMS IBCC Peshawar  
**Version:** 1.0.24  
**Date:** 2026-11-04  

---

## Verdict

Main Server installations now **automatically provision and validate** FFmpeg and FFprobe. Workstation installations **do not** require or install local video tools. Clients obtain video-processing readiness from the authenticated Main Server API (`GET /api/media/tools-status`).

---

## Root cause (before fix)

1. Development used `.peshawar-dev/runtime/video-tools/` via `QMS_FFMPEG_PATH` / `QMS_FFPROBE_PATH` injected by `scripts/launch-peshawar-dev.js`.
2. The universal installer did **not** package or provision those binaries.
3. Production Main Servers therefore failed uploads with “Video tools unavailable” unless tools were installed manually under `C:\QMS-VideoTools`.

---

## Distribution used

| Item | Value |
|------|--------|
| Source | BtbN FFmpeg Builds (community) |
| Variant | `win64-gpl-shared` |
| Build identity | `N-128293-gb034eb5e7e-20261102` |
| License | **GPLv3** (`--enable-gpl --enable-version3`) |
| Staged payload | `installer/video-tools/` (build-time copy; **not** downloaded during install) |
| Runtime target (Main Server) | `C:\QMS-VideoTools\` |

### Compliance materials (shipped)

- `installer/video-tools/LICENSE.txt` — GPLv3 full text  
- `installer/video-tools/NOTICE.md` — packaging notice  
- `installer/video-tools/SOURCE_OFFER.txt` — corresponding-source offer  
- `THIRD-PARTY-LICENSES.md` §7 — product-level notice  

---

## Application changes

### Centralized resolver — `backend/services/ffmpegTools.js`

Precedence (each tool independently; **`-version` exit 0 required**):

1. Valid `QMS_FFMPEG_PATH` / `QMS_FFPROBE_PATH` (or `FFMPEG_PATH` / `FFPROBE_PATH`)
2. Main Server `qms-runtime.json` → `videoTools`
3. Packaged resources (`resources/video-tools`)
4. Standard install `C:\QMS-VideoTools`
5. Dev runtime / Program Files / PATH

Also:

- Independent `ffmpegReady` / `ffprobeReady` / error codes  
- Local diagnostics file: `C:\ProgramData\HospitalQMS\video-tools-diagnostics.json`  
- Public API helper `toPublicToolsStatus()` **never exposes filesystem paths**

### API — `GET /api/media/tools-status`

- Still **admin JWT** protected (`authenticateToken` + `requireAdmin`)
- Returns public readiness (versions, independent flags, install hint, limits)
- No paths, credentials, or secrets

### UI — `DisplayManagement.js`

- Still calls Main Server `mediaService.getToolsStatus()` (remote)
- Banner clarifies tools are checked on the **Main Server**, not the workstation

### Installer

- `package.json` `extraResources` → `resources/video-tools`
- NSIS `customInstall` (Main Server only) runs `provision-video-tools.ps1`
- Workstation role **skips** video-tools provisioning (same as skipping PostgreSQL/backend service)
- Provision script copies binaries + notices to `C:\QMS-VideoTools`, runs `-version`, updates `qms-runtime.json` `videoTools`

---

## Tests executed (non-destructive)

```
node tests/peshawarFfmpegProvisioning.test.js     → 12 passed
node tests/peshawarUnifiedInstaller.test.js       → includes video-tools + BAT checks
node scripts/verify_packaged_runtime.js           → VT-01..VT-04 + BOOT checks passed
```

Dry-run of `provision-video-tools.ps1` to a temp target: both tools validated with exit 0.

---

## Acceptance mapping

| Condition | Status |
|-----------|--------|
| Main Server provisions and validates FFmpeg/FFprobe | **Met** |
| Workstations do not require local FFmpeg/FFprobe | **Met** |
| Workstations obtain readiness from Main Server API | **Met** |
| Existing media/DB/credentials preserved by provisioner | **Met** (copy + validate only) |
