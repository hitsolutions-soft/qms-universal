#!/usr/bin/env node
'use strict';

/**
 * Verify Peshawar Supabase API credentials and write them into the isolated
 * runtime .env (never ProgramData / Branch 1). Optionally enable cloud sync.
 *
 * Usage:
 *   npm run peshawar:supabase:connect           # verify + save, keep sync paused
 *   npm run peshawar:supabase:connect -- --enable
 */

const path = require('path');
const {
  RUNTIME,
  ensureExamplePresent,
  loadSupabaseEnv,
  applyEnvToProcess,
  maskUrl,
  setPeshawarCloudSyncPaused,
} = require('./peshawar-supabase-env');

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

  if (!url || !key || /YOUR_|YOUR-|PROJECT_REF|changeme/i.test(url + key)) {
    console.error('Fill real SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .peshawar-dev/runtime/supabase.env first.');
    process.exit(1);
  }

  process.env.QMS_PESHAWAR_DEV = '1';
  process.env.QMS_RUNTIME_ROOT = RUNTIME;
  process.env.QMS_PESHAWAR_CLOUD_PROVISION = '1';

  // Keep paused unless --enable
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

  console.log('\n=== Connect isolated Peshawar runtime to Supabase ===');
  console.log(`Project: ${maskUrl(url)}`);
  console.log(`Sync after connect: ${wantEnable() ? 'ENABLED' : 'PAUSED (recommended until migrate verified)'}\n`);

  const result = spawnSync(process.execPath, args, {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      QMS_PESHAWAR_DEV: '1',
      QMS_RUNTIME_ROOT: RUNTIME,
      QMS_PESHAWAR_CLOUD_PROVISION: '1',
      QMS_DISABLE_CLOUD_SYNC: wantEnable() ? '0' : '1',
    },
    stdio: 'inherit',
    windowsHide: true,
  });

  if (result.status !== 0) {
    process.exit(result.status || 1);
  }

  // Keep both isolated runtime files aligned (fail-closed unless --enable).
  setPeshawarCloudSyncPaused(!wantEnable());

  console.log('\nAlso mirrored keys live in .peshawar-dev/runtime/supabase.env');
  console.log('Restart isolated app with: npm run dev:peshawar');
  if (!wantEnable()) {
    console.log('When ready to sync outbox: npm run peshawar:supabase:connect -- --enable');
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
