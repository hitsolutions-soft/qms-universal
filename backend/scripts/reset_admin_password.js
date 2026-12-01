#!/usr/bin/env node
/**
 * Controlled Local Administrator Password Reset Utility
 *
 * PURPOSE:
 * Allows a system administrator with physical or authorized terminal access
 * to securely update the password of an administrator account in the local
 * authoritative PostgreSQL database.
 *
 * SECURITY SAFEGUARDS:
 * 1. Must be executed locally on the server machine (direct terminal access required).
 * 2. Enforces password security requirements (min 8 chars, non-trivial).
 * 3. Hashes password using bcrypt with standard cost factor 12.
 * 4. Revokes all active user refresh tokens upon password change.
 * 5. Clears lockout state and resets login attempts to 0.
 * 6. Preserves existing user IDs, role ('admin'), permissions, and data integrity.
 * 7. NEVER prints passwords, bcrypt hashes, or authorization tokens to stdout or logs.
 * 8. Never restores a default password or bypasses authentication.
 *
 * USAGE (preferred — password never appears in argv/history):
 *   node backend/scripts/reset_admin_password.js <username>
 *   npm run lahore:reset-admin
 *
 * Legacy (password visible in shell history — avoid):
 *   node backend/scripts/reset_admin_password.js <username> <new_password> [--mark-setup-complete]
 */

const readline = require('readline');
const path = require('path');
const bcrypt = require('bcryptjs');
const localPgPool = require('../config/localPgPool');

function printUsage() {
  console.log('===============================================================');
  console.log('🔐 Hospital QMS: Controlled Local Administrator Password Reset');
  console.log('===============================================================');
  console.log('Usage (recommended — hidden local password prompt):');
  console.log('  node backend/scripts/reset_admin_password.js <username>');
  console.log('  npm run lahore:reset-admin');
  console.log('\nSecurity Rules:');
  console.log('  • Password must be at least 8 characters long.');
  console.log('  • Trivial passwords (e.g. admin123, password, admin) are prohibited.');
  console.log('  • Prefer interactive prompt so the password is not in command arguments.');
  console.log('  • Never share administrator credentials.');
  console.log('===============================================================\n');
}

function validatePasswordPolicy(password) {
  if (!password || typeof password !== 'string') {
    return { valid: false, reason: 'Password cannot be empty.' };
  }
  const clean = password.trim();
  if (clean.length < 8) {
    return { valid: false, reason: 'Password must be at least 8 characters in length.' };
  }
  const lower = clean.toLowerCase();
  if (lower === 'admin123' || lower === 'admin' || lower === 'password' || lower === '12345678') {
    return { valid: false, reason: 'Trivial or default passwords (e.g. admin123, password) are strictly prohibited.' };
  }
  return { valid: true, cleanPassword: clean };
}

async function promptInput(query) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  return new Promise((resolve) => {
    rl.question(query, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

/**
 * Hidden local password entry (no echo). Password is never written to stdout.
 * Works on Windows and POSIX terminals with raw stdin.
 */
function promptHidden(query) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;

    if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
      reject(new Error('Hidden password prompt requires an interactive terminal (TTY).'));
      return;
    }

    stdout.write(query);
    stdin.resume();
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');

    let value = '';
    const onData = (chunk) => {
      const chars = String(chunk);
      for (let i = 0; i < chars.length; i += 1) {
        const char = chars[i];
        if (char === '\n' || char === '\r' || char === '\u0004') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          stdout.write('\n');
          resolve(value);
          return;
        }
        if (char === '\u0003') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          stdout.write('\n');
          process.exit(130);
        }
        // Backspace / DEL
        if (char === '\u007f' || char === '\b') {
          if (value.length > 0) value = value.slice(0, -1);
          continue;
        }
        // Ignore other control characters
        if (char < ' ') continue;
        value += char;
      }
    };

    stdin.on('data', onData);
  });
}

async function promptNewPasswordConfirmed() {
  const first = await promptHidden('Enter new secure password (hidden, min 8 chars): ');
  const second = await promptHidden('Confirm new password (hidden): ');
  if (first !== second) {
    throw new Error('Passwords do not match. No changes were made.');
  }
  return first;
}

async function main() {
  const args = process.argv.slice(2);
  const markSetup = args.includes('--mark-setup-complete');
  const filteredArgs = args.filter(a => !a.startsWith('--'));

  let targetUsername = filteredArgs[0];
  let newPassword = filteredArgs[1];

  if (!targetUsername) {
    printUsage();
    targetUsername = await promptInput('Enter administrator username (e.g. admin): ');
  }

  targetUsername = (targetUsername || '').trim();
  if (!targetUsername) {
    console.error('❌ Error: Administrator username is required.');
    process.exit(1);
  }

  if (!newPassword) {
    console.log(`🔒 Interactive recovery for administrator '${targetUsername}'.`);
    console.log('   Password will not appear on screen or in command arguments.');
    try {
      newPassword = await promptNewPasswordConfirmed();
    } catch (promptErr) {
      console.error(`❌ ${promptErr.message}`);
      process.exit(1);
    }
  } else {
    console.warn('⚠️ Password was passed as a command argument (visible in shell history). Prefer interactive prompt next time.');
  }

  const policyCheck = validatePasswordPolicy(newPassword);
  // Clear plaintext reference as soon as policy validation captures a clean copy
  newPassword = undefined;
  if (!policyCheck.valid) {
    console.error(`❌ Security Policy Error: ${policyCheck.reason}`);
    process.exit(1);
  }

  console.log('🔄 Connecting to local authoritative PostgreSQL database...');
  const connected = await localPgPool.initialize();
  if (!connected) {
    console.error(`❌ Database connection failed. Ensure local PostgreSQL is running on port ${localPgPool.port}.`);
    process.exit(1);
  }

  const pool = localPgPool.getPool();

  try {
    // 1. Locate administrator account
    const userRes = await pool.query(
      `SELECT id, username, role, is_active, is_deleted 
       FROM users 
       WHERE LOWER(username) = LOWER($1) AND is_deleted = FALSE 
       LIMIT 1`,
      [targetUsername]
    );

    let adminUser = userRes.rows[0];

    if (!adminUser) {
      const allAdmins = await pool.query(
        `SELECT id, username, role, is_active, is_deleted 
         FROM users 
         WHERE role = 'admin' AND is_deleted = FALSE`
      );

      if (allAdmins.rows.length === 1) {
        adminUser = allAdmins.rows[0];
        console.log(`ℹ️ Specified username '${targetUsername}' not found. Selecting active administrator '${adminUser.username}'.`);
      } else {
        console.error(`❌ Administrator account '${targetUsername}' not found locally.`);
        if (allAdmins.rows.length > 0) {
          console.log('Available active administrator accounts:');
          allAdmins.rows.forEach(a => console.log(`  • ${a.username} (ID: ${a.id})`));
        }
        process.exit(1);
      }
    }

    if (adminUser.role !== 'admin') {
      console.error(`❌ Account '${adminUser.username}' does not have the 'admin' role. Reset refused.`);
      process.exit(1);
    }

    // 2. Hash password using bcrypt (cost factor 12)
    console.log('🔒 Applying bcrypt encryption (cost factor 12)...');
    const hashedPassword = await bcrypt.hash(policyCheck.cleanPassword, 12);

    // 3. Update database record
    await pool.query('BEGIN');

    await pool.query(
      `UPDATE users 
       SET password = $1, 
           login_attempts = 0, 
           lock_until = NULL, 
           is_active = TRUE, 
           updated_at = NOW() 
       WHERE id = $2`,
      [hashedPassword, adminUser.id]
    );

    // 4. Invalidate all active sessions / refresh tokens
    await pool.query(
      `UPDATE user_refresh_tokens 
       SET revoked_at = NOW() 
       WHERE user_id = $1 AND revoked_at IS NULL`,
      [adminUser.id]
    );

    // 5. Optionally mark system settings as setup complete
    if (markSetup) {
      await pool.query(
        `UPDATE system_settings 
         SET is_setup_complete = TRUE, updated_at = NOW()`
      );
      console.log('✅ System settings marked as setup complete.');
    }

    // 6. Record audit activity
    await pool.query(
      `INSERT INTO activities (action, user_id, details, created_at)
       VALUES ('ADMIN_PASSWORD_RESET', $1, 'Administrator password reset via local CLI utility', NOW())`,
      [adminUser.id]
    );

    await pool.query('COMMIT');

    console.log('===============================================================');
    console.log(`✅ Administrator account '${adminUser.username}' updated successfully.`);
    console.log('🔒 Account unlocked, login attempts reset, and previous sessions revoked.');
    console.log('🌐 You can now log into the application with the new password.');
    console.log('===============================================================');

  } catch (err) {
    await pool.query('ROLLBACK').catch(() => {});
    console.error('❌ Failed to reset administrator password:', err.message);
    process.exit(1);
  } finally {
    await localPgPool.close();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error('Fatal error:', e.message);
    process.exit(1);
  });
}

module.exports = { validatePasswordPolicy };
