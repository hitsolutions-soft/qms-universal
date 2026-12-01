/**
 * Human-review assist: play each sample and attempt English STT transcription.
 * Pronunciation acceptance requires listening — this script does not auto-pass.
 */
const path = require('path');
const fs = require('fs');
const { execFileSync, spawnSync } = require('child_process');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', 'scratch', 'voice_samples');
const MANIFEST = path.join(ROOT, 'SAMPLE_MANIFEST.json');
const OUT = path.join(ROOT, 'LISTENING_REVIEW_NOTES.json');

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function playWav(file) {
  const ps = `
Add-Type -AssemblyName presentationCore
$p = New-Object System.Windows.Media.MediaPlayer
$p.Open([Uri]'${file.replace(/'/g, "''")}')
$p.Play()
Start-Sleep -Milliseconds 400
while ($p.NaturalDuration.HasTimeSpan -eq $false) { Start-Sleep -Milliseconds 50 }
$ms = [int]($p.NaturalDuration.TimeSpan.TotalMilliseconds + 400)
Start-Sleep -Milliseconds $ms
$p.Stop()
$p.Close()
`.trim();
  const tmp = path.join(ROOT, '_play_tmp.ps1');
  fs.writeFileSync(tmp, ps, 'utf8');
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmp], {
      stdio: 'ignore',
      timeout: 60000,
    });
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) {}
  }
}

function playMp3ViaShell(file) {
  // Use Windows Media Player COM briefly if available; else SoundPlayer won't work for mp3
  const ps = `
$wmp = New-Object -ComObject WMPlayer.OCX
$m = $wmp.newMedia('${file.replace(/'/g, "''")}')
$wmp.currentPlaylist.appendItem($m)
$wmp.controls.play()
Start-Sleep -Milliseconds 500
$dur = 0
try { $dur = [int]($m.duration * 1000) } catch {}
if ($dur -lt 800) { $dur = 4500 }
Start-Sleep -Milliseconds ($dur + 300)
$wmp.controls.stop()
$wmp.close()
`.trim();
  const tmp = path.join(ROOT, '_play_mp3_tmp.ps1');
  fs.writeFileSync(tmp, ps, 'utf8');
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmp], {
      stdio: 'ignore',
      timeout: 60000,
    });
    return true;
  } catch (e) {
    return false;
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) {}
  }
}

function tryEnglishStt(wavPath) {
  const ps = `
Add-Type -AssemblyName System.Speech
$engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine
try {
  $engine.SetInputToWaveFile('${wavPath.replace(/'/g, "''")}')
  $gb = New-Object System.Speech.Recognition.GrammarBuilder
  $gb.AppendDictation()
  $g = New-Object System.Speech.Recognition.Grammar $gb
  $engine.LoadGrammar($g)
  $result = $engine.Recognize([TimeSpan]::FromSeconds(20))
  if ($result -ne $null) { $result.Text } else { '' }
} catch {
  'STT_ERROR:' + $_.Exception.Message
} finally {
  $engine.Dispose()
}
`.trim();
  const tmp = path.join(ROOT, '_stt_tmp.ps1');
  fs.writeFileSync(tmp, '\uFEFF' + ps, 'utf8');
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmp], {
      encoding: 'utf8',
      timeout: 60000,
    });
    return String(out || '').trim();
  } catch (e) {
    return 'STT_ERROR:' + (e.message || 'failed');
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) {}
  }
}

(async () => {
  if (!fs.existsSync(MANIFEST)) {
    console.error('Missing SAMPLE_MANIFEST.json — generate samples first');
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  const notes = {
    reviewedAt: new Date().toISOString(),
    disclaimer:
      'This run PLAYED samples on the local machine and recorded assisting STT for English only. Final pronunciation acceptance is a human judgment, not an automated pass.',
    samples: [],
  };

  const approvedRef = path.join(__dirname, '..', 'backend', 'audio', 'ur', 'C001-counter1.mp3');
  const approvedHash = fs.existsSync(approvedRef) ? sha256(approvedRef) : null;

  for (const s of manifest.samples) {
    if (!s.absolutePath || !fs.existsSync(s.absolutePath)) {
      notes.samples.push({ ...s, played: false, error: 'missing_file' });
      continue;
    }
    const entry = {
      language: s.language,
      ticket: s.ticket,
      counter: s.counter,
      recall: s.recall,
      expectedWording: s.expectedWording,
      path: s.absolutePath,
      bytes: fs.statSync(s.absolutePath).size,
      sha256: sha256(s.absolutePath),
      played: false,
      sttText: null,
      listeningNotes: null,
    };

    console.log(`\n▶ Playing [${s.language}] ${path.basename(s.absolutePath)}`);
    console.log(`  Expected: ${s.expectedWording}`);

    if (s.language === 'en' && s.absolutePath.endsWith('.wav')) {
      playWav(s.absolutePath);
      entry.played = true;
      entry.sttText = tryEnglishStt(s.absolutePath);
      const expected = String(s.expectedWording || '').toLowerCase();
      const heard = String(entry.sttText || '').toLowerCase();
      entry.sttMentionsToken = heard.includes('token') || heard.includes('counter');
      entry.sttLooksPlausible = entry.sttMentionsToken && !heard.startsWith('stt_error');
      entry.listeningNotes = entry.sttLooksPlausible
        ? 'Played + STT captured speech-like English; human must still confirm digit-by-digit clarity'
        : 'Played; STT weak/unavailable — human ear review required before accepting pronunciation';
      console.log(`  STT: ${entry.sttText || '(empty)'}`);
    } else if (s.language === 'ur') {
      entry.played = playMp3ViaShell(s.absolutePath);
      if (s.ticket === 'C001' && s.counter === 1 && !s.recall && approvedHash) {
        entry.matchesApprovedReferenceHash = entry.sha256 === approvedHash;
      }
      entry.listeningNotes = entry.played
        ? 'Played via WMP; Urdu STT not used — human native-speaker review required for pronunciation acceptance'
        : 'Playback via WMP failed; open listening_review.html manually';
      console.log(`  ${entry.listeningNotes}`);
    }

    notes.samples.push(entry);
  }

  notes.pronunciationAccepted = false;
  notes.pronunciationAcceptanceBlockedReason =
    'Automated/assisted playback cannot establish pronunciation quality. Mark accepted only after human listening of all EN+UR samples in listening_review.html.';

  fs.writeFileSync(OUT, JSON.stringify(notes, null, 2));
  console.log('\nWrote', OUT);
  console.log('pronunciationAccepted=false (requires human listen)');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
