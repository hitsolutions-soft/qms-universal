const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const manifestPath = 'backend/config/audioEligibilityManifest.json';
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

const targets = [
  { filename: 'O008-counter1.mp3', ticketNumber: 'O008', counterNumber: 1, isRecall: false },
  { filename: '0008-counter1.mp3', ticketNumber: '0008', counterNumber: 1, isRecall: false },
  { filename: 'A008-counter1.mp3', ticketNumber: 'A008', counterNumber: 1, isRecall: false }
];

for (const t of targets) {
  const filePath = path.join('backend/audio/ur', t.filename);
  if (!fs.existsSync(filePath)) {
    console.warn(`File not found: ${filePath}`);
    continue;
  }
  const buf = fs.readFileSync(filePath);
  const hash = crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();

  const existingIdx = manifest.files.findIndex(f => f.filename === t.filename);
  const entry = {
    filename: t.filename,
    ticketNumber: t.ticketNumber,
    counterNumber: t.counterNumber,
    isRecall: t.isRecall,
    technicalProvenance: 'legacy_candidate',
    humanVoiceApproval: 'approved',
    eligibleForPlayback: true,
    size: buf.length,
    sha256: hash,
    notes: `Human-approved legacy candidate (${t.ticketNumber} at Counter ${t.counterNumber}); verified complete-sentence announcement; eligible for operational playback.`
  };

  if (existingIdx >= 0) {
    manifest.files[existingIdx] = entry;
    console.log(`Updated existing manifest entry for ${t.filename}`);
  } else {
    manifest.files.push(entry);
    console.log(`Added new manifest entry for ${t.filename}`);
  }
}

// Update counts
manifest.totalFiles = manifest.files.length;
manifest.counts.totalFiles = manifest.files.length;
manifest.counts.eligible = manifest.files.filter(f => f.eligibleForPlayback).length;
manifest.counts.ineligible = manifest.files.filter(f => !f.eligibleForPlayback).length;
manifest.counts.approved_legacy_candidates = manifest.files.filter(f => f.humanVoiceApproval === 'approved' && f.technicalProvenance === 'legacy_candidate').length;

fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
console.log(`Manifest updated successfully! Total files: ${manifest.totalFiles}, Eligible: ${manifest.counts.eligible}`);
