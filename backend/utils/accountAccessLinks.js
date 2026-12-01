'use strict';

/**
 * Pure account / device access-link helpers (CommonJS).
 * Mirrors frontend/src/utils/advertisedServerUrl.js for Node tests and server tooling.
 * Links never embed passwords, JWTs, refresh tokens, or service-role keys.
 */

const ROLE_LOGIN_ROUTES = Object.freeze({
  admin: '/login/admin',
  dispenser: '/login/dispenser',
  display: '/login/display',
  reception: '/login/reception',
  counter: '/login/counter',
  operator: '/login/counter',
  waiting: '/login/waiting'
});

function isLoopbackHost(host) {
  if (!host || typeof host !== 'string') return true;
  const h = host.trim().toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

function isApipaHost(host) {
  if (!host || typeof host !== 'string') return false;
  return host.trim().startsWith('169.254.');
}

function isUsableLanHost(host) {
  return Boolean(host) && !isLoopbackHost(host) && !isApipaHost(host);
}

function toHashRoute(routePath) {
  if (!routePath) return '/#/';
  let p = String(routePath).trim();
  if (p.startsWith('/#/')) return p;
  if (p.startsWith('#/')) return `/${p}`;
  if (!p.startsWith('/')) p = `/${p}`;
  return `/#${p}`;
}

function getRoleLoginRoute(role) {
  const key = String(role || 'counter').toLowerCase();
  return ROLE_LOGIN_ROUTES[key] || ROLE_LOGIN_ROUTES.counter;
}

function buildAccessUrl(baseOrigin, routePath, queryParams = null) {
  const origin = String(baseOrigin || '').replace(/\/$/, '');
  const hashRoute = toHashRoute(routePath);
  let url = `${origin}${hashRoute}`;

  if (queryParams && typeof queryParams === 'object') {
    const safe = new URLSearchParams();
    Object.entries(queryParams).forEach(([key, value]) => {
      if (value == null || value === '') return;
      const k = String(key).toLowerCase();
      if (
        k.includes('password') ||
        k.includes('passwd') ||
        k === 'jwt' ||
        k.includes('refresh') ||
        k.includes('service_role') ||
        k.includes('servicerole') ||
        k.includes('apikey') ||
        k.includes('api_key') ||
        k.includes('secret')
      ) {
        return;
      }
      safe.append(key, String(value));
    });
    const qs = safe.toString();
    if (qs) url += `?${qs}`;
  }

  return url;
}

function resolveLanHostsFromNetworkInfo(networkInfo) {
  if (!networkInfo || typeof networkInfo !== 'object') {
    return { primaryIp: null, interfaces: [], port: null, hasLan: false };
  }

  const port = Number(networkInfo.port) || null;
  const rawIfaces = Array.isArray(networkInfo.allInterfaces)
    ? networkInfo.allInterfaces
    : (Array.isArray(networkInfo.interfaces) ? networkInfo.interfaces : []);

  const interfaces = rawIfaces
    .map((iface) => {
      if (!iface) return null;
      const address = typeof iface === 'string' ? iface : iface.address;
      if (!isUsableLanHost(address)) return null;
      return {
        name: (typeof iface === 'object' && iface.name) ? iface.name : address,
        address,
        score: typeof iface === 'object' ? (iface.score || 0) : 0,
        isVirtualOrVpn: typeof iface === 'object' ? Boolean(iface.isVirtualOrVpn) : false
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);

  let primaryIp = networkInfo.primaryIp || networkInfo.serverIP || networkInfo.serverIp || null;
  if (!isUsableLanHost(primaryIp)) {
    primaryIp = interfaces.length > 0 ? interfaces[0].address : null;
  } else if (interfaces.length > 0 && !interfaces.some((i) => i.address === primaryIp)) {
    primaryIp = interfaces[0].address;
  }

  return {
    primaryIp,
    interfaces,
    port,
    hasLan: Boolean(primaryIp)
  };
}

function buildAdvertisedOrigins(networkInfo, options = {}) {
  const selectedIp = options.selectedIp || null;
  const { primaryIp, interfaces, port: detectedPort } = resolveLanHostsFromNetworkInfo(networkInfo);

  let port = detectedPort;
  if (!port) port = Number(options.fallbackPort) || 5100;

  const lanIp = isUsableLanHost(selectedIp) ? selectedIp : primaryIp;
  const lanBaseUrl = lanIp ? `http://${lanIp}:${port}` : null;
  const localBaseUrl = `http://localhost:${port}`;

  return {
    port,
    lanIp: lanIp || null,
    primaryIp: primaryIp || null,
    interfaces,
    hasLan: Boolean(lanIp),
    lanBaseUrl,
    localBaseUrl,
    defaultBaseUrl: lanBaseUrl || localBaseUrl
  };
}

function buildAccountAccessLinks(userOrRole, networkInfo, options = {}) {
  const role = typeof userOrRole === 'string'
    ? userOrRole
    : (userOrRole && userOrRole.role) || 'counter';
  const route = getRoleLoginRoute(role);
  const origins = buildAdvertisedOrigins(networkInfo, options);

  const lanUrl = origins.lanBaseUrl
    ? buildAccessUrl(origins.lanBaseUrl, route)
    : null;
  const localUrl = buildAccessUrl(origins.localBaseUrl, route);

  return {
    role,
    route: toHashRoute(route),
    lanUrl,
    localUrl,
    shareUrl: lanUrl || localUrl,
    ...origins
  };
}

function assertNoCredentialsInUrl(url) {
  if (!url || typeof url !== 'string') return true;
  const lower = url.toLowerCase();
  const forbidden = [
    'password=',
    'passwd=',
    'refresh_token',
    'refreshtoken',
    'service_role',
    'servicerole',
    'api_key=',
    'apikey=',
    'secret='
  ];
  return !forbidden.some((f) => lower.includes(f));
}

module.exports = {
  ROLE_LOGIN_ROUTES,
  isLoopbackHost,
  isApipaHost,
  isUsableLanHost,
  toHashRoute,
  getRoleLoginRoute,
  buildAccessUrl,
  resolveLanHostsFromNetworkInfo,
  buildAdvertisedOrigins,
  buildAccountAccessLinks,
  assertNoCredentialsInUrl
};
