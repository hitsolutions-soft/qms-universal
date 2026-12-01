# HitzQMS IBCC Peshawar — Version 2.0.0 Installation Root-Cause Report

**Product:** HitzQMS — IBCC Peshawar  
**Investigated version:** 1.0.24  
**Date:** 2026-11-04  
**Protection:** No deletion of `C:\ProgramData\HospitalQMS\pgdata`, credentials, media, or Branch 1 production data.

---

## Symptom

Installer UI progress bar appears to stop around the halfway mark and can remain there for a long time (or indefinitely), giving the impression that Setup has failed.

---

## Verdict — Exact failure class

**The progress bar is not the primary bug.**  
Electron Builder NSIS advances the InstFiles progress mainly during **file extraction**. After files are copied, `!macro customInstall` in `installer/nsis/installer-hooks.nsh` runs **synchronous** `nsExec::ExecToLog` PowerShell children. NSIS **does not advance** the InstFiles progress bar while those children run.

Operators therefore see a “half-complete” bar while Setup is still executing:

1. `install-pg.ps1` (PostgreSQL cluster / service / migrations)
2. `install-backend-service.ps1` (Scheduled Task + firewall)
3. `provision-video-tools.ps1` (FFmpeg / FFprobe)
4. `enable-local-workstation.ps1` (combined mode, when selected)

If any child runs for minutes **or hangs without a timeout**, the UI looks stuck at ~50%.

---

## Evidence (this host)

| Source | Finding |
|--------|---------|
| `C:\ProgramData\HospitalQMS\pg-install.log` (2026-11-04 16:20) | Upgrade/repair completed; Stage 6 NTFS `icacls /T` alone ran **~14 seconds** (16:20:07 → 16:20:21) with no NSIS progress feedback |
| Same log | Full PG stage finished 16:20:00 → 16:20:28; backend task registered by 16:20:34 |
| `install.log` | No fatal stage failure on that run — UI “stuck” was wait-without-progress, not a silent abort |
| `installer-hooks.nsh` | `nsExec::ExecToLog` used for all long stages; **no Process timeout** and **no stage heartbeat** to the InstFiles bar |
| `install-pg.ps1` Stage 6 | Recursive `icacls … /T /C /Q` on entire `pgdata` — scales with cluster size; can take many minutes on large hospitals |
| `install-backend-service.ps1` | Starts Scheduled Task then **exits 0 without waiting** for HTTP `/api/health` — can report “success” while Express never becomes ready |
| Client screenshot (field) | Separate issue: **CLIENT WORKSTATION** targeting `localhost:5000` — wrong for remote workstation; Main Server must be LAN IP:actual port |

---

## Lifecycle map (where “halfway” occurs)

| Phase | Progress bar behavior | Risk |
|-------|----------------------|------|
| 1. Preflight / mode page | Before InstFiles | Detection / mode selection only |
| 2. Electron file extraction | Bar moves ~0→50–70% | File locks if `Hospital-QMS.exe` / AV hold files |
| 3. **customInstall → install-pg.ps1** | **Bar frozen** | Long/hanging stage — **primary “half install” UX** |
| 4. Backend service + firewall | Bar frozen | Port conflicts; no health wait |
| 5. Video tools | Bar frozen | Rare ffmpeg timeout (15s capped) |
| 6. Combined workstation flag | Bar frozen | Ownership refuse (exit 32) is controlled |
| 7. Finish page | Bar completes | May complete even if backend never answered health |

---

## Root causes (ordered)

### RC-1 — Progress decoupled from real work (PRIMARY UX)

`customInstall` runs after copy; NSIS InstFiles percent stays mid-range with no stage-driven updates. Users interpret a frozen mid bar as failure.

### RC-2 — Unbounded `nsExec` / child process wait (PRIMARY HANG)

No timeout wrapper around `install-pg.ps1` / backend / video scripts. If `Start-Service`, WMI `Get-NetTCPConnection`, antivirus file locks, or a stuck `icacls` never returns, Setup waits forever with no failure dialog.

### RC-3 — Recursive NTFS ACL on entire pgdata (LONG STAGE)

Stage 6 always runs `icacls /grant … /T` on `C:\ProgramData\HospitalQMS\pgdata`. Observed 14s here; production clusters with many files can hold the installer for a very long time with zero UI feedback.

### RC-4 — Backend “success” without readiness gate

`install-backend-service.ps1` registers the task, runs it once, logs success, exits 0. It does **not** verify Express listening, Socket.IO, or DB health. Installer can finish while Main Server is not actually usable.

### RC-5 — Firewall incomplete for Public / UDP discovery

Backend installer creates TCP rules for Domain/Private only. Hosts on **Public** Wi-Fi (observed earlier) do not get those rules; UDP **41234** discovery is not provisioned in the same script. Workstations then fail LAN connect (feeds “server not reachable” after install).

### RC-6 — Workstation localhost misconfiguration (FIELD SCREENSHOT)

Client Workstation mode correctly refuses to run local PostgreSQL, but operators can still enter `localhost`. That only works for combined Main Server + Local Workstation on the same PC. Remote workstations must use Main Server LAN IP + actual HTTP port.

### RC-7 — Build EBUSY / concurrent NSIS (BUILD PIPELINE)

Prior builds hit locked NSIS outputs when concurrent `electron-builder` runs shared `dist-installer`. No exclusive build lock existed in `peshawar-build-preflight.js`.

---

## What was *not* the root cause

| Hypothesis | Result |
|------------|--------|
| Progress bar widget bug alone | Incomplete — bar correctly freezes during customInstall |
| Mere version / timeout bump | Would not fix missing health gates or unbounded children |
| Always-failing PostgreSQL init on this host | Last logged upgrade **succeeded** |
| Need to delete ProgramData to proceed | Forbidden and unnecessary |

---

## Corrective changes for Version 2.0.0

1. **Staged install orchestrator** with named stages, stage file, timestamped logs under `%ProgramData%\HitzQMS\InstallerLogs\` (fallback writable path), secret redaction.
2. **Per-stage timeouts** and non-zero exit → stop dependent stages; preserve DB/config; clear failed-stage message.
3. **NSIS DetailPrint** before/after each stage; never claim success without health checks.
4. **Smarter / timed NTFS ACL** — skip recursive re-grant when ACLs already meet policy; hard timeout on icacls.
5. **Backend readiness gate** — wait for `/api/health` + DB connected (and discovery firewall UDP 41234) before install success.
6. **Build lock** + output directory `dist-installer-v2` for artifact isolation.
7. **Identity** `2.0.0` / Display Version 2 across package, health, About, installer filename.

---

## Classification

| Item | Status |
|------|--------|
| Root cause identified with log evidence | **PASS** |
| Physical multi-PC install of V2 | **NOT TESTED** (pending V2 build) |
| Data deleted during investigation | **No** |
