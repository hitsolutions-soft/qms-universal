# HitzQMS IBCC Peshawar — User Management LAN Link Fix Report

**Project:** HitzQMS IBCC Peshawar v1.0.24  
**Date:** 2026-11-03  
**Scope:** User Management account access-link generation (localhost → dynamic LAN IPv4)  
**Cloud sync:** Remains PAUSED  
**Branch 1 ports 5000 / 5433:** Untouched  

---

## Root cause

User Management built shareable account links with:

```js
const baseUrl = window.location.origin;
return `${baseUrl}${routes[role] || '/login/counter'}`;
```

When an administrator opened QMS on the development PC as `http://localhost:5100`, every generated portal link used `http://localhost:5100/...`. Those URLs only resolve on the server PC.

Two additional defects compounded the issue:

1. **Missing HashRouter prefix** — links used `/login/counter` instead of `/#/login/counter`, which does not match the React `HashRouter` routes in `frontend/src/App.js`.
2. **No server-side LAN advertisement** — unlike Connection Center / Counter / Dispenser / Display modules (which already call `/api/system/network-info` or receive `loginUrl` from the backend), User Management never consulted the dynamically discovered LAN IPv4.

---

## Files inspected

| Area | Paths |
|------|--------|
| User Management UI | `frontend/src/components/UserManagement.js`, `frontend/src/styles/UserManagement.css` |
| URL helpers | `frontend/src/utils/getBaseUrl.js` |
| Router | `frontend/src/App.js` |
| Working LAN patterns | `frontend/src/components/ConnectionCenter.js`, `CounterManagement.js`, `DispenserManagement.js`, `DisplayManagement.js` |
| Backend discovery | `backend/utils/networkInfo.js`, `backend/server.js` (`/api/system/network-info`), `backend/routes/system.js` |
| Device link builders | `backend/routes/counters.js`, `dispensers.js`, `displays.js` |
| Runtime / launcher | `scripts/launch-peshawar-dev.js`, `main.js`, `backend/config/qmsRuntimePaths.js` |
| Existing LAN tests | `tests/peshawarLanConnectivity.test.js` |

### Intentional localhost references (left alone)

- PostgreSQL bind / `LOCAL_PG_HOST` / `listen_addresses = '127.0.0.1'` (port **5434**, private)
- Health probes against `127.0.0.1`
- Electron renderer loading `http://localhost:PORT` on the server PC
- `getBaseUrl()` using `window.location.host` for **API/socket** calls from the current browser (correct for the client that is already connected)

---

## Files modified

| File | Change |
|------|--------|
| `frontend/src/utils/advertisedServerUrl.js` | **New** centralized LAN/local URL resolver and role→HashRouter path map |
| `frontend/src/components/UserManagement.js` | Fetch `/system/network-info`; build LAN + local links; Copy Link defaults to LAN; QR modal; multi-NIC selector |
| `frontend/src/styles/UserManagement.css` | LAN banner, access-link badges, QR styles |
| `backend/utils/accountAccessLinks.js` | **New** CommonJS mirror of pure helpers for Node tests / tooling |
| `backend/server.js` | `network-info` response adds `lanBaseUrl`, `localBaseUrl`, `hasLan` |
| `backend/routes/system.js` | Same enhanced `network-info` payload (+ `primaryIp`, `interfaces`) |
| `tests/peshawarUserManagementLanLinks.test.js` | **New** automated regression suite |
| `package.json` | Script `test:peshawar-um-lan-links` |
| `frontend/build/**` | Rebuilt so the packaged/static UI includes the fix |

---

## Old versus new URL-generation behavior

| Scenario | Before | After |
|----------|--------|-------|
| Admin on `http://localhost:5100` | Link = `http://localhost:5100/login/counter` | Link = `http://<LAN-IP>:5100/#/login/counter` |
| Admin on `http://10.x.x.x:5100` | Link used browser origin (worked by chance) | Link still from server-advertised LAN (stable) |
| Copy Link | Copied whatever `window.location.origin` produced | Copies **LAN** URL when available |
| Local-only access | Implicit | Explicit **Local** link `http://localhost:5100/#/login/...` still shown |
| HashRouter | Often missing `#` | Always `/#/login/<role>` |
| Credentials in URL | Not intentional, but no guard | Copy/QR refuse password/JWT/refresh/service-role style params |

Example (live discovery at report time):

- LAN: `http://10.1.57.125:5100/#/login/counter`
- Local: `http://localhost:5100/#/login/counter`
- Share/Copy/QR default: LAN URL  

*(IP is discovered dynamically — never hard-coded.)*

---

## Dynamic LAN discovery implementation

### Server (`backend/utils/networkInfo.js` — existing)

1. Enumerate IPv4 interfaces  
2. Exclude loopback (`127.0.0.1`) and APIPA (`169.254.x.x`)  
3. Prefer physical Wi-Fi / Ethernet; penalize VPN/virtual adapters  
4. `getServerIP(req)` ignores `Host: localhost` and returns the active physical LAN IP  
5. Rejects stale `qms-runtime.json` hosts that are no longer on an active interface  

### Advertisement API (`GET /api/system/network-info`)

Returns (among existing fields):

- `primaryIp` / `serverIP`
- `port` (HTTP only — never PostgreSQL **5434**)
- `baseUrl` / `lanBaseUrl`
- `localBaseUrl` (`http://localhost:<port>`)
- `hasLan`
- `allInterfaces` (for multi-NIC selection)

### Client resolver (`frontend/src/utils/advertisedServerUrl.js`)

- Consumes live network-info (refreshed on User Management load, every 30s, on `online`, and on manual refresh)
- Builds LAN + local origins without using `window.location.hostname` when that host is loopback
- Supports selecting among multiple active LAN IPs
- Maps roles to existing HashRouter login routes only (no invented routes)

---

## User Management UI changes

For each account:

- Account name + role  
- Access route (e.g. `/#/login/counter`)  
- **LAN Link** — recommended for other network devices  
- **Local Link** — localhost, server PC only  
- **Copy Link** — copies LAN URL by default  
- **QR** — encodes the same share (LAN) URL; no passwords/tokens  

Banner at top of User Management:

- Shows current advertised LAN address  
- Multi-NIC dropdown when more than one usable IPv4 exists  
- Warning when no usable LAN address is available  
- “Refresh IP” control  

---

## Automated test results

Command:

```bash
npm run test:peshawar-um-lan-links
```

**Result: 18 passed, 0 failed** (2026-11-03)

Covered:

1. Localhost browser origin → LAN share URL still uses server LAN IP  
2. Remote LAN access payload → correct server address  
3. No hard-coded `10.1.57.125` in helpers / User Management  
4. Local links remain available  
5. HashRouter paths for admin / counter / operator / dispenser / display / reception / waiting  
6–9. Counter / dispenser / display / department route contracts vs `App.js` + backend builders  
10. Copy/share prefers LAN  
11. QR/share URL is LAN and credential-free  
12. IP change reflected in newly generated links  
13. Credential query params stripped  
14. PostgreSQL remains loopback-only by launcher contract  
15. Branch 1 ports untouched  

Also verified against live `http://127.0.0.1:5100/api/system/network-info`: returned `primaryIp` / `baseUrl` for the active Wi-Fi interface. Enhanced `localBaseUrl` / `hasLan` fields require a **backend restart** to appear in the live process; the client resolver already works with the classic `primaryIp`/`serverIP` payload.

Frontend production build completed successfully after the UI changes.

---

## Second-PC verification status

**Not performed in this session.**

Automated checks and same-host LAN bind probes passed. Physical verification from a second Wi-Fi/LAN computer was not executed here and must not be claimed as done.

### Suggested second-PC checklist

1. Restart Peshawar dev (`npm run dev:peshawar`) so backend + rebuilt frontend are loaded.  
2. On the main PC open `http://localhost:5100` → User Management.  
3. Confirm banner shows the current LAN IP (not localhost).  
4. Copy Link for a Counter account → paste on a second PC → expect counter login screen.  
5. Repeat for Dispenser / Display account roles as applicable.  
6. Confirm PostgreSQL is unreachable from the second PC on port 5434.

---

## Remaining limitations

1. **Backend process restart required** for enhanced `network-info` fields (`lanBaseUrl`, `localBaseUrl`, `hasLan`) to appear on the already-running 5100 process. Link generation already works from `primaryIp` without those fields.  
2. **Frontend must be served from the rebuilt `frontend/build`** (completed in this fix). Electron/browser tabs may need a hard refresh.  
3. **DHCP / Wi-Fi roam:** newly generated links refresh automatically; previously printed/bookmarked links with an old IP will not rewrite themselves.  
4. **No physical second-PC test** was run in this session.  
5. Counter/Dispenser/Display management modules already used server-issued LAN `loginUrl`s; this fix focused on User Management’s broken `window.location.origin` path. Their create-time *fallback* strings that still peek at `window.location.hostname` are unused when the API returns `loginUrl`.  
6. Cloud sync was not enabled; Branch 1 was not modified; printing / voice / queue / ticket sequence logic was not changed.

---

## FINAL OBJECTIVE — status

| Requirement | Status |
|-------------|--------|
| Account links use reachable LAN IPv4, not localhost | **Fixed** (code + automated tests) |
| Preserve existing HashRouter routes / roles | **Fixed** |
| Copy Link defaults to LAN | **Fixed** |
| Dynamic discovery, no hard-coded IP | **Fixed** |
| PostgreSQL private on 127.0.0.1:5434 | **Preserved** |
| Branch 1 untouched | **Preserved** |
| Cloud sync paused | **Preserved** |
| Second-PC open-from-copy verification | **Pending manual check** |

After restarting the Peshawar development stack and hard-refreshing the admin UI, an administrator can copy a User Management account link on the main PC and open it from another computer on the same Wi-Fi or wired LAN.
