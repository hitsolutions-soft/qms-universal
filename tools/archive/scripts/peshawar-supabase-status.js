#!/usr/bin/env node
'use strict';

const http = require('http');
const net = require('net');
const {
  ensureExamplePresent,
  loadSupabaseEnv,
  statusSummary,
} = require('./peshawar-supabase-env');

function probePort(port, host = '127.0.0.1', timeoutMs = 700) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (ok) => {
      try {
        socket.destroy();
      } catch (_) {}
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => done(true));
    socket.on('timeout', () => done(false));
    socket.on('error', () => done(false));
  });
}

function probeSyncStatus(port) {
  return new Promise((resolve) => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port,
        path: '/api/sync/status',
        timeout: 1500,
      },
      (res) => {
        let body = '';
        res.on('data', (c) => {
          body += c;
        });
        res.on('end', () => {
          try {
            resolve({ ok: res.statusCode === 200, json: JSON.parse(body) });
          } catch (_) {
            resolve({ ok: false, json: null });
          }
        });
      }
    );
    req.on('error', () => resolve({ ok: false, json: null }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, json: null });
    });
  });
}

async function main() {
  const ensured = ensureExamplePresent();
  if (ensured.created) {
    console.log('Created supabase.env from example. Fill in your NEW Peshawar project values.');
  }

  const env = loadSupabaseEnv();
  const workerPort = parseInt(process.env.PESHAWAR_HTTP_PORT || env.PORT || '5100', 10);
  const workerListening = await probePort(workerPort);
  let workerSync = null;
  if (workerListening) {
    workerSync = await probeSyncStatus(workerPort);
  }

  const s = statusSummary(env, {
    workerPort,
    workerRunning: Boolean(
      workerListening &&
        workerSync &&
        workerSync.ok &&
        workerSync.json &&
        workerSync.json.isPaused === false &&
        workerSync.json.isProvisioned === true
    ),
    apiReachable: null, // optional; avoid network calls unless needed
  });

  console.log('\n=== IBCC Peshawar — Supabase environment status ===');
  console.log(`Runtime dir              : ${s.runtime}`);
  console.log(`App .env                 : ${s.appEnvFile}`);
  console.log(`supabase.env             : ${s.supabaseEnvFile}`);
  console.log(`Project URL              : ${s.projectUrl}`);
  console.log(`Service role key         : ${s.hasServiceRoleKey ? 'set (redacted)' : 'MISSING'}`);
  console.log(`Anon key                 : ${s.hasAnonKey ? 'set (redacted)' : 'missing (optional)'}`);
  console.log(`DB migrate URL           : ${s.hasDbUrl ? s.dbUrlMasked : 'MISSING (required to push migrations)'}`);
  console.log('');
  console.log('--- Independent states ---');
  console.log(`Credentials provisioned  : ${s.credentialsProvisioned ? 'YES' : 'NO'}`);
  console.log(`Sync destination configured: ${s.syncConfigured ? 'YES' : 'NO'}`);
  console.log(`Flag in .env             : ${s.flagEnv}`);
  console.log(`Flag in supabase.env     : ${s.flagSupabaseEnv}`);
  console.log(`Effective flag           : ${s.flagEffective} (${s.flagReason})`);
  console.log(`Cloud sync worker flag   : ${s.syncPaused ? 'PAUSED' : 'ENABLED'}`);
  console.log(`HTTP worker port ${String(workerPort).padEnd(5)}   : ${workerListening ? 'LISTENING' : 'not listening'}`);
  if (workerListening && workerSync && workerSync.ok && workerSync.json) {
    console.log(
      `Live /api/sync/status     : paused=${workerSync.json.isPaused} provisioned=${workerSync.json.isProvisioned} online=${workerSync.json.isOnline}`
    );
  } else if (workerListening) {
    console.log('Live /api/sync/status     : unreachable or invalid response');
  } else {
    console.log('Live sync worker          : not running (start with npm run dev:peshawar to observe worker)');
  }
  console.log(`Status summary           : ${s.syncStateLabel}`);
  console.log('Branch 1                 : never used by these tools\n');

  if (!s.credentialsProvisioned || !s.hasDbUrl) {
    console.log('Next: edit .peshawar-dev\\runtime\\supabase.env then run:');
    console.log('  npm run peshawar:supabase:migrate');
    console.log('  npm run peshawar:supabase:connect');
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
