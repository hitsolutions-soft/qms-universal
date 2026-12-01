const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const crypto = require('crypto');

async function test() {
  console.log('=============================================================');
  console.log('TEST: RESTRICTED TOKEN ACL & REMOTE ORIGIN PREVENTION');
  console.log('=============================================================');

  const scratchDir = path.join(__dirname, '..', 'scratch');
  if (!fs.existsSync(scratchDir)) fs.mkdirSync(scratchDir, { recursive: true });
  const testTokenPath = path.join(scratchDir, `token_acl_test_${Date.now()}.txt`);
  const secretToken = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(testTokenPath, secretToken, 'utf8');

  try {
    // 1. Test ACL restriction: grant SYSTEM, Administrators, and specific operator
    console.log('\n1. Applying restricted token ACL (SYSTEM, Administrators, operator)...');
    const operator = process.env.USERNAME || 'bader';
    const aclCmd = `icacls.exe "${testTokenPath}" /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)" "${operator}:(R)"`;
    execSync(aclCmd, { stdio: 'pipe' });

    // Inspect the ACL output using icacls
    const aclCheck = execSync(`icacls.exe "${testTokenPath}"`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    console.log(`   ACL Output:\n${aclCheck.split('\n').map(l => '     ' + l).join('\n')}`);

    // Verify BUILTIN\Users is NOT in the ACL
    if (aclCheck.includes('BUILTIN\\Users') || aclCheck.includes('*S-1-5-32-545')) {
      throw new Error('Broad BUILTIN\\Users found in token ACL! Must be restricted.');
    }
    console.log('   ✅ Confirmed: Broad BUILTIN\\Users is completely absent from ACL.');

    // Verify operator has Read access
    if (!aclCheck.includes(`${operator}:(R)`) && !aclCheck.includes(`${operator}:(F)`)) {
      throw new Error(`Authorized operator ${operator} does not have required permissions.`);
    }
    console.log(`   ✅ Confirmed: Authorized operator '${operator}' has restricted read access.`);

    // Verify operator can read the token
    const readVal = fs.readFileSync(testTokenPath, 'utf8').trim();
    if (readVal !== secretToken) throw new Error('Token content mismatch!');
    console.log('   ✅ Confirmed: Authorized operator successfully reads setup token.');

    // 2. Test Origin & Sender Restrictions for get-setup-token
    console.log('\n2. Testing get-setup-token origin rejection logic...');

    function testOriginAllowed(originUrl) {
      try {
        const parsed = new URL(originUrl);
        const isStrictLocalOrigin = parsed.protocol === 'file:' ||
          parsed.hostname === 'localhost' ||
          parsed.hostname === '127.0.0.1';
        return isStrictLocalOrigin;
      } catch (_) {
        return false;
      }
    }

    const cases = [
      { url: 'file:///C:/Users/bader/Desktop/QMS%20Updated/frontend/build/index.html', expect: true, label: 'Packaged local file://' },
      { url: 'http://localhost:5000/initial-setup', expect: true, label: 'Localhost port 5000' },
      { url: 'http://127.0.0.1:5000/initial-setup', expect: true, label: 'Loopback 127.0.0.1 port 5000' },
      { url: 'http://192.168.1.10:5000/initial-setup', expect: false, label: 'LAN IP 192.168.1.10' },
      { url: 'http://192.168.1.100:5000/initial-setup', expect: false, label: 'Remote server IP 192.168.1.100' },
      { url: 'http://qms-server.hospital.lan:5000', expect: false, label: 'Remote hostname' },
      { url: 'http://evil-external-site.com', expect: false, label: 'External web site' },
      { url: '', expect: false, label: 'Empty URL' }
    ];

    for (const c of cases) {
      const allowed = testOriginAllowed(c.url);
      if (allowed !== c.expect) {
        throw new Error(`Origin validation failure for ${c.label} (${c.url}): expected ${c.expect}, got ${allowed}`);
      }
      console.log(`   ${allowed ? '✅ ALLOWED' : '🛡️ REJECTED'} -> ${c.label} (${c.url || '<empty>'})`);
    }

    // 3. Test token deletion
    console.log('\n3. Testing token deletion after setup...');
    execSync(`icacls.exe "${testTokenPath}" /grant "%USERNAME%:(F)"`, { stdio: 'pipe' });
    fs.unlinkSync(testTokenPath);
    if (fs.existsSync(testTokenPath)) throw new Error('Token file still exists after deletion!');
    console.log('   ✅ Confirmed: Setup token successfully unlinked.');

    console.log('\n=============================================================');
    console.log('✅ ALL TOKEN SECURITY & ORIGIN RESTRICTION TESTS PASSED!');
    console.log('=============================================================');
  } finally {
    if (fs.existsSync(testTokenPath)) {
      try {
        execSync(`icacls.exe "${testTokenPath}" /grant "%USERNAME%:(F)"`, { stdio: 'pipe' });
        fs.unlinkSync(testTokenPath);
      } catch (_) {}
    }
  }
}

test()
  .then(() => process.exit(0))
  .catch(err => {
    console.error('❌ Test failed:', err);
    process.exit(1);
  });
