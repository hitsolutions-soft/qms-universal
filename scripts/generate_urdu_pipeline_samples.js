/**
 * Generate Urdu call/recall samples through the SAME compose pipeline used by
 * waiting-display announcements (UrduAudioGenerator.composeFromLocalSegments /
 * resolveAudioFilenameWithDetails). English is not regenerated.
 *
 * Output: scratch/voice_samples/ur_pipeline/
 * Pronunciation: NOT ACCEPTED until human listening approval.
 * Does NOT deploy.
 */
const path = require('path');
const fs = require('fs');
const { UrduAudioGenerator } = require('../backend/services/urduAudioGenerator');
const { getUrduAnnouncementMessage, getEnglishAnnouncementMessage } = require('../backend/utils/voiceLanguage');

const ROOT = path.join(__dirname, '..');
const AUDIO_DIR = path.join(ROOT, 'backend', 'audio', 'ur');
const OUT = path.join(ROOT, 'scratch', 'voice_samples', 'ur_pipeline');
const SEG_DIR = path.join(AUDIO_DIR, 'segments');

const CASES = [
  { ticket: 'E001', counter: 2, recall: false, note: 'primary call — pipeline sample' },
  { ticket: 'E001', counter: 2, recall: true, note: 'primary recall — pipeline sample' },
];

function ensureDir(d) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

function copySeg(name, destDir) {
  const src = path.join(SEG_DIR, name);
  if (!fs.existsSync(src)) return null;
  const dest = path.join(destDir, name);
  fs.copyFileSync(src, dest);
  return dest;
}

(async () => {
  ensureDir(OUT);
  const atomsDir = path.join(OUT, 'atoms_used');
  ensureDir(atomsDir);

  const gen = new UrduAudioGenerator(AUDIO_DIR, (d) => ensureDir(d));
  const samples = [];

  for (const c of CASES) {
    // Prefer the exact resolver path waiting displays use
    const resolved = gen.resolveAudioFilenameWithDetails(c.ticket, c.counter, c.recall);
    // Force fresh compose so samples match current segments (not stale cache / legacy file)
    const composed = gen.composeFromLocalSegments(c.ticket, c.counter, c.recall, { force: true });
    if (!composed.success) {
      console.error('Compose failed', c, composed);
      process.exit(1);
    }

    const src = path.join(AUDIO_DIR, composed.filename);
    const destName = composed.filename;
    const dest = path.join(OUT, destName);
    fs.copyFileSync(src, dest);

    const wording = getUrduAnnouncementMessage(c.ticket, c.counter, c.recall);
    const englishUnchanged = getEnglishAnnouncementMessage(c.ticket, c.counter, c.recall);

    // Copy atoms used for this announcement into review folder
    for (const seg of composed.segmentOrder || []) {
      copySeg(seg, atomsDir);
    }
    copySeg('pause_short.mp3', atomsDir);

    samples.push({
      language: 'ur',
      ticket: c.ticket,
      counter: c.counter,
      recall: c.recall,
      note: c.note,
      relativePath: destName,
      absolutePath: dest,
      bytes: fs.statSync(dest).size,
      expectedWording: wording,
      englishUnchangedKept: englishUnchanged,
      segmentOrder: composed.segmentOrder,
      joinOrder: composed.joinOrder,
      technicalProvenance: composed.technicalProvenance,
      humanVoiceApproval: composed.humanVoiceApproval,
      resolverWouldSelect: resolved
        ? {
            filename: resolved.filename,
            technicalProvenance: resolved.technicalProvenance,
            humanVoiceApproval: resolved.humanVoiceApproval,
          }
        : null,
      verificationClass: 'waiting_display_compose_pipeline_sample',
    });

    console.log('UR pipeline sample:', destName);
    console.log('  segmentOrder:', (composed.segmentOrder || []).join(' → '));
    console.log('  wording:', wording);
  }

  const htmlRows = samples
    .map(
      (s) => `<tr>
      <td>${s.ticket}</td><td>${s.counter}</td><td>${s.recall ? 'recall' : 'call'}</td>
      <td><code>${s.expectedWording}</code></td>
      <td><code>${(s.segmentOrder || []).join(' → ')}</code></td>
      <td><audio controls preload="metadata" src="${s.relativePath}"></audio></td>
    </tr>`
    )
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="ur">
<head>
  <meta charset="utf-8" />
  <title>Urdu pipeline samples — listening approval</title>
  <style>
    body { font-family: Segoe UI, sans-serif; margin: 24px; background: #f8fafc; color: #0f172a; }
    .banner { background: #fff7ed; border: 1px solid #fdba74; padding: 12px 14px; border-radius: 8px; margin: 16px 0; }
    table { border-collapse: collapse; width: 100%; background: #fff; }
    th, td { border: 1px solid #e2e8f0; padding: 10px; vertical-align: top; font-size: 14px; }
    th { background: #f1f5f9; }
    code { font-size: 12px; white-space: pre-wrap; }
  </style>
</head>
<body>
  <h1>Urdu waiting-display pipeline samples</h1>
  <div class="banner">
    <strong>Pronunciation status: NOT ACCEPTED</strong> — listen before any deploy.
    Generated via <code>composeFromLocalSegments</code> (same path as waiting displays).
    Voice atoms: <code>ur-PK-UzmaNeural</code> (Pakistani female Urdu — not Hindi / ur-IN).
    English announcement wording was not changed. STT is not acceptance evidence.
  </div>
  <p>Target call wording for E001 / counter 2:</p>
  <p><code>ٹکٹ نمبر ای، صفر صفر ایک، براہِ کرم کاؤنٹر نمبر دو پر تشریف لائیں۔</code></p>
  <table>
    <thead><tr><th>Ticket</th><th>Counter</th><th>Type</th><th>Expected wording</th><th>Segment order</th><th>Play</th></tr></thead>
    <tbody>${htmlRows}</tbody>
  </table>
  <h2>Atoms used</h2>
  <p>Individual segments are in <code>atoms_used/</code> for inspection of mappings and clarity.</p>
</body>
</html>`;

  fs.writeFileSync(path.join(OUT, 'listening_review.html'), html, 'utf8');
  fs.writeFileSync(
    path.join(OUT, 'SAMPLE_MANIFEST.json'),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        pronunciationAcceptance: 'NOT_ACCEPTED',
        deployVoiceChanges: 'BLOCKED_UNTIL_HUMAN_APPROVAL',
        englishAnnouncement: 'UNCHANGED',
        voice: 'ur-PK-UzmaNeural',
        locale: 'ur-PK',
        pipeline: 'UrduAudioGenerator.composeFromLocalSegments',
        samples,
      },
      null,
      2
    ),
    'utf-8'
  );

  const notes = `# Urdu pipeline listening notes

**Pronunciation: NOT ACCEPTED** (awaiting your approval)
**Deploy: blocked** until you accept these samples.

## What was wrong (prior pipeline)

- Several atoms were unusually short (e.g. \`letter_E.mp3\` / \`letter_A.mp3\` ~2.5KB, \`digit_1.mp3\` ~2.9KB) — clipped/unclear joins.
- Raw MP3 concat without pauses caused mumbled boundaries.
- Letter A and E both mapped to ای (identical sound) — A now اے, E remains ای.
- Digit zero text/audio now صفر (not زیرو).
- Middle phrase regenerates as براہِ کرم کاؤنٹر نمبر.
- Recall intro segment \`phrase_once_again.mp3\` (ایک بار پھر) added to the same voice family.

## Voice used for replacement atoms

- **ur-PK-UzmaNeural** — Pakistani female Urdu (Edge neural).
- **Not** ur-IN-Gul / Hindi paths.

## Samples

Open \`listening_review.html\` in this folder.
English wording was left unchanged.
`;
  fs.writeFileSync(path.join(OUT, 'LISTENING_NOTES.md'), notes, 'utf8');

  console.log('\nOpen', path.join(OUT, 'listening_review.html'));
  console.log('Pronunciation NOT ACCEPTED — no deploy performed.');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
