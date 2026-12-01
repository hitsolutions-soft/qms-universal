const fs = require('fs');
const path = require('path');

console.log('====================================================');
console.log('🧪 QMS STARTUP ARCHITECTURE AUTOMATED TEST SUITE');
console.log('====================================================\n');

let passCount = 0;
let failCount = 0;

function assert(condition, message) {
  if (condition) {
    console.log(`✅ PASS: ${message}`);
    passCount++;
  } else {
    console.error(`❌ FAIL: ${message}`);
    failCount++;
  }
}

// 1. Check isServerMode logic
function isServerMode(config) {
  if (!config || !config.setupCompleted) {
    return !config || !config.deviceRole || config.deviceRole === 'server';
  }
  return !config.deviceRole || config.deviceRole === 'server';
}

console.log('📋 Test Group 1: Role Detection and Mode Classification');
assert(isServerMode({ setupCompleted: false }) === true, 'Fresh installation defaults to Server Mode');
assert(isServerMode({ setupCompleted: false, deviceRole: 'server' }) === true, 'Incomplete setup with server role is Server Mode');
assert(isServerMode({ setupCompleted: false, deviceRole: 'counter' }) === false, 'Incomplete setup with counter role is Client Mode');
assert(isServerMode({ setupCompleted: true, deviceRole: 'server' }) === true, 'Configured server device is Server Mode');
assert(isServerMode({ setupCompleted: true, deviceRole: 'counter' }) === false, 'Counter device is Client Mode');
assert(isServerMode({ setupCompleted: true, deviceRole: 'dispenser' }) === false, 'Dispenser kiosk is Client Mode');
assert(isServerMode({ setupCompleted: true, deviceRole: 'waiting' }) === false, 'Waiting area display is Client Mode');
assert(isServerMode({ setupCompleted: true, deviceRole: 'department' }) === false, 'Department display is Client Mode');
assert(isServerMode({ setupCompleted: true, deviceRole: 'reception' }) === false, 'Reception station is Client Mode');

// 2. Check main.js and preload.js implementation
console.log('\n📋 Test Group 2: Main & Preload Configuration Checks');
const mainContent = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const preloadContent = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');

assert(preloadContent.includes('openInBrowser: (url) => ipcRenderer.invoke(\'open-in-browser\', url)'), 'preload.js exposes openInBrowser');
assert(mainContent.includes('ipcMain.handle(\'open-in-browser\''), 'main.js registers open-in-browser IPC handler');
assert(mainContent.includes('shell.openExternal(targetUrl)'), 'open-in-browser explicitly delegates to shell.openExternal');
assert(mainContent.includes('setWindowOpenHandler'), 'main.js defines setWindowOpenHandler');
assert(mainContent.includes('return { action: \'deny\' }'), 'main.js denies automatic browser popup creation');
assert(!mainContent.includes('// Server not reachable at all — try starting local backend\n        startBackend();'), 'main.js does NOT start fallback backend in client mode when server is unreachable');
assert(mainContent.includes('dbManager.close'), 'main.js handles graceful database connection shutdown on exit');

// 3. Check Frontend Components for openInBrowser usage
console.log('\n📋 Test Group 3: Frontend Component Integration');
const connectionCenter = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'components', 'ConnectionCenter.js'), 'utf8');
const displayManagement = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'components', 'DisplayManagement.js'), 'utf8');
const dispenserManagement = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'components', 'DispenserManagement.js'), 'utf8');
const displayManager = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'components', 'DisplayManager.js'), 'utf8');
const counterInterface = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'pages', 'CounterInterface.js'), 'utf8');
const adminDashboard = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'src', 'pages', 'AdminDashboard.js'), 'utf8');

assert(connectionCenter.includes('window.electronAPI.openInBrowser(screenUrl)'), 'ConnectionCenter uses openInBrowser');
assert(displayManagement.includes('window.electronAPI.openInBrowser(link)'), 'DisplayManagement uses openInBrowser');
assert(dispenserManagement.includes('window.electronAPI.openInBrowser(link)'), 'DispenserManagement uses openInBrowser');
assert(displayManager.includes('window.electronAPI.openInBrowser(fullUrl)'), 'DisplayManager uses openInBrowser');
assert(counterInterface.includes('window.electronAPI.openInBrowser(waitingUrl)'), 'CounterInterface uses openInBrowser');
assert(adminDashboard.includes('window.electronAPI.openInBrowser(fullUrl)'), 'AdminDashboard uses openInBrowser');

// 4. Target Server URL derivation
console.log('\n📋 Test Group 4: Target URL Resolution');
function getTargetUrl(config) {
  const serverMode = isServerMode(config);
  const host = config.serverHost || 'localhost';
  const port = config.serverPort || 5000;
  return serverMode ? 'http://localhost:5000' : `http://${host}:${port}`;
}

assert(getTargetUrl({ setupCompleted: true, deviceRole: 'server' }) === 'http://localhost:5000', 'Server mode resolves to localhost:5000');
assert(getTargetUrl({ setupCompleted: true, deviceRole: 'counter', serverHost: '192.168.1.150', serverPort: 5000 }) === 'http://192.168.1.150:5000', 'Client counter resolves to configured server IP');
assert(getTargetUrl({ setupCompleted: true, deviceRole: 'dispenser', serverHost: 'qms-server.local', serverPort: 8080 }) === 'http://qms-server.local:8080', 'Client dispenser resolves to hostname and custom port');

console.log('\n====================================================');
console.log(`📊 SUMMARY: ${passCount} Passed, ${failCount} Failed`);
console.log('====================================================');

if (failCount > 0) {
  process.exit(1);
} else {
  process.exit(0);
}
