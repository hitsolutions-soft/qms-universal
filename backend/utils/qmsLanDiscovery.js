'use strict';

/**
 * HitzQMS LAN server discovery (UDP).
 *
 * Discovery channel is independent of the HTTP API port so clients can find
 * Main Servers that listen on any configured port (5000, 5100, custom, …).
 *
 * Protocol:
 *  - Fixed UDP port (default 41234, override via QMS_DISCOVERY_PORT)
 *  - Broadcast discover request → unicast/broadcast announce response
 *  - Periodic unsolicited announce from Main Server
 *  - No credentials / secrets in payloads
 *
 * Clients MUST validate candidates with a real HTTP /api/health check before
 * treating a discovery response as a trusted Main Server.
 *
 * Limitation: UDP broadcast does not cross VLANs, routed subnets, guest Wi-Fi
 * isolation, or AP client isolation. Manual URL entry remains the fallback.
 */

const dgram = require('dgram');
const http = require('http');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const {
  getNetworkInterfacesInfo,
  ipv4Broadcast,
  rankRemoteAddresses,
} = require('./networkInfo');

const PROTOCOL_VERSION = 1;
const APP_ID = 'HitzQMS';
const MAGIC = 'HITZQMS';
const DEFAULT_DISCOVERY_PORT = 41234;
const DEFAULT_ANNOUNCE_INTERVAL_MS = 5000;
const DEFAULT_DISCOVER_TIMEOUT_MS = 3500;
const MAX_PAYLOAD_BYTES = 2048;

function getDiscoveryPort(env = process.env) {
  const raw = Number(env.QMS_DISCOVERY_PORT);
  if (Number.isFinite(raw) && raw >= 1 && raw <= 65535) return raw;
  return DEFAULT_DISCOVERY_PORT;
}

function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return !h || h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0';
}

function makeRequestId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `req_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

function makeInstanceId() {
  const host = os.hostname() || 'server';
  const salt = crypto.createHash('sha256').update(`${host}|${process.pid}|${__dirname}`).digest('hex').slice(0, 12);
  return `qms_${salt}`;
}

function resolveBranchKey(env = process.env) {
  if (env.QMS_BRANCH_KEY) return String(env.QMS_BRANCH_KEY).trim();
  if (env.QMS_LAHORE_DEV === '1') return 'ibcc-lahore-dev';
  if (env.QMS_LAHORE_PRODUCT === '1') return 'ibcc-lahore';
  if (env.QMS_PESHAWAR_DEV === '1') return 'ibcc-peshawar-dev';
  // This workspace is the Lahore Branch 3 product tree; default LAN key is Lahore.
  return 'ibcc-lahore';
}

function safeJsonParse(buf) {
  try {
    const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
    if (!text || text.length > MAX_PAYLOAD_BYTES) return null;
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

function isValidDiscoveryMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.magic !== MAGIC) return false;
  if (msg.app !== APP_ID) return false;
  if (Number(msg.protocolVersion) !== PROTOCOL_VERSION) return false;
  if (msg.type !== 'discover' && msg.type !== 'announce') return false;
  return true;
}

function buildDiscoverRequest({ requestId } = {}) {
  return {
    magic: MAGIC,
    app: APP_ID,
    protocolVersion: PROTOCOL_VERSION,
    type: 'discover',
    requestId: requestId || makeRequestId(),
    ts: Date.now()
  };
}

function buildAnnouncePayload(options = {}) {
  const httpPort = Number(options.httpPort);
  const netInfo = options.networkInfo || getNetworkInterfacesInfo();
  // Advertise Ethernet + Wi-Fi LAN addresses only — never loopback/APIPA/virtual tunnels.
  const suitable = (netInfo.interfaces || []).filter((i) => {
    if (!i || !i.address) return false;
    if (isLoopbackHost(i.address) || String(i.address).startsWith('169.254.')) return false;
    if (i.suitableForLan === false || i.isVirtualOrVpn) return false;
    return true;
  });
  const addresses = [...new Set(suitable.map((i) => i.address))];
  const interfaceHints = suitable.map((i) => ({
    address: i.address,
    media: i.media || null,
    name: i.name || null,
    cidr: i.cidr || null
  }));

  return {
    magic: MAGIC,
    app: APP_ID,
    protocolVersion: PROTOCOL_VERSION,
    type: 'announce',
    requestId: options.requestId || null,
    instanceId: options.instanceId || makeInstanceId(),
    hostname: options.hostname || netInfo.hostname || os.hostname() || 'QMS-SERVER',
    httpPort: Number.isFinite(httpPort) && httpPort > 0 ? httpPort : null,
    httpsPort: options.httpsPort || null,
    addresses,
    primaryAddress: addresses[0] || null,
    interfaceHints,
    ethernetAddresses: suitable.filter((i) => i.media === 'ethernet').map((i) => i.address),
    wifiAddresses: suitable.filter((i) => i.media === 'wifi').map((i) => i.address),
    branchKey: options.branchKey || resolveBranchKey(),
    productName: options.productName || 'HitzQMS',
    version: options.version || null,
    discoveryPort: options.discoveryPort || getDiscoveryPort(),
    networkFingerprint: netInfo.fingerprint || null,
    ts: Date.now()
  };
}

function parseAnnounce(msg, { allowLoopback = false } = {}) {
  if (!isValidDiscoveryMessage(msg) || msg.type !== 'announce') return null;
  const httpPort = Number(msg.httpPort);
  if (!Number.isFinite(httpPort) || httpPort < 1 || httpPort > 65535) return null;
  const addresses = Array.isArray(msg.addresses)
    ? msg.addresses.filter((ip) => typeof ip === 'string' && (allowLoopback || !isLoopbackHost(ip)))
    : [];
  if (
    msg.primaryAddress &&
    (allowLoopback || !isLoopbackHost(msg.primaryAddress)) &&
    !addresses.includes(msg.primaryAddress)
  ) {
    addresses.unshift(msg.primaryAddress);
  }
  if (!addresses.length) return null;
  return {
    instanceId: String(msg.instanceId || ''),
    hostname: String(msg.hostname || ''),
    httpPort,
    httpsPort: msg.httpsPort || null,
    addresses,
    primaryAddress: addresses[0],
    interfaceHints: Array.isArray(msg.interfaceHints) ? msg.interfaceHints : [],
    ethernetAddresses: Array.isArray(msg.ethernetAddresses) ? msg.ethernetAddresses : [],
    wifiAddresses: Array.isArray(msg.wifiAddresses) ? msg.wifiAddresses : [],
    branchKey: String(msg.branchKey || ''),
    productName: String(msg.productName || APP_ID),
    version: msg.version || null,
    discoveryPort: Number(msg.discoveryPort) || getDiscoveryPort(),
    networkFingerprint: msg.networkFingerprint || null,
    requestId: msg.requestId || null,
    ts: Number(msg.ts) || Date.now()
  };
}

function candidateUrlsFromAnnounce(announce, localNetInfo) {
  if (!announce) return [];
  const rankedIps = rankRemoteAddresses(announce.addresses || [], localNetInfo || getNetworkInterfacesInfo());
  const urls = [];
  for (const ip of rankedIps) {
    urls.push(`http://${ip}:${announce.httpPort}`);
  }
  return [...new Set(urls)];
}

/**
 * Validate a candidate base URL via /api/health (required before trust).
 */
function validateQmsHealth(baseUrl, { timeoutMs = 4000 } = {}) {
  const clean = String(baseUrl || '').replace(/\/$/, '');
  if (!clean) {
    return Promise.resolve({ ok: false, error: 'empty_url' });
  }
  let parsed;
  try {
    parsed = new URL(clean);
  } catch (_) {
    return Promise.resolve({ ok: false, error: 'invalid_url' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return Promise.resolve({ ok: false, error: 'unsupported_protocol' });
  }

  const healthUrl = `${clean}/api/health`;
  const lib = parsed.protocol === 'https:' ? https : http;

  return new Promise((resolve) => {
    const req = lib.get(healthUrl, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          const isQms = Boolean(
            data.app === 'hospital-qms' ||
            data.service === 'HitzQMS' ||
            data.service === 'Hospital Queue Management System' ||
            data.productName === 'HitzQMS' ||
            data.databaseProvider === 'local_postgresql'
          );
          if (!isQms) {
            return resolve({ ok: false, error: 'not_hitzqms', statusCode: res.statusCode, data });
          }
          const dbConnected = Boolean(
            data.database === 'Connected' ||
            data.database === 'connected' ||
            data.databaseStatus === 'CONNECTED' ||
            (data.db && data.db.connected)
          );
          resolve({
            ok: true,
            statusCode: res.statusCode,
            dbConnected,
            data,
            baseUrl: clean,
            serverIP: data.serverIP || data.host || parsed.hostname,
            httpPort: Number(data.port) || Number(parsed.port) || null,
            version: data.version || null,
            branchKey: data.branchKey || null,
            instanceId: data.instanceId || null,
            hostname: data.hostname || null
          });
        } catch (e) {
          resolve({ ok: false, error: 'invalid_health_json', statusCode: res.statusCode });
        }
      });
    });
    req.on('error', (err) => resolve({ ok: false, error: err.message || 'network_error' }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'timeout' });
    });
  });
}

/**
 * Main Server advertiser — listen for discover requests + periodic announce.
 */
function createDiscoveryAdvertiser(options = {}) {
  const discoveryPort = options.discoveryPort || getDiscoveryPort();
  const announceIntervalMs = options.announceIntervalMs || DEFAULT_ANNOUNCE_INTERVAL_MS;
  let httpPort = Number(options.httpPort) || null;
  let socket = null;
  let timer = null;
  let stopped = false;
  let lastFingerprint = '';
  const instanceId = options.instanceId || makeInstanceId();
  const getHttpPort = typeof options.getHttpPort === 'function'
    ? options.getHttpPort
    : () => httpPort;
  const log = typeof options.log === 'function' ? options.log : () => {};

  function currentPayload(requestId) {
    const port = Number(getHttpPort());
    if (!Number.isFinite(port) || port < 1) return null;
    return buildAnnouncePayload({
      httpPort: port,
      requestId: requestId || null,
      instanceId,
      branchKey: options.branchKey || resolveBranchKey(),
      productName: options.productName || 'HitzQMS',
      version: options.version || null,
      discoveryPort
    });
  }

  function sendBuffer(buf, port, address) {
    if (!socket || stopped) return;
    try {
      socket.send(buf, 0, buf.length, port, address);
    } catch (err) {
      log(`discovery send failed: ${err.message}`);
    }
  }

  function collectBroadcastTargets(netInfo) {
    const targets = new Set(['255.255.255.255']);
    for (const iface of (netInfo && netInfo.interfaces) || []) {
      if (!iface.address || !iface.netmask) continue;
      if (iface.suitableForLan === false || iface.isVirtualOrVpn) continue;
      const bcast = iface.broadcast || ipv4Broadcast(iface.address, iface.netmask);
      if (bcast) targets.add(bcast);
    }
    return targets;
  }

  function broadcastAnnounce(requestId) {
    const netInfo = getNetworkInterfacesInfo();
    const payload = currentPayload(requestId);
    if (!payload) return;
    const buf = Buffer.from(JSON.stringify(payload), 'utf8');
    if (buf.length > MAX_PAYLOAD_BYTES) return;

    // Per-interface subnet broadcast + limited broadcast (Ethernet and Wi-Fi).
    const targets = collectBroadcastTargets(netInfo);
    for (const target of targets) {
      sendBuffer(buf, discoveryPort, target);
    }
  }

  function refreshIfNetworkChanged(forceLog) {
    const netInfo = getNetworkInterfacesInfo();
    const fp = netInfo.fingerprint || '';
    if (fp && fp !== lastFingerprint) {
      const prev = lastFingerprint;
      lastFingerprint = fp;
      if (prev || forceLog) {
        const eth = (netInfo.ethernet || []).map((i) => i.address).join(',') || 'none';
        const wifi = (netInfo.wifi || []).map((i) => i.address).join(',') || 'none';
        log(`network change detected — refreshing discovery ads (ethernet=[${eth}] wifi=[${wifi}] httpPort=${getHttpPort()})`);
      }
      broadcastAnnounce(null);
      return true;
    }
    return false;
  }

  function start() {
    if (socket) return { success: true, alreadyRunning: true, discoveryPort };
    stopped = false;
    socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    socket.on('error', (err) => {
      log(`discovery advertiser error: ${err.message}`);
    });

    socket.on('message', (msg, rinfo) => {
      const parsed = safeJsonParse(msg);
      if (!isValidDiscoveryMessage(parsed) || parsed.type !== 'discover') return;
      // Refresh payload against live interfaces before replying (DHCP / Wi-Fi roam).
      refreshIfNetworkChanged(false);
      const payload = currentPayload(parsed.requestId || null);
      if (!payload) return;
      const buf = Buffer.from(JSON.stringify(payload), 'utf8');
      sendBuffer(buf, rinfo.port, rinfo.address);
      broadcastAnnounce(parsed.requestId || null);
    });

    socket.bind(discoveryPort, () => {
      try { socket.setBroadcast(true); } catch (_) {}
      const bootNet = getNetworkInterfacesInfo();
      lastFingerprint = bootNet.fingerprint || '';
      const eth = (bootNet.ethernet || []).map((i) => i.address).join(',') || 'none';
      const wifi = (bootNet.wifi || []).map((i) => i.address).join(',') || 'none';
      log(`HitzQMS LAN discovery advertiser listening on UDP ${discoveryPort} (ethernet=[${eth}] wifi=[${wifi}])`);
      broadcastAnnounce(null);
      timer = setInterval(() => {
        if (stopped) return;
        if (!refreshIfNetworkChanged(false)) {
          broadcastAnnounce(null);
        }
      }, announceIntervalMs);
      if (timer.unref) timer.unref();
    });

    return { success: true, discoveryPort, instanceId };
  }

  function setHttpPort(port) {
    httpPort = Number(port) || httpPort;
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (socket) {
      try { socket.close(); } catch (_) {}
      socket = null;
    }
  }

  return {
    start,
    stop,
    setHttpPort,
    broadcastAnnounce,
    refreshIfNetworkChanged,
    getDiscoveryPort: () => discoveryPort,
    getInstanceId: () => instanceId
  };
}

/**
 * Client-side discover: broadcast request, collect announce replies, validate via health.
 */
function discoverQmsServers(options = {}) {
  const discoveryPort = options.discoveryPort || getDiscoveryPort();
  const timeoutMs = options.timeoutMs || DEFAULT_DISCOVER_TIMEOUT_MS;
  const validate = options.validate !== false;
  const allowLoopback = Boolean(options.allowLoopback);
  const preferredBranchKey = options.preferredBranchKey || null;
  const requestId = makeRequestId();

  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const announcesByInstance = new Map();
    let finished = false;

    const finish = async () => {
      if (finished) return;
      finished = true;
      try { socket.close(); } catch (_) {}

      const raw = [...announcesByInstance.values()];
      const localNet = getNetworkInterfacesInfo();
      if (!validate) {
        return resolve({
          success: true,
          requestId,
          discoveryPort,
          clientInterfaces: {
            ethernet: (localNet.ethernet || []).map((i) => i.address),
            wifi: (localNet.wifi || []).map((i) => i.address),
            primaryIp: localNet.primaryIp
          },
          servers: raw.map((a) => ({
            ...a,
            urls: candidateUrlsFromAnnounce(a, localNet),
            validated: false
          })),
          guidance: localNet.guidance || [],
          message: raw.length
            ? `Found ${raw.length} announcement(s)`
            : 'No servers discovered on LAN (UDP may be blocked, isolated Wi-Fi, or different VLAN). Enter IP/hostname manually if HTTP is routed.'
        });
      }

      const validated = [];
      for (const announce of raw) {
        // Prefer same-subnet Ethernet/Wi-Fi addresses; skip unreachable interface IPs.
        const urls = candidateUrlsFromAnnounce(announce, localNet);
        let chosen = null;
        const unreachable = [];
        for (const url of urls) {
          const host = new URL(url).hostname;
          if (!allowLoopback && isLoopbackHost(host)) continue;
          const health = await validateQmsHealth(url, { timeoutMs: 3500 });
          if (!health.ok) {
            unreachable.push({ url, error: health.error || 'unreachable' });
            continue;
          }
          chosen = {
            ...announce,
            baseUrl: health.baseUrl,
            urls,
            validated: true,
            dbConnected: health.dbConnected,
            healthVersion: health.version,
            healthBranchKey: health.branchKey || announce.branchKey,
            healthInstanceId: health.instanceId || announce.instanceId,
            advertisedPort: announce.httpPort,
            confirmedPort: health.httpPort || announce.httpPort,
            serverIP: health.serverIP || host,
            selectedBecause: 'validated_reachable',
            unreachableCandidates: unreachable
          };
          if (preferredBranchKey && chosen.healthBranchKey && chosen.healthBranchKey !== preferredBranchKey) {
            chosen.branchMismatch = true;
          }
          break;
        }
        if (chosen) validated.push(chosen);
      }

      // Deduplicate by instanceId / baseUrl
      const dedup = [];
      const seen = new Set();
      for (const s of validated) {
        const key = s.healthInstanceId || s.instanceId || s.baseUrl;
        if (seen.has(key)) continue;
        seen.add(key);
        dedup.push(s);
      }

      resolve({
        success: true,
        requestId,
        discoveryPort,
        clientInterfaces: {
          ethernet: (localNet.ethernet || []).map((i) => i.address),
          wifi: (localNet.wifi || []).map((i) => i.address),
          primaryIp: localNet.primaryIp
        },
        guidance: localNet.guidance || [],
        servers: dedup,
        message: dedup.length
          ? `Discovered ${dedup.length} validated HitzQMS server(s)`
          : 'No validated HitzQMS servers found on this LAN. Check Wi-Fi/Ethernet, firewall UDP discovery, AP isolation/VLAN, or enter the server address manually.'
      });
    };

    socket.on('error', () => {
      finish();
    });

    socket.on('message', (msg) => {
      const parsed = safeJsonParse(msg);
      const announce = parseAnnounce(parsed, { allowLoopback });
      if (!announce) return;
      if (announce.requestId && announce.requestId !== requestId) {
        // Accept unsolicited announces too (periodic server ads)
      }
      const key = announce.instanceId || `${announce.primaryAddress}:${announce.httpPort}`;
      announcesByInstance.set(key, announce);
    });

    socket.bind(() => {
      try { socket.setBroadcast(true); } catch (_) {}
      const req = buildDiscoverRequest({ requestId });
      const buf = Buffer.from(JSON.stringify(req), 'utf8');

      const netInfo = getNetworkInterfacesInfo();
      const targets = new Set(['255.255.255.255']);
      for (const iface of netInfo.interfaces || []) {
        if (iface.suitableForLan === false || iface.isVirtualOrVpn) continue;
        const bcast = iface.broadcast || ipv4Broadcast(iface.address, iface.netmask);
        if (bcast) targets.add(bcast);
      }
      for (const target of targets) {
        try {
          socket.send(buf, 0, buf.length, discoveryPort, target);
        } catch (_) {}
      }

      setTimeout(() => finish(), timeoutMs);
    });
  });
}

module.exports = {
  PROTOCOL_VERSION,
  APP_ID,
  MAGIC,
  DEFAULT_DISCOVERY_PORT,
  getDiscoveryPort,
  isLoopbackHost,
  makeRequestId,
  makeInstanceId,
  resolveBranchKey,
  buildDiscoverRequest,
  buildAnnouncePayload,
  parseAnnounce,
  isValidDiscoveryMessage,
  candidateUrlsFromAnnounce,
  validateQmsHealth,
  createDiscoveryAdvertiser,
  discoverQmsServers,
  ipv4Broadcast
};
