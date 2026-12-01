# IBCC Peshawar — UWAT Branch 1 Style Implementation

**Branch:** IBCC Peshawar (Branch 2)  
**Source:** `HITZQMS_IBCC_PESHAWAR_Source_v1.0.24`  
**Reference:** `BRANCH1_UWAT_STYLE_REFERENCE_v1.0.21` + live Branch 1 screenshots  
**Scope:** Universal Waiting Area Display (UWAT) only  

---

## 1. Goal

Update Branch 2’s Universal Waiting Area Display to match Branch 1’s presentation:

- Landscape: **75% advertisement / 25% queue**
- Portrait: **75% / 25% stacked vertically**
- Large readable ticket numbers and counter labels
- Responsive queue cards without clipped text
- Keep IBCC Peshawar branding, Branch 2 settings, video recovery, announcements, Socket.IO
- Do **not** replace the frontend with Branch 1’s compiled bundle
- Do **not** change admin, dispenser, or counter screens

---

## 2. Active UWAT Mapping

| Piece | Path / route |
|---|---|
| React layout | `frontend/src/components/UniversalDisplayLayout.js` |
| Host page | `frontend/src/pages/WaitingArea.js` |
| Stylesheet | `frontend/src/styles/UniversalDisplay.css` |
| Branch 2 prefs overlay | `frontend/src/styles/ClientFixes.css` |
| Routes | `/#/waiting/:displayId?`, `/#/waiting-area/:displayId?` |
| Activation | Display `type` / `settings.layout` = `universal` |

Compiled Branch 1 CSS/JS under `BRANCH1_UWAT_STYLE_REFERENCE_v1.0.21/compiled-reference/` was used only for appearance reference.

---

## 3. Files Changed

| File | Change |
|---|---|
| `frontend/src/styles/UniversalDisplay.css` | Baked in 75/25 grid, portrait stack, large wrapping tickets/badges, Branch 1 chrome styles |
| `frontend/src/styles/ClientFixes.css` | Removed duplicate UWAT layout rules; kept dept-label hide preference and non-UWAT fixes |
| `frontend/src/components/UniversalDisplayLayout.js` | Matched Branch 1 DOM structure (LIVE QUEUE header, empty copy, signage pill, upcoming-only footer) |
| `frontend/src/pages/WaitingArea.js` | Passes `organizationName` / display title into UWAT; comment 75/25 |

Frontend rebuild output: `frontend/build/` (CRA hashed `main.*.js` / `main.*.css`).

---

## 4. Layout Rules Applied

From `UWAT-only-layout.css` (v1.0.21):

```css
/* Landscape */
.universal-display-root {
  display: grid;
  grid-template-columns: minmax(0, 3fr) minmax(0, 1fr); /* 75% / 25% */
}

/* Portrait */
@media (orientation: portrait) {
  .universal-display-root {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(0, 3fr) minmax(0, 1fr);
  }
}
```

Also:

- Queue section uses `container-type: inline-size` for `cqw`-based ticket sizing
- Queue list scrolls / paginates so all serving entries remain accessible
- Ticket cards: wrapping counter badges, large ticket numbers, `overflow-wrap: anywhere`

---

## 5. UI Structure Matched to Branch 1 Photos

### Video panel (~75%)

- Org logo + **IBCC Peshawar Branch** title
- Fullscreen toggle only (clock / live moved to queue)
- Placeholder: TV icon, org name, subtitle, pill **“Information & Digital Signage Screen”**
- Error banner text unchanged when ad stream fails
- Video loop / stall recovery helpers unchanged

### Queue panel (~25%)

- Header row: red **LIVE QUEUE** badge + clock
- Title: **NOW SERVING** (+ `1/N` pagination when needed)
- Empty state:
  - **Waiting for Next Call**
  - *Counters across all departments are currently preparing for the next ticket.*
- Serving cards:
  - `COUNTER N` badge
  - Large ticket number
  - Highlight alert: *Proceed to Counter N*
- Footer only: **UPCOMING TICKETS** / `N WAITING` / pills (or **Queue clear**)
- Removed from UWAT chrome (to match reference photos):
  - Recently Called
  - Other Departments

---

## 6. Preserved Branch 2 Behavior

| Area | Status |
|---|---|
| IBCC Peshawar org name / logo | Kept (`organizationName` + settings) |
| Department labels on cards | Still **hidden** via `ClientFixes.css` (current Branch 2 preference; v1.0.21 reference shows labels but was not used to flip visibility) |
| Video looping / recovery | Unchanged (`advertisementRecovery` helpers) |
| Announcements / audio enable banner | Unchanged |
| Live Socket.IO indicator | Unchanged (badge now labeled LIVE QUEUE) |
| Ticket / printing / auth / DB / Supabase | Untouched |
| Admin / dispenser / counter CSS | Untouched (counter brand sizing kept in `ClientFixes.css`) |
| Branch 1 backend / credentials / BAT installers | Not used |

---

## 7. Verification Notes

Checked in browser against local Peshawar dev (`port 5100`, display `WAIT-01`):

| Check | Result |
|---|---|
| Landscape 75/25 | Measured (~75% / 25%) |
| Empty queue chrome vs Branch 1 photo | Matched structure |
| Serving cards (DOM mock) | Large tickets + counter badges |
| Ten counters | Queue list scroll / pagination path intact |
| Long ticket / long counter label | Wrapping; cards stay readable |
| LIVE Socket badge | Connected (`LIVE QUEUE`) |
| Portrait 75/25 vertical | Measured; upcoming footer kept compact |
| Real advertisement video loop | **Not tested** — WAIT-01 had no `videoUrl` / `mediaId` |
| Real counter call → live UWAT update | **Not fully tested** — layout verified with mocks |
| Exact parity with current live Branch 1 | **Not claimed** — matched v1.0.21 CSS + provided photos |

Screenshots folder: `uwat-verify-screenshots/`  
Key shot: `uwat-matched-landscape-empty.png`

---

## 8. How to Open UWAT

1. Run Peshawar isolated dev (`npm run dev:peshawar`).
2. Open a registered universal display link, e.g.  
   `http://127.0.0.1:5100/#/waiting/<viewToken-or-displayId>`
3. Confirm display settings: `layout` / type = **universal**.

---

## 9. Out of Scope

- Replacing Branch 2 frontend with Branch 1 compiled bundle
- Copying Branch 1 backend, ports, credentials, or database
- Dispenser CSS changes
- Admin / operator / patient-counter screen redesign
- Assuming later Branch 1 changes beyond v1.0.21 + the provided screenshots
