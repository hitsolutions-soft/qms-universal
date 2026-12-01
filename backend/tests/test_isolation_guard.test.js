/**
 * test_isolation_guard.test.js
 * Verifies that in test mode (NODE_ENV=test), attempts to connect to the
 * known live Supabase project are refused, and dotenv override is prevented.
 */

process.env.NODE_ENV = 'test';
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

const assert = require('assert');

async function testGuard() {
  console.log('Testing test isolation protection...');

  // 1. Verify dotenv does not load production .env in test mode
  require('../server.js');
  assert.strictEqual(
    process.env.SUPABASE_URL,
    undefined,
    'Live SUPABASE_URL should NOT be loaded from .env when NODE_ENV=test'
  );
  console.log('✅ PASS: server.js did not populate live credentials from .env in test mode');

  // 2. Verify that explicitly trying to point to known live project throws
  process.env.SUPABASE_URL = 'https://lsteitoetjgidjbfktag.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-key';

  const supabaseManager = require('../config/supabase');
  let caughtError = null;
  try {
    await supabaseManager.initialize();
  } catch (err) {
    caughtError = err;
  }

  assert(
    caughtError && caughtError.message.includes('LIVE DATABASE ACCESS REFUSED IN TEST MODE'),
    `Expected refusal error, got: ${caughtError ? caughtError.message : 'no error'}`
  );
  console.log('✅ PASS: SupabaseManager strictly refused connection to known live production project');

  console.log('\nAll test isolation checks passed successfully!');
  process.exit(0);
}

testGuard().catch(err => {
  console.error('❌ Test isolation check failed:', err);
  process.exit(1);
});
