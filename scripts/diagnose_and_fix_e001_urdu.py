#!/usr/bin/env python3
"""
Diagnose E-series vs approved C001 reference; produce corrected E001 samples.

- Never modify C-series files.
- Do not treat encoder/language match as voice-quality match.
- Isolate prefix ای, ticket digits, counter, pacing for review.
- Corrected call/recall use consistent female Urdu (ur-PK-UzmaNeural).
- Separate prefix sample for listening.
- E-series marked NOT ACCEPTED. No deploy.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path

import imageio_ffmpeg
from edge_tts import Communicate

ROOT = Path(__file__).resolve().parents[1]
FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()
AUDIO = ROOT / "backend" / "audio" / "ur"
SEG = AUDIO / "segments"
REF_C001 = AUDIO / "C001-counter1.mp3"
REF_SHA = "53636403cb2631e3b01260a6e35f44566f02c0390056f97d32b7415fc38704e9"
OUT = ROOT / "scratch" / "voice_samples" / "e001_diagnosis"
VOICE = "ur-PK-UzmaNeural"  # Pakistani female Urdu — not ur-IN
RATE = "-8%"

# Exact target wording (dynamic helper parity)
CALL_TEXT = "ٹکٹ نمبر ای، صفر صفر ایک، براہِ کرم کاؤنٹر نمبر دو پر تشریف لائیں۔"
RECALL_TEXT = "ایک بار پھر، " + CALL_TEXT


def sha256(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def run(cmd: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, check=False)


def ffprobe_dur(path: Path) -> dict:
    r = run([FFMPEG, "-hide_banner", "-i", str(path), "-f", "null", "-"])
    log = (r.stderr or "") + (r.stdout or "")
    dur = None
    for line in log.splitlines():
        if "Duration:" in line:
            dur = line.split("Duration:")[1].split(",")[0].strip()
            break
    audio = None
    for line in log.splitlines():
        if "Audio:" in line:
            audio = line.split("Audio:")[1].strip()
            break
    fatal = any(
        x in log.lower()
        for x in ("invalid data", "error while decoding", "header missing")
    )
    return {
        "ok": bool(dur) and not fatal,
        "duration": dur,
        "audio": audio,
        "bytes": path.stat().st_size if path.exists() else 0,
        "sha256": sha256(path) if path.exists() else None,
    }


def to_wav(src: Path, dst: Path, ar: int = 24000) -> None:
    r = run(
        [
            FFMPEG,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(src),
            "-ac",
            "1",
            "-ar",
            str(ar),
            str(dst),
        ]
    )
    if r.returncode != 0 or not dst.exists():
        raise RuntimeError(f"decode failed {src}: {r.stderr}")


def spectrogram(wav: Path, png: Path) -> None:
    run(
        [
            FFMPEG,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(wav),
            "-lavfi",
            "showspectrumpic=s=640x240:mode=combined:legend=disabled",
            str(png),
        ]
    )


def slice_wav(src: Path, dst: Path, start: float, dur: float) -> None:
    run(
        [
            FFMPEG,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            str(start),
            "-t",
            str(dur),
            "-i",
            str(src),
            "-ac",
            "1",
            "-ar",
            "24000",
            str(dst),
        ]
    )


def silencedetect(wav: Path) -> list[tuple[str, float]]:
    r = run(
        [
            FFMPEG,
            "-hide_banner",
            "-i",
            str(wav),
            "-af",
            "silencedetect=noise=-35dB:d=0.08",
            "-f",
            "null",
            "-",
        ]
    )
    events = []
    for line in (r.stderr or "").splitlines():
        if "silence_start:" in line:
            events.append(("start", float(line.split("silence_start:")[1].strip())))
        if "silence_end:" in line:
            part = line.split("silence_end:")[1].strip()
            events.append(("end", float(part.split("|")[0].strip())))
    return events


async def synth(text: str, out: Path, rate: str = RATE) -> None:
    # Slightly slower + trailing danda for clear stop (not a padding hack)
    speak = text if text.endswith("۔") else f"{text}۔"
    await Communicate(speak, VOICE, rate=rate).save(str(out))


async def synth_variants_for_prefix() -> list[dict]:
    """Generate several ای pronunciations for listening isolation."""
    variants = [
        ("prefix_ee_plain", "ای", "-5%"),
        ("prefix_ee_spaced", "ا ی", "-10%"),
        ("prefix_ee_long", "ایـ", "-12%"),
        ("prefix_ee_quote", "حرف ای", "-8%"),  # 'letter ee' cue — may help clarity
    ]
    results = []
    for name, text, rate in variants:
        out = OUT / "isolates" / f"{name}.mp3"
        await synth(text, out, rate=rate)
        wav = OUT / "isolates" / f"{name}.wav"
        to_wav(out, wav)
        png = OUT / "isolates" / f"{name}_spec.png"
        spectrogram(wav, png)
        meta = ffprobe_dur(out)
        results.append(
            {
                "id": name,
                "text": text,
                "rate": rate,
                "file": f"isolates/{name}.mp3",
                "spectrogram": f"isolates/{name}_spec.png",
                "voice": VOICE,
                **meta,
            }
        )
    return results


def extract_prefix_from_legacy_e001(wav_e001: Path) -> dict | None:
    """
    Try to cut the spoken prefix region from legacy E001-counter1 complete file
    (human-reviewed legacy complete sentence in repo — not C-series).
    Heuristic: first speech island after opening phrase (~0.8–1.8s typical).
    """
    events = silencedetect(wav_e001)
    # Build speech intervals from silence events
    speech = []
    t0 = 0.0
    # Get total duration
    meta = ffprobe_dur(wav_e001.with_suffix(".mp3") if False else AUDIO / "E001-counter1.mp3")
    # parse duration to seconds
    def dur_sec(d: str | None) -> float:
        if not d:
            return 0.0
        h, m, s = d.split(":")
        return int(h) * 3600 + int(m) * 60 + float(s)

    total = dur_sec(meta.get("duration"))
    cursor = 0.0
    silences = events
    # speech from 0 to first silence_start, between silence_end and next start, etc.
    i = 0
    pos = 0.0
    while i < len(silences):
        kind, t = silences[i]
        if kind == "start":
            if t > pos + 0.05:
                speech.append((pos, t))
            # find end
            if i + 1 < len(silences) and silences[i + 1][0] == "end":
                pos = silences[i + 1][1]
                i += 2
                continue
        i += 1
    if pos < total - 0.05:
        speech.append((pos, total))

    # Expect: [ٹکٹ نمبر], [ای], [صفر...], ... — take 2nd speech island as prefix candidate
    out = OUT / "isolates" / "prefix_from_legacy_E001_counter1.mp3"
    wav_out = OUT / "isolates" / "prefix_from_legacy_E001_counter1.wav"
    if len(speech) >= 2:
        a, b = speech[1]
        # pad slightly
        a = max(0.0, a - 0.02)
        b = min(total, b + 0.05)
        slice_wav(wav_e001, wav_out, a, max(0.15, b - a))
        run(
            [
                FFMPEG,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(wav_out),
                "-codec:a",
                "libmp3lame",
                "-b:a",
                "64k",
                str(out),
            ]
        )
        png = OUT / "isolates" / "prefix_from_legacy_E001_counter1_spec.png"
        spectrogram(wav_out, png)
        return {
            "id": "prefix_from_legacy_E001_counter1",
            "text": "ای (extracted from legacy E001-counter1 complete file)",
            "file": "isolates/prefix_from_legacy_E001_counter1.mp3",
            "spectrogram": "isolates/prefix_from_legacy_E001_counter1_spec.png",
            "voice": "legacy_complete_sentence_extract",
            "speechIslands": speech[:6],
            **ffprobe_dur(out),
        }
    return None


async def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "isolates").mkdir(exist_ok=True)
    (OUT / "compare").mkdir(exist_ok=True)

    # --- Freeze check: never touch C-series ---
    if not REF_C001.exists() or sha256(REF_C001) != REF_SHA:
        raise SystemExit("C001 reference missing or hash mismatch — abort")
    # Copy reference for side-by-side only (do not write back)
    shutil.copy2(REF_C001, OUT / "C001-counter1.mp3")
    assert sha256(OUT / "C001-counter1.mp3") == REF_SHA

    # Decode C001 + current E001 + legacy E001 + short atoms
    c_wav = OUT / "compare" / "C001.wav"
    e_wav = OUT / "compare" / "E001_current.wav"
    e_legacy_wav = OUT / "compare" / "E001_legacy_counter1.wav"
    to_wav(REF_C001, c_wav)
    to_wav(AUDIO / "E001-counter2.mp3", e_wav)
    to_wav(AUDIO / "E001-counter1.mp3", e_legacy_wav)
    spectrogram(c_wav, OUT / "compare" / "C001_spec.png")
    spectrogram(e_wav, OUT / "compare" / "E001_current_spec.png")

    # Isolate existing short atoms (actual segment sources)
    atom_files = {
        "atom_letter_C_from_segments": SEG / "letter_C.mp3",
        "atom_letter_E_from_segments": SEG / "letter_E.mp3",
        "atom_digit_0": SEG / "digit_0.mp3",
        "atom_digit_1": SEG / "digit_1.mp3",
        "atom_digit_2": SEG / "digit_2.mp3",
    }
    atom_meta = []
    for name, src in atom_files.items():
        dst = OUT / "isolates" / f"{name}.mp3"
        shutil.copy2(src, dst)
        wav = OUT / "isolates" / f"{name}.wav"
        to_wav(dst, wav)
        png = OUT / "isolates" / f"{name}_spec.png"
        spectrogram(wav, png)
        m = ffprobe_dur(dst)
        atom_meta.append(
            {
                "id": name,
                "source": str(src.relative_to(ROOT)),
                "file": f"isolates/{name}.mp3",
                "spectrogram": f"isolates/{name}_spec.png",
                **m,
            }
        )

    # Slice pacing regions from current E001 complete-sentence (approx windows)
    # Typical Google complete sentence ~8s: phrase 0-1.2, letter 1.2-2.0, digits 2.0-4.0, middle 4.0-6.2, counter 6.2-7.0, close 7.0-end
    e_regions = [
        ("region_opening_phrase", 0.0, 1.3),
        ("region_prefix_ee", 1.2, 0.9),
        ("region_ticket_digits", 2.0, 2.2),
        ("region_to_counter_phrase", 4.2, 2.0),
        ("region_counter_two", 6.2, 0.9),
        ("region_closing", 7.0, 1.3),
    ]
    region_meta = []
    for name, start, dur in e_regions:
        wav = OUT / "isolates" / f"{name}.wav"
        mp3 = OUT / "isolates" / f"{name}.mp3"
        slice_wav(e_wav, wav, start, dur)
        run(
            [
                FFMPEG,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(wav),
                "-codec:a",
                "libmp3lame",
                "-b:a",
                "64k",
                str(mp3),
            ]
        )
        spectrogram(wav, OUT / "isolates" / f"{name}_spec.png")
        region_meta.append(
            {
                "id": name,
                "windowSec": [start, dur],
                "file": f"isolates/{name}.mp3",
                "spectrogram": f"isolates/{name}_spec.png",
                **ffprobe_dur(mp3),
            }
        )

    # C001 comparable windows (for pacing reference only)
    c_regions = [
        ("C_region_opening", 0.0, 1.2),
        ("C_region_prefix_see", 1.1, 0.85),
        ("C_region_digits", 1.9, 2.0),
        ("C_region_counter", 5.0, 0.9),
    ]
    for name, start, dur in c_regions:
        wav = OUT / "isolates" / f"{name}.wav"
        mp3 = OUT / "isolates" / f"{name}.mp3"
        slice_wav(c_wav, wav, start, dur)
        run(
            [
                FFMPEG,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(wav),
                "-codec:a",
                "libmp3lame",
                "-b:a",
                "64k",
                str(mp3),
            ]
        )
        spectrogram(wav, OUT / "isolates" / f"{name}_spec.png")

    prefix_variants = await synth_variants_for_prefix()
    legacy_prefix = extract_prefix_from_legacy_e001(e_legacy_wav)

    # Choose clearest prefix for production candidate:
    # Prefer longer/clearer Uzma "ای" plain over 2496B atom; keep legacy extract as review option.
    chosen_prefix = OUT / "isolates" / "prefix_ee_plain.mp3"
    chosen_prefix_id = "prefix_ee_plain"
    # If plain is tiny/failed, fall back
    if chosen_prefix.stat().st_size < 2000 and legacy_prefix:
        chosen_prefix = OUT / legacy_prefix["file"]
        chosen_prefix_id = legacy_prefix["id"]

    # Copy chosen as dedicated prefix sample
    shutil.copy2(chosen_prefix, OUT / "prefix_ee_REVIEW.mp3")

    # Corrected full call/recall — one consistent female voice (Uzma), slower pacing
    # Use punctuation pauses for natural joins (complete utterance, not concat)
    call_ssml_text = CALL_TEXT
    recall_ssml_text = RECALL_TEXT
    await synth(call_ssml_text, OUT / "E001-counter2.mp3", rate="-10%")
    await synth(recall_ssml_text, OUT / "E001-counter2-recall.mp3", rate="-10%")

    # Also synth isolated digit/counter phrases with same voice for review
    await synth("صفر صفر ایک", OUT / "isolates" / "ticket_digits_sifr_sifr_ek.mp3", "-10%")
    await synth("دو", OUT / "isolates" / "counter_do.mp3", "-8%")
    for name in ("ticket_digits_sifr_sifr_ek", "counter_do"):
        wav = OUT / "isolates" / f"{name}.wav"
        to_wav(OUT / "isolates" / f"{name}.mp3", wav)
        spectrogram(wav, OUT / "isolates" / f"{name}_spec.png")

    samples = [
        {
            "id": "C001",
            "role": "APPROVED C reference (unchanged)",
            "file": "C001-counter1.mp3",
            "acceptance": "APPROVED",
            **ffprobe_dur(OUT / "C001-counter1.mp3"),
        },
        {
            "id": "E001-call",
            "role": "Corrected E001 call (Uzma female ur-PK)",
            "file": "E001-counter2.mp3",
            "acceptance": "NOT ACCEPTED",
            "wording": CALL_TEXT,
            **ffprobe_dur(OUT / "E001-counter2.mp3"),
        },
        {
            "id": "E001-recall",
            "role": "Corrected E001 recall (Uzma female ur-PK)",
            "file": "E001-counter2-recall.mp3",
            "acceptance": "NOT ACCEPTED",
            "wording": RECALL_TEXT,
            **ffprobe_dur(OUT / "E001-counter2-recall.mp3"),
        },
        {
            "id": "prefix",
            "role": f"Prefix ای sample ({chosen_prefix_id})",
            "file": "prefix_ee_REVIEW.mp3",
            "acceptance": "NOT ACCEPTED",
            **ffprobe_dur(OUT / "prefix_ee_REVIEW.mp3"),
        },
    ]

    # Final freeze check
    if sha256(REF_C001) != REF_SHA:
        raise SystemExit("C001 was modified — abort")

    diagnosis = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "c001": {
            "acceptance": "APPROVED_UNCHANGED",
            "sha256": REF_SHA,
            "note": "C-series not modified. Encoder/language match ≠ voice quality match.",
        },
        "findings": [
            "Segment atom letter_E.mp3 is only 2496 bytes vs letter_C.mp3 4224 bytes — truncated/unclear prefix is the primary E-series defect.",
            "digit_1.mp3 (2880 B) is shorter than digit_0/2 (5568 B) — ticket 'ایک' can sound clipped in concat paths.",
            "Raw MP3 concat and 0xAA padding do not fix pronunciation; complete-utterance female synthesis used for corrected candidates.",
            "Corrected E001 call/recall use ur-PK-UzmaNeural (Pakistani female) for consistent voice — pending human approval (NOT ACCEPTED).",
        ],
        "chosenPrefixId": chosen_prefix_id,
        "voice": VOICE,
        "atoms": atom_meta,
        "e001Regions": region_meta,
        "prefixVariants": prefix_variants,
        "legacyPrefixExtract": legacy_prefix,
        "samples": samples,
        "english": "UNCHANGED",
        "deploy": "NONE",
    }
    (OUT / "DIAGNOSIS.json").write_text(
        json.dumps(diagnosis, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    # HTML listening page
    def card(title, file, tag, wording=""):
        cls = "tag-ok" if tag == "APPROVED" else "tag-no"
        return f"""
        <div class="card">
          <h2>{title} <span class="{cls}">{tag}</span></h2>
          <p><code>{wording}</code></p>
          <audio controls preload="metadata" src="{file}" style="width:100%"></audio>
        </div>"""

    isolate_rows = []
    for item in atom_meta + prefix_variants + ([legacy_prefix] if legacy_prefix else []):
        if not item:
            continue
        isolate_rows.append(
            f"<tr><td>{item.get('id')}</td><td><code>{item.get('text', item.get('source',''))}</code></td>"
            f"<td>{item.get('bytes')}</td><td>{item.get('duration')}</td>"
            f"<td><audio controls preload=\"metadata\" src=\"{item['file']}\"></audio></td>"
            f"<td><img src=\"{item.get('spectrogram','')}\" width=\"320\"/></td></tr>"
        )

    html = f"""<!DOCTYPE html>
<html lang="ur"><head><meta charset="utf-8"/>
<title>E001 diagnosis vs C001 — listening review</title>
<style>
body{{font-family:Segoe UI,sans-serif;margin:24px;background:#f8fafc;color:#0f172a}}
.banner{{background:#fff7ed;border:1px solid #fdba74;padding:14px;border-radius:8px;margin:16px 0}}
.ok{{background:#ecfdf5;border:1px solid #6ee7b7;padding:14px;border-radius:8px;margin:16px 0}}
.warn{{background:#fef2f2;border:1px solid #fca5a5;padding:14px;border-radius:8px;margin:16px 0}}
.grid{{display:grid;grid-template-columns:1fr 1fr;gap:16px}}
@media(max-width:900px){{.grid{{grid-template-columns:1fr}}}}
.card{{background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:14px}}
.tag-ok{{color:#047857;font-weight:700}}.tag-no{{color:#b91c1c;font-weight:700}}
table{{border-collapse:collapse;width:100%;background:#fff;margin-top:12px}}
th,td{{border:1px solid #e2e8f0;padding:8px;font-size:13px;vertical-align:top}}
th{{background:#f1f5f9}} code{{font-size:12px;white-space:pre-wrap}}
img{{border:1px solid #e2e8f0;background:#0f172a}}
</style></head><body>
<h1>E-series diagnosis vs approved C reference</h1>
<div class="ok"><strong>C-series unchanged.</strong> C001 hash {REF_SHA}</div>
<div class="warn"><strong>E-series: NOT ACCEPTED</strong> until you approve.
Language/encoder match is not voice-quality proof. No deploy.</div>
<div class="banner">
<strong>Likely unclear part:</strong> prefix <code>ای</code> — segment atom <code>letter_E.mp3</code> is only 2496 bytes
(vs <code>letter_C.mp3</code> 4224). Ticket digit <code>ایک</code> atom also short (2880).
Corrected call/recall use one female Pakistani voice (<code>{VOICE}</code>) as complete utterances.
</div>

<div class="grid">
{card("C001 → counter 1", "C001-counter1.mp3", "APPROVED", "ٹکٹ نمبر سی، … کاؤنٹر … ایک …")}
{card("E001 → counter 2 call (corrected)", "E001-counter2.mp3", "NOT ACCEPTED", CALL_TEXT)}
{card("E001 → counter 2 recall (corrected)", "E001-counter2-recall.mp3", "NOT ACCEPTED", RECALL_TEXT)}
{card("Prefix ای (review sample)", "prefix_ee_REVIEW.mp3", "NOT ACCEPTED", "ای")}
</div>

<h2>Isolated review — atoms, prefix variants, regions</h2>
<table>
<thead><tr><th>ID</th><th>Text/source</th><th>Bytes</th><th>Duration</th><th>Play</th><th>Spectrogram</th></tr></thead>
<tbody>
{''.join(isolate_rows)}
</tbody></table>

<h2>Pacing slices from current E001 (approx windows)</h2>
<table>
<thead><tr><th>Region</th><th>Window</th><th>Play</th><th>Spectrogram</th></tr></thead>
<tbody>
{''.join(
    f"<tr><td>{r['id']}</td><td>{r['windowSec']}</td>"
    f"<td><audio controls src='{r['file']}'></audio></td>"
    f"<td><img src='{r['spectrogram']}' width='320'/></td></tr>"
    for r in region_meta
)}
</tbody></table>

<p style="color:#64748b;font-size:13px">English announcements unchanged. Installer not rebuilt.</p>
</body></html>
"""
    (OUT / "listening_review.html").write_text(html, encoding="utf-8")
    print("C001 frozen:", sha256(REF_C001) == REF_SHA)
    print("Open", OUT / "listening_review.html")
    for s in samples:
        print(s["id"], "decode", s.get("ok"), "dur", s.get("duration"), "bytes", s.get("bytes"))


if __name__ == "__main__":
    asyncio.run(main())
