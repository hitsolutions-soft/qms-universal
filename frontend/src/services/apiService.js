import {qmsShowVideoJobs,qmsWaitForPreparedVideo} from '../utils/videoJobs';
import { getApiUrl } from '../utils/getBaseUrl';
import {
  getStoredToken,
  getStoredRefreshToken,
  getStoredUser,
  getStoredComponent,
  getStoredFamilyId,
  saveStoredAuth,
  saveRefreshedTokens,
  clearStoredAuth,
  isTokenExpiringSoon
} from '../utils/authStorage';

const API_BASE = getApiUrl();
const REFRESH_PROOF_KEY = 'qmsRefreshProof';

function readRefreshProof(refreshToken) {
  if (typeof window === 'undefined' || !refreshToken) return null;
  try {
    const parsed = JSON.parse(sessionStorage.getItem(REFRESH_PROOF_KEY) || 'null');
    if (parsed && parsed.refreshToken === refreshToken && typeof parsed.proof === 'string') {
      return parsed.proof;
    }
  } catch (_) {}
  return null;
}

function storeRefreshProof(refreshToken, proof) {
  if (typeof window === 'undefined' || !refreshToken || !proof) return;
  try {
    sessionStorage.setItem(REFRESH_PROOF_KEY, JSON.stringify({ refreshToken, proof }));
  } catch (_) {}
}

function getOrCreateRefreshProof(refreshToken) {
  const existing = readRefreshProof(refreshToken);
  if (existing) return existing;
  const bytes = new Uint8Array(32);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  const proof = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  storeRefreshProof(refreshToken, proof);
  return proof;
}

function clearRefreshProof() {
  if (typeof window === 'undefined') return;
  try { sessionStorage.removeItem(REFRESH_PROOF_KEY); } catch (_) {}
}

class ApiService {
  constructor() {
    this.baseUrl = API_BASE;
    this.timeout = 30000; // 30 seconds timeout
    this._refreshPromise = null;
    this._peerRefreshPromise = null;
    this._sessionEpoch = 0;
    this._sessionRevoked = false;
    this._connectionStatus = 'connected';
    this._lastRefreshOutcome = 'none';

    // Cross-tab synchronization and renewal coordination via BroadcastChannel
    if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
      try {
        this.authChannel = new BroadcastChannel('qms_session_sync');
        this.authChannel.onmessage = (event) => {
          const { type, familyId, userId, allSessions, accessToken, refreshToken, user, component, code, message } = event.data || {};
          const myFamilyId = this.getFamilyId();
          const myUser = getStoredUser();

          if (type === 'REFRESH_START') {
            if (event.data?.proof && event.data?.refreshToken && event.data.refreshToken === getStoredRefreshToken()) {
              storeRefreshProof(event.data.refreshToken, event.data.proof);
            }
            // Peer tab has begun refreshing tokens for our shared session family
            if (familyId && familyId === myFamilyId) {
              if (!this._peerRefreshPromise && !this._refreshPromise) {
                this._peerRefreshPromise = new Promise((resolve) => {
                  const timer = setTimeout(() => {
                    this._peerRefreshPromise = null;
                    resolve(null);
                  }, 6000); // 6s fallback if leader tab crashes or stalls
                  this._peerRefreshResolve = (token) => {
                    clearTimeout(timer);
                    this._peerRefreshPromise = null;
                    resolve(token);
                  };
                });
              }
            }
          } else if (type === 'REFRESH_SUCCESS' && accessToken) {
            // Accept refresh if for this familyId
            if (!familyId || familyId === myFamilyId) {
              clearRefreshProof();
              saveRefreshedTokens(accessToken, refreshToken);
              if (user) {
                saveStoredAuth(accessToken, refreshToken, user, this.getCurrentComponent());
              }
              if (this._peerRefreshResolve) {
                this._peerRefreshResolve(accessToken);
                this._peerRefreshResolve = null;
              }
              window.dispatchEvent(new CustomEvent('qms:token-refreshed', { detail: event.data }));
            }
          } else if (type === 'REFRESH_FAILED') {
            if (familyId && familyId === myFamilyId) {
              if (this._peerRefreshResolve) {
                this._peerRefreshResolve(null);
                this._peerRefreshResolve = null;
              }
            }
          } else if (type === 'SESSION_REVOKED') {
            // Check if revocation applies to this tab
            let shouldRevoke = false;
            if (allSessions === true && userId) {
              const myUserId = myUser?.id || myUser?._id;
              if (String(myUserId) === String(userId)) {
                shouldRevoke = true;
              }
            } else if (familyId) {
              if (familyId === myFamilyId) {
                shouldRevoke = true;
              }
            } else {
              // Legacy or unspecified: only revoke if this tab actually holds a token
              shouldRevoke = true;
            }

            if (shouldRevoke) {
              this.clearAuthTokens();
              if (this._peerRefreshResolve) {
                this._peerRefreshResolve(null);
                this._peerRefreshResolve = null;
              }
              window.dispatchEvent(new CustomEvent('qms:session-expired', { detail: { code, message } }));
            }
          } else if (type === 'REQUEST_SESSION') {
            // Another tab in this browser session requested active auth state
            const curToken = getStoredToken();
            const curRefresh = getStoredRefreshToken();
            const curUser = getStoredUser();
            const curComp = getStoredComponent();
            const curFamily = this.getFamilyId();
            if (curToken && curRefresh && curUser) {
              // Kiosk Identity Isolation: If requester is a dedicated kiosk, only offer if identity matches
              const reqDispId = event.data?.dispenserId;
              const reqCounterId = event.data?.counterId;
              const reqComp = event.data?.component;

              if (reqComp && reqComp !== curComp && curUser.role !== 'admin') {
                return;
              }
              if (reqDispId) {
                const myDispId = curUser?.dispenser?.dispenser_id || curUser?.dispenser?.dispenserId || curUser?.dispenserId || curUser?.username;
                const matches = myDispId && (
                  String(myDispId).toLowerCase() === String(reqDispDispId(reqDispId)).toLowerCase() ||
                  String(curUser?.username || '').toLowerCase().includes(String(reqDispId).toLowerCase().replace(/[^a-z0-9]/g, ''))
                );
                if (!matches && curUser.role !== 'admin') {
                  return;
                }
              }
              if (reqCounterId) {
                const myCounterId = curUser?.counter_id || curUser?.counterId || curUser?.counter?.id;
                if (String(myCounterId) !== String(reqCounterId) && curUser.role !== 'admin') {
                  return;
                }
              }

              try {
                this.authChannel.postMessage({
                  type: 'SESSION_OFFER',
                  familyId: curFamily,
                  accessToken: curToken,
                  refreshToken: curRefresh,
                  user: curUser,
                  component: curComp,
                  targetTabId: event.data?.tabId
                });
              } catch (_) {}
            }
          } else if (type === 'SESSION_OFFER' && !getStoredToken()) {
            // Validate that this offer does not contaminate a dedicated kiosk route
            if (event.data?.targetTabId && this._tabId && event.data.targetTabId !== this._tabId) {
              return;
            }

            const hash = typeof window !== 'undefined' ? window.location.hash : '';
            const dispMatch = hash.match(/\/dispenser\/([^\/?#]+)/i);
            const currentDispenserId = dispMatch ? dispMatch[1] : null;

            if (currentDispenserId) {
              const offeredDispId = user?.dispenser?.dispenser_id || user?.dispenser?.dispenserId || user?.dispenserId || user?.username;
              const matches = offeredDispId && (
                String(offeredDispId).toLowerCase() === String(currentDispenserId).toLowerCase() ||
                String(user?.username || '').toLowerCase().includes(String(currentDispenserId).toLowerCase().replace(/[^a-z0-9]/g, ''))
              );
              if (!matches && user?.role !== 'admin') {
                console.warn(`🛑 Rejected session offer from ${offeredDispId} for dedicated kiosk ${currentDispenserId}`);
                return;
              }
            }

            // Received valid active session offer from peer tab in the same browser session
            if (accessToken && user) {
              this.saveAuthTokens(accessToken, refreshToken, user, component);
              window.dispatchEvent(new CustomEvent('qms:token-refreshed', { detail: event.data }));
            }
          }
        };

        function reqDispDispId(id) {
          return id ? String(id).trim() : '';
        }

        this._tabId = Math.random().toString(36).substring(2) + Date.now().toString(36);

        // If this tab opened without an active token, query peer tabs (with route context)
        if (!this.getToken()) {
          try {
            const hash = typeof window !== 'undefined' ? window.location.hash : '';
            const dispMatch = hash.match(/\/dispenser\/([^\/?#]+)/i);
            const counterMatch = hash.match(/\/counter\/([^\/?#]+)/i);
            this.authChannel.postMessage({
              type: 'REQUEST_SESSION',
              tabId: this._tabId,
              dispenserId: dispMatch ? dispMatch[1] : null,
              counterId: counterMatch && counterMatch[1] !== 'select' ? counterMatch[1] : null,
              component: dispMatch ? 'dispenser' : (counterMatch ? 'counter' : null)
            });
          } catch (_) {}
        }
      } catch (_) {
        this.authChannel = null;
      }
    }

    this._renewalInterval = null;
    this._onlineHandler = null;
    this.startProactiveRenewal();
  }

  signalConnection(status) {
    const next = status === 'reconnecting' ? 'reconnecting' : 'connected';
    if (this._connectionStatus === next) return;
    this._connectionStatus = next;
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('qms:connection-status', { detail: { status: next } }));
    }
  }

  startProactiveRenewal() {
    if (this._renewalInterval || typeof window === 'undefined') return;
    this._renewalInterval = setInterval(async () => {
      try {
        const token = this.getToken();
        const refreshToken = this.getRefreshToken();
        if (token && refreshToken && isTokenExpiringSoon(120)) {
          console.log('🔄 [ApiService] Proactive background token renewal pulse (< 2m remaining)...');
          await this.attemptTokenRefresh();
        }
      } catch (err) {
        console.warn('⚠️ [ApiService] Proactive renewal error:', err.message);
      }
    }, 30000);
    if (this._renewalInterval.unref) this._renewalInterval.unref();

    if (!this._onlineHandler) {
      this._onlineHandler = () => {
        if (this.getRefreshToken()) {
          this.signalConnection('reconnecting');
          this.attemptTokenRefresh().catch(() => {});
        }
      };
      window.addEventListener('online', this._onlineHandler);
    }
  }

  stopProactiveRenewal() {
    if (this._renewalInterval) {
      clearInterval(this._renewalInterval);
      this._renewalInterval = null;
    }
  }

  getToken() {
    return getStoredToken();
  }

  getRefreshToken() {
    return getStoredRefreshToken();
  }

  getCurrentUser() {
    return getStoredUser();
  }

  getCurrentComponent() {
    return getStoredComponent();
  }

  getFamilyId() {
    return getStoredFamilyId();
  }

  saveAuthTokens(accessToken, refreshToken = null, user = null, component = null) {
    this._sessionRevoked = false;
    this._sessionEpoch = (this._sessionEpoch || 0) + 1;
    saveStoredAuth(accessToken, refreshToken, user, component);
    this.startProactiveRenewal();
  }

  clearAuthTokens() {
    this._sessionRevoked = true;
    this._sessionEpoch = (this._sessionEpoch || 0) + 1;
    this.stopProactiveRenewal();
    clearStoredAuth();
    clearRefreshProof();
  }

  /**
   * Attempt token refresh with a single-flight promise mutex.
   * Coordinates simultaneous requests across the session without refresh storms.
   * Transient network/backend failures retry with short backoff; permanent
   * auth rejections still clear the session and never hide a real logout.
   */
  async attemptTokenRefresh() {
    // If a refresh operation is currently in flight locally, await the existing shared promise
    if (this._refreshPromise) {
      return this._refreshPromise;
    }

    // If a peer tab is already refreshing this session family, await peer renewal
    if (this._peerRefreshPromise) {
      const peerResult = await this._peerRefreshPromise;
      if (peerResult) return peerResult;
    }

    const refreshToken = this.getRefreshToken();
    if (!refreshToken) {
      this._lastRefreshOutcome = 'none';
      return null;
    }
    this._lastRefreshOutcome = 'pending';

    const startEpoch = this._sessionEpoch;
    const startFamilyId = this.getFamilyId();
    const refreshProof = getOrCreateRefreshProof(refreshToken);
    const permanentCodes = new Set([
      'SESSION_REVOKED',
      'TOKEN_EXPIRED',
      'TOKEN_REVOKED',
      'USER_DISABLED',
      'USER_NOT_FOUND',
      'TOKEN_INVALID',
      'AUTH_REQUIRED',
      'IDLE_TIMEOUT'
    ]);

    // Broadcast refresh initiation to peer tabs to coordinate renewal safely
    if (this.authChannel && startFamilyId) {
      try {
        this.authChannel.postMessage({
          type: 'REFRESH_START',
          familyId: startFamilyId,
          refreshToken,
          proof: refreshProof,
          timestamp: Date.now()
        });
      } catch (_) {}
    }

    this._refreshPromise = (async () => {
      const maxAttempts = 3;
      let lastTransientMessage = '';

      try {
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          if (
            this._sessionRevoked ||
            this._sessionEpoch !== startEpoch ||
            !this.getRefreshToken() ||
            this.getFamilyId() !== startFamilyId
          ) {
            console.warn('🛑 [Auth] Refresh aborted: session changed during retry wait.');
            return null;
          }

          try {
            const effectiveBaseUrl = this.getBaseUrl();
            const response = await fetch(`${effectiveBaseUrl}/auth/refresh-token`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ refreshToken, refreshProof })
            });

            const data = await response.json().catch(() => ({}));

            const isStale = (
              this._sessionRevoked ||
              this._sessionEpoch !== startEpoch ||
              !this.getRefreshToken() ||
              this.getFamilyId() !== startFamilyId
            );

            if (!response.ok) {
              const code = data?.code;
              const isPermanentFailure = response.status === 401 && permanentCodes.has(code);

              if (isPermanentFailure) {
                this._lastRefreshOutcome = 'permanent';
                console.warn(`🔒 [Auth] Session renewal permanently rejected (${code}):`, data?.message);
                this.clearAuthTokens();

                if (this.authChannel) {
                  try {
                    this.authChannel.postMessage({
                      type: 'SESSION_REVOKED',
                      familyId: startFamilyId,
                      code,
                      message: data?.message
                    });
                  } catch (_) {}
                }

                if (typeof window !== 'undefined') {
                  window.dispatchEvent(new CustomEvent('qms:session-expired', {
                    detail: { code, message: data?.message || 'Session expired. Please log in again.' }
                  }));
                }
                return null;
              }

              lastTransientMessage = data?.message || `HTTP ${response.status}`;
              this._lastRefreshOutcome = 'transient';
              this.signalConnection('reconnecting');
              console.warn(
                `⚠️ [Auth] Temporary refresh failure (attempt ${attempt + 1}/${maxAttempts}):`,
                response.status,
                lastTransientMessage
              );

              if (attempt < maxAttempts - 1) {
                await new Promise((resolve) => setTimeout(resolve, 400 * (2 ** attempt)));
                continue;
              }

              if (this.authChannel && startFamilyId) {
                try {
                  this.authChannel.postMessage({
                    type: 'REFRESH_FAILED',
                    familyId: startFamilyId
                  });
                } catch (_) {}
              }
              return null;
            }

            // Never allow a late refresh response to restore a logged-out session
            if (isStale) {
              console.warn('🛑 [Auth] Late refresh response discarded: session was logged out or cleared during request flight.');
              return null;
            }

            const newAccessToken = data.accessToken || data.token;
            const newRefreshToken = data.refreshToken || refreshToken;

            if (newAccessToken) {
              this._lastRefreshOutcome = 'success';
              this.signalConnection('connected');
              clearRefreshProof();
              saveRefreshedTokens(newAccessToken, newRefreshToken);
              if (data.user) {
                saveStoredAuth(newAccessToken, newRefreshToken, data.user, this.getCurrentComponent());
              }

              if (this.authChannel) {
                try {
                  this.authChannel.postMessage({
                    type: 'REFRESH_SUCCESS',
                    familyId: startFamilyId,
                    accessToken: newAccessToken,
                    refreshToken: newRefreshToken,
                    user: data.user
                  });
                } catch (_) {}
              }

              if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('qms:token-refreshed', {
                  detail: { accessToken: newAccessToken, refreshToken: newRefreshToken, user: data.user }
                }));
              }
            }

            return newAccessToken || null;
          } catch (err) {
            // Network error or server unreachable: retain recoverable session state
            lastTransientMessage = err.message;
            this._lastRefreshOutcome = 'transient';
            this.signalConnection('reconnecting');
            console.warn(
              `⚠️ [Auth] Network error during silent token refresh (attempt ${attempt + 1}/${maxAttempts}):`,
              err.message
            );
            if (attempt < maxAttempts - 1) {
              await new Promise((resolve) => setTimeout(resolve, 400 * (2 ** attempt)));
              continue;
            }
            if (this.authChannel && startFamilyId) {
              try {
                this.authChannel.postMessage({
                  type: 'REFRESH_FAILED',
                  familyId: startFamilyId
                });
              } catch (_) {}
            }
            return null;
          }
        }

        this._lastRefreshOutcome = 'transient';
        console.warn('⚠️ [Auth] Refresh exhausted transient retries:', lastTransientMessage);
        return null;
      } finally {
        this._refreshPromise = null;
      }
    })();

    return this._refreshPromise;
  }

  getBaseUrl() {
    return this.baseUrl || getApiUrl();
  }

  async request(endpoint, options = {}) {
    const baseUrl = this.getBaseUrl();
    const url = endpoint.startsWith('http') ? endpoint : `${baseUrl}${endpoint}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);
    
    // Default headers (only set JSON if not FormData)
    const defaultHeaders = {};
    if (!(options.body instanceof FormData)) {
      defaultHeaders['Content-Type'] = 'application/json';
    }

    const isAuthEndpoint = typeof endpoint === 'string' && (
      endpoint.includes('/auth/login') ||
      endpoint.includes('/auth/refresh-token') ||
      endpoint.includes('/auth/logout')
    );

    // Proactive renewal: if token is near expiration (< 2m remaining), renew before making request
    if (!isAuthEndpoint && !options._isRetry && this.getRefreshToken()) {
      if (isTokenExpiringSoon(120)) {
        try {
          await this.attemptTokenRefresh();
        } catch (_) {}
      }
    }

    // Add authentication token if available
    const token = this.getToken();

    const mergedHeaders = {
      ...defaultHeaders,
      ...(options.headers || {})
    };

    if (token && !mergedHeaders['Authorization'] && !mergedHeaders['authorization']) {
      mergedHeaders['Authorization'] = `Bearer ${token}`;
    }

    const config = {
      ...options,
      headers: mergedHeaders,
      signal: options.signal || controller.signal,
      _isApiService: true
    };

    // Stringify body if JSON
    if (config.body && typeof config.body === 'object' && !(config.body instanceof FormData)) {
      config.body = JSON.stringify(config.body);
    }

    try {
      console.log('📤 API Request →', {
        url,
        method: config.method || 'GET',
        body: config.body instanceof FormData ? '[FormData]' : config.body
      });

      const response = await fetch(url, config);
      clearTimeout(timeoutId);

      // Handle no-content responses
      if (response.status === 204) {
        console.log('✅ API Response → 204 No Content');
        return { success: true, message: 'Operation completed successfully' };
      }

      const contentType = response.headers.get('content-type');
      let data;

      if (contentType?.includes('application/json')) {
        data = await response.json();
      } else if (contentType?.includes('text/')) {
        data = await response.text();
      } else {
        data = await response.blob();
      }

      console.log('✅ API Response →', {
        status: response.status,
        data: data instanceof Blob ? '[Blob]' : data
      });

      if (response.status === 502 || response.status === 503 || response.status === 504) {
        this.signalConnection('reconnecting');
      }

      if (!response.ok) {
        if (
          (response.status === 502 || response.status === 503 || response.status === 504 || data?.code === 'SERVICE_UNAVAILABLE' || data?.message === 'Temporarily unavailable')
          && data?.code !== 'SESSION_REVOKED'
        ) {
          this.signalConnection('reconnecting');
          const held = new Error(data?.message || (this.getRefreshToken() ? 'Reconnecting. Your session and unsaved work are unchanged.' : 'Temporarily unavailable'));
          held.code = 'RECONNECTING';
          held.reconnecting = true;
          held.status = response.status;
          throw held;
        }

        const authFailureCodes = new Set([
          'TOKEN_EXPIRED',
          'TOKEN_REVOKED',
          'TOKEN_INVALID',
          'SESSION_REVOKED',
          'AUTH_REQUIRED',
          'USER_DISABLED',
          'USER_NOT_FOUND',
          'IDLE_TIMEOUT'
        ]);
        const isAuthFail = authFailureCodes.has(data?.code) || data?.isExpired === true || (response.status === 401 && !data?.code);
        const method = String(options.method || 'GET').toUpperCase();
        const mayReplay = method === 'GET' || method === 'HEAD';

        // Renew once. Replay only safe reads. Queue and ticket writes stay with the operator.
        if (isAuthFail && !isAuthEndpoint && !options._isRetry && data?.code !== 'INSUFFICIENT_PERMISSIONS') {
          console.log('🔄 Access token expired, attempting single coordinated session refresh...');
          const refreshedToken = await this.attemptTokenRefresh();
          if (refreshedToken && mayReplay) {
            console.log('✅ Token refreshed successfully, safely retrying read...');
            const retryHeaders = {
              ...(options.headers || {}),
              'Authorization': `Bearer ${refreshedToken}`
            };
            return this.request(endpoint, {
              ...options,
              headers: retryHeaders,
              _isRetry: true
            });
          }
          if (refreshedToken && !mayReplay) {
            const held = new Error('Session renewed. Repeat that action; it was not sent again.');
            held.code = 'ACTION_NOT_REPLAYED';
            held.status = response.status;
            throw held;
          }
          if (this._lastRefreshOutcome === 'transient' && this.getRefreshToken()) {
            const held = new Error('Reconnecting. Your session and unsaved work are unchanged.');
            held.code = 'RECONNECTING';
            held.reconnecting = true;
            throw held;
          }
        }

        const errorMessage = data?.error || data?.message || `HTTP error! status: ${response.status}`;
        const error = new Error(errorMessage);
        error.status = response.status;
        error.code = data?.code;
        error.field = data?.field;
        error.fields = data?.fields;
        error.cooldownRemainingMs = data?.cooldownRemainingMs;
        error.retryAfterMs = data?.retryAfterMs;
        error.isExpired = Boolean(data?.isExpired || data?.code === 'TOKEN_EXPIRED');
        error.isUncertain = Boolean(data?.isUncertain);
        error.jobId = data?.jobId;
        throw error;
      }

      this.signalConnection('connected');
      return data;
    } catch (error) {
      clearTimeout(timeoutId);
      console.error('❌ API Request Failed:', {
        url,
        error: error.name,
        message: error.message
      });

      if (error.code === 'ACTION_NOT_REPLAYED' || error.code === 'RECONNECTING') {
        throw error;
      }

      if (error.name === 'AbortError') {
        if (this.getRefreshToken()) this.signalConnection('reconnecting');
        const timeoutError = new Error('Reconnecting. Your session and unsaved work are unchanged.');
        timeoutError.code = 'RECONNECTING';
        timeoutError.reconnecting = true;
        throw timeoutError;
      } else if (error.name === 'TypeError' && String(error.message || '').includes('fetch')) {
        if (this.getRefreshToken()) this.signalConnection('reconnecting');
        const netError = new Error('Reconnecting. Your session and unsaved work are unchanged.');
        netError.code = 'RECONNECTING';
        netError.reconnecting = true;
        throw netError;
      }

      throw error;
    }
  }

  // ==================== BASIC HTTP METHODS ====================
  get(endpoint, options = {}) {
    return this.request(endpoint, { method: 'GET', ...options });
  }

  post(endpoint, data, options = {}) {
    return this.request(endpoint, { method: 'POST', body: data, ...options });
  }

  put(endpoint, data, options = {}) {
    return this.request(endpoint, { method: 'PUT', body: data, ...options });
  }

  patch(endpoint, data, options = {}) {
    return this.request(endpoint, { method: 'PATCH', body: data, ...options });
  }

  delete(endpoint, options = {}) {
    return this.request(endpoint, { method: 'DELETE', ...options });
  }

  // ==================== DATA MANAGEMENT METHODS ====================
  async deleteAllData(confirmationToken = null) {
    const payload = {};
    
    if (confirmationToken) {
      payload.confirmationToken = confirmationToken;
    }
    
    console.log('🗑️  DELETE ALL DATA REQUEST →', { 
      hasConfirmationToken: !!confirmationToken 
    });
    
    return this.request('/admin/delete-all-data', {
      method: 'DELETE',
      body: Object.keys(payload).length > 0 ? payload : undefined
    });
  }

  async deleteAllDataWithConfirmation(confirmationPhrase = "DELETE ALL DATA") {
    console.warn('⚠️  CONFIRMING DELETE ALL DATA →', { confirmationPhrase });
    
    return this.request('/admin/delete-all-data', {
      method: 'DELETE',
      body: { 
        confirmation: confirmationPhrase,
        timestamp: new Date().toISOString()
      }
    });
  }

  async deleteDataByType(dataType, options = {}) {
    const validTypes = ['tickets', 'counters', 'departments', 'settings', 'logs', 'all'];
    
    if (!validTypes.includes(dataType)) {
      throw new Error(`Invalid data type: ${dataType}. Must be one of: ${validTypes.join(', ')}`);
    }

    console.log(`🗑️  DELETE DATA BY TYPE →`, { 
      dataType, 
      options 
    });

    return this.request(`/admin/data/${dataType}`, {
      method: 'DELETE',
      body: options
    });
  }

  async getDataStats() {
    return this.get('/admin/data-stats');
  }

  async backupData() {
    console.log('💾 CREATING DATA BACKUP →');
    return this.post('/admin/backup');
  }

  async restoreData(backupId) {
    console.log('🔄 RESTORING DATA FROM BACKUP →', { backupId });
    return this.post('/admin/restore', { backupId });
  }

  async exportData(format = 'json') {
    const validFormats = ['json', 'csv', 'excel'];
    if (!validFormats.includes(format)) {
      throw new Error(`Invalid format: ${format}. Must be one of: ${validFormats.join(', ')}`);
    }

    console.log('📤 EXPORTING DATA →', { format });
    
    const response = await this.request(`/admin/export?format=${format}`);
    
    // Handle file download
    if (response instanceof Blob) {
      const url = window.URL.createObjectURL(response);
      const a = document.createElement('a');
      a.href = url;
      a.download = `system-backup-${new Date().toISOString().split('T')[0]}.${format}`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    }
    
    return response;
  }

  // ==================== FILE UPLOAD METHODS ====================
  async upload(endpoint, formData, onProgress = null) {
    const qmsVideo = ['/media/upload','/settings/upload-video'].includes(endpoint);
    if(qmsVideo){formData.set('qmsProcessingVersion','1');qmsShowVideoJobs(this);}
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const url = `${this.baseUrl}${endpoint}`;

      xhr.upload.addEventListener('progress', (event) => {
        if (event.lengthComputable && onProgress) {
          const percentComplete = (event.loaded / event.total) * 100;
          onProgress(Math.round(percentComplete * (qmsVideo ? 0.5 : 1)));
        }
      });

      xhr.addEventListener('load', () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            let response;
            const contentType = xhr.getResponseHeader('content-type');
            
            if (contentType?.includes('application/json')) {
              response = JSON.parse(xhr.responseText);
            } else {
              response = xhr.responseText;
            }

            console.log('✅ Upload Success →', { status: xhr.status, response });
            if(response && response.processing) qmsWaitForPreparedVideo(this,response,onProgress).then(resolve,reject); else resolve(response);
          } catch (error) {
            console.error('❌ Upload Parse Error:', error);
            reject(new Error('Failed to parse upload response'));
          }
        } else {
          let errorMessage = `Upload failed: ${xhr.status}`;
          try {
            const errorData = JSON.parse(xhr.responseText);
            errorMessage = errorData.error || errorData.message || errorMessage;
          } catch (e) {
            // Ignore parse error for error response
          }
          console.error('❌ Upload Failed →', { status: xhr.status, error: errorMessage });
          reject(new Error(errorMessage));
        }
      });

      xhr.addEventListener('error', () => {
        console.error('❌ Upload Network Error');
        reject(new Error('Network error during upload'));
      });

      xhr.addEventListener('abort', () => {
        console.warn('⚠️ Upload Aborted');
        reject(new Error('Upload cancelled'));
      });

      xhr.timeout = ['/media/upload', '/settings/upload-video'].includes(endpoint) ? 30 * 60 * 1000 : this.timeout;
      xhr.ontimeout = () => {
        console.error('❌ Upload Timeout');
        reject(new Error('Upload timeout'));
      };

      console.log('📤 Upload Start →', { url });
      xhr.open('POST', url);
      const authToken = this.getToken();
      if (authToken) {
        xhr.setRequestHeader('Authorization', `Bearer ${authToken}`);
      }
      xhr.send(formData);
    });
  }

  postFormData(endpoint, formData, onProgress = null) {
    return this.upload(endpoint, formData, onProgress);
  }

  putFormData(endpoint, formData, onProgress = null) {
    const url = endpoint.startsWith('http') ? endpoint : `${this.getBaseUrl()}${endpoint}`;
    const token = this.getToken();
    const headers = {};
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    return fetch(url, {
      method: 'PUT',
      body: formData,
      headers
    }).then(response => {
      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }
      return response.json();
    });
  }

  async downloadBlob(endpoint, filename = null) {
    const url = endpoint.startsWith('http') ? endpoint : `${this.getBaseUrl()}${endpoint}`;
    const token = this.getToken();
    const headers = {};
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    const response = await fetch(url, { headers });
    if (!response.ok) {
      const errJson = await response.json().catch(() => ({}));
      throw new Error(errJson.error || errJson.message || `Download failed with HTTP ${response.status}`);
    }
    const blob = await response.blob();
    if (filename && typeof window !== 'undefined' && window.URL && document.createElement) {
      const downloadUrl = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(downloadUrl);
      document.body.removeChild(a);
    }
    return blob;
  }

  // ==================== SPECIFIC UPLOAD METHODS ====================
  async uploadWithRetry(endpoint, formData, maxRetries = 3, onProgress = null) {
    let lastError;
    
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        console.log(`🔄 Upload attempt ${attempt}/${maxRetries}`);
        const result = await this.upload(endpoint, formData, onProgress);
        return result;
      } catch (error) {
        lastError = error;
        console.warn(`Upload attempt ${attempt} failed:`, error.message);
        
        if (attempt < maxRetries) {
          const delay = Math.min(1000 * Math.pow(2, attempt - 1), 10000);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }
    
    throw lastError;
  }

  // ==================== BATCH REQUESTS ====================
  async batchRequests(requests) {
    const results = [];
    
    for (const request of requests) {
      try {
        const result = await this.request(request.endpoint, request.options);
        results.push({ success: true, data: result });
      } catch (error) {
        results.push({ success: false, error: error.message });
      }
    }
    
    return results;
  }

  async concurrentRequests(requests, maxConcurrent = 5) {
    const results = [];
    
    for (let i = 0; i < requests.length; i += maxConcurrent) {
      const batch = requests.slice(i, i + maxConcurrent);
      const batchResults = await Promise.allSettled(
        batch.map(request => this.request(request.endpoint, request.options))
      );
      
      results.push(...batchResults.map((result, index) => ({
        request: batch[index],
        success: result.status === 'fulfilled',
        data: result.status === 'fulfilled' ? result.value : null,
        error: result.status === 'rejected' ? result.reason.message : null
      })));
    }
    
    return results;
  }

  // ==================== HEALTH CHECK ====================
  async healthCheck() {
    try {
      const response = await this.request('/health', { timeout: 5000 });
      return { healthy: true, response };
    } catch (error) {
      return { healthy: false, error: error.message };
    }
  }

  // ==================== CACHE MANAGEMENT ====================
  async getWithCache(endpoint, cacheKey, ttl = 5 * 60 * 1000) { // 5 minutes default
    const cached = this.getFromCache(cacheKey);
    if (cached && Date.now() - cached.timestamp < ttl) {
      console.log('💾 Using cached data for:', cacheKey);
      return cached.data;
    }

    const data = await this.get(endpoint);
    this.setCache(cacheKey, data);
    return data;
  }

  getFromCache(key) {
    try {
      const cached = localStorage.getItem(`api_cache_${key}`);
      return cached ? JSON.parse(cached) : null;
    } catch (error) {
      console.warn('Cache read error:', error);
      return null;
    }
  }

  setCache(key, data) {
    try {
      const cacheItem = {
        data,
        timestamp: Date.now()
      };
      localStorage.setItem(`api_cache_${key}`, JSON.stringify(cacheItem));
    } catch (error) {
      console.warn('Cache write error:', error);
    }
  }

  clearCache(pattern = null) {
    try {
      if (pattern) {
        Object.keys(localStorage).forEach(key => {
          if (key.startsWith(`api_cache_${pattern}`)) {
            localStorage.removeItem(key);
          }
        });
      } else {
        Object.keys(localStorage).forEach(key => {
          if (key.startsWith('api_cache_')) {
            localStorage.removeItem(key);
          }
        });
      }
    } catch (error) {
      console.warn('Cache clear error:', error);
    }
  }

  // ==================== ERROR HANDLING UTILITIES ====================
  isNetworkError(error) {
    return error.message.includes('Network') || 
           error.message.includes('fetch') ||
           error.message.includes('timeout');
  }

  isServerError(error) {
    return error.message.includes('HTTP error') ||
           error.message.includes('status: 5');
  }

  isAuthError(error) {
    return error.message.includes('401') ||
           error.message.includes('403') ||
           error.message.includes('authentication') ||
           error.message.includes('authorization');
  }

  // ==================== REQUEST INTERCEPTORS ====================
  addRequestInterceptor(interceptor) {
    if (!this.requestInterceptors) {
      this.requestInterceptors = [];
    }
    this.requestInterceptors.push(interceptor);
  }

  addResponseInterceptor(interceptor) {
    if (!this.responseInterceptors) {
      this.responseInterceptors = [];
    }
    this.responseInterceptors.push(interceptor);
  }

  async executeRequestInterceptors(config) {
    if (!this.requestInterceptors) return config;
    
    let currentConfig = config;
    for (const interceptor of this.requestInterceptors) {
      currentConfig = await interceptor(currentConfig);
    }
    return currentConfig;
  }

  async executeResponseInterceptors(response) {
    if (!this.responseInterceptors) return response;
    
    let currentResponse = response;
    for (const interceptor of this.responseInterceptors) {
      currentResponse = await interceptor(currentResponse);
    }
    return currentResponse;
  }

  // ==================== SETTINGS SPECIFIC METHODS ====================
  async uploadLogo(formData, onProgress = null) {
    return this.upload('/settings/upload-logo', formData, onProgress);
  }

  async uploadBackground(formData, screenType, onProgress = null) {
    if (!formData.get('screenType')) {
      formData.append('screenType', screenType);
    }
    return this.upload('/settings/upload-background', formData, onProgress);
  }

  async uploadVideo(formData, onProgress = null) {
    return this.upload('/settings/upload-video', formData, onProgress);
  }

  async deleteLogo() {
    return this.delete('/settings/logo');
  }

  async deleteBackground(screenType) {
    return this.delete(`/settings/background/${screenType}`);
  }

  async getSettings() {
    return this.getWithCache('/settings', 'system_settings', 2 * 60 * 1000); // 2 minutes cache
  }

  async updateSettings(settings) {
    this.clearCache('system_settings');
    return this.put('/settings', settings);
  }

  async updateAdvertisements(advertisements) {
    return this.put('/settings/advertisements', { advertisements });
  }

  async resetSystem() {
    this.clearCache(); // Clear all cache on system reset
    return this.post('/settings/reset');
  }

  // ==================== CONNECTION MANAGEMENT ====================
  setTimeout(timeout) {
    this.timeout = timeout;
  }

  getBaseUrl() {
    return this.baseUrl;
  }

  setBaseUrl(url) {
    if (url && typeof url === 'string') {
      const trimmed = url.replace(/\/+$/, '');
      this.baseUrl = trimmed.endsWith('/api') ? trimmed : `${trimmed}/api`;
    }
  }

  // ==================== MOCK MODE FOR TESTING ====================
  enableMockMode() {
    this.mockMode = true;
    console.warn('⚠️ Mock mode enabled - API calls will return mock data');
  }

  disableMockMode() {
    this.mockMode = false;
    console.warn('✅ Mock mode disabled - Using real API');
  }
}

// Create global instance
export const apiService = new ApiService();

// Export the class for testing or custom instances
export { ApiService };

// Default interceptors for common use cases
apiService.addRequestInterceptor(async (config) => {
  config.headers['X-Request-Timestamp'] = Date.now();
  return config;
});

apiService.addResponseInterceptor(async (response) => {
  if (response && typeof response === 'object') {
    console.log('🔧 Response Interceptor →', {
      timestamp: new Date().toISOString(),
      hasData: !!response
    });
  }
  return response;
});
