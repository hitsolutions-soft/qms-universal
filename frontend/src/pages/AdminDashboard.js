import React, { useState, useEffect, useRef } from 'react';
import TicketRegister from '../components/TicketRegister';
import PendingQueueClear from '../components/PendingQueueClear';
import { useNavigate, useLocation } from 'react-router-dom';
import {
  Home,
  ListOrdered,
  Building2,
  Monitor,
  Users,
  BarChart3,
  Network,
  Settings,
  Ticket,
  Tv,
  PanelLeftClose,
  PanelLeft,
  Maximize2,
  Minimize2,
  RefreshCw,
  ChevronDown,
  LogOut,
  Loader2,
  AlertCircle,
  ShieldCheck
} from 'lucide-react';
import { useSocket } from '../context/SocketContext';
import { adminService } from '../services/adminService';
import { displayService } from '../services/displayService';
import { useAuth } from '../context/AuthContext';
import { useSettings } from '../context/SettingsContext';
import { useAppearance } from '../context/AppearanceContext';
import { authService } from '../services/authService';
import AppearanceSelector, { ADMIN_APPEARANCE_OPTIONS } from '../components/AppearanceSelector';
import CounterControl from '../components/CounterControl';
import DepartmentManagement from '../components/DepartmentManagement';
import CounterManagement from '../components/CounterManagement';
import SystemSettings from '../components/settings/SystemSettings';
import ReportsTab from '../components/ReportsTab';
import UserManagement from '../components/UserManagement';
import ConnectionCenter from '../components/ConnectionCenter';
import DispenserManagement from '../components/DispenserManagement';
import DisplayManagement from '../components/DisplayManagement';
import TicketSequenceControl from '../components/TicketSequenceControl';
import { openExternalUrl } from '../utils/openExternalUrl';
import { useTranslation } from '../utils/i18n';
import DashboardView from '../components/dashboard/DashboardView';
import '../styles/AdminDashboard.css';

/** Legacy sidebar keys → Settings tabs (consolidated into Settings & Maintenance). */
const MAINTENANCE_REDIRECT_TABS = new Set(['maintenance', 'reset-system', 'reset', 'system-reset']);
const FEEDBACK_REDIRECT_TABS = new Set(['feedback', 'feedback-management']);

// Isolated header clock so updating the displayed minute never re-renders the entire AdminDashboard tree
const AdminHeaderClock = React.memo(() => {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(new Date());
    }, 15000);
    return () => clearInterval(timer);
  }, []);
  return (
    <div className="current-time-theme">
      <span className="time-text">
        {now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true })}
      </span>
    </div>
  );
});

const AdminDashboardRenamed = ({ initialTab }) => {
  const socket = useSocket();
  const { user, logout } = useAuth();
  const { settings } = useSettings();
  const { t, dir, lang } = useTranslation();
  const {
    appearanceMode: adminAppearanceMode,
    resolvedAppearance: adminResolvedAppearance,
    setAppearance: setAdminAppearance,
    persistState: adminAppearancePersist,
    persistError: adminAppearanceError,
    isPreview: adminAppearancePreview
  } = useAppearance();
  const navigate = useNavigate();
  const location = useLocation();

  const [statsData, setStatsData] = useState({});
  const [departmentsList, setDepartmentsList] = useState([]);
  const [countersList, setCountersList] = useState([]);
  const [displaysList, setDisplaysList] = useState([]);
  const [activityLogs, setActivityLogs] = useState([]);
  const [currentActiveTab, setCurrentActiveTab] = useState(() => {
    try {
      let hashQuery = '';
      if (typeof window !== 'undefined' && window.location.hash && window.location.hash.includes('?')) {
        hashQuery = window.location.hash.split('?')[1];
      }
      const hashParams = new URLSearchParams(hashQuery);
      const searchParams = new URLSearchParams(location.search || (typeof window !== 'undefined' ? window.location.search : ''));
      const tabParam = hashParams.get('tab') || searchParams.get('tab');
      if (tabParam) {
        if (MAINTENANCE_REDIRECT_TABS.has(tabParam)) {
          try {
            sessionStorage.setItem('qms_settings_tab', 'maintenance');
          } catch (e) {}
          return 'settings';
        }
        if (FEEDBACK_REDIRECT_TABS.has(tabParam)) {
          try {
            sessionStorage.setItem('qms_settings_tab', 'feedback');
          } catch (e) {}
          return 'settings';
        }
        return tabParam;
      }
    } catch (e) {}
    if (location.pathname.includes('queue-control') || location.pathname.includes('queue')) {
      return 'queue-control';
    }
    if (location.pathname.includes('screens') || location.pathname.includes('connections')) {
      return 'connections';
    }
    if (location.pathname.includes('users') || location.pathname.includes('user-management')) {
      return 'users';
    }
    return initialTab || 'dashboard';
  });

  // Handle browser Back / Forward (popstate & hashchange) navigation while preserving parameters
  useEffect(() => {
    try {
      if (!window.history.state || !window.history.state.tab) {
        window.history.replaceState({ tab: currentActiveTab }, '', window.location.href);
      }
    } catch (e) {}

    const handlePopState = (event) => {
      try {
        let hashQuery = '';
        if (window.location.hash && window.location.hash.includes('?')) {
          hashQuery = window.location.hash.split('?')[1];
        }
        const hashParams = new URLSearchParams(hashQuery);
        const searchParams = new URLSearchParams(window.location.search);
        const tabParam = event?.state?.tab || hashParams.get('tab') || searchParams.get('tab');
        if (tabParam) {
          if (FEEDBACK_REDIRECT_TABS.has(tabParam)) {
            try { sessionStorage.setItem('qms_settings_tab', 'feedback'); } catch (e) {}
            setCurrentActiveTab('settings');
          } else if (MAINTENANCE_REDIRECT_TABS.has(tabParam)) {
            try { sessionStorage.setItem('qms_settings_tab', 'maintenance'); } catch (e) {}
            setCurrentActiveTab('settings');
          } else {
            setCurrentActiveTab(tabParam);
          }
        } else if (location.pathname.includes('users')) {
          setCurrentActiveTab('users');
        } else if (location.pathname.includes('queue')) {
          setCurrentActiveTab('queue-control');
        } else if (location.pathname.includes('screens') || location.pathname.includes('connections')) {
          setCurrentActiveTab('connections');
        } else {
          setCurrentActiveTab(initialTab || 'dashboard');
        }
      } catch (e) {}
    };

    window.addEventListener('popstate', handlePopState);
    window.addEventListener('hashchange', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener('hashchange', handlePopState);
    };
  }, [initialTab, location.pathname, currentActiveTab]);

  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState('connected'); // 'connected' | 'reconnecting' | 'disconnected'
  const [serverError, setServerError] = useState(null);
  const [sectionErrors, setSectionErrors] = useState({ departments: null, counters: null });
  const [lastSyncedAt, setLastSyncedAt] = useState(new Date());

  const [isSidebarMinimized, setIsSidebarMinimized] = useState(() => {
    return localStorage.getItem('qms_sidebar_collapsed') === 'true';
  });
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showProfileMenu, setShowProfileMenu] = useState(false);
  const [logoError, setLogoError] = useState(false);

  const profileBoxRef = useRef(null);
  const debounceTimerRef = useRef(null);
  const fetchSequenceRef = useRef(0);
  const activeTabRef = useRef(currentActiveTab);
  activeTabRef.current = currentActiveTab;

  const themeConfig = settings?.themes || {};
  const textFontFamily = themeConfig.fontFamily || "'Segoe UI', system-ui, -apple-system, BlinkMacSystemFont, Roboto, Helvetica, Arial, sans-serif";

  const hospitalTitle = settings?.hospitalName?.trim() || 'Queue Management System';
  const hospitalLogoRaw = settings?.hospitalLogo || '';
  const baseUrl = typeof window !== 'undefined'
    ? `${window.location.protocol}//${window.location.host}`
    : (process.env.REACT_APP_SOCKET_URL || 'http://localhost:5200');
  const hospitalLogoImage = hospitalLogoRaw
    ? (hospitalLogoRaw.startsWith('http')
      ? hospitalLogoRaw
      : `${baseUrl}${hospitalLogoRaw}`)
    : '';

  useEffect(() => {
    setLogoError(false);
  }, [hospitalLogoRaw]);

  // Close profile dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (profileBoxRef.current && !profileBoxRef.current.contains(e.target)) {
        setShowProfileMenu(false);
      }
    };
    if (showProfileMenu) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showProfileMenu]);

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, []);

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(err => {
        console.error('Fullscreen request error:', err);
      });
    } else {
      if (document.exitFullscreen) {
        document.exitFullscreen().catch(err => {
          console.error('Fullscreen exit error:', err);
        });
      }
    }
  };

  const toggleSidebar = () => {
    if (window.innerWidth <= 1024) {
      setIsMobileSidebarOpen(prev => !prev);
    } else {
      setIsSidebarMinimized(prev => {
        const next = !prev;
        localStorage.setItem('qms_sidebar_collapsed', next.toString());
        return next;
      });
    }
  };

  // Auth Access check
  useEffect(() => {
    const validateAccess = async () => {
      if (!authService.isAuthenticated()) {
        navigate('/login/admin');
        return;
      }

      const currentUser = authService.getCurrentUser();
      if (!currentUser || currentUser.role !== 'admin') {
        navigate('/login/admin');
        return;
      }
    };

    validateAccess();
    if (location.pathname.includes('queue-control') || location.pathname.includes('queue')) {
      setCurrentActiveTab('queue-control');
    }
    document.body.style.fontFamily = textFontFamily;
  }, [user, location, navigate, textFontFamily]);

  // Authoritative Database Fetch (No client-side guesswork)
  const fetchDashboardData = async (isManual = false) => {
    const seq = ++fetchSequenceRef.current;
    let fetchErrorDetected = false;
    try {
      if (isManual) setIsSyncing(true);
      const [statsResponse, departmentsResponse, countersResponse, activitiesResponse, displaysResponse] = await Promise.all([
        adminService.getStats(isManual).catch(err => { console.error('Stats fetch err:', err); fetchErrorDetected = true; return null; }),
        adminService.getDepartments().catch(err => { console.error('Dept fetch err:', err); return { error: err.message || 'Failed to load department metrics' }; }),
        adminService.getCounters().catch(err => { console.error('Counters fetch err:', err); return { error: err.message || 'Failed to load counter status' }; }),
        adminService.getActivities().catch(err => { console.error('Activities fetch err:', err); return null; }),
        displayService.getAllDisplays().catch(err => { console.error('Displays fetch err:', err); return null; }),
      ]);

      // Guard: Discard stale response if a newer fetch was initiated
      if (seq !== fetchSequenceRef.current) {
        return;
      }

      if (statsResponse !== null) {
        setStatsData(statsResponse || {});
      }

      if (departmentsResponse !== null && !departmentsResponse.error) {
        setDepartmentsList(Array.isArray(departmentsResponse) ? departmentsResponse : []);
        setSectionErrors(prev => ({ ...prev, departments: null }));
      } else if (departmentsResponse?.error) {
        setSectionErrors(prev => ({ ...prev, departments: departmentsResponse.error }));
      }

      if (countersResponse !== null && !countersResponse.error) {
        setCountersList(Array.isArray(countersResponse) ? countersResponse : []);
        setSectionErrors(prev => ({ ...prev, counters: null }));
      } else if (countersResponse?.error) {
        setSectionErrors(prev => ({ ...prev, counters: countersResponse.error }));
      }

      if (displaysResponse !== null) {
        const parsedDisplays = displaysResponse?.displays || (Array.isArray(displaysResponse) ? displaysResponse : []);
        setDisplaysList(parsedDisplays);
      }
      if (activitiesResponse !== null) {
        setActivityLogs(Array.isArray(activitiesResponse) ? activitiesResponse.slice(0, 5) : []);
      }

      if (fetchErrorDetected || statsResponse === null) {
        setServerError('Database connection or API endpoint unavailable');
      } else {
        setServerError(null);
        setLastSyncedAt(new Date());
      }
    } catch (error) {
      if (seq !== fetchSequenceRef.current) return;
      console.error('❌ Error loading dashboard data:', error);
      setServerError(error.message || 'Failed to connect to backend server');
    } finally {
      if (seq === fetchSequenceRef.current) {
        setIsInitialLoading(false);
        if (isManual) {
          setTimeout(() => setIsSyncing(false), 400);
        }
      }
    }
  };

  // Debounced State Synchronization on Socket Events (skip redundant 5-endpoint storms on unrelated tabs)
  const triggerDebouncedSync = () => {
    const tab = activeTabRef.current;
    const isDashboardConsumerTab = tab === 'dashboard' || tab === 'counters';
    if (!isDashboardConsumerTab) return;
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = setTimeout(() => {
      fetchDashboardData(false);
    }, 400);
  };

  useEffect(() => {
    if (currentActiveTab === 'dashboard' || currentActiveTab === 'counters') {
      fetchDashboardData(false);
    }
  }, [currentActiveTab]);

  useEffect(() => {
    window.__triggerDashboardFetch = (isManual = false) => fetchDashboardData(isManual);
    return () => {
      delete window.__triggerDashboardFetch;
    };
  }, []);

  // Automatic recovery when serverError is active
  useEffect(() => {
    if (!serverError) return;
    const retryTimer = setTimeout(() => {
      fetchDashboardData(false);
    }, 4000);
    return () => clearTimeout(retryTimer);
  }, [serverError]);

  // Window-level database status events
  useEffect(() => {
    const handleWindowDbStatus = (e) => {
      if (e?.detail?.connected) {
        setServerError(null);
        setConnectionStatus('connected');
        fetchDashboardData(true);
      }
    };
    window.addEventListener('qms:database-status', handleWindowDbStatus);
    window.addEventListener('qms:connection-status', handleWindowDbStatus);
    return () => {
      window.removeEventListener('qms:database-status', handleWindowDbStatus);
      window.removeEventListener('qms:connection-status', handleWindowDbStatus);
    };
  }, []);

  // Socket Lifecycle & Real-Time Event Subscriptions
  useEffect(() => {
    fetchDashboardData(false);

    if (socket) {
      // Connection events
      const handleConnect = () => {
        setConnectionStatus('connected');
        setServerError(null);
        fetchDashboardData(true);
      };

      const handleDisconnect = () => {
        setConnectionStatus('reconnecting');
      };

      const handleConnectError = () => {
        setConnectionStatus('reconnecting');
      };

      const handleDbReconnected = () => {
        setServerError(null);
        setConnectionStatus('connected');
        fetchDashboardData(true);
      };

      const handleDbStatus = (data) => {
        if (data?.connected) {
          setServerError(null);
          setConnectionStatus('connected');
          fetchDashboardData(true);
        } else {
          setServerError('Database temporarily offline. Attempting automatic recovery...');
        }
      };

      socket.on('connect', handleConnect);
      socket.on('reconnect', handleConnect);
      socket.on('disconnect', handleDisconnect);
      socket.on('connect_error', handleConnectError);
      socket.on('database-reconnected', handleDbReconnected);
      socket.on('database-status', handleDbStatus);

      if (socket.connected) {
        setConnectionStatus('connected');
      }

      // Comprehensive Real-Time Queue & System Events
      const realtimeEvents = [
        'ticket-generated',
        'new-ticket',
        'token-called',
        'ticket-called',
        'token-serving',
        'ticket-serving',
        'token-completed',
        'ticket-completed',
        'token-recalled',
        'ticket-recalled',
        'ticket-skipped',
        'token-skipped',
        'ticket-cancelled',
        'token-cancelled',
        'ticket-held',
        'token-held',
        'ticket-resumed',
        'token-transferred',
        'counter-created',
        'counter-updated',
        'counter-deleted',
        'counter-status-changed',
        'department-created',
        'department-updated',
        'department-deleted',
        'queue-count-updated',
        'queue-updated',
        'system-reset',
        'all-data-deleted',
        'settings-updated'
      ];

      realtimeEvents.forEach(evt => socket.on(evt, triggerDebouncedSync));

      // Periodic sanity sync (every 30 seconds)
      const refreshInterval = setInterval(() => {
        fetchDashboardData(false);
      }, 30000);

      return () => {
        clearInterval(refreshInterval);
        if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
        socket.off('connect', handleConnect);
        socket.off('reconnect', handleConnect);
        socket.off('disconnect', handleDisconnect);
        socket.off('connect_error', handleConnectError);
        socket.off('database-reconnected', handleDbReconnected);
        socket.off('database-status', handleDbStatus);
        realtimeEvents.forEach(evt => socket.off(evt, triggerDebouncedSync));
      };
    } else {
      const refreshInterval = setInterval(() => {
        fetchDashboardData(false);
      }, 30000);
      return () => clearInterval(refreshInterval);
    }
  }, [socket]);

  const handleUserLogout = () => {
    logout();
  };

  const openExternalComponent = (component, path) => {
    const windowBaseUrl = window.location.href.split('#')[0];
    const fullUrl = `${windowBaseUrl}#${path}`;
    openExternalUrl(fullUrl, '_blank', 'noopener,noreferrer,width=1200,height=800');
  };

  const renderCurrentTabContent = () => {
    switch (currentActiveTab) {
      case 'dashboard':
        return (
          <DashboardView
            statistics={statsData}
            departments={departmentsList}
            counters={countersList}
            displays={displaysList}
            activities={activityLogs}
            loading={isInitialLoading}
            isSyncing={isSyncing}
            serverError={serverError}
            sectionErrors={sectionErrors}
            hospitalName={hospitalTitle}
            onManualRefresh={() => fetchDashboardData(true)}
          />
        );
      case 'queue-control':
      case 'counter-control':
        return <CounterControl standalone={false} />;
      case 'departments':
      case 'department':
      case 'department-management':
        return <DepartmentManagement />;
      case 'counters':
        return <CounterManagement counters={countersList} />;
      case 'reports':
        return <ReportsTab />;
      case 'feedback':
      case 'feedback-management':
        // Separate Feedback page removed — questionnaire config consolidated into Settings > Feedback
        try {
          sessionStorage.setItem('qms_settings_tab', 'feedback');
        } catch (e) {}
        return <SystemSettings />;
      case 'settings':
        return <SystemSettings />;
      case 'users':
        return <UserManagement />;
      case 'maintenance':
      case 'reset-system':
      case 'reset':
      case 'system-reset':
        // Duplicate nav removed — unique reset/backup safeguards live in Settings > Maintenance
        try {
          sessionStorage.setItem('qms_settings_tab', 'maintenance');
        } catch (e) {}
        return <SystemSettings />;
      case 'connections':
        return <ConnectionCenter />;
      case 'dispenser':
      case 'dispensers':
        return <DispenserManagement />;
      case 'waiting':
      case 'displays':
      case 'display-management':
        return <DisplayManagement />;
      default:
        return null;
    }
  };

  const navigationGroups = [
    {
      group: lang === 'ur' ? 'آپریشنز' : 'OPERATIONS',
      items: [
        { key: 'dashboard', icon: Home, label: t('nav.overview') },
        { key: 'queue-control', icon: ListOrdered, label: lang === 'ur' ? 'قطار کنٹرول' : 'Queue Control' },
        { key: 'departments', icon: Building2, label: t('nav.departments') },
        { key: 'counters', icon: Monitor, label: t('nav.counters') }
      ]
    },
    {
      group: lang === 'ur' ? 'ڈسپلے اور آلات' : 'DISPLAYS & DEVICES',
      items: [
        { key: 'connections', icon: Network, label: lang === 'ur' ? 'اسکرین کنکشنز' : 'Screen Connections' },
        { key: 'dispenser', icon: Ticket, label: t('nav.dispensers') },
        { key: 'waiting', icon: Tv, label: t('nav.displays') }
      ]
    },
    {
      group: lang === 'ur' ? 'انتظامیہ' : 'ADMINISTRATION',
      items: [
        { key: 'users', icon: Users, label: t('nav.users') },
        { key: 'reports', icon: BarChart3, label: t('nav.reports') },
        { key: 'settings', icon: Settings, label: t('nav.settings') }
      ]
    }
  ];

  return (
    <div
      className="admin-panel-theme"
      dir={dir}
      data-qms-appearance={adminResolvedAppearance}
      data-qms-appearance-mode={adminAppearanceMode}
      data-qms-appearance-preview={adminAppearancePreview ? 'true' : 'false'}
    >
      <div className="admin-content-wrapper">
        {/* Compact Shared Header Bar (56px) */}
        <header className="admin-header-theme">
          <div className="header-left-group">
            <button
              className="sidebar-toggle-btn"
              onClick={toggleSidebar}
              title={isSidebarMinimized ? "Expand Sidebar" : "Collapse Sidebar"}
              aria-label="Toggle navigation menu"
            >
              {isSidebarMinimized ? <PanelLeft size={18} /> : <PanelLeftClose size={18} />}
            </button>

            <div className="hospital-brand-theme">
              {hospitalLogoImage && !logoError ? (
                <img
                  src={hospitalLogoImage}
                  alt="Organization Logo"
                  className="hospital-logo-theme"
                  onError={() => setLogoError(true)}
                />
              ) : (
                <div className="hospital-logo-theme-icon" aria-label="Organization Emblem">
                  <Building2 size={20} color="#0284c7" aria-hidden="true" />
                </div>
              )}
              <div className="hospital-info-theme">
                <h1 className="hospital-name-theme">{hospitalTitle}</h1>
              </div>
            </div>
          </div>

          <div className="header-status-theme">
            {/* Real-time Connection Status Indicator */}
            {serverError || connectionStatus === 'disconnected' ? (
              <button
                className="status-indicator-theme status-offline btn-status-action"
                onClick={() => fetchDashboardData(true)}
                title={serverError ? `${serverError} — Click to retry connection` : "LAN connection lost to server — Click to retry"}
              >
                <AlertCircle size={14} />
                <span>Disconnected</span>
              </button>
            ) : connectionStatus === 'connected' ? (
              socket.isCloudOnline ? (
                <div className="status-indicator-theme status-online" title="LAN operational & local queue active (does not indicate Head Office connectivity)">
                  <span className="pulse-indicator-dot"></span>
                  <span>Online</span>
                </div>
              ) : (
                <div 
                  className="status-indicator-theme status-lan-only" 
                  style={{ 
                    background: 'rgba(245, 158, 11, 0.15)', 
                    color: '#d97706', 
                    border: '1px solid rgba(245, 158, 11, 0.3)', 
                    display: 'inline-flex', 
                    alignItems: 'center', 
                    gap: '6px', 
                    padding: '4px 10px', 
                    borderRadius: '20px', 
                    fontSize: '0.8rem', 
                    fontWeight: 600 
                  }} 
                  title="Local PostgreSQL is authoritative. Operations running offline. Cloud sync paused."
                >
                  <span className="pulse-indicator-dot" style={{ background: '#f59e0b', boxShadow: '0 0 8px rgba(245, 158, 11, 0.6)' }}></span>
                  <span>Offline (LAN OK)</span>
                </div>
              )
            ) : (
              <div className="status-indicator-theme status-reconnecting" title="Reconnecting to central server...">
                <Loader2 size={14} className="spin-icon" />
                <span>Reconnecting...</span>
              </div>
            )}

            {/* Refresh Action */}
            <button
              className={`btn-header-action ${isSyncing ? 'syncing' : ''}`}
              onClick={() => fetchDashboardData(true)}
              title="Refresh live data"
              disabled={isSyncing}
            >
              <RefreshCw size={14} className={isSyncing ? 'spin-icon' : ''} />
              <span>{isSyncing ? 'Refreshing...' : 'Refresh'}</span>
            </button>

            {/* Full Screen Toggle */}
            <button
              className="btn-header-action"
              onClick={toggleFullscreen}
              title={isFullscreen ? "Exit Full Screen" : "Full Screen"}
            >
              {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              <span>{isFullscreen ? "Exit" : "Full Screen"}</span>
            </button>

            {/* Time without seconds in 12-hour AM/PM format (isolated to prevent dashboard re-renders) */}
            <AdminHeaderClock />

            {/* Consolidated Ticket Sequence Control + Preserved Admin Queue Utilities (Admin Only) */}
            {user?.role === 'admin' && (
              <>
                <TicketSequenceControl />
                <TicketRegister />
                <PendingQueueClear />
              </>
            )}

            {/* Profile Menu in Top Header */}
            <div className="header-profile-box" ref={profileBoxRef}>
              <button
                type="button"
                className="header-user-btn"
                onClick={() => setShowProfileMenu(!showProfileMenu)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setShowProfileMenu(prev => !prev);
                  }
                }}
                aria-haspopup="true"
                aria-expanded={showProfileMenu}
                aria-label={`User menu for ${user?.username || user?.name || 'Administrator'}`}
                title={user?.username || user?.name || 'User'}
              >
                <div className="header-user-avatar">
                  {user?.username ? user.username.charAt(0).toUpperCase() : (user?.name ? user.name.charAt(0).toUpperCase() : 'U')}
                </div>
                <div className="header-user-meta">
                  <span className="header-user-name">{user?.username || user?.name || 'User'}</span>
                </div>
                <ChevronDown size={13} className={`caret-icon ${showProfileMenu ? 'rotated' : ''}`} />
              </button>

              {showProfileMenu && (
                <div className="user-dropdown header-dropdown" role="menu" aria-label="User actions">
                  <div className="dropdown-user-header">
                    <div className="dropdown-user-title">
                      <ShieldCheck size={14} className="user-role-icon" />
                      <strong>{user?.username || user?.name || 'User'}</strong>
                    </div>
                    <small>{user?.role === 'admin' ? 'Administrator' : (user?.role ? user.role.charAt(0).toUpperCase() + user.role.slice(1) : 'Administrator')}</small>
                  </div>
                  <div className="dropdown-divider"></div>
                  <AppearanceSelector
                    idPrefix="admin-appearance"
                    options={ADMIN_APPEARANCE_OPTIONS}
                    value={adminAppearanceMode}
                    onChange={setAdminAppearance}
                    persistState={adminAppearancePersist}
                    persistError={adminAppearanceError}
                    isPreview={adminAppearancePreview}
                  />
                  <div className="dropdown-divider"></div>
                  <button
                    type="button"
                    className="dropdown-item logout"
                    onClick={handleUserLogout}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleUserLogout();
                      }
                    }}
                    role="menuitem"
                    style={{ width: '100%', background: 'transparent', border: 'none', textAlign: 'left', font: 'inherit' }}
                  >
                    <LogOut size={14} />
                    <span>Logout</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Backdrop for Mobile Sidebar Drawer */}
        {isMobileSidebarOpen && (
          <div
            className="admin-sidebar-backdrop"
            onClick={() => setIsMobileSidebarOpen(false)}
          />
        )}

        {/* Dashboard Workspace */}
        <div className={`admin-main-content ${isSidebarMinimized ? 'sidebar-collapsed' : ''}`}>
          {/* Dark Navy Sidebar (~240px) */}
          <aside className={`admin-sidebar ${isSidebarMinimized ? 'minimized' : ''} ${isMobileSidebarOpen ? 'mobile-open' : ''}`}>
            <nav className="navigation-menu" aria-label="Main Navigation">
              {navigationGroups.map((group, gIdx) => (
                <div key={gIdx} className="nav-group-section">
                  {!isSidebarMinimized && (
                    <div className="nav-group-heading">{group.group}</div>
                  )}
                  {group.items.map(({ key, icon: IconComponent, label, isLink, isReset }) => {
                    const isActive = currentActiveTab === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        className={`menu-item ${isActive ? 'active' : ''} ${isReset ? 'menu-item-danger' : ''}`}
                        onClick={() => {
                          if (isLink) {
                            openExternalComponent(key, isLink);
                          } else {
                            setCurrentActiveTab(key);
                            try {
                              const hash = window.location.hash || '#/admin';
                              const [hashPath, hashQueryStr] = hash.split('?');
                              const hashParams = new URLSearchParams(hashQueryStr || '');
                              hashParams.set('tab', key);

                              const searchParams = new URLSearchParams(window.location.search);
                              if (searchParams.has('tab')) {
                                searchParams.set('tab', key);
                              }
                              const newSearchStr = searchParams.toString() ? `?${searchParams.toString()}` : '';
                              const newHashStr = `${hashPath}?${hashParams.toString()}`;
                              const newUrl = `${window.location.pathname}${newSearchStr}${newHashStr}`;
                              window.history.pushState({ tab: key }, '', newUrl);
                            } catch (e) {}
                          }
                          if (window.innerWidth <= 1024) {
                            setIsMobileSidebarOpen(false);
                          }
                        }}
                        title={isSidebarMinimized ? label : ''}
                        data-tooltip={label}
                      >
                        <IconComponent size={18} className="menu-icon" />
                        <span className={`menu-label ${isSidebarMinimized ? 'hidden' : ''}`}>{label}</span>
                        {isActive && !isSidebarMinimized && <span className="active-pill-dot"></span>}
                      </button>
                    );
                  })}
                </div>
              ))}
            </nav>
          </aside>

          {/* Main Content View */}
          <main className="admin-content-area" id="admin-main-content">
            <div className="tab-content">
              {renderCurrentTabContent()}
            </div>
          </main>
        </div>
      </div>
    </div>
  );
};

export default AdminDashboardRenamed;

