import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Server,
  ShieldCheck,
  ShieldAlert,
  CheckCircle2,
  XCircle,
  Copy,
  Check,
  RefreshCw,
  Unlink,
  Radio,
  Clock,
  WifiOff,
  Activity,
  Database,
  ChevronDown,
  ChevronRight,
  AlertCircle,
  KeyRound,
  RotateCw,
  Lock,
  Building2,
  PauseCircle,
  Send,
  Link2,
  X
} from 'lucide-react';
import { useSettings } from '../../../context/SettingsContext';
import { useSocket } from '../../../context/SocketContext';
import { headOfficeService } from '../../../services/headOfficeService';
import './HeadOfficeSettings.css';

const ACTIVATION_CODE_PATTERN = /^ACT-[A-F0-9]{8}-[A-F0-9]{8}$/;

/**
 * Validate destination Head Office HTTPS URL on client.
 * Enforces HTTPS (loopback HTTP allowed only for isolated dev/test harnesses),
 * rejects embedded credentials (user:pass@) and URL fragments.
 */
export function validateServiceUrl(url) {
  if (!url || typeof url !== 'string' || !url.trim()) {
    return { valid: false, error: 'Head Office Portal HTTPS URL is required' };
  }
  const trimmed = url.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return { valid: false, error: 'Invalid URL format (e.g. https://headoffice.your-organization.org)' };
  }

  const isLoopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol === 'http:') {
    if (!isLoopback) {
      return { valid: false, error: 'Insecure HTTP is not permitted for Head Office. Please use HTTPS.' };
    }
  } else if (parsed.protocol !== 'https:') {
    return { valid: false, error: `Unsupported protocol '${parsed.protocol}'. Only HTTPS is permitted.` };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Embedded credentials (user:pass@) in Head Office URL are strictly forbidden.' };
  }

  if (parsed.hash) {
    return { valid: false, error: 'URL fragments (#...) are not permitted in Head Office URLs.' };
  }

  if (!parsed.hostname || parsed.hostname.length === 0) {
    return { valid: false, error: 'Head Office URL must contain a valid hostname.' };
  }

  return {
    valid: true,
    error: null,
    normalized: parsed.origin + parsed.pathname.replace(/\/+$/, '')
  };
}

export function validateActivationCodeInput(code) {
  if (!code || typeof code !== 'string' || !code.trim()) {
    return { valid: false, error: 'Head Office activation code is required.' };
  }
  const normalized = code.trim().toUpperCase().replace(/\s+/g, '');
  if (!ACTIVATION_CODE_PATTERN.test(normalized)) {
    return {
      valid: false,
      error: 'Expected format ACT-XXXXXXXX-XXXXXXXX (generated from Head Office Portal).'
    };
  }
  return { valid: true, error: null, normalized };
}

function formatRelativeTime(dateStr) {
  if (!dateStr) return '';
  const ts = new Date(dateStr).getTime();
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}

function formatTimestamp(dateStr) {
  if (!dateStr) return 'Never';
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return 'Never';
  const rel = formatRelativeTime(dateStr);
  return `${d.toLocaleString()}${rel ? ` (${rel})` : ''}`;
}

const HeadOfficeSettings = ({ addToast }) => {
  const { settings } = useSettings();
  const socket = useSocket();
  const defaultBranchName = settings?.hospitalName?.trim() || 'QMS Branch';

  const [config, setConfig] = useState(null);
  const [loading, setLoading] = useState(true);

  // Direct Connect Form state
  const [portalUrlInput, setPortalUrlInput] = useState('');
  const [activationCode, setActivationCode] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState(null);
  const [connectSuccess, setConnectSuccess] = useState(null);

  // Optional Pre-Issued Installation Credentials fallback
  const [showPreIssued, setShowPreIssued] = useState(false);
  const [preIssuedBranchId, setPreIssuedBranchId] = useState('');
  const [preIssuedInstallId, setPreIssuedInstallId] = useState('');
  const [preIssuedApiKey, setPreIssuedApiKey] = useState('');
  const [preIssuedIngestUrl, setPreIssuedIngestUrl] = useState('');
  const [provisioning, setProvisioning] = useState(false);

  // Action states
  const [testingConnection, setTestingConnection] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [syncingNow, setSyncingNow] = useState(false);
  const [togglingAutoSync, setTogglingAutoSync] = useState(false);

  // Credential Rotation Modal (accessible under Advanced)
  const [showRotateModal, setShowRotateModal] = useState(false);
  const [rotateMode, setRotateMode] = useState('activation_code'); // 'activation_code' | 'api_key'
  const [rotateApiKey, setRotateApiKey] = useState('');
  const [rotateActivationCode, setRotateActivationCode] = useState('');
  const [rotateVerifyBeforeCommit, setRotateVerifyBeforeCommit] = useState(true);
  const [rotating, setRotating] = useState(false);
  const [rotateError, setRotateError] = useState(null);

  // Disconnect Modal
  const [showDisconnectModal, setShowDisconnectModal] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  // Advanced Diagnostics & Blocked Outbox Queue
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [blockedEvents, setBlockedEvents] = useState([]);
  const [blockedTotal, setBlockedTotal] = useState(0);
  const [loadingBlocked, setLoadingBlocked] = useState(false);
  const [requeueingId, setRequeueingId] = useState(null);

  // Clipboard feedback
  const [copiedKey, setCopiedKey] = useState(null);
  const hydratedInitialRef = useRef(false);

  const notify = useCallback((msg, type = 'info', duration = 4000) => {
    if (addToast) addToast(msg, type, duration);
  }, [addToast]);

  const fetchConfig = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const data = await headOfficeService.getConfig();
      if (data && data.success) {
        setConfig(data);
        if (!hydratedInitialRef.current) {
          hydratedInitialRef.current = true;
          setPortalUrlInput(data.portalUrl || data.serviceUrl || '');
        }
      }
    } catch (err) {
      if (!silent) {
        notify(`Failed to load Head Office connection settings: ${err.message}`, 'error');
      }
    } finally {
      setLoading(false);
    }
  }, [notify]);

  const fetchBlockedEvents = useCallback(async () => {
    setLoadingBlocked(true);
    try {
      const res = await headOfficeService.getBlockedEvents(25, 0);
      if (res && res.success) {
        setBlockedEvents(Array.isArray(res.items) ? res.items : []);
        setBlockedTotal(Number(res.total || 0));
      }
    } catch (_) {
      // Non-critical diagnostic fetch
    } finally {
      setLoadingBlocked(false);
    }
  }, []);

  useEffect(() => {
    fetchConfig(false);
    const interval = setInterval(() => fetchConfig(true), 10000);

    const handleSocketChange = () => {
      fetchConfig(true);
    };
    if (socket && typeof socket.on === 'function') {
      socket.on('head-office-status-changed', handleSocketChange);
      socket.on('network-status', handleSocketChange);
    }

    return () => {
      clearInterval(interval);
      if (socket && typeof socket.off === 'function') {
        socket.off('head-office-status-changed', handleSocketChange);
        socket.off('network-status', handleSocketChange);
      }
    };
  }, [fetchConfig, socket]);

  useEffect(() => {
    if (showAdvanced && config?.isRegistered) {
      fetchBlockedEvents();
    }
  }, [showAdvanced, config?.isRegistered, fetchBlockedEvents]);

  const urlValidation = useMemo(() => {
    if (!portalUrlInput || !portalUrlInput.trim()) return { valid: false, error: null };
    return validateServiceUrl(portalUrlInput);
  }, [portalUrlInput]);

  const activationValidation = useMemo(() => {
    if (!activationCode || !activationCode.trim()) return { valid: false, error: null };
    return validateActivationCodeInput(activationCode);
  }, [activationCode]);

  const handleCopy = (value, key) => {
    if (!value) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(String(value));
    }
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1800);
    notify('Copied to clipboard', 'info', 1800);
  };

  // Direct Connect workflow: 1. Portal URL -> 2. Activation Code -> 3. Connect
  const handleConnect = async (e) => {
    if (e && e.preventDefault) e.preventDefault();
    if (connecting) return;
    setConnectError(null);
    setConnectSuccess(null);

    const urlVal = validateServiceUrl(portalUrlInput);
    if (!urlVal.valid) {
      setConnectError(urlVal.error);
      return;
    }

    const codeVal = validateActivationCodeInput(activationCode);
    if (!codeVal.valid) {
      setConnectError(codeVal.error);
      return;
    }

    setConnecting(true);
    try {
      const res = await headOfficeService.registerBranch({
        portalUrl: urlVal.normalized,
        activationCode: codeVal.normalized,
        displayName: defaultBranchName,
        autoSyncEnabled: true
      });
      if (!res || !res.success) {
        throw new Error(res?.error || 'Branch activation failed');
      }
      // Wipe sensitive activation secret from memory immediately
      setActivationCode('');
      setPortalUrlInput(urlVal.normalized);
      setTestResult(null);
      setConnectSuccess(
        res.message || 'Branch verified and activated securely with Windows DPAPI.'
      );
      if (res.config) setConfig(res.config);
      else await fetchConfig(true);
      notify(res.message || 'Branch connected to Head Office.', 'success');
    } catch (err) {
      const msg = err.message || 'Unable to verify portal or activate branch installation.';
      setConnectError(msg);
      notify(msg, 'error');
    } finally {
      setConnecting(false);
    }
  };

  // Fallback Pre-Issued Installation Credentials Provisioning
  const handleProvisionPreIssued = async (e) => {
    if (e && e.preventDefault) e.preventDefault();
    if (provisioning) return;
    setConnectError(null);
    setConnectSuccess(null);

    const candidateUrl = preIssuedIngestUrl.trim() || portalUrlInput.trim();
    const urlVal = validateServiceUrl(candidateUrl);
    if (!urlVal.valid) {
      setConnectError(urlVal.error);
      return;
    }
    if (!preIssuedBranchId.trim() || !preIssuedInstallId.trim()) {
      setConnectError('Branch ID and Installation ID (UUIDs) are required.');
      return;
    }
    if (!preIssuedApiKey.trim().startsWith('inst_live_') || preIssuedApiKey.trim().length < 32) {
      setConnectError('Installation API key must start with inst_live_ and be at least 32 characters.');
      return;
    }

    setProvisioning(true);
    try {
      const res = await headOfficeService.provisionCredentials({
        portalUrl: portalUrlInput.trim() ? validateServiceUrl(portalUrlInput).normalized : urlVal.normalized,
        ingestEndpoint: preIssuedIngestUrl.trim() ? urlVal.normalized : undefined,
        branchId: preIssuedBranchId.trim(),
        installationId: preIssuedInstallId.trim(),
        apiKey: preIssuedApiKey.trim(),
        branchName: defaultBranchName,
        autoSyncEnabled: true,
        verifyConnection: true
      });
      if (!res || !res.success) {
        throw new Error(res?.error || 'Credential provisioning failed');
      }
      setPreIssuedApiKey('');
      setShowPreIssued(false);
      setConnectSuccess(res.message || 'Installation credentials verified and secured with Windows DPAPI.');
      if (res.config) setConfig(res.config);
      else await fetchConfig(true);
      notify(res.message || 'Branch credentials provisioned.', 'success');
    } catch (err) {
      const msg = err.message || 'Failed to provision pre-issued installation credentials.';
      setConnectError(msg);
      notify(msg, 'error');
    } finally {
      setProvisioning(false);
    }
  };

  // Test Connection (Active authenticated probe when registered, or portal reachability check)
  const handleTestConnection = async () => {
    if (testingConnection) return;
    setTestingConnection(true);
    setTestResult(null);
    setConnectError(null);
    try {
      const target = config?.isRegistered ? null : portalUrlInput.trim();
      if (!config?.isRegistered) {
        const val = validateServiceUrl(target);
        if (!val.valid) {
          setTestResult({ success: false, message: val.error });
          notify(val.error, 'error');
          return;
        }
      }
      const res = await headOfficeService.testConnection(
        target ? { portalUrl: target, forceUnauthenticated: true } : {}
      );
      setTestResult(res);
      if (res && res.success) {
        notify(
          `${res.message || 'Head Office connection verified'}${res.latencyMs !== undefined ? ` (${res.latencyMs}ms)` : ''}`,
          'success'
        );
      } else {
        notify(res?.message || res?.error || 'Head Office connection check failed', 'error');
      }
      await fetchConfig(true);
    } catch (err) {
      const msg = err.message || 'Connection test failed';
      setTestResult({ success: false, message: msg });
      notify(msg, 'error');
    } finally {
      setTestingConnection(false);
    }
  };

  // Sync Now (immediate transactional outbox drain)
  const handleSyncNow = async () => {
    if (syncingNow) return;
    setSyncingNow(true);
    try {
      const res = await headOfficeService.syncNow();
      if (res && res.config) {
        setConfig(res.config);
      } else {
        await fetchConfig(true);
      }
      const sr = res?.syncResult || {};
      if (res && res.success) {
        const delivered = Number(sr.delivered || 0);
        notify(
          delivered > 0
            ? `Synchronized ${delivered} pending event(s) with Head Office.`
            : 'Branch is up to date with Head Office.',
          'success'
        );
      } else {
        notify(res?.error || sr.error || 'Synchronization could not complete. Events remain buffered locally.', 'warning');
      }
    } catch (err) {
      notify(`Sync failed: ${err.message}`, 'error');
    } finally {
      setSyncingNow(false);
    }
  };

  // Toggle Automatic Sync / Change Interval
  const handleAutoSyncChange = async (nextEnabled, nextIntervalSeconds = undefined) => {
    if (togglingAutoSync) return;
    setTogglingAutoSync(true);
    try {
      const res = await headOfficeService.setAutoSync(
        nextEnabled,
        nextIntervalSeconds !== undefined ? nextIntervalSeconds : config?.syncIntervalSeconds
      );
      if (res && res.config) {
        setConfig(res.config);
      } else {
        await fetchConfig(true);
      }
      notify(
        res?.message || (nextEnabled ? 'Automatic synchronization enabled.' : 'Automatic synchronization paused.'),
        nextEnabled ? 'success' : 'info'
      );
    } catch (err) {
      notify(err.message || 'Failed to update automatic sync setting', 'error');
    } finally {
      setTogglingAutoSync(false);
    }
  };

  // Credential Rotation Submit
  const handleSubmitRotation = async (e) => {
    if (e && e.preventDefault) e.preventDefault();
    if (rotating) return;
    setRotateError(null);

    if (rotateMode === 'api_key') {
      const cleanKey = rotateApiKey.trim();
      if (!cleanKey.startsWith('inst_live_') || cleanKey.length < 32) {
        setRotateError('New installation API key must start with inst_live_ and be at least 32 characters.');
        return;
      }
      setRotating(true);
      try {
        const res = await headOfficeService.rotateCredentials({
          newApiKey: cleanKey,
          verifyBeforeCommit: rotateVerifyBeforeCommit
        });
        if (!res || !res.success) {
          throw new Error(res?.error || 'Credential rotation failed');
        }
        setRotateApiKey('');
        setShowRotateModal(false);
        if (res.config) setConfig(res.config);
        else await fetchConfig(true);
        notify(res.message || 'Installation credentials rotated successfully.', 'success');
      } catch (err) {
        setRotateError(err.message || 'Credential rotation failed.');
      } finally {
        setRotating(false);
      }
      return;
    }

    const codeVal = validateActivationCodeInput(rotateActivationCode);
    if (!codeVal.valid) {
      setRotateError(codeVal.error);
      return;
    }

    setRotating(true);
    try {
      const res = await headOfficeService.rotateCredentials({
        activationCode: codeVal.normalized,
        portalUrl: config?.portalUrl || portalUrlInput.trim()
      });
      if (!res || !res.success) {
        throw new Error(res?.error || 'Re-activation failed');
      }
      setRotateActivationCode('');
      setShowRotateModal(false);
      if (res.config) setConfig(res.config);
      else await fetchConfig(true);
      notify(res.message || 'Installation re-activated and credentials secured with Windows DPAPI.', 'success');
    } catch (err) {
      setRotateError(err.message || 'Re-activation failed.');
    } finally {
      setRotating(false);
    }
  };

  // Disconnect Confirm (preserves all local data, tickets, feedback, history & pending outbox events)
  const handleConfirmDisconnect = async () => {
    if (disconnecting) return;
    setDisconnecting(true);
    try {
      const res = await headOfficeService.disconnect({ attemptRemoteRevoke: true });
      if (!res || !res.success) {
        throw new Error(res?.error || 'Disconnect failed');
      }
      setShowDisconnectModal(false);
      setTestResult(null);
      setConnectSuccess(null);
      setActivationCode('');
      if (res.config) setConfig(res.config);
      else await fetchConfig(true);
      notify(
        res.message || 'Disconnected from Head Office. All local data and pending outbox events were preserved.',
        res.remoteRevocationConfirmed ? 'success' : 'info'
      );
    } catch (err) {
      notify(`Disconnect failed: ${err.message}`, 'error');
    } finally {
      setDisconnecting(false);
    }
  };

  const handleRequeueSingleEvent = async (outboxId) => {
    if (requeueingId) return;
    setRequeueingId(outboxId);
    try {
      const res = await headOfficeService.requeueBlockedEvents({ outboxId });
      if (!res || !res.success) {
        throw new Error(res?.error || 'Failed to requeue event');
      }
      notify(`Outbox event #${outboxId} requeued for delivery.`, 'success');
      await Promise.all([fetchBlockedEvents(), fetchConfig(true)]);
    } catch (err) {
      notify(err.message || 'Unable to requeue blocked event', 'error');
    } finally {
      setRequeueingId(null);
    }
  };

  const openRotateModal = (preferredMode = 'activation_code') => {
    setRotateMode(preferredMode);
    setRotateError(null);
    setRotateApiKey('');
    setRotateActivationCode('');
    setShowRotateModal(true);
  };

  const renderStatusBadge = () => {
    const status = config?.status || 'not_configured';
    switch (status) {
      case 'connected':
        return (
          <span className="ho-badge ho-badge-connected" data-testid="ho-status-badge">
            <CheckCircle2 size={14} /> Connected
          </span>
        );
      case 'syncing':
        return (
          <span className="ho-badge ho-badge-syncing" data-testid="ho-status-badge">
            <RefreshCw size={14} className="spin-icon" /> Syncing
          </span>
        );
      case 'reconnecting':
        return (
          <span className="ho-badge ho-badge-offline" data-testid="ho-status-badge">
            <WifiOff size={14} /> Offline — Buffering
          </span>
        );
      case 'paused':
        return (
          <span className="ho-badge ho-badge-paused" data-testid="ho-status-badge">
            <PauseCircle size={14} /> Paused
          </span>
        );
      case 'revoked':
        return (
          <span className="ho-badge ho-badge-revoked" data-testid="ho-status-badge">
            <ShieldAlert size={14} /> Revoked
          </span>
        );
      case 'suspended':
        return (
          <span className="ho-badge ho-badge-revoked" data-testid="ho-status-badge">
            <ShieldAlert size={14} /> Suspended
          </span>
        );
      case 'upgrade_required':
        return (
          <span className="ho-badge ho-badge-error" data-testid="ho-status-badge">
            <AlertCircle size={14} /> Upgrade Required
          </span>
        );
      case 'auth_error':
        return (
          <span className="ho-badge ho-badge-error" data-testid="ho-status-badge">
            <XCircle size={14} /> Auth Error
          </span>
        );
      case 'error':
        return (
          <span className="ho-badge ho-badge-error" data-testid="ho-status-badge">
            <XCircle size={14} /> Error
          </span>
        );
      case 'disabled':
      case 'not_configured':
      default:
        return (
          <span className="ho-badge ho-badge-not-configured" data-testid="ho-status-badge">
            <Radio size={14} /> Not Connected
          </span>
        );
    }
  };

  if (loading) {
    return (
      <div className="settings-tab-content-root" id="tab-panel-headOffice" role="tabpanel">
        <div className="settings-skeleton-loader" style={{ padding: '48px 0', textAlign: 'center' }}>
          <div className="settings-skeleton-spinner" />
          <div className="settings-skeleton-text" style={{ marginTop: '12px' }}>
            Loading Head Office Connection Settings...
          </div>
        </div>
      </div>
    );
  }

  const isRegistered = Boolean(config?.isRegistered);
  const telemetry = config?.syncTelemetry || {};
  const branchIdInfo = config?.branchIdentity || {};
  const installInfo = config?.installationIdentity || {};
  const needsCredentialAction = Boolean(config?.isRevoked || config?.isSuspended || config?.isAuthError);

  return (
    <div className="settings-tab-content-root ho-container" id="tab-panel-headOffice" role="tabpanel" aria-labelledby="tab-btn-headOffice">
      {/* =====================================================================
          1. CONNECTION STATUS & SUMMARY CARD
         ===================================================================== */}
      <section className="ho-card ho-hero-card">
        <div className="ho-hero-top">
          <div className="ho-title-cluster">
            <div className="ho-hero-icon" aria-hidden="true">
              <Server size={22} />
            </div>
            <div>
              <div className="ho-hero-title-row">
                <h2 className="ho-main-title">Head Office Connection</h2>
                {renderStatusBadge()}
                {isRegistered && (
                  <span className="ho-dpapi-chip" title="Branch credentials encrypted at rest using Windows DPAPI">
                    <Lock size={12} /> Windows DPAPI
                  </span>
                )}
              </div>
              <p className="ho-subtitle">
                {config?.statusDescription || 'Connect this branch to your Head Office Portal over HTTPS with offline outbox buffering.'}
              </p>
            </div>
          </div>

          <div className="ho-hero-actions">
            <button
              type="button"
              id="btn-ho-test-connection"
              className="ho-btn ho-btn-secondary"
              onClick={handleTestConnection}
              disabled={testingConnection || (!isRegistered && (!portalUrlInput.trim() || Boolean(urlValidation.error)))}
            >
              {testingConnection ? (
                <>
                  <RefreshCw size={14} className="spin-icon" />
                  <span>Testing...</span>
                </>
              ) : (
                <>
                  <Activity size={14} />
                  <span>Test Connection</span>
                </>
              )}
            </button>

            {isRegistered && (
              <>
                <button
                  type="button"
                  id="btn-ho-sync-now"
                  className="ho-btn ho-btn-primary"
                  onClick={handleSyncNow}
                  disabled={syncingNow || config?.isPaused || needsCredentialAction}
                >
                  {syncingNow ? (
                    <>
                      <RefreshCw size={14} className="spin-icon" />
                      <span>Syncing...</span>
                    </>
                  ) : (
                    <>
                      <Send size={14} />
                      <span>Sync Now</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  id="btn-ho-disconnect"
                  className="ho-btn ho-btn-outline-danger"
                  onClick={() => setShowDisconnectModal(true)}
                >
                  <Unlink size={14} />
                  <span>Disconnect</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Truthful 4-Tile Status Overview */}
        <div className="ho-summary-strip">
          <div className="ho-kpi-tile">
            <span className="ho-kpi-label"><ShieldCheck size={13} /> Connection Status</span>
            <div style={{ marginTop: 2 }}>{renderStatusBadge()}</div>
            <span className="ho-kpi-sub">
              {isRegistered ? 'Verified HTTPS · Two-way ACK' : 'Standalone local-first mode'}
            </span>
          </div>

          <div className="ho-kpi-tile">
            <span className="ho-kpi-label"><Building2 size={13} /> Registered Branch Identity</span>
            <span className="ho-kpi-value sm">
              {isRegistered ? (branchIdInfo.branchName || defaultBranchName) : 'Not Registered'}
            </span>
            <span className="ho-kpi-sub ho-mono">
              {isRegistered
                ? (branchIdInfo.branchCode || (branchIdInfo.branchId ? `${branchIdInfo.branchId.slice(0, 8)}…` : 'Verified'))
                : 'Enter Portal URL & Activation Code below'}
            </span>
          </div>

          <div className="ho-kpi-tile">
            <span className="ho-kpi-label"><Clock size={13} /> Last Successful Synchronization</span>
            <span className="ho-kpi-value sm">
              {telemetry.lastSuccessfulSyncAt ? formatRelativeTime(telemetry.lastSuccessfulSyncAt) : 'Never'}
            </span>
            <span className="ho-kpi-sub">
              {telemetry.lastSuccessfulSyncAt
                ? new Date(telemetry.lastSuccessfulSyncAt).toLocaleString()
                : 'Awaiting verified synchronization'}
            </span>
          </div>

          <div className="ho-kpi-tile">
            <span className="ho-kpi-label"><Database size={13} /> Pending Synchronization Events</span>
            <span className="ho-kpi-value">{telemetry.pendingEvents ?? 0}</span>
            <span className="ho-kpi-sub">
              Preserved in local transactional outbox
            </span>
          </div>
        </div>

        {/* Live Test Connection Result */}
        {testResult && (
          <div className={`ho-diagnostic-output ${testResult.success ? 'success' : 'error'}`} role="status">
            {testResult.success ? <CheckCircle2 size={16} /> : <XCircle size={16} />}
            <span>
              <strong>{testResult.success ? 'Connection Verified:' : 'Connection Failed:'}</strong>{' '}
              {testResult.message}
              {testResult.latencyMs !== undefined ? ` (${testResult.latencyMs}ms)` : ''}
              {testResult.discovered && testResult.ingestEndpointDisplay
                ? ` · Gateway: ${testResult.ingestEndpointDisplay}`
                : ''}
            </span>
          </div>
        )}

        {/* Clock Skew Warning */}
        {isRegistered && telemetry.clockSkewWarning && (
          <div className="ho-notice-banner ho-banner-warning" role="alert">
            <div className="ho-notice-left">
              <Clock size={18} className="ho-banner-icon" />
              <div>
                <strong>Server Clock Skew Detected ({telemetry.clockSkewSeconds}s)</strong>
                <div>
                  This server clock differs from Head Office server time by more than 60 seconds. Synchronize Windows Time (NTP) to ensure accurate analytics timestamps.
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Revocation / Auth Error Alert */}
        {isRegistered && needsCredentialAction && (
          <div className="ho-notice-banner ho-banner-error" role="alert">
            <div className="ho-notice-left">
              <ShieldAlert size={18} className="ho-banner-icon" />
              <div>
                <strong>
                  {config?.isSuspended
                    ? 'Installation Suspended by Head Office'
                    : config?.isRevoked
                      ? 'Installation Credentials Revoked'
                      : 'Installation Authentication Failed'}
                </strong>
                <div>
                  {telemetry.lastError || config?.statusDescription} Local operations continue normally while events buffer in PostgreSQL.
                </div>
              </div>
            </div>
            <div className="ho-banner-actions">
              <button
                type="button"
                className="ho-btn ho-btn-primary"
                onClick={() => openRotateModal('activation_code')}
              >
                <KeyRound size={14} />
                <span>Re-Activate Branch</span>
              </button>
            </div>
          </div>
        )}

        {/* Offline / Automatic Reconnection Notice */}
        {isRegistered && !needsCredentialAction && !config?.isOnline && !config?.isPaused && (
          <div className="ho-notice-banner ho-banner-warning" role="status">
            <div className="ho-notice-left">
              <WifiOff size={18} className="ho-banner-icon" />
              <div>
                <strong>Offline — Automatic Reconnection Active</strong>
                <div>
                  {telemetry.pendingEvents || 0} pending event(s) safely buffered in local PostgreSQL. Synchronization resumes automatically once internet connectivity returns.
                  {telemetry.nextRetryAttemptAt ? ` Next retry: ${new Date(telemetry.nextRetryAttemptAt).toLocaleTimeString()}.` : ''}
                </div>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* =====================================================================
          2. STRAIGHTFORWARD BRANCH ACTIVATION FORM (WHEN NOT CONNECTED)
         ===================================================================== */}
      {!isRegistered && (
        <section className="ho-card ho-wizard-card" id="ho-connect-card">
          <div className="ho-card-header">
            <h3 className="ho-card-heading">
              <Link2 size={18} color="#0284c7" />
              Connect Branch to Head Office Portal
            </h3>
            <span className="ho-badge ho-badge-not-configured">HTTPS · DPAPI Secured</span>
          </div>

          <p className="ho-subtitle" style={{ marginBottom: 16 }}>
            Enter your Head Office Portal URL and one-time activation code, then select <strong>Connect</strong> to verify the portal and activate this branch installation.
          </p>

          {connectError && (
            <div className="ho-notice-banner ho-banner-error" style={{ marginTop: 0, marginBottom: 14 }} role="alert">
              <div className="ho-notice-left">
                <AlertCircle size={17} className="ho-banner-icon" />
                <span>{connectError}</span>
              </div>
            </div>
          )}

          {connectSuccess && (
            <div className="ho-notice-banner ho-banner-success" style={{ marginTop: 0, marginBottom: 14 }} role="status">
              <div className="ho-notice-left">
                <CheckCircle2 size={17} className="ho-banner-icon" />
                <span>{connectSuccess}</span>
              </div>
            </div>
          )}

          <form onSubmit={handleConnect}>
            <div className="ho-form-grid">
              <div className="ho-form-group full">
                <label className="ho-label" htmlFor="ho-portal-url">
                  Head Office Portal URL <span style={{ color: '#dc2626' }}>*</span>
                </label>
                <input
                  id="ho-portal-url"
                  type="url"
                  className={`ho-input ${urlValidation.error ? 'ho-input-invalid' : ''}`}
                  placeholder="https://headoffice.your-organization.org"
                  value={portalUrlInput}
                  onChange={(e) => {
                    setPortalUrlInput(e.target.value);
                    setConnectError(null);
                    setTestResult(null);
                  }}
                  disabled={connecting}
                  required
                />
                {urlValidation.error ? (
                  <div className="ho-field-error">
                    <AlertCircle size={13} />
                    <span>{urlValidation.error}</span>
                  </div>
                ) : (
                  <div className="ho-field-hint">
                    HTTPS is strictly enforced. Only trusted Head Office portal endpoints are accepted.
                  </div>
                )}
              </div>

              <div className="ho-form-group full">
                <label className="ho-label" htmlFor="ho-activation-code">
                  Activation Code <span style={{ color: '#dc2626' }}>*</span>
                </label>
                <input
                  id="ho-activation-code"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  className={`ho-input ho-input-code ${activationValidation.error ? 'ho-input-invalid' : ''}`}
                  placeholder="ACT-XXXXXXXX-XXXXXXXX"
                  value={activationCode}
                  onChange={(e) => {
                    setActivationCode(e.target.value.toUpperCase());
                    setConnectError(null);
                  }}
                  disabled={connecting}
                  required
                />
                {activationValidation.error ? (
                  <div className="ho-field-error">
                    <AlertCircle size={13} />
                    <span>{activationValidation.error}</span>
                  </div>
                ) : (
                  <div className="ho-field-hint">
                    One-time activation code generated in the Head Office Portal. Exchanged once over HTTPS and never stored in logs or browser storage.
                  </div>
                )}
              </div>
            </div>

            <div className="ho-wizard-footer">
              <button
                type="button"
                className="ho-btn ho-btn-secondary"
                onClick={handleTestConnection}
                disabled={connecting || testingConnection || !portalUrlInput.trim() || Boolean(urlValidation.error)}
              >
                <Activity size={14} />
                <span>{testingConnection ? 'Testing...' : 'Test Connection'}</span>
              </button>

              <button
                type="submit"
                id="btn-ho-connect"
                className="ho-btn ho-btn-primary"
                disabled={connecting || !portalUrlInput.trim() || !activationCode.trim() || Boolean(urlValidation.error) || Boolean(activationValidation.error)}
              >
                {connecting ? (
                  <>
                    <RefreshCw size={15} className="spin-icon" />
                    <span>Verifying &amp; Activating...</span>
                  </>
                ) : (
                  <>
                    <ShieldCheck size={15} />
                    <span>Connect</span>
                  </>
                )}
              </button>
            </div>
          </form>

          <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid #e2e8f0' }}>
            <button
              type="button"
              id="btn-ho-toggle-preissued"
              className="ho-btn ho-btn-secondary"
              style={{ fontSize: 12.5, padding: '6px 12px', minHeight: 32 }}
              onClick={() => {
                setShowPreIssued(!showPreIssued);
                setConnectError(null);
              }}
            >
              <KeyRound size={13} />
              <span>{showPreIssued ? 'Hide Pre-Issued Credentials Form' : 'Have Pre-Issued Installation Credentials?'}</span>
            </button>

            {showPreIssued && (
              <form onSubmit={handleProvisionPreIssued} style={{ marginTop: 14 }}>
                <div className="ho-form-grid">
                  <div className="ho-form-group">
                    <label className="ho-label" htmlFor="ho-preissued-branch-id">Branch ID (UUID) *</label>
                    <input
                      id="ho-preissued-branch-id"
                      type="text"
                      className="ho-input ho-mono"
                      placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                      value={preIssuedBranchId}
                      onChange={(e) => setPreIssuedBranchId(e.target.value)}
                      disabled={provisioning}
                      required
                    />
                  </div>
                  <div className="ho-form-group">
                    <label className="ho-label" htmlFor="ho-preissued-install-id">Installation ID (UUID) *</label>
                    <input
                      id="ho-preissued-install-id"
                      type="text"
                      className="ho-input ho-mono"
                      placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                      value={preIssuedInstallId}
                      onChange={(e) => setPreIssuedInstallId(e.target.value)}
                      disabled={provisioning}
                      required
                    />
                  </div>
                  <div className="ho-form-group full">
                    <label className="ho-label" htmlFor="ho-preissued-api-key">Installation API Key *</label>
                    <input
                      id="ho-preissued-api-key"
                      type="password"
                      autoComplete="new-password"
                      className="ho-input ho-mono"
                      placeholder="inst_live_..."
                      value={preIssuedApiKey}
                      onChange={(e) => setPreIssuedApiKey(e.target.value)}
                      disabled={provisioning}
                      required
                    />
                  </div>
                  <div className="ho-form-group full">
                    <label className="ho-label" htmlFor="ho-preissued-ingest-url">Optional Explicit Ingestion Gateway URL</label>
                    <input
                      id="ho-preissued-ingest-url"
                      type="url"
                      className="ho-input ho-mono"
                      placeholder="Leave blank to derive from Portal URL above"
                      value={preIssuedIngestUrl}
                      onChange={(e) => setPreIssuedIngestUrl(e.target.value)}
                      disabled={provisioning}
                    />
                  </div>
                </div>
                <div className="ho-wizard-footer" style={{ marginTop: 12 }}>
                  <button
                    type="submit"
                    id="btn-ho-provision-preissued"
                    className="ho-btn ho-btn-primary"
                    disabled={provisioning}
                  >
                    <ShieldCheck size={14} />
                    <span>{provisioning ? 'Verifying & Saving...' : 'Verify & Save Credentials'}</span>
                  </button>
                </div>
              </form>
            )}
          </div>
        </section>
      )}

      {/* =====================================================================
          3. REGISTERED BRANCH IDENTITY & SYNC STATUS (WHEN CONNECTED)
         ===================================================================== */}
      {isRegistered && (
        <section className="ho-card">
          <div className="ho-card-header">
            <h3 className="ho-card-heading">
              <Building2 size={17} color="#0284c7" />
              Registered Branch &amp; Synchronization Details
            </h3>
            <span className="ho-badge ho-badge-connected">Verified Installation</span>
          </div>

          <div className="ho-kv-list">
            <div className="ho-kv-row">
              <span className="ho-kv-key">Branch Name</span>
              <span className="ho-kv-val">
                {branchIdInfo.branchName || defaultBranchName}
                {branchIdInfo.branchCode ? ` (${branchIdInfo.branchCode})` : ''}
              </span>
            </div>

            <div className="ho-kv-row">
              <span className="ho-kv-key">Branch ID</span>
              <span className="ho-kv-val ho-mono">
                <span>{branchIdInfo.branchId || '—'}</span>
                {branchIdInfo.branchId && (
                  <button
                    type="button"
                    className="ho-btn-icon-sm"
                    onClick={() => handleCopy(branchIdInfo.branchId, 'branchId')}
                    title="Copy Branch ID"
                  >
                    {copiedKey === 'branchId' ? <Check size={13} color="#16a34a" /> : <Copy size={13} />}
                  </button>
                )}
              </span>
            </div>

            <div className="ho-kv-row">
              <span className="ho-kv-key">Installation Identity</span>
              <span className="ho-kv-val">
                <span>{installInfo.installationName || installInfo.hostname}</span>
                {installInfo.installationCode && (
                  <span className="ho-mono" style={{ color: '#64748b' }}>({installInfo.installationCode})</span>
                )}
              </span>
            </div>

            <div className="ho-kv-row">
              <span className="ho-kv-key">Head Office Portal URL</span>
              <span className="ho-kv-val ho-mono">{config?.portalUrl || installInfo.ingestEndpointDisplay || '—'}</span>
            </div>

            <div className="ho-kv-row">
              <span className="ho-kv-key">Credential Protection</span>
              <span className="ho-kv-val">
                <Lock size={13} color="#059669" />
                <span>
                  {installInfo.protectionMode === 'windows_dpapi'
                    ? `Windows DPAPI (${installInfo.protectionScope || 'CurrentUser'})`
                    : 'Protected Local Vault'}
                </span>
              </span>
            </div>

            <div className="ho-kv-row">
              <span className="ho-kv-key">Last Successful Synchronization</span>
              <span className="ho-kv-val">{formatTimestamp(telemetry.lastSuccessfulSyncAt)}</span>
            </div>

            <div className="ho-kv-row">
              <span className="ho-kv-key">Transactional Outbox</span>
              <span className="ho-kv-val">
                {telemetry.pendingEvents ?? 0} pending · {telemetry.deliveredEvents ?? 0} delivered
                {(telemetry.blockedEvents || 0) > 0 ? ` · ${telemetry.blockedEvents} blocked` : ''}
              </span>
            </div>

            {config?.feedbackSync && (
              <div className="ho-kv-row">
                <span className="ho-kv-key">Head Office Feedback Pull</span>
                <span className="ho-kv-val">
                  {config.feedbackSync.isRevoked
                    ? 'Revoked'
                    : config.feedbackSync.isAuthError
                      ? 'Authentication Error'
                      : `${config.feedbackSync.totalTemplatesSynced ?? 0} template(s) · ${config.feedbackSync.totalQrSubmissionsPulled ?? 0} QR response(s)`}
                  {config.feedbackSync.lastPullAt ? ` · Last pull ${formatRelativeTime(config.feedbackSync.lastPullAt)}` : ''}
                </span>
              </div>
            )}
          </div>
        </section>
      )}

      {/* =====================================================================
          4. COLLAPSIBLE ADVANCED CONTROLS & DIAGNOSTICS
         ===================================================================== */}
      <section className="ho-card ho-advanced-card">
        <button
          type="button"
          id="btn-ho-toggle-advanced"
          className="ho-advanced-toggle-btn"
          onClick={() => setShowAdvanced(!showAdvanced)}
          aria-expanded={showAdvanced}
        >
          <span className="ho-advanced-toggle-left">
            {showAdvanced ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
            <span>Advanced Synchronization &amp; Recovery</span>
          </span>
          <span className="ho-advanced-toggle-hint">
            {showAdvanced ? 'Hide details' : 'Auto-sync schedule, credential rotation & blocked outbox events'}
          </span>
        </button>

        {showAdvanced && (
          <div className="ho-advanced-body">
            {isRegistered && (
              <>
                <div className="ho-control-row">
                  <div>
                    <div className="ho-control-title">Automatic Background Synchronization</div>
                    <div className="ho-control-desc">
                      Continuously drains transactional outbox events and automatically reconnects after network interruptions.
                    </div>
                  </div>
                  <label className="ho-switch" title="Enable or pause automatic synchronization">
                    <input
                      id="ho-auto-sync-toggle"
                      type="checkbox"
                      checked={!config?.isPaused}
                      disabled={togglingAutoSync}
                      onChange={(e) => handleAutoSyncChange(e.target.checked)}
                    />
                    <span className="ho-switch-slider" />
                  </label>
                </div>

                <div className="ho-control-row">
                  <div>
                    <div className="ho-control-title">Sync Polling Interval</div>
                    <div className="ho-control-desc">
                      Interval for background outbox checks (commits flush immediately when online).
                    </div>
                  </div>
                  <select
                    id="ho-sync-interval-select"
                    className="ho-select"
                    style={{ width: 130 }}
                    value={config?.syncIntervalSeconds || 5}
                    disabled={togglingAutoSync}
                    onChange={(e) => handleAutoSyncChange(!config?.isPaused, Number(e.target.value))}
                  >
                    <option value={5}>Every 5s</option>
                    <option value={10}>Every 10s</option>
                    <option value={15}>Every 15s</option>
                    <option value={30}>Every 30s</option>
                    <option value={60}>Every 60s</option>
                  </select>
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <div>
                    <div className="ho-control-title">Installation Credential Rotation</div>
                    <div className="ho-control-desc">
                      Rotate installation credentials without losing pending local outbox events.
                    </div>
                  </div>
                  <button
                    type="button"
                    id="btn-ho-rotate-credentials"
                    className="ho-btn ho-btn-secondary"
                    onClick={() => openRotateModal('activation_code')}
                  >
                    <RotateCw size={14} />
                    <span>Rotate Credentials</span>
                  </button>
                </div>
              </>
            )}

            <div className="ho-kv-list">
              <div className="ho-kv-row">
                <span className="ho-kv-key">Local Permanent Branch UUID</span>
                <span className="ho-kv-val ho-mono">
                  <span>{branchIdInfo.localBranchUuid || config?.branchUuid || '—'}</span>
                </span>
              </div>
              <div className="ho-kv-row">
                <span className="ho-kv-key">Installation ID</span>
                <span className="ho-kv-val ho-mono">{installInfo.installationId || '—'}</span>
              </div>
              <div className="ho-kv-row">
                <span className="ho-kv-key">Transport Security</span>
                <span className="ho-kv-val">HTTPS · TLS 1.2+ · Trusted Host Allowlist · Zero Redirects</span>
              </div>
              {telemetry.lastError && (
                <div className="ho-kv-row">
                  <span className="ho-kv-key">Last Transport Notice</span>
                  <span className="ho-kv-val" style={{ color: '#b91c1c', fontSize: 12.5 }}>{telemetry.lastError}</span>
                </div>
              )}
            </div>

            {isRegistered && (
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                  <h4 style={{ margin: 0, fontSize: 13.5, fontWeight: 700 }}>
                    Blocked Outbox Events ({blockedTotal})
                  </h4>
                  <button
                    type="button"
                    className="ho-btn ho-btn-secondary"
                    onClick={fetchBlockedEvents}
                    disabled={loadingBlocked}
                  >
                    <RefreshCw size={13} className={loadingBlocked ? 'spin-icon' : ''} />
                    <span>Refresh Queue</span>
                  </button>
                </div>

                {blockedEvents.length === 0 ? (
                  <div className="ho-notice-banner ho-banner-success" style={{ marginTop: 0 }}>
                    <div className="ho-notice-left">
                      <CheckCircle2 size={16} className="ho-banner-icon" />
                      <span>No blocked outbox events. All event streams are healthy.</span>
                    </div>
                  </div>
                ) : (
                  <div className="ho-table-wrap">
                    <table className="ho-table">
                      <thead>
                        <tr>
                          <th>Outbox #</th>
                          <th>Entity</th>
                          <th>Operation</th>
                          <th>Attempts</th>
                          <th>Last Error</th>
                          <th>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {blockedEvents.map((ev) => (
                          <tr key={ev.outboxId}>
                            <td className="ho-mono">#{ev.outboxId}</td>
                            <td>{ev.canonicalEntity || ev.entityType}</td>
                            <td className="ho-mono">{ev.operation}</td>
                            <td>{ev.attempts}</td>
                            <td style={{ maxWidth: 280, wordBreak: 'break-word' }}>{ev.lastError || '—'}</td>
                            <td>
                              <button
                                type="button"
                                className="ho-btn ho-btn-secondary"
                                style={{ padding: '5px 10px', minHeight: 30, fontSize: 12 }}
                                disabled={requeueingId === ev.outboxId}
                                onClick={() => handleRequeueSingleEvent(ev.outboxId)}
                              >
                                <RotateCw size={12} className={requeueingId === ev.outboxId ? 'spin-icon' : ''} />
                                <span>Requeue</span>
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* =====================================================================
          5. CREDENTIAL ROTATION MODAL
         ===================================================================== */}
      {showRotateModal && (
        <div className="ho-modal-overlay" role="dialog" aria-modal="true" aria-labelledby="ho-rotate-modal-title">
          <div className="ho-modal-card">
            <div className="ho-modal-header">
              <div className="ho-modal-header-title">
                <RotateCw size={20} color="#0284c7" />
                <h3 id="ho-rotate-modal-title" className="ho-modal-title">
                  Rotate or Re-Activate Installation Credentials
                </h3>
              </div>
              <button
                type="button"
                className="ho-btn-icon-sm"
                onClick={() => {
                  setShowRotateModal(false);
                  setRotateApiKey('');
                  setRotateActivationCode('');
                }}
                aria-label="Close dialog"
              >
                <X size={16} />
              </button>
            </div>

            <form onSubmit={handleSubmitRotation} className="ho-modal-body">
              <div className="ho-method-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={rotateMode === 'activation_code'}
                  className={`ho-method-tab ${rotateMode === 'activation_code' ? 'active' : ''}`}
                  onClick={() => {
                    setRotateMode('activation_code');
                    setRotateError(null);
                  }}
                >
                  <ShieldCheck size={14} />
                  <span>New Activation Code</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rotateMode === 'api_key'}
                  className={`ho-method-tab ${rotateMode === 'api_key' ? 'active' : ''}`}
                  onClick={() => {
                    setRotateMode('api_key');
                    setRotateError(null);
                  }}
                >
                  <KeyRound size={14} />
                  <span>Rotated Installation Key</span>
                </button>
              </div>

              {rotateError && (
                <div className="ho-notice-banner ho-banner-error" style={{ marginTop: 0, marginBottom: 14 }} role="alert">
                  <div className="ho-notice-left">
                    <AlertCircle size={16} className="ho-banner-icon" />
                    <span>{rotateError}</span>
                  </div>
                </div>
              )}

              {rotateMode === 'activation_code' ? (
                <div className="ho-form-group">
                  <label className="ho-label" htmlFor="ho-rotate-activation-code">
                    New One-Time Activation Code
                  </label>
                  <input
                    id="ho-rotate-activation-code"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    className="ho-input ho-input-code"
                    placeholder="ACT-XXXXXXXX-XXXXXXXX"
                    value={rotateActivationCode}
                    onChange={(e) => setRotateActivationCode(e.target.value.toUpperCase())}
                    disabled={rotating}
                  />
                  <div className="ho-field-hint">
                    Re-activate with a fresh Head Office activation code without losing pending local outbox records.
                  </div>
                </div>
              ) : (
                <div className="ho-form-group">
                  <label className="ho-label" htmlFor="ho-rotate-api-key">
                    New Rotated Installation Key
                  </label>
                  <input
                    id="ho-rotate-api-key"
                    type="password"
                    autoComplete="new-password"
                    className="ho-input ho-mono"
                    placeholder="Enter rotated installation key"
                    value={rotateApiKey}
                    onChange={(e) => setRotateApiKey(e.target.value)}
                    disabled={rotating}
                  />
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, marginTop: 6, fontSize: 13, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={rotateVerifyBeforeCommit}
                      onChange={(e) => setRotateVerifyBeforeCommit(e.target.checked)}
                      disabled={rotating}
                    />
                    <span>Verify new credential with Head Office before updating Windows DPAPI vault</span>
                  </label>
                </div>
              )}

              <div className="ho-modal-footer">
                <button
                  type="button"
                  className="ho-btn ho-btn-secondary"
                  onClick={() => {
                    setShowRotateModal(false);
                    setRotateApiKey('');
                    setRotateActivationCode('');
                  }}
                  disabled={rotating}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  id="btn-ho-confirm-rotate"
                  className="ho-btn ho-btn-primary"
                  disabled={rotating}
                >
                  {rotating ? (
                    <>
                      <RefreshCw size={14} className="spin-icon" />
                      <span>Updating...</span>
                    </>
                  ) : (
                    <>
                      <ShieldCheck size={14} />
                      <span>Confirm Rotation</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* =====================================================================
          6. DISCONNECT CONFIRMATION MODAL
         ===================================================================== */}
      {showDisconnectModal && (
        <div className="ho-modal-overlay" role="dialog" aria-modal="true" aria-labelledby="ho-disconnect-modal-title">
          <div className="ho-modal-card">
            <div className="ho-modal-header">
              <div className="ho-modal-header-title" style={{ color: '#dc2626' }}>
                <ShieldAlert size={22} />
                <h3 id="ho-disconnect-modal-title" className="ho-modal-title" style={{ color: '#991b1b' }}>
                  Disconnect from Head Office?
                </h3>
              </div>
              <button
                type="button"
                className="ho-btn-icon-sm"
                onClick={() => setShowDisconnectModal(false)}
                aria-label="Close dialog"
              >
                <X size={16} />
              </button>
            </div>

            <div className="ho-modal-body">
              <p style={{ marginTop: 0 }}>
                Are you sure you want to disconnect this branch from the Head Office Portal?
              </p>
              <ul className="ho-modal-list">
                <li>Background synchronization stops and Windows DPAPI credentials are removed from this server.</li>
                <li>All local data, tickets, feedback records, installation history, and pending outbox events remain completely preserved.</li>
                <li>You can reconnect at any time using a new Head Office activation code.</li>
              </ul>
            </div>

            <div className="ho-modal-footer">
              <button
                type="button"
                className="ho-btn ho-btn-secondary"
                onClick={() => setShowDisconnectModal(false)}
                disabled={disconnecting}
              >
                Cancel
              </button>
              <button
                type="button"
                id="btn-ho-confirm-disconnect"
                className="ho-btn ho-btn-danger"
                onClick={handleConfirmDisconnect}
                disabled={disconnecting}
              >
                {disconnecting ? (
                  <>
                    <RefreshCw size={14} className="spin-icon" />
                    <span>Disconnecting...</span>
                  </>
                ) : (
                  <>
                    <Unlink size={14} />
                    <span>Yes, Disconnect</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default HeadOfficeSettings;
