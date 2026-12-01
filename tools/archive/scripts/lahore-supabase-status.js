#!/usr/bin/env node
'use strict';

const http = require('http');
const https = require('https');
const net = require('net');
const {
  ensureExamplePresent,
  loadSupabaseEnv,
  statusSummary,
  maskUrl,
  isPlaceholder,
  assertSafeLahoreSupabaseTarget,
} = require('./lahore-supabase-env');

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

/** Probe REST root with service role — never logs the key. */
function probeSupabaseApi(urlStr, serviceRoleKey) {
  return new Promise((resolve) => {
    if (!urlStr || !serviceRoleKey || isPlaceholder(urlStr) || isPlaceholder(serviceRoleKey)) {
      return resolve({ ok: false, skipped: true, error: 'credentials not provisioned' });
    }
    let url;
    try {
      url = new URL(urlStr);
    } catch (e) {
      return resolve({ ok: false, error: 'invalid url' });
    }
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: '/rest/v1/',
        method: 'GET',
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
        },
        timeout: 8000,
      },
      (res) => {
        const ok = res.statusCode === 200 || res.statusCode === 204;
        resolve({ ok, statusCode: res.statusCode, host: url.hostname });
      }
    );
    req.on('error', (err) => resolve({ ok: false, error: err.message, host: url.hostname }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'timeout', host: url.hostname });
    });
    req.end();
  });
}

async function main() {
  const ensured = ensureExamplePresent();
  if (ensured.created) {
    console.log('Created supabase.env from example. Fill in your NEW Lahore project values.');
  }

  const env = loadSupabaseEnv();
  const workerPort = parseInt(process.env.LAHORE_HTTP_PORT || env.PORT || '5200', 10);
  const workerListening = await probePort(workerPort);
  let workerSync = null;
  if (workerListening) {
    workerSync = await probeSyncStatus(workerPort);
  }

  let apiProbe = { ok: false, skipped: true };
  try {
    assertSafeLahoreSupabaseTarget(env);
    if (!isPlaceholder(env.SUPABASE_URL) && !isPlaceholder(env.SUPABASE_SERVICE_ROLE_KEY)) {
      apiProbe = await probeSupabaseApi(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
    }
  } catch (e) {
    apiProbe = { ok: false, error: e.message, forbidden: true };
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
    apiReachable: apiProbe.skipped ? null : Boolean(apiProbe.ok),
  });

  console.log('\n=== IBCC Lahore — Supabase environment status ===');
  console.log(`Runtime dir              : ${s.runtime}`);
  console.log(`App .env                 : ${s.appEnvFile}`);
  console.log(`supabase.env             : ${s.supabaseEnvFile}`);
  console.log(`Project URL              : ${s.projectUrl}`);
  console.log(`Service role key         : ${s.hasServiceRoleKey ? 'set (redacted; backend-only)' : 'MISSING'}`);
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
  if (s.forbiddenTarget) {
    console.log(`Destination guard        : BLOCKED — ${s.forbiddenTarget.message}`);
  } else {
    console.log('Destination guard        : OK (no known Peshawar/Branch 1 target)');
  }
  if (apiProbe.skipped) {
    console.log('Remote API probe         : skipped (credentials not filled)');
  } else if (apiProbe.forbidden) {
    console.log(`Remote API probe         : refused — ${apiProbe.error}`);
  } else if (apiProbe.ok) {
    console.log(`Remote API probe         : OK (${maskUrl(env.SUPABASE_URL)} HTTP ${apiProbe.statusCode})`);
  } else {
    console.log(`Remote API probe         : FAILED (${apiProbe.error || `HTTP ${apiProbe.statusCode}`})`);
  }
  console.log(`HTTP worker port ${String(workerPort).padEnd(5)}   : ${workerListening ? 'LISTENING' : 'not listening'}`);
  if (workerListening && workerSync && workerSync.ok && workerSync.json) {
    console.log(
      `Live /api/sync/status     : paused=${workerSync.json.isPaused} provisioned=${workerSync.json.isProvisioned} online=${workerSync.json.isOnline}`
    );
  } else if (workerListening) {
    console.log('Live /api/sync/status     : unreachable or invalid response');
  } else {
    console.log('Live sync worker          : not running (start with npm run dev:lahore to observe worker)');
  }
  console.log(`Status summary           : ${s.syncStateLabel}`);
  console.log('Branch 1 / Peshawar cloud: never used by these tools\n');

  if (s.forbiddenTarget) {
    process.exitCode = 1;
    return;
  }
  if (!s.credentialsProvisioned || !s.hasDbUrl) {
    console.log('Next: npm start → InitialSetup (optional cloud) or Settings → Cloud sync');
    console.log('  (or create a NEW Lahore Supabase project and re-run setup with cloud details)');
    console.log('Do not reuse Peshawar credentials. Configure via InitialSetup /api/sync/configure only.');
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
