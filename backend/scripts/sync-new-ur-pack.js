#!/usr/bin/env node
/**
 * Promote backend/audio/new_ur → backend/audio/ur/segments
 *
 * The waiting-hall voice pipeline composes announcements from fixed segment
 * filenames (letter_*, digit_*, phrase_*). This script maps the human-friendly
 * new_ur pack into those runtime names without changing announcement logic.
 *
 * Safe by design:
 *  - Leaves new_ur untouched (source of truth)
 *  - Backs up existing segments before overwrite
 *  - Preserves phrase_once_again / archive assets if missing from new pack
 *  - Clears only composed ticket MP3 cache under audio/ur (not other audio)
 *  - Does not touch English audio, frontend, DB, or voice queue code
 *
 * Usage:
 *   node backend/scripts/sync-new-ur-pack.js
 *   node backend/scripts/sync-new-ur-pack.js --dry-run
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const NEW_UR = path.join(ROOT, 'audio', 'new_ur');
const AUDIO_UR = path.join(ROOT, 'audio', 'ur');
const SEGMENTS = path.join(AUDIO_UR, 'segments');

const PHRASE_MAP = Object.freeze({
  'Ticket-number.mp3': 'phrase_ticket_number.mp3',
  'please-counter-number.mp3': 'phrase_to_counter.mp3',
  'proceed.mp3': 'phrase_tashreef.mp3',
  // Recall prefix only ("ایک بار پھر") — never map the full-phrase demo samples
  'Recall.mp3': 'phrase_once_again.mp3',
  'recall.mp3': 'phrase_once_again.mp3',
});

const PRESERVE_IF_MISSING = Object.freeze([
  // phrase_once_again is installed from Phrases/Recall.mp3 when present
  'phrase_to_counter_urgent.mp3',
  'pause_short.mp3',
]);

const dryRun = process.argv.includes('--dry-run');

function fail(message, code = 1) {
  console.error(`❌ ${message}`);
  process.exit(code);
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function copyFile(src, dest) {
  if (dryRun) {
    console.log(`  [dry-run] ${path.basename(src)} → ${path.basename(dest)}`);
    return;
  }
  fs.copyFileSync(src, dest);
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function buildMappings() {
  const mappings = [];

  const lettersDir = path.join(NEW_UR, 'Letters');
  if (!fs.existsSync(lettersDir)) fail(`Missing folder: ${lettersDir}`);
  for (const file of fs.readdirSync(lettersDir)) {
    if (!/\.mp3$/i.test(file)) continue;
    const letter = path.basename(file, path.extname(file)).toUpperCase();
    if (!/^[A-Z]$/.test(letter)) {
      console.warn(`⚠️  Skipping unexpected letter file: ${file}`);
      continue;
    }
    mappings.push({
      src: path.join(lettersDir, file),
      destName: `letter_${letter}.mp3`,
      kind: 'letter',
    });
  }

  const numbersDir = path.join(NEW_UR, 'Numbers');
  if (!fs.existsSync(numbersDir)) fail(`Missing folder: ${numbersDir}`);
  for (const file of fs.readdirSync(numbersDir)) {
    if (!/\.mp3$/i.test(file)) continue;
    const base = path.basename(file, path.extname(file));
    // 0–9 for ticket digits; 10 ("دس") for counter ten when available
    if (!/^\d+$/.test(base)) {
      console.log(`ℹ️  Skipping non-numeric number asset: ${file}`);
      continue;
    }
    if (base !== '10' && !/^\d$/.test(base)) {
      console.log(`ℹ️  Skipping unused multi-digit number asset: ${file}`);
      continue;
    }
    mappings.push({
      src: path.join(numbersDir, file),
      destName: `digit_${base}.mp3`,
      kind: 'digit',
    });
  }

  const phrasesDir = path.join(NEW_UR, 'Phrases');
  if (!fs.existsSync(phrasesDir)) fail(`Missing folder: ${phrasesDir}`);
  for (const file of fs.readdirSync(phrasesDir)) {
    if (!/\.mp3$/i.test(file)) continue;
    // Case-insensitive phrase map; ignore "Recall full phrase" demos
    if (/full\s*phrase/i.test(file)) {
      console.log(`ℹ️  Skipping full-phrase demo (not a segment atom): ${file}`);
      continue;
    }
    const destName =
      PHRASE_MAP[file] ||
      PHRASE_MAP[Object.keys(PHRASE_MAP).find((k) => k.toLowerCase() === file.toLowerCase())];
    if (!destName) {
      console.warn(`⚠️  Unmapped phrase file left unused: ${file}`);
      continue;
    }
    mappings.push({
      src: path.join(phrasesDir, file),
      destName,
      kind: 'phrase',
    });
  }

  return mappings;
}

function backupSegments(stamp) {
  if (!fs.existsSync(SEGMENTS)) return null;
  const backupDir = path.join(AUDIO_UR, `segments_backup_${stamp}`);
  if (dryRun) {
    console.log(`[dry-run] would backup segments → ${backupDir}`);
    return backupDir;
  }
  ensureDir(backupDir);
  for (const name of fs.readdirSync(SEGMENTS)) {
    const src = path.join(SEGMENTS, name);
    if (!fs.statSync(src).isFile()) continue;
    fs.copyFileSync(src, path.join(backupDir, name));
  }
  return backupDir;
}

function clearComposedCache(stamp) {
  ensureDir(AUDIO_UR);
  const files = fs
    .readdirSync(AUDIO_UR)
    .filter((name) => /^[A-Z0-9]+-counter\d+(?:-recall)?\.mp3$/i.test(name));

  if (files.length === 0) {
    console.log('ℹ️  No composed announcement cache to clear.');
    return null;
  }

  const backupDir = path.join(AUDIO_UR, `composed_backup_${stamp}`);
  if (dryRun) {
    console.log(`[dry-run] would move ${files.length} composed files → ${backupDir}`);
    return backupDir;
  }

  ensureDir(backupDir);
  for (const name of files) {
    fs.renameSync(path.join(AUDIO_UR, name), path.join(backupDir, name));
  }
  console.log(`🧹 Cleared ${files.length} composed announcement cache file(s).`);
  return backupDir;
}

function writeManifest(mappings, stamp) {
  const entries = [];
  const files = fs
    .readdirSync(SEGMENTS)
    .filter((n) => n.endsWith('.mp3') && n !== 'phrase_to_counter_urgent.mp3')
    .sort();

  for (const filename of files) {
    const full = path.join(SEGMENTS, filename);
    const stat = fs.statSync(full);
    entries.push({
      filename,
      bytes: stat.size,
      sha256: sha256File(full),
      text: null,
    });
  }

  const manifest = {
    generatedAt: new Date().toISOString(),
    voice: 'new_ur_pack',
    locale: 'ur-PK',
    pronunciationAcceptance: 'PENDING_LISTEN',
    sourcePack: 'backend/audio/new_ur',
    syncedAt: stamp,
    note:
      'Promoted from new_ur Letters/Numbers/Phrases into runtime letter_*/digit_*/phrase_* segments. Phrases/Recall.mp3 → phrase_once_again.mp3. Numbers/10.mp3 → digit_10.mp3 (counter ten). Samples are reference-only.',
    mappedCount: mappings.length,
    segments: entries,
  };

  const manifestPath = path.join(SEGMENTS, 'SEGMENT_VOICE_MANIFEST.json');
  if (dryRun) {
    console.log(`[dry-run] would write ${manifestPath}`);
    return;
  }
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

function main() {
  console.log('🔊 HitzQMS — sync new_ur → ur/segments');
  console.log(`   source : ${NEW_UR}`);
  console.log(`   target : ${SEGMENTS}`);
  if (dryRun) console.log('   mode   : DRY RUN');

  if (!fs.existsSync(NEW_UR)) {
    fail(`new_ur pack not found at ${NEW_UR}`);
  }

  const mappings = buildMappings();
  if (mappings.length < 30) {
    fail(`Expected a full letter/digit/phrase set; only mapped ${mappings.length} files.`);
  }

  for (const item of mappings) {
    const size = fs.statSync(item.src).size;
    if (size < 500) fail(`Corrupt/too-small source: ${item.src} (${size} bytes)`);
  }

  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
    .replace('T', '_');

  const previousSnapshot = fs.existsSync(SEGMENTS)
    ? Object.fromEntries(
        fs
          .readdirSync(SEGMENTS)
          .filter((n) => n.endsWith('.mp3'))
          .map((n) => [n, path.join(SEGMENTS, n)])
      )
    : {};

  const backupDir = backupSegments(stamp);
  ensureDir(SEGMENTS);

  console.log(`📦 Installing ${mappings.length} segment file(s)...`);
  for (const item of mappings) {
    copyFile(item.src, path.join(SEGMENTS, item.destName));
  }

  for (const name of PRESERVE_IF_MISSING) {
    const dest = path.join(SEGMENTS, name);
    if (fs.existsSync(dest)) continue;
    const fromBackup = previousSnapshot[name];
    if (fromBackup && fs.existsSync(fromBackup)) {
      console.log(`♻️  Preserving prior asset not in new_ur: ${name}`);
      copyFile(fromBackup, dest);
      continue;
    }
    if (backupDir && fs.existsSync(path.join(backupDir, name))) {
      console.log(`♻️  Preserving prior asset not in new_ur: ${name}`);
      copyFile(path.join(backupDir, name), dest);
      continue;
    }
    // Last resort: packaged installer resources from a prior build
    const packagedCandidates = [
      path.join(ROOT, '..', 'dist-installer-v2', 'win-unpacked', 'resources', 'app', 'backend', 'audio', 'ur', 'segments', name),
      path.join(ROOT, '..', 'dist-installer', 'win-unpacked', 'resources', 'app', 'backend', 'audio', 'ur', 'segments', name),
    ];
    const packagedHit = packagedCandidates.find((p) => fs.existsSync(p));
    if (packagedHit) {
      console.log(`♻️  Restored ${name} from packaged prior build`);
      copyFile(packagedHit, dest);
      continue;
    }
    console.warn(`⚠️  Missing optional asset (not in new_ur): ${name}`);
  }

  const composedBackup = clearComposedCache(stamp);
  if (!dryRun) writeManifest(mappings, stamp);

  console.log('✅ Sync complete.');
  if (backupDir) console.log(`   segments backup : ${backupDir}`);
  if (composedBackup) console.log(`   composed backup : ${composedBackup}`);
  console.log('   runtime path     : backend/audio/ur/segments');
  console.log('   source pack kept : backend/audio/new_ur (unchanged)');
  console.log('ℹ️  Samples/ are reference demos only and were not installed.');
}

main();
