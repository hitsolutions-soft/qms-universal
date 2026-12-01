/**
 * Advertised QMS server URL helpers for User Management and device access links.
 *
 * IMPORTANT: Account / device links intended for other LAN machines must NOT be
 * derived from window.location when the admin opened QMS via localhost.
 * Prefer the server-provided LAN address from /api/system/network-info.
 *
 * Links never embed passwords, JWTs, refresh tokens, or service-role keys.
 */

/** HashRouter role → login portal path (leading slash, no hash). */
export const ROLE_LOGIN_ROUTES = Object.freeze({
  admin: '/login/admin',
  dispenser: '/login/dispenser',
  display: '/login/display',
  reception: '/login/reception',
  counter: '/login/counter',
  operator: '/login/counter',
  waiting: '/login/waiting'
});

export function isLoopbackHost(host) {
  if (!host || typeof host !== 'string') return true;
  const h = host.trim().toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

export function isApipaHost(host) {
  if (!host || typeof host !== 'string') return false;
  return host.trim().startsWith('169.254.');
}

export function isUsableLanHost(host) {
  return Boolean(host) && !isLoopbackHost(host) && !isApipaHost(host);
}

/**
 * Normalize a React HashRouter path fragment.
 * Accepts "/login/counter", "#/login/counter", "/#/login/counter".
 */
export function toHashRoute(routePath) {
  if (!routePath) return '/#/';
  let p = String(routePath).trim();
  if (p.startsWith('/#/')) return p;
  if (p.startsWith('#/')) return `/${p}`;
  if (!p.startsWith('/')) p = `/${p}`;
  return `/#${p}`;
}

export function getRoleLoginRoute(role) {
  const key = String(role || 'counter').toLowerCase();
  return ROLE_LOGIN_ROUTES[key] || ROLE_LOGIN_ROUTES.counter;
}

/**
 * Build absolute access URL: http://host:port/#/login/...
 * Rejects credential-looking query params (token keys that are not opaque device link ids).
 */
export function buildAccessUrl(baseOrigin, routePath, queryParams = null) {
  const origin = String(baseOrigin || '').replace(/\/$/, '');
  const hashRoute = toHashRoute(routePath);
  let url = `${origin}${hashRoute}`;

  if (queryParams && typeof queryParams === 'object') {
    const safe = new URLSearchParams();
    for (const [key, value] of Object.entries(queryParams)) {
      if (value == null || value === '') continue;
      const k = String(key).toLowerCase();
      // Never attach secrets to shareable account links.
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
        continue;
      }
      // Opaque device link id (?t=) is allowed — it identifies the device, not a credential.
      safe.append(key, String(value));
    }
    const qs = safe.toString();
    if (qs) url += `?${qs}`;
  }

  return url;
}

/**
 * Resolve advertised LAN hosts from a /system/network-info payload.
 * Never hardcodes a development IP.
 */
export function resolveLanHostsFromNetworkInfo(networkInfo) {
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
    // Prefer an actively listed interface when primary is somehow stale.
    primaryIp = interfaces[0].address;
  }

  return {
    primaryIp,
    interfaces,
    port,
    hasLan: Boolean(primaryIp)
  };
}

/**
 * Build LAN + local origins for shareable links.
 * Even when the browser is on localhost, lanBaseUrl uses the server LAN IP.
 */
export function buildAdvertisedOrigins(networkInfo, options = {}) {
  const selectedIp = options.selectedIp || null;
  const { primaryIp, interfaces, port: detectedPort, hasLan } = resolveLanHostsFromNetworkInfo(networkInfo);

  let port = detectedPort;
  if (!port && typeof window !== 'undefined' && window.location && window.location.port) {
    port = Number(window.location.port);
  }
  if (!port) {
    port = Number(process.env.REACT_APP_SERVER_PORT) || 5100;
  }

  const lanIp = isUsableLanHost(selectedIp)
    ? selectedIp
    : primaryIp;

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
    /** Default share/copy origin — LAN when available, otherwise local. */
    defaultBaseUrl: lanBaseUrl || localBaseUrl
  };
}

/**
 * Account access links for a user/device role.
 */
export function buildAccountAccessLinks(userOrRole, networkInfo, options = {}) {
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
    /** Prefer LAN for copy / QR / share. */
    shareUrl: lanUrl || localUrl,
    ...origins
  };
}

/**
 * Assert a generated link does not leak credentials.
 */
export function assertNoCredentialsInUrl(url) {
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
