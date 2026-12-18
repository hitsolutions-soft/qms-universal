import React, { useState, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { authService } from '../services/authService';
import { apiService } from '../services/apiService';
import { useAuth } from '../context/AuthContext';
import { useSettings } from '../context/SettingsContext';
import {
  Monitor,
  Building2,
  Ticket,
  Tv,
  Settings,
  User,
  Lock,
  Eye,
  EyeOff,
  LogIn,
  AlertCircle,
  RefreshCw,
  ShieldCheck
} from 'lucide-react';
import AccountRecoveryDialog from './AccountRecoveryDialog';
import '../styles/UniversalLogin.css';

const COUNTER_LOGIN_PATH_KEY = 'qms_counter_login_path';
const DISPENSER_LOGIN_PATH_KEY = 'qms_dispenser_login_path';

const UniversalLogin = ({ component = 'counter', redirectPath }) => {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [linkStatus, setLinkStatus] = useState('idle'); // idle | loading | ready | unavailable
  const [boundCounter, setBoundCounter] = useState(null);
  const [boundDispenser, setBoundDispenser] = useState(null);
  const [loginToken, setLoginToken] = useState(null);
  const [showRecovery, setShowRecovery] = useState(false);
  const [liveTime, setLiveTime] = useState(() => new Date());
  const navigate = useNavigate();

  useEffect(() => {
    const timer = setInterval(() => setLiveTime(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);
  const location = useLocation();
  const { settings } = useSettings();
  const { login: loginAuthContext, getRequestedCounterPath, clearRequestedCounterPath } = useAuth();

  const componentConfig = {
    admin: {
      title: 'Admin Dashboard',
      subtitle: 'HitzQMS',
      icon: Settings,
      primaryColor: '#0284c7',
      accentColor: '#dc2626',
      placeholder: 'Enter administrator username'
    },
    counter: {
      title: 'Counter Login',
      subtitle: 'Service Counter Access',
      icon: Monitor,
      primaryColor: '#0284c7',
      accentColor: '#10b981',
      placeholder: 'Enter counter username'
    },
    dispenser: {
      title: 'Ticket Dispenser',
      subtitle: 'Generate Service Tickets',
      icon: Ticket,
      primaryColor: '#0284c7',
      accentColor: '#dc2626',
      placeholder: 'Enter dispenser username'
    },
    waiting: {
      title: 'Waiting Area',
      subtitle: 'Waiting Display System',
      icon: Tv,
      primaryColor: '#0284c7',
      accentColor: '#dc2626',
      placeholder: 'Enter display client username'
    },
    display: {
      title: 'Display Screen',
      subtitle: 'Information Display',
      icon: Tv,
      primaryColor: '#0284c7',
      accentColor: '#dc2626',
      placeholder: 'Enter display screen username'
    }
  };

  const config = componentConfig[component] || componentConfig.counter;
  const HeaderIcon = config.icon;
  const isDedicatedCounterLogin = component === 'counter' && Boolean(loginToken);
  const isDedicatedDispenserLogin = component === 'dispenser' && Boolean(loginToken);
  const isDedicatedDeviceLogin = isDedicatedCounterLogin || isDedicatedDispenserLogin;
  const isLegacyCounterLink = component === 'counter' && linkStatus === 'unavailable' && !loginToken;

  // Resolve opaque counter / dispenser login tokens (or reject legacy counter UUID links)
  useEffect(() => {
    if (component !== 'counter' && component !== 'dispenser') {
      setLinkStatus('idle');
      setLoginToken(null);
      setBoundCounter(null);
      setBoundDispenser(null);
      return;
    }

    let cancelled = false;
    const params = new URLSearchParams(location.search || '');
    const token = (params.get('t') || '').trim();
    const legacyCounter = (params.get('counter') || '').trim();

    // Legacy ?counter=<uuid> links must not authenticate or fall back to general/admin login
    if (component === 'counter' && !token && legacyCounter) {
      setLoginToken(null);
      setBoundCounter(null);
      setBoundDispenser(null);
      setLinkStatus('unavailable');
      setError('This counter login link is unavailable. Ask an administrator for the current operator login link.');
      return;
    }

    if (!token) {
      setLoginToken(null);
      setBoundCounter(null);
      setBoundDispenser(null);
      setLinkStatus('idle');
      setError('');
      return;
    }

    setLoginToken(token);
    setLinkStatus('loading');
    setError('');

    (async () => {
      try {
        if (component === 'counter') {
          const data = await apiService.get(`/counters/operator-login/${encodeURIComponent(token)}`);
          if (cancelled) return;
          if (!data?.success || !data?.counter) {
            setBoundCounter(null);
            setLinkStatus('unavailable');
            setError(data?.message || 'This counter login link is unavailable.');
            return;
          }
          setBoundCounter(data.counter);
          setBoundDispenser(null);
          setLinkStatus('ready');
          try {
            sessionStorage.setItem(COUNTER_LOGIN_PATH_KEY, data.loginPath || `/login/counter?t=${encodeURIComponent(token)}`);
          } catch (_) {}

          const current = authService.getCurrentUser();
          if (current && authService.isAuthenticated()) {
            const assigned = current.counter_id || current.counterId || current.counter?.id;
            const role = String(current.role || '').toLowerCase();
            if (role === 'admin' || (assigned && String(assigned) !== String(data.counter.id))) {
              try {
                await authService.logout();
              } catch (_) {
                authService.clearSession?.();
              }
            } else if (assigned && String(assigned) === String(data.counter.id) && ['counter', 'operator', 'reception'].includes(role)) {
              navigate(`/counter/${data.counter.id}`, { replace: true });
            }
          }
          return;
        }

        // Dispenser bound login
        const data = await apiService.get(`/dispensers/device-login/${encodeURIComponent(token)}`);
        if (cancelled) return;
        if (!data?.success || !data?.dispenser) {
          setBoundDispenser(null);
          setLinkStatus('unavailable');
          setError(data?.message || 'This dispenser login link is unavailable.');
          return;
        }
        setBoundDispenser(data.dispenser);
        setBoundCounter(null);
        setLinkStatus('ready');
        try {
          sessionStorage.setItem(DISPENSER_LOGIN_PATH_KEY, data.loginPath || `/login/dispenser?t=${encodeURIComponent(token)}`);
        } catch (_) {}

        const current = authService.getCurrentUser();
        if (current && authService.isAuthenticated()) {
          const assigned = current.dispenser_id || current.dispenserId || current.dispenser?.id;
          const assignedCode = current.dispenser?.dispenserId || current.dispenser?.dispenser_id;
          const role = String(current.role || '').toLowerCase();
          const matches =
            (assigned && String(assigned) === String(data.dispenser.id)) ||
            (assignedCode && String(assignedCode).toLowerCase() === String(data.dispenser.dispenserId || '').toLowerCase());
          if (role === 'admin' || (role === 'dispenser' && !matches)) {
            try {
              await authService.logout();
            } catch (_) {
              authService.clearSession?.();
            }
          } else if (matches && role === 'dispenser') {
            const targetPath = data.kioskPath || (
              String(data.dispenser?.deviceMode || '').toLowerCase() === 'feedback'
                ? `/feedback-kiosk/${data.dispenser.dispenserId}`
                : `/dispenser/${data.dispenser.dispenserId}`
            );
            navigate(targetPath, { replace: true });
          }
        }
      } catch (err) {
        if (cancelled) return;
        setBoundCounter(null);
        setBoundDispenser(null);
        setLinkStatus('unavailable');
        setError(err.message || (component === 'dispenser'
          ? 'This dispenser login link is unavailable or has been reset.'
          : 'This counter login link is unavailable or has been reset.'));
      }
    })();

    return () => { cancelled = true; };
  }, [component, location.search, navigate]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      if (component === 'counter' && (linkStatus === 'unavailable' || isLegacyCounterLink)) {
        throw new Error('This counter login link is unavailable.');
      }
      if (component === 'dispenser' && linkStatus === 'unavailable') {
        throw new Error('This dispenser login link is unavailable.');
      }

      const trimmedUser = username.trim();
      console.log(`🔐 Attempting login for ${trimmedUser} to ${component}`);

      const loginOptions = {};
      if ((component === 'counter' || component === 'dispenser') && loginToken) {
        loginOptions.loginToken = loginToken;
      }

      const result = await authService.login(trimmedUser, password, component, loginOptions);

      console.log('✅ Login successful, result:', result);

      if (result.user) {
        const accessToken = result.tokens?.accessToken || result.tokens?.token;
        const refreshToken = result.tokens?.refreshToken;

        authService.saveAuthTokens(accessToken, refreshToken, result.user, component);

        if (loginAuthContext) {
          loginAuthContext({
            ...result.user,
            accessToken,
            token: accessToken,
            refreshToken
          });
        }

        if (component === 'counter' && loginToken) {
          try {
            sessionStorage.setItem(
              COUNTER_LOGIN_PATH_KEY,
              result.tokens?.loginPath || `/login/counter?t=${encodeURIComponent(loginToken)}`
            );
          } catch (_) {}
        }
        if (component === 'dispenser' && loginToken) {
          try {
            sessionStorage.setItem(
              DISPENSER_LOGIN_PATH_KEY,
              result.tokens?.loginPath || `/login/dispenser?t=${encodeURIComponent(loginToken)}`
            );
          } catch (_) {}
        }

        const requestedCounterPath = component === 'counter' ? getRequestedCounterPath() : null;
        const defaultComponentPath = component === 'admin' ? '/admin' :
                                     component === 'dispenser' ? '/dispenser' :
                                     component === 'waiting' ? '/waiting' :
                                     component === 'display' ? '/waiting' :
                                     component === 'counter' ? '/counter/select' : '/admin';
        const savedReturnUrl = sessionStorage.getItem('qms_return_url');
        const assignedCounterId = result.user?.counter_id || result.user?.counterId || result.user?.counter?.id || result.user?.counter?._id;
        const assignedDispenserCode = result.user?.dispenser?.dispenserId ||
          result.user?.dispenser?.dispenser_id ||
          boundDispenser?.dispenserId ||
          null;
        let intendedPath = requestedCounterPath ||
                           savedReturnUrl ||
                           location.state?.from?.pathname ||
                           (assignedDispenserCode ? `/dispenser/${assignedDispenserCode}` : null) ||
                           result.tokens?.redirectPath ||
                           redirectPath ||
                           result.redirectPath;
        if (savedReturnUrl) {
          sessionStorage.removeItem('qms_return_url');
        }
        // Dedicated / assigned counter accounts always land on their assigned console
        if (component === 'counter' && assignedCounterId) {
          intendedPath = `/counter/${assignedCounterId}`;
        }
        if (component === 'dispenser' && assignedDispenserCode) {
          const dispMode = String(
            boundDispenser?.deviceMode ||
            result.user?.dispenser?.deviceMode ||
            result.user?.dispenser?.device_mode ||
            'ticket'
          ).toLowerCase();
          intendedPath = dispMode === 'feedback'
            ? `/feedback-kiosk/${assignedDispenserCode}`
            : `/dispenser/${assignedDispenserCode}`;
        }
        if (!intendedPath || intendedPath === '/' || intendedPath.startsWith('/login')) {
          intendedPath = defaultComponentPath;
        }

        if (requestedCounterPath) {
          clearRequestedCounterPath();
        }

        console.log(`🔄 Redirecting to: ${intendedPath}`);
        navigate(intendedPath, { replace: true });
      } else {
        throw new Error('Login response missing user data');
      }
    } catch (error) {
      console.error('❌ Login error:', error);
      setError(error.message || 'Login failed. Please check your credentials.');
    } finally {
      setLoading(false);
    }
  };

  const hospitalName = settings?.hospitalName || 'Queue Management System';
  const hospitalLogo = settings?.hospitalLogo || '';
  const showLoginForm = (component !== 'counter' && component !== 'dispenser') || linkStatus === 'idle' || linkStatus === 'ready';
  const counterTitle = boundCounter
    ? (boundCounter.name || `Counter ${boundCounter.counterNumber}`)
    : config.title;
  const counterSubtitle = boundCounter
    ? `${boundCounter.counterCode || `C-${String(boundCounter.counterNumber || 1).padStart(2, '0')}`}${boundCounter.departmentName ? ` · ${boundCounter.departmentName}` : ''}`
    : config.subtitle;
  const dispenserTitle = boundDispenser
    ? (boundDispenser.name || boundDispenser.dispenserId || 'Ticket Dispenser')
    : config.title;
  const dispenserSubtitle = boundDispenser
    ? `${boundDispenser.dispenserId || ''}${boundDispenser.location ? ` · ${boundDispenser.location}` : ''}`
    : config.subtitle;
  const headerTitle = isDedicatedCounterLogin ? counterTitle : (isDedicatedDispenserLogin ? dispenserTitle : config.title);
  const headerSubtitle = isDedicatedCounterLogin ? counterSubtitle : (isDedicatedDispenserLogin ? dispenserSubtitle : config.subtitle);
  const verifyingLabel = component === 'dispenser' ? 'Verifying dispenser login link…' : 'Verifying counter login link…';
  const unavailableDefault = component === 'dispenser'
    ? 'This dispenser login link is unavailable.'
    : 'This counter login link is unavailable.';

  return (
    <div className={`theme-container dark-blue-theme${isDedicatedDeviceLogin ? ' counter-bound-login' : ''}`}>
      <div className="content-wrapper">
        <div className="login-header-theme">
          <div className="hospital-brand-theme">
            {hospitalLogo ? (
              <img
                src={hospitalLogo}
                alt="Organization Logo"
                className="hospital-logo-theme"
                onError={(e) => { e.target.style.display = 'none'; }}
              />
            ) : (
              <div className="hospital-logo-theme-icon">
                <Building2 size={20} />
              </div>
            )}
            <div className="hospital-info-theme">
              <h1 className="hospital-name-theme">
                {hospitalName}
              </h1>
            </div>
          </div>

          <div className="header-status-theme">
            <div className="status-indicator-theme online">
              <span className="status-dot-emerald">●</span>
              <span>System Online</span>
            </div>
            <div className="current-time-theme">
              {liveTime.toLocaleTimeString()}
            </div>
          </div>
        </div>

        <div className="login-card-container-theme">
          <div className="login-card-theme">
            <div className="login-card-header-theme">
              <div className="login-icon-circle-theme" style={{ borderColor: config.primaryColor }}>
                <HeaderIcon size={28} style={{ color: config.primaryColor }} />
              </div>
              <h2 className="login-title-theme">{headerTitle}</h2>
              <p className="login-subtitle-theme">{headerSubtitle}</p>
            </div>

            {linkStatus === 'loading' && (
              <div className="login-error-message-theme" style={{ background: 'rgba(2,132,199,0.12)', borderColor: 'rgba(2,132,199,0.35)', color: '#e0f2fe' }}>
                <RefreshCw size={16} className="login-spinner-theme" />
                <span>{verifyingLabel}</span>
              </div>
            )}

            {(linkStatus === 'unavailable' || error) && (
              <div className="login-error-message-theme">
                <AlertCircle size={16} />
                <span>{error || unavailableDefault}</span>
              </div>
            )}

            {showLoginForm && linkStatus !== 'unavailable' && (
              <form onSubmit={handleSubmit} className="login-form-theme">
                {isDedicatedCounterLogin && boundCounter && (
                  <div className="login-form-group-theme">
                    <label className="login-field-label">Assigned Counter</label>
                    <div className="login-input-container-theme">
                      <Monitor size={16} className="login-input-icon-theme" />
                      <input
                        type="text"
                        readOnly
                        value={`${boundCounter.name || `Counter ${boundCounter.counterNumber}`} (${boundCounter.counterCode || `C-${String(boundCounter.counterNumber || 1).padStart(2, '0')}`})`}
                        className="login-input-theme"
                        aria-label="Assigned counter identity"
                      />
                    </div>
                  </div>
                )}

                {isDedicatedDispenserLogin && boundDispenser && (
                  <div className="login-form-group-theme">
                    <label className="login-field-label">Assigned Dispenser</label>
                    <div className="login-input-container-theme">
                      <Ticket size={16} className="login-input-icon-theme" />
                      <input
                        type="text"
                        readOnly
                        value={`${boundDispenser.name || 'Dispenser'} (${boundDispenser.dispenserId || ''})`}
                        className="login-input-theme"
                        aria-label="Assigned dispenser identity"
                      />
                    </div>
                  </div>
                )}

                <div className="login-form-group-theme">
                  <label className="login-field-label">Username</label>
                  <div className="login-input-container-theme">
                    <User size={16} className="login-input-icon-theme" />
                    <input
                      type="text"
                      name="username"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder={config.placeholder || 'Enter your username'}
                      required
                      autoFocus
                      disabled={loading || linkStatus === 'loading'}
                      className="login-input-theme"
                      autoComplete="username"
                    />
                  </div>
                </div>

                <div className="login-form-group-theme">
                  <label className="login-field-label">Password</label>
                  <div className="login-input-container-theme">
                    <Lock size={16} className="login-input-icon-theme" />
                    <input
                      type={showPassword ? 'text' : 'password'}
                      name="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Enter your password"
                      required
                      disabled={loading || linkStatus === 'loading'}
                      className="login-input-theme"
                      autoComplete="current-password"
                    />
                    <button
                      type="button"
                      className="btn-toggle-password"
                      onClick={() => setShowPassword(!showPassword)}
                      title={showPassword ? 'Hide password' : 'Show password'}
                    >
                      {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  className="login-submit-btn-theme"
                  disabled={loading || !username || !password || linkStatus === 'loading'}
                >
                  {loading ? (
                    <>
                      <RefreshCw size={16} className="login-spinner-theme" />
                      <span>Signing In...</span>
                    </>
                  ) : (
                    <>
                      <LogIn size={16} />
                      <span>Sign In</span>
                    </>
                  )}
                </button>

                {!isDedicatedDeviceLogin && (
                  <button
                    type="button"
                    className="login-forgot-link"
                    onClick={() => { setError(''); setShowRecovery(true); }}
                  >
                    Forgot username or password?
                  </button>
                )}
              </form>
            )}
          </div>
        </div>

        {showRecovery && (
          <AccountRecoveryDialog
            onClose={() => setShowRecovery(false)}
            onRecovered={(recoveredUsername) => { setUsername(recoveredUsername); setPassword(''); }}
          />
        )}

        <div className="login-footer-theme">
          <div className="footer-content-theme">
            <div className="system-info-theme">
              {hospitalName === 'Queue Management System' ? hospitalName : `${hospitalName} • Queue Management System`}
            </div>
            <div className="login-component-badge-theme">
              <ShieldCheck size={13} />
              <span>Terminal: <strong>{
                isDedicatedCounterLogin ? 'Counter Station'
                  : (isDedicatedDispenserLogin ? 'Ticket Dispenser' : config.title)
              }</strong></span>
            </div>
          </div>
          {/* Dedicated device links intentionally omit Admin login / role selector / other-device navigation */}
        </div>
      </div>
    </div>
  );
};

export default UniversalLogin;
