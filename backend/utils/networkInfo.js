'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const { getQmsDataDir } = require('../config/qmsRuntimePaths');

/**
 * Evaluates and scores all IPv4 network interfaces on the host machine.
 *
 * Supports wired Ethernet and Wi-Fi equally for hospital LAN deployment.
 * Does NOT assume Windows' first-returned adapter is correct.
 *
 * Filters:
 *  - loopback (127.0.0.1 / internal)
 *  - link-local APIPA (169.254.x.x)
 *  - unsuitable virtual/tunnel/VPN adapters (heavily penalized / excluded from ads)
 *
 * @returns {{
 *   success: boolean,
 *   hostname: string,
 *   interfaces: Array<object>,
 *   ethernet: Array<object>,
 *   wifi: Array<object>,
 *   primaryIp: string,
 *   fingerprint: string,
 *   guidance: string[]
 * }}
 */
const VIRTUAL_OR_VPN_KEYWORDS = [
  'vethernet', 'virtual', 'vmware', 'vbox', 'wsl', 'tailscale',
  'zerotier', 'tap', 'tun', 'vpn', 'loopback', 'hyper-v', 'npcap',
  'bluetooth', 'pseudo', 'teredo', 'isatap', 'dummy', 'docker',
  'hamachi', 'radmin', 'openvpn', 'wireguard', 'nordlynx'
];

function classifyMedia(adapterName) {
  const lower = String(adapterName || '').toLowerCase();
  if (
    lower.includes('wi-fi') ||
    lower.includes('wifi') ||
    lower.includes('wireless') ||
    lower.includes('wlan') ||
    lower.includes('802.11')
  ) {
    return 'wifi';
  }
  if (
    lower.includes('ethernet') ||
    lower.includes('local area connection') ||
    lower.includes('lan') ||
    /^eth\d/i.test(adapterName || '')
  ) {
    return 'ethernet';
  }
  return 'other';
}

function isVirtualOrVpnName(adapterName) {
  const lower = String(adapterName || '').toLowerCase();
  return VIRTUAL_OR_VPN_KEYWORDS.some((kw) => lower.includes(kw)) || String(adapterName || '').includes('*');
}

function ipv4ToInt(ip) {
  const parts = String(ip || '').split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function ipv4Broadcast(ip, netmask) {
  try {
    const ipParts = String(ip).split('.').map(Number);
    const maskParts = String(netmask).split('.').map(Number);
    if (ipParts.length !== 4 || maskParts.length !== 4) return null;
    if (ipParts.some((n) => !Number.isFinite(n)) || maskParts.some((n) => !Number.isFinite(n))) return null;
    const bcast = ipParts.map((octet, i) => (octet & maskParts[i]) | (255 ^ maskParts[i]));
    return bcast.join('.');
  } catch (_) {
    return null;
  }
}

function ipv4Network(ip, netmask) {
  const a = ipv4ToInt(ip);
  const m = ipv4ToInt(netmask);
  if (a === null || m === null) return null;
  return (a & m) >>> 0;
}

function sameIpv4Subnet(ipA, maskA, ipB, maskB) {
  const netA = ipv4Network(ipA, maskA);
  const netB = ipv4Network(ipB, maskB || maskA);
  if (netA === null || netB === null) return false;
  // Prefer exact network match using the tighter (or provided) masks.
  const maskIntA = ipv4ToInt(maskA);
  const maskIntB = ipv4ToInt(maskB || maskA);
  if (maskIntA === null || maskIntB === null) return false;
  const common = (maskIntA & maskIntB) >>> 0;
  return ((ipv4ToInt(ipA) & common) >>> 0) === ((ipv4ToInt(ipB) & common) >>> 0);
}

function prefixLengthFromNetmask(netmask) {
  const n = ipv4ToInt(netmask);
  if (n === null) return null;
  let bits = 0;
  let v = n;
  for (let i = 0; i < 32; i += 1) {
    if (v & 0x80000000) bits += 1;
    else break;
    v = (v << 1) >>> 0;
  }
  return bits;
}

function buildGuidance(interfaces) {
  const tips = [];
  const eth = interfaces.filter((i) => i.media === 'ethernet' && i.suitableForLan);
  const wifi = interfaces.filter((i) => i.media === 'wifi' && i.suitableForLan);
  if (!interfaces.some((i) => i.suitableForLan)) {
    tips.push('No suitable Ethernet/Wi-Fi IPv4 address detected. Check cable/Wi-Fi association and DHCP/static IP.');
  }
  if (eth.length && wifi.length) {
    tips.push('Both Ethernet and Wi-Fi are active. Clients may reach different server IPs depending on their path — prefer validating the address on the client network.');
  }
  if (wifi.length && !eth.length) {
    tips.push('Server is Wi-Fi only. Guest Wi-Fi / AP client isolation can block peer discovery and sometimes TCP between clients.');
  }
  if (eth.length && !wifi.length) {
    tips.push('Server is Ethernet only. Wi-Fi clients on a separate VLAN/subnet need routing + firewall allow rules; UDP discovery will not cross that boundary.');
  }
  tips.push('UDP discovery (41234) works only on the same broadcast domain. Manual IP/hostname + HTTP port always remains supported when TCP is routed.');
  return tips;
}

function getNetworkInterfacesInfo() {
  try {
    const interfaces = os.networkInterfaces();
    const plausible = [];

    for (const [name, addrs] of Object.entries(interfaces)) {
      if (!addrs) continue;
      const media = classifyMedia(name);
      const isVirtualOrVpn = isVirtualOrVpnName(name);

      for (const iface of addrs) {
        // Node may report family as string 'IPv4' or number 4 depending on version.
        const family = iface.family;
        const isV4 = family === 'IPv4' || family === 4;
        if (!isV4 || iface.internal) continue;
        const ip = iface.address;
        if (!ip || ip.startsWith('169.254.') || ip === '127.0.0.1') continue;

        let score = 0;
        if (media === 'wifi') score += 80;
        else if (media === 'ethernet') score += 90;
        else score += 20;

        if (ip.startsWith('192.168.')) score += 50;
        else if (ip.startsWith('10.')) score += 45;
        else if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(ip)) score += 40;
        else score -= 20; // public/unexpected ranges less preferred for hospital LAN ads

        if (isVirtualOrVpn) score -= 100;

        const suitableForLan = !isVirtualOrVpn && score > 0;
        const broadcast = ipv4Broadcast(ip, iface.netmask);
        const prefixLength = prefixLengthFromNetmask(iface.netmask);

        plausible.push({
          name,
          address: ip,
          netmask: iface.netmask,
          broadcast,
          prefixLength,
          cidr: prefixLength != null ? `${ip}/${prefixLength}` : `${ip}`,
          media,
          isEthernet: media === 'ethernet',
          isWifi: media === 'wifi',
          isVirtualOrVpn,
          suitableForLan,
          score
        });
      }
    }

    // Prefer physical Ethernet slightly, but never ignore a sole Wi-Fi path.
    // Sort by score only — do not use Windows enumeration order.
    plausible.sort((a, b) => b.score - a.score || String(a.address).localeCompare(String(b.address)));

    const suitable = plausible.filter((i) => i.suitableForLan);
    const hostname = os.hostname() || 'SERVER-PC';
    const primaryIp = suitable.length > 0
      ? suitable[0].address
      : (plausible.length > 0 ? plausible[0].address : '127.0.0.1');

    const fingerprint = suitable
      .map((i) => `${i.media}:${i.address}/${i.netmask || ''}`)
      .sort()
      .join('|');

    return {
      success: true,
      hostname,
      interfaces: plausible,
      ethernet: suitable.filter((i) => i.media === 'ethernet'),
      wifi: suitable.filter((i) => i.media === 'wifi'),
      primaryIp,
      fingerprint,
      guidance: buildGuidance(plausible)
    };
  } catch (err) {
    return {
      success: false,
      hostname: os.hostname() || 'SERVER-PC',
      interfaces: [],
      ethernet: [],
      wifi: [],
      primaryIp: '127.0.0.1',
      fingerprint: '',
      guidance: ['Network interface enumeration failed.'],
      error: err.message
    };
  }
}

/**
 * Dynamically resolves the server IP address without hardcoding or reusing stale configuration.
 *
 * Priority:
 * 1. process.env.SERVER_IP (if non-empty and non-loopback)
 * 2. Incoming request Host header (if the client reached this server via a valid LAN address)
 * 3. Machine-wide qms-runtime.json only if serverHost matches an ACTUALLY ACTIVE interface
 * 4. Highest-scored suitable physical LAN interface (Ethernet or Wi-Fi)
 * 5. Fallback: 127.0.0.1
 */
function getServerIP(req) {
  if (process.env.SERVER_IP && process.env.SERVER_IP !== 'localhost' && process.env.SERVER_IP !== '127.0.0.1') {
    return process.env.SERVER_IP;
  }

  const netInfo = getNetworkInterfacesInfo();
  const activeIps = (netInfo.interfaces || []).map((i) => i.address);
  const primaryPhysicalIp = netInfo.primaryIp || '127.0.0.1';

  if (req && req.headers && req.headers.host) {
    const hostPart = req.headers.host.split(':')[0];
    if (hostPart && hostPart !== 'localhost' && hostPart !== '127.0.0.1') {
      if (activeIps.includes(hostPart) || hostPart === primaryPhysicalIp) {
        return hostPart;
      }
      if (!hostPart.startsWith('127.') && !hostPart.startsWith('169.254.')) {
        return hostPart;
      }
    }
  }

  try {
    const rtPath = path.join(getQmsDataDir(), 'qms-runtime.json');
    if (rtPath && fs.existsSync(rtPath)) {
      const rtObj = JSON.parse(fs.readFileSync(rtPath, 'utf8'));
      if (rtObj && rtObj.serverHost && rtObj.serverHost !== '127.0.0.1' && rtObj.serverHost !== 'localhost') {
        if (activeIps.includes(rtObj.serverHost)) {
          return rtObj.serverHost;
        }
      }
    }
  } catch (_) {}

  return primaryPhysicalIp;
}

function getPrimaryServerIp(req) {
  return getServerIP(req);
}

/**
 * Rank remote candidate IPs for a client: same-subnet Ethernet/Wi-Fi first, then others.
 */
function rankRemoteAddresses(candidateIps, localNetInfo) {
  const locals = ((localNetInfo && localNetInfo.interfaces) || []).filter((i) => i.suitableForLan !== false);
  const scored = (candidateIps || []).map((ip) => {
    let score = 0;
    for (const local of locals) {
      if (sameIpv4Subnet(local.address, local.netmask, ip, local.netmask)) {
        score += 100;
        if (local.media === 'ethernet') score += 5;
        if (local.media === 'wifi') score += 5;
      }
    }
    return { ip, score };
  });
  scored.sort((a, b) => b.score - a.score || String(a.ip).localeCompare(String(b.ip)));
  return scored.map((s) => s.ip);
}

module.exports = {
  getNetworkInterfacesInfo,
  getServerIP,
  getPrimaryServerIp,
  classifyMedia,
  isVirtualOrVpnName,
  ipv4Broadcast,
  ipv4Network,
  sameIpv4Subnet,
  rankRemoteAddresses,
  VIRTUAL_OR_VPN_KEYWORDS
};
