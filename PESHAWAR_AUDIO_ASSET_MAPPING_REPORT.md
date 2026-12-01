# IBCC Peshawar — Urdu Audio Asset Mapping Report

**Source pack:** `backend/audio/new_ur`  
**Runtime dir:** `backend/audio/ur/segments`  
**Machine manifest:** `backend/audio/ur/segments/AUDIO_ASSET_MANIFEST.json`

---

## 1. Announcement sequence (compositional)

Exact order used by `composeFromLocalSegments`:

1. *(recall only)* `phrase_once_again.mp3`
2. `phrase_ticket_number.mp3`
3. `letter_{PREFIX}.mp3` for each ticket letter (e.g. E → `letter_E.mp3`)
4. `digit_{N}.mp3` for each ticket digit (**leading zeros preserved**)
5. `phrase_to_counter.mp3`
6. `digit_{N}.mp3` for each counter digit
7. `phrase_tashreef.mp3`

**Strict rule:** Ticket prefix E never selects `letter_A.mp3`. Missing atoms fail the compose with an explicit reason; they do not fall back to another ticket’s complete-sentence recording.

---

## 2. Source → runtime mapping

| Logical key | Category | Source file | Runtime file | Notes |
|---|---|---|---|---|
| letter_A … letter_Z | letter | `new_ur/Letters/{A-Z}.mp3` | `ur/segments/letter_{A-Z}.mp3` | Exact prefix atoms |
| digit_0 … digit_9 | digit | `new_ur/Numbers/{0-9}.mp3` | `ur/segments/digit_{0-9}.mp3` | Digit-by-digit |
| phrase_ticket_number | phrase | `new_ur/Phrases/Ticket-number.mp3` | `phrase_ticket_number.mp3` | Opening |
| phrase_to_counter | phrase | `new_ur/Phrases/please-counter-number.mp3` | `phrase_to_counter.mp3` | Middle |
| phrase_tashreef | phrase | `new_ur/Phrases/proceed.mp3` | `phrase_tashreef.mp3` | Closing |
| phrase_once_again | phrase | *(not in new_ur)* | `phrase_once_again.mp3` | Restored from prior packaged pack for recalls |

---

## 3. Intentionally unused source assets

| Asset | Reason |
|---|---|
| `new_ur/Numbers/10.mp3` | Runtime speaks counters digit-by-digit (`1`+`0`) |
| `new_ur/Samples/*` | Reference demos only — not installed into runtime |

---

## 4. Complete-sentence legacy library

`backend/config/audioEligibilityManifest.json` still lists many legacy `*-counter*.mp3` files.

**Policy now:**

1. Prefer segment composition when atoms exist.  
2. If a complete-sentence file is considered, its SHA must be **unique to that ticket**.  
3. Cloned SHAs shared by A001 and E001 (etc.) are **rejected** and logged.

Proven clone example (packaged dist audio):

| File | SHA256 (prefix) | Problem |
|---|---|---|
| A001-counter1.mp3 | `7347587C1D4719…` | Canonical A content |
| E001-counter1.mp3 | `7347587C1D4719…` | **Same bytes — must never play for E** |

---

## 5. Packaging

| Path | Packaged? |
|---|---|
| `backend/audio/ur/segments/**` | Yes (runtime) |
| `backend/audio/ur/*.mp3` composed cache | Yes if present |
| `backend/audio/new_ur/**` | **No** (excluded; sync into `ur/segments` before release) |
| `*_backup*` folders | No |

Re-sync before release:

```bash
npm run audio:sync-new-ur
```

---

## 6. Preservation statement

User-supplied Urdu recordings in `new_ur` were **not** regenerated, translated, or replaced. They were mapped into the existing runtime naming scheme required by the composer.
