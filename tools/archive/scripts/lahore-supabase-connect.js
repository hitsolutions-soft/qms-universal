#!/usr/bin/env node
'use strict';

/**
 * Verify Lahore Supabase API credentials and write them into the isolated
 * runtime .env (never ProgramData / Branch 1 / Peshawar). Service-role key
 * stays backend-only in .lahore-dev/runtime/.env — never logged.
 *
 * Usage:
 *   npm run lahore:supabase:connect           # verify + save, keep sync paused
 *   npm run lahore:supabase:connect -- --enable
 */

const path = require('path');
const {
  RUNTIME,
  ensureExamplePresent,
  loadSupabaseEnv,
  applyEnvToProcess,
  maskUrl,
  setLahoreCloudSyncPaused,
  assertSafeLahoreSupabaseTarget,
  isPlaceholder,
} = require('./lahore-supabase-env');

function wantEnable() {
  return process.argv.includes('--enable');
}

async function main() {
  ensureExamplePresent();
  const env = loadSupabaseEnv();
  applyEnvToProcess(env);

  const url = (process.env.SUPABASE_URL || '').trim();
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const anon = (process.env.SUPABASE_ANON_KEY || '').trim();

  if (!url || !key || isPlaceholder(url) || isPlaceholder(key)) {
    console.error('Fill real SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .lahore-dev/runtime/supabase.env first.');
    console.error('Use a NEW Lahore-only Supabase project. Never reuse Peshawar credentials.');
    process.exit(1);
  }

  assertSafeLahoreSupabaseTarget(env, { requireProvisioned: true });

  process.env.QMS_LAHORE_DEV = '1';
  process.env.QMS_LAHORE_PRODUCT = '1';
  process.env.QMS_RUNTIME_ROOT = RUNTIME;
  process.env.QMS_LAHORE_CLOUD_PROVISION = '1';
  delete process.env.QMS_PESHAWAR_DEV;
  delete process.env.QMS_PESHAWAR_CLOUD_PROVISION;

  if (!wantEnable()) {
    process.env.QMS_DISABLE_CLOUD_SYNC = '1';
  }

  const { spawnSync } = require('child_process');
  const args = [
    path.join(__dirname, '..', 'backend', 'scripts', 'provision-cloud-sync.js'),
    '--url', url,
    '--key', key,
  ];
  if (anon) args.push('--anon', anon);
  if (wantEnable()) args.push('--enable');

  console.log('\n=== Connect isolated Lahore runtime to Supabase ===');
  console.log(`Project: ${maskUrl(url)}`);
  console.log(`Sync after connect: ${wantEnable() ? 'ENABLED' : 'PAUSED (recommended until migrate verified)'}`);
  console.log('Service-role key: (redacted; written to backend runtime .env only)\n');

  const result = spawnSync(process.execPath, args, {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      QMS_LAHORE_DEV: '1',
      QMS_LAHORE_PRODUCT: '1',
      QMS_RUNTIME_ROOT: RUNTIME,
      QMS_LAHORE_CLOUD_PROVISION: '1',
      QMS_DISABLE_CLOUD_SYNC: wantEnable() ? '0' : '1',
      QMS_PESHAWAR_DEV: undefined,
      QMS_PESHAWAR_CLOUD_PROVISION: undefined,
    },
    stdio: 'inherit',
    windowsHide: true,
  });

  if (result.status !== 0) {
    process.exit(result.status || 1);
  }

  setLahoreCloudSyncPaused(!wantEnable());

  if (wantEnable()) {
    try {
      process.env.QMS_LAHORE_DEV = '1';
      process.env.QMS_RUNTIME_ROOT = RUNTIME;
      // Cutover runs inside the running app on Always On / configure; for CLI enable
      // we also stamp the marker so first boot skips uploading pre-existing outbox.
      const stamp = new Date().toISOString();
      const { writeEnvKey } = require('./lahore-supabase-env');
      // Do not invent cutover DB work here without a live pool — app performs full cutover.
      writeEnvKey(require('path').join(RUNTIME, '.env'), 'QMS_CLOUD_SCHEMA_READY', '1');
      console.log(`Schema-ready flag set for auto-active sync (${stamp}).`);
    } catch (e) {
      console.warn('Could not stamp schema-ready flag:', e.message);
    }
  }

  console.log('\nKeys mirrored into .lahore-dev/runtime (backend-only).');
  console.log('Restart isolated app with: npm run dev:lahore');
  if (!wantEnable()) {
    console.log('When schema + connection checks pass: npm run lahore:supabase:connect -- --enable');
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
