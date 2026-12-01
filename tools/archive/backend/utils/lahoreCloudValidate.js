'use strict';

/**
 * Validate Lahore Supabase destination beyond saving URL/key.
 * Connection OK ≠ schema ready ≠ sync ready.
 * Never logs secrets.
 */

const http = require('http');
const https = require('https');
const { assertLahoreCloudDestination } = require('./lahoreCloudGuard');

const REQUIRED_TABLES = Object.freeze(['tickets', 'counters', 'departments']);

function probeRest(urlStr, serviceRoleKey, pathSuffix, timeoutMs = 8000) {
  let url;
  try {
    url = new URL(urlStr);
  } catch (e) {
    return Promise.resolve({ ok: false, error: `Invalid URL: ${e.message}` });
  }
  const isHttps = url.protocol === 'https:';
  const client = isHttps ? https : http;
  const path = pathSuffix.startsWith('/') ? pathSuffix : `/${pathSuffix}`;

  return new Promise((resolve) => {
    const req = client.request(
      {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path,
        method: 'GET',
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
          Accept: 'application/json',
        },
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.on('data', (c) => {
          if (body.length < 4000) body += c;
        });
        res.on('end', () => {
          resolve({
            ok: res.statusCode === 200 || res.statusCode === 204,
            statusCode: res.statusCode,
            body,
          });
        });
      }
    );
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'Connection timed out' });
    });
    req.end();
  });
}

/**
 * @returns {Promise<{
 *   connectionOk: boolean,
 *   schemaReady: boolean,
 *   readyForSync: boolean,
 *   missingTables: string[],
 *   migrationGuidance: string[],
 *   error?: string,
 *   authError?: boolean
 * }>}
 */
async function validateLahoreCloudDestination({
  supabaseUrl,
  supabaseServiceRoleKey,
  supabaseAnonKey = '',
}) {
  assertLahoreCloudDestination(supabaseUrl, {
    supabaseServiceRoleKey,
    supabaseAnonKey,
  });

  const root = await probeRest(supabaseUrl, supabaseServiceRoleKey, '/rest/v1/');
  if (!root.ok) {
    const authError = root.statusCode === 401 || root.statusCode === 403;
    return {
      connectionOk: false,
      schemaReady: false,
      readyForSync: false,
      missingTables: [...REQUIRED_TABLES],
      authError,
      error: root.error || `Cloud endpoint HTTP ${root.statusCode}`,
      migrationGuidance: [
        'Create a NEW Lahore-only Supabase project (never reuse Peshawar).',
        'Confirm the project URL and service-role key.',
        'Apply schema with: npm run lahore:supabase:migrate (requires SUPABASE_DB_URL).',
        'Then re-run cloud configure in the app. Sync stays paused until schema validates.',
      ],
    };
  }

  const missingTables = [];
  for (const table of REQUIRED_TABLES) {
    const probe = await probeRest(
      supabaseUrl,
      supabaseServiceRoleKey,
      `/rest/v1/${table}?select=id&limit=1`
    );
    // 200 = table exists; 404/PGRST205 = missing relation
    if (!probe.ok) {
      missingTables.push(table);
    }
  }

  const schemaReady = missingTables.length === 0;
  const guidance = schemaReady
    ? [
        'Schema looks present. Keep sync paused until you confirm migrate/connect checks.',
        'Enable Always On only after a successful paused validate.',
      ]
    : [
        'Credentials reached Supabase, but required QMS tables are missing or inaccessible.',
        `Missing/inaccessible: ${missingTables.join(', ') || '(unknown)'}.`,
        'Apply cloud migrations to this Lahore project (Dashboard SQL or npm run lahore:supabase:migrate with SUPABASE_DB_URL).',
        'Re-open Settings → Cloud sync / InitialSetup configure after migrations. Sync remains paused.',
        'Do not treat URL/key save as production readiness.',
      ];

  return {
    connectionOk: true,
    schemaReady,
    // Ready for sync only when connection + required tables validate.
    // Enabling the worker is still an explicit configure/Always-On step,
    // but schema readiness is honest so auto-active sync can proceed.
    readyForSync: Boolean(schemaReady),
    missingTables,
    migrationGuidance: guidance,
  };
}

module.exports = {
  REQUIRED_TABLES,
  validateLahoreCloudDestination,
  probeRest,
};
