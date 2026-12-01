# Peshawar Universal WAT Video — Fix Report

**Product:** HitzQMS IBCC Peshawar Branch 2  
**Version:** 1.0.24  
**Date:** 2026-11-03  
**Scope:** Universal Waiting Area TV (Universal WAT) video upload, FFmpeg processing, local LAN streaming, continuous looping, safe replacement  
**Cloud sync:** Remained **PAUSED** (`QMS_DISABLE_CLOUD_SYNC=1`)  
**Branch 1 / `C:\ProgramData\HospitalQMS`:** Not modified

---

## 1. Root cause and existing implementation findings

The media pipeline already existed (Multer disk temp → `MediaProcessor` → `media_files` → `/api/media/:id/stream` with HTTP Range → Socket.IO `media-updated`). Gaps that blocked production Universal WAT behavior:

| Gap | Impact |
|-----|--------|
| Upload allow-list limited to `.mp4` / `.webm` | MOV/MKV/AVI/WMV/etc rejected before FFprobe |
| `mediaValidationService` trusted container parsers + browser codecs only | Rejected valid files that FFmpeg could transcode |
| No-audio sources still passed `-c:a aac` without `-an` | Conversion failures on silent clips |
| Universal player used `loop={false}` + full `load()` restart | Extra network churn; stall recovery near end of long videos could interrupt true end |
| Upload only updated the admin form; displays required a separate Save | Video B did not automatically replace Video A on live WAT screens |
| Stream `Cache-Control: max-age=3600` without media version | LAN clients could keep playing a stale URL after replacement |
| FFmpeg expected only at `C:\QMS-VideoTools\` with weak admin feedback | Uploads failed opaquely when tools were missing |
| No early FFprobe gate on upload | Corrupt files could enter the job queue |

**Authoritative local store remains PostgreSQL + runtime uploads** (`.peshawar-dev/runtime` in Peshawar dev). Playback does not require internet or Supabase.

---

## 2. Files inspected

- `backend/services/mediaProcessingService.js`
- `backend/services/mediaValidationService.js`
- `backend/routes/media.js`
- `backend/config/localDAL.js` (media + display helpers)
- `backend/db/migrations/011_media_files_and_universal_display.sql`
- `backend/server.js` (legacy multer video limits — separate from `/api/media`)
- `frontend/src/components/UniversalDisplayLayout.js`
- `frontend/src/utils/advertisementRecovery.js`
- `frontend/src/utils/videoJobs.js`
- `frontend/src/components/DisplayManagement.js`
- `frontend/src/pages/WaitingArea.js`
- `frontend/src/services/mediaService.js` / `apiService.js`
- `scripts/launch-peshawar-dev.js`
- `SOFTWARE.md`
- `tests/test_large_video_upload_and_stream.js` (prior large-MP4 suite)

---

## 3. Files modified / added

**Added**

- `backend/services/ffmpegTools.js` — path discovery, health probe, duration gate (exact 3600 accepted), extension allow-list
- `tests/peshawarUniversalWatVideo.test.js` — automated regression suite
- `PESHAWAR_UNIVERSAL_WAT_VIDEO_FIX_REPORT.md` (this file)
- `.peshawar-dev/runtime/video-tools/` — local FFmpeg/FFprobe binaries for this workstation (not installer-bundled)

**Modified**

- `backend/services/mediaProcessingService.js` — tools health, no-audio `-an`, even-dimension scale, full-duration decode check, disk-space hint
- `backend/services/mediaValidationService.js` — broad formats + FFprobe validation (no MIME trust alone)
- `backend/routes/media.js` — broad uploads, early validate, `tools-status`, apply/replace display assignment, versioned URLs, tighter cache headers
- `frontend/src/components/UniversalDisplayLayout.js` — continuous `loop`, versioned source URL
- `frontend/src/utils/advertisementRecovery.js` — loop-preserving recovery; avoid near-end false stalls
- `frontend/src/components/DisplayManagement.js` — FFmpeg warning, active video panel, Replace/Upload with `applyDisplayId` / `previousMediaId`, progress phases
- `frontend/src/pages/WaitingArea.js` — `media-updated` reload fallback
- `frontend/src/services/mediaService.js` — `getToolsStatus()`
- `scripts/launch-peshawar-dev.js` — inject `QMS_FFMPEG_PATH` / `QMS_FFPROBE_PATH` from runtime video-tools
- `SOFTWARE.md` — documented discovery paths and 60-minute pipeline

---

## 4. Supported input formats and codec limitations

**Accepted upload extensions (first filter only):**  
`.mp4`, `.mov`, `.mkv`, `.avi`, `.webm`, `.wmv`, `.m4v`, `.mpg`, `.mpeg`, `.3gp`, `.ts`, `.mts`, `.m2ts`, `.flv`, `.ogv`

**Actual acceptance** requires FFprobe to find a decodable video stream and duration ≤ 3600 seconds.

**Normalized output (always):** H.264 (`libx264`) + `yuv420p` + MP4 `+faststart`; AAC only when an audio stream exists; otherwise `-an`. Aspect ratio preserved via even-dimension scale (no stretch). Rotation metadata follows FFmpeg defaults (autorotate unless disabled).

**Limitations**

- Codecs/containers the installed FFmpeg build cannot decode are rejected with a user-facing error.
- Exotic HDR / 10-bit / uncommon pixel formats are converted when decodable; extreme sources may need longer CPU time.
- WebM synthesis in tests may fall back depending on whether `libvpx` is present in the build.

---

## 5. FFmpeg configuration

Discovery order (`ffmpegTools.getFfmpegTools()`):

1. `QMS_FFMPEG_PATH` / `QMS_FFPROBE_PATH` (or `FFMPEG_PATH` / `FFPROBE_PATH`)
2. `C:\QMS-VideoTools\ffmpeg.exe` / `ffprobe.exe`
3. `.peshawar-dev/runtime/video-tools/` (Peshawar isolated runtime)
4. Program Files ffmpeg installs
5. PATH (`ffmpeg` / `ffprobe`)

Health is probed with `-version` before upload (`checkCapacity` + `validateVideoFile` + `GET /api/media/tools-status`).

**This workstation:** tools installed under `.peshawar-dev/runtime/video-tools/` (BtbN win64 GPL shared build + DLLs).  
**Installer:** still does **not** auto-bundle third-party FFmpeg (licensing); operators must install tools on the main QMS server.

---

## 6. One-hour duration verification

- Gate: `assertDurationAllowed` — **accepts duration ≤ 3600.0**; rejects only when **strictly greater**.
- Duration source: FFprobe `format.duration` (not filename metadata).
- Max upload size (multipart, separate from JSON body limit): default **2 GB** via `MAX_VIDEO_FILE_SIZE_BYTES` (configurable).

**Automated:** boundary unit tests for 3600 / 3600.1.  
**Physical:** a full wall-clock 60-minute continuous playback was **not** executed in this session.

---

## 7. Playback and looping verification

- Universal `<video>` uses `loop`, `autoPlay`, `muted`, `playsInline`, `preload="auto"`.
- `onEnded` soft-restarts to `currentTime = 0` if the native loop misses.
- Stall retry ignores the last ~1.5s of a long video to avoid premature restart.
- Advertisement audio remains silenced; queue voice announcements unchanged.

**Automated:** source assertions + short synthetic clip processing.  
**Physical long-loop soak:** not run for a full hour.

---

## 8. Video replacement verification

Flow:

1. Video A continues on displays while Video B uploads to temp disk.
2. FFprobe validates B; enqueue processes B asynchronously.
3. Prepared MP4 is written via `.pending` → atomic rename into uploads/videos.
4. DB row created only after successful validation.
5. If `applyDisplayId` and/or `previousMediaId` were posted, display settings update to B’s `mediaId` + versioned `videoUrl`.
6. Socket.IO emits `media-updated` and `display-updated`.
7. On failure, A remains assigned; temps cleaned; admin sees error.

**Automated:** corrupt upload fails without `media-updated` create; successful replacement emits create with new media id.

---

## 9. Multi-display Socket.IO verification

- Server remains source of truth (`displays.settings.mediaId` / `videoUrl` / `mediaVersion`).
- Connected WAT screens handle `display-updated` (existing) and now also `media-updated` (reload config).
- New / reconnecting displays load current config via existing `loadDisplayConfig`.
- Version query `?v=<mediaId>` prevents indefinite stale cache.

**Automated:** event emission coverage in route test with mock `io`.  
**Live multi-TV soak:** not physically instrumented in this session (architecture verified in code + emission test).

---

## 10. LAN streaming verification

- Files stored under runtime `UPLOADS_DIR` / `uploads/videos` (not `frontend/build`).
- `/api/media/:id/stream` supports `Range` → HTTP 206, `Accept-Ranges: bytes`, short `Cache-Control` + ETag.
- URLs are origin-relative so LAN clients use `http://SERVER_LAN_IP:5100/...`.
- Admin upload auth remains admin JWT; stream endpoint continues public display consumption model.

**Automated:** Range 206 against processed media.  
**Cross-PC LAN soak:** use `http://<LAN_IP>:5100` after restarting `npm run dev:peshawar`.

---

## 11. Offline-WAN testing status

Architecture is local-only: WAT → QMS LAN → local MP4. No Supabase call on playback path (`media.js` has no Supabase imports).

**Status:** Code-path verified offline-capable.  
**Physical WAN-disconnect soak while LAN stays up:** not performed in this session (disconnect WAN on the display PC and confirm continued playback as a manual check).

---

## 12. Performance and storage considerations

- Multer streams to disk (`uploads/temp`); no full-file RAM buffer.
- Single-worker media queue with capacity cap (3 active/queued jobs).
- FFmpeg child processes with timeout; cancel supported.
- Atomic publish; failed jobs unlink incomplete finals.
- Best-effort free-space check before enqueue.
- Processing concurrency remains intentionally limited to protect the Express host CPU during 1-hour encodes.

---

## 13. Test results

Command:

```bash
set QMS_RUNTIME_ROOT=%CD%\.peshawar-dev\runtime
set QMS_FFMPEG_PATH=%CD%\.peshawar-dev\runtime\video-tools\ffmpeg.exe
set QMS_FFPROBE_PATH=%CD%\.peshawar-dev\runtime\video-tools\ffprobe.exe
node tests/peshawarUniversalWatVideo.test.js
```

**Result: 16 passed, 0 failed** (2026-11-03)

Covered (automated / synthetic):

1. Broad extension allow-list  
2–6. Synthetic MP4/MOV/MKV/AVI/WebM (+ portrait/landscape/no-audio) generation  
7. Corrupt rejection  
8. No-audio processing  
9–10. Portrait/landscape synth  
11. Exact 3600s **gate** acceptance (unit)  
12. >3600s rejection (unit)  
13. Transcode to H.264 MP4 via MediaProcessor  
14. Duration preservation within tolerance on short clips  
15. Continuous loop source contract (`loop=true`)  
16–17. A remains / corrupt B does not publish  
18. Successful replacement emits `media-updated`  
19. WaitingArea `media-updated` listener present  
20. HTTP Range 206  
21–22. LAN/offline: architecture assertions (no live multi-host soak)  
23. Temp `.tmp` cleanup after success  
24. No Supabase dependency on media route  
25. No changes to ticket/print/auth modules in this task

**Not claimed:** physical full-length 59–60 minute play-through on a Universal WAT screen.

---

## 14. Remaining limitations

- FFmpeg must be installed on the main server (or present under runtime video-tools); not shipped inside the Windows installer by default.
- Shared FFmpeg builds require sibling DLLs (already copied for this workspace runtime).
- One-hour encodes are CPU-heavy; concurrent large uploads are intentionally capped.
- Admin must upload while editing a display (or pass `previousMediaId`) for automatic apply; library-only uploads still need assignment/save if no apply fields are sent.
- Live multi-display and offline-WAN soaks should be confirmed once on hospital LAN hardware.
- Frontend rebuild completed; restart `npm run dev:peshawar` to pick up backend route changes + new FFmpeg env injection.

---

## 15. Exact development commands

```powershell
cd C:\Users\bader\Desktop\HITZQMS_IBCC_PESHAWAR_Source_v1.0.24

# Ensure FFmpeg tools exist (workspace runtime used for this fix)
# Prefer: .peshawar-dev\runtime\video-tools\ffmpeg.exe + ffprobe.exe (+ DLLs)
# Or:     C:\QMS-VideoTools\ffmpeg.exe + ffprobe.exe

# Keep cloud sync paused (default for Peshawar launcher)
# QMS_DISABLE_CLOUD_SYNC=1 in .peshawar-dev\runtime\supabase.env

# Rebuild UI (already done after this change; launcher also auto-builds when src newer)
cd frontend
npm run build
cd ..

# Start isolated Peshawar stack (HTTP 5100, PG 5434, runtime under .peshawar-dev)
npm run dev:peshawar

# Regression (automated media tests — not a physical 1-hour playback)
$env:QMS_RUNTIME_ROOT = "$PWD\.peshawar-dev\runtime"
$env:QMS_FFMPEG_PATH = "$PWD\.peshawar-dev\runtime\video-tools\ffmpeg.exe"
$env:QMS_FFPROBE_PATH = "$PWD\.peshawar-dev\runtime\video-tools\ffprobe.exe"
node tests/peshawarUniversalWatVideo.test.js
```

### Manual Universal WAT checklist (recommended on LAN)

1. Open Display Management → edit Universal layout display.  
2. Confirm FFmpeg tools warning is absent.  
3. Note current active video (Video A) playing on WAT.  
4. Upload Video B (any supported container, ≤ 60 minutes).  
5. Confirm A keeps playing during upload/processing.  
6. After “processed and applied”, all connected Universal WAT screens switch to B and loop.  
7. Disconnect WAN only; leave LAN up — playback must continue from `http://SERVER_LAN_IP:5100`.

---

## Final objective status

Administrators can upload a broad range of FFmpeg-decodable videos up to **60 minutes**. The QMS validates with FFprobe, normalizes to browser-compatible MP4 locally, serves via LAN Range streaming without internet/Supabase, loops continuously on Universal WAT, and replaces the active video only after successful processing while preserving the previous video on failure.
