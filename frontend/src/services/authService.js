import { apiService } from './apiService';
import { getApiUrl } from '../utils/getBaseUrl';
import { clearAllAppearanceCaches } from '../utils/appearanceStorage';

const API_URL = getApiUrl();

class AuthService {
  constructor() {
    this.isBrowserClosing = false;
    this.initializeSessionHandlers();
    this.initIdleActivityTracker();
  }

  async login(username, password, component, options = {}) {
    console.log(`🔐 Attempting login for: ${username}, component: ${component}`);

    const payload = { username, password, component };
    if (options.loginToken) {
      payload.loginToken = options.loginToken;
    }

    const response = await fetch(`${apiService.getBaseUrl()}/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const data = await response.json();

    if (!response.ok) {
      console.error('❌ Login failed:', data.message);
      const err = new Error(data.message || 'Login failed');
      err.code = data.code;
      err.status = response.status;
      throw err;
    }

    console.log('✅ Login successful');

    const userData = {
      ...data.user,
      component: component
    };

    const accessToken = data.accessToken || data.token;
    const refreshToken = data.refreshToken;

    // Store synchronously in both sessionStorage and localStorage for multi-tab and refresh resilience
    this.saveAuthTokens(accessToken, refreshToken, userData, component);
    try {
      localStorage.setItem('qms_last_activity', String(Date.now()));
      if (data.loginPath || options.loginToken) {
        const loginPath = data.loginPath
          || (component === 'dispenser'
            ? `/login/dispenser?t=${encodeURIComponent(options.loginToken)}`
            : `/login/counter?t=${encodeURIComponent(options.loginToken)}`);
        if (component === 'dispenser') {
          sessionStorage.setItem('qms_dispenser_login_path', loginPath);
        } else {
          sessionStorage.setItem('qms_counter_login_path', loginPath);
        }
      }
    } catch (_) {}

    return { user: userData, tokens: data };
  }

  saveAuthTokens(accessToken, refreshToken = null, user = null, component = null) {
    apiService.saveAuthTokens(accessToken, refreshToken, user, component);
  }

  async logout(refreshToken = null) {
    try {
      const token = this.getToken();
      const rToken = refreshToken || this.getRefreshToken();
      if (token || rToken) {
        await fetch(`${apiService.getBaseUrl()}/auth/logout`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token && { 'Authorization': `Bearer ${token}` })
          },
          body: JSON.stringify({ refreshToken: rToken })
        }).catch(err => console.warn('Logout endpoint error:', err));
      }
    } catch (error) {
      console.error('Error calling logout API:', error);
    } finally {
      // Disconnect active socket instance
      if (typeof window !== 'undefined' && window._socketInstance) {
        try {
          window._socketInstance.disconnect();
        } catch (_) {}
      }
      const currentFamilyId = apiService.getFamilyId ? apiService.getFamilyId() : null;
      this.clearSession();
      // Notify other tabs sharing this session family to terminate immediately
      if (apiService.authChannel) {
        try {
          apiService.authChannel.postMessage({
            type: 'SESSION_REVOKED',
            familyId: currentFamilyId,
            code: 'EXPLICIT_LOGOUT',
            message: 'User logged out.'
          });
        } catch (_) {}
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('qms:session-expired', {
          detail: { code: 'EXPLICIT_LOGOUT', message: 'User logged out.' }
        }));
      }
    }
  }

  async refreshToken(refreshToken = null) {
    // Delegate to apiService's single-flight mutex to prevent duplicate concurrent refreshes
    const token = await apiService.attemptTokenRefresh();
    if (!token) {
      throw new Error('Token refresh failed');
    }
    return {
      accessToken: token,
      token: token,
      refreshToken: this.getRefreshToken(),
      user: this.getCurrentUser()
    };
  }

  async validateToken(token) {
    try {
      const tokenToValidate = token || this.getToken();
      if (!tokenToValidate) return false;
      const response = await fetch(`${apiService.getBaseUrl()}/auth/validate`, {
        headers: {
          'Authorization': `Bearer ${tokenToValidate}`
        }
      });
      return response.ok;
    } catch (error) {
      return false;
    }
  }

  clearLocalStorage() {
    // hospitalSettings / app_settings are hospital-wide (not account-specific).
    // Appearance caches are account-specific and MUST be cleared so the next
    // user does not inherit another operator's Light/Dark preference.
    const keysToKeep = ['hospitalSettings', 'app_settings', 'qms_sidebar_collapsed'];
    const backup = {};
    keysToKeep.forEach(key => {
      if (localStorage.getItem(key)) {
        backup[key] = localStorage.getItem(key);
      }
    });
    localStorage.clear();
    Object.keys(backup).forEach(key => {
      localStorage.setItem(key, backup[key]);
    });
    clearAllAppearanceCaches();
  }

  clearSessionStorage() {
    // Preserve dedicated counter/dispenser login return paths across logout
    let counterLoginPath = null;
    let dispenserLoginPath = null;
    try {
      counterLoginPath = sessionStorage.getItem('qms_counter_login_path');
      dispenserLoginPath = sessionStorage.getItem('qms_dispenser_login_path');
    } catch (_) {}
    sessionStorage.clear();
    try {
      if (counterLoginPath) sessionStorage.setItem('qms_counter_login_path', counterLoginPath);
      if (dispenserLoginPath) sessionStorage.setItem('qms_dispenser_login_path', dispenserLoginPath);
    } catch (_) {}
  }

  clearSession() {
    apiService.clearAuthTokens();
    this.clearSessionStorage();
    this.clearLocalStorage();
  }

  isAuthenticated() {
    const token = this.getToken();
    const user = this.getCurrentUser();
    return !!(token && user);
  }

  getCurrentUser() {
    return apiService.getCurrentUser();
  }

  getToken() {
    return apiService.getToken();
  }

  getRefreshToken() {
    return apiService.getRefreshToken();
  }

  getCurrentComponent() {
    return apiService.getCurrentComponent();
  }

  hasPermission(permission) {
    const user = this.getCurrentUser();
    return user?.permissions?.[permission] || user?.role === 'admin';
  }

  validateComponentAccess(component) {
    const currentComponent = this.getCurrentComponent();
    const user = this.getCurrentUser();
    
    if (!this.isAuthenticated()) {
      console.log('❌ Not authenticated, redirecting to login');
      return { valid: false, redirect: `/login/${component}` };
    }

    if (user?.role === 'admin') {
      console.log('✅ Admin access granted to all components');
      return { valid: true };
    }

    if (currentComponent && currentComponent !== component && user?.role !== 'admin') {
      console.log(`❌ Component mismatch: current=${currentComponent}, requested=${component}`);
      return { valid: false, redirect: `/login/${component}` };
    }

    const hasAccess = (() => {
      switch (component) {
        case 'admin':
          return user?.role === 'admin';
        case 'counter':
          return ['admin', 'operator', 'counter', 'reception'].includes(user?.role);
        case 'dispenser':
          return ['admin', 'dispenser', 'reception'].includes(user?.role) || 
                 user?.permissions?.canGenerateTickets;
        case 'waiting':
        case 'display':
          return ['admin', 'display', 'reception'].includes(user?.role);
        default:
          return true;
      }
    })();

    if (!hasAccess) {
      console.log(`❌ Access denied for component: ${component}, role: ${user?.role}`);
      return { 
        valid: false, 
        redirect: `/login/${component}`,
        message: 'Access denied for this component' 
      };
    }

    return { valid: true };
  }

  canAccessComponent(component) {
    const user = this.getCurrentUser();
    if (!user) return false;
    if (user.role === 'admin') return true;

    switch (component) {
      case 'admin':
        return user.role === 'admin';
      case 'counter':
        return ['admin', 'operator', 'counter', 'reception'].includes(user.role);
      case 'dispenser':
        return ['admin', 'dispenser', 'reception'].includes(user.role) || user.permissions?.canGenerateTickets;
      case 'waiting':
      case 'display':
        return ['admin', 'display', 'reception'].includes(user.role);
      default:
        return true;
    }
  }

  generateComponentAccess(component) {
    const user = this.getCurrentUser();
    if (!user) return null;

    if (user.role === 'admin') {
      return {
        user: { ...user, component, temporary: true },
        accessToken: this.getToken(),
        component: component,
        expiresAt: Date.now() + (60 * 60 * 1000)
      };
    }

    return null;
  }

  initializeSessionHandlers() {
    window.addEventListener('beforeunload', () => {
      this.isBrowserClosing = true;
    });

    window.addEventListener('pagehide', () => {
      this.isBrowserClosing = true;
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        console.log('🔄 Tab hidden, session maintained');
      }
    });

    window.addEventListener('pageshow', (event) => {
      if (event.persisted) {
        console.log('🔄 Page restored from bfcache, session maintained');
      }
    });

    console.log('🔄 Session handlers initialized - session will persist');
  }

  initIdleActivityTracker() {
    // Passive display monitoring and continuous 24h+ operations are supported without
    // requiring constant mouse or keyboard activity. Active open sessions are maintained
    // and securely renewed via rotating refresh tokens.
  }

  // ==================== User Management CRUD (via centralized apiService) ====================
  async getUsers(filters = {}) {
    try {
      const query = new URLSearchParams();
      if (filters.role) query.append('role', filters.role);
      if (filters.counterId) query.append('counterId', filters.counterId);
      if (filters.departmentId) query.append('departmentId', filters.departmentId);
      if (filters.status) query.append('status', filters.status);
      if (filters.search) query.append('search', filters.search);

      const queryString = query.toString() ? `?${query.toString()}` : '';
      return await apiService.get(`/auth/users${queryString}`);
    } catch (error) {
      console.error('Error fetching users:', error);
      throw error;
    }
  }

  async createUser(userData) {
    try {
      return await apiService.post('/auth/users', userData);
    } catch (error) {
      console.error('Error creating user:', error);
      throw error;
    }
  }

  async updateUser(userId, userData) {
    try {
      return await apiService.put(`/auth/users/${userId}`, userData);
    } catch (error) {
      console.error('Error updating user:', error);
      throw error;
    }
  }

  async toggleUserStatus(userId, isActive) {
    try {
      return await apiService.patch(`/auth/users/${userId}/status`, { isActive });
    } catch (error) {
      console.error('Error updating status:', error);
      throw error;
    }
  }

  async resetUserPassword(userId, password) {
    try {
      return await apiService.post(`/auth/users/${userId}/reset-password`, { password });
    } catch (error) {
      console.error('Error resetting password:', error);
      throw error;
    }
  }

  async revealUserPassword(userId, adminPassword) {
    try {
      return await apiService.post(`/auth/users/${userId}/reveal-password`, { adminPassword });
    } catch (error) {
      console.error('Error revealing user password:', error);
      throw error;
    }
  }

  async createCounterUser(counterId, credentials = {}) {
    try {
      return await apiService.post(`/auth/counters/${counterId}/create-user`, credentials);
    } catch (error) {
      console.error('Error creating counter user:', error);
      throw error;
    }
  }

  async deleteUser(userId) {
    try {
      return await apiService.delete(`/auth/users/${userId}`);
    } catch (error) {
      console.error('Error deleting user:', error);
      throw error;
    }
  }
}

export const authService = new AuthService();

// Robust API interceptor for automatic token attachment and seamless token refresh
if (typeof window !== 'undefined' && window.fetch) {
  const originalFetch = window.fetch;
  window.fetch = async function(...args) {
    let [url, options = {}] = args;
    
    // Bypass interceptor if request is already managed by apiService
    if (options._isApiService) {
      return originalFetch(url, options);
    }
    
    const urlString = typeof url === 'string' ? url : (url && url.url ? url.url : '');
    const isAuthEndpoint = typeof urlString === 'string' && (
      urlString.includes('/auth/login') ||
      urlString.includes('/auth/refresh-token') ||
      urlString.includes('/auth/logout')
    );

    if (typeof urlString === 'string' && (urlString.includes('/api/') || urlString.includes('/api')) && !isAuthEndpoint) {
      const token = apiService.getToken();
      if (token) {
        if (options.headers instanceof Headers) {
          if (!options.headers.has('Authorization') && !options.headers.has('authorization')) {
            options.headers.set('Authorization', `Bearer ${token}`);
          }
        } else {
          const headers = { ...(options.headers || {}) };
          if (!headers['Authorization'] && !headers['authorization']) {
            headers['Authorization'] = `Bearer ${token}`;
          }
          options.headers = headers;
        }
      }
    }
    
    let response;
    try {
      response = await originalFetch(url, options);
    } catch (netErr) {
      throw netErr;
    }
    
    // Renew a rejected session. Replay only GET/HEAD so ticket and queue writes are not sent twice.
    const method = String(options.method || 'GET').toUpperCase();
    const mayReplay = method === 'GET' || method === 'HEAD';
    let authCode = null;
    let shouldRenew = !isAuthEndpoint && !options._isRetry && response.status === 401;
    if (!isAuthEndpoint && !options._isRetry && (response.status === 401 || response.status === 403)) {
      try {
        const peeked = await response.clone().json();
        authCode = peeked?.code || null;
        if (response.status === 403) {
          shouldRenew = authCode === 'TOKEN_EXPIRED'
            || authCode === 'TOKEN_REVOKED'
            || authCode === 'AUTH_REQUIRED'
            || authCode === 'TOKEN_INVALID'
            || peeked?.isExpired === true;
        } else if (
          authCode === 'SESSION_REVOKED'
          || authCode === 'USER_DISABLED'
          || authCode === 'IDLE_TIMEOUT'
          || authCode === 'INSUFFICIENT_PERMISSIONS'
        ) {
          // Genuine auth failure — do not mask with a refresh attempt
          shouldRenew = false;
        }
      } catch (_) {
        if (response.status === 403) shouldRenew = false;
      }
    }
    if (shouldRenew && apiService.getRefreshToken()) {
      try {
        const newAccessToken = await apiService.attemptTokenRefresh();
        if (newAccessToken && mayReplay) {
          if (options.headers instanceof Headers) {
            options.headers.set('Authorization', `Bearer ${newAccessToken}`);
          } else {
            options.headers = {
              ...(options.headers || {}),
              'Authorization': `Bearer ${newAccessToken}`
            };
          }
          options._isRetry = true;
          response = await originalFetch(url, options);
        } else if (newAccessToken && !mayReplay) {
          response = new Response(JSON.stringify({
            success: false,
            code: 'ACTION_NOT_REPLAYED',
            message: 'Session renewed. Repeat that action; it was not sent again.'
          }), { status: 409, headers: { 'Content-Type': 'application/json' } });
        } else if (apiService._lastRefreshOutcome === 'transient' && apiService.getRefreshToken()) {
          apiService.signalConnection('reconnecting');
          response = new Response(JSON.stringify({
            success: false,
            code: 'SERVICE_UNAVAILABLE',
            message: 'Reconnecting. Your session and unsaved work are unchanged.',
            reconnecting: true
          }), { status: 503, headers: { 'Content-Type': 'application/json' } });
        }
      } catch (refreshErr) {
        console.warn('⚠️ Token refresh error in fetch interceptor:', refreshErr.message);
        if (apiService.getRefreshToken()) {
          apiService.signalConnection('reconnecting');
          response = new Response(JSON.stringify({
            success: false,
            code: 'SERVICE_UNAVAILABLE',
            message: 'Reconnecting. Your session and unsaved work are unchanged.',
            reconnecting: true
          }), { status: 503, headers: { 'Content-Type': 'application/json' } });
        }
      }
    }
    
    return response;
  };
}
