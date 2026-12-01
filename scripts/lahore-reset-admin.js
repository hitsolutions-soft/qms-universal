'use strict';

/**
 * Lahore-only interactive admin password recovery.
 * Loads .lahore-dev/runtime/.env, targets hospital_qms_lahore_dev:5435,
 * then runs the existing reset utility with a hidden password prompt
 * (password never appears in argv).
 *
 * Usage:
 *   npm run lahore:reset-admin
 *   node scripts/lahore-reset-admin.js
 *   node scripts/lahore-reset-admin.js admin
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const RUNTIME = path.join(ROOT, '.lahore-dev', 'runtime');
const ENV_PATH = path.join(RUNTIME, '.env');
const RESET_SCRIPT = path.join(ROOT, 'backend', 'scripts', 'reset_admin_password.js');

function loadRuntimeEnv(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Lahore runtime .env not found: ${filePath}`);
  }
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const i = line.indexOf('=');
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim();
    if (!k) continue;
    // Always prefer dedicated Lahore runtime file for this recovery path
    process.env[k] = v;
  }
}

function main() {
  loadRuntimeEnv(ENV_PATH);

  process.env.QMS_LAHORE_DEV = '1';
  process.env.QMS_LAHORE_PRODUCT = '1';
  process.env.QMS_RUNTIME_ROOT = RUNTIME;

  const db = process.env.LOCAL_PG_DATABASE;
  const port = String(process.env.LOCAL_PG_PORT || '');
  const host = process.env.LOCAL_PG_HOST || '127.0.0.1';

  if (db !== 'hospital_qms_lahore_dev' || port !== '5435') {
    console.error('❌ Refusing recovery: Lahore runtime does not target hospital_qms_lahore_dev on port 5435.');
    console.error(`   Got database=${db || '(missing)'} port=${port || '(missing)'}`);
    process.exit(1);
  }

  const username = (process.argv[2] || 'admin').trim();
  if (!username || username.startsWith('-')) {
    console.error('Usage: npm run lahore:reset-admin');
    console.error('       node scripts/lahore-reset-admin.js [username]');
    process.exit(1);
  }

  // Never forward a password argv — force interactive hidden prompt in reset utility.
  console.log('===============================================================');
  console.log('IBCC Lahore — administrator password recovery');
  console.log(`Target DB : ${host}:${port}/${db}`);
  console.log(`Username  : ${username}`);
  console.log('Password  : hidden local prompt (enter + confirm)');
  console.log('Supabase / app data: not modified by this utility');
  console.log('===============================================================');

  const child = spawn(process.execPath, [RESET_SCRIPT, username], {
    cwd: ROOT,
    env: process.env,
    stdio: 'inherit',
    windowsHide: false,
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code == null ? 1 : code);
  });
}

try {
  main();
} catch (e) {
  console.error('❌', e.message);
  process.exit(1);
}
