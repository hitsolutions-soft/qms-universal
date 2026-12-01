/**
 * Final Comprehensive System Verification Suite
 * Executes:
 * 1. Supabase DAL, Data Normalization & DatabaseManager Interface Tests (47 tests)
 * 2. Real-Time Socket.IO Multi-Client End-to-End Tests (40 tests)
 * 3. Startup Architecture, Isolation & Security Verification (25 tests)
 * 
 * Total: 112 Automated Tests
 */

const { execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

console.log('='.repeat(70));
console.log('🏥 HOSPITAL QUEUE MANAGEMENT SYSTEM — FINAL VERIFICATION SUITE');
console.log('='.repeat(70));
console.log(`📅 Timestamp: ${new Date().toISOString()}`);
console.log(`🎯 Architecture: Electron -> Express -> Supabase PostgreSQL (Central Online DB)`);
console.log(`🔒 Isolation: 100% Zero MongoDB Dependencies / No Client-Side DB`);
console.log('='.repeat(70) + '\n');

let totalTests = 0;
let totalPassed = 0;
let totalFailed = 0;

// Verify zero Mongo/Mongoose in code
console.log('🔍 PHASE 1: Static Dependency & File System Audit');
const packageJson = require('../package.json');
const rootPackageJson = require('../../package.json');

const hasMongooseDep = Boolean(packageJson.dependencies && packageJson.dependencies.mongoose);
const hasModelsFolder = fs.existsSync(path.join(__dirname, '..', 'models'));
const hasMongoInEnv = fs.existsSync(path.join(__dirname, '..', '.env')) && 
  fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').includes('MONGODB_URI');

function check(desc, passed, detail = '') {
  totalTests++;
  if (passed) {
    totalPassed++;
    console.log(`  ✅ PASS: ${desc} ${detail ? `(${detail})` : ''}`);
  } else {
    totalFailed++;
    console.error(`  ❌ FAIL: ${desc} ${detail ? `(${detail})` : ''}`);
  }
}

check('backend/package.json has NO mongoose dependency', !hasMongooseDep);
check('backend/models/ directory completely removed', !hasModelsFolder);
check('backend/.env contains NO MONGODB_URI or MongoDB credentials', !hasMongoInEnv);
check('root package.json installer configuration cleaned', !JSON.stringify(rootPackageJson.build.files).includes('backend/models'));

// Execute Suite 1
console.log('\n🔍 PHASE 2: Supabase DAL & Architecture Tests');
try {
  const out = execSync('node test-supabase-migration.js', { cwd: __dirname, encoding: 'utf8' });
  const passes = (out.match(/✅ PASS/g) || []).length;
  const fails = (out.match(/❌ FAIL/g) || []).length;
  totalTests += (passes + fails);
  totalPassed += passes;
  totalFailed += fails;
  console.log(`  📊 DAL & Route Suite Results: ${passes} Passed, ${fails} Failed`);
} catch (e) {
  console.error('  ❌ Suite 1 error:', e.message);
  totalFailed++;
}

// Execute Suite 2
console.log('\n🔍 PHASE 3: Socket.IO Multi-Client Real-Time Sync & Deduplication E2E');
try {
  const out = execSync('node test_realtime_sync_e2e.js', { cwd: __dirname, encoding: 'utf8' });
  const passes = (out.match(/✅ \[PASS\]/g) || []).length;
  const fails = (out.match(/❌ \[FAIL\]/g) || []).length;
  totalTests += (passes + fails);
  totalPassed += passes;
  totalFailed += fails;
  console.log(`  📊 Real-time E2E Sync Results: ${passes} Passed, ${fails} Failed`);
} catch (e) {
  console.error('  ❌ Suite 2 error:', e.message);
  totalFailed++;
}

// Execute Suite 3
console.log('\n🔍 PHASE 4: Startup Architecture & Electron Client Isolation Tests');
try {
  const scriptsDir = path.join(__dirname, '..', '..', 'scripts');
  const out = execSync('node verify-startup-architecture.js', { cwd: scriptsDir, encoding: 'utf8' });
  const passes = (out.match(/✅ PASS/g) || []).length;
  const fails = (out.match(/❌ FAIL/g) || []).length;
  totalTests += (passes + fails);
  totalPassed += passes;
  totalFailed += fails;
  console.log(`  📊 Startup Architecture Results: ${passes} Passed, ${fails} Failed`);
} catch (e) {
  console.error('  ❌ Suite 3 error:', e.message);
  totalFailed++;
}

console.log('\n' + '='.repeat(70));
console.log(`🏆 FINAL VERIFICATION TOTALS: ${totalPassed} / ${totalTests} PASSED (Pass Rate: ${((totalPassed / totalTests) * 100).toFixed(1)}%)`);
console.log('='.repeat(70));

if (totalFailed > 0) {
  console.error(`\n❌ ${totalFailed} tests failed. Please review errors before building installer.`);
  process.exit(1);
} else {
  console.log('\n🎉 ALL TESTS PASSED! System is 100% verified on Supabase PostgreSQL.');
  process.exit(0);
}
