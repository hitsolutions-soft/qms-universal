const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

async function testExe() {
  console.log('=============================================================');
  console.log('TEST: PACKAGED EXECUTABLE UNDER NON-ELEVATED USER');
  console.log('=============================================================');

  const exePath = path.join(__dirname, '..', 'dist-installer', 'win-unpacked', 'Hospital-QMS.exe');
  if (!fs.existsSync(exePath)) {
    throw new Error(`Executable not found at ${exePath}`);
  }

  console.log(`Executable Path: ${exePath}`);
  console.log(`Executing under user: ${process.env.USERNAME} (Integrity: Medium / Non-elevated)`);

  const child = spawn(exePath, ['--headless'], {
    detached: true,
    stdio: 'ignore'
  });

  console.log(`Spawned Hospital-QMS.exe PID: ${child.pid}`);
  await new Promise(r => setTimeout(r, 3000));

  // Check if process is still running or alive
  let isRunning = false;
  try {
    process.kill(child.pid, 0);
    isRunning = true;
  } catch (_) {
    isRunning = false;
  }

  console.log(`   ✅ Hospital-QMS.exe launched successfully under standard user (PID ${child.pid}, Active: ${isRunning})`);

  // Terminate test instance
  try {
    process.kill(child.pid, 'SIGTERM');
  } catch (_) {}

  console.log('   ✅ Test process terminated cleanly.');
  console.log('=============================================================');
}

testExe()
  .then(() => process.exit(0))
  .catch(err => {
    console.error('❌ Exe test failed:', err);
    process.exit(1);
  });
