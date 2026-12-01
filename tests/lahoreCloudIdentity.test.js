'use strict';

const assert = require('assert');
const {
  resolveCloudUserId,
  IDENTITY_MISSING,
  IDENTITY_CHANGED,
} = require('../backend/services/cloudUserIdentity');

function localDal(script) {
  const queries = [];
  return {
    queries,
    pool: {
      query: async (sql, params) => {
        queries.push(String(sql));
        assert.ok(!/\bpassword\b/i.test(sql), 'identity lookup must not read a password');
        return script(sql, params);
      },
    },
  };
}

function cloudUsers(rows) {
  return {
    from(table) {
      assert.strictEqual(table, 'users');
      return {
        select(columns) {
          assert.strictEqual(columns, 'id, username');
          return {
            eq: async () => ({ data: rows, error: null }),
          };
        },
      };
    },
  };
}

(async () => {
  const stored = new Map();
  const dal = localDal((sql, params) => {
    if (sql.includes('FROM users')) return { rows: [{ id: params[0], username: 'admin' }] };
    if (sql.includes('SELECT cloud_user_id FROM user_cloud_identity')) {
      const row = stored.get(params[0]);
      return { rows: row ? [{ cloud_user_id: row }] : [] };
    }
    if (sql.includes('INSERT INTO user_cloud_identity')) {
      if (!stored.has(params[0])) stored.set(params[0], params[1]);
      return { rows: [] };
    }
    throw new Error('unexpected sql');
  });

  const first = await resolveCloudUserId(dal, cloudUsers([{ id: 'cloud-admin', username: 'admin' }]), 'local-admin');
  assert.strictEqual(first, 'cloud-admin');
  const second = await resolveCloudUserId(dal, cloudUsers([{ id: 'cloud-admin', username: 'admin' }]), 'local-admin');
  assert.strictEqual(second, 'cloud-admin');
  assert.strictEqual(stored.size, 1);

  await assert.rejects(
    () => resolveCloudUserId(dal, cloudUsers([{ id: 'other-cloud-admin', username: 'admin' }]), 'local-admin'),
    (err) => err.code === IDENTITY_CHANGED
  );
  assert.strictEqual(stored.get('local-admin'), 'cloud-admin');

  const missingDal = localDal((sql, params) => {
    if (sql.includes('FROM users')) return { rows: [{ id: params[0], username: 'missing-user' }] };
    if (sql.includes('SELECT cloud_user_id')) return { rows: [] };
    throw new Error('should not insert a mapping when cloud has no user');
  });
  await assert.rejects(
    () => resolveCloudUserId(missingDal, cloudUsers([]), 'local-missing'),
    (err) => err.code === IDENTITY_MISSING && /password was not copied/i.test(err.message)
  );

  console.log('PASS cloud identity mapping');
})().catch((err) => {
  console.error('FAIL', err);
  process.exit(1);
});
