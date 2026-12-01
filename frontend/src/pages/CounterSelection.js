import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { adminService } from '../services/adminService';
import { authService } from '../services/authService';
import { useSettings } from '../context/SettingsContext';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../context/SocketContext';
import {
  Building2,
  Monitor,
  CheckCircle2,
  Clock,
  ArrowRight,
  LogOut,
  User,
  Ticket,
  Activity,
  AlertCircle,
  Wifi,
  WifiOff,
  RefreshCw
} from 'lucide-react';
import '../styles/CounterSelection.css';

const CounterSelection = () => {
  const navigate = useNavigate();
  const { settings } = useSettings();
  const { user, logout } = useAuth();
  const { socket } = useSocket();
  const [countersList, setCountersList] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isUnavailable, setIsUnavailable] = useState(false);
  const [currentTime, setCurrentTime] = useState(new Date().toLocaleTimeString());
  const retryTimerRef = useRef(null);

  const hospitalTitle = settings?.hospitalName || 'Queue Management System';

  const fetchCountersData = useCallback(async (isAutoRetry = false) => {
    try {
      if (!isAutoRetry) setIsLoading(true);
      const countersResponse = await adminService.getCounters();
      const currentUserData = authService.getCurrentUser() || user;
      let userAccessibleCounters = Array.isArray(countersResponse) ? countersResponse : [];

      const assignedId = currentUserData?.counter_id ||
        currentUserData?.counterId ||
        currentUserData?.counter?.id ||
        currentUserData?.counter?._id ||
        (typeof currentUserData?.counter === 'string' ? currentUserData.counter : null);

      if (currentUserData?.role !== 'admin' && assignedId) {
        userAccessibleCounters = userAccessibleCounters.filter(counter =>
          String(counter._id || counter.id) === String(assignedId)
        );
        // Assigned operators skip the picker and go straight to their console
        if (userAccessibleCounters.length === 1) {
          const only = userAccessibleCounters[0];
          navigate(`/counter/${only.id || only._id}`, { replace: true });
          return;
        }
      }

      setCountersList(userAccessibleCounters);
      setIsUnavailable(false);
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    } catch (error) {
      console.warn('Error loading counters (will retry automatically):', error?.message || error);
      setIsUnavailable(true);
      // Auto-retry in 4 seconds
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = setTimeout(() => {
        fetchCountersData(true);
      }, 4000);
    } finally {
      setIsLoading(false);
    }
  }, [user, navigate]);

  useEffect(() => {
    fetchCountersData();
    const interval = setInterval(() => {
      setCurrentTime(new Date().toLocaleTimeString());
    }, 1000);

    const handleWindowDbStatus = (e) => {
      if (e?.detail?.connected) {
        fetchCountersData(true);
      }
    };

    window.addEventListener('qms:database-status', handleWindowDbStatus);
    window.addEventListener('qms:connection-status', handleWindowDbStatus);

    return () => {
      clearInterval(interval);
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      window.removeEventListener('qms:database-status', handleWindowDbStatus);
      window.removeEventListener('qms:connection-status', handleWindowDbStatus);
    };
  }, [fetchCountersData]);

  useEffect(() => {
    if (!socket) return;
    const onDbReconnected = () => fetchCountersData(true);
    const onDbStatus = (data) => {
      if (data?.connected) fetchCountersData(true);
    };

    socket.on('database-reconnected', onDbReconnected);
    socket.on('database-status', onDbStatus);
    return () => {
      socket.off('database-reconnected', onDbReconnected);
      socket.off('database-status', onDbStatus);
    };
  }, [socket, fetchCountersData]);

  const handleCounterSelection = (counter) => {
    const counterId = counter._id || counter.id;
    navigate(`/counter/${counterId}`);
  };

  const handleUserLogout = () => {
    if (logout) logout();
    else authService.logout();
  };

  const renderStatusPill = (status) => {
    const s = (status || 'active').toLowerCase();
    if (s === 'active' || s === 'available' || s === 'online') {
      return (
        <span className="counter-sel-status-pill status-ready">
          <span className="status-dot-emerald"></span> READY
        </span>
      );
    }
    if (s === 'busy' || s === 'serving') {
      return (
        <span className="counter-sel-status-pill status-busy">
          <span className="status-dot-emerald pulse"></span> SERVING
        </span>
      );
    }
    if (s === 'break') {
      return (
        <span className="counter-sel-status-pill status-break">
          <span className="status-dot-amber"></span> ON BREAK
        </span>
      );
    }
    return (
      <span className="counter-sel-status-pill status-offline">
        <span className="status-dot-rose"></span> OFFLINE
      </span>
    );
  };

  const operatorName = user?.name || user?.username || 'Counter Operator';
  const operatorRole = user?.role ? user.role.toUpperCase() : 'STAFF';

  if (isLoading) {
    return (
      <div className="counter-selection-page">
        <div className="selection-loading-box">
          <div className="btn-spinner" style={{ width: 36, height: 36, borderWidth: 3 }}></div>
          <p>Loading Active Counter Stations...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="counter-selection-page">
      {/* Top Header */}
      <header className="selection-header-bar">
        <div className="header-brand-group">
          <div className="brand-icon-box">
            <Building2 size={20} />
          </div>
          <div className="brand-text-wrap">
            <h1 className="brand-hospital-name">{hospitalTitle}</h1>
            <span className="brand-system-sub">Counter Station Selection</span>
          </div>
        </div>

        <div className="header-right-group">
          <div className="session-user-badge">
            <div className="user-icon-circle">
              <User size={14} />
            </div>
            <div className="user-meta-text">
              <span className="user-name">{operatorName}</span>
              <span className="user-role">{operatorRole}</span>
            </div>
          </div>

          <div className="system-online-pill">
            <Wifi size={13} color="#34d399" />
            <span>{currentTime}</span>
          </div>

          <button className="btn-header-logout" onClick={handleUserLogout} title="Sign Out">
            <LogOut size={14} />
            <span>Logout</span>
          </button>
        </div>
      </header>

      {/* Main Container */}
      <main className="selection-main-content">
        <div className="selection-title-strip">
          <h2>Select Your Assigned Counter</h2>
          <p>Choose an operational desk station below to launch the live queue management console.</p>
        </div>

        {isUnavailable && countersList.length > 0 && (
          <div
            style={{
              margin: '0 0 16px 0',
              padding: '12px 18px',
              backgroundColor: '#fffbeb',
              border: '1px solid #fde68a',
              borderRadius: '8px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
              color: '#92400e',
              fontSize: '13px',
              fontWeight: '500'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <WifiOff size={18} style={{ color: '#d97706', flexShrink: 0 }} />
              <span>
                <strong>Database Temporarily Unavailable:</strong> Showing cached counter stations snapshot. Automatically reconnecting...
              </span>
            </div>
            <button
              type="button"
              onClick={() => fetchCountersData()}
              style={{
                background: '#d97706',
                color: '#ffffff',
                border: 'none',
                borderRadius: '6px',
                padding: '6px 14px',
                cursor: 'pointer',
                fontSize: '12px',
                fontWeight: '600',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                flexShrink: 0
              }}
            >
              <RefreshCw size={13} />
              Retry Now
            </button>
          </div>
        )}

        {countersList.length > 0 ? (
          <div className="counters-grid-container">
            {countersList.map((counter) => {
              const counterId = counter._id || counter.id;
              const deptName = counter.department?.name || counter.departmentName || 'General Medicine';
              const currentTicketNumber = counter.currentTicket?.ticketNumber || counter.currentTicket;

              return (
                <div
                  key={counterId}
                  className="counter-station-card"
                  onClick={() => handleCounterSelection(counter)}
                >
                  <div className="station-card-head">
                    <span className="station-num-pill">
                      C-{counter.counterNumber?.toString().padStart(2, '0') || '01'}
                    </span>
                    {renderStatusPill(counter.status)}
                  </div>

                  <div className="station-card-body">
                    <h3 className="station-name">{counter.name || `Counter ${counter.counterNumber}`}</h3>
                    <span className="station-dept-tag">{deptName}</span>

                    {currentTicketNumber && (
                      <div className="station-ticket-banner">
                        <span className="serving-label">Now Serving:</span>
                        <strong className="serving-ticket-tag">{currentTicketNumber}</strong>
                      </div>
                    )}
                  </div>

                  <div className="station-card-foot">
                    <button className="btn-select-station">
                      <span>Open Console</span>
                      <ArrowRight size={14} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="selection-empty-state">
            {isUnavailable ? (
              <>
                <div className="empty-icon-wrap" style={{ background: '#fef3c7', color: '#d97706' }}>
                  <WifiOff size={36} />
                </div>
                <h3 style={{ color: '#92400e' }}>Temporarily Unavailable</h3>
                <p>
                  The database connection is temporarily interrupted. Counter stations cannot be loaded right now.
                  The system is actively reconnecting in the background...
                </p>
                <button
                  type="button"
                  className="btn-select-station"
                  onClick={() => fetchCountersData()}
                  style={{ marginTop: 12, display: 'inline-flex', alignItems: 'center', gap: 6 }}
                >
                  <RefreshCw size={14} /> Retry Connection
                </button>
              </>
            ) : (
              <>
                <div className="empty-icon-wrap">
                  <Monitor size={36} />
                </div>
                <h3>No Counter Stations Found</h3>
                <p>You currently do not have access to any counter stations or no counters have been configured yet.</p>
                <button className="btn-header-logout" onClick={handleUserLogout} style={{ marginTop: 12 }}>
                  <LogOut size={14} /> Logout
                </button>
              </>
            )}
          </div>
        )}
      </main>

      {/* Footer */}
      <footer className="selection-footer-bar">
        <span>{hospitalTitle === 'Queue Management System' ? hospitalTitle : `${hospitalTitle} • Queue Management System`}</span>
        <span>Secure Terminal Access</span>
      </footer>
    </div>
  );
};

export default CounterSelection;