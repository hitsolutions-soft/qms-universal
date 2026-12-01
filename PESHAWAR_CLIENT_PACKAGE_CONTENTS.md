# HitzQMS IBCC Peshawar — Client Package Contents (1.0.24)

Artifact: `dist-installer-client\HitzQMS-IBCC-Peshawar-Client-1.0.24-x64.exe` (310.64 MB)  
Unpacked root: `dist-installer-client\win-unpacked\`

## Runtime identity

| Item | Value |
|------|--------|
| Executable | `Hospital-QMS-Client.exe` |
| Product name | HitzQMS Client |
| App ID | `com.hospital.queuemanagement.client` |
| Client marker | `resources\app\packaging\client-package.marker` |
| NSIS hooks | `installer/nsis/client-installer-hooks.nsh` |

## Included (logical groups)

1. **Electron shell** — Chromium/Electron runtime, `locales\en-US.pak`, V8 snapshots  
2. **App entry** — `main.js`, `preload.js`, `db-error.html`  
3. **Client marker** — `packaging/client-package.marker`  
4. **Frontend** — `frontend/build/**`  
5. **Backend modules** — `backend/server.js`, routes, services, config, middleware, db migrations, views, `node_modules` (present for shared print/PDF utilities; **Express is not started in CLIENT MODE**)  
6. **Printing** — `SumatraPDF-3.4.6-32.exe` (+ pdf-to-printer copy)  
7. **Audio** — `backend/audio/**` (backup/hold trees excluded by pack filters)  
8. **Branding** — `build/icon.ico`, `icon.png`, licenses  

## Explicitly not included

| Path / class | Status |
|--------------|--------|
| `resources/pgsql/**` | ABSENT (verified) |
| `.peshawar-dev/**` | ABSENT |
| `.env` / `supabase.env` | ABSENT |
| `credentials.json` | ABSENT |
| `installer/postgresql/**` | Excluded from client `files` |
| Audit `*_REPORT.md` / tests / scratch | Excluded from pack filters |

## Install-time behavior (NSIS client hooks)

- Writes `C:\ProgramData\HospitalQMS\installation-mode.txt` → `client`
- Seeds `qms-runtime.json` with `role: client` if missing
- Skips PostgreSQL provisioning
- Skips backend Windows service
- Aborts if existing Main Server `pgdata` is detected on the machine
- Creates Start Menu + Desktop shortcuts named **HitzQMS Client**

## Size note

~311 MB is driven largely by Electron + Puppeteer Chromium + backend `node_modules`. Future optimization may strip Puppeteer from the client target; not required for this candidate.
