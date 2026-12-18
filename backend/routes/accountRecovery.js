/**
 * Account recovery with the HitzQMS developer key ("Forgot username or password?").
 *
 *   POST /api/auth/recovery/accounts        { developerKey }
 *        -> usernames and roles of the accounts on this server
 *   POST /api/auth/recovery/reset-password  { developerKey, username, newPassword }
 *        -> sets a new password, clears any lockout and re-enables the account
 *
 * Safeguards:
 *  - Only a SHA-256 hash of the developer key is kept here; comparison is constant time.
 *  - Accepted only from the server PC itself (loopback), never from other LAN machines.
 *  - At most RECOVERY_MAX_FAILURES wrong keys per RECOVERY_WINDOW_MS, per client address.
 *  - Every use is logged; existing sessions of the reset account are revoked.
 */
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const dal = require('../config/dal');
const credentialVault = require('../utils/credentialVault');

const router = express.Router();

// SHA-256 of the developer key (random, 150 bits; the key itself is kept offline by the
// developer and is never stored in the source, the installer or this server).
// Keys are compared upper-cased, so typing them in lower case also works.
let developerKeySha256 = '715bd33190624951cb1e2c1403e9a6f91144b525fdbf0f4e5c8b33e2f4ae3cef';
const RECOVERY_MAX_FAILURES = 5;
const RECOVERY_WINDOW_MS = 15 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 6;

const failures = new Map(); // address -> { count, firstAt }

function isLoopback(req) {
  const addr = String((req.socket && req.socket.remoteAddress) || '');
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function clientKey(req) {
  return String((req.socket && req.socket.remoteAddress) || 'unknown');
}

function pruneFailures(now) {
  for (const [k, v] of failures) {
    if (now - v.firstAt > RECOVERY_WINDOW_MS) failures.delete(k);
  }
}

function isBlocked(req) {
  const now = Date.now();
  pruneFailures(now);
  const entry = failures.get(clientKey(req));
  return Boolean(entry && entry.count >= RECOVERY_MAX_FAILURES);
}

function recordFailure(req) {
  const now = Date.now();
  const k = clientKey(req);
  const entry = failures.get(k);
  if (!entry || now - entry.firstAt > RECOVERY_WINDOW_MS) failures.set(k, { count: 1, firstAt: now });
  else entry.count += 1;
}

function developerKeyMatches(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) return false;
  const given = crypto.createHash('sha256').update(candidate.trim().toUpperCase(), 'utf8').digest();
  const expected = Buffer.from(developerKeySha256, 'hex');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/** Shared gate for both endpoints. Sends the error response and returns false when refused. */
function checkRecoveryRequest(req, res) {
  if (!isLoopback(req)) {
    res.status(403).json({
      success: false,
      code: 'RECOVERY_SERVER_PC_ONLY',
      message: 'Account recovery is only available on the QMS server PC itself.'
    });
    return false;
  }
  if (isBlocked(req)) {
    res.status(429).json({
      success: false,
      code: 'RECOVERY_RATE_LIMITED',
      message: 'Too many wrong developer keys. Try again in 15 minutes.'
    });
    return false;
  }
  if (!developerKeyMatches(req.body && req.body.developerKey)) {
    recordFailure(req);
    console.warn('⚠️ [ACCOUNT_RECOVERY] Rejected developer key attempt.');
    res.status(401).json({ success: false, code: 'RECOVERY_INVALID_KEY', message: 'Invalid developer key.' });
    return false;
  }
  failures.delete(clientKey(req));
  return true;
}

function describeAccount(u) {
  const lockUntil = u.lock_until || u.lockUntil;
  return {
    username: u.username,
    role: u.role,
    isActive: Boolean(u.is_active !== undefined ? u.is_active : u.isActive),
    locked: Boolean(lockUntil && new Date(lockUntil).getTime() > Date.now())
  };
}

router.post('/accounts', async (req, res) => {
  if (!checkRecoveryRequest(req, res)) return;
  try {
    const users = (await dal.getUsers({})) || [];
    const accounts = users
      .map(describeAccount)
      .sort((a, b) => (a.role === 'admin' ? 0 : 1) - (b.role === 'admin' ? 0 : 1) || String(a.username).localeCompare(String(b.username)));
    console.warn(`🔑 [ACCOUNT_RECOVERY] Developer key used to list ${accounts.length} account(s).`);
    res.json({ success: true, accounts });
  } catch (error) {
    console.error('❌ [ACCOUNT_RECOVERY] Could not list accounts:', error.message);
    res.status(500).json({ success: false, message: 'Could not load accounts.' });
  }
});

router.post('/reset-password', async (req, res) => {
  if (!checkRecoveryRequest(req, res)) return;
  const username = String((req.body && req.body.username) || '').trim();
  const newPassword = String((req.body && req.body.newPassword) || '');
  if (!username) {
    return res.status(400).json({ success: false, message: 'Choose an account.' });
  }
  if (newPassword.trim().length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ success: false, message: `The new password must be at least ${MIN_PASSWORD_LENGTH} characters.` });
  }
  try {
    const user = await dal.getUserByUsername(username);
    if (!user || user.is_deleted || user.isDeleted) {
      return res.status(404).json({ success: false, message: 'Account not found.' });
    }
    const explicitPassword = newPassword.trim();
    const updated = await dal.updateUser(user.id, {
      password: await bcrypt.hash(explicitPassword, 12),
      encryptedPassword: credentialVault.encrypt(explicitPassword),
      loginAttempts: 0,
      lockUntil: null,
      isActive: true
    });
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Account not found.' });
    }

    await dal.revokeAllUserRefreshTokens(updated.id).catch(() => {});
    const io = req.app.get('io');
    if (io) {
      io.in(`user-${updated.id}`).emit('user-session-revoked', { userId: updated.id, reason: 'password_reset' });
      io.in(`user-${updated.id}`).disconnectSockets(true);
    }
    console.warn(`🔑 [ACCOUNT_RECOVERY] Password reset with developer key for "${updated.username}" (${updated.role}).`);
    res.json({ success: true, message: 'Password changed. You can sign in now.', account: describeAccount(updated) });
  } catch (error) {
    console.error('❌ [ACCOUNT_RECOVERY] Password reset failed:', error.message);
    res.status(500).json({ success: false, message: 'Could not change the password.' });
  }
});

module.exports = router;
module.exports._test = {
  developerKeyMatches,
  isLoopback,
  RECOVERY_MAX_FAILURES,
  // Lets the test suite use its own throwaway key, so the real key is never needed in tests.
  useKeyHashForTests: (hexSha256) => { developerKeySha256 = String(hexSha256); }
};
