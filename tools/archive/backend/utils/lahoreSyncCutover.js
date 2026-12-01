'use strict';

/**
 * Lahore cloud cutover: prevent uploading pre-existing / copied Peshawar-era
 * outbox rows to a new Lahore-only Supabase project. Local rows stay intact.
 *
 * After abandoning pre-cutover pending rows, re-queue current reference
 * snapshots (not historical tickets) so FK parents exist for new tickets.
 */

const fs = require('fs');
const path = require('path');

const REFERENCE_ENTITY_TYPES = Object.freeze([
  'system_settings',
  'departments',
  'counters',
  'dispensers',
  'displays',
  'users',
]);

function resolveEnvPath() {
  try {
    return require('../config/resolveEnvPath').resolveQmsEnvPath();
  } catch (_) {
    if (process.env.QMS_RUNTIME_ROOT) {
      return path.join(process.env.QMS_RUNTIME_ROOT, '.env');
    }
    return null;
  }
}

function writeEnvKey(envPath, key, value) {
  if (!envPath) return;
  let text = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, 'm');
  if (re.test(text)) text = text.replace(re, line);
  else text = `${text.replace(/\s*$/, '')}\n${line}\n`;
  fs.writeFileSync(envPath, text, 'utf8');
  process.env[key] = String(value);
}

function cutoverAlreadyDone() {
  return Boolean(String(process.env.QMS_LAHORE_SYNC_CUTOVER_AT || '').trim());
}

/**
 * @param {import('../config/localDAL')} localDAL
 * @param {{ force?: boolean }} [options]
 */
async function performLahoreSyncCutover(localDAL, options = {}) {
  if (!options.force && cutoverAlreadyDone()) {
    return {
      skipped: true,
      reason: 'already_done',
      cutoverAt: process.env.QMS_LAHORE_SYNC_CUTOVER_AT,
    };
  }

  const abandoned = await localDAL.reconcileAllPendingOutbox(
    'lahore_cutover_baseline: do not upload pre-existing/copied records to Lahore cloud'
  );

  const requeued = await localDAL.requeueReferenceSnapshotsForCloud(REFERENCE_ENTITY_TYPES);

  const cutoverAt = new Date().toISOString();
  const envPath = resolveEnvPath();
  writeEnvKey(envPath, 'QMS_LAHORE_SYNC_CUTOVER_AT', cutoverAt);
  if (process.env.QMS_RUNTIME_ROOT) {
    const dedicated = path.join(process.env.QMS_RUNTIME_ROOT, 'supabase.env');
    if (fs.existsSync(dedicated) || fs.existsSync(path.join(process.env.QMS_RUNTIME_ROOT, 'supabase.env.example'))) {
      if (!fs.existsSync(dedicated) && fs.existsSync(path.join(process.env.QMS_RUNTIME_ROOT, 'supabase.env.example'))) {
        fs.copyFileSync(path.join(process.env.QMS_RUNTIME_ROOT, 'supabase.env.example'), dedicated);
      }
      if (fs.existsSync(dedicated)) writeEnvKey(dedicated, 'QMS_LAHORE_SYNC_CUTOVER_AT', cutoverAt);
    }
  }

  return {
    skipped: false,
    abandonedCount: abandoned,
    requeuedCount: requeued,
    cutoverAt,
    referenceTypes: [...REFERENCE_ENTITY_TYPES],
  };
}

module.exports = {
  REFERENCE_ENTITY_TYPES,
  cutoverAlreadyDone,
  performLahoreSyncCutover,
};
