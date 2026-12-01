const http = require('http');
const { getNetworkInterfacesInfo, getServerIP } = require('../backend/utils/networkInfo');

function makeRequest(url) {
  return new Promise((resolve) => {
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port || 80,
      path: parsed.pathname + parsed.search,
      method: 'GET',
      timeout: 5000
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          data
        });
      });
    });
    req.on('error', (err) => {
      resolve({ status: 0, error: err.message });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 0, error: 'TIMEOUT' });
    });
    req.end();
  });
}

async function run() {
  console.log('====================================================');
  console.log('  HitzQMS LAN Connectivity & Health Verification     ');
  console.log('====================================================');

  const netInfo = getNetworkInterfacesInfo();
  console.log('Dynamic Network Info:');
  console.log('  Hostname:  ', netInfo.hostname);
  console.log('  Primary IP:', netInfo.primaryIp);
  console.log('  Interfaces:');
  for (const iface of netInfo.interfaces) {
    console.log(`    - ${iface.name}: ${iface.address} (virtual/vpn: ${iface.isVirtualOrVpn}, score: ${iface.score})`);
  }

  const lanIp = netInfo.primaryIp;
  const port = 5000;

  console.log('\n--- 1. Testing /api/health over Localhost & LAN ---');
  const healthLocal = await makeRequest(`http://127.0.0.1:${port}/api/health`);
  console.log(`Localhost (127.0.0.1:${port}/api/health): Status ${healthLocal.status}`);
  if (healthLocal.status === 200) {
    const parsed = JSON.parse(healthLocal.data);
    console.log(`  Server Status:   ${parsed.serverStatus}`);
    console.log(`  Database Status: ${parsed.databaseStatus}`);
    console.log(`  Database Port:   ${parsed.db?.port || parsed.localDatabase?.port}`);
    console.log(`  Version:         ${parsed.version}`);
  }

  const healthLan = await makeRequest(`http://${lanIp}:${port}/api/health`);
  console.log(`LAN (${lanIp}:${port}/api/health): Status ${healthLan.status}`);
  if (healthLan.status === 200) {
    const parsed = JSON.parse(healthLan.data);
    console.log(`  Server Status:   ${parsed.serverStatus}`);
    console.log(`  Database Status: ${parsed.databaseStatus}`);
    console.log(`  Database Port:   ${parsed.db?.port || parsed.localDatabase?.port}`);
  }

  console.log('\n--- 2. Testing /api/system/network-info ---');
  const netReq = await makeRequest(`http://${lanIp}:${port}/api/system/network-info`);
  console.log(`Network-Info Status: ${netReq.status}`);
  if (netReq.status === 200) {
    const parsed = JSON.parse(netReq.data);
    console.log(`  Detected Server IP: ${parsed.serverIP}`);
    console.log(`  Base URL:           ${parsed.baseUrl}`);
    console.log(`  Screens registered: ${parsed.screens?.length}`);
    for (const s of (parsed.screens || [])) {
      console.log(`    - [${s.id}] ${s.name} -> ${s.url}`);
    }
  }

  console.log('\n--- 3. Testing Frontend Static Pages over LAN ---');
  const testRoutes = [
    { name: 'Dispenser Kiosk', url: `http://${lanIp}:${port}/#/dispenser` },
    { name: 'Waiting Display', url: `http://${lanIp}:${port}/#/waiting` },
    { name: 'Counter Select',  url: `http://${lanIp}:${port}/#/counter/select` },
    { name: 'Root Dashboard',  url: `http://${lanIp}:${port}/` }
  ];

  for (const r of testRoutes) {
    // Note: hash routing (#/...) is handled client-side; the server serves index.html (HTTP 200)
    const basePageUrl = r.url.split('#')[0];
    const res = await makeRequest(basePageUrl);
    const hasHtml = res.data && res.data.includes('<div id="root">');
    console.log(`  ${r.name} (${r.url}): HTTP ${res.status} [Serves SPA HTML: ${hasHtml ? 'YES' : 'NO'}]`);
  }

  console.log('\n--- 4. Testing Socket.IO Handshake over LAN ---');
  const socketHandshake = await makeRequest(`http://${lanIp}:${port}/socket.io/?EIO=4&transport=polling`);
  console.log(`Socket.IO Polling Handshake: HTTP ${socketHandshake.status}`);
  if (socketHandshake.status === 200) {
    console.log(`  Payload: ${socketHandshake.data.substring(0, 80)}...`);
  }

  console.log('\n--- 5. Checking Database Tokens Preservation ---');
  try {
    const localPgPool = require('../backend/config/localPgPool');
    await localPgPool.initialize();
    if (localPgPool.isConnected()) {
      const dispTokens = await localPgPool.query('SELECT dispenser_id, name, device_login_token FROM dispensers WHERE is_deleted = FALSE LIMIT 5');
      console.log(`  Dispensers checked (${dispTokens.rows.length}):`);
      for (const row of dispTokens.rows) {
        console.log(`    - ${row.name || row.dispenser_id}: deviceLoginToken = ${row.device_login_token ? row.device_login_token.substring(0, 16) + '... [PRESERVED]' : '[NONE]'}`);
      }

      const counterTokens = await localPgPool.query('SELECT id, name, operator_login_token FROM counters WHERE is_deleted = FALSE LIMIT 5');
      console.log(`  Counters checked (${counterTokens.rows.length}):`);
      for (const row of counterTokens.rows) {
        console.log(`    - Counter ${row.name || row.id}: operatorLoginToken = ${row.operator_login_token ? row.operator_login_token.substring(0, 16) + '... [PRESERVED]' : '[NONE]'}`);
      }

      const displayTokens = await localPgPool.query('SELECT display_id, name, view_token FROM displays WHERE is_deleted = FALSE LIMIT 5');
      console.log(`  Displays checked (${displayTokens.rows.length}):`);
      for (const row of displayTokens.rows) {
        console.log(`    - Display ${row.display_id || row.name}: viewToken = ${row.view_token ? row.view_token.substring(0, 16) + '... [PRESERVED]' : '[NONE]'}`);
      }
    }
  } catch (dbErr) {
    console.log(`  Database direct inspection note: ${dbErr.message}`);
  }

  console.log('\n====================================================');
  console.log('  Verification Completed                             ');
  console.log('====================================================');
  process.exit(0);
}

run().catch(console.error);
