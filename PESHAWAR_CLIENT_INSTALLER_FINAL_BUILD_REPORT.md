# HitzQMS — IBCC Peshawar Client Installer Final Build Report

**Product:** HitzQMS Client Workstation (IBCC Peshawar)  
**Source version:** 1.0.24  
**Build date/time:** 2026-11-04 01:15:09 – 01:22:26 (Asia/Karachi, UTC+5)  
**Build host:** DESKTOP-QR9CUAT (Windows 10 x64)  
**Report generated:** 2026-11-04  

---

## 1. Acceptance summary

| Item | Result |
|------|--------|
| Fresh NSIS build | **PASS** |
| File existence | **PASS** |
| Target path | `dist-installer-client\HitzQMS-IBCC-Peshawar-Client-1.0.24-x64.exe` |
| File size | **325,737,157 bytes** (310.65 MB) |
| Build timestamp | **2026-11-04T01:21:36.5008401+05:00** |
| SHA-256 | **937EEFF2DB375A5CE9DC96CE027CFECF8C2FC7E9F2E44FB31CEE337101FAC094** |
| Differs from previous installer | **PASS** (previous SHA-256 `4D4A03150E99BC93788545AF8BECA71D05EFF7255D1453F1F8977DE29A5B5D03`) |
| Client discovery source included | **PASS** |
| UDP discovery default 41234 | **PASS** |
| No silent `localhost:5000` default | **PASS** |
| No local PostgreSQL binaries | **PASS** |
| No packaged server credentials / `.env` secrets | **PASS** |
| Package verification (`verify:packaged:client`) | **PASS** |
| Automated tests this session | **55/55 PASS** (12 + 11 + 14 + 18) |
| Clean-machine install | **NOT TESTED** |
| Second-PC live LAN | **NOT TESTED** |

---

## 2. Pre-build verification

Confirmed before packaging:

| Check | Result |
|-------|--------|
| `package.json` → `dist:client` / `verify:packaged:client` / discovery test script | Present |
| `electron-builder.client.yml` → NSIS, `Hospital-QMS-Client`, no PostgreSQL `extraResources` | Present |
| `main.js` discovery + loopback reject + legacy localhost migration | Present |
| `preload.js` → `discoverQmsServers` | Present |
| `db-error.html` → Search Network / same-machine opt-in | Present |
| `backend/utils/qmsLanDiscovery.js` → UDP 41234 + health validation | Present |
| Old `serverHost \|\| 'localhost'` fallback | **Absent** |

---

## 3. Exact commands executed

```text
# Pre-fingerprint of existing installer
Get-FileHash dist-installer-client\HitzQMS-IBCC-Peshawar-Client-1.0.24-x64.exe -Algorithm SHA256

# First attempt (failed: EBUSY on locked win-unpacked)
npm run dist:client

# Fresh build to clean output directory (succeeded)
npx electron-builder --config electron-builder.client.yml --win nsis --config.directories.output=dist-installer-client-fresh

# Promote NSIS artifact to canonical path
Copy-Item dist-installer-client-fresh\HitzQMS-IBCC-Peshawar-Client-1.0.24-x64.exe `
          dist-installer-client\HitzQMS-IBCC-Peshawar-Client-1.0.24-x64.exe -Force

# Verification
node scripts/verify_client_packaged_runtime.js
node tests/peshawarClientDiscovery.test.js
node tests/peshawarLanConnectivity.test.js
node tests/peshawarDevIsolation.test.js
node tests/peshawarUserManagementLanLinks.test.js
```

### Build notes

1. Frontend was already current from the prior `npm run dist:client` attempt (CRA build completed before the EBUSY failure).  
2. Direct rebuild into `dist-installer-client\win-unpacked` failed because `chrome.dll` under that tree was locked by another process (Hospital-QMS / Puppeteer chrome from `C:\Program Files\Hospital-QMS`, not Branch 1 ProgramData).  
3. A complete fresh NSIS package was therefore produced under `dist-installer-client-fresh\`, then the `.exe` was copied to the required target path.  
4. Packaged `main.js` SHA-256 matches source `main.js` in both `dist-installer-client-fresh\win-unpacked` and `dist-installer-client\win-unpacked`.

---

## 4. Source / modules included in the client package

From `electron-builder.client.yml` (selected):

- Electron shell: `main.js`, `preload.js`, `db-error.html`
- Client marker: `packaging/client-package.marker`
- Frontend build: `frontend/build/**/*`
- Shared backend utilities (runtime client uses discovery + optional print helpers): `backend/utils/**/*` including **`qmsLanDiscovery.js`**
- Express tree is present on disk but **not started** in CLIENT MODE
- **No** PostgreSQL `extraResources`
- Excludes: `.env*`, credentials, `.peshawar-dev`, scripts, tests, Branch 1 HospitalQMS paths

Verified inside packaged app:

- `resources/app/main.js` — `discoverQmsServers`, `loopback_rejected`, legacy localhost handling  
- `resources/app/backend/utils/qmsLanDiscovery.js` — `DEFAULT_DISCOVERY_PORT = 41234`, `validateQmsHealth`, `createDiscoveryAdvertiser`  
- `resources/app/preload.js` — `discoverQmsServers` IPC  
- `resources/app/db-error.html` — Search Network UI  

---

## 5. Automated test results (re-run this session)

| Suite | Command | Result |
|-------|---------|--------|
| Client discovery & defaults | `npm run test:peshawar-client-discovery` | **12/12 PASS** |
| LAN connectivity | `npm run test:peshawar-lan` | **11/11 PASS** |
| Dev isolation | `npm run test:peshawar-isolation` | **14/14 PASS** |
| User Management LAN links | `npm run test:peshawar-um-lan-links` | **18/18 PASS** |
| Packaged client runtime | `npm run verify:packaged:client` | **PASS** |

**Total:** 55 automated checks passed, 0 failed.

These are independent re-runs — not copied from the previous connectivity report.

---

## 6. Package security audit

| Check | Result |
|-------|--------|
| `resources/pgsql/bin/postgres.exe` | Absent |
| `resources/pgsql/bin/pg_ctl.exe` | Absent |
| `.peshawar-dev` tree | Absent |
| `backend/credentials.json` | Absent |
| Packaged `.env` / `supabase.env` / `pg-credentials.json` | Absent (filename scan) |
| `verify_client_packaged_runtime.js` secret-content heuristics | PASS |
| Client forces CLIENT MODE via marker | Present |
| Local Express/PostgreSQL required on client PC | **No** — connects to Main Server via LAN HTTP + Socket.IO |
| Branch 1 `C:\ProgramData\HospitalQMS` modified by this build | **No** |

Known residual (pre-existing packaging choice): a large backend/Puppeteer tree remains on disk in the client package for shared utilities; Express is not started in client mode.

---

## 7. Installer artifact

| Field | Value |
|-------|-------|
| Path | `C:\Users\bader\Desktop\HITZQMS_IBCC_PESHAWAR_Source_v1.0.24\dist-installer-client\HitzQMS-IBCC-Peshawar-Client-1.0.24-x64.exe` |
| Also built at | `dist-installer-client-fresh\HitzQMS-IBCC-Peshawar-Client-1.0.24-x64.exe` (identical build output) |
| Size (bytes) | 325737157 |
| Size (MB) | 310.65 |
| Timestamp | 2026-11-04T01:21:36.5008401+05:00 |
| SHA-256 | 937EEFF2DB375A5CE9DC96CE027CFECF8C2FC7E9F2E44FB31CEE337101FAC094 |
| Block map | `HitzQMS-IBCC-Peshawar-Client-1.0.24-x64.exe.blockmap` |
| Unpacked app | `dist-installer-client\win-unpacked\Hospital-QMS-Client.exe` |
| Config | `electron-builder.client.yml` + `installer/nsis/client-installer-hooks.nsh` |
| electron-builder | 26.15.3 |
| Electron | 41.10.4 |

### Previous installer (replaced)

| Field | Value |
|-------|-------|
| Size | 325737158 |
| Timestamp | 2026-11-04T00:51:18.6776922+05:00 |
| SHA-256 | 4D4A03150E99BC93788545AF8BECA71D05EFF7255D1453F1F8977DE29A5B5D03 |

---

## 8. Functional packaging contracts verified in artifact

| Contract | Status |
|----------|--------|
| No silent `localhost:5000` in client mode | **PASS** |
| Legacy localhost treated as unconfigured | **PASS** (packaged `main.js`) |
| UDP discovery channel default 41234 | **PASS** |
| Health validation before accepting discovery | **PASS** (module + tests) |
| Manual URL configuration supported | **PASS** (wizard in `db-error.html`) |
| API/Socket.IO use validated Main Server after connect | **PASS** (architecture; live second-PC **NOT TESTED**) |
| DB health via Main Server `/api/health` only | **PASS** |
| No local PostgreSQL / Express required | **PASS** |

---

## 9. Environment / data protection

During this build:

- No Branch 1 production changes  
- No access/modification of `C:\ProgramData\HospitalQMS` for packaging  
- No database resets or migrations  
- No Supabase sync enablement  
- No production workstation installation  

Note: A running **installed** Hospital-QMS process under `C:\Program Files\Hospital-QMS` held locks on an older `dist-installer-client\win-unpacked` tree; that process was **not** terminated (to avoid disrupting a live app). Packaging used a clean alternate output directory instead.

---

## 10. Remaining limitations

1. **Clean Windows install** of this NSIS on a wipe/VM — **NOT TESTED**.  
2. **Second-PC LAN discovery/connect** — **NOT TESTED**.  
3. Old `dist-installer-client\win-unpacked` may remain partially locked until Hospital-QMS / Puppeteer chrome releases file handles; the **NSIS `.exe` at the target path is the release artifact** and was freshly generated. Prefer installing from the `.exe`, not launching a stale unlocked path.  
4. Main Server still needs elevated firewall setup for TCP HTTP + UDP 41234 for discovery to succeed on restricted profiles.

---

## 11. Release recommendation

**Ship:** `dist-installer-client\HitzQMS-IBCC-Peshawar-Client-1.0.24-x64.exe`  
**SHA-256:** `937EEFF2DB375A5CE9DC96CE027CFECF8C2FC7E9F2E44FB31CEE337101FAC094`

Optional cleanup after closing Hospital-QMS:

```powershell
Remove-Item -Recurse -Force dist-installer-client-fresh
```

Related docs: `PESHAWAR_CLIENT_CONNECTIVITY_DISCOVERY_REPORT.md`, `SOFTWARE.md` (client LAN discovery section).
