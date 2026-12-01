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
  Layers,
  Database,
  ChevronDown,
  ChevronRight,
  AlertCircle,
  KeyRound,
  RotateCw,
  Lock,
  Building2,
  Cpu,
  Globe,
  PauseCircle,
  Send,
  ArrowRight,
  ArrowLeft,
  X
} from 'lucide-react';
import { useSettings } from '../../../context/SettingsContext';
import { useSocket } from '../../../context/SocketContext';
import { headOfficeService } from '../../../services/headOfficeService';
import './HeadOfficeSettings.css';

const ACTIVATION_CODE_PATTERN = /^ACT-[A-F0-9]{8}-[A-F0-9]{8}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INSTALL_CODE_PATTERN = /^[a-z0-9_-]{3,64}$/;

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
    return { valid: false, error: 'One-time activation code is required.' };
  }
  const normalized = code.trim().toUpperCase().replace(/\s+/g, '');
  if (!ACTIVATION_CODE_PATTERN.test(normalized)) {
    return {
      valid: false,
      error: 'Expected format ACT-XXXXXXXX-XXXXXXXX (8 + 8 hex characters from Head Office Portal).'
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

const HEALTH_META = {
  healthy: { label: 'Healthy', cls: 'ho-badge-connected' },
  offline: { label: 'Offline — Buffering', cls: 'ho-badge-offline' },
  paused: { label: 'Paused', cls: 'ho-badge-paused' },
  blocked_conflicts: { label: 'Attention Needed (Blocked Events)', cls: 'ho-badge-offline' },
  revoked: { label: 'Revoked / Action Required', cls: 'ho-badge-revoked' },
  auth_error: { label: 'Authentication Error', cls: 'ho-badge-error' },
  error: { label: 'Vault / Config Error', cls: 'ho-badge-error' },
  not_configured: { label: 'Not Registered', cls: 'ho-badge-not-configured' }
};

const HeadOfficeSettings = ({ addToast }) => {
  const { settings } = useSettings();
  const socket = useSocket();
  const defaultBranchName = settings?.hospitalName?.trim() || 'QMS Branch';

  const [config, setConfig] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  // Action states
  const [testingConnection, setTestingConnection] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [syncingNow, setSyncingNow] = useState(false);
  const [togglingAutoSync, setTogglingAutoSync] = useState(false);
  const [savingUrl, setSavingUrl] = useState(false);

  // Registration Wizard state (Steps 1 -> 2 -> 3)
  const [showWizard, setShowWizard] = useState(false);
  const [wizardStep, setWizardStep] = useState(1);
  const [wizardMethod, setWizardMethod] = useState('activation_code'); // 'activation_code' | 'preissued'
  const [portalUrlInput, setPortalUrlInput] = useState('');
  const [wizardReachability, setWizardReachability] = useState(null);
  const [checkingWizardUrl, setCheckingWizardUrl] = useState(false);

  // Step 2 — Activation Code fields
  const [activationCode, setActivationCode] = useState('');
  const [installationCode, setInstallationCode] = useState('');
  const [installationName, setInstallationName] = useState('');
  const [branchDisplayName, setBranchDisplayName] = useState('');

  // Step 2 — Pre-issued Installation Credentials fields
  const [provBranchId, setProvBranchId] = useState('');
  const [provBranchCode, setProvBranchCode] = useState('');
  const [provInstallId, setProvInstallId] = useState('');
  const [provIngestEndpoint, setProvIngestEndpoint] = useState('');
  const [provApiKey, setProvApiKey] = useState('');
  const [provVerifyLive, setProvVerifyLive] = useState(true);

  const [submittingWizard, setSubmittingWizard] = useState(false);
  const [wizardError, setWizardError] = useState(null);
  const [registrationReceipt, setRegistrationReceipt] = useState(null);

  // Credential Rotation Modal
  const [showRotateModal, setShowRotateModal] = useState(false);
  const [rotateMode, setRotateMode] = useState('api_key'); // 'api_key' | 'activation_code'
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
    else setRefreshing(true);
    try {
      const data = await headOfficeService.getConfig();
      if (data && data.success) {
        setConfig(data);
        if (!hydratedInitialRef.current) {
          hydratedInitialRef.current = true;
          setPortalUrlInput(data.portalUrl || data.serviceUrl || '');
          setInstallationCode(data.installationIdentity?.installationCode || '');
          setInstallationName(data.installationIdentity?.installationName || '');
          setBranchDisplayName(data.branchIdentity?.branchName || defaultBranchName);
        }
      }
    } catch (err) {
      if (!silent) {
        notify(`Failed to load Head Office connection settings: ${err.message}`, 'error');
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [defaultBranchName, notify]);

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

  // Test Connection (Active authenticated probe or candidate URL probe)
  const handleTestConnection = async (customUrl = null) => {
    if (testingConnection) return;
    setTestingConnection(true);
    setTestResult(null);
    try {
      const target = customUrl || (config?.isRegistered ? null : portalUrlInput.trim());
      const res = await headOfficeService.testConnection(
        target ? { portalUrl: target, forceUnauthenticated: !config?.isRegistered } : {}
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

  // Save Portal URL without registering yet
  const handleSavePortalUrl = async () => {
    const val = validateServiceUrl(portalUrlInput);
    if (!val.valid) {
      notify(val.error, 'error');
      return;
    }
    setSavingUrl(true);
    try {
      const res = await headOfficeService.updateConfig({
        portalUrl: val.normalized,
        displayName: branchDisplayName.trim() || defaultBranchName
      });
      if (res && res.config) setConfig(res.config);
      setPortalUrlInput(val.normalized);
      notify('Head Office Portal URL saved.', 'success');
    } catch (err) {
      notify(err.message || 'Failed to save Portal URL', 'error');
    } finally {
      setSavingUrl(false);
    }
  };

  // Wizard Step 1: Verify URL reachability
  const handleWizardVerifyUrl = async () => {
    const val = validateServiceUrl(portalUrlInput);
    if (!val.valid) {
      setWizardError(val.error);
      return;
    }
    setWizardError(null);
    setCheckingWizardUrl(true);
    setWizardReachability(null);
    try {
      const res = await headOfficeService.testConnection({
        portalUrl: val.normalized,
        forceUnauthenticated: true
      });
      setWizardReachability(res);
      if (res && res.success) {
        setPortalUrlInput(val.normalized);
        notify(`Head Office endpoint reachable (${res.latencyMs || 0}ms).`, 'success');
      } else {
        setWizardError(res?.message || 'Head Office URL is not reachable right now. You may verify the URL or continue.');
      }
    } catch (err) {
      setWizardReachability({ success: false, message: err.message });
      setWizardError(err.message || 'Head Office URL failed security or reachability validation.');
    } finally {
      setCheckingWizardUrl(false);
    }
  };

  const handleWizardContinueToStep2 = () => {
    const val = validateServiceUrl(portalUrlInput);
    if (!val.valid) {
      setWizardError(val.error);
      return;
    }
    setWizardError(null);
    setPortalUrlInput(val.normalized);
    if (!provIngestEndpoint.trim()) {
      const derivedIngest = val.normalized.endsWith('/functions/v1/branch-sync-ingest')
        ? val.normalized
        : `${val.normalized}/functions/v1/branch-sync-ingest`;
      setProvIngestEndpoint(derivedIngest);
    }
    setWizardStep(2);
  };

  // Wizard Step 2: Submit Registration (Activation Code OR Pre-Issued Credentials)
  const handleSubmitRegistration = async (e) => {
    if (e && e.preventDefault) e.preventDefault();
    if (submittingWizard) return;
    setWizardError(null);

    const urlVal = validateServiceUrl(portalUrlInput);
    if (!urlVal.valid) {
      setWizardError(urlVal.error);
      return;
    }

    const cleanInstallCode = installationCode.trim().toLowerCase();
    if (cleanInstallCode && !INSTALL_CODE_PATTERN.test(cleanInstallCode)) {
      setWizardError('Installation code must be 3–64 characters using lowercase letters, digits, hyphens, or underscores.');
      return;
    }

    if (wizardMethod === 'activation_code') {
      const codeVal = validateActivationCodeInput(activationCode);
      if (!codeVal.valid) {
        setWizardError(codeVal.error);
        return;
      }

      setSubmittingWizard(true);
      try {
        const res = await headOfficeService.registerBranch({
          portalUrl: urlVal.normalized,
          activationCode: codeVal.normalized,
          installationCode: cleanInstallCode || undefined,
          installationName: installationName.trim() || undefined,
          displayName: branchDisplayName.trim() || defaultBranchName,
          autoSyncEnabled: true
        });
        if (!res || !res.success) {
          throw new Error(res?.error || 'Branch registration failed');
        }
        // Clear sensitive one-time code from React state immediately
        setActivationCode('');
        setRegistrationReceipt(res.registration || null);
        if (res.config) setConfig(res.config);
        else await fetchConfig(true);
        setWizardStep(3);
        notify(res.message || 'Branch registered and secured with Windows DPAPI.', 'success');
      } catch (err) {
        setWizardError(err.message || 'Activation code exchange failed.');
      } finally {
        setSubmittingWizard(false);
      }
      return;
    }

    // Administrator Pre-Issued Installation Credentials path (converges into same Windows DPAPI vault)
    if (!UUID_PATTERN.test(provBranchId.trim())) {
      setWizardError('Valid Head Office Branch UUID is required.');
      return;
    }
    if (!UUID_PATTERN.test(provInstallId.trim())) {
      setWizardError('Valid Head Office Installation UUID is required.');
      return;
    }
    const ingestVal = validateServiceUrl(provIngestEndpoint);
    if (!ingestVal.valid) {
      setWizardError(`Ingestion Gateway URL invalid: ${ingestVal.error}`);
      return;
    }
    const trimmedKey = provApiKey.trim();
    if (!trimmedKey.startsWith('inst_live_') || trimmedKey.length < 32) {
      setWizardError('Installation API key must start with inst_live_ and be at least 32 characters.');
      return;
    }

    setSubmittingWizard(true);
    try {
      const res = await headOfficeService.provisionCredentials({
        portalUrl: urlVal.normalized,
        ingestEndpoint: ingestVal.normalized,
        branchId: provBranchId.trim(),
        branchCode: provBranchCode.trim() || undefined,
        branchName: branchDisplayName.trim() || defaultBranchName,
        installationId: provInstallId.trim(),
        installationCode: cleanInstallCode || undefined,
        installationName: installationName.trim() || undefined,
        apiKey: trimmedKey,
        verifyConnection: provVerifyLive,
        autoSyncEnabled: true
      });
      if (!res || !res.success) {
        throw new Error(res?.error || 'Credential enrollment failed');
      }
      // Wipe sensitive key from browser memory immediately
      setProvApiKey('');
      setRegistrationReceipt(res.registration || null);
      if (res.config) setConfig(res.config);
      else await fetchConfig(true);
      setWizardStep(3);
      notify(res.message || 'Installation credentials protected with Windows DPAPI.', 'success');
    } catch (err) {
      setWizardError(err.message || 'Failed to enroll installation credentials.');
    } finally {
      setSubmittingWizard(false);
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

  // Disconnect Confirm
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
      setRegistrationReceipt(null);
      if (res.config) setConfig(res.config);
      else await fetchConfig(true);
      notify(res.message || 'Disconnected from Head Office.', res.remoteRevocationConfirmed ? 'success' : 'warning');
    } catch (err) {
      notify(`Disconnect failed: ${err.message}`, 'error');
    } finally {
      setDisconnecting(false);
    }
  };

  // Requeue single blocked outbox event explicitly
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

  const openWizard = (startStep = 1) => {
    setWizardStep(startStep);
    setWizardError(null);
    setWizardReachability(null);
    setRegistrationReceipt(null);
    setActivationCode('');
    setProvApiKey('');
    setShowWizard(true);
  };

  const openRotateModal = (preferredMode = 'api_key') => {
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
      case 'pending_approval':
        return (
          <span className="ho-badge ho-badge-awaiting" data-testid="ho-status-badge">
            <RefreshCw size={14} className="spin-icon" /> Pending Approval
          </span>
        );
      case 'disabled':
      case 'not_configured':
      default:
        return (
          <span className="ho-badge ho-badge-not-configured" data-testid="ho-status-badge">
            <Radio size={14} /> Not Configured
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
  const healthMeta = HEALTH_META[config?.syncHealth] || HEALTH_META.not_configured;
  const needsCredentialAction = Boolean(config?.isRevoked || config?.isSuspended || config?.isAuthError);
  const wizardVisible = showWizard || !isRegistered;

  return (
    <div className="settings-tab-content-root ho-container" id="tab-panel-headOffice" role="tabpanel" aria-labelledby="tab-btn-headOffice">
      {/* =====================================================================
          1. EXECUTIVE CONNECTION HEADER & QUICK ACTIONS
         ===================================================================== */}
      <section className="ho-card ho-hero-card">
        <div className="ho-hero-top">
          <div className="ho-title-cluster">
            <div className="ho-hero-icon" aria-hidden="true">
              <Server size={23} />
            </div>
            <div>
              <div className="ho-hero-title-row">
                <h2 className="ho-main-title">Head Office Connection</h2>
                {renderStatusBadge()}
                {isRegistered && (
                  <span className="ho-dpapi-chip" title="Installation key encrypted at rest with Windows DPAPI (CurrentUser)">
                    <Lock size={12} /> Windows DPAPI Protected
                  </span>
                )}
              </div>
              <p className="ho-subtitle">
                {config?.statusDescription || 'Secure HTTPS branch-to-Head Office synchronization with local-first offline resilience.'}
              </p>
            </div>
          </div>

          <div className="ho-hero-actions">
            <button
              type="button"
              id="btn-ho-refresh"
              className="ho-btn ho-btn-secondary"
              onClick={() => fetchConfig(true)}
              disabled={refreshing}
              title="Refresh live connection status and outbox telemetry"
            >
              <RefreshCw size={14} className={refreshing ? 'spin-icon' : ''} />
              <span>Refresh</span>
            </button>

            <button
              type="button"
              id="btn-ho-test-connection"
              className="ho-btn ho-btn-secondary"
              onClick={() => handleTestConnection()}
              disabled={testingConnection || (!isRegistered && !portalUrlInput.trim())}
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
                  title={
                    config?.isPaused
                      ? 'Resume automatic sync first'
                      : needsCredentialAction
                        ? 'Rotate or re-activate credentials first'
                        : 'Flush pending outbox events to Head Office now'
                  }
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
                  id="btn-ho-rotate-credentials"
                  className="ho-btn ho-btn-secondary"
                  onClick={() => openRotateModal(needsCredentialAction ? 'activation_code' : 'api_key')}
                >
                  <RotateCw size={14} />
                  <span>Rotate Credentials</span>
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

        {/* KPI Summary Strip */}
        <div className="ho-summary-strip">
          <div className="ho-kpi-tile">
            <span className="ho-kpi-label"><ShieldCheck size={13} /> Sync Health</span>
            <div style={{ marginTop: 2 }}>
              <span className={`ho-badge ${healthMeta.cls}`}>{healthMeta.label}</span>
            </div>
            <span className="ho-kpi-sub">
              {telemetry.syncedOnlyAfterCloudConfirmation ? 'Two-way ACK enforced' : 'Local-first'}
            </span>
          </div>

          <div className="ho-kpi-tile">
            <span className="ho-kpi-label"><Clock size={13} /> Last Successful Sync</span>
            <span className="ho-kpi-value sm">
              {telemetry.lastSuccessfulSyncAt ? formatRelativeTime(telemetry.lastSuccessfulSyncAt) : 'Never'}
            </span>
            <span className="ho-kpi-sub">
              {telemetry.lastSuccessfulSyncAt ? new Date(telemetry.lastSuccessfulSyncAt).toLocaleString() : 'Awaiting first verified sync'}
            </span>
          </div>

          <div className="ho-kpi-tile">
            <span className="ho-kpi-label"><Database size={13} /> Pending Events</span>
            <span className="ho-kpi-value">{telemetry.pendingEvents ?? 0}</span>
            <span className="ho-kpi-sub">
              Buffered safely in transactional outbox
            </span>
          </div>

          <div className="ho-kpi-tile">
            <span className="ho-kpi-label"><CheckCircle2 size={13} /> Delivered / Blocked</span>
            <span className="ho-kpi-value">
              {telemetry.deliveredEvents ?? 0}
              <span style={{ fontSize: 13, fontWeight: 500, color: (telemetry.blockedEvents || 0) > 0 ? '#dc2626' : '#64748b' }}>
                {' '}/ {telemetry.blockedEvents ?? 0} blocked
              </span>
            </span>
            <span className="ho-kpi-sub">
              Idempotent event delivery ledger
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
            </span>
          </div>
        )}

        {/* Revocation / Suspension / Auth Error Banner */}
        {isRegistered && needsCredentialAction && (
          <div className="ho-notice-banner ho-banner-error" role="alert">
            <div className="ho-notice-left">
              <ShieldAlert size={19} className="ho-banner-icon" />
              <div>
                <strong>
                  {config?.isSuspended
                    ? 'Installation Suspended by Head Office'
                    : config?.isRevoked
                      ? 'Installation Credentials Revoked'
                      : 'Installation Authentication Failed'}
                </strong>
                <div>
                  {telemetry.lastError || config?.statusDescription} Local ticketing, queues, printing, and feedback remain 100% operational while events buffer locally.
                </div>
              </div>
            </div>
            <div className="ho-banner-actions">
              <button
                type="button"
                className="ho-btn ho-btn-primary"
                onClick={() => openRotateModal(config?.isRevoked ? 'activation_code' : 'api_key')}
              >
                <KeyRound size={14} />
                <span>{config?.isRevoked ? 'Re-Activate Branch' : 'Rotate Key'}</span>
              </button>
            </div>
          </div>
        )}

        {/* Offline / Retry Backoff Banner */}
        {isRegistered && !needsCredentialAction && !config?.isOnline && !config?.isPaused && (
          <div className="ho-notice-banner ho-banner-warning">
            <div className="ho-notice-left">
              <WifiOff size={18} className="ho-banner-icon" />
              <div>
                <strong>Operating Offline — Transactional Outbox Buffering Active</strong>
                <div>
                  {telemetry.pendingEvents || 0} event(s) safely queued on local PostgreSQL. Automatic recovery will drain all pending events in sequence once Head Office is reachable.
                  {telemetry.nextRetryAttemptAt ? ` Next retry scheduled at ${new Date(telemetry.nextRetryAttemptAt).toLocaleTimeString()}.` : ''}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Standalone Local-First Notice when Unregistered */}
        {!isRegistered && (
          <div className="ho-notice-banner ho-banner-info">
            <div className="ho-notice-left">
              <ShieldCheck size={18} className="ho-banner-icon" />
              <div>
                <strong>Local-First Autonomous Operation</strong>
                <div>
                  This branch operates independently with zero cloud dependency. Register below using a one-time activation code issued by your Head Office Portal to connect exclusively over HTTPS with Windows DPAPI credential protection.
                </div>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* =====================================================================
          2. BRANCH & INSTALLATION IDENTITY + SYNC HEALTH (WHEN REGISTERED)
         ===================================================================== */}
      {isRegistered && (
        <div className="ho-grid-2">
          {/* Branch & Installation Identity Card */}
          <section className="ho-card">
            <div className="ho-card-header">
              <h3 className="ho-card-heading">
                <Building2 size={17} color="#0284c7" />
                Branch &amp; Installation Identity
              </h3>
              <span className="ho-badge ho-badge-connected">Verified Scope</span>
            </div>

            <div className="ho-kv-list">
              <div className="ho-kv-row">
                <span className="ho-kv-key">Branch Name</span>
                <span className="ho-kv-val">{branchIdInfo.branchName || defaultBranchName}</span>
              </div>

              {branchIdInfo.branchCode && (
                <div className="ho-kv-row">
                  <span className="ho-kv-key">Branch Code</span>
                  <span className="ho-kv-val ho-mono">{branchIdInfo.branchCode}</span>
                </div>
              )}

              <div className="ho-kv-row">
                <span className="ho-kv-key">Head Office Branch ID</span>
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
                <span className="ho-kv-key">Installation ID</span>
                <span className="ho-kv-val ho-mono">
                  <span>{installInfo.installationId || '—'}</span>
                  {installInfo.installationId && (
                    <button
                      type="button"
                      className="ho-btn-icon-sm"
                      onClick={() => handleCopy(installInfo.installationId, 'installId')}
                      title="Copy Installation ID"
                    >
                      {copiedKey === 'installId' ? <Check size={13} color="#16a34a" /> : <Copy size={13} />}
                    </button>
                  )}
                </span>
              </div>

              <div className="ho-kv-row">
                <span className="ho-kv-key">Credential Token (Masked)</span>
                <span className="ho-kv-val ho-mono">{installInfo.maskedApiKey || 'Protected in DPAPI'}</span>
              </div>

              <div className="ho-kv-row">
                <span className="ho-kv-key">Credential Storage</span>
                <span className="ho-kv-val">
                  <Lock size={13} color="#059669" />
                  <span>
                    {installInfo.protectionMode === 'windows_dpapi'
                      ? `Windows DPAPI (${installInfo.protectionScope || 'CurrentUser'})`
                      : installInfo.protectionMode || 'Protected Vault'}
                  </span>
                </span>
              </div>

              <div className="ho-kv-row">
                <span className="ho-kv-key">Head Office Portal URL</span>
                <span className="ho-kv-val ho-mono">{config?.portalUrl || installInfo.ingestEndpointDisplay || '—'}</span>
              </div>

              <div className="ho-kv-row">
                <span className="ho-kv-key">Registered / Last Rotated</span>
                <span className="ho-kv-val" style={{ fontSize: 12 }}>
                  {installInfo.registeredAt ? new Date(installInfo.registeredAt).toLocaleDateString() : '—'}
                  {' · '}
                  {installInfo.credentialsRotatedAt ? new Date(installInfo.credentialsRotatedAt).toLocaleDateString() : 'Not rotated'}
                </span>
              </div>
            </div>
          </section>

          {/* Synchronization Controls & Telemetry Card */}
          <section className="ho-card">
            <div className="ho-card-header">
              <h3 className="ho-card-heading">
                <Activity size={17} color="#0284c7" />
                Synchronization &amp; Delivery Controls
              </h3>
              <span className="ho-mono" style={{ fontSize: 11.5, color: '#64748b' }}>
                State: {String(telemetry.syncState || 'idle').toUpperCase()}
              </span>
            </div>

            <div className="ho-kv-list">
              <div className="ho-kv-row">
                <span className="ho-kv-key">Last Successful Sync</span>
                <span className="ho-kv-val" style={{ fontSize: 12.5 }}>{formatTimestamp(telemetry.lastSuccessfulSyncAt)}</span>
              </div>

              <div className="ho-kv-row">
                <span className="ho-kv-key">Last Verified Heartbeat</span>
                <span className="ho-kv-val" style={{ fontSize: 12.5 }}>{formatTimestamp(telemetry.lastHeartbeatAt)}</span>
              </div>

              <div className="ho-kv-row">
                <span className="ho-kv-key">Transactional Outbox</span>
                <span className="ho-kv-val">
                  {telemetry.pendingEvents ?? 0} pending · {telemetry.deliveredEvents ?? 0} delivered · {telemetry.blockedEvents ?? 0} blocked
                </span>
              </div>

              <div className="ho-kv-row">
                <span className="ho-kv-key">Feedback Cloud Pull</span>
                <span className="ho-kv-val" style={{ fontSize: 12.5 }}>
                  {config?.feedbackSync?.totalTemplatesSynced ?? 0} templates · {config?.feedbackSync?.totalQrSubmissionsPulled ?? 0} QR responses
                </span>
              </div>

              <div className="ho-kv-row">
                <span className="ho-kv-key">Retry / Error Status</span>
                <span className="ho-kv-val" style={{ fontSize: 12.5, color: telemetry.lastError ? '#b91c1c' : '#15803d' }}>
                  {telemetry.lastError
                    ? telemetry.lastError
                    : 'No active transport or delivery errors'}
                </span>
              </div>
            </div>

            {/* Automatic Synchronization Toggle */}
            <div className="ho-control-row">
              <div>
                <div className="ho-control-title">Automatic Background Synchronization</div>
                <div className="ho-control-desc">
                  Continuously drains transactional outbox events and pulls Head Office feedback templates.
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

            {/* Sync Interval Selector */}
            <div className="ho-control-row">
              <div>
                <div className="ho-control-title">Sync Polling Interval</div>
                <div className="ho-control-desc">
                  Immediate commits still coalesce and flush automatically when online.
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
          </section>
        </div>
      )}

      {/* =====================================================================
          3. HEAD OFFICE PORTAL URL & SECURE BRANCH REGISTRATION WIZARD
         ===================================================================== */}
      {wizardVisible && (
        <section className="ho-card ho-wizard-card" id="ho-registration-wizard">
          <div className="ho-card-header">
            <h3 className="ho-card-heading">
              <KeyRound size={18} color="#0284c7" />
              Branch Registration Wizard
            </h3>
            {isRegistered && (
              <button
                type="button"
                className="ho-btn ho-btn-secondary"
                onClick={() => setShowWizard(false)}
              >
                Close Wizard
              </button>
            )}
          </div>

          {/* 3-Step Visual Stepper */}
          <div className="ho-stepper" role="list">
            <div className={`ho-step ${wizardStep === 1 ? 'active' : wizardStep > 1 ? 'done' : ''}`} role="listitem">
              <span className="ho-step-num">{wizardStep > 1 ? <Check size={13} /> : '1'}</span>
              <span>Head Office Portal URL</span>
            </div>
            <div className={`ho-step ${wizardStep === 2 ? 'active' : wizardStep > 2 ? 'done' : ''}`} role="listitem">
              <span className="ho-step-num">{wizardStep > 2 ? <Check size={13} /> : '2'}</span>
              <span>Activation Code &amp; Identity</span>
            </div>
            <div className={`ho-step ${wizardStep === 3 ? 'done' : ''}`} role="listitem">
              <span className="ho-step-num">{wizardStep === 3 ? <Check size={13} /> : '3'}</span>
              <span>DPAPI Verification</span>
            </div>
          </div>

          {wizardError && (
            <div className="ho-notice-banner ho-banner-error" style={{ marginTop: 0, marginBottom: 16 }} role="alert">
              <div className="ho-notice-left">
                <AlertCircle size={17} className="ho-banner-icon" />
                <span>{wizardError}</span>
              </div>
            </div>
          )}

          {/* STEP 1: PORTAL URL CONFIGURATION & REACHABILITY */}
          {wizardStep === 1 && (
            <div>
              <div className="ho-form-grid">
                <div className="ho-form-group full">
                  <label className="ho-label" htmlFor="ho-portal-url">
                    Head Office Portal HTTPS URL <span style={{ color: '#dc2626' }}>*</span>
                  </label>
                  <input
                    id="ho-portal-url"
                    type="url"
                    className={`ho-input ${urlValidation.error ? 'ho-input-invalid' : ''}`}
                    placeholder="https://headoffice.your-organization.org"
                    value={portalUrlInput}
                    onChange={(e) => {
                      setPortalUrlInput(e.target.value);
                      setWizardError(null);
                      setWizardReachability(null);
                    }}
                    disabled={checkingWizardUrl || savingUrl}
                  />
                  {urlValidation.error ? (
                    <div className="ho-field-error">
                      <AlertCircle size={13} />
                      <span>{urlValidation.error}</span>
                    </div>
                  ) : (
                    <div className="ho-field-hint">
                      Enter the secure HTTPS URL of your central Head Office Portal or Head Office Sync Gateway. HTTPS with valid TLS certificates is strictly enforced.
                    </div>
                  )}
                </div>

                <div className="ho-form-group full">
                  <label className="ho-label" htmlFor="ho-branch-display-name">
                    Local Branch Display Name
                  </label>
                  <input
                    id="ho-branch-display-name"
                    type="text"
                    className="ho-input"
                    placeholder={defaultBranchName}
                    value={branchDisplayName}
                    onChange={(e) => setBranchDisplayName(e.target.value)}
                  />
                  <div className="ho-field-hint">
                    Identifies this branch workstation during registration. Defaults to your configured organization name.
                  </div>
                </div>
              </div>

              {wizardReachability && (
                <div className={`ho-diagnostic-output ${wizardReachability.success ? 'success' : 'error'}`}>
                  {wizardReachability.success ? <CheckCircle2 size={16} /> : <XCircle size={16} />}
                  <span>
                    {wizardReachability.message}
                    {wizardReachability.latencyMs !== undefined ? ` (${wizardReachability.latencyMs}ms)` : ''}
                  </span>
                </div>
              )}

              <div className="ho-wizard-footer">
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    id="btn-ho-wizard-test"
                    className="ho-btn ho-btn-secondary"
                    onClick={handleWizardVerifyUrl}
                    disabled={checkingWizardUrl || !portalUrlInput.trim() || Boolean(urlValidation.error)}
                  >
                    {checkingWizardUrl ? (
                      <>
                        <RefreshCw size={14} className="spin-icon" />
                        <span>Checking HTTPS Reachability...</span>
                      </>
                    ) : (
                      <>
                        <Globe size={14} />
                        <span>Verify URL Reachability</span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    id="btn-ho-save-url"
                    className="ho-btn ho-btn-secondary"
                    onClick={handleSavePortalUrl}
                    disabled={savingUrl || !portalUrlInput.trim() || Boolean(urlValidation.error)}
                  >
                    <span>{savingUrl ? 'Saving...' : 'Save URL'}</span>
                  </button>
                </div>

                <button
                  type="button"
                  id="btn-ho-wizard-next"
                  className="ho-btn ho-btn-primary"
                  onClick={handleWizardContinueToStep2}
                  disabled={!portalUrlInput.trim() || Boolean(urlValidation.error)}
                >
                  <span>Continue to Activation</span>
                  <ArrowRight size={15} />
                </button>
              </div>
            </div>
          )}

          {/* STEP 2: ACTIVATION CODE OR PRE-ISSUED INSTALLATION CREDENTIALS */}
          {wizardStep === 2 && (
            <form onSubmit={handleSubmitRegistration}>
              <div className="ho-method-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={wizardMethod === 'activation_code'}
                  className={`ho-method-tab ${wizardMethod === 'activation_code' ? 'active' : ''}`}
                  onClick={() => {
                    setWizardMethod('activation_code');
                    setWizardError(null);
                  }}
                >
                  <KeyRound size={14} />
                  <span>One-Time Activation Code (Recommended)</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={wizardMethod === 'preissued'}
                  className={`ho-method-tab ${wizardMethod === 'preissued' ? 'active' : ''}`}
                  onClick={() => {
                    setWizardMethod('preissued');
                    setWizardError(null);
                  }}
                >
                  <Cpu size={14} />
                  <span>Pre-Issued Installation Credentials</span>
                </button>
              </div>

              {wizardMethod === 'activation_code' ? (
                <div className="ho-form-grid">
                  <div className="ho-form-group full">
                    <label className="ho-label" htmlFor="ho-activation-code">
                      One-Time Activation Code <span style={{ color: '#dc2626' }}>*</span>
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
                        setWizardError(null);
                      }}
                      disabled={submittingWizard}
                    />
                    {activationValidation.error ? (
                      <div className="ho-field-error">
                        <AlertCircle size={13} />
                        <span>{activationValidation.error}</span>
                      </div>
                    ) : (
                      <div className="ho-field-hint">
                        Obtain a 24-hour single-use activation code from Head Office Portal → Branch Management → Branch Detail → Connection Status. The code is exchanged once over HTTPS for a unique revocable installation key stored in Windows DPAPI.
                      </div>
                    )}
                  </div>

                  <div className="ho-form-group">
                    <label className="ho-label" htmlFor="ho-installation-code">
                      Installation Code
                    </label>
                    <input
                      id="ho-installation-code"
                      type="text"
                      className="ho-input ho-mono"
                      placeholder="e.g. branch-main-server"
                      value={installationCode}
                      onChange={(e) => setInstallationCode(e.target.value.toLowerCase())}
                      disabled={submittingWizard}
                    />
                    <div className="ho-field-hint">
                      Unique machine slug (3–64 chars: a–z, 0–9, hyphen, underscore).
                    </div>
                  </div>

                  <div className="ho-form-group">
                    <label className="ho-label" htmlFor="ho-installation-name">
                      Installation Name
                    </label>
                    <input
                      id="ho-installation-name"
                      type="text"
                      className="ho-input"
                      placeholder="Primary Queue Server"
                      value={installationName}
                      onChange={(e) => setInstallationName(e.target.value)}
                      disabled={submittingWizard}
                    />
                    <div className="ho-field-hint">
                      Human-readable label shown in Head Office Portal.
                    </div>
                  </div>
                </div>
              ) : (
                <div className="ho-form-grid">
                  <div className="ho-form-group">
                    <label className="ho-label" htmlFor="ho-prov-branch-id">
                      Head Office Branch UUID <span style={{ color: '#dc2626' }}>*</span>
                    </label>
                    <input
                      id="ho-prov-branch-id"
                      type="text"
                      className="ho-input ho-mono"
                      placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                      value={provBranchId}
                      onChange={(e) => setProvBranchId(e.target.value)}
                      disabled={submittingWizard}
                    />
                  </div>

                  <div className="ho-form-group">
                    <label className="ho-label" htmlFor="ho-prov-install-id">
                      Installation UUID <span style={{ color: '#dc2626' }}>*</span>
                    </label>
                    <input
                      id="ho-prov-install-id"
                      type="text"
                      className="ho-input ho-mono"
                      placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                      value={provInstallId}
                      onChange={(e) => setProvInstallId(e.target.value)}
                      disabled={submittingWizard}
                    />
                  </div>

                  <div className="ho-form-group">
                    <label className="ho-label" htmlFor="ho-prov-branch-code">
                      Branch Code (Optional)
                    </label>
                    <input
                      id="ho-prov-branch-code"
                      type="text"
                      className="ho-input ho-mono"
                      placeholder="e.g. BR-01"
                      value={provBranchCode}
                      onChange={(e) => setProvBranchCode(e.target.value)}
                      disabled={submittingWizard}
                    />
                  </div>

                  <div className="ho-form-group">
                    <label className="ho-label" htmlFor="ho-prov-install-code">
                      Installation Code
                    </label>
                    <input
                      id="ho-prov-install-code"
                      type="text"
                      className="ho-input ho-mono"
                      placeholder="e.g. branch-main-server"
                      value={installationCode}
                      onChange={(e) => setInstallationCode(e.target.value.toLowerCase())}
                      disabled={submittingWizard}
                    />
                  </div>

                  <div className="ho-form-group full">
                    <label className="ho-label" htmlFor="ho-prov-endpoint">
                      Head Office HTTPS Ingestion Gateway URL <span style={{ color: '#dc2626' }}>*</span>
                    </label>
                    <input
                      id="ho-prov-endpoint"
                      type="url"
                      className="ho-input ho-mono"
                      placeholder="https://gateway.your-organization.org/functions/v1/branch-sync-ingest"
                      value={provIngestEndpoint}
                      onChange={(e) => setProvIngestEndpoint(e.target.value)}
                      disabled={submittingWizard}
                    />
                  </div>

                  <div className="ho-form-group full">
                    <label className="ho-label" htmlFor="ho-prov-api-key">
                      Installation Key (<code>inst_live_...</code>) <span style={{ color: '#dc2626' }}>*</span>
                    </label>
                    <input
                      id="ho-prov-api-key"
                      type="password"
                      autoComplete="new-password"
                      className="ho-input ho-mono"
                      placeholder="inst_live_..."
                      value={provApiKey}
                      onChange={(e) => setProvApiKey(e.target.value)}
                      disabled={submittingWizard}
                    />
                    <div className="ho-field-hint">
                      Encrypted immediately by the branch backend using Windows DPAPI (CurrentUser). Never stored in browser storage or database tables.
                    </div>
                  </div>

                  <div className="ho-form-group full">
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={provVerifyLive}
                        onChange={(e) => setProvVerifyLive(e.target.checked)}
                        disabled={submittingWizard}
                      />
                      <span>Verify credentials live against Head Office gateway before saving</span>
                    </label>
                  </div>
                </div>
              )}

              <div className="ho-wizard-footer">
                <button
                  type="button"
                  className="ho-btn ho-btn-secondary"
                  onClick={() => {
                    setWizardStep(1);
                    setWizardError(null);
                  }}
                  disabled={submittingWizard}
                >
                  <ArrowLeft size={14} />
                  <span>Back</span>
                </button>

                <button
                  type="submit"
                  id="btn-ho-wizard-register"
                  className="ho-btn ho-btn-primary"
                  disabled={submittingWizard}
                >
                  {submittingWizard ? (
                    <>
                      <RefreshCw size={15} className="spin-icon" />
                      <span>Exchanging &amp; Encrypting Credentials...</span>
                    </>
                  ) : (
                    <>
                      <ShieldCheck size={15} />
                      <span>
                        {wizardMethod === 'activation_code'
                          ? 'Register Branch & Protect Credentials'
                          : 'Verify & Save Installation Credentials'}
                      </span>
                    </>
                  )}
                </button>
              </div>
            </form>
          )}

          {/* STEP 3: VERIFIED REGISTRATION RECEIPT */}
          {wizardStep === 3 && (
            <div className="ho-success-summary">
              <div className="ho-success-header">
                <CheckCircle2 size={22} />
                <span>Branch Successfully Registered &amp; Secured with Windows DPAPI</span>
              </div>
              <p style={{ margin: 0, fontSize: 13.5, color: '#14532d' }}>
                Unique revocable installation credentials have been encrypted at rest via Windows DPAPI on this branch server. Automatic transactional outbox synchronization is now active.
              </p>

              {registrationReceipt && (
                <div className="ho-kv-list">
                  <div className="ho-kv-row">
                    <span className="ho-kv-key">Branch Identity</span>
                    <span className="ho-kv-val">
                      {registrationReceipt.branchName || defaultBranchName}
                      {registrationReceipt.branchCode ? ` (${registrationReceipt.branchCode})` : ''}
                    </span>
                  </div>
                  <div className="ho-kv-row">
                    <span className="ho-kv-key">Branch UUID</span>
                    <span className="ho-kv-val ho-mono">{registrationReceipt.branchId}</span>
                  </div>
                  <div className="ho-kv-row">
                    <span className="ho-kv-key">Installation ID</span>
                    <span className="ho-kv-val ho-mono">{registrationReceipt.installationId}</span>
                  </div>
                  <div className="ho-kv-row">
                    <span className="ho-kv-key">Masked Key</span>
                    <span className="ho-kv-val ho-mono">{registrationReceipt.maskedApiKey}</span>
                  </div>
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  id="btn-ho-wizard-finish"
                  className="ho-btn ho-btn-success"
                  onClick={() => setShowWizard(false)}
                >
                  <Check size={15} />
                  <span>Done</span>
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {/* =====================================================================
          4. ADVANCED DIAGNOSTICS, BLOCKED OUTBOX RECOVERY & LOCAL METRICS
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
            <span>Advanced Diagnostics &amp; Outbox Recovery</span>
          </span>
          <span className="ho-advanced-toggle-hint">
            {showAdvanced ? 'Hide details' : 'Local branch UUID, blocked events & live local metrics'}
          </span>
        </button>

        {showAdvanced && (
          <div className="ho-advanced-body">
            {/* Local Permanent Identity & Gateway Metadata */}
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 8, flexWrap: 'wrap' }}>
                <h4 style={{ margin: 0, fontSize: 13.5, fontWeight: 700 }}>
                  Local Workstation &amp; Transport Security
                </h4>
                {isRegistered && (
                  <button
                    type="button"
                    id="btn-ho-open-reregister-wizard"
                    className="ho-btn ho-btn-secondary"
                    style={{ padding: '6px 12px', minHeight: 32, fontSize: 12 }}
                    onClick={() => openWizard(1)}
                  >
                    <Globe size={13} />
                    <span>Re-Register / Switch Portal</span>
                  </button>
                )}
              </div>
              <div className="ho-kv-list">
                <div className="ho-kv-row">
                  <span className="ho-kv-key">Local Permanent Branch UUID</span>
                  <span className="ho-kv-val ho-mono">
                    <span>{branchIdInfo.localBranchUuid || config?.branchUuid || '—'}</span>
                    {(branchIdInfo.localBranchUuid || config?.branchUuid) && (
                      <button
                        type="button"
                        className="ho-btn-icon-sm"
                        onClick={() => handleCopy(branchIdInfo.localBranchUuid || config?.branchUuid, 'localUuid')}
                        title="Copy Local Branch UUID"
                      >
                        {copiedKey === 'localUuid' ? <Check size={13} color="#16a34a" /> : <Copy size={13} />}
                      </button>
                    )}
                  </span>
                </div>
                <div className="ho-kv-row">
                  <span className="ho-kv-key">Masked Ingestion Endpoint</span>
                  <span className="ho-kv-val ho-mono">{installInfo.ingestEndpointDisplay || 'Not configured'}</span>
                </div>
                <div className="ho-kv-row">
                  <span className="ho-kv-key">Transport Security</span>
                  <span className="ho-kv-val">HTTPS · TLS 1.2+ · DNS Pinning · Zero Redirects · No Supabase Keys</span>
                </div>
              </div>
            </div>

            {/* Blocked / Quarantined Outbox Events */}
            {isRegistered && (
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                  <div>
                    <h4 style={{ margin: 0, fontSize: 13.5, fontWeight: 700 }}>
                      Blocked / Quarantined Outbox Events ({blockedTotal})
                    </h4>
                    <div className="ho-field-hint">
                      Events rejected permanently or exceeding retry limits are fenced per aggregate without blocking healthy queues.
                    </div>
                  </div>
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
                      <span>No blocked or quarantined outbox events. All aggregates are flowing normally.</span>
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

            {/* Local Branch Operational Metrics Preview */}
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <h4 style={{ margin: 0, fontSize: 13.5, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Layers size={15} color="#0284c7" /> Local Branch Operational Snapshot
                </h4>
                <span className="ho-field-hint">
                  Timezone: {config?.metricsPreview?.facilityTimezone || branchIdInfo.timezone || 'Asia/Karachi'}
                </span>
              </div>
              <div className="ho-field-hint" style={{ marginTop: 4 }}>
                Local counts reflect authoritative on-premise PostgreSQL state and do not prove Head Office synchronization until acknowledged.
              </div>
              <div className="ho-metrics-grid">
                <div className="ho-metric-card">
                  <div className="ho-metric-label">Waiting in Queue</div>
                  <div className="ho-metric-value" style={{ color: '#0284c7' }}>
                    {config?.metricsPreview?.waitingTickets ?? 0}
                  </div>
                </div>
                <div className="ho-metric-card">
                  <div className="ho-metric-label">Currently Serving</div>
                  <div className="ho-metric-value" style={{ color: '#059669' }}>
                    {config?.metricsPreview?.servingTickets ?? 0}
                  </div>
                </div>
                <div className="ho-metric-card">
                  <div className="ho-metric-label">Completed Today</div>
                  <div className="ho-metric-value">
                    {config?.metricsPreview?.completedTodayTickets ?? 0}
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* =====================================================================
          5. CREDENTIAL ROTATION & REVOCATION RECOVERY MODAL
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
                  aria-selected={rotateMode === 'api_key'}
                  className={`ho-method-tab ${rotateMode === 'api_key' ? 'active' : ''}`}
                  onClick={() => {
                    setRotateMode('api_key');
                    setRotateError(null);
                  }}
                >
                  <KeyRound size={14} />
                  <span>New Installation Key</span>
                </button>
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
              </div>

              {rotateError && (
                <div className="ho-notice-banner ho-banner-error" style={{ marginTop: 0, marginBottom: 14 }} role="alert">
                  <div className="ho-notice-left">
                    <AlertCircle size={16} className="ho-banner-icon" />
                    <span>{rotateError}</span>
                  </div>
                </div>
              )}

              {rotateMode === 'api_key' ? (
                <div className="ho-form-group">
                  <label className="ho-label" htmlFor="ho-rotate-api-key">
                    New Rotated Installation Key (<code>inst_live_...</code>)
                  </label>
                  <input
                    id="ho-rotate-api-key"
                    type="password"
                    autoComplete="new-password"
                    className="ho-input ho-mono"
                    placeholder="inst_live_..."
                    value={rotateApiKey}
                    onChange={(e) => setRotateApiKey(e.target.value)}
                    disabled={rotating}
                  />
                  <div className="ho-field-hint">
                    Generate a rotated key in Head Office Portal first. When verification is enabled, the branch tests the new key before overwriting the Windows DPAPI vault.
                  </div>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, marginTop: 6, fontSize: 13, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={rotateVerifyBeforeCommit}
                      onChange={(e) => setRotateVerifyBeforeCommit(e.target.checked)}
                      disabled={rotating}
                    />
                    <span>Verify new key with Head Office before committing to DPAPI vault</span>
                  </label>
                </div>
              ) : (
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
                    Use a fresh activation code from Head Office Portal to recover from revoked or replaced credentials without losing pending local outbox records.
                  </div>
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
                      <span>Rotating...</span>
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
                <li>Background outbox synchronization and feedback template pulls stop immediately.</li>
                <li>Windows DPAPI installation credentials are permanently wiped from this server.</li>
                <li>Remote revocation notification is attempted with a bounded 5-second timeout.</li>
                <li>Local queues, tickets, feedback records, and permanent local Branch UUID remain untouched.</li>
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
