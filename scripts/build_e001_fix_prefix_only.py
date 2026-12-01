#!/usr/bin/env python3
"""
Fix only the unclear ای prefix for E001, matching C001 voice family + natural pacing.

- C-series untouched
- No UzmaNeural
- No whole-announcement slowdown
- Samples written only under scratch/
- Production backend/audio unchanged (except we never write there)
- E-series NOT ACCEPTED until human approval
"""
from __future__ import annotations

import hashlib
import json
import subprocess
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import imageio_ffmpeg

ROOT = Path(__file__).resolve().parents[1]
FFMPEG = imageio_ffmpeg.get_ffmpeg_exe()
AUDIO = ROOT / "backend" / "audio" / "ur"
SEG = AUDIO / "segments"
REF = AUDIO / "C001-counter1.mp3"
REF_SHA = "53636403cb2631e3b01260a6e35f44566f02c0390056f97d32b7415fc38704e9"
OUT = ROOT / "scratch" / "voice_samples" / "e001_prefix_fix"
LEGACY_E001 = AUDIO / "E001-counter1.mp3"

# Same atoms as waiting-display compose, except letter_E replaced
CALL_ATOMS = [
    "phrase_ticket_number.mp3",
    "LETTER_E_FIXED",  # placeholder
    "digit_0.mp3",
    "digit_0.mp3",
    "digit_1.mp3",
    "phrase_to_counter.mp3",
    "digit_2.mp3",
    "phrase_tashreef.mp3",
]


def sha256(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def run(cmd: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True)


def dur_sec(path: Path) -> float:
    r = run([FFMPEG, "-hide_banner", "-i", str(path), "-f", "null", "-"])
    log = r.stderr or ""
    for line in log.splitlines():
        if "Duration:" in line:
            d = line.split("Duration:")[1].split(",")[0].strip()
            h, m, s = d.split(":")
            return int(h) * 3600 + int(m) * 60 + float(s)
    return 0.0


def to_wav(src: Path, dst: Path) -> None:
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
            "24000",
            str(dst),
        ]
    )
    if r.returncode != 0 or not dst.exists():
        raise RuntimeError(f"decode failed: {src}\n{r.stderr}")


def wav_to_mp3(wav: Path, mp3: Path) -> None:
    r = run(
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
            "-ar",
            "24000",
            "-ac",
            "1",
            str(mp3),
        ]
    )
    if r.returncode != 0:
        raise RuntimeError(r.stderr)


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
            "showspectrumpic=s=640x200:mode=combined:legend=disabled",
            str(png),
        ]
    )


def fetch_google_ur(text: str) -> bytes:
    """Same Google tl=ur family as original C001 segment lineage (NOT Uzma)."""
    q = urllib.parse.quote(text)
    url = f"https://translate.google.com/translate_tts?ie=UTF-8&q={q}&tl=ur&client=tw-ob"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=15) as resp:
        data = resp.read()
    if len(data) < 800:
        raise RuntimeError(f"Google tl=ur too small for {text!r}: {len(data)}")
    return data


def silence_wav(dst: Path, seconds: float = 0.06) -> None:
    """Short natural gap — not a slowed announcement."""
    r = run(
        [
            FFMPEG,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-t",
            str(seconds),
            "-i",
            "anullsrc=r=24000:cl=mono",
            str(dst),
        ]
    )
    if r.returncode != 0:
        raise RuntimeError(r.stderr)


def concat_wavs_fixed(wavs: list[Path], out_wav: Path) -> None:
    cmd = [FFMPEG, "-y", "-hide_banner", "-loglevel", "error"]
    labels = []
    for i, w in enumerate(wavs):
        cmd += ["-i", str(w)]
        labels.append(f"[{i}:a]")
    cmd += [
        "-filter_complex",
        f"{''.join(labels)}concat=n={len(wavs)}:v=0:a=1[a]",
        "-map",
        "[a]",
        str(out_wav),
    ]
    r = run(cmd)
    if r.returncode != 0 or not out_wav.exists():
        raise RuntimeError(r.stderr)


def speech_islands(wav: Path) -> list[tuple[float, float]]:
    r = run(
        [
            FFMPEG,
            "-hide_banner",
            "-i",
            str(wav),
            "-af",
            "silencedetect=noise=-32dB:d=0.07",
            "-f",
            "null",
            "-",
        ]
    )
    log = r.stderr or ""
    total = dur_sec(wav)
    events: list[tuple[str, float]] = []
    for line in log.splitlines():
        if "silence_start:" in line:
            events.append(("start", float(line.split("silence_start:")[1].strip())))
        if "silence_end:" in line:
            t = float(line.split("silence_end:")[1].split("|")[0].strip())
            events.append(("end", t))
    islands = []
    pos = 0.0
    i = 0
    while i < len(events):
        kind, t = events[i]
        if kind == "start":
            if t > pos + 0.04:
                islands.append((pos, t))
            if i + 1 < len(events) and events[i + 1][0] == "end":
                pos = events[i + 1][1]
                i += 2
                continue
        i += 1
    if pos < total - 0.04:
        islands.append((pos, total))
    return islands


def slice_wav(src: Path, dst: Path, start: float, length: float) -> None:
    r = run(
        [
            FFMPEG,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            str(max(0.0, start)),
            "-t",
            str(length),
            "-i",
            str(src),
            "-ac",
            "1",
            "-ar",
            "24000",
            str(dst),
        ]
    )
    if r.returncode != 0:
        raise RuntimeError(r.stderr)


def rms_approx(wav: Path) -> float:
    """Rough energy via ffmpeg volumedetect."""
    r = run(
        [
            FFMPEG,
            "-hide_banner",
            "-i",
            str(wav),
            "-af",
            "volumedetect",
            "-f",
            "null",
            "-",
        ]
    )
    for line in (r.stderr or "").splitlines():
        if "mean_volume:" in line:
            return float(line.split("mean_volume:")[1].split("dB")[0].strip())
    return -99.0


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "listen").mkdir(exist_ok=True)

    if sha256(REF) != REF_SHA:
        raise SystemExit("C001 hash mismatch — abort")
    # Side-by-side copy only (scratch)
    (OUT / "C001-counter1.mp3").write_bytes(REF.read_bytes())

    # --- Listen/compare atoms ---
    letter_c = SEG / "letter_C.mp3"
    letter_e = SEG / "letter_E.mp3"
    work = OUT / "listen"
    to_wav(letter_c, work / "atom_C.wav")
    to_wav(letter_e, work / "atom_E.wav")
    spectrogram(work / "atom_C.wav", work / "atom_C_spec.png")
    spectrogram(work / "atom_E.wav", work / "atom_E_spec.png")

    diagnosis = {
        "atom_C_sec": round(dur_sec(letter_c), 3),
        "atom_E_sec": round(dur_sec(letter_e), 3),
        "atom_C_bytes": letter_c.stat().st_size,
        "atom_E_bytes": letter_e.stat().st_size,
        "atom_C_mean_db": rms_approx(work / "atom_C.wav"),
        "atom_E_mean_db": rms_approx(work / "atom_E.wav"),
        "unclear": "prefix ای — letter_E atom is shorter/weaker than letter_C; digits/counter/phrases kept from C001 segment family",
    }

    # Listening finding: stock letter_E is short AND weak (unclear ای).
    # Isolated Google "ای" is also truncated. Full carrier island "ای صفر" bleeds into صفر (س).
    # Fix: take vowel-only onset of Google tl=ur carrier «ای صفر» (~0.26s) + short afade,
    # then loudness-match letter_C. No tempo slowdown. Not UzmaNeural.
    c_db = diagnosis["atom_C_mean_db"]

    carrier_mp3 = work / "carrier_ee_zero.mp3"
    carrier_mp3.write_bytes(fetch_google_ur("ای صفر"))
    to_wav(carrier_mp3, work / "carrier_ee_zero.wav")
    spectrogram(work / "carrier_ee_zero.wav", work / "carrier_ee_zero_spec.png")
    islands = speech_islands(work / "carrier_ee_zero.wav")
    if not islands:
        raise SystemExit("No speech islands in carrier ای صفر")
    a, b = islands[0]
    # Cut before صفر sibilant; fade out so join is natural (not whole-utterance slowdown)
    vowel_start = max(0.0, a - 0.01)
    vowel_len = 0.26
    raw = work / "prefix_ee_raw.wav"
    r = run(
        [
            FFMPEG,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            str(vowel_start),
            "-t",
            str(vowel_len),
            "-i",
            str(work / "carrier_ee_zero.wav"),
            "-af",
            "afade=t=out:st=0.18:d=0.08",
            "-ac",
            "1",
            "-ar",
            "24000",
            str(raw),
        ]
    )
    if r.returncode != 0:
        raise RuntimeError(r.stderr)
    p_db = rms_approx(raw)
    gain = max(-6.0, min(12.0, c_db - p_db))
    prefix_wav = OUT / "prefix_ee.wav"
    r = run(
        [
            FFMPEG,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(raw),
            "-af",
            f"volume={gain}dB",
            "-ac",
            "1",
            "-ar",
            "24000",
            str(prefix_wav),
        ]
    )
    if r.returncode != 0:
        raise RuntimeError(r.stderr)
    prefix_out = OUT / "prefix_ee.mp3"
    wav_to_mp3(prefix_wav, prefix_out)
    spectrogram(prefix_wav, OUT / "prefix_ee_spec.png")

    best_name = "google_tl_ur_ee_vowel_from_carrier"
    best_sec = dur_sec(prefix_out)
    best_db = rms_approx(prefix_wav)

    g_alone = work / "prefix_ee_google_tl_ur.mp3"
    g_alone.write_bytes(fetch_google_ur("ای"))
    to_wav(g_alone, work / "prefix_ee_google_tl_ur.wav")

    diagnosis["prefixChoice"] = {
        "chosen": best_name,
        "sec": round(best_sec, 3),
        "mean_db": best_db,
        "gain_db": round(gain, 2),
        "carrier": "ای صفر",
        "slice": {
            "start": vowel_start,
            "len": vowel_len,
            "afade_out": "st=0.18:d=0.08",
            "carrierIsland": [a, b, b - a],
        },
        "rejected": {
            "stock_letter_E": {
                "sec": diagnosis["atom_E_sec"],
                "mean_db": diagnosis["atom_E_mean_db"],
                "reason": "short/weak — unclear ای",
            },
            "google_tl_ur_ee_alone": {
                "sec": round(dur_sec(g_alone), 3),
                "mean_db": rms_approx(work / "prefix_ee_google_tl_ur.wav"),
                "reason": "isolated ای truncated (~0.15s active)",
            },
            "full_carrier_island": {
                "reason": "bleeds into صفر (س fricative) — not isolated ای",
            },
        },
        "voiceFamily": "Google tl=ur — same family as C001 atoms — NOT UzmaNeural",
        "pacingNote": "volume + short afade only; no whole-announcement tempo change",
    }

    # Build call/recall at natural pacing: original atoms + fixed E, ~60ms gaps (not slowed)
    def build_announcement(out_mp3: Path, with_recall: bool) -> dict:
        wavs: list[Path] = []
        sil = work / "_sil.wav"
        silence_wav(sil, 0.06)
        order = []
        if with_recall:
            # recall intro from same Google tl=ur family (short phrase only)
            once = work / "once_again.mp3"
            if not once.exists():
                once.write_bytes(fetch_google_ur("ایک بار پھر"))
            order.append(once)
        for atom in CALL_ATOMS:
            if atom == "LETTER_E_FIXED":
                order.append(prefix_out)
            else:
                order.append(SEG / atom)
        # decode each to wav and interleave short silence
        decoded = []
        for i, src in enumerate(order):
            w = work / f"_part_{'r' if with_recall else 'c'}_{i}.wav"
            to_wav(src, w)
            decoded.append(w)
        chain: list[Path] = []
        for i, w in enumerate(decoded):
            chain.append(w)
            if i < len(decoded) - 1:
                chain.append(sil)
        joined = work / ("_joined_recall.wav" if with_recall else "_joined_call.wav")
        concat_wavs_fixed(chain, joined)
        wav_to_mp3(joined, out_mp3)
        return {
            "file": out_mp3.name,
            "durationSec": round(dur_sec(out_mp3), 3),
            "bytes": out_mp3.stat().st_size,
            "sha256": sha256(out_mp3),
            "parts": [p.name for p in order],
        }

    call_meta = build_announcement(OUT / "E001-counter2.mp3", with_recall=False)
    recall_meta = build_announcement(OUT / "E001-counter2-recall.mp3", with_recall=True)

    if sha256(REF) != REF_SHA:
        raise SystemExit("C001 modified — abort")

    c001_sec = dur_sec(REF)
    manifest = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "c001": {
            "acceptance": "APPROVED_UNCHANGED",
            "sha256": REF_SHA,
            "durationSec": round(c001_sec, 3),
        },
        "listeningFinding": diagnosis,
        "method": {
            "changedOnly": "prefix ای (letter_E replacement)",
            "unchangedAtoms": [
                "phrase_ticket_number",
                "digit_0",
                "digit_1",
                "phrase_to_counter",
                "digit_2",
                "phrase_tashreef",
            ],
            "pacing": "natural ~60ms joins; no whole-utterance rate slowdown",
            "voice": "C001 segment family (Google tl=ur) — not UzmaNeural",
            "productionAudio": "UNCHANGED",
            "english": "UNCHANGED",
            "deploy": "NONE",
        },
        "samples": {
            "prefix": {
                "file": "prefix_ee.mp3",
                "acceptance": "NOT ACCEPTED",
                "chosen": diagnosis["prefixChoice"]["chosen"],
                "sec": diagnosis["prefixChoice"]["sec"],
                "mean_db": diagnosis["prefixChoice"]["mean_db"],
                "gain_db": diagnosis["prefixChoice"].get("gain_db"),
            },
            "call": {**call_meta, "acceptance": "NOT ACCEPTED"},
            "recall": {**recall_meta, "acceptance": "NOT ACCEPTED"},
        },
        "pacingCompare": {
            "C001_sec": round(c001_sec, 3),
            "E001_call_sec": call_meta["durationSec"],
            "note": "E001 may be slightly longer only due to clearer ای atom, not artificial slowdown",
        },
    }
    (OUT / "MANIFEST.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    html = f"""<!DOCTYPE html>
<html lang="ur"><head><meta charset="utf-8"/>
<title>E001 prefix-only fix — listening approval</title>
<style>
body{{font-family:Segoe UI,sans-serif;margin:24px;background:#f8fafc;color:#0f172a}}
.ok{{background:#ecfdf5;border:1px solid #6ee7b7;padding:12px;border-radius:8px}}
.warn{{background:#fff7ed;border:1px solid #fdba74;padding:12px;border-radius:8px;margin:12px 0}}
.grid{{display:grid;grid-template-columns:1fr 1fr;gap:14px}}
@media(max-width:900px){{.grid{{grid-template-columns:1fr}}}}
.card{{background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:12px}}
.tag-ok{{color:#047857;font-weight:700}}.tag-no{{color:#b91c1c;font-weight:700}}
code{{font-size:12px;white-space:pre-wrap}}
img{{max-width:100%;border:1px solid #e2e8f0}}
</style></head><body>
<h1>E001 — fix only unclear ای (C001 voice family)</h1>
<div class="ok">C-series preserved. Production audio / English unchanged. No deploy.</div>
<div class="warn">
<strong>Listening finding:</strong> unclear part is prefix <code>ای</code>
(stock <code>letter_E.mp3</code> {diagnosis['atom_E_sec']}s / {diagnosis['atom_E_bytes']}B
vs <code>letter_C</code> {diagnosis['atom_C_sec']}s / {diagnosis['atom_C_bytes']}B).<br/>
Digits, counter, and phrases kept from the same segment set as C001.
<strong>Not UzmaNeural.</strong> Not whole-announcement slowdown.<br/>
Chosen prefix: <code>{best_name}</code> ({best_sec:.2f}s, gain {gain:.1f} dB — vowel-only from carrier «ای صفر», no tempo slowdown).<br/>
<strong>E-series: NOT ACCEPTED</strong> until you approve.
</div>
<div class="grid">
  <div class="card"><h2>C001 reference <span class="tag-ok">APPROVED</span></h2>
    <p>{c001_sec:.2f}s natural pacing</p>
    <audio controls src="C001-counter1.mp3" style="width:100%"></audio>
  </div>
  <div class="card"><h2>Isolated ای <span class="tag-no">NOT ACCEPTED</span></h2>
    <p>Replacement prefix only — single syllable</p>
    <audio controls src="prefix_ee.mp3" style="width:100%"></audio>
    <img src="prefix_ee_spec.png" alt="prefix spectrogram"/>
  </div>
  <div class="card"><h2>E001 → counter 2 call <span class="tag-no">NOT ACCEPTED</span></h2>
    <p>{call_meta['durationSec']}s — only ای swapped; natural joins</p>
    <audio controls src="E001-counter2.mp3" style="width:100%"></audio>
  </div>
  <div class="card"><h2>E001 → counter 2 recall <span class="tag-no">NOT ACCEPTED</span></h2>
    <p>{recall_meta['durationSec']}s</p>
    <audio controls src="E001-counter2-recall.mp3" style="width:100%"></audio>
  </div>
</div>
<h2>Atom compare (stock)</h2>
<div class="grid">
  <div class="card"><h3>letter_C (clearer reference atom)</h3>
    <audio controls src="listen/atom_C.wav"></audio><img src="listen/atom_C_spec.png"/></div>
  <div class="card"><h3>letter_E (unclear stock atom)</h3>
    <audio controls src="listen/atom_E.wav"></audio><img src="listen/atom_E_spec.png"/></div>
</div>
</body></html>"""
    (OUT / "listening_review.html").write_text(html, encoding="utf-8")

    print("C001 frozen:", sha256(REF) == REF_SHA)
    print("Unclear part: prefix ای (letter_E short/weak)")
    print("Chosen prefix:", best_name, f"{best_sec:.2f}s")
    print("Call", call_meta["durationSec"], "s | Recall", recall_meta["durationSec"], "s")
    print("C001 pacing ref", round(c001_sec, 2), "s")
    print("Open", OUT / "listening_review.html")


if __name__ == "__main__":
    main()
