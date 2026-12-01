'use strict';

/**
 * IBCC Peshawar — Client runtime connectivity diagnostic (safe).
 *
 * Separates UDP discovery, HTTP /api/health, Socket.IO handshake, and DB-via-API.
 * Never connects directly to PostgreSQL. Never prints passwords / tokens / DB URLs.
 * Never writes to C:\ProgramData\HospitalQMS (Branch 1).
 *
 * Usage:
 *   node scripts/diagnose-peshawar-client-runtime.js
 *   node scripts/diagnose-peshawar-client-runtime.js --with-temp-advertiser
 *   node scripts/diagnose-peshawar-client-runtime.js --http http://192.168.1.8:5100
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');

const {
  createDiscoveryAdvertiser,
  discoverQmsServers,
  getDiscoveryPort,
  validateQmsHealth,
  getNetworkInterfacesInfo,
  isLoopbackHost,
} = (() => {
  const mod = require('../backend/utils/qmsLanDiscovery');
  const net = require('../backend/utils/networkInfo');
  return { ...mod, getNetworkInterfacesInfo: net.getNetworkInterfacesInfo };
})();

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const withTempAdvertiser = args.includes('--with-temp-advertiser');
const httpIdx = args.indexOf('--http');
const httpOverride = httpIdx !== -1 ? String(args[httpIdx + 1] || '').trim() : '';

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.join(ROOT, 'scratch', 'runtime-diagnostics');
if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `client-runtime_${stamp}.json`);

const lines = [];
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  lines.push(line);
  console.log(line);
}

function probeSocketIo(baseUrl, timeoutMs = 4000) {
  const clean = String(baseUrl || '').replace(/\/$/, '');
  if (!clean) return Promise.resolve({ ok: false, error: 'empty_url' });
  const url = `${clean}/socket.io/?EIO=4&transport=polling`;
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        const ok = res.statusCode >= 200 && res.statusCode < 500 && body.length > 0;
        resolve({
          ok,
          statusCode: res.statusCode,
          engineIoLooksValid: /^[0-9]/.test(body) || body.includes('{'),
          bytes: body.length,
          error: ok ? null : 'unexpected_response'
        });
      });
    });
    req.on('error', (err) => resolve({ ok: false, error: err.message || 'network_error' }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'timeout' });
    });
  });
}

function packageDiscoveryStatus() {
  const mainDisc = path.join(ROOT, 'dist-installer', 'win-unpacked', 'resources', 'app', 'backend', 'utils', 'qmsLanDiscovery.js');
  const clientDisc = path.join(ROOT, 'dist-installer-client', 'win-unpacked', 'resources', 'app', 'backend', 'utils', 'qmsLanDiscovery.js');
  const sourceDisc = path.join(ROOT, 'backend', 'utils', 'qmsLanDiscovery.js');
  const branch1Disc = path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Hospital-QMS', 'resources', 'app', 'backend', 'utils', 'qmsLanDiscovery.js');
  return {
    sourceHasDiscovery: fs.existsSync(sourceDisc),
    mainInstallerPackageHasDiscovery: fs.existsSync(mainDisc),
    clientInstallerPackageHasDiscovery: fs.existsSync(clientDisc),
    branch1InstalledHasDiscovery: fs.existsSync(branch1Disc),
  };
}

async function main() {
  const result = {
    timestamp: new Date().toISOString(),
    hostname: os.hostname(),
    discoveryPort: getDiscoveryPort(),
    network: null,
    packages: packageDiscoveryStatus(),
    udpDiscovery: null,
    http: null,
    socketIo: null,
    databaseViaApi: null,
    rootCauseHints: [],
    notTested: [],
  };

  log('HitzQMS client runtime connectivity diagnostic (safe)');
  const netInfo = getNetworkInterfacesInfo();
  result.network = {
    hostname: netInfo.hostname,
    primaryIp: netInfo.primaryIp,
    interfaces: (netInfo.interfaces || []).map((i) => ({
      name: i.name,
      address: i.address,
      internal: i.internal,
      score: i.score,
    })),
  };
  log(`Primary LAN IP: ${netInfo.primaryIp || '(none)'}`);
  log(`Discovery UDP port: ${result.discoveryPort}`);
  log(`Packages: ${JSON.stringify(result.packages)}`);

  if (!result.packages.mainInstallerPackageHasDiscovery) {
    result.rootCauseHints.push(
      'Main Server NSIS package (dist-installer/win-unpacked) does NOT include qmsLanDiscovery.js. Client discovery cannot succeed against that packaged Main Server until Main Server is rebuilt from current source.'
    );
  }
  if (!result.packages.branch1InstalledHasDiscovery) {
    result.rootCauseHints.push(
      'Installed Program Files\\Hospital-QMS (if used as Main Server) has no UDP discovery advertiser.'
    );
  }
  if (result.packages.clientInstallerPackageHasDiscovery) {
    log('Client package includes discovery module: YES');
  } else {
    result.rootCauseHints.push('Client package is missing qmsLanDiscovery.js — rebuild dist:client.');
  }

  let advertiser = null;
  if (withTempAdvertiser) {
    log('Starting temporary discovery advertiser (HTTP port advertised=5100, no Express required)...');
    advertiser = createDiscoveryAdvertiser({
      httpPort: 5100,
      branchKey: 'ibcc-peshawar-dev',
      version: 'diag-temp',
      log: (m) => log(`ADVERTISER ${m}`),
    });
    advertiser.start();
    await new Promise((r) => setTimeout(r, 500));
  }

  log('UDP discovery: sending search request...');
  const discovered = await discoverQmsServers({
    timeoutMs: 3500,
    validate: false,
    allowLoopback: false,
  });
  result.udpDiscovery = {
    started: true,
    discoveryPort: discovered.discoveryPort,
    requestId: discovered.requestId,
    responseCount: (discovered.servers || []).length,
    servers: (discovered.servers || []).map((s) => ({
      hostname: s.hostname,
      httpPort: s.httpPort,
      addresses: s.addresses,
      branchKey: s.branchKey,
      instanceId: s.instanceId ? String(s.instanceId).slice(0, 16) + '…' : null,
      version: s.version,
    })),
    message: discovered.message,
  };
  log(`UDP responses received: ${result.udpDiscovery.responseCount}`);
  if (!result.udpDiscovery.responseCount) {
    result.rootCauseHints.push(
      'No UDP discovery responses. Main Server advertiser may be absent, UDP 41234 blocked, Public profile firewall mismatch, or VLAN/AP isolation.'
    );
  }

  // HTTP / Socket / DB checks against override, first discovered, or known Peshawar default
  let candidates = [];
  if (httpOverride) candidates.push(httpOverride.replace(/\/$/, ''));
  for (const s of discovered.servers || []) {
    for (const ip of s.addresses || []) {
      if (!isLoopbackHost(ip)) candidates.push(`http://${ip}:${s.httpPort}`);
    }
  }
  if (netInfo.primaryIp && !isLoopbackHost(netInfo.primaryIp)) {
    candidates.push(`http://${netInfo.primaryIp}:5100`);
    candidates.push(`http://${netInfo.primaryIp}:5000`);
  }
  candidates.push('http://127.0.0.1:5100', 'http://127.0.0.1:5000');
  candidates = [...new Set(candidates)];

  result.http = { tested: [], firstHealthy: null };
  result.socketIo = { tested: [], firstOk: null };
  result.databaseViaApi = { tested: [], firstConnected: null };

  for (const base of candidates.slice(0, 8)) {
    log(`HTTP health probe: ${base}/api/health`);
    const health = await validateQmsHealth(base, { timeoutMs: 3500 });
    const httpEntry = {
      baseUrl: base,
      ok: Boolean(health.ok),
      error: health.error || null,
      dbConnected: Boolean(health.dbConnected),
      port: health.httpPort || null,
      branchKey: health.branchKey || null,
      discoveryPort: health.data && health.data.discoveryPort != null ? health.data.discoveryPort : null,
      discoveryEnabled: health.data && health.data.discoveryEnabled != null ? health.data.discoveryEnabled : null,
    };
    result.http.tested.push(httpEntry);
    if (health.ok && !result.http.firstHealthy) result.http.firstHealthy = httpEntry;

    const sock = await probeSocketIo(base);
    const sockEntry = { baseUrl: base, ...sock };
    result.socketIo.tested.push(sockEntry);
    if (sock.ok && !result.socketIo.firstOk) result.socketIo.firstOk = sockEntry;

    result.databaseViaApi.tested.push({
      baseUrl: base,
      apiReachable: Boolean(health.ok),
      dbConnected: Boolean(health.dbConnected),
      note: 'DB status from Main Server /api/health only — client never opens PostgreSQL',
    });
    if (health.ok && health.dbConnected && !result.databaseViaApi.firstConnected) {
      result.databaseViaApi.firstConnected = base;
    }

    if (health.ok) {
      log(`  HTTP OK dbConnected=${health.dbConnected} discoveryEnabled=${httpEntry.discoveryEnabled}`);
      log(`  Socket.IO probe ok=${sock.ok} status=${sock.statusCode || sock.error}`);
    } else {
      log(`  HTTP FAIL: ${health.error}`);
    }
  }

  if (!result.http.firstHealthy) {
    result.rootCauseHints.push(
      'No reachable HitzQMS /api/health among probed candidates. Main Server may be stopped, bound loopback-only, firewalled, or on a different IP/port.'
    );
  } else if (result.http.firstHealthy.discoveryEnabled === false || result.http.firstHealthy.discoveryEnabled == null) {
    if (result.http.firstHealthy.discoveryPort == null && result.http.firstHealthy.discoveryEnabled == null) {
      result.rootCauseHints.push(
        'Reachable Main Server health payload lacks discovery fields — likely an older Main Server build without the advertiser.'
      );
    }
  }

  result.notTested.push('Physical second-PC live LAN client install — NOT TESTED on this workstation (Branch 1 Main Server present; client installer correctly blocked by pgdata guard).');
  result.notTested.push('Campus Public-profile firewall rule creation — requires elevated admin approval (-IncludePublicProfile).');

  if (advertiser) {
    advertiser.stop();
    log('Temporary advertiser stopped.');
  }

  fs.writeFileSync(outFile, JSON.stringify({ summaryLines: lines, result }, null, 2), 'utf8');
  log(`Wrote ${outFile}`);
  log('--- Root-cause hints ---');
  for (const h of result.rootCauseHints) log(`* ${h}`);
  for (const n of result.notTested) log(`NOT TESTED: ${n}`);

  // Non-zero if package asymmetry is proven (helps CI/regression)
  if (!result.packages.mainInstallerPackageHasDiscovery && result.packages.clientInstallerPackageHasDiscovery) {
    process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error('Diagnostic failed:', err && err.message ? err.message : err);
  process.exit(1);
});
