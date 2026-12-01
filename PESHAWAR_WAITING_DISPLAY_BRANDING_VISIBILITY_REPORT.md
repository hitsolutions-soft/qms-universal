# Peshawar Waiting Display Branding Visibility Report

**Product:** HitzQMS IBCC Peshawar Branch 2  
**Version:** 1.0.24  
**Date:** 2026-11-03  
**Scope:** Standard Waiting Area Display organization logo + name prominence  
**Cloud sync:** Remained **PAUSED**  
**Branch 1 / `C:\ProgramData\HospitalQMS`:** Not modified  
**Branding DB records:** Not modified (existing settings logo/name reused)

---

## 1. Root cause

The standard Waiting Area TV header was intentionally compact for a “thin status bar” look:

| Element | Before | Effect at distance |
|---------|--------|--------------------|
| Header bar | `height: clamp(52px, 6.8vh, 64px)` | Too short for a large logo |
| Logo frame | `clamp(34px, 4vh, 42px)` square | ~36–42px on 1080p TVs |
| Logo `<img>` | Inline `height: 36px` | Forced tiny rendering |
| Organization title | `clamp(1rem, 1.4vw, 1.35rem)` (~16–22px) | Unreadable across a waiting room |
| Global height media query | Forced `.tv-hospital-title { font-size: 1.1rem !important }` at `max-height: 768px` | Crushed branding on common 1366×768 TVs |

Ticket numbers remained large; branding did not. Data source was already correct (`settings.hospitalLogo` / display title) — only presentation was undersized.

---

## 2. Components and CSS files modified

| File | Change |
|------|--------|
| `frontend/src/styles/WaitingArea.css` | Enlarged header, logo, title/subtitle; `object-fit: contain`; 2-line clamp for long names; 4K / ≤1366 tweaks |
| `frontend/src/styles/global.css` | Height-constrained overrides no longer force 1.1rem title; scoped waiting-area logo scaling |
| `frontend/src/pages/WaitingArea.js` | Removed inline 36px logo; CSS class + larger fallback icon; `tv-logo-fallback` when no logo |
| `tests/peshawarWaitingDisplayBrandingVisibility.test.js` | Added static regression suite |
| `PESHAWAR_WAITING_DISPLAY_BRANDING_VISIBILITY_REPORT.md` | This report |

**Not modified:** Universal WAT video branding (`UniversalDisplay.css`), Admin Dashboard, ticket/Socket/auth logic, organization branding database records.

---

## 3. Before-and-after dimensions (approx. on 1920×1080)

| Element | Before | After |
|---------|--------|-------|
| Header min height | ~52–64px | `clamp(96px, 14vh, 168px)` (~140–150px typical) |
| Logo height | ~36–42px | `clamp(80px, 11.5vmin, 150px)` (~110–125px typical) |
| Logo max width | square box | up to `clamp(120px, 22vw, 280px)` with `object-fit: contain` |
| Organization name | ~16–22px | `clamp(1.75rem, 2.9vw + 0.6rem, 3.75rem)` (~48–58px typical) |
| Title weight | 800 | 900 |
| Long names | single-line ellipsis | up to 2 lines (`line-clamp: 2`) |

Fallback (missing logo): blue tile sized to the same logo clamp with a larger `Building2` icon.

---

## 4. Responsive behavior

Uses `clamp()` / `vmin` / `vw` rather than a single hard-coded size:

| Resolution | Expected branding behavior |
|------------|----------------------------|
| 1366×768 | Logo ~64–96px (height media query); title ~1.45–2.35rem; date text hidden to free width |
| 1600×900 | Mid-range clamp values |
| 1920×1080 | Target band: logo ~100–150px, title ~42–60px |
| 2560×1440 | Larger logo/title via `min-width: 2560px` rule |
| 3840×2160 | Title up to ~4.5rem; logo up to ~180px |

Aspect ratio preserved with `object-fit: contain` (square and landscape logos). Overflow clipped with ellipsis / line-clamp — no layout blowout of the now-serving grid (`flex: 1` main area unchanged).

Theme colors continue to use `--wa-title` / `--wa-subtitle` from `appearance-themes.css` for contrast.

---

## 5. Build results

```text
node tests/peshawarWaitingDisplayBrandingVisibility.test.js
→ 8 passed, 0 failed

cd frontend && npm run build
→ exit 0 (production build completed; existing eslint warnings only, 0 errors)
```

Restart `npm run dev:peshawar` (or reload the waiting display) to pick up the new `frontend/build` assets.

---

## 6. Tests performed

| Test | Result |
|------|--------|
| Static CSS/JS branding regression (8 assertions) | Pass |
| Frontend production build | Pass |
| Hardcoded IBCC logo/name check | Pass (still uses settings) |
| Long-name CSS (`line-clamp: 2`) | Present |
| Missing-logo fallback class | Present |
| Square/landscape logo `object-fit: contain` | Present |
| Theme variables retained | Pass (CSS vars unchanged) |
| Automated browser screenshots before/after | **Not captured** (no screenshot harness in this run) |

Manual visual confirmation recommended on a live waiting URL at `http://localhost:5100/#/waiting/...` after restart.

---

## 7. Screenshots

No automated before/after screenshots were generated in this session. Visual compare after restart:

1. Open a standard (non-Universal) Waiting Area display.  
2. Confirm logo ~hand-sized on a 1080p TV and organization name readable from the back of the room.  
3. Confirm giant now-serving ticket number remains the dominant queue signal.

---

## 8. Remaining limitations

- Universal WAT video-pane hospital chip (`UniversalDisplayLayout`) was intentionally left unchanged; this task targeted the **standard Waiting Area** header.
- Extremely long organization names still truncate after two lines.
- Very short viewport heights (≤600px) reduce branding again so ticket content remains usable — appropriate for rare constrained windows, not primary TV mounts.
- Live multi-resolution TV soak and photographic before/after still depend on on-site verification.

---

## Final objective status

Organization logo and hospital name on the Waiting Area Display are substantially larger and distant-readable via responsive CSS, without changing branding data, queue logic, or Branch 1 / cloud sync configuration.
