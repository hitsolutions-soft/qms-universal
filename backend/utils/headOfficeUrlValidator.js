'use strict';

/**
 * ============================================================================
 * Head Office Destination URL, SSRF & TLS Transport Validator
 * ============================================================================
 *
 * Enforces Stage A1 M2.4-D transport and destination security:
 * - HTTPS-only in production (QMS_ALLOW_HTTP_HEAD_OFFICE / http:// / loopback
 *   are unconditionally prohibited in production or packaged runtime).
 * - Rejects embedded URL userinfo (user:pass@), fragments (#...), empty/single-label
 *   hosts, internal domain suffixes (.local, .internal, .arpa), and non-443 ports
 *   outside explicit non-production tests.
 * - Full IPv4 & IPv6 SSRF BlockList including IPv4-mapped IPv6 (::ffff:0:0/96),
 *   IPv4-compatible, NAT64, 6to4, Teredo, ULA (fc00::/7), link-local (fe80::/10),
 *   loopback, unspecified, CGNAT, multicast, reserved, and cloud metadata IPs.
 * - Connection-time DNS validation hook (`createPinnedLookup`) defeating DNS
 *   rebinding / TOCTOU and mixed multi-record DNS responses while preserving
 *   TLS SNI & hostname certificate verification (`rejectUnauthorized: true`).
 * - Rejects all 3xx HTTP redirects without forwarding credentials.
 * - Redacts sensitive tokens, JWTs, credentials, and URL queries in errors.
 * ============================================================================
 */

const net = require('net');
const dns = require('dns');
const https = require('https');
const http = require('http');
const { URL } = require('url');
const { isLahoreProduct, isLahoreDev, isPeshawarDev } = require('../config/qmsRuntimePaths');

const FORBIDDEN_PESHAWAR_PROJECT_REFS = ['gyfhbulsjpzbretqykjy'];

/**
 * Exact allowlist of trusted Head Office Supabase project references.
 * Arbitrary *.supabase.co / *.supabase.in hosts are strictly rejected.
 */
const DEFAULT_TRUSTED_SUPABASE_PROJECT_REFS = Object.freeze([
  'unygusdidjexyehptagy',
  'cqihgaxxpyrhuxbdldhw'
]);
const SUPABASE_PROJECT_REF_REGEX = /^[a-z0-9]{20}$/;

function getTrustedSupabaseProjectRefs(env = process.env) {
  const allowed = new Set(DEFAULT_TRUSTED_SUPABASE_PROJECT_REFS);
  const extraRaw = env.QMS_TRUSTED_SUPABASE_PROJECT_REFS || env.HEAD_OFFICE_SUPABASE_PROJECT_REFS || '';
  if (typeof extraRaw === 'string' && extraRaw.trim()) {
    for (const part of extraRaw.split(',')) {
      const ref = part.trim().toLowerCase();
      if (ref && SUPABASE_PROJECT_REF_REGEX.test(ref) && !FORBIDDEN_PESHAWAR_PROJECT_REFS.includes(ref)) {
        allowed.add(ref);
      }
    }
  }
  for (const forbidden of FORBIDDEN_PESHAWAR_PROJECT_REFS) {
    allowed.delete(forbidden);
  }
  return allowed;
}

const FORBIDDEN_HOST_SUFFIXES = [
  '.local',
  '.internal',
  '.localhost',
  '.arpa',
  '.localdomain',
  '.home.arpa',
  '.lan',
  '.intranet'
];

const FORBIDDEN_EXACT_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  '169.254.169.254',
  'fd00:ec2::254'
]);

/**
 * Separate IPv4 and IPv6 BlockLists so Node's BlockList never cross-matches IPv4
 * addresses against IPv6 transition prefixes (e.g., ::ffff:0:0/96) during raw IPv4 checks.
 */
function buildBlockedIpRanges() {
  const v4 = new net.BlockList();
  const v6 = new net.BlockList();

  // IPv4 blocked CIDRs
  v4.addSubnet('0.0.0.0', 8, 'ipv4');          // Unspecified ("this" network)
  v4.addSubnet('10.0.0.0', 8, 'ipv4');         // RFC1918 Private
  v4.addSubnet('100.64.0.0', 10, 'ipv4');      // CGNAT RFC6598
  v4.addSubnet('127.0.0.0', 8, 'ipv4');        // Loopback
  v4.addSubnet('169.254.0.0', 16, 'ipv4');     // Link-local & Cloud IMDS (169.254.169.254)
  v4.addSubnet('172.16.0.0', 12, 'ipv4');      // RFC1918 Private
  v4.addSubnet('192.0.0.0', 24, 'ipv4');       // IETF Protocol Assignments
  v4.addSubnet('192.0.2.0', 24, 'ipv4');       // TEST-NET-1
  v4.addSubnet('192.88.99.0', 24, 'ipv4');     // 6to4 Relay Anycast (deprecated)
  v4.addSubnet('192.168.0.0', 16, 'ipv4');     // RFC1918 Private
  v4.addSubnet('198.18.0.0', 15, 'ipv4');      // Benchmarking
  v4.addSubnet('198.51.100.0', 24, 'ipv4');    // TEST-NET-2
  v4.addSubnet('203.0.113.0', 24, 'ipv4');     // TEST-NET-3
  v4.addSubnet('224.0.0.0', 4, 'ipv4');        // Multicast
  v4.addSubnet('240.0.0.0', 4, 'ipv4');        // Reserved / Future use & Broadcast

  // IPv6 blocked CIDRs (IPv4-mapped ::ffff:0:0/96 is unwrapped and checked explicitly in isBlockedIpAddress)
  v6.addSubnet('::', 128, 'ipv6');             // Unspecified
  v6.addSubnet('::1', 128, 'ipv6');            // Loopback
  v6.addSubnet('64:ff9b::', 96, 'ipv6');       // NAT64 Well-Known Prefix
  v6.addSubnet('64:ff9b:1::', 48, 'ipv6');     // NAT64 Local-Use Prefix
  v6.addSubnet('100::', 64, 'ipv6');           // Discard-Only Prefix
  v6.addSubnet('2001::', 32, 'ipv6');          // Teredo (tunneled IPv4)
  v6.addSubnet('2001:2::', 48, 'ipv6');        // Benchmarking
  v6.addSubnet('2001:db8::', 32, 'ipv6');      // Documentation
  v6.addSubnet('2002::', 16, 'ipv6');          // 6to4 (tunneled IPv4)
  v6.addSubnet('fc00::', 7, 'ipv6');           // Unique Local Addresses (incl. fd00:ec2::254 IMDS)
  v6.addSubnet('fe80::', 10, 'ipv6');          // Link-Local
  v6.addSubnet('fec0::', 10, 'ipv6');          // Site-Local (deprecated)
  v6.addSubnet('ff00::', 8, 'ipv6');           // Multicast

  return { v4, v6 };
}

const { v4: BLOCKED_IPV4_LIST, v6: BLOCKED_IPV6_LIST } = buildBlockedIpRanges();

/**
 * Determine whether transport validation operates in production mode.
 * Packaged builds and non-dev/non-test runtimes always default to strict production.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @param {Object} [options={}]
 * @returns {boolean}
 */
function isProductionTransportMode(env = process.env, options = {}) {
  if (options && options.forceProduction === true) return true;
  const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
  if (nodeEnv === 'production') return true;
  if (nodeEnv === 'test') {
    if (Boolean(process.pkg) || String(env.QMS_PACKAGED || '') === '1') {
      return !isLahoreDev(env) && !isPeshawarDev(env);
    }
    return false;
  }
  const isDev = isLahoreDev(env) || isPeshawarDev(env);
  if (!isDev && nodeEnv !== 'development') {
    return true;
  }
  if (!isDev && (Boolean(process.pkg) || String(env.QMS_PACKAGED || '') === '1')) {
    return true;
  }
  return false;
}

/**
 * Determine whether non-production test HTTP loopback is explicitly allowed.
 * Production ALWAYS returns false regardless of QMS_ALLOW_HTTP_HEAD_OFFICE.
 *
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @param {Object} [options={}]
 * @returns {boolean}
 */
function isTestHttpLoopbackAllowed(env = process.env, options = {}) {
  if (isProductionTransportMode(env, options)) return false;
  const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
  if (nodeEnv !== 'test') return false;
  return String(env.QMS_ALLOW_HTTP_HEAD_OFFICE || '') === '1' || options.allowTestLoopback === true;
}

/**
 * Strip surrounding IPv6 brackets and detect zone identifiers.
 */
function normalizeRawHost(hostStr) {
  const s = String(hostStr || '').trim().toLowerCase();
  return s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s;
}

/**
 * Parse an IPv6 string (including compressed :: and trailing dotted-quad IPv4)
 * into an 8-element Uint16 array, or return null if invalid.
 */
function parseIpv6ToHextets(rawIp) {
  const clean = normalizeRawHost(rawIp);
  if (!clean || clean.includes('%') || !clean.includes(':')) return null;

  const doubleColonParts = clean.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1 || net.isIPv4(tok) === false) return null;
        const octets = tok.split('.').map(Number);
        out.push(((octets[0] << 8) | octets[1]) >>> 0);
        out.push(((octets[2] << 8) | octets[3]) >>> 0);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const segs = parseSegmentList(doubleColonParts[0]);
    if (!segs || segs.length !== 8) return null;
    return segs;
  }

  const head = parseSegmentList(doubleColonParts[0]);
  const tail = parseSegmentList(doubleColonParts[1]);
  if (!head || !tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...new Array(missing).fill(0), ...tail];
}

/**
 * Format 2 hextets into dotted-quad IPv4.
 */
function hextetsToIpv4(hi, lo) {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Check whether an IP address (IPv4 or IPv6, including IPv4-mapped/compatible/6to4/NAT64)
 * is a blocked non-public destination.
 *
 * @param {string} ipStr
 * @param {Object} [options={}]
 * @param {boolean} [options.allowTestLoopback=false]
 * @returns {{ blocked: boolean, reason?: string, normalizedIp?: string, family?: number }}
 */
function isBlockedIpAddress(ipStr, options = {}) {
  const allowLoopback = Boolean(options && options.allowTestLoopback === true);
  const raw = normalizeRawHost(ipStr);
  if (!raw) {
    return { blocked: true, reason: 'Empty IP address' };
  }
  if (raw.includes('%')) {
    return { blocked: true, reason: 'IPv6 zone index is forbidden' };
  }

  const family = net.isIP(raw);
  if (family === 4) {
    if (allowLoopback && raw === '127.0.0.1') {
      return { blocked: false, normalizedIp: '127.0.0.1', family: 4 };
    }
    if (BLOCKED_IPV4_LIST.check(raw, 'ipv4')) {
      return { blocked: true, reason: `Blocked IPv4 destination range (${raw})`, normalizedIp: raw, family: 4 };
    }
    return { blocked: false, normalizedIp: raw, family: 4 };
  }

  if (family === 6) {
    const hextets = parseIpv6ToHextets(raw);
    if (!hextets) {
      return { blocked: true, reason: `Malformed IPv6 address (${raw})` };
    }

    const isLoopbackV6 =
      hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 &&
      hextets[4] === 0 && hextets[5] === 0 && hextets[6] === 0 && hextets[7] === 1;

    // Unwrap IPv4-mapped IPv6 ::ffff:0:0/96
    const isIpv4Mapped =
      hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 &&
      hextets[4] === 0 && hextets[5] === 0xffff;
    if (isIpv4Mapped) {
      const embeddedV4 = hextetsToIpv4(hextets[6], hextets[7]);
      if (allowLoopback && embeddedV4 === '127.0.0.1') {
        return { blocked: false, normalizedIp: raw, family: 6 };
      }
      if (BLOCKED_IPV4_LIST.check(embeddedV4, 'ipv4')) {
        return {
          blocked: true,
          reason: `Blocked IPv4-mapped IPv6 destination (${raw} -> ${embeddedV4})`,
          normalizedIp: raw,
          family: 6
        };
      }
      // All ::ffff:0:0/96 transitions are disallowed in strict SSRF defense outside test loopback
      return {
        blocked: true,
        reason: `Blocked IPv4-mapped IPv6 transition range (${raw})`,
        normalizedIp: raw,
        family: 6
      };
    }

    // Reject IPv4-compatible ::/96 (deprecated) except loopback when test loopback allowed
    const isIpv4Compatible =
      hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 &&
      hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0 && !isLoopbackV6;
    if (isIpv4Compatible) {
      return { blocked: true, reason: `Blocked deprecated IPv4-compatible/unspecified IPv6 (${raw})`, normalizedIp: raw, family: 6 };
    }

    if (allowLoopback && isLoopbackV6) {
      return { blocked: false, normalizedIp: '::1', family: 6 };
    }

    if (BLOCKED_IPV6_LIST.check(raw, 'ipv6')) {
      return { blocked: true, reason: `Blocked IPv6 destination range (${raw})`, normalizedIp: raw, family: 6 };
    }

    return { blocked: false, normalizedIp: raw, family: 6 };
  }

  return { blocked: true, reason: `Unrecognized IP address (${raw})` };
}

/**
 * Validate a Head Office URL synchronously (schema, protocol, credentials, host, port, branch isolation).
 *
 * @param {string} urlStr
 * @param {Object} [options={}]
 * @returns {URL}
 */
function validateHeadOfficeUrl(urlStr, options = {}) {
  const env = options.env || process.env;
  if (!urlStr || typeof urlStr !== 'string') {
    const err = new Error('Head Office endpoint URL is required and must be a string.');
    err.code = 'QMS_INVALID_URL';
    throw err;
  }

  const trimmed = urlStr.trim();
  if (!trimmed || /[\s\r\n\0]/.test(trimmed)) {
    const err = new Error('Head Office endpoint URL contains invalid whitespace or control characters.');
    err.code = 'QMS_INVALID_URL';
    throw err;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (parseErr) {
    const err = new Error(`Invalid Head Office endpoint URL format: ${parseErr.message}`);
    err.code = 'QMS_INVALID_URL';
    throw err;
  }

  // Reject embedded URL user-info (user:pass@)
  if (parsed.username || parsed.password) {
    const err = new Error('Embedded URL credentials (user:pass@) are strictly forbidden in Head Office URLs.');
    err.code = 'QMS_INVALID_URL_USERINFO';
    throw err;
  }

  // Reject URL fragments
  if (parsed.hash) {
    const err = new Error('URL fragments (#...) are not permitted in Head Office URLs.');
    err.code = 'QMS_INVALID_URL_FRAGMENT';
    throw err;
  }

  const isProd = isProductionTransportMode(env, options);
  const allowTestLoopback = isTestHttpLoopbackAllowed(env, options);
  const hostLower = normalizeRawHost(parsed.hostname);

  if (!hostLower) {
    const err = new Error('Head Office endpoint URL must contain a valid hostname.');
    err.code = 'QMS_INVALID_URL';
    throw err;
  }

  const isExactLoopbackHost =
    hostLower === 'localhost' ||
    hostLower === '127.0.0.1' ||
    hostLower === '::1';

  // Protocol enforcement: HTTPS only in production; HTTP forbidden unless isolated test loopback
  if (parsed.protocol === 'http:') {
    if (isProd || !allowTestLoopback || !isExactLoopbackHost) {
      const err = new Error(
        'Insecure HTTP protocol is prohibited for Head Office destinations. HTTPS is strictly required.'
      );
      err.code = 'QMS_HTTPS_REQUIRED';
      throw err;
    }
  } else if (parsed.protocol !== 'https:') {
    const err = new Error(`Unsupported URL protocol '${parsed.protocol}'. Only HTTPS is permitted.`);
    err.code = 'QMS_INVALID_PROTOCOL';
    throw err;
  }

  // Port enforcement: standard port 443 for HTTPS in production/non-loopback
  if (parsed.port) {
    if (parsed.protocol === 'https:' && parsed.port !== '443') {
      if (!(allowTestLoopback && isExactLoopbackHost)) {
        const err = new Error('Unexpected port for Head Office HTTPS destination. Only standard HTTPS port 443 is permitted.');
        err.code = 'QMS_UNEXPECTED_PORT';
        throw err;
      }
    }
  }

  // Hostname & IP-literal SSRF checks
  if (hostLower.includes('%')) {
    const err = new Error('Zone identifiers in Head Office URL hostnames are strictly forbidden.');
    err.code = 'QMS_SSRF_BLOCKED_HOST';
    throw err;
  }

  const ipFamily = net.isIP(hostLower);
  if (ipFamily !== 0) {
    const ipCheck = isBlockedIpAddress(hostLower, {
      allowTestLoopback: allowTestLoopback && isExactLoopbackHost
    });
    if (ipCheck.blocked || isProd || !allowTestLoopback) {
      const err = new Error(`IP-literal destination '${hostLower}' is forbidden for Head Office endpoints.`);
      err.code = 'QMS_SSRF_BLOCKED_IP_LITERAL';
      throw err;
    }
  } else {
    const isBlockedExact = FORBIDDEN_EXACT_HOSTS.has(hostLower);
    const isBlockedSuffix = FORBIDDEN_HOST_SUFFIXES.some((suf) => hostLower.endsWith(suf) || hostLower === suf.slice(1));
    const hasTrailingDot = hostLower.endsWith('.');
    const noPublicDot = !hostLower.includes('.');

    if (isExactLoopbackHost) {
      if (isProd || !allowTestLoopback) {
        const err = new Error(`Loopback hostname '${hostLower}' is forbidden in production/non-test environments.`);
        err.code = 'QMS_SSRF_BLOCKED_HOST';
        throw err;
      }
    } else if (isBlockedExact || isBlockedSuffix || hasTrailingDot || noPublicDot) {
      const err = new Error(`Restricted internal or invalid hostname '${hostLower}' is forbidden.`);
      err.code = 'QMS_SSRF_BLOCKED_HOST';
      throw err;
    }
  }

  // Preserve IBCC Lahore isolation against known Peshawar Supabase project refs
  if (isLahoreProduct(env) || isLahoreDev(env)) {
    const lowerUrl = parsed.toString().toLowerCase();
    for (const ref of FORBIDDEN_PESHAWAR_PROJECT_REFS) {
      if (hostLower.includes(ref) || lowerUrl.includes(ref)) {
        const err = new Error('Refusing known Peshawar Supabase project reference in IBCC Lahore runtime.');
        err.code = 'QMS_LAHORE_FORBIDDEN_PESHAWAR_SUPABASE';
        throw err;
      }
    }
  }

  // Enforce exact trusted Supabase project-reference allowlisting (reject arbitrary Supabase hosts)
  // Universal discovery exception: when an endpoint was discovered via a verified HTTPS Head Office Portal
  // (`allowDiscoveredSupabaseHost: true`), any valid single-level 20-char project ref on supabase.co is permitted
  // (still rejecting multi-level subdomain spoofing and forbidden cross-branch refs).
  if (
    hostLower === 'supabase.co' ||
    hostLower.endsWith('.supabase.co') ||
    hostLower === 'supabase.in' ||
    hostLower.endsWith('.supabase.in')
  ) {
    const subMatch = hostLower.match(/^([a-z0-9-]+)\.supabase\.co$/);
    const projectRef = subMatch ? subMatch[1] : null;
    const isValidSingleLevelRef = Boolean(projectRef && SUPABASE_PROJECT_REF_REGEX.test(projectRef));
    const allowDiscovered = Boolean(options && options.allowDiscoveredSupabaseHost === true);
    const trustedRefs = getTrustedSupabaseProjectRefs(env);
    const isForbiddenRef = Boolean(projectRef && FORBIDDEN_PESHAWAR_PROJECT_REFS.includes(projectRef) && (isLahoreProduct(env) || isLahoreDev(env)));
    if (!isValidSingleLevelRef || isForbiddenRef || (!allowDiscovered && !trustedRefs.has(projectRef))) {
      const err = new Error(
        'Untrusted Supabase host rejected. Only allowlisted or portal-discovered Head Office Supabase project references are permitted.'
      );
      err.code = 'QMS_UNTRUSTED_SUPABASE_HOST';
      throw err;
    }
  }

  return parsed;
}

/**
 * Resolve destination hostname via DNS and validate EVERY returned IPv4/IPv6 record.
 * Rejects empty DNS answers or any response containing even one private/loopback/link-local/
 * reserved/multicast/metadata IP.
 *
 * @param {string} hostname
 * @param {Object} [options={}]
 * @returns {Promise<Array<{ address: string, family: number }>>}
 */
function resolveAndValidateHost(hostname, options = {}) {
  const env = options.env || process.env;
  const allowTestLoopback = isTestHttpLoopbackAllowed(env, options);
  const hostLower = normalizeRawHost(hostname);
  const lookupFn = typeof options.lookup === 'function' ? options.lookup : dns.lookup;
  const isExactLoopbackHost = hostLower === 'localhost' || hostLower === '127.0.0.1' || hostLower === '::1';

  return new Promise((resolve, reject) => {
    const ipFamily = net.isIP(hostLower);
    if (ipFamily !== 0) {
      const check = isBlockedIpAddress(hostLower, {
        allowTestLoopback: allowTestLoopback && isExactLoopbackHost
      });
      if (check.blocked) {
        const err = new Error(`SSRF Protection blocked destination IP: ${check.reason}`);
        err.code = 'QMS_SSRF_BLOCKED_IP';
        return reject(err);
      }
      return resolve([{ address: hostLower, family: ipFamily }]);
    }

    try {
      lookupFn(hostLower, { all: true, verbatim: true }, (dnsErr, records) => {
        if (dnsErr) {
          const err = new Error(`DNS resolution failed for '${hostLower}': ${dnsErr.message}`);
          err.code = 'QMS_DNS_RESOLUTION_FAILED';
          return reject(err);
        }

        const list = Array.isArray(records)
          ? records
          : (records && records.address ? [records] : []);

        if (list.length === 0) {
          const err = new Error(`DNS resolution returned zero addresses for '${hostLower}'.`);
          err.code = 'QMS_DNS_EMPTY';
          return reject(err);
        }

        const validated = [];
        for (const rec of list) {
          const addr = rec && rec.address;
          const fam = rec && rec.family ? rec.family : net.isIP(normalizeRawHost(addr));
          const check = isBlockedIpAddress(addr, {
            allowTestLoopback: allowTestLoopback && isExactLoopbackHost
          });
          if (check.blocked) {
            const err = new Error(`SSRF Protection rejected resolved IP for '${hostLower}': ${check.reason}`);
            err.code = 'QMS_SSRF_BLOCKED_IP';
            return reject(err);
          }
          validated.push({ address: check.normalizedIp || addr, family: fam });
        }

        resolve(validated);
      });
    } catch (invokeErr) {
      const err = new Error(`DNS lookup invocation failed: ${invokeErr.message}`);
      err.code = 'QMS_DNS_RESOLUTION_FAILED';
      reject(err);
    }
  });
}

/**
 * Create a Node socket `lookup` hook enforcing connection-time DNS resolution
 * and IP validation on every TCP connect (defeats DNS rebinding / TOCTOU).
 *
 * @param {Object} [options={}]
 * @returns {Function}
 */
function createPinnedLookup(options = {}) {
  return function pinnedLookup(hostname, lookupOpts, callback) {
    let opts = lookupOpts;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }

    resolveAndValidateHost(hostname, options)
      .then((records) => {
        if (opts && opts.all) {
          return cb(null, records);
        }
        const reqFamily = opts && (opts.family === 4 || opts.family === 6) ? opts.family : 0;
        const selected = (reqFamily ? records.find((r) => r.family === reqFamily) : null) || records[0];
        if (!selected) {
          const err = new Error(`No validated IPv${reqFamily || ''} address available for '${hostname}'.`);
          err.code = 'QMS_SSRF_NO_MATCHING_FAMILY';
          return cb(err);
        }
        return cb(null, selected.address, selected.family);
      })
      .catch((err) => {
        cb(err);
      });
  };
}

/**
 * Scrub secrets, installation tokens, bearer tokens, JWTs, URL userinfo,
 * and URL query parameters from error messages before persistence or API output.
 *
 * @param {string} message
 * @returns {string}
 */
function redactSensitiveError(message) {
  if (!message || typeof message !== 'string') return '';
  return message
    .replace(/inst_live_[A-Za-z0-9_-]+/gi, 'inst_live_[REDACTED]')
    .replace(/ACT-[A-F0-9]{8}-[A-F0-9]{8}/gi, 'ACT-[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[REDACTED_JWT]')
    .replace(/(https?:\/\/)([^:@\s/]+:[^@\s/]*@)/gi, '$1[REDACTED]@')
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, '$1?[REDACTED]');
}

/**
 * Mask a Head Office URL for safe diagnostic display.
 *
 * @param {string} urlStr
 * @returns {string}
 */
function redactEndpointForDisplay(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return '';
  try {
    const u = new URL(urlStr.trim());
    const maskedHost = u.hostname.replace(/^([^.]{3})[^.]*/, '$1***');
    const portSuffix = u.port ? `:${u.port}` : '';
    return `${u.protocol}//${maskedHost}${portSuffix}${u.pathname}`;
  } catch (_) {
    return '';
  }
}

/**
 * Execute an HTTPS (or isolated test loopback HTTP) JSON request with:
 * - Synchronous URL validation
 * - Connection-time IPv4/IPv6 + DNS-rebinding `lookup` enforcement
 * - Strict TLS certificate verification (`rejectUnauthorized: true`, `minVersion: 'TLSv1.2'`, preserved SNI)
 * - Immediate rejection of HTTP 3xx redirects (`maxRedirects = 0`)
 * - Bounded timeout and scrubbed errors
 *
 * @param {string} targetUrl
 * @param {Object} [options={}]
 * @returns {Promise<{ statusCode: number, headers: Object, body: any }>}
 */
function requestJsonWithSecurity(targetUrl, options = {}) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = validateHeadOfficeUrl(targetUrl, options);
    } catch (valErr) {
      valErr.message = redactSensitiveError(valErr.message);
      return reject(valErr);
    }

    const isHttps = parsedUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const method = String(options.method || 'POST').toUpperCase();
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15000;
    const headers = { ...(options.headers || {}) };

    let payloadString = null;
    if (options.body !== undefined && options.body !== null) {
      payloadString = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
      if (!headers['Content-Type'] && !headers['content-type']) {
        headers['Content-Type'] = 'application/json';
      }
      headers['Content-Length'] = Buffer.byteLength(payloadString);
    }

    const hostNormalized = normalizeRawHost(parsedUrl.hostname);
    const reqOptions = {
      protocol: parsedUrl.protocol,
      hostname: hostNormalized,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: `${parsedUrl.pathname}${parsedUrl.search || ''}`,
      method,
      headers,
      timeout: timeoutMs,
      lookup: createPinnedLookup(options),
      agent: false // Never pool across DNS changes
    };

    if (isHttps) {
      reqOptions.rejectUnauthorized = true;
      reqOptions.minVersion = 'TLSv1.2';
      if (net.isIP(hostNormalized) === 0) {
        reqOptions.servername = hostNormalized;
      }
      if (options.ca) {
        reqOptions.ca = options.ca;
      }
    }

    let settled = false;
    let responseStarted = false;
    const done = (err, result) => {
      if (settled) return;
      settled = true;
      if (err) {
        err.message = redactSensitiveError(err.message);
        reject(err);
      } else {
        resolve(result);
      }
    };

    const req = transport.request(reqOptions, (res) => {
      responseStarted = true;
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.resume();
        const err = new Error(
          `HTTP redirect rejected for Head Office request (HTTP ${res.statusCode}). Redirects are strictly prohibited.`
        );
        err.code = 'QMS_REDIRECT_BLOCKED';
        err.statusCode = res.statusCode;
        return done(err);
      }

      let rawData = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        rawData += chunk;
      });
      res.on('error', (resErr) => {
        done(resErr);
      });
      res.on('end', () => {
        let body;
        try {
          body = rawData ? JSON.parse(rawData) : {};
        } catch (_) {
          body = { raw: rawData };
        }
        done(null, {
          statusCode: res.statusCode,
          headers: res.headers,
          body
        });
      });
    });

    req.on('error', (err) => {
      // Preserve early HTTP responses (e.g., HTTP 413 PAYLOAD_TOO_LARGE returned before
      // request body upload finishes) when the write side receives EPIPE/ECONNRESET.
      const code = String(err && err.code || '').toUpperCase();
      if (responseStarted && (code === 'EPIPE' || code === 'ECONNRESET' || code === 'ECONNABORTED')) {
        return;
      }
      done(err);
    });

    req.on('timeout', () => {
      const err = new Error('Connection timed out to Head Office ingestion gateway');
      err.code = 'QMS_REQUEST_TIMEOUT';
      req.destroy(err);
    });

    if (payloadString !== null) {
      req.write(payloadString);
    }
    req.end();
  });
}

module.exports = {
  FORBIDDEN_PESHAWAR_PROJECT_REFS,
  DEFAULT_TRUSTED_SUPABASE_PROJECT_REFS,
  getTrustedSupabaseProjectRefs,
  isProductionTransportMode,
  isTestHttpLoopbackAllowed,
  isBlockedIpAddress,
  parseIpv6ToHextets,
  validateHeadOfficeUrl,
  resolveAndValidateHost,
  createPinnedLookup,
  requestJsonWithSecurity,
  redactSensitiveError,
  redactEndpointForDisplay
};
