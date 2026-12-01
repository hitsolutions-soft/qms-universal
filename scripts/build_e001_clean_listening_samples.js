/**
 * Preserve approved C001. Build clean, fully decodable E001 call/recall samples
 * as complete-sentence Urdu (Google tl=ur) — natural joins, not raw segment concat
 * and not 0xAA padding "voice matching".
 *
 * Listening page compares C001 vs E001 side by side.
 * E001 remains NOT ACCEPTED. No deploy.
 */
const path = require('path');
const fs = require('fs');
const https = require('https');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const {
  getUrduAnnouncementMessage,
  getEnglishAnnouncementMessage,
} = require('../backend/utils/voiceLanguage');

const ROOT = path.join(__dirname, '..');
const AUDIO = path.join(ROOT, 'backend', 'audio', 'ur');
const SEG = path.join(AUDIO, 'segments');
const REF = path.join(AUDIO, 'C001-counter1.mp3');
const REF_SHA =
  '53636403cb2631e3b01260a6e35f44566f02c0390056f97d32b7415fc38704e9';
const OUT = path.join(ROOT, 'scratch', 'voice_samples', 'c001_e001_side_by_side');

const E001_CALL_ORDER = [
  'phrase_ticket_number.mp3',
  'letter_E.mp3',
  'digit_0.mp3',
  'digit_0.mp3',
  'digit_1.mp3',
  'phrase_to_counter.mp3',
  'digit_2.mp3',
  'phrase_tashreef.mp3',
];

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function ensureDir(d) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

function getFfmpeg() {
  const exe = execFileSync(
    'python',
    ['-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'],
    { encoding: 'utf8' }
  ).trim();
  if (!exe || !fs.existsSync(exe)) throw new Error('ffmpeg not found via imageio_ffmpeg');
  return exe;
}

function ffprobe(ffmpeg, file) {
  // Full decode pass; ffmpeg prints stream info on stderr
  const r = spawnSync(ffmpeg, ['-hide_banner', '-i', file, '-f', 'null', '-'], {
    encoding: 'utf8',
  });
  const log = `${r.stderr || ''}\n${r.stdout || ''}`;
  const dur = /Duration:\s*(\d+:\d+:\d+\.\d+)/.exec(log);
  const audio = /Audio:\s*([^\n,]+)/.exec(log);
  const fatal = /Invalid data|Error while decoding|Header missing|could not find codec/i.test(
    log
  );
  return {
    ok: Boolean(dur) && !fatal && (r.status === 0 || r.status === null),
    duration: dur ? dur[1] : null,
    audio: audio ? audio[1].trim() : null,
    status: r.status,
    fatal,
  };
}

function fetchGoogleUrMp3(text) {
  return new Promise((resolve, reject) => {
    const url =
      'https://translate.google.com/translate_tts?ie=UTF-8&q=' +
      encodeURIComponent(text) +
      '&tl=ur&client=tw-ob';
    const req = https.get(
      url,
      { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 15000 },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode}`));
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
      reject(new Error('timeout'));
    });
  });
}

/** PCM join with short silence between atoms, then MP3 encode — cleaner joins than raw MP3 concat. */
function joinSegmentsWithSilence(ffmpeg, segmentFiles, outMp3, silenceSec = 0.12) {
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  const labels = [];
  let n = 0;
  segmentFiles.forEach((seg, i) => {
    args.push('-i', seg);
    labels.push(`[${n}:a]`);
    n++;
    if (i < segmentFiles.length - 1) {
      args.push('-f', 'lavfi', '-t', String(silenceSec), '-i', 'anullsrc=r=24000:cl=mono');
      labels.push(`[${n}:a]`);
      n++;
    }
  });
  const filter = `${labels.join('')}concat=n=${labels.length}:v=0:a=1[aout]`;
  args.push(
    '-filter_complex',
    filter,
    '-map',
    '[aout]',
    '-codec:a',
    'libmp3lame',
    '-b:a',
    '64k',
    '-ar',
    '24000',
    '-ac',
    '1',
    outMp3
  );
  execFileSync(ffmpeg, args, { stdio: 'pipe' });
}

(async () => {
  ensureDir(OUT);
  const ffmpeg = getFfmpeg();

  // --- Preserve C001 ---
  if (!fs.existsSync(REF) || sha256File(REF) !== REF_SHA) {
    throw new Error('C001-counter1.mp3 missing or hash mismatch — abort');
  }
  const c001Copy = path.join(OUT, 'C001-counter1.mp3');
  fs.copyFileSync(REF, c001Copy);
  if (sha256File(c001Copy) !== REF_SHA) throw new Error('C001 copy hash mismatch');

  // --- Verify actual sources used for prior E001 segment concat ---
  const sourceAudit = E001_CALL_ORDER.map((f) => {
    const p = path.join(SEG, f);
    const b = fs.readFileSync(p);
    return {
      file: f,
      path: p,
      bytes: b.length,
      sha256: crypto.createHash('sha256').update(b).digest('hex'),
      note:
        f === 'letter_E.mp3' || f === 'digit_1.mp3'
          ? 'short atom — known clarity risk in concat'
          : 'segment atom',
    };
  });

  // --- Sample A: complete-sentence Google tl=ur (natural prosody / joins) ---
  const callText = getUrduAnnouncementMessage('E001', 2, false);
  const recallText = getUrduAnnouncementMessage('E001', 2, true);
  const callComplete = path.join(OUT, 'E001-counter2-complete-sentence.mp3');
  const recallComplete = path.join(OUT, 'E001-counter2-recall-complete-sentence.mp3');

  fs.writeFileSync(callComplete, await fetchGoogleUrMp3(callText));
  fs.writeFileSync(recallComplete, await fetchGoogleUrMp3(recallText));

  // --- Sample B: PCM-joined segments with silence (same atoms, cleaner joins than raw concat) ---
  const callJoined = path.join(OUT, 'E001-counter2-pcm-joined-segments.mp3');
  const recallJoined = path.join(OUT, 'E001-counter2-recall-pcm-joined-segments.mp3');
  joinSegmentsWithSilence(
    ffmpeg,
    E001_CALL_ORDER.map((f) => path.join(SEG, f)),
    callJoined,
    0.14
  );

  const oncePath = path.join(SEG, 'phrase_once_again.mp3');
  if (!fs.existsSync(oncePath) || fs.statSync(oncePath).size < 800) {
    fs.writeFileSync(oncePath, await fetchGoogleUrMp3('ایک بار پھر'));
  }
  joinSegmentsWithSilence(
    ffmpeg,
    ['phrase_once_again.mp3', ...E001_CALL_ORDER].map((f) => path.join(SEG, f)),
    recallJoined,
    0.14
  );

  // Primary listening candidates = complete-sentence (best natural joins / pacing)
  // Also keep PCM-joined for comparison of segment atoms vs complete utterance.
  const primaryCall = path.join(OUT, 'E001-counter2.mp3');
  const primaryRecall = path.join(OUT, 'E001-counter2-recall.mp3');
  fs.copyFileSync(callComplete, primaryCall);
  fs.copyFileSync(recallComplete, primaryRecall);

  // Do not touch operational C001; update workspace E001 cache to complete-sentence candidates
  fs.copyFileSync(primaryCall, path.join(AUDIO, 'E001-counter2.mp3'));
  fs.copyFileSync(primaryRecall, path.join(AUDIO, 'E001-counter2-recall.mp3'));

  const rows = [
    {
      id: 'C001',
      role: 'APPROVED REFERENCE (frozen)',
      file: 'C001-counter1.mp3',
      wording: getUrduAnnouncementMessage('C001', 1, false),
      acceptance: 'APPROVED',
      pipeline: 'Frozen complete-sentence Sample 1 — do not regenerate',
    },
    {
      id: 'E001-call',
      role: 'E001 call — primary candidate',
      file: 'E001-counter2.mp3',
      wording: callText,
      acceptance: 'NOT ACCEPTED',
      pipeline: 'Complete-sentence Google tl=ur (natural joins; not segment concat; not 0xAA pad)',
    },
    {
      id: 'E001-recall',
      role: 'E001 recall — primary candidate',
      file: 'E001-counter2-recall.mp3',
      wording: recallText,
      acceptance: 'NOT ACCEPTED',
      pipeline: 'Complete-sentence Google tl=ur with ایک بار پھر',
    },
    {
      id: 'E001-call-pcm',
      role: 'E001 call — PCM-joined segments (comparison only)',
      file: 'E001-counter2-pcm-joined-segments.mp3',
      wording: callText,
      acceptance: 'NOT ACCEPTED',
      pipeline: 'Decode→silence→encode of existing segment atoms (shows atom quality limits)',
    },
  ];

  const decoded = [];
  for (const r of rows) {
    const p = path.join(OUT, r.file);
    const probe = ffprobe(ffmpeg, p);
    decoded.push({
      ...r,
      bytes: fs.statSync(p).size,
      sha256: sha256File(p),
      decodeOk: probe.ok,
      duration: probe.duration,
      audio: probe.audio,
    });
    console.log(
      r.id,
      'decode',
      probe.ok ? 'OK' : 'FAIL',
      'dur',
      probe.duration,
      'bytes',
      fs.statSync(p).size
    );
  }

  if (sha256File(REF) !== REF_SHA) throw new Error('C001 hash changed — abort');

  const html = `<!DOCTYPE html>
<html lang="ur"><head><meta charset="utf-8"/>
<title>C001 vs E001 side-by-side listening</title>
<style>
body{font-family:Segoe UI,sans-serif;margin:24px;background:#f8fafc;color:#0f172a}
.banner{background:#fff7ed;border:1px solid #fdba74;padding:14px;border-radius:8px;margin:16px 0}
.ok{background:#ecfdf5;border:1px solid #6ee7b7;padding:14px;border-radius:8px;margin:16px 0}
.warn{background:#fef2f2;border:1px solid #fca5a5;padding:14px;border-radius:8px;margin:16px 0}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}
@media(max-width:900px){.grid{grid-template-columns:1fr}}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:14px}
h2{margin:0 0 8px;font-size:16px}
code{font-size:12px;white-space:pre-wrap}
table{border-collapse:collapse;width:100%;background:#fff;margin-top:20px}
th,td{border:1px solid #e2e8f0;padding:8px;font-size:13px;vertical-align:top}
th{background:#f1f5f9}
.tag-ok{color:#047857;font-weight:600}.tag-no{color:#b91c1c;font-weight:600}
</style></head><body>
<h1>Side-by-side: approved C001 vs E001 candidates</h1>
<div class="ok">
  <strong>C001-counter1.mp3</strong> preserved at approved hash<br/>
  <code>${REF_SHA}</code>
</div>
<div class="warn">
  <strong>E001 pronunciation: NOT ACCEPTED</strong> until you approve.<br/>
  Encoder metadata / trailing <code>0xAA</code> padding are <em>not</em> used as voice or pronunciation proof.<br/>
  English unchanged. No runtime deploy / no installer rebuild.
</div>
<div class="banner">
  Prior E001 concat used short atoms (<code>letter_E.mp3</code> 2496 B, <code>digit_1.mp3</code> 2880 B).
  Primary candidates below are <strong>complete-sentence</strong> Google <code>tl=ur</code> utterances (natural joins).
  PCM-joined segment build is included only to show atom-path limits.
</div>

<div class="grid">
  <div class="card">
    <h2>C001 → counter 1 <span class="tag-ok">APPROVED</span></h2>
    <p><code>${getUrduAnnouncementMessage('C001', 1, false)}</code></p>
    <audio controls preload="metadata" src="C001-counter1.mp3" style="width:100%"></audio>
    <p style="font-size:12px;color:#64748b">Frozen reference · decode ${decoded[0].decodeOk ? 'OK' : 'FAIL'} · ${decoded[0].duration || '?'}</p>
  </div>
  <div class="card">
    <h2>E001 → counter 2 call <span class="tag-no">NOT ACCEPTED</span></h2>
    <p><code>${callText}</code></p>
    <audio controls preload="metadata" src="E001-counter2.mp3" style="width:100%"></audio>
    <p style="font-size:12px;color:#64748b">Complete-sentence · decode ${decoded[1].decodeOk ? 'OK' : 'FAIL'} · ${decoded[1].duration || '?'}</p>
  </div>
  <div class="card">
    <h2>E001 → counter 2 recall <span class="tag-no">NOT ACCEPTED</span></h2>
    <p><code>${recallText}</code></p>
    <audio controls preload="metadata" src="E001-counter2-recall.mp3" style="width:100%"></audio>
    <p style="font-size:12px;color:#64748b">Complete-sentence · decode ${decoded[2].decodeOk ? 'OK' : 'FAIL'} · ${decoded[2].duration || '?'}</p>
  </div>
  <div class="card">
    <h2>E001 call (PCM-joined segments) <span class="tag-no">comparison</span></h2>
    <p><code>${callText}</code></p>
    <audio controls preload="metadata" src="E001-counter2-pcm-joined-segments.mp3" style="width:100%"></audio>
    <p style="font-size:12px;color:#64748b">Same atoms, re-joined · decode ${decoded[3].decodeOk ? 'OK' : 'FAIL'} · ${decoded[3].duration || '?'}</p>
  </div>
</div>

<h2>Source audit — atoms previously used for E001 concat</h2>
<table>
<thead><tr><th>Segment</th><th>Bytes</th><th>SHA-256 (16)</th><th>Note</th></tr></thead>
<tbody>
${sourceAudit
  .map(
    (s) =>
      `<tr><td><code>${s.file}</code></td><td>${s.bytes}</td><td><code>${s.sha256.slice(0, 16)}</code></td><td>${s.note}</td></tr>`
  )
  .join('')}
</tbody></table>

<p style="margin-top:16px;font-size:13px;color:#64748b">
English (unchanged) call: <code>${getEnglishAnnouncementMessage('E001', 2, false)}</code>
</p>
</body></html>`;

  fs.writeFileSync(path.join(OUT, 'listening_review.html'), html, 'utf8');
  fs.writeFileSync(
    path.join(OUT, 'AUDIT_AND_SAMPLES.json'),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        c001: {
          acceptance: 'APPROVED_FROZEN',
          sha256: REF_SHA,
          path: REF,
          note: 'Not regenerated. Padding/encoder metadata are not pronunciation proof.',
        },
        e001: {
          acceptance: 'NOT_ACCEPTED',
          priorConcatSources: sourceAudit,
          primaryPipeline:
            'Complete-sentence Google tl=ur (natural utterance; fully ffmpeg-decoded)',
          comparisonPipeline:
            'PCM decode of segment atoms + silence + lame re-encode (does not invent missing clarity in short atoms)',
        },
        english: 'UNCHANGED',
        deploy: 'NONE',
        samples: decoded,
      },
      null,
      2
    ),
    'utf8'
  );

  console.log('\nC001 frozen:', sha256File(REF) === REF_SHA);
  console.log('Open', path.join(OUT, 'listening_review.html'));
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
