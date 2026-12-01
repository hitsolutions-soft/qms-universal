#!/usr/bin/env node
'use strict';

/**
 * Interactively collect Lahore-only Supabase credentials into
 * .lahore-dev/runtime/supabase.env without printing secret values.
 *
 * Usage: npm run lahore:supabase:prompt
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const {
  RUNTIME,
  SUPABASE_ENV,
  ensureExamplePresent,
  assertSafeLahoreSupabaseTarget,
  writeEnvKey,
  maskUrl,
  redactDbUrl,
  isPlaceholder,
} = require('./lahore-supabase-env');

function ask(rl, question, { secret = false } = {}) {
  return new Promise((resolve) => {
    if (!secret) {
      rl.question(question, (answer) => resolve(String(answer || '').trim()));
      return;
    }
    // Best-effort mute: do not echo typed characters to stdout.
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    if (stdin.isTTY) stdin.setRawMode(true);
    process.stdout.write(question);
    let buf = '';
    const onData = (ch) => {
      const s = ch.toString('utf8');
      if (s === '\n' || s === '\r' || s === '\u0004') {
        stdin.removeListener('data', onData);
        if (stdin.isTTY) stdin.setRawMode(Boolean(wasRaw));
        process.stdout.write('\n');
        resolve(buf.trim());
        return;
      }
      if (s === '\u0003') {
        process.stdout.write('\n');
        process.exit(130);
      }
      if (s === '\u007f' || s === '\b') {
        buf = buf.slice(0, -1);
        return;
      }
      buf += s;
    };
    stdin.on('data', onData);
  });
}

async function main() {
  ensureExamplePresent();
  console.log('=== Lahore Supabase credentials (local config only) ===');
  console.log(`Writes: ${SUPABASE_ENV}`);
  console.log('Never reuse Peshawar / Branch 1 credentials. Secrets are not printed.\n');

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const url = await ask(rl, 'SUPABASE_URL (https://xxxx.supabase.co): ');
    const anon = await ask(rl, 'SUPABASE_ANON_KEY (optional, Enter to skip): ', { secret: true });
    const service = await ask(rl, 'SUPABASE_SERVICE_ROLE_KEY (required): ', { secret: true });
    const dbUrl = await ask(rl, 'SUPABASE_DB_URL (optional, for migrations): ', { secret: true });

    if (isPlaceholder(url) || isPlaceholder(service)) {
      console.error('URL and service-role key are required (non-placeholder).');
      process.exit(1);
    }

    const draft = {
      SUPABASE_URL: url,
      SUPABASE_ANON_KEY: anon,
      SUPABASE_SERVICE_ROLE_KEY: service,
      SUPABASE_DB_URL: dbUrl,
    };
    assertSafeLahoreSupabaseTarget(draft, { requireProvisioned: true });

    writeEnvKey(SUPABASE_ENV, 'SUPABASE_URL', url);
    writeEnvKey(SUPABASE_ENV, 'SUPABASE_SERVICE_ROLE_KEY', service);
    if (anon) writeEnvKey(SUPABASE_ENV, 'SUPABASE_ANON_KEY', anon);
    if (dbUrl) writeEnvKey(SUPABASE_ENV, 'SUPABASE_DB_URL', dbUrl);
    // Keep paused until migrate/connect validates schema, then connect --enable.
    writeEnvKey(SUPABASE_ENV, 'QMS_DISABLE_CLOUD_SYNC', '1');

    console.log('\nSaved (values redacted):');
    console.log(`  URL: ${maskUrl(url)}`);
    console.log(`  Service role: (set, length=${service.length})`);
    console.log(`  Anon: ${anon ? `(set, length=${anon.length})` : '(empty)'}`);
    console.log(`  DB URL: ${dbUrl ? redactDbUrl(dbUrl) : '(empty)'}`);
    console.log('\nNext:');
    console.log('  npm run lahore:supabase:migrate');
    console.log('  npm run lahore:supabase:connect -- --enable');
    console.log('  npm run dev:lahore');
  } finally {
    rl.close();
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
