/**
 * Build E001→counter2 call/recall samples in the SAME voice family as the
 * approved C001→counter1 reference. Does NOT modify C001-counter1.mp3.
 *
 * Reference identity (frozen):
 *   backend/audio/ur/C001-counter1.mp3
 *   sha256 53636403CB2631E3B01260A6E35F44566F02C0390056F97D32B7415FC38704E9
 *   size 53760 — approved_reference_recording (Sample 1)
 *   MPEG-2 Layer III 24 kHz mono 64 kbps, header fff384c4, 0xAA trailing pad
 *   Pipeline: historical complete-sentence asset (Google Translate TTS segment
 *   family + trim/pad). NOT ur-PK-UzmaNeural regenerator.
 */
const path = require('path');
const fs = require('fs');
const https = require('https');
const crypto = require('crypto');
const { UrduAudioGenerator } = require('../backend/services/urduAudioGenerator');
const { getUrduAnnouncementMessage, getEnglishAnnouncementMessage } = require('../backend/utils/voiceLanguage');

const ROOT = path.join(__dirname, '..');
const AUDIO = path.join(ROOT, 'backend', 'audio', 'ur');
const SEG = path.join(AUDIO, 'segments');
const REF = path.join(AUDIO, 'C001-counter1.mp3');
const REF_SHA =
  '53636403cb2631e3b01260a6e35f44566f02c0390056f97d32b7415fc38704e9';
const OUT = path.join(ROOT, 'scratch', 'voice_samples', 'c001_reference_match');

function sha256(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function ensureDir(d) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

function fetchGoogleUrMp3(text) {
  return new Promise((resolve, reject) => {
    const url =
      'https://translate.google.com/translate_tts?ie=UTF-8&q=' +
      encodeURIComponent(text) +
      '&tl=ur&client=tw-ob';
    const req = https.get(
      url,
      { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 10000 },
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

function mpegHead(p) {
  const b = fs.readFileSync(p);
  let trailAA = 0;
  for (let i = b.length - 1; i >= 0 && b[i] === 0xaa; i--) trailAA++;
  return {
    bytes: b.length,
    head: b.slice(0, 4).toString('hex'),
    trailAA,
    sha256: sha256(p),
  };
}

(async () => {
  ensureDir(OUT);

  if (!fs.existsSync(REF) || sha256(REF) !== REF_SHA) {
    const staging = path.join(
      ROOT,
      'scratch',
      'voice_staging',
      'output',
      'reference_female_sample1_C001_counter1.mp3'
    );
    if (fs.existsSync(staging) && sha256(staging) === REF_SHA) {
      fs.copyFileSync(staging, REF);
    } else {
      throw new Error('Approved C001 reference missing or hash mismatch — aborting');
    }
  }

  // Recall intro in the same Google tl=ur family as original Sept-25 segments
  const oncePath = path.join(SEG, 'phrase_once_again.mp3');
  if (!fs.existsSync(oncePath) || fs.statSync(oncePath).size < 800) {
    const buf = await fetchGoogleUrMp3('ایک بار پھر');
    if (!buf || buf.length < 800) throw new Error('Failed to fetch phrase_once_again');
    fs.writeFileSync(oncePath, buf);
    console.log('Wrote phrase_once_again.mp3', buf.length, '(Google tl=ur, segment family)');
  }

  const gen = new UrduAudioGenerator(AUDIO, (d) => ensureDir(d));

  // Prove C001 is protected
  const protectedTry = gen.composeFromLocalSegments('C001', 1, false, { force: true });
  if (!protectedTry.protectedReference && sha256(REF) !== REF_SHA) {
    throw new Error('C001 reference was altered — stop');
  }
  if (sha256(REF) !== REF_SHA) throw new Error('C001 hash changed during compose');

  const call = gen.composeFromLocalSegments('E001', 2, false, { force: true });
  const recall = gen.composeFromLocalSegments('E001', 2, true, { force: true });
  if (!call.success || !recall.success) {
    throw new Error(`Compose failed call=${JSON.stringify(call)} recall=${JSON.stringify(recall)}`);
  }

  const samples = [];
  for (const [label, file, recallFlag] of [
    ['reference_C001_counter1_UNCHANGED', 'C001-counter1.mp3', false],
    ['E001_counter2_call', call.filename, false],
    ['E001_counter2_recall', recall.filename, true],
  ]) {
    const src = path.join(AUDIO, file);
    const dest = path.join(OUT, file);
    fs.copyFileSync(src, dest);
    const meta = mpegHead(dest);
    const ticket = file.startsWith('C001') ? 'C001' : 'E001';
    const counter = file.includes('counter1') && ticket === 'C001' ? 1 : 2;
    samples.push({
      label,
      file,
      ...meta,
      expectedWording: getUrduAnnouncementMessage(ticket, counter, recallFlag),
      englishUnchanged: getEnglishAnnouncementMessage(ticket, counter, recallFlag),
      segmentOrder:
        ticket === 'E001'
          ? recallFlag
            ? recall.segmentOrder
            : call.segmentOrder
          : ['APPROVED_COMPLETE_SENTENCE_REFERENCE'],
      provenance:
        ticket === 'C001'
          ? 'approved_reference_recording_sample1_frozen'
          : 'composed_female_segments_c001_reference_family',
    });
    console.log(label, meta);
  }

  const html = `<!DOCTYPE html>
<html lang="ur"><head><meta charset="utf-8"/><title>C001 reference match — E001 samples</title>
<style>
body{font-family:Segoe UI,sans-serif;margin:24px;background:#f8fafc;color:#0f172a}
.banner{background:#fff7ed;border:1px solid #fdba74;padding:12px;border-radius:8px;margin:16px 0}
.ok{background:#ecfdf5;border:1px solid #6ee7b7;padding:12px;border-radius:8px;margin:16px 0}
table{border-collapse:collapse;width:100%;background:#fff}
th,td{border:1px solid #e2e8f0;padding:10px;vertical-align:top;font-size:14px}
th{background:#f1f5f9} code{font-size:12px;white-space:pre-wrap}
</style></head><body>
<h1>Urdu samples matched to approved C001 reference</h1>
<div class="ok"><strong>C001 → counter 1:</strong> frozen approved reference (not regenerated).<br/>
<code>sha256 ${REF_SHA}</code> · 53760 bytes · Sample 1</div>
<div class="banner"><strong>E001 → counter 2:</strong> NOT ACCEPTED until you listen.<br/>
Built from the same original female segment family as C001 (Google <code>tl=ur</code> atoms + compose + 0xAA pad).<br/>
Not Uzma / not Hindi-IN. English unchanged. No deploy.</div>
<table><thead><tr><th>Sample</th><th>Wording</th><th>Meta</th><th>Play</th></tr></thead><tbody>
${samples
  .map(
    (s) => `<tr>
  <td>${s.label}<br/><code>${s.file}</code></td>
  <td><code>${s.expectedWording}</code></td>
  <td>bytes=${s.bytes}<br/>head=${s.head}<br/>trailAA=${s.trailAA}<br/>sha=${s.sha256.slice(0, 16)}…<br/>${s.provenance}</td>
  <td><audio controls preload="metadata" src="${s.file}"></audio></td>
</tr>`
  )
  .join('\n')}
</tbody></table>
</body></html>`;

  fs.writeFileSync(path.join(OUT, 'listening_review.html'), html, 'utf8');
  fs.writeFileSync(
    path.join(OUT, 'REFERENCE_AND_SAMPLES.json'),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        pronunciationAcceptance: 'NOT_ACCEPTED_FOR_E001',
        c001Reference: {
          acceptance: 'APPROVED_FROZEN',
          path: REF,
          sha256: REF_SHA,
          size: 53760,
          technicalProvenance: 'approved_reference_recording',
          voiceFamily:
            'Female Urdu complete-sentence Sample 1 (Google tl=ur segment lineage + trim/pad); MPEG fff384c4 @ 24kHz mono 64kbps',
          notGeneratedBy: 'ur-PK-UzmaNeural regenerator',
        },
        e001Pipeline: {
          segmentsSource:
            'deploy_voice_announcements_backup_20261017_011207/backend/audio/ur/segments (original Sept-25 female atoms)',
          compose: 'UrduAudioGenerator.composeFromLocalSegments',
          padding: 'applyReferenceStylePadding (179 x 0xAA)',
          recallIntro: 'phrase_once_again.mp3 via Google tl=ur (same family as segment atoms)',
        },
        samples,
      },
      null,
      2
    ),
    'utf8'
  );

  console.log('\nOpen', path.join(OUT, 'listening_review.html'));
  console.log('C001 frozen. E001 pending listening approval. No deploy.');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
