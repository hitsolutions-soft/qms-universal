# Peshawar Fresh Development Reset Report

**Product:** HitzQMS IBCC Peshawar (Branch 2 isolated development)  
**Version:** 1.0.24  
**Date:** 2026-11-03  
**Authority:** Explicit developer-authorized destructive reset of isolated Peshawar development only  

---

## 1. Database targeted

| Field | Value |
|-------|--------|
| Database | **`hospital_qms_peshawar_dev`** |
| Host | **`127.0.0.1`** |
| Port | **`5434`** |
| Role | `qms_peshawar_dev` |
| Runtime | `.peshawar-dev/runtime/` |
| `QMS_PESHAWAR_DEV` | `1` |

**Not targeted:** Branch 1 `hospital_qms` / port **5433** / HTTP **5000** / `C:\ProgramData\HospitalQMS`.

Reset tooling: `scripts/peshawar-fresh-dev-reset.js` (preflight + DROP/CREATE application DB only; cluster/`pgdata` preserved).

---

## 2. Tables and data removed

Strategy: **DROP DATABASE + CREATE DATABASE**, then re-apply migrations **001–035**.

All prior operational/config rows were destroyed with the old database, including tickets (all statuses), patients, users (including prior admin), departments, counters, dispensers, displays, activities, sync outbox/progress, temporary call requests, media_files, advertisements, and prior setup-complete state.

Media cleanup (filesystem):

| Path | Action |
|------|--------|
| `.peshawar-dev/runtime/uploads/videos/` | Cleared (**1** prior video entry removed) |
| `.peshawar-dev/runtime/media-processing/` | Cleared (**2** job entries removed) |
| `setup-token.txt` | Deleted (regenerated on launch) |
| `print_jobs.json` | Reset to `[]` |
| Electron `qms-config.json` | `setupCompleted=false` |

---

## 3. Records remaining and why

Post-migration verification (actual counts):

| Entity | Count | Why retained |
|--------|------:|--------------|
| `schema_migrations` | **35** | Migration catalog |
| `roles` | **6** | Reference seed (admin/operator/dispenser/display/counter/reception) |
| `hospitals` | **1** | Fresh brand seed via 005+034 → **IBCC Peshawar Branch** / `IBCC-PESHAWAR` |
| `system_settings` | **1** | `is_setup_complete=false`, `auto_call=false`, hospital_name **IBCC Peshawar Branch** |
| `tickets` | **0** | Fresh |
| `users` | **0** | No seeded admin/password |
| `departments` | **0** | Fresh |
| `counters` | **0** | Fresh |
| `dispensers` | **0** | Fresh |
| `displays` | **0** | Fresh |
| `activities` | **0** | Fresh |
| `patients` | **0** | Fresh |
| `media_files` | **0** | Fresh |
| `advertisements` | **0** | Fresh |
| `sync_outbox` | **2** | New branding `system_settings` UPDATE captures from migration 034 (not old ops). Sync **paused**, so not shipped |

Preserved on disk (not DB-linked until configured): prior logo file under `uploads/logo/` (optional asset), FFmpeg/FFprobe under `runtime/video-tools/`, credentials, network `.env`, reports.

---

## 4. Migrations applied

All **35** migrations applied successfully on the empty database:

`001` … `035` (including `034_peshawar_fresh_branding.sql`, `035_transfer_preserve_ticket_number.sql`).

---

## 5. Fresh-install setup verification

| Check | Result |
|-------|--------|
| `system_settings.is_setup_complete` | **`false`** |
| `users` count | **0** |
| Electron log | `System is unconfigured… Loading setup wizard` |
| Load URL | `http://localhost:5100/#/setup` |
| Browser | Initial Setup wizard Step 1 of 7 (Welcome → Create Administrator …) |
| Default admin password | **None invented** |

Screenshot: `scratch/peshawar_fresh_reset/01-setup-wizard-with-admin-banner.png`

---

## 6. Media files removed

- Prior Universal WAT processed/original video uploads  
- Media-processing job folders/metadata  
- No `media_files` / `advertisements` rows remain  

---

## 7. Media tools preserved

| Tool | Present |
|------|---------|
| `.peshawar-dev/runtime/video-tools/ffmpeg.exe` | **Yes** |
| `.peshawar-dev/runtime/video-tools/ffprobe.exe` | **Yes** |
| Backend audio assets | Untouched |
| Application source / migrations / node_modules | Untouched |

---

## 8. Development banner removal (patient-facing)

`frontend/src/App.js`:

- `isPatientFacingDisplayPath()` covers `/waiting`, `/waiting-area`, `/display`, `/reception`, `/department`, plus `/login/waiting` and `/login/display`.
- `PeshawarDevBanner` **returns null** on those routes (component not painted).
- Banner **retained** for admin/setup diagnostics (`data-qms-dev-banner-scope="admin-only"`) — does **not** claim cloud sync is enabled; text still says disabled when paused.

Live CDP checks:

| Route | Banner DOM | Dev banner text |
|-------|------------|-----------------|
| `#/setup` (admin) | Present | Expected for admin diagnostics |
| `#/waiting/WAIT-01` | **Absent** | **Absent** |
| `#/reception` | **Absent** | **Absent** |

Screenshot without banner on patient path: `scratch/peshawar_fresh_reset/02-reception-path-setup-no-banner.png`

---

## 9. Frontend build status

```text
npm run build:frontend → SUCCESS
main.a65c4946.js / main.f1c8cbe0.css
```

Tests:

| Suite | Result |
|-------|--------|
| `peshawarFreshResetBanner.test.js` | **4/4 PASS** |
| `peshawarUniversalWatCleanup.test.js` | **8/8 PASS** |
| `peshawarKarachiSequenceDayComparison.test.js` | **6/6 PASS** |

---

## 10. Functional test results

| Test | Result |
|------|--------|
| DB identity `hospital_qms_peshawar_dev@5434` | **PASS** |
| Migrations 001–035 registered | **PASS (35)** |
| No tickets/users/depts/devices | **PASS** |
| Setup incomplete / wizard loads | **PASS** |
| Health API / local PG connected | **PASS** |
| Cloud sync disabled in health payload | **PASS** (`cloudSync.disabled: true`) |
| First admin create → login → dept/counter/dispenser/display/ticket call | **Not executed** — requires interactive setup (no invented admin). Wizard is available. |
| Universal WAT empty TV / standard waiting / reception queue UI | **Blocked until setup + device registration** (no displays exist). Banner suppression on those routes verified. |
| Video upload/playback, print, voice | **Not re-exercised end-to-end** in this reset window; tooling and code paths preserved. |

---

## 11. Branch 1 isolation verification

| Check | Observed |
|-------|----------|
| HTTP **5000** listening | **Yes** (PID 8844) — untouched |
| PostgreSQL **5433** listening | **Yes** (PID 6020) — untouched |
| Peshawar HTTP **5100** | PID 29184 |
| Peshawar PG **5434** | PID 21652, `listen_addresses` localhost |
| ProgramData HospitalQMS | Not accessed by reset script |
| Launcher note | Branch 1 `HospitalQMS-PostgreSQL` left running |

---

## 12. Cloud synchronization status

| File | Flag |
|------|------|
| `.peshawar-dev/runtime/.env` | `QMS_DISABLE_CLOUD_SYNC=1` |
| `.peshawar-dev/runtime/supabase.env` | `QMS_DISABLE_CLOUD_SYNC=1` |
| Health API | `cloudSync.disabled: true`, status `DISABLED` |
| Remote Supabase records | **Not deleted** |
| Credentials | **Preserved** |

---

## 13. Backup location

```text
.peshawar-dev/runtime/backups/hospital_qms_peshawar_dev_BEFORE_FRESH_RESET_2026-11-03T11-44-12-704Z.dump
```

Size: **259,372** bytes (custom `pg_dump -F c`). An earlier attempt dump from the failed transaction path also exists with the same size stamp `…11-43-26…`.

---

## 14. Exact commands to launch fresh QMS

```bat
cd /d C:\Users\bader\Desktop\HITZQMS_IBCC_PESHAWAR_Source_v1.0.24
npm run dev:peshawar
```

Then complete **Initial Setup** in Electron/`http://localhost:5100/#/setup`:

1. Organization name/logo  
2. Device role (server)  
3. Network  
4. **Create administrator** (choose your own username/password)  
5. Review → Complete  

LAN URL (example from this session): `http://192.168.217.81:5100`

Optional re-run of the reset (destructive again):

```bat
node scripts/peshawar-fresh-dev-reset.js
```

---

## Limitations / notes

1. Full post-setup operational smoke (issue/call ticket, Universal WAT video) needs the administrator to finish the wizard first — by design, no default password was created.  
2. Universal WAT / standard waiting empty-state screenshots of live queue panels require registered displays after setup.  
3. Two fresh `sync_outbox` settings rows exist from branding migration; sync remains paused.  
4. Admin/setup routes may still show the red diagnostics banner; patient-facing routes do not.

---

## Conclusion

Isolated Peshawar development was reset to a **true fresh-install** posture on **`hospital_qms_peshawar_dev@127.0.0.1:5434`**: no users, tickets, departments, or devices; setup wizard available; cloud sync paused; Branch 1 untouched; patient-facing development banner suppressed; FFmpeg/tools preserved. Launch with `npm run dev:peshawar` and complete first-admin setup to begin configuring the clean environment.
