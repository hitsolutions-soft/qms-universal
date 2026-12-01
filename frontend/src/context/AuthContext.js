import React, { createContext, useContext, useState, useEffect } from 'react';
import { apiService } from '../services/apiService';
import { authService } from '../services/authService';
import { isTokenExpired } from '../utils/authStorage';
import { clearAllAppearanceCaches } from '../utils/appearanceStorage';

const AuthContext = createContext();
const REQUESTED_COUNTER_PATH_KEY = 'requestedCounterPath';

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  const storeRequestedCounterPath = (path) => {
    if (path) {
      sessionStorage.setItem(REQUESTED_COUNTER_PATH_KEY, path);
    }
  };

  const getRequestedCounterPath = () => {
    return sessionStorage.getItem(REQUESTED_COUNTER_PATH_KEY);
  };

  const clearRequestedCounterPath = () => {
    sessionStorage.removeItem(REQUESTED_COUNTER_PATH_KEY);
  };

  // Enhanced token validation with silent refresh on startup if access token expired
  useEffect(() => {
    const validateToken = async () => {
      const token = apiService.getToken();
      const userData = apiService.getCurrentUser();
      const refreshToken = apiService.getRefreshToken();
      
      if (token && userData) {
        try {
          if (isTokenExpired(0)) {
            if (refreshToken) {
              console.log('🔄 [AuthContext] Stored access token expired, attempting startup renewal...');
              const refreshedToken = await apiService.attemptTokenRefresh();
              if (refreshedToken) {
                const refreshedUser = apiService.getCurrentUser() || userData;
                setUser(refreshedUser);
                setLoading(false);
                return;
              }
              if (apiService.getRefreshToken()) {
                setUser(apiService.getCurrentUser() || userData);
                setLoading(false);
                return;
              }
            }
            clearAuthStorage();
          } else {
            setUser(userData);
          }
        } catch (error) {
          console.error('Error validating token on startup:', error);
          if (!apiService.getRefreshToken()) {
            clearAuthStorage();
          } else {
            setUser(userData);
          }
        }
      }
      setLoading(false);
    };

    validateToken();
  }, []);

  // Listen for centralized token refresh and session expiry events
  useEffect(() => {
    const handleTokenRefreshed = (event) => {
      if (event?.detail?.user) {
        setUser(event.detail.user);
      }
    };

    const handleSessionExpired = (event) => {
      console.warn('🔒 [AuthContext] Session expired event received:', event?.detail);
      const detailCode = event?.detail?.code;
      let counterLoginPath = null;
      let dispenserLoginPath = null;
      try {
        counterLoginPath = sessionStorage.getItem('qms_counter_login_path');
        dispenserLoginPath = sessionStorage.getItem('qms_dispenser_login_path');
      } catch (_) {}

      clearAuthStorage();

      // Explicit logout already navigates via AuthContext.logout — avoid fighting it
      if (detailCode === 'EXPLICIT_LOGOUT') {
        if (counterLoginPath && String(counterLoginPath).startsWith('/login/counter')) {
          window.location.hash = `#${counterLoginPath}`;
        } else if (dispenserLoginPath && String(dispenserLoginPath).startsWith('/login/dispenser')) {
          window.location.hash = `#${dispenserLoginPath}`;
        }
        return;
      }

      const currentHash = window.location.hash || '';
      if (currentHash && !currentHash.startsWith('#/login') && !currentHash.startsWith('#/setup')) {
        const cleanPath = currentHash.replace(/^#/, '');
        sessionStorage.setItem('qms_return_url', cleanPath);
      }

      if (counterLoginPath && String(counterLoginPath).startsWith('/login/counter')) {
        window.location.hash = `#${counterLoginPath}`;
        return;
      }
      if (dispenserLoginPath && String(dispenserLoginPath).startsWith('/login/dispenser')) {
        window.location.hash = `#${dispenserLoginPath}`;
        return;
      }

      const component = apiService.getCurrentComponent() || 'admin';
      window.location.hash = `#/login/${component}`;
    };

    window.addEventListener('qms:token-refreshed', handleTokenRefreshed);
    window.addEventListener('qms:session-expired', handleSessionExpired);

    return () => {
      window.removeEventListener('qms:token-refreshed', handleTokenRefreshed);
      window.removeEventListener('qms:session-expired', handleSessionExpired);
    };
  }, []);

  const clearAuthStorage = () => {
    apiService.clearAuthTokens();
    clearAllAppearanceCaches();
    setUser(null);
  };

  const login = (userData, rememberMe = true) => {
    setUser(userData);
    const token = userData?.accessToken || 
                  userData?.token || 
                  apiService.getToken();
    const refreshToken = userData?.refreshToken || 
                         apiService.getRefreshToken();
    const component = userData?.component || apiService.getCurrentComponent();
    
    if (token) {
      apiService.saveAuthTokens(token, refreshToken, userData, component);
    }
  };

  const logout = async () => {
    let returnPath = '#/login';
    try {
      const counterLoginPath = sessionStorage.getItem('qms_counter_login_path');
      const dispenserLoginPath = sessionStorage.getItem('qms_dispenser_login_path');
      if (counterLoginPath && String(counterLoginPath).startsWith('/login/counter')) {
        returnPath = `#${counterLoginPath}`;
      } else if (dispenserLoginPath && String(dispenserLoginPath).startsWith('/login/dispenser')) {
        returnPath = `#${dispenserLoginPath}`;
      } else {
        const component = apiService.getCurrentComponent();
        if (component && component !== 'admin') {
          returnPath = `#/login/${component}`;
        } else {
          returnPath = '#/login/admin';
        }
      }
    } catch (_) {}
    try {
      await authService.logout();
    } catch (_) {
      clearAuthStorage();
    }
    window.location.hash = returnPath;
  };

  const value = {
    user,
    login,
    logout,
    loading,
    storeRequestedCounterPath,
    getRequestedCounterPath,
    clearRequestedCounterPath
  };

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
};
