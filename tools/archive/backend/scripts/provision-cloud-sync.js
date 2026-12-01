#!/usr/bin/env node
/**
 * Managed Cloud Synchronization Provisioning Tool
 *
 * Dedicated tool for IT deployment and support technicians outside the normal hospital UI.
 * Validates credentials against the specified Supabase project, saves them securely
 * to ProgramData/.env with restricted ACLs (SYSTEM & Administrators only), and controls
 * synchronization status.
 *
 * Usage:
 *   node backend/scripts/provision-cloud-sync.js --status
 *   node backend/scripts/provision-cloud-sync.js --url https://<project>.supabase.co --key <service_role_key> [--anon <anon_key>] [--enable]
 *   node backend/scripts/provision-cloud-sync.js --disable
 *   node backend/scripts/provision-cloud-sync.js --enable
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { execSync } = require('child_process');

function getEnvPath({ allowStatusOnly = false } = {}) {
  // IBCC Lahore isolated development: never write Branch 1 / Peshawar ProgramData\.env
  if (process.env.QMS_LAHORE_DEV === '1') {
    if (!allowStatusOnly && process.env.QMS_LAHORE_CLOUD_PROVISION !== '1') {
      throw new Error(
        'Cloud provisioning in Lahore development is disabled by default. ' +
        'Set QMS_LAHORE_CLOUD_PROVISION=1 and QMS_RUNTIME_ROOT to a Lahore-only directory first. ' +
        'Never reuse Branch 1 or Peshawar Supabase credentials.'
      );
    }
    if (!process.env.QMS_RUNTIME_ROOT) {
      throw new Error('QMS_LAHORE_DEV=1 requires QMS_RUNTIME_ROOT for cloud provisioning isolation.');
    }
    const root = String(process.env.QMS_RUNTIME_ROOT);
    if (/[\\/]\.peshawar-dev([\\/]|$)/i.test(root) || /\.peshawar-dev\.copied_from_branch2/i.test(root)) {
      throw new Error('QMS_LAHORE_DEV refuses Peshawar runtime roots for cloud provisioning.');
    }
    return path.join(process.env.QMS_RUNTIME_ROOT, '.env');
  }
  // IBCC Peshawar isolated development: never write Branch 1 ProgramData\.env
  if (process.env.QMS_PESHAWAR_DEV === '1') {
    // Status-only inspection is allowed without the provision unlock flag.
    // Mutating provision/enable/disable still requires QMS_PESHAWAR_CLOUD_PROVISION=1.
    if (!allowStatusOnly && process.env.QMS_PESHAWAR_CLOUD_PROVISION !== '1') {
      throw new Error(
        'Cloud provisioning in Peshawar development is disabled by default. ' +
        'Set QMS_PESHAWAR_CLOUD_PROVISION=1 and QMS_RUNTIME_ROOT to a Peshawar-only directory first. ' +
        'Never reuse Branch 1 Supabase credentials.'
      );
    }
    if (!process.env.QMS_RUNTIME_ROOT) {
      throw new Error('QMS_PESHAWAR_DEV=1 requires QMS_RUNTIME_ROOT for cloud provisioning isolation.');
    }
    return path.join(process.env.QMS_RUNTIME_ROOT, '.env');
  }
  const programDataApp =
    process.env.QMS_LAHORE_PRODUCT === '1' ? 'HospitalQMS-IBCC-Lahore' : 'HospitalQMS';
  const programDataEnv = path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', programDataApp, '.env');
  const devEnv = path.join(__dirname, '..', '.env');
  if (fs.existsSync(devEnv) && process.env.NODE_ENV !== 'production') {
    return devEnv;
  }
  return programDataEnv;
}

function parseArgs() {
  const args = process.argv.slice(2);
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--status') options.status = true;
    else if (arg === '--disable') options.disable = true;
    else if (arg === '--enable') options.enable = true;
    else if (arg === '--url' && args[i + 1]) { options.url = args[++i]; }
    else if (arg === '--key' && args[i + 1]) { options.key = args[++i]; }
    else if (arg === '--service-key' && args[i + 1]) { options.key = args[++i]; }
    else if (arg === '--anon' && args[i + 1]) { options.anon = args[++i]; }
  }
  return options;
}

async function verifySupabaseCredentials(urlStr, serviceRoleKey) {
  let url;
  try {
    url = new URL(urlStr);
  } catch (e) {
    return { ok: false, error: 'Invalid URL format: ' + e.message };
  }

  const isHttps = url.protocol === 'https:';
  const client = isHttps ? https : http;

  return new Promise((resolve) => {
    const req = client.request(
      {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: '/rest/v1/',
        method: 'GET',
        headers: {
          'apikey': serviceRoleKey,
          'Authorization': `Bearer ${serviceRoleKey}`
        },
        timeout: 8000
      },
      (res) => {
        if (res.statusCode === 200 || res.statusCode === 204) {
          resolve({ ok: true, statusCode: res.statusCode });
        } else if (res.statusCode === 401 || res.statusCode === 403) {
          resolve({ ok: false, error: `Authentication failed (HTTP ${res.statusCode}): Invalid service role key` });
        } else {
          resolve({ ok: false, error: `Cloud endpoint returned HTTP ${res.statusCode}` });
        }
      }
    );

    req.on('error', (err) => {
      resolve({ ok: false, error: `Endpoint connection failed: ${err.message}` });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'Connection timed out after 8 seconds' });
    });

    req.end();
  });
}

function updateEnvFile(updates) {
  const envPath = getEnvPath();
  const envDir = path.dirname(envPath);
  if (!fs.existsSync(envDir)) {
    try { fs.mkdirSync(envDir, { recursive: true }); } catch (_) {}
  }

  let envContent = '';
  if (fs.existsSync(envPath)) {
    envContent = fs.readFileSync(envPath, 'utf8');
  }

  for (const [key, val] of Object.entries(updates)) {
    const regex = new RegExp(`^${key}=.*$`, 'm');
    if (regex.test(envContent)) {
      envContent = envContent.replace(regex, `${key}=${val}`);
    } else {
      envContent += `\n${key}=${val}`;
    }
  }

  fs.writeFileSync(envPath, envContent, 'utf8');

  // Production ProgramData\.env: lock to SYSTEM + Administrators.
  // Isolated Lahore/Peshawar runtimes must stay writable by the developing user.
  const isolatedDev =
    process.env.QMS_LAHORE_DEV === '1' || process.env.QMS_PESHAWAR_DEV === '1';
  if (process.platform === 'win32' && !isolatedDev) {
    try {
      execSync(`icacls.exe "${envPath}" /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)"`, { stdio: 'ignore' });
    } catch (_) {}
  }

  return envPath;
}

async function main() {
  const options = parseArgs();
  const statusOnly = Boolean(options.status || (!options.url && !options.disable && !options.enable));

  // Load current env (status-only may inspect Peshawar runtime without provision unlock)
  const envPath = getEnvPath({ allowStatusOnly: statusOnly });
  if (fs.existsSync(envPath)) {
    require('dotenv').config({ path: envPath, override: true });
  }

  if (statusOnly) {
    console.log('====================================================');
    console.log('📊 HOSPITAL QMS — CLOUD SYNCHRONIZATION STATUS');
    console.log('====================================================');
    console.log(`Configuration File: ${envPath}`);

    const hasUrl = Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_URL !== 'local' && process.env.SUPABASE_URL !== 'mock');
    const hasKey = Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.SUPABASE_SERVICE_ROLE_KEY.trim());
    const isPaused = process.env.QMS_DISABLE_CLOUD_SYNC === '1';

    console.log(`Provisioning Status : ${hasUrl && hasKey ? 'PROVISIONED' : 'NOT PROVISIONED'}`);
    if (hasUrl) {
      const masked = process.env.SUPABASE_URL.replace(/^(https?:\/\/)([^/]+)(.*)$/, (_, proto, host) => `${proto}${host.replace(/^([^.]{3})[^.]*/, '$1***')}`);
      console.log(`Cloud Endpoint      : ${masked}`);
    }
    console.log(`Sync State          : ${isPaused ? 'PAUSED (QMS_DISABLE_CLOUD_SYNC=1)' : 'ACTIVE'}`);
    console.log(`Local Authority     : Local PostgreSQL (Authoritative Single Source of Truth)`);

    if (hasUrl && hasKey && !isPaused) {
      console.log('\nProbing connectivity to verified endpoint...');
      const check = await verifySupabaseCredentials(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
      if (check.ok) {
        console.log('✅ Connectivity & Authentication: HEALTHY (HTTP 200)');
      } else {
        console.log(`❌ Connectivity & Authentication: FAILED (${check.error})`);
      }
    }
    console.log('====================================================\n');
    return;
  }

  if (options.disable) {
    if (process.env.QMS_LAHORE_DEV === '1') {
      const { setLahoreCloudSyncPaused } = require('../../scripts/lahore-supabase-env');
      setLahoreCloudSyncPaused(true);
    } else if (process.env.QMS_PESHAWAR_DEV === '1') {
      const { setPeshawarCloudSyncPaused } = require('../../scripts/peshawar-supabase-env');
      setPeshawarCloudSyncPaused(true);
    } else {
      updateEnvFile({ QMS_DISABLE_CLOUD_SYNC: '1' });
    }
    console.log('🛑 Cloud synchronization paused (QMS_DISABLE_CLOUD_SYNC=1).');
    return;
  }

  if (options.enable && !options.url) {
    if (process.env.QMS_LAHORE_DEV === '1') {
      const { setLahoreCloudSyncPaused } = require('../../scripts/lahore-supabase-env');
      setLahoreCloudSyncPaused(false);
    } else if (process.env.QMS_PESHAWAR_DEV === '1') {
      const { setPeshawarCloudSyncPaused } = require('../../scripts/peshawar-supabase-env');
      setPeshawarCloudSyncPaused(false);
    } else {
      updateEnvFile({ QMS_DISABLE_CLOUD_SYNC: '0' });
    }
    console.log('✅ Cloud synchronization enabled (QMS_DISABLE_CLOUD_SYNC=0).');
    return;
  }

  if (options.url) {
    if (!options.key) {
      console.error('❌ Error: --key (service_role secret) is required when specifying --url');
      process.exit(1);
    }

    const cleanUrl = options.url.trim().replace(/\/$/, '');
    const cleanKey = options.key.trim();

    if (process.env.QMS_LAHORE_DEV === '1') {
      const { assertSafeLahoreSupabaseTarget } = require('../../scripts/lahore-supabase-env');
      assertSafeLahoreSupabaseTarget({
        SUPABASE_URL: cleanUrl,
        SUPABASE_SERVICE_ROLE_KEY: cleanKey,
        SUPABASE_ANON_KEY: options.anon || '',
      });
    }

    // Never log the service-role key — hostname only.
    let hostLabel = cleanUrl;
    try {
      hostLabel = new URL(cleanUrl).hostname;
    } catch (_) {}
    console.log(`🔄 Verifying credentials against: ${hostLabel}...`);
    const check = await verifySupabaseCredentials(cleanUrl, cleanKey);

    if (!check.ok) {
      console.error(`❌ Provisioning aborted: ${check.error}`);
      console.error('   Credentials were NOT saved. Please check the project URL and service role key.');
      process.exit(1);
    }

    console.log('✅ Credentials verified successfully against remote endpoint.');

    const updates = {
      SUPABASE_URL: cleanUrl,
      SUPABASE_SERVICE_ROLE_KEY: cleanKey,
      QMS_DISABLE_CLOUD_SYNC: options.enable ? '0' : '1'
    };

    if (options.anon) {
      updates.SUPABASE_ANON_KEY = options.anon.trim();
    }

    const savedPath = updateEnvFile(updates);
    if (process.env.QMS_LAHORE_DEV === '1') {
      const { setLahoreCloudSyncPaused } = require('../../scripts/lahore-supabase-env');
      setLahoreCloudSyncPaused(!options.enable);
    } else if (process.env.QMS_PESHAWAR_DEV === '1') {
      const { setPeshawarCloudSyncPaused } = require('../../scripts/peshawar-supabase-env');
      setPeshawarCloudSyncPaused(!options.enable);
    }
    console.log(`🔒 Provisioned and secured credentials in: ${savedPath}`);
    console.log('✅ Managed cloud synchronization successfully configured.');
    console.log(`Cloud sync flag      : ${options.enable ? 'ENABLED' : 'PAUSED (default unless --enable)'}`);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
}

module.exports = {
  verifySupabaseCredentials,
  updateEnvFile
};
