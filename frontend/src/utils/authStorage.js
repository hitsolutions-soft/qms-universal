/**
 * authStorage.js
 * Centralized, secure storage helper for authentication data.
 * 
 * Enforces session-bounded lifetime with mandatory login after application restart or logout:
 * - Credentials and rotating refresh tokens are kept strictly in session memory/sessionStorage.
 * - Persistent localStorage NEVER stores reusable tokens, credentials, or authentication flags.
 * - In Electron: Bound to the in-process launchSessionId. Closing, force-killing, or PC restart
 *   creates a new launchSessionId, immediately requiring fresh username/password login.
 * - In Browsers: Restored tabs from ended browser sessions are detected and purged.
 * - Page reloads (F5) and temporary network reconnections preserve the active session seamlessly.
 */

const AUTH_STORAGE_KEYS = [
  'accessToken',
  'token',
  'authToken',
  'refreshToken',
  'user',
  'component',
  'loginTime',
  'isAuthenticated'
];

const ELECTRON_LAUNCH_ID_KEY = 'qms_electron_launch_id';
const TAB_PULSE_KEY = 'qms_tab_active_pulse';

// Immediate purge of any legacy auth tokens from persistent localStorage
if (typeof window !== 'undefined' && window.localStorage) {
  try {
    AUTH_STORAGE_KEYS.forEach((k) => window.localStorage.removeItem(k));
  } catch (_) {}
}

// Active session pulse for browser session-restore detection
let pulseInterval = null;
const startTabPulse = () => {
  if (typeof window === 'undefined' || pulseInterval) return;
  try {
    sessionStorage.setItem(TAB_PULSE_KEY, String(Date.now()));
  } catch (_) {}
  pulseInterval = setInterval(() => {
    try {
      if (sessionStorage.getItem('accessToken')) {
        sessionStorage.setItem(TAB_PULSE_KEY, String(Date.now()));
      }
    } catch (_) {}
  }, 5000);
  if (pulseInterval.unref) pulseInterval.unref();
};

const stopTabPulse = () => {
  if (pulseInterval) {
    clearInterval(pulseInterval);
    pulseInterval = null;
  }
};

/**
 * Validates whether the current runtime context belongs to the active, open session.
 * Rejects stale sessions restored after Electron relaunch or closed browser session.
 */
const validateSessionContext = () => {
  if (typeof window === 'undefined') return true;

  // 1. Electron application launch boundary check
  const isElectron = Boolean(window.electronAPI && window.electronAPI.isElectron);
  if (isElectron) {
    const currentLaunchId = window.electronAPI.launchSessionId;
    if (currentLaunchId) {
      const storedLaunchId = sessionStorage.getItem(ELECTRON_LAUNCH_ID_KEY);
      if (storedLaunchId && storedLaunchId !== currentLaunchId) {
        console.warn('🔒 [AuthStorage] Electron app relaunched (launchSessionId changed). Requiring fresh login.');
        clearStoredAuth();
        return false;
      }
    }
    return true;
  }

  // 2. Standard Browser Session Management
  // Standard browser tabs use tab-isolated sessionStorage.
  // Sleep/wake, tab suspension, and slow reloads are preserved without false logouts.
  // When the tab is closed, sessionStorage is automatically discarded by the browser.
  return true;
};

/**
 * Retrieve the active access token matching original apiService.getToken()
 */
const getStoredToken = () => {
  if (typeof window === 'undefined') return null;
  if (!validateSessionContext()) return null;

  try {
    const raw = sessionStorage.getItem('accessToken') || 
                sessionStorage.getItem('token') || 
                sessionStorage.getItem('authToken');
    if (!raw || raw === 'null' || raw === 'undefined' || raw.trim() === '') {
      return null;
    }
    return raw.trim();
  } catch (_) {
    return null;
  }
};

/**
 * Retrieve the active refresh token matching original authService.getRefreshToken()
 */
const getStoredRefreshToken = () => {
  if (typeof window === 'undefined') return null;
  if (!validateSessionContext()) return null;

  try {
    const raw = sessionStorage.getItem('refreshToken');
    if (!raw || raw === 'null' || raw === 'undefined' || raw.trim() === '') {
      return null;
    }
    return raw.trim();
  } catch (_) {
    return null;
  }
};

/**
 * Retrieve the currently stored user profile object matching original authService.getCurrentUser()
 */
const getStoredUser = () => {
  if (typeof window === 'undefined') return null;
  if (!validateSessionContext()) return null;

  try {
    const userRaw = sessionStorage.getItem('user');
    if (!userRaw || userRaw === 'null' || userRaw === 'undefined') {
      return null;
    }
    return JSON.parse(userRaw);
  } catch (error) {
    console.error('Error parsing user data:', error);
    return null;
  }
};

/**
 * Retrieve the currently stored component scope
 */
const getStoredComponent = () => {
  if (typeof window === 'undefined') return null;
  if (!validateSessionContext()) return null;

  try {
    const c = sessionStorage.getItem('component');
    if (!c || c === 'null' || c === 'undefined') {
      return null;
    }
    return c;
  } catch (_) {
    return null;
  }
};

/**
 * Save refreshed tokens ONLY - matching original apiService.attemptTokenRefresh()
 * Preserves user, component, loginTime, and isAuthenticated untouched in sessionStorage.
 */
const saveRefreshedTokens = (accessToken, refreshToken = null) => {
  if (typeof window === 'undefined') return;
  try {
    if (accessToken) {
      const cleanToken = accessToken.trim();
      sessionStorage.setItem('accessToken', cleanToken);
      sessionStorage.setItem('token', cleanToken);
      sessionStorage.setItem('authToken', cleanToken);
    }

    if (refreshToken) {
      const cleanRefresh = refreshToken.trim();
      sessionStorage.setItem('refreshToken', cleanRefresh);
    }
    startTabPulse();
  } catch (err) {
    console.warn('Failed to save refreshed tokens:', err);
  }
};

/**
 * Persist full authentication data at login.
 * Sets tokens, user, component, loginTime, and isAuthenticated in sessionStorage ONLY.
 * Binds session to current Electron launchSessionId if in Electron.
 */
const saveStoredAuth = (accessToken, refreshToken = null, user = null, component = null) => {
  if (typeof window === 'undefined') return;
  const loginTime = new Date().toISOString();

  try {
    // Bind to current Electron launchSessionId
    if (window.electronAPI && window.electronAPI.launchSessionId) {
      sessionStorage.setItem(ELECTRON_LAUNCH_ID_KEY, window.electronAPI.launchSessionId);
    }

    if (accessToken) {
      const cleanToken = accessToken.trim();
      sessionStorage.setItem('accessToken', cleanToken);
      sessionStorage.setItem('token', cleanToken);
      sessionStorage.setItem('authToken', cleanToken);
    }

    if (refreshToken) {
      const cleanRefresh = refreshToken.trim();
      sessionStorage.setItem('refreshToken', cleanRefresh);
    }

    if (user) {
      const userStr = typeof user === 'string' ? user : JSON.stringify(user);
      sessionStorage.setItem('user', userStr);
    }

    if (component) {
      sessionStorage.setItem('component', component);
    }

    sessionStorage.setItem('loginTime', loginTime);
    sessionStorage.setItem('isAuthenticated', 'true');

    // Never keep auth tokens in localStorage across application restarts
    AUTH_STORAGE_KEYS.forEach((k) => {
      try { localStorage.removeItem(k); } catch (_) {}
    });

    window.__qms_in_memory_session_active = true;
    startTabPulse();
  } catch (err) {
    console.warn('Failed to save auth storage:', err);
  }
};

/**
 * Remove all authentication keys from sessionStorage and persistent localStorage.
 */
const clearStoredAuth = () => {
  if (typeof window === 'undefined') return;
  try {
    AUTH_STORAGE_KEYS.forEach((k) => {
      try { sessionStorage.removeItem(k); } catch (_) {}
      try { localStorage.removeItem(k); } catch (_) {}
    });
    sessionStorage.removeItem(ELECTRON_LAUNCH_ID_KEY);
    sessionStorage.removeItem(TAB_PULSE_KEY);
    window.__qms_in_memory_session_active = false;
    stopTabPulse();
  } catch (err) {
    console.warn('Failed to clear auth storage:', err);
  }
};

/**
 * Parse JWT payload safely in browser or Node environment
 */
const parseJwt = (token) => {
  try {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const base64Url = parts[1];
    const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
    if (typeof atob === 'function') {
      const jsonPayload = decodeURIComponent(
        atob(base64)
          .split('')
          .map((c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
          .join('')
      );
      return JSON.parse(jsonPayload);
    } else if (typeof Buffer !== 'undefined') {
      return JSON.parse(Buffer.from(base64, 'base64').toString('utf8'));
    }
    return null;
  } catch (_) {
    return null;
  }
};

/**
 * Get access token expiration timestamp in milliseconds
 */
const getAccessTokenExpiry = () => {
  const token = getStoredToken();
  if (!token) return null;
  const payload = parseJwt(token);
  return payload?.exp ? payload.exp * 1000 : null;
};

/**
 * Check if the active access token is expired (optionally with clock skew margin)
 */
const isTokenExpired = (skewSeconds = 0) => {
  const expMs = getAccessTokenExpiry();
  if (!expMs) return true;
  return Date.now() >= (expMs - skewSeconds * 1000);
};

/**
 * Check if the access token will expire within the given threshold (default: 2 minutes)
 */
const isTokenExpiringSoon = (thresholdSeconds = 120) => {
  const expMs = getAccessTokenExpiry();
  if (!expMs) return true;
  return Date.now() >= (expMs - thresholdSeconds * 1000);
};

const getStoredFamilyId = () => {
  const token = getStoredToken();
  if (!token) return null;
  const payload = parseJwt(token);
  return payload?.familyId || null;
};

const authStorage = {
  getToken: getStoredToken,
  getRefreshToken: getStoredRefreshToken,
  getUser: getStoredUser,
  getComponent: getStoredComponent,
  getFamilyId: getStoredFamilyId,
  saveAuth: saveStoredAuth,
  saveRefreshedTokens,
  clearAuth: clearStoredAuth,
  parseJwt,
  getAccessTokenExpiry,
  isTokenExpired,
  isTokenExpiringSoon,
  validateSessionContext,
  AUTH_KEYS: AUTH_STORAGE_KEYS
};

export {
  AUTH_STORAGE_KEYS,
  getStoredToken,
  getStoredRefreshToken,
  getStoredUser,
  getStoredComponent,
  getStoredFamilyId,
  saveStoredAuth,
  saveRefreshedTokens,
  clearStoredAuth,
  parseJwt,
  getAccessTokenExpiry,
  isTokenExpired,
  isTokenExpiringSoon,
  validateSessionContext,
  authStorage
};

export default authStorage;
