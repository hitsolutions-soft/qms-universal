#!/usr/bin/env python3
"""
Regenerate Urdu announcement segments with a consistent Pakistani female voice.

Voice: Microsoft Edge neural ur-PK-UzmaNeural (Urdu Pakistan — NOT ur-IN / Hindi).
Backs up prior segments, then writes MP3 atoms used by composeFromLocalSegments.

Pronunciation remains NOT ACCEPTED until human listening approval.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import shutil
from datetime import datetime, timezone
from pathlib import Path

from edge_tts import Communicate

ROOT = Path(__file__).resolve().parents[1]
SEG_DIR = ROOT / "backend" / "audio" / "ur" / "segments"
BACKUP_DIR = ROOT / "backend" / "audio" / "ur" / f"segments_backup_{datetime.now().strftime('%Y%m%d_%H%M%S')}"
VOICE = "ur-PK-UzmaNeural"
RATE = "-5%"  # slightly slower for waiting-hall clarity

# Exact spoken atoms for the waiting-hall pipeline (proper Urdu, صفر not زیرو).
# Letter A uses اے so it is distinct from letter E (ای).
SEGMENT_TEXT = {
    "digit_0.mp3": "صفر",
    "digit_1.mp3": "ایک",
    "digit_2.mp3": "دو",
    "digit_3.mp3": "تین",
    "digit_4.mp3": "چار",
    "digit_5.mp3": "پانچ",
    "digit_6.mp3": "چھ",
    "digit_7.mp3": "سات",
    "digit_8.mp3": "آٹھ",
    "digit_9.mp3": "نو",
    "letter_A.mp3": "اے",
    "letter_B.mp3": "بی",
    "letter_C.mp3": "سی",
    "letter_D.mp3": "ڈی",
    "letter_E.mp3": "ای",
    "letter_F.mp3": "ایف",
    "letter_G.mp3": "جی",
    "letter_H.mp3": "ایچ",
    "letter_I.mp3": "آئی",
    "letter_J.mp3": "جے",
    "letter_K.mp3": "کے",
    "letter_L.mp3": "ایل",
    "letter_M.mp3": "ایم",
    "letter_N.mp3": "این",
    "letter_O.mp3": "او",
    "letter_P.mp3": "پی",
    "letter_Q.mp3": "کیو",
    "letter_R.mp3": "آر",
    "letter_S.mp3": "ایس",
    "letter_T.mp3": "ٹی",
    "letter_U.mp3": "یو",
    "letter_V.mp3": "وی",
    "letter_W.mp3": "ڈبلیو",
    "letter_X.mp3": "ایکس",
    "letter_Y.mp3": "وائے",
    "letter_Z.mp3": "زیڈ",
    "phrase_ticket_number.mp3": "ٹکٹ نمبر",
    "phrase_to_counter.mp3": "براہِ کرم کاؤنٹر نمبر",
    "phrase_tashreef.mp3": "پر تشریف لائیں",
    "phrase_once_again.mp3": "ایک بار پھر",
}

# Keep urgent asset archived — do not regenerate or select it in compose.
ARCHIVE_ONLY = {"phrase_to_counter_urgent.mp3"}


async def synth(text: str, out: Path) -> None:
    # Trailing danda gives a clean stop so raw MP3 joins are less clipped
    speak = f"{text}۔"
    await Communicate(speak, VOICE, rate=RATE).save(str(out))


async def synth_pause(out: Path) -> None:
    """Short pause atom via SSML break (same voice session family)."""
    ssml = (
        '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="ur-PK">'
        '<break time="200ms"/>'
        "</speak>"
    )
    try:
        await Communicate(ssml, VOICE).save(str(out))
        if out.exists() and out.stat().st_size >= 200:
            return
    except Exception as err:
        print(f"SSML pause failed ({err}); using soft filler pause")
    # Fallback: very soft unstressed vowel as a brief separator (not a content word)
    await Communicate("ا۔", VOICE, rate="+35%").save(str(out))


async def main() -> None:
    SEG_DIR.mkdir(parents=True, exist_ok=True)
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)

    for src in SEG_DIR.glob("*.mp3"):
        if src.name == "SEGMENT_VOICE_MANIFEST.json":
            continue
        shutil.copy2(src, BACKUP_DIR / src.name)

    manifest = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "voice": VOICE,
        "locale": "ur-PK",
        "note": "Pakistani female neural Urdu — not ur-IN / Hindi. Pending human listening approval.",
        "pronunciationAcceptance": "NOT_ACCEPTED",
        "backup": str(BACKUP_DIR),
        "segments": [],
    }

    for name, text in SEGMENT_TEXT.items():
        out = SEG_DIR / name
        print(f"Generating {name}")
        await synth(text, out)
        data = out.read_bytes()
        if len(data) < 800:
            raise RuntimeError(f"Segment too small (likely failed): {name} ({len(data)} bytes)")
        manifest["segments"].append(
            {
                "filename": name,
                "text": text,
                "bytes": len(data),
                "sha256": hashlib.sha256(data).hexdigest(),
                "voice": VOICE,
            }
        )

    pause_out = SEG_DIR / "pause_short.mp3"
    print("Generating pause_short.mp3")
    await synth_pause(pause_out)
    pause_data = pause_out.read_bytes()
    manifest["segments"].append(
        {
            "filename": "pause_short.mp3",
            "text": "<break 200ms>",
            "bytes": len(pause_data),
            "sha256": hashlib.sha256(pause_data).hexdigest(),
            "voice": VOICE,
        }
    )

    # Preserve archived urgent file from backup if present; never overwrite with new TTS
    urgent = BACKUP_DIR / "phrase_to_counter_urgent.mp3"
    if urgent.exists():
        shutil.copy2(urgent, SEG_DIR / "phrase_to_counter_urgent.mp3")

    out_json = SEG_DIR / "SEGMENT_VOICE_MANIFEST.json"
    out_json.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\nWrote {len(manifest['segments'])} segments to {SEG_DIR}")
    print(f"Backup: {BACKUP_DIR}")
    print(f"Manifest: {out_json}")


if __name__ == "__main__":
    asyncio.run(main())
