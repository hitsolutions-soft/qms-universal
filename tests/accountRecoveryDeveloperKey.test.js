/**
 * "Forgot username or password?" developer-key recovery (backend/routes/accountRecovery.js).
 * Runs the real router on Express with an in-memory DAL stand-in: no database is used.
 */
const assert = require('assert');
const path = require('path');
const http = require('http');
const os = require('os');
const ROOT = path.join(__dirname, '..');
const express = require(path.join(ROOT, 'backend', 'node_modules', 'express'));
const bcrypt = require(path.join(ROOT, 'backend', 'node_modules', 'bcryptjs'));

const users = [
  { id: 1, username: 'admin', role: 'admin', is_active: false, is_deleted: false, login_attempts: 7, lock_until: new Date(Date.now() + 3600e3).toISOString(), password: 'old-hash' },
  { id: 2, username: 'counter1', role: 'operator', is_active: true, is_deleted: false, password: 'old-hash' },
];
const revoked = [];
const fakeDal = {
  getUsers: async () => users.filter((u) => !u.is_deleted).map((u) => ({ ...u })),
  getUserByUsername: async (name) => users.find((u) => u.username === name) || null,
  updateUser: async (id, updates) => {
    const u = users.find((x) => x.id === id);
    if (!u) return null;
    if (updates.password !== undefined) u.password = updates.password;
    if (updates.encryptedPassword !== undefined) u.encrypted_password = updates.encryptedPassword;
    if (updates.loginAttempts !== undefined) u.login_attempts = updates.loginAttempts;
    if (updates.lockUntil !== undefined) u.lock_until = updates.lockUntil;
    if (updates.isActive !== undefined) u.is_active = updates.isActive;
    return { ...u };
  },
  revokeAllUserRefreshTokens: async (id) => { revoked.push(id); },
};
require.cache[require.resolve(path.join(ROOT, 'backend', 'config', 'dal'))] = { exports: fakeDal, loaded: true, id: 'dal-stub' };
require.cache[require.resolve(path.join(ROOT, 'backend', 'utils', 'credentialVault'))] = { exports: { encrypt: (v) => `enc:${v.length}` }, loaded: true, id: 'vault-stub' };
const recoveryRouter = require(path.join(ROOT, 'backend', 'routes', 'accountRecovery'));

// A throwaway key for this run only; the real developer key is never in the repository.
const KEY = `HQMS-TEST-${require('crypto').randomBytes(12).toString('hex').toUpperCase()}`;
recoveryRouter._test.useKeyHashForTests(require('crypto').createHash('sha256').update(KEY, 'utf8').digest('hex'));

function post(host, port, url, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host, port, path: url, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: raw ? JSON.parse(raw) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

function lanIPv4() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) if ((a.family === 'IPv4' || a.family === 4) && !a.internal) return a.address;
  }
  return null;
}

(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/auth/recovery', recoveryRouter);
  const server = app.listen(0, '0.0.0.0');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  let passed = 0;
  const t = async (name, fn) => { await fn(); passed++; console.log(`PASS  ${name}`); };

  try {
    await t('The developer key is stored only as a hash', async () => {
      const src = require('fs').readFileSync(path.join(ROOT, 'backend', 'routes', 'accountRecovery.js'), 'utf8');
      const code = src.split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
      assert.ok(!code.includes(KEY), 'plaintext key must not appear in code');
      assert.strictEqual(recoveryRouter._test.developerKeyMatches(KEY), true);
      assert.strictEqual(recoveryRouter._test.developerKeyMatches(`  ${KEY}  `), true);
      assert.strictEqual(recoveryRouter._test.developerKeyMatches('dev-hitzqms-v2.3'), false);
    });

    await t('Correct key lists usernames and roles, admins first, without password data', async () => {
      const r = await post('127.0.0.1', port, '/api/auth/recovery/accounts', { developerKey: KEY });
      assert.strictEqual(r.status, 200);
      assert.deepStrictEqual(r.json.accounts.map((a) => a.username), ['admin', 'counter1']);
      assert.deepStrictEqual(r.json.accounts[0], { username: 'admin', role: 'admin', isActive: false, locked: true });
      assert.ok(!JSON.stringify(r.json).includes('hash'));
    });

    await t('Reset sets a bcrypt password, unlocks, re-enables and revokes sessions', async () => {
      const short = await post('127.0.0.1', port, '/api/auth/recovery/reset-password', { developerKey: KEY, username: 'admin', newPassword: '123' });
      assert.strictEqual(short.status, 400);
      const missing = await post('127.0.0.1', port, '/api/auth/recovery/reset-password', { developerKey: KEY, username: 'nobody', newPassword: 'NewPass#2026' });
      assert.strictEqual(missing.status, 404);
      const r = await post('127.0.0.1', port, '/api/auth/recovery/reset-password', { developerKey: KEY, username: 'admin', newPassword: 'NewPass#2026' });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      const u = users[0];
      assert.ok(await bcrypt.compare('NewPass#2026', u.password));
      assert.strictEqual(u.login_attempts, 0);
      assert.strictEqual(u.lock_until, null);
      assert.strictEqual(u.is_active, true);
      assert.deepStrictEqual(revoked, [1]);
    });

    await t('Wrong key is refused and changes nothing; 5 wrong keys block further tries', async () => {
      const before = users[1].password;
      for (let i = 0; i < 5; i++) {
        const r = await post('127.0.0.1', port, '/api/auth/recovery/reset-password', { developerKey: 'wrong', username: 'counter1', newPassword: 'Another#2026' });
        assert.strictEqual(r.status, 401);
        assert.strictEqual(r.json.code, 'RECOVERY_INVALID_KEY');
      }
      const blocked = await post('127.0.0.1', port, '/api/auth/recovery/accounts', { developerKey: KEY });
      assert.strictEqual(blocked.status, 429);
      assert.strictEqual(users[1].password, before);
    });

    const lan = lanIPv4();
    if (lan) {
      await t(`Requests from another machine address (${lan}) are refused`, async () => {
        const r = await post(lan, port, '/api/auth/recovery/accounts', { developerKey: KEY });
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.json.code, 'RECOVERY_SERVER_PC_ONLY');
      });
    } else {
      console.log('SKIP  non-loopback check (no LAN IPv4 address on this machine)');
    }

    await t('Server mounts the recovery route and the login page offers it', async () => {
      const fs = require('fs');
      const server = fs.readFileSync(path.join(ROOT, 'backend', 'server.js'), 'utf8');
      assert.ok(server.includes('app.use("/api/auth/recovery", adminOperationLimiter, require("./routes/accountRecovery"))'),
        'recovery route must be mounted behind the route rate limiter');
      const login = fs.readFileSync(path.join(ROOT, 'frontend', 'src', 'components', 'UniversalLogin.js'), 'utf8');
      assert.ok(login.includes('Forgot username or password?'));
      assert.ok(login.includes('<AccountRecoveryDialog'));
    });

    console.log(`\nAccount recovery tests: ${passed} passed, 0 failed`);
  } catch (err) {
    console.error(`FAIL  ${err.message}`);
    process.exitCode = 1;
  } finally {
    server.close();
  }
})();
