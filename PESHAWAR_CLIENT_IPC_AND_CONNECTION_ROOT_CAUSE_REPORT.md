# PESHAWAR Client IPC and Connection Root-Cause Report

**Product:** HitzQMS IBCC Peshawar  
**Version:** 1.0.24  
**Date:** 2026-11-04  

---

## Verdict

The workstation connection wizard’s `Unauthorized IPC sender` error was **not** a network failure. It was an Electron IPC origin allow-list bug: the wizard page `db-error.html` is loaded as a packaged `file://` URL at the app root, but sender validation only trusted `file://` paths under `frontend/build/`. Every wizard IPC call—including **Search Network**—was rejected.

That fix is in the rebuilt universal installer below. Manual IP/port connection and UDP discovery remain independent; HTTP API, DB-via-API, and Socket.IO are still validated separately before save.

---

## PHASE 1 — Exact IPC rejection

| Item | Detail |
|------|--------|
| User-visible error | `Unauthorized IPC sender` (also surfaces as discovery failure / “Not configured” cascade) |
| UI control | **Search Network** (`runLanDiscovery()` in `db-error.html`) |
| Preload API | `window.electronAPI.discoverQmsServers(...)` |
| IPC channel | **`discover-qms-servers`** |
| Main handler | `ipcMain.handle('discover-qms-servers', ...)` in `main.js` |
| Rejector | `isAuthorizedIpcSender` → `isAllowedAppOrigin` |
| Sender URL (packaged) | `file:///…/resources/app/db-error.html?…` |
| Frame | Trusted **main frame** of `mainWindow` (window trust was OK) |
| Failing condition | `file://` allowed only if path started with `frontend/build` — **`db-error.html` is at app root**, so origin check returned false |

Same rejection affected sibling channels from the wizard: `get-app-config`, `test-server-connection`, `save-app-config`, `get-network-interfaces`, etc. That is why the UI also showed “Configured Server: Not configured” even when networking was fine.

### Dev vs packaged

| Mode | Wizard load | Pre-fix | Post-fix |
|------|-------------|-----------|-----------|
| Packaged / universal install | `mainWindow.loadFile(db-error.html)` → `file://…/db-error.html` | **Rejected** | Allowed (`trusted_connection_wizard`) |
| Dev with remote React | Often `http://localhost:3000` / configured server | Often allowed via localhost/config rules | Unchanged |
| Packaged frontend build | `file://…/frontend/build/…` | Already allowed | Still allowed |

---

## PHASE 2 — Corrected IPC security

### Original validation (broken for wizard)

1. Window must be `mainWindow` or trusted kiosk window  
2. Frame must be top-level main frame  
3. Origin allow-list: localhost ports, configured server URL, LAN IPs, **`file://` only under `frontend/build`**

### Corrected validation

New module: `ipcSenderAuth.js` (also packaged).

Trusted `file://` pages under app root (`__dirname` / `resources/app`):

- `db-error.html` → reason `trusted_connection_wizard`
- `frontend/build/**` → reason `trusted_frontend_build`

Still **rejected**:

- External https/http sites  
- `file://` outside the app root  
- Unlisted files under the app root (e.g. `package.json`)  
- Nested iframes / non-main frames  
- Unregistered BrowserWindows  

Preserved:

- `contextIsolation: true`  
- `nodeIntegration: false`  
- Narrow `preload.js` API (no raw `ipcRenderer` exposure)  
- No “allow all origins”

### Diagnostics (no secrets)

On each auth decision, main writes:

`%LOCALAPPDATA%\HitzQMS\Diagnostics\ipc-auth-latest.json`

Fields: channel, frameUrl, main-frame flag, window trust, origin result/reason, authorized flag. No tokens/credentials.

Handlers now pass the channel name, e.g. `isAuthorizedIpcSender(event, 'discover-qms-servers')`.

---

## PHASE 3 — Search Network flow (unchanged architecture, now authorized)

```
db-error.html Search Network
  → preload discoverQmsServers
  → IPC discover-qms-servers
  → discoverQmsServers() (UDP, default port from getDiscoveryPort() / 41234)
  → HTTP /api/health validation per candidate
  → return servers[] to UI (does not save; does not claim connected on UDP alone)
```

UDP success alone never marks the client connected; selection still requires **Test & Save** with full checks.

---

## PHASE 4 — Manual connection (independent of UDP)

- Host / port / full URL inputs remain real controls (placeholders are not saved config).  
- `parseServerParts` accepts host+port, full `http(s)://` URL, and bracketed IPv6.  
- Localhost rejected in client mode unless “Allow same-machine server” is checked.  
- Port must be 1–65535 (no hardcoded dependency on 5000/5100).  

---

## PHASE 5 — Status layers

| Layer | Check |
|-------|--------|
| QMS API | HTTP `GET {server}/api/health` via `test-server-connection` |
| Server Database | From health payload only (never direct PostgreSQL) |
| Socket.IO | Real handshake probe on same base URL |
| Save | Only after API + DB-via-API + Socket.IO all pass |

When API is unreachable, UI shows **Unknown (API unreachable)** for database — not “Disconnected”.

---

## PHASE 6 — Automated tests

| Suite | Result |
|-------|--------|
| `tests/peshawarClientIpcAuth.test.js` | **13 passed** (includes live Electron harness: load packaged `db-error.html`, invoke `getConfig` + `discoverQmsServers`, reject evil origin) |
| `tests/peshawarClientDiscovery.test.js` | **12 passed** |
| `tests/peshawarClientManualDeploy.test.js` | **11 passed** |
| `tests/peshawarFfmpegProvisioning.test.js` | **12 passed** |
| `scripts/verify_packaged_runtime.js` | **All PASS** (boot health on isolated port) |

Packaged Electron IPC harness confirmed `db-error.html` origin authorization after the fix (not mocks-only).

---

## Files changed

| File | Change |
|------|--------|
| `ipcSenderAuth.js` | **New** — pure origin allow-list + file URL trust |
| `main.js` | Use `ipcSenderAuth`; channel-aware auth; diagnostics |
| `preload.js` | Unchanged API surface (already correct) |
| `db-error.html` | Safer `getConfig` error handling; IPv6-aware parse; clearer unauthorized discovery message |
| `package.json` | Package `ipcSenderAuth.js` |
| `scripts/after-pack-optimize.js` | Require `ipcSenderAuth.js` in packaged app |
| `tests/peshawarClientIpcAuth.test.js` | **New** IPC / wizard authorization tests |

---

## New universal installer

| Field | Value |
|-------|--------|
| Path | `dist-installer\HitzQMS-IBCC-Peshawar-Setup-1.0.24-x64.exe` |
| Size | **407,783,498 bytes** (≈ **388.89 MB**) |
| Timestamp | **2026-11-04 17:20:24** (local) |
| SHA-256 | `33129FDA9758B1773186FE47F743FE5CBAA1C4A66DA78E5870413A6315F691DA` |

Packaged app contains `resources/app/ipcSenderAuth.js` and `main.js` references it.

Release manifest updated: `dist-installer/release-manifest.json`.

---

## Remaining physical LAN tests (onsite)

These require a live Main Server + workstation on the real network and were **not** claimed as passed here:

1. Fresh workstation install → wizard opens with **no** IPC errors  
2. Search Network finds the Main Server on the same broadcast domain (UDP 41234 allowed)  
3. Manual entry of Main Server IP + custom HTTP port → Test & Save succeeds  
4. API / DB / Socket.IO independent failure injection on the LAN  
5. Save → restart → reconnect; change Main Server IP → reconfigure  
6. Mixed Ethernet / Wi-Fi paths  

---

## Acceptance mapping

| Requirement | Status |
|-------------|--------|
| Wizard opens without IPC errors (packaged auth path) | **Fixed / verified in packaged Electron harness** |
| Search Network IPC authorized for `db-error.html` | **Fixed** |
| Manual IP/port independent of UDP | **Preserved** |
| HTTP + DB-via-API + Socket.IO before save | **Preserved** |
| IPC security retained (no allow-all / no nodeIntegration) | **Preserved** |
| Single universal installer rebuilt | **Done** |
| Physical multi-PC live LAN | **Remaining onsite** |
