/**
 * Generate sample announcement audio for human pronunciation review.
 * Does NOT deploy. Pronunciation remains NOT ACCEPTED until human review.
 *
 * Outputs:
 *   scratch/voice_samples/ur/*.mp3  — Urdu from approved female segments
 *   scratch/voice_samples/en/*.wav  — English via local Windows SAPI
 *   scratch/voice_samples/listening_review.html
 *   scratch/voice_samples/SAMPLE_MANIFEST.json
 */
const path = require('path');
const fs = require('fs');
const https = require('https');
const { execFileSync } = require('child_process');
const { UrduAudioGenerator } = require('../backend/services/urduAudioGenerator');
const {
  getEnglishAnnouncementMessage,
  getUrduAnnouncementMessage,
} = require('../backend/utils/voiceLanguage');

const OUT = path.join(__dirname, '..', 'scratch', 'voice_samples');
const UR_OUT = path.join(OUT, 'ur');
const EN_OUT = path.join(OUT, 'en');
const SEG_DIR = path.join(__dirname, '..', 'backend', 'audio', 'ur', 'segments');

const CASES = [
  { ticket: 'E001', counter: 2, recall: false, note: 'primary example ticket E / counter 2' },
  { ticket: 'E001', counter: 2, recall: true, note: 'recall Once again / ایک بار پھر' },
  { ticket: 'C001', counter: 1, recall: false, note: 'leading zeros + Cee' },
  { ticket: 'PD002', counter: 24, recall: false, note: 'multi-letter prefix + natural counter 24' },
  { ticket: 'A101', counter: 12, recall: false, note: 'natural counter twelve' },
  { ticket: 'O1050', counter: 3, recall: false, note: '4+ digit ticket, Oh vs zero' },
];

function ensureDir(d) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

function generateEnglishWav(text, outPath) {
  const ps = `
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
  $preferred = $synth.GetInstalledVoices() | ForEach-Object { $_.VoiceInfo } | Where-Object {
    $_.Culture.Name -like 'en*' -and $_.Name -match 'Zira'
  } | Select-Object -First 1
  if (-not $preferred) {
    $preferred = $synth.GetInstalledVoices() | ForEach-Object { $_.VoiceInfo } | Where-Object {
      $_.Culture.Name -like 'en*' -and $_.Name -notmatch 'Urdu'
    } | Select-Object -First 1
  }
  if ($preferred) { $synth.SelectVoice($preferred.Name) }
  $synth.SetOutputToWaveFile(${JSON.stringify(outPath)})
  $synth.Speak(${JSON.stringify(text)})
} finally {
  $synth.Dispose()
}
`.trim();
  const tmpPs = path.join(OUT, '_speak_tmp.ps1');
  fs.writeFileSync(tmpPs, ps, 'utf8');
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmpPs], {
    stdio: 'pipe',
  });
  try { fs.unlinkSync(tmpPs); } catch (_) {}
}

function fetchUrduTtsMp3(text) {
  return new Promise((resolve, reject) => {
    const url =
      'https://translate.google.com/translate_tts?ie=UTF-8&q=' +
      encodeURIComponent(text) +
      '&tl=ur&client=tw-ob';
    const req = https.get(
      url,
      { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 8000 },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`TTS HTTP ${res.statusCode}`));
          res.resume();
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('TTS timeout'));
    });
  });
}

/**
 * Ensure scratch-only recall intro exists for listening samples.
 * Never writes into production segments unless an approved asset is already there.
 * Production compose only uses backend/audio/ur/segments/phrase_once_again.mp3 when present.
 */
async function ensureSampleRecallIntro() {
  const prodSeg = path.join(SEG_DIR, 'phrase_once_again.mp3');
  if (fs.existsSync(prodSeg) && fs.statSync(prodSeg).size > 500) {
    return { path: prodSeg, provenance: 'approved_production_segment' };
  }
  const scratchIntro = path.join(OUT, '_phrase_once_again_sample_only.mp3');
  try {
    const buf = await fetchUrduTtsMp3('ایک بار پھر');
    if (buf && buf.length > 500) {
      fs.writeFileSync(scratchIntro, buf);
      return {
        path: scratchIntro,
        provenance: 'sample_only_google_tts_tl_ur_not_for_production',
      };
    }
  } catch (err) {
    console.warn('Could not fetch sample-only Urdu recall intro TTS:', err.message);
  }
  return null;
}

function writeListeningReview(manifest) {
  const rows = manifest.samples
    .map((s) => {
      const rel = (s.relativePath || '').replace(/\\/g, '/');
      const audio = rel
        ? `<audio controls preload="metadata" src="${rel}"></audio>`
        : '<em>missing</em>';
      return `<tr>
        <td>${s.language}</td>
        <td>${s.ticket}</td>
        <td>${s.counter}</td>
        <td>${s.recall ? 'recall' : 'call'}</td>
        <td>${s.note}</td>
        <td><code>${s.expectedWording || ''}</code></td>
        <td>${s.provenance || ''}</td>
        <td>${audio}</td>
      </tr>`;
    })
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>QMS Voice Pronunciation Review</title>
  <style>
    body { font-family: Segoe UI, sans-serif; margin: 24px; color: #0f172a; background: #f8fafc; }
    h1 { margin-bottom: 4px; }
    .banner { background: #fff7ed; border: 1px solid #fdba74; padding: 12px 14px; border-radius: 8px; margin: 16px 0 24px; }
    table { border-collapse: collapse; width: 100%; background: #fff; }
    th, td { border: 1px solid #e2e8f0; padding: 10px; text-align: left; vertical-align: top; font-size: 14px; }
    th { background: #f1f5f9; }
    code { font-size: 12px; white-space: pre-wrap; }
  </style>
</head>
<body>
  <h1>Waiting-area voice pronunciation samples</h1>
  <p>Software playback samples for human review. Generated ${manifest.generatedAt}</p>
  <div class="banner">
    <strong>Pronunciation status: NOT ACCEPTED</strong> — awaiting your listening approval.
    Do not treat speech-to-text as acceptance evidence.
    No further voice runtime deploy until you accept these samples.
    English uses Zira/David SAPI. Urdu body uses approved female segments (صفر/ای letters).
    Recall intro "ایک بار پھر" uses an approved segment when present; otherwise sample-only Urdu TTS (tl=ur) for wording review — not installed to production.
  </div>
  <table>
    <thead>
      <tr>
        <th>Language</th><th>Ticket</th><th>Counter</th><th>Type</th><th>Focus</th>
        <th>Expected wording</th><th>Provenance</th><th>Play</th>
      </tr>
    </thead>
    <tbody>
      ${rows}
    </tbody>
  </table>
</body>
</html>`;
  fs.writeFileSync(path.join(OUT, 'listening_review.html'), html, 'utf8');
}

(async () => {
  ensureDir(UR_OUT);
  ensureDir(EN_OUT);

  const audioDir = path.join(__dirname, '..', 'backend', 'audio', 'ur');
  const gen = new UrduAudioGenerator(audioDir, (d) => ensureDir(d));
  const samples = [];
  const recallIntro = await ensureSampleRecallIntro();

  for (const c of CASES) {
    const wording = getUrduAnnouncementMessage(c.ticket, c.counter, c.recall);
    let composed = gen.composeFromLocalSegments(c.ticket, c.counter, c.recall, {
      force: true,
    });

    // For recall samples without production phrase_once_again, stitch sample-only intro
    let provenance = 'approved_urdu_female_segments_concat';
    let src = composed.success ? path.join(audioDir, composed.filename) : null;

    if (c.recall && recallIntro && composed.success) {
      const body = fs.readFileSync(src);
      const intro = fs.readFileSync(recallIntro.path);
      const destName = `${c.ticket}-counter${c.counter}-recall.mp3`;
      const dest = path.join(UR_OUT, destName);
      // If production already had intro in compose, don't double-prepend
      const prodHasIntro =
        recallIntro.provenance === 'approved_production_segment' &&
        fs.existsSync(path.join(SEG_DIR, 'phrase_once_again.mp3'));
      if (prodHasIntro) {
        fs.copyFileSync(src, dest);
        provenance = 'approved_urdu_female_segments_concat_with_once_again';
      } else {
        // Recompose body without relying on missing segment, then prepend sample intro
        const bodyOnly = gen.composeFromLocalSegments(c.ticket, c.counter, false, {
          force: true,
        });
        if (bodyOnly.success) {
          const bodyPath = path.join(audioDir, bodyOnly.filename);
          fs.writeFileSync(dest, Buffer.concat([intro, fs.readFileSync(bodyPath)]));
          provenance =
            'sample_only_ur_tts_intro + approved_urdu_female_segments_body';
        } else {
          fs.copyFileSync(src, dest);
        }
      }
      samples.push({
        language: 'ur',
        ticket: c.ticket,
        counter: c.counter,
        recall: c.recall,
        note: c.note,
        relativePath: `ur/${destName}`,
        absolutePath: dest,
        expectedWording: wording,
        provenance,
        verificationClass: 'software_playback_sample',
      });
      console.log('UR sample:', destName, provenance);
      continue;
    }

    if (!composed.success) {
      console.error('Urdu compose failed', c, composed);
      samples.push({
        language: 'ur',
        ticket: c.ticket,
        counter: c.counter,
        recall: c.recall,
        note: c.note,
        relativePath: null,
        expectedWording: wording,
        error: composed.reason,
        verificationClass: 'software_playback_sample_failed',
      });
      continue;
    }

    const destName = `${c.ticket}-counter${c.counter}${c.recall ? '-recall' : ''}.mp3`;
    const dest = path.join(UR_OUT, destName);
    fs.copyFileSync(src, dest);
    samples.push({
      language: 'ur',
      ticket: c.ticket,
      counter: c.counter,
      recall: c.recall,
      note: c.note,
      relativePath: `ur/${destName}`,
      absolutePath: dest,
      expectedWording: wording,
      provenance,
      verificationClass: 'software_playback_sample',
    });
    console.log('UR sample:', destName);
  }

  for (const c of CASES) {
    const wording = getEnglishAnnouncementMessage(c.ticket, c.counter, c.recall);
    const destName = `${c.ticket}-counter${c.counter}${c.recall ? '-recall' : ''}.wav`;
    const dest = path.join(EN_OUT, destName);
    try {
      generateEnglishWav(wording, dest);
      samples.push({
        language: 'en',
        ticket: c.ticket,
        counter: c.counter,
        recall: c.recall,
        note: c.note,
        relativePath: `en/${destName}`,
        absolutePath: dest,
        expectedWording: wording,
        provenance: 'windows_sapi_english_zira_or_david',
        verificationClass: 'software_playback_sample',
      });
      console.log('EN sample:', destName, '→', wording);
    } catch (err) {
      console.error('English SAPI sample failed:', destName, err.message);
      samples.push({
        language: 'en',
        ticket: c.ticket,
        counter: c.counter,
        recall: c.recall,
        note: c.note,
        relativePath: null,
        expectedWording: wording,
        error: err.message,
        verificationClass: 'software_playback_sample_failed',
      });
    }
  }

  const manifest = {
    generatedAt: new Date().toISOString(),
    pronunciationAcceptance: 'NOT_ACCEPTED',
    deployVoiceChanges: 'BLOCKED_UNTIL_HUMAN_APPROVAL',
    acceptanceNote:
      'Human listening review required before any further voice runtime deploy. STT alone is not acceptance evidence.',
    primaryExample: {
      ticket: 'E001',
      counter: 2,
      english: getEnglishAnnouncementMessage('E001', 2, false),
      urdu: getUrduAnnouncementMessage('E001', 2, false),
      englishRecall: getEnglishAnnouncementMessage('E001', 2, true),
      urduRecall: getUrduAnnouncementMessage('E001', 2, true),
    },
    disclaimer:
      'These files validate software wording/pronunciation only. They do not prove physical waiting-hall speakers are audible.',
    samples,
  };
  fs.writeFileSync(path.join(OUT, 'SAMPLE_MANIFEST.json'), JSON.stringify(manifest, null, 2));
  writeListeningReview(manifest);

  const notes = `# Voice pronunciation listening notes

**Pronunciation acceptance: NOT ACCEPTED** (awaiting human review)
**Further voice deploy: BLOCKED until you approve these samples**

## Primary example (E001 → counter 2)

- English: \`${manifest.primaryExample.english}\`
- Urdu: \`${manifest.primaryExample.urdu}\`
- English recall: \`${manifest.primaryExample.englishRecall}\`
- Urdu recall: \`${manifest.primaryExample.urduRecall}\`

## Rules applied

- Never speak instructional words "letter" or "digit"
- Ticket prefixes + leading zeros preserved (char/digit spelling)
- Counter numbers spoken naturally in English (and in Urdu text)
- Urdu uses صفر (not زیرو) and براہِ کرم
- Recall intro: Once again / ایک بار پھر

## Open for review

Open \`listening_review.html\` in a browser.
`;
  fs.writeFileSync(path.join(OUT, 'LISTENING_NOTES.md'), notes, 'utf8');

  console.log('\nWrote', path.join(OUT, 'listening_review.html'));
  console.log('Pronunciation: NOT ACCEPTED — no voice deploy performed.');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
