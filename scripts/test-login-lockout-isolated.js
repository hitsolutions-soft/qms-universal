#!/usr/bin/env node
/**
 * Isolated login-lockout policy + expiry verification on Peshawar DB only.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require(path.join(__dirname, '..', 'backend', 'node_modules', 'bcryptjs'));

const WORKSPACE = path.resolve(__dirname, '..');
const RUNTIME = path.join(WORKSPACE, '.peshawar-dev', 'runtime');
const CREDENTIALS = path.join(RUNTIME, 'credentials.json');

function fail(msg) {
  console.error('❌ ' + msg);
  process.exit(1);
}

if (!fs.existsSync(CREDENTIALS)) fail('Missing isolated credentials.');
const creds = JSON.parse(fs.readFileSync(CREDENTIALS, 'utf8'));
if (Number(creds.port) === 5433 || creds.database === 'hospital_qms') fail('Refusing Branch 1.');

const { Pool } = require(path.join(WORKSPACE, 'backend', 'node_modules', 'pg'));
const LoginLockoutService = require(path.join(WORKSPACE, 'backend', 'services', 'loginLockoutService'));

let passed = 0;
let failed = 0;
function assert(cond, name, detail = '') {
  if (cond) { passed += 1; console.log('  ✅ ' + name); }
  else { failed += 1; console.error('  ❌ ' + name + (detail ? ' — ' + detail : '')); }
}

async function main() {
  console.log('\n🧪 Isolated login-lockout tests\n');
  const pool = new Pool({
    host: creds.host, port: Number(creds.port), database: creds.database,
    user: creds.user, password: creds.password,
  });
  const service = new LoginLockoutService(pool);
  const marker = crypto.randomBytes(3).toString('hex');
  const userId = crypto.randomUUID();
  const username = `lock_${marker}`;
  const plain = 'CorrectPass9!';
  const hash = await bcrypt.hash(plain, 8);

  try {
    await pool.query(`
      INSERT INTO users (id, username, password, role, is_active, is_deleted, login_attempts, lock_until, permissions)
      VALUES ($1, $2, $3, 'admin', TRUE, FALSE, 0, NULL, '{}'::jsonb)
    `, [userId, username, hash]);

    // Ensure policy row exists
    await pool.query(`
      INSERT INTO qms_login_policy (id, max_attempts, lock_minutes)
      VALUES (1, 5, 5)
      ON CONFLICT (id) DO NOTHING
    `);

    const saved = await service.save({ maxAttempts: 3, lockMinutes: 1 }, userId);
    assert(saved.maxAttempts === 3 && saved.lockMinutes === 1, 'Policy save accepts configurable attempts/duration');

    const policy = await service.policy();
    assert(policy.maxAttempts === 3 && policy.lockMinutes === 1, 'Policy read returns saved values');

    // Fail twice — not locked yet
    let r1 = await service.verify(userId, 'wrong');
    let r2 = await service.verify(userId, 'wrong');
    assert(r1.valid === false && !r1.locked, 'Attempt 1 fails without lock');
    assert(r2.valid === false && !r2.locked, 'Attempt 2 fails without lock');

    // Third failure locks
    let r3 = await service.verify(userId, 'wrong');
    assert(r3.locked === true && r3.retryAfterSeconds > 0, 'Attempt 3 locks account with retryAfterSeconds');
    assert(typeof r3.lockedUntil === 'string', 'Lock includes lockedUntil timestamp');

    // Correct password while locked still denied
    let lockedCorrect = await service.verify(userId, plain);
    assert(lockedCorrect.locked === true, 'Correct password while locked still denied');

    // Force expiry in DB then verify unlock window starts fresh
    await pool.query('UPDATE users SET lock_until = clock_timestamp() - interval \'2 seconds\' WHERE id = $1', [userId]);
    let afterExpiryWrong = await service.verify(userId, 'wrong');
    assert(afterExpiryWrong.valid === false && !afterExpiryWrong.locked, 'After expiry, failed attempt starts fresh window (not locked)');

    let afterExpiryOk = await service.verify(userId, plain);
    assert(afterExpiryOk.valid === true, 'After expiry, correct password succeeds');

    // Restore default policy for the isolated DB
    await service.save({ maxAttempts: 5, lockMinutes: 5 }, userId);
  } finally {
    try { await pool.query('DELETE FROM users WHERE id = $1', [userId]); } catch (_) {}
    await pool.end();
  }

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
