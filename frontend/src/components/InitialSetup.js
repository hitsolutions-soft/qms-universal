import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle } from 'lucide-react';
import { settingsService } from '../services/settingsService';
import { apiService } from '../services/apiService';
import { workstationService } from '../services/workstationService';
import { useSettings } from '../context/SettingsContext';
import { getApiUrl } from '../utils/getBaseUrl';
import authStorage from '../utils/authStorage';
import '../styles/InitialSetup.css';
import { organizationNameNeedsPrompt } from '../utils/organizationName';

const WORKSTATION_ROLE_IDS = new Set(['reception', 'counter', 'dispenser', 'waiting', 'department']);

// Crisp outline SVG icons matching design reference precisely
const ServerRackIcon = ({ size = 30, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <rect x="5" y="5" width="22" height="6" rx="1.5" />
    <rect x="5" y="13" width="22" height="6" rx="1.5" />
    <rect x="5" y="21" width="22" height="6" rx="1.5" />
    <circle cx="8.5" cy="8" r="0.75" fill="currentColor" />
    <circle cx="11.5" cy="8" r="0.75" fill="currentColor" />
    <circle cx="14.5" cy="8" r="0.75" fill="currentColor" />
    <line x1="18.5" y1="8" x2="23.5" y2="8" />
    <circle cx="8.5" cy="16" r="0.75" fill="currentColor" />
    <circle cx="11.5" cy="16" r="0.75" fill="currentColor" />
    <circle cx="14.5" cy="16" r="0.75" fill="currentColor" />
    <line x1="18.5" y1="16" x2="23.5" y2="16" />
    <circle cx="8.5" cy="24" r="0.75" fill="currentColor" />
    <circle cx="11.5" cy="24" r="0.75" fill="currentColor" />
    <circle cx="14.5" cy="24" r="0.75" fill="currentColor" />
    <line x1="18.5" y1="24" x2="23.5" y2="24" />
  </svg>
);

const ReceptionDeskIcon = ({ size = 30, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <circle cx="16" cy="8" r="3.5" />
    <path d="M11 15c0-2.5 2.2-4 5-4s5 1.5 5 4" />
    <rect x="5" y="15" width="22" height="12" rx="1.5" />
    <line x1="5" y1="20.5" x2="27" y2="20.5" />
  </svg>
);

const CounterMonitorIcon = ({ size = 30, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <rect x="5" y="6" width="22" height="15" rx="2" />
    <line x1="16" y1="21" x2="16" y2="25" />
    <line x1="11" y1="25" x2="21" y2="25" />
  </svg>
);

const TicketDispenserIcon = ({ size = 30, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M7 8h18a2 2 0 0 1 2 2v3a3 3 0 0 0 0 6v3a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-3a3 3 0 0 0 0-6V10a2 2 0 0 1 2-2z" />
    <line x1="11" y1="13" x2="21" y2="13" />
    <line x1="11" y1="19" x2="21" y2="19" />
  </svg>
);

const WaitingDisplayIcon = ({ size = 30, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <rect x="4" y="7" width="24" height="15" rx="2" />
    <line x1="16" y1="22" x2="16" y2="26" />
    <line x1="11" y1="26" x2="21" y2="26" />
  </svg>
);

const DepartmentDisplayIcon = ({ size = 30, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <rect x="6" y="5" width="20" height="22" rx="2" />
    <line x1="11" y1="10" x2="13" y2="10" />
    <line x1="19" y1="10" x2="21" y2="10" />
    <line x1="11" y1="15" x2="13" y2="15" />
    <line x1="19" y1="15" x2="21" y2="15" />
    <path d="M13 27v-6h6v6" />
  </svg>
);

const DEVICE_ROLES = [
  {
    id: 'server',
    title: 'Main server',
    desc: 'Runs the central queue and connects other devices.',
    Icon: ServerRackIcon
  },
  {
    id: 'reception',
    title: 'Reception',
    desc: 'Use the reception workstation.',
    Icon: ReceptionDeskIcon
  },
  {
    id: 'counter',
    title: 'Counter',
    desc: 'Call, recall, and manage service tickets.',
    Icon: CounterMonitorIcon
  },
  {
    id: 'dispenser',
    title: 'Ticket dispenser',
    desc: 'Let visitors select a service and print a ticket.',
    Icon: TicketDispenserIcon
  },
  {
    id: 'waiting',
    title: 'Waiting area display',
    desc: 'Show called tickets and play announcements.',
    Icon: WaitingDisplayIcon
  },
  {
    id: 'department',
    title: 'Department display',
    desc: 'Dedicated display monitor for a specific department waiting section.',
    Icon: DepartmentDisplayIcon
  }
];

// Crisp outline SVG icons matching design reference precisely
const HospitalIcon = ({ size = 26, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <rect x="10" y="4" width="12" height="24" rx="2" />
    <line x1="13" y1="9" x2="19" y2="9" />
    <line x1="13" y1="13" x2="19" y2="13" />
    <path d="M4 14h6v14H5a1 1 0 0 1-1-1V15a1 1 0 0 1 1-1z" />
    <path d="M22 14h6a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-6V14z" />
    <circle cx="7" cy="18" r="0.75" fill="currentColor" stroke="none" />
    <circle cx="7" cy="22" r="0.75" fill="currentColor" stroke="none" />
    <circle cx="25" cy="18" r="0.75" fill="currentColor" stroke="none" />
    <circle cx="25" cy="22" r="0.75" fill="currentColor" stroke="none" />
    <path d="M14 28v-4a2 2 0 0 1 4 0v4" />
  </svg>
);

const LanNetworkIcon = ({ size = 26, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <rect x="10" y="4" width="12" height="9" rx="1.5" />
    <path d="M13 8h6" />
    <path d="M16 13v6" />
    <path d="M6 19h20" />
    <path d="M6 19v3" />
    <path d="M26 19v3" />
    <rect x="2" y="22" width="8" height="6" rx="1" />
    <rect x="22" y="22" width="8" height="6" rx="1" />
  </svg>
);

const ShieldCheckIcon = ({ size = 26, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M16 3L5 7.5v7.5c0 7.2 4.6 13.5 11 15 6.4-1.5 11-7.8 11-15V7.5L16 3z" />
    <path d="M11 16l3.5 3.5L21 12" strokeWidth="2.2" />
  </svg>
);

const ShieldLockIcon = ({ size = 16, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
  </svg>
);

const EyeIcon = ({ size = 18, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
    <circle cx="12" cy="12" r="3" />
  </svg>
);

const EyeOffIcon = ({ size = 18, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
    <line x1="1" y1="1" x2="23" y2="23" />
  </svg>
);

const LockIcon = ({ size = 20, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </svg>
);

const UserOutlineIcon = ({ size = 24, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
    <circle cx="12" cy="7" r="4" />
  </svg>
);

const InfoIcon = ({ size = 20, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <circle cx="12" cy="12" r="10" />
    <path d="M12 16v-4" />
    <path d="M12 8h.01" />
  </svg>
);

const CloudUploadIcon = ({ size = 34, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M25 21a5 5 0 0 0-1.8-9.7A7 7 0 0 0 9.5 9.8 5.5 5.5 0 0 0 6 20.2" />
    <polyline points="12 17 16 13 20 17" />
    <line x1="16" y1="13" x2="16" y2="24" />
  </svg>
);

const ArrowRightIcon = ({ size = 16, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <path d="M5 12h14" />
    <path d="M12 5l7 7-7 7" />
  </svg>
);

const CopyIcon = ({ size = 18, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </svg>
);

const CheckIcon = ({ size = 16, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden="true"
  >
    <polyline points="20 6 9 17 4 12" />
  </svg>
);

const NeutralCircleIcon = ({ size = 18, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 20 20"
    fill="none"
    className={className}
    aria-hidden="true"
  >
    <circle cx="10" cy="10" r="8" stroke="#94A3B8" strokeWidth="2" />
  </svg>
);

const SpinnerIcon = ({ size = 18, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    className={`qms-spinner ${className}`}
    aria-hidden="true"
  >
    <circle cx="12" cy="12" r="9" stroke="#DBEAFE" strokeWidth="3" />
    <path
      d="M12 3a9 9 0 0 1 9 9"
      stroke="#0062D2"
      strokeWidth="3"
      strokeLinecap="round"
    />
  </svg>
);

const SuccessCircleIcon = ({ size = 18, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 20 20"
    fill="none"
    className={className}
    aria-hidden="true"
  >
    <circle cx="10" cy="10" r="9" fill="#16A34A" />
    <path
      d="M6 10l2.5 2.5 5.5-5.5"
      stroke="#FFFFFF"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const ErrorCircleIcon = ({ size = 18, className = '' }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 20 20"
    fill="none"
    className={className}
    aria-hidden="true"
  >
    <circle cx="10" cy="10" r="9" fill="#DC2626" />
    <path
      d="M7 7l6 6M13 7l-6 6"
      stroke="#FFFFFF"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const STEPS = [
  { num: 1, label: 'Welcome' },
  { num: 2, label: 'Organization information' },
  { num: 3, label: 'Device role' },
  { num: 4, label: 'Network connection' },
  { num: 5, label: 'Create Administrator' },
  { num: 6, label: 'Review setup' },
  { num: 7, label: 'Complete' }
];

const InitialSetup = ({ onSetupComplete }) => {
  const navigate = useNavigate();
  const { settings, isSetupComplete, setIsSetupComplete, saveDeviceConfig, setDeviceRole: setContextDeviceRole } = useSettings();

  const [currentStep, setCurrentStep] = useState(1);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  // Scroll container ref for resetting scroll to top on step transitions
  const contentScrollRef = useRef(null);

  // Field-level refs for focus management upon validation error
  const hospitalNameInputRef = useRef(null);
  const logoFileInputRef = useRef(null);
  const serverHostInputRef = useRef(null);
  const serverPortInputRef = useRef(null);
  const adminUsernameInputRef = useRef(null);
  const adminPasswordInputRef = useRef(null);
  const adminConfirmPasswordInputRef = useRef(null);
  const roleSectionRef = useRef(null);

  // Step heading ref for programmatic focus on step change
  const stepHeadingRef = useRef(null);

  // Password visibility toggles
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  // Field-level error messages
  const [fieldErrors, setFieldErrors] = useState({});

  // Detect active port from current window location (e.g. 5001 in preview) or fallback
  const detectActivePort = () => {
    if (typeof window !== 'undefined' && window.location.port) {
      const p = Number(window.location.port);
      if (!isNaN(p) && p > 0) return p;
    }
    return 5200;
  };

  // Step 2: Organization Information (Starts empty unless intentionally entered)
  const [hospitalInfo, setHospitalInfo] = useState({
    hospitalName: organizationNameNeedsPrompt(settings?.hospitalName) ? '' : settings.hospitalName.trim(),
    address: settings?.address || '',
    phone: settings?.phone || '',
    email: settings?.email || '',
    hospitalLogo: settings?.hospitalLogo || ''
  });
  const [logoUploading, setLogoUploading] = useState(false);
  const [logoPreview, setLogoPreview] = useState('');
  const [logoFileName, setLogoFileName] = useState('');
  const [logoFileSize, setLogoFileSize] = useState('');
  const [isDragging, setIsDragging] = useState(false);

  // Step 3: Device Role Selection
  // installationMode from NSIS (server|client) constrains which roles are offered.
  // Combined Main Server + Local Workstation keeps installationMode=server while
  // deviceRole may be dispenser/counter/reception/waiting/department.
  const [installationMode, setInstallationMode] = useState('server');
  const [installerModeLocked, setInstallerModeLocked] = useState(false);
  const [localWorkstationEnabled, setLocalWorkstationEnabled] = useState(false);
  const [hospitalSetupComplete, setHospitalSetupComplete] = useState(false);
  const [selectedRole, setSelectedRole] = useState('server');
  const [pairingCode, setPairingCode] = useState('');
  const [registrationNotice, setRegistrationNotice] = useState('');
  const isCombinedLocalRole = installationMode === 'server'
    && localWorkstationEnabled
    && WORKSTATION_ROLE_IDS.has(selectedRole);
  const needsLocalAdminAccount = installationMode === 'server'
    && !hospitalSetupComplete
    && (selectedRole === 'server' || localWorkstationEnabled);

  // Step 4: Network Configuration
  const [networkConfig, setNetworkConfig] = useState({
    serverHost: '127.0.0.1',
    serverPort: detectActivePort(),
    detectedIp: '127.0.0.1',
    hostname: 'SERVER-PC'
  });
  const [availableInterfaces, setAvailableInterfaces] = useState([]);
  const [copiedAddress, setCopiedAddress] = useState(false);
  const [connectionTestState, setConnectionTestState] = useState('initial'); // 'initial' | 'running' | 'success' | 'failure'
  const [connectionErrorType, setConnectionErrorType] = useState(''); // 'unreachable' | 'incompatible_endpoint' | 'database_unavailable' | ''
  const [testErrorMessage, setTestErrorMessage] = useState('');
  const testRequestIdRef = useRef(0);
  const copyTimeoutRef = useRef(null);

  // Setup token readiness tracking for server role
  const [tokenReadiness, setTokenReadiness] = useState({ checked: false, available: false, status: '', error: '' });
  const [isCheckingToken, setIsCheckingToken] = useState(false);

  // Derived testing flag for backward compatibility
  const testingConnection = connectionTestState === 'running';

  // Step 5: Administrator Account
  const [adminAccount, setAdminAccount] = useState({
    username: '',
    password: '',
    confirmPassword: '',
    fullName: '',
    email: ''
  });

  // Read-only Head Office cloud sync diagnostics (Main Server only).
  // Branch setup never accepts direct Supabase credentials; Head Office sync is configured via DPAPI vault in Settings.
  const [cloudConfig, setCloudConfig] = useState({
    migrationGuidance: [],
    lastError: ''
  });
  // Derived from backend /sync/status once an administrator is authenticated.
  // available_after_setup | not_configured | enabled | paused | schema_incomplete | offline | auth_error | error | checking
  const [cloudConfigStatus, setCloudConfigStatus] = useState('available_after_setup');
  const [cloudStatusLabel, setCloudStatusLabel] = useState('Available After Setup');
  const [cloudStatusMessage, setCloudStatusMessage] = useState(
    'Not Configured. Head Office sync can be viewed and activated after administrator sign-in under Settings → Head Office Connection.'
  );
  const [cloudAlreadyProvisioned, setCloudAlreadyProvisioned] = useState(false);

  // Step 7: Completed State & Routing
  const [confirmedSummary, setConfirmedSummary] = useState({
    hospitalName: '',
    deviceRole: '',
    serverAddress: ''
  });
  const [copiedSummaryAddress, setCopiedSummaryAddress] = useState(false);
  const [isLaunching, setIsLaunching] = useState(false);
  const [launchError, setLaunchError] = useState('');
  const completeHeadingRef = useRef(null);
  const copySummaryTimeoutRef = useRef(null);

  // Set window title on mount
  useEffect(() => {
    document.title = 'HitzQMS — Initial Setup';
  }, []);

  // Prevent accessing setup wizard if setup is already complete
  useEffect(() => {
    if (isSetupComplete) {
      navigate('/login', { replace: true });
    }
  }, [isSetupComplete, navigate]);

  // Reset content container to top and focus new heading on every step change
  useEffect(() => {
    if (contentScrollRef.current) {
      contentScrollRef.current.scrollTop = 0;
    }
    const timer = setTimeout(() => {
      if (stepHeadingRef.current) {
        stepHeadingRef.current.focus();
      }
    }, 40);
    return () => clearTimeout(timer);
  }, [currentStep]);

  // Load Network & Local Config Info on mount
  useEffect(() => {
    fetchNetworkAndDeviceConfig();
  }, []);

  const applyCloudStatusFromApi = useCallback((data) => {
    if (!data || data.success === false) {
      setCloudAlreadyProvisioned(false);
      setCloudConfigStatus('not_configured');
      setCloudStatusLabel('Not configured');
      setCloudStatusMessage('Head Office sync is not configured — local offline mode');
      return;
    }

    const provisioned = Boolean(data.isProvisioned || data.credentialsConfigured);
    setCloudAlreadyProvisioned(provisioned);

    const status = String(data.cloudStatus || '');
    const label = data.cloudStatusLabel || '';
    const message = data.cloudStatusMessage || data.lastError || '';

    if (!provisioned || status === 'not_provisioned') {
      setCloudConfigStatus('not_configured');
      setCloudStatusLabel(label || 'Not configured');
      setCloudStatusMessage(message || 'Head Office sync is not configured — local offline mode');
      return;
    }

    if (status === 'auth_error') {
      setCloudConfigStatus('auth_error');
      setCloudStatusLabel(label || 'Authentication/configuration error');
      setCloudStatusMessage(message || data.lastError || 'Invalid cloud credentials');
      return;
    }

    if (status === 'schema_incomplete') {
      setCloudConfigStatus('schema_incomplete');
      setCloudStatusLabel(label || 'Schema incomplete');
      setCloudStatusMessage(message || 'Credentials saved but cloud schema is not validated');
      return;
    }

    if (status === 'paused' || data.isPaused === true) {
      setCloudConfigStatus('paused');
      setCloudStatusLabel(label || 'Sync paused');
      setCloudStatusMessage(message || 'Cloud sync is paused; local queue continues');
      return;
    }

    if (status === 'internet_unavailable' || (data.isOnline === false && provisioned)) {
      setCloudConfigStatus('offline');
      setCloudStatusLabel(label || 'Internet unavailable');
      setCloudStatusMessage(message || 'Credentials saved; will sync when online');
      return;
    }

    if (status === 'syncing' || status === 'connected' || data.isOnline === true) {
      setCloudConfigStatus('enabled');
      setCloudStatusLabel(label || (status === 'syncing' ? 'Syncing' : 'Connected'));
      setCloudStatusMessage(
        message ||
        (status === 'syncing'
          ? 'Synchronizing pending records to Head Office'
          : 'Head Office synchronization active and connected')
      );
      return;
    }

    setCloudConfigStatus(provisioned ? 'paused' : 'not_configured');
    setCloudStatusLabel(label || (provisioned ? 'Configured' : 'Not configured'));
    setCloudStatusMessage(message || '');
  }, []);

  const hasAuthenticatedAdminSession = useCallback(() => {
    const token = authStorage.getToken();
    if (!token) return false;
    if (typeof authStorage.isTokenExpired === 'function' && authStorage.isTokenExpired(0)) {
      return false;
    }
    const user = authStorage.getUser();
    return Boolean(user && user.role === 'admin');
  }, []);

  const refreshCloudStatus = useCallback(async () => {
    if (installationMode !== 'server') return null;

    // Never call authenticated Head Office sync-status endpoints before administrator authentication.
    if (!hasAuthenticatedAdminSession()) {
      setCloudAlreadyProvisioned(false);
      setCloudConfigStatus('available_after_setup');
      setCloudStatusLabel('Available After Setup');
      setCloudStatusMessage(
        'Not Configured. Sign in as administrator after setup to view Head Office sync status or activate Head Office connection.'
      );
      setCloudConfig((prev) => ({ ...prev, lastError: '' }));
      return null;
    }

    try {
      const data = await apiService.get('/sync/status');
      applyCloudStatusFromApi(data);
      if (data && Array.isArray(data.migrationGuidance)) {
        setCloudConfig((prev) => ({ ...prev, migrationGuidance: data.migrationGuidance }));
      }
      setCloudConfig((prev) => ({
        ...prev,
        lastError: (data && (data.lastError || data.lastOutboxError)) || ''
      }));
      return data;
    } catch (err) {
      const msg = err?.message || '';
      const isAuthRequired =
        err?.status === 401 ||
        err?.code === 'AUTH_REQUIRED' ||
        /access token required|authentication required/i.test(msg);
      if (isAuthRequired) {
        setCloudAlreadyProvisioned(false);
        setCloudConfigStatus('available_after_setup');
        setCloudStatusLabel('Available After Setup');
        setCloudStatusMessage(
          'Not Configured. Sign in as administrator after setup to view Head Office sync status.'
        );
        setCloudConfig((prev) => ({ ...prev, lastError: '' }));
        return null;
      }
      setCloudConfigStatus('error');
      setCloudStatusLabel('Status unavailable');
      setCloudStatusMessage(msg || 'Could not read cloud sync status from server');
      setCloudConfig((prev) => ({ ...prev, lastError: msg }));
      return null;
    }
  }, [installationMode, hasAuthenticatedAdminSession, applyCloudStatusFromApi]);

  // Read real backend cloud provisioning ONLY when an administrator session is already authenticated
  useEffect(() => {
    if (installationMode !== 'server') return undefined;
    let cancelled = false;
    (async () => {
      if (cancelled) return;
      await refreshCloudStatus();
    })();
    return () => {
      cancelled = true;
    };
  }, [installationMode, networkConfig.serverPort, refreshCloudStatus]);

  // Detect whether organization/admin setup is already complete on the hosted Main Server.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const status = await settingsService.checkSetupStatus();
        if (!cancelled) setHospitalSetupComplete(Boolean(status && status.isSetupComplete));
      } catch (_) {
        if (!cancelled) setHospitalSetupComplete(false);
      }
    })();
    return () => { cancelled = true; };
  }, [networkConfig.serverPort, selectedRole]);

  // Cleanup copy timeouts and clear in-memory passwords on unmount
  useEffect(() => {
    return () => {
      if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
      if (copySummaryTimeoutRef.current) clearTimeout(copySummaryTimeoutRef.current);
      setAdminAccount(prev => ({
        ...prev,
        password: '',
        confirmPassword: ''
      }));
    };
  }, []);

  // Role-aware network address behavior
  useEffect(() => {
    if (selectedRole === 'server') {
      setNetworkConfig(prev => ({
        ...prev,
        serverHost: prev.detectedIp || '127.0.0.1'
      }));
    } else if (installationMode === 'server' && localWorkstationEnabled) {
      // Combined same-machine workstation: validated loopback only.
      setNetworkConfig(prev => ({
        ...prev,
        serverHost: '127.0.0.1'
      }));
    } else {
      setNetworkConfig(prev => {
        // Do not mistake the client computer's own IP for the server address
        if (prev.serverHost === prev.detectedIp || prev.serverHost === '127.0.0.1') {
          return { ...prev, serverHost: '' };
        }
        return prev;
      });
    }
  }, [selectedRole, installationMode, localWorkstationEnabled]);

  // Invalidate connection check results when address, port, or role changes
  useEffect(() => {
    setConnectionTestState('initial');
    setTestErrorMessage('');
    testRequestIdRef.current += 1;
  }, [networkConfig.serverHost, networkConfig.serverPort, selectedRole]);

  // Standalone token readiness verification (Main Server hosting path, including combined).
  const verifyTokenReadiness = useCallback(async () => {
    if (installationMode !== 'server') return;
    if (selectedRole !== 'server' && !localWorkstationEnabled) return;
    setIsCheckingToken(true);
    try {
      if (window.electronAPI && typeof window.electronAPI.getSetupTokenStatus === 'function') {
        const res = await window.electronAPI.getSetupTokenStatus();
        if (res && res.ready) {
          setTokenReadiness({ checked: true, available: true, status: 'ready', error: '' });
        } else {
          setTokenReadiness({
            checked: true,
            available: false,
            status: (res && res.status) || 'missing_token',
            error: (res && res.message) || 'A valid one-time setup token could not be verified.'
          });
        }
      } else if (window.electronAPI && typeof window.electronAPI.getSetupToken === 'function') {
        const token = await window.electronAPI.getSetupToken();
        const rawStr = typeof token === 'string' ? token : (token && token.token ? token.token : '');
        if (rawStr && rawStr.trim().length > 0) {
          setTokenReadiness({ checked: true, available: true, status: 'ready', error: '' });
        } else {
          setTokenReadiness({
            checked: true,
            available: false,
            status: 'missing_token',
            error: 'A valid one-time setup token could not be retrieved from the local QMS server.'
          });
        }
      } else {
        setTokenReadiness({
          checked: true,
          available: false,
          status: 'unsupported_environment',
          error: 'A valid one-time setup token is required. Initial setup must be completed from the QMS desktop app window.'
        });
      }
    } catch (err) {
      setTokenReadiness({
        checked: true,
        available: false,
        status: 'error',
        error: `Setup token access error: ${err.message}`
      });
    } finally {
      setIsCheckingToken(false);
    }
  }, [selectedRole, installationMode, localWorkstationEnabled]);

  // On reaching Step 6 (Review setup): check setup token readiness and verify connection
  useEffect(() => {
    if (currentStep === 6) {
      if (installationMode === 'server' && (selectedRole === 'server' || localWorkstationEnabled)) {
        verifyTokenReadiness();
      }

      // Automatically test connection if in initial untested state
      if (connectionTestState === 'initial') {
        handleTestConnection();
      }

      // Refresh cloud status from backend so review never shows a stale "Not configured"
      if (installationMode === 'server') {
        refreshCloudStatus();
      }
    }
  }, [currentStep, selectedRole, installationMode, localWorkstationEnabled, verifyTokenReadiness, refreshCloudStatus]);

  // Sync settings if loaded asynchronously
  useEffect(() => {
    if (settings) {
      setHospitalInfo(prev => ({
        ...prev,
        hospitalName: prev.hospitalName || (organizationNameNeedsPrompt(settings.hospitalName) ? '' : settings.hospitalName.trim()),
        address: prev.address || settings.address || '',
        phone: prev.phone || settings.phone || '',
        email: prev.email || settings.email || '',
        hospitalLogo: prev.hospitalLogo || settings.hospitalLogo || ''
      }));
    }
  }, [settings]);

  const fetchNetworkAndDeviceConfig = async () => {
    try {
      let primaryIp = '127.0.0.1';
      let hostname = 'SERVER-PC';
      let interfaces = [];
      let activePort = detectActivePort();

      if (window.electronAPI && window.electronAPI.getConfig) {
        try {
          const electronCfg = await window.electronAPI.getConfig();
          if (electronCfg && electronCfg.serverPort) {
            activePort = Number(electronCfg.serverPort);
          }
          const locked = Boolean(electronCfg?.installerModeLocked || electronCfg?.isPackaged);
          setInstallerModeLocked(locked);
          const mode = String(electronCfg?.installationMode || '').toLowerCase() === 'client'
            ? 'client'
            : 'server';
          setInstallationMode(mode);
          const combined = Boolean(
            electronCfg?.localWorkstationEnabled
            || electronCfg?.allowSameMachine
            || (mode === 'server' && WORKSTATION_ROLE_IDS.has(String(electronCfg?.deviceRole || '').toLowerCase()))
          );
          setLocalWorkstationEnabled(combined);
          if (mode === 'client' && locked) {
            const savedRole = String(electronCfg?.deviceRole || '').toLowerCase();
            setSelectedRole(WORKSTATION_ROLE_IDS.has(savedRole) ? savedRole : 'counter');
          } else if (mode === 'server' && combined && WORKSTATION_ROLE_IDS.has(String(electronCfg?.deviceRole || '').toLowerCase())) {
            setSelectedRole(String(electronCfg.deviceRole).toLowerCase());
          } else if (electronCfg?.deviceRole === 'server') {
            setSelectedRole('server');
          }
        } catch (_) { }
      }

      if (window.electronAPI && window.electronAPI.getNetworkInterfaces) {
        const netRes = await window.electronAPI.getNetworkInterfaces();
        if (netRes && netRes.success) {
          primaryIp = netRes.primaryIp || '127.0.0.1';
          hostname = netRes.hostname || 'SERVER-PC';
          interfaces = Array.isArray(netRes.interfaces) ? netRes.interfaces : [];
        }
      } else {
        const apiUrl = getApiUrl();
        const response = await fetch(`${apiUrl}/system/network-info`);
        if (response.ok) {
          const data = await response.json();
          if (data.primaryIp) {
            primaryIp = data.primaryIp;
            hostname = data.hostname || 'SERVER-PC';
            interfaces = Array.isArray(data.interfaces) ? data.interfaces : [];
          }
        }
      }

      setAvailableInterfaces(interfaces);
      setNetworkConfig(prev => ({
        ...prev,
        detectedIp: primaryIp,
        hostname,
        serverPort: activePort || prev.serverPort || detectActivePort(),
        serverHost: selectedRole === 'server' ? (prev.serverHost && prev.serverHost !== '127.0.0.1' ? prev.serverHost : primaryIp) : (prev.serverHost && prev.serverHost !== primaryIp ? prev.serverHost : '')
      }));
    } catch (err) {
      console.warn('Network info fetch fallback:', err);
    }
  };

  // Handle Logo Upload & Validation (PNG, JPG, SVG <= 5MB)
  const handleProcessLogoFile = async (file) => {
    if (!file) return;

    // Supported formats check: PNG, JPG/JPEG, SVG
    const supportedMimes = ['image/png', 'image/jpeg', 'image/jpg', 'image/svg+xml'];
    const validExtension = /\.(png|jpe?g|svg)$/i.test(file.name);

    if (!supportedMimes.includes(file.type) && !validExtension) {
      setFieldErrors(prev => ({
        ...prev,
        hospitalLogo: 'Invalid file format. Only PNG, JPG, and SVG are supported.'
      }));
      return;
    }

    // Size check: 5MB limit
    const maxSize = 5 * 1024 * 1024;
    if (file.size > maxSize) {
      setFieldErrors(prev => ({
        ...prev,
        hospitalLogo: 'Logo exceeds 5MB limit. Please choose a smaller image.'
      }));
      return;
    }

    // Formatted file size
    const formattedSize = file.size < 1024 * 1024
      ? `${Math.round(file.size / 1024)} KB`
      : `${(file.size / (1024 * 1024)).toFixed(1)} MB`;

    setLogoFileName(file.name);
    setLogoFileSize(formattedSize);
    setFieldErrors(prev => ({ ...prev, hospitalLogo: '' }));
    setErrorMsg('');

    // Generate immediate client-side thumbnail preview
    const previewUrl = URL.createObjectURL(file);
    setLogoPreview(previewUrl);

    // Upload to backend
    setLogoUploading(true);
    try {
      const formData = new FormData();
      formData.append('logo', file);
      const res = await settingsService.uploadLogo(formData);
      if (res && (res.logoUrl || res.filename)) {
        const finalUrl = res.logoUrl || `/uploads/${res.filename}`;
        setHospitalInfo(prev => ({ ...prev, hospitalLogo: finalUrl }));
      }
    } catch (uploadErr) {
      console.warn('Backend logo upload warning (local preview preserved):', uploadErr.message);
    } finally {
      setLogoUploading(false);
    }
  };

  const handleLogoFileSelect = (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) {
      handleProcessLogoFile(file);
    }
  };

  const handleDragOver = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isDragging) setIsDragging(true);
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    const files = e.dataTransfer && e.dataTransfer.files;
    if (files && files.length > 0) {
      handleProcessLogoFile(files[0]);
    }
  };

  const handleDropzoneKeyDown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (logoFileInputRef.current) {
        logoFileInputRef.current.click();
      }
    }
  };

  const handleRemoveLogo = (e) => {
    if (e) e.stopPropagation();
    setHospitalInfo(prev => ({ ...prev, hospitalLogo: '' }));
    setLogoPreview('');
    setLogoFileName('');
    setLogoFileSize('');
    if (logoFileInputRef.current) {
      logoFileInputRef.current.value = '';
    }
    setFieldErrors(prev => ({ ...prev, hospitalLogo: '' }));
  };

  // Handle Copy Organization Network Address with Feedback
  const handleCopyAddress = () => {
    const fullAddress = `http://${networkConfig.serverHost || (selectedRole === 'server' ? '127.0.0.1' : '')}:${networkConfig.serverPort || 5200}`;
    const onCopiedSuccess = () => {
      setCopiedAddress(true);
      if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
      copyTimeoutRef.current = setTimeout(() => {
        setCopiedAddress(false);
      }, 2000);
    };

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(fullAddress).then(onCopiedSuccess).catch(() => {
        fallbackCopyText(fullAddress, onCopiedSuccess);
      });
    } else {
      fallbackCopyText(fullAddress, onCopiedSuccess);
    }
  };

  const fallbackCopyText = (text, callback) => {
    try {
      const textArea = document.createElement('textarea');
      textArea.value = text;
      textArea.style.position = 'fixed';
      textArea.style.opacity = '0';
      document.body.appendChild(textArea);
      textArea.focus();
      textArea.select();
      const successful = document.execCommand('copy');
      document.body.removeChild(textArea);
      if (successful && callback) callback();
    } catch (e) {
      console.warn('Fallback copy failed:', e);
    }
  };

  // Handle Copy Saved Server Address on Step 7 with Failure Guard
  const handleCopySavedAddress = () => {
    const addressToCopy = confirmedSummary.serverAddress || `http://${networkConfig.serverHost || (selectedRole === 'server' ? '127.0.0.1' : '')}:${networkConfig.serverPort || 5200}`;
    const onCopiedSuccess = () => {
      setCopiedSummaryAddress(true);
      if (copySummaryTimeoutRef.current) clearTimeout(copySummaryTimeoutRef.current);
      copySummaryTimeoutRef.current = setTimeout(() => {
        setCopiedSummaryAddress(false);
      }, 2000);
    };

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(addressToCopy).then(onCopiedSuccess).catch(() => {
        fallbackCopyText(addressToCopy, onCopiedSuccess);
      });
    } else {
      fallbackCopyText(addressToCopy, onCopiedSuccess);
    }
  };

  // Test Server Connection (Bounded 5s timeout, concurrency guarded, invalidated on change)
  const handleTestConnection = async () => {
    if (connectionTestState === 'running') return;

    const currentTestId = ++testRequestIdRef.current;
    setConnectionTestState('running');
    setTestErrorMessage('');
    setErrorMsg('');

    const portNum = Number(networkConfig.serverPort);
    if (!networkConfig.serverPort || isNaN(portNum) || portNum < 1 || portNum > 65535) {
      setConnectionTestState('failure');
      setTestErrorMessage('Port must be a number between 1 and 65535.');
      return;
    }

    const combinedLoopback = installationMode === 'server'
      && (localWorkstationEnabled || WORKSTATION_ROLE_IDS.has(selectedRole) || selectedRole === 'server');
    const hostToTest = (networkConfig.serverHost || '').trim()
      || (selectedRole === 'server' || combinedLoopback ? '127.0.0.1' : '');
    if (!hostToTest) {
      setConnectionTestState('failure');
      setTestErrorMessage('Please enter a server IP address or hostname.');
      return;
    }

    const targetUrl = `http://${hostToTest}:${portNum}`;

    try {
      let result = null;
      if (window.electronAPI && window.electronAPI.testServerConnection) {
        result = await window.electronAPI.testServerConnection(targetUrl, {
          allowSameMachine: Boolean(combinedLoopback || localWorkstationEnabled || selectedRole === 'server')
        });
      } else {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);
        try {
          const response = await fetch(`${targetUrl}/api/health`, {
            method: 'GET',
            signal: controller.signal
          });
          clearTimeout(timeoutId);
          if (response.ok) {
            const data = await response.json();
            const isQms = Boolean(
              data.app === 'hospital-qms' ||
              data.service === 'HitzQMS' ||
              data.service === 'Hospital Queue Management System' ||
              data.productName === 'HitzQMS' ||
              data.databaseProvider === 'local_postgresql'
            );
            const dbConnected = Boolean(data.database === 'Connected' || data.database === 'connected' || data.databaseStatus === 'CONNECTED' || (data.db && data.db.connected) || (data.localDatabase && data.localDatabase.connected));
            const migrationsReady = data.migrationsReady === undefined ? true : Boolean(data.migrationsReady);
            const isInitializing = Boolean(
              data.initializing ||
              data.status === 'starting' ||
              data.status === 'migrating' ||
              (data.db && data.db.initializing) ||
              (data.db && data.db.state === 'CONNECTING')
            );
            if (!isQms) {
              result = {
                success: false,
                reachable: true,
                errorType: 'incompatible_endpoint',
                message: 'Endpoint responded, but does not identify as an authentic QMS server. Please verify the IP address and port.'
              };
            } else if ((!dbConnected || !migrationsReady) && isInitializing) {
              result = {
                success: false,
                reachable: true,
                errorType: 'database_initializing',
                message: data.message || 'QMS main server is still initializing the local database. Please wait a moment and retry.'
              };
            } else if (!dbConnected || !migrationsReady) {
              result = {
                success: false,
                reachable: true,
                errorType: 'database_unavailable',
                message: 'QMS main server is reachable, but its database is disconnected or unavailable.'
              };
            } else {
              result = {
                success: true,
                reachable: true,
                apiAvailable: true,
                message: 'QMS server and database verified!'
              };
            }
          } else {
            result = {
              success: false,
              reachable: true,
              errorType: 'incompatible_endpoint',
              message: `Server returned HTTP status ${response.status}`
            };
          }
        } catch (fetchErr) {
          clearTimeout(timeoutId);
          result = {
            success: false,
            reachable: false,
            errorType: 'unreachable',
            message: fetchErr.name === 'AbortError' ? 'Connection timed out after 5 seconds' : (fetchErr.message || 'Network request failed')
          };
        }
      }

      // If inputs changed or newer test started while waiting, ignore this response
      if (testRequestIdRef.current !== currentTestId) {
        return;
      }

      if (result && result.success) {
        setConnectionTestState('success');
        setConnectionErrorType('');
        setTestErrorMessage('');
        try {
          const resp = await fetch(`${targetUrl}/api/settings`);
          if (resp.ok) {
            const data = await resp.json();
            if (data && data.hospitalName && !organizationNameNeedsPrompt(data.hospitalName)) {
              setHospitalInfo(prev => ({ ...prev, hospitalName: data.hospitalName }));
            }
          }
        } catch (e) {
          // Non-fatal
        }
      } else {
        setConnectionTestState('failure');
        const errType = result?.errorType || (result?.reachable ? (result?.isQmsServer ? 'database_unavailable' : 'incompatible_endpoint') : 'unreachable');
        setConnectionErrorType(errType);

        let explanation = result?.message || 'Cannot reach QMS server.';
        if (explanation.includes('ECONNREFUSED')) {
          explanation = `Connection refused on port ${portNum}. Verify the QMS server is running and accessible.`;
        } else if (explanation.includes('ENOTFOUND') || explanation.includes('EAI_AGAIN')) {
          explanation = `Host "${hostToTest}" could not be resolved. Check spelling or network connectivity.`;
        } else if (explanation.includes('timed out') || explanation.includes('ETIMEDOUT')) {
          explanation = 'Connection timed out after 5 seconds.';
        }
        setTestErrorMessage(explanation);
      }
    } catch (err) {
      if (testRequestIdRef.current !== currentTestId) return;
      setConnectionTestState('failure');
      setConnectionErrorType('unreachable');
      setTestErrorMessage(err.message || 'Connection failed.');
    }
  };

  // Trivial Password Check matching backend security policy
  const isTrivialPassword = (pwd) => {
    const trimmed = (pwd || '').trim().toLowerCase();
    return trimmed === 'admin123' || trimmed === 'admin' || trimmed === 'password';
  };

  // Password Validations matching backend requirements
  const passwordCriteria = {
    minLength: (adminAccount.password || '').length >= 8,
    passwordsMatch: (adminAccount.password || '').length > 0 &&
      (adminAccount.confirmPassword || '').length > 0 &&
      adminAccount.password === adminAccount.confirmPassword
  };

  // Next Step Handler & Validation
  const handleNextStep = () => {
    setErrorMsg('');
    setFieldErrors({});

    if (currentStep === 2) {
      if (!hospitalInfo.hospitalName || !hospitalInfo.hospitalName.trim()) {
        const error = 'Organization name is required.';
        setFieldErrors(prev => ({ ...prev, hospitalName: error }));
        if (hospitalNameInputRef.current) {
          hospitalNameInputRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
          hospitalNameInputRef.current.focus();
        }
        return;
      }
    }

    if (currentStep === 3) {
      const validRoleIds = DEVICE_ROLES.map(r => r.id);
      if (!selectedRole || !validRoleIds.includes(selectedRole)) {
        const error = 'Please select a valid device role to continue.';
        setFieldErrors(prev => ({ ...prev, selectedRole: error }));
        if (roleSectionRef.current) {
          roleSectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
          roleSectionRef.current.focus();
        }
        return;
      }
    }

    if (currentStep === 4) {
      let hasStep4Error = false;
      const step4Errors = {};
      let firstErrorRef = null;

      if (selectedRole !== 'server') {
        const combinedLocal = installationMode === 'server' && localWorkstationEnabled;
        if (combinedLocal) {
          // Same-machine combined mode always uses loopback; force it before continue.
          if ((networkConfig.serverHost || '').trim() !== '127.0.0.1') {
            setNetworkConfig(prev => ({ ...prev, serverHost: '127.0.0.1' }));
          }
        } else if (!networkConfig.serverHost || !networkConfig.serverHost.trim()) {
          step4Errors.serverHost = 'Server IP or hostname is required for client terminals.';
          hasStep4Error = true;
          firstErrorRef = serverHostInputRef;
        } else {
          const host = networkConfig.serverHost.trim();
          const validHostRegex = /^([a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9\-.]*[a-zA-Z0-9])$/;
          if (!validHostRegex.test(host)) {
            step4Errors.serverHost = 'Please enter a valid IP address or hostname.';
            hasStep4Error = true;
            firstErrorRef = serverHostInputRef;
          }
        }
      }

      const portNum = Number(networkConfig.serverPort);
      if (!networkConfig.serverPort || isNaN(portNum) || portNum < 1 || portNum > 65535) {
        step4Errors.serverPort = 'Port must be a number between 1 and 65535.';
        hasStep4Error = true;
        if (!firstErrorRef) firstErrorRef = serverPortInputRef;
      }

      if (hasStep4Error) {
        setFieldErrors(prev => ({ ...prev, ...step4Errors }));
        if (firstErrorRef && firstErrorRef.current) {
          firstErrorRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
          firstErrorRef.current.focus();
        }
        return;
      }
    }

    // Combined/fresh server still creates the Main Server admin when organization setup is incomplete.
    if (currentStep === 5 && needsLocalAdminAccount) {
      const step5Errors = {};
      let firstErrorRef = null;

      if (!adminAccount.username || !adminAccount.username.trim()) {
        step5Errors.adminUsername = 'Administrator username is required.';
        if (!firstErrorRef) firstErrorRef = adminUsernameInputRef;
      }

      if (!adminAccount.password) {
        step5Errors.adminPassword = 'Password is required.';
        if (!firstErrorRef) firstErrorRef = adminPasswordInputRef;
      } else if (adminAccount.password.length < 8) {
        step5Errors.adminPassword = 'Password must be at least 8 characters long.';
        if (!firstErrorRef) firstErrorRef = adminPasswordInputRef;
      } else if (isTrivialPassword(adminAccount.password)) {
        step5Errors.adminPassword = 'Default or trivial passwords (e.g. admin123) are prohibited.';
        if (!firstErrorRef) firstErrorRef = adminPasswordInputRef;
      }

      if (!adminAccount.confirmPassword) {
        step5Errors.adminConfirmPassword = 'Please confirm your password.';
        if (!firstErrorRef) firstErrorRef = adminConfirmPasswordInputRef;
      } else if (adminAccount.password !== adminAccount.confirmPassword) {
        step5Errors.adminConfirmPassword = 'Passwords do not match.';
        if (!firstErrorRef) firstErrorRef = adminConfirmPasswordInputRef;
      }

      if (Object.keys(step5Errors).length > 0) {
        setFieldErrors(prev => ({ ...prev, ...step5Errors }));
        if (firstErrorRef && firstErrorRef.current) {
          firstErrorRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
          firstErrorRef.current.focus();
        }
        return;
      }
    }

    setCurrentStep(prev => Math.min(prev + 1, 7));
  };

  const handlePrevStep = () => {
    setErrorMsg('');
    setFieldErrors({});
    setCurrentStep(prev => Math.max(prev - 1, 1));
  };

  // Sidebar Step Navigation with Validation Enforcement
  const handleStepNavigation = (targetStep) => {
    setErrorMsg('');
    setFieldErrors({});
    if (typeof targetStep !== 'number' || targetStep < 1 || targetStep > 7) {
      return;
    }
    // Strictly disallow jumping ahead to future steps
    if (targetStep > currentStep) {
      return;
    }
    // Allow revisiting previously completed steps
    if (targetStep < currentStep) {
      setCurrentStep(targetStep);
    }
  };

  const handleExitApp = () => {
    if (window.electronAPI && window.electronAPI.exitApp) {
      window.electronAPI.exitApp();
    } else {
      window.close();
    }
  };

  // Complete Setup Action with Authoritative Recovery & Duplicate Protection
  const handleCompleteSetupSubmit = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    setErrorMsg('');

    try {
      // Hosting PC (server or combined): complete organization/admin setup when still required.
      const hostsMainServer = installationMode === 'server';
      let hospitalAlreadyComplete = false;
      if (hostsMainServer) {
        try {
          const statusEarly = await settingsService.checkSetupStatus();
          hospitalAlreadyComplete = Boolean(statusEarly && statusEarly.isSetupComplete);
        } catch (_) { }
      }

      if (hostsMainServer && !hospitalAlreadyComplete) {
        let setupToken = '';
        if (window.electronAPI && typeof window.electronAPI.getSetupToken === 'function') {
          try {
            const rawToken = await window.electronAPI.getSetupToken();
            setupToken = typeof rawToken === 'string' ? rawToken : (rawToken && rawToken.token ? rawToken.token : '');
          } catch (_) { }
        }

        if (!setupToken || !setupToken.trim()) {
          setIsSubmitting(false);
          let detailedMsg = 'A valid one-time setup token is required to complete initial administrator setup.';
          let statusKind = 'missing_token';
          if (window.electronAPI && typeof window.electronAPI.getSetupTokenStatus === 'function') {
            try {
              const diag = await window.electronAPI.getSetupTokenStatus();
              if (diag && diag.message) {
                detailedMsg = diag.message;
                statusKind = diag.status || 'missing_token';
              }
            } catch (_) { }
          }
          setErrorMsg(detailedMsg);
          setTokenReadiness({ checked: true, available: false, status: statusKind, error: detailedMsg });
          return;
        }

        if (connectionTestState === 'failure') {
          setIsSubmitting(false);
          setErrorMsg('The target QMS main server is unreachable. Please test and verify server connectivity before submitting setup.');
          return;
        }

        // Hosting PC submission must stay on the verified local page origin/port (loopback).
        const pageHostname = (typeof window !== 'undefined' && window.location.hostname) || '';
        const isLocalHost = pageHostname === 'localhost';
        const isLocalIp = pageHostname === '127.0.0.1';
        const submissionHost = isLocalHost ? 'localhost' : (isLocalIp ? '127.0.0.1' : '127.0.0.1');
        const submissionPort = (typeof window !== 'undefined' && window.location.port)
          ? Number(window.location.port)
          : (networkConfig.serverPort || detectActivePort());
        apiService.setBaseUrl(`http://${submissionHost}:${submissionPort}/api`);

        const payload = {
          hospitalInfo: {
            hospitalName: hospitalInfo.hospitalName.trim(),
            address: hospitalInfo.address,
            phone: hospitalInfo.phone,
            email: hospitalInfo.email,
            hospitalLogo: hospitalInfo.hospitalLogo
          },
          adminAccount: {
            username: adminAccount.username.trim(),
            password: adminAccount.password,
            fullName: adminAccount.fullName,
            email: adminAccount.email
          },
          setupToken: setupToken.trim()
        };

        const res = await settingsService.completeSetup(payload);

        if (res && res.accessToken && res.user) {
          authStorage.saveAuth(res.accessToken, res.refreshToken || '', res.user, 'admin');
        }

        // Re-read authoritative backend Head Office sync status after setup (preserves existing vault config).
        await refreshCloudStatus();
      }

      // Preserve installationMode=server for combined local workstation roles.
      // Never demote a Main Server install to client just because deviceRole is dispenser/counter.
      const resolvedInstallationMode = installationMode === 'client' ? 'client' : 'server';
      const combinedLocal = resolvedInstallationMode === 'server' && WORKSTATION_ROLE_IDS.has(selectedRole);
      const resolvedHost = combinedLocal
        ? '127.0.0.1'
        : (networkConfig.serverHost || (selectedRole === 'server' ? '127.0.0.1' : ''));
      const deviceConfigData = {
        setupCompleted: false, // Keep wizard on Step 7 until user clicks Launch QMS
        installationMode: resolvedInstallationMode,
        deviceRole: selectedRole,
        serverHost: resolvedHost,
        serverPort: networkConfig.serverPort,
        hospitalName: hospitalInfo.hospitalName,
        allowSameMachine: Boolean(combinedLocal || localWorkstationEnabled),
        localWorkstationEnabled: Boolean(combinedLocal || localWorkstationEnabled)
      };

      await saveDeviceConfig(deviceConfigData);
      setContextDeviceRole(selectedRole);
      if (combinedLocal) setLocalWorkstationEnabled(true);

      if (selectedRole !== 'server') {
        try {
          let localDeviceId = '';
          if (window.electronAPI?.getConfig) {
            const cfg = await window.electronAPI.getConfig();
            localDeviceId = cfg?.deviceId || '';
          }
          // Combined mode: ensure API points at loopback before registration.
          if (combinedLocal) {
            apiService.setBaseUrl(`http://127.0.0.1:${networkConfig.serverPort || detectActivePort()}/api`);
          }
          const reg = await workstationService.register({
            deviceId: localDeviceId || `pending-${Date.now()}`,
            deviceRole: selectedRole,
            deviceName: hospitalInfo.hospitalName || networkConfig.hostname || selectedRole,
            hostname: networkConfig.hostname,
            ipAddress: combinedLocal ? '127.0.0.1' : networkConfig.detectedIp,
            softwareVersion: '2.0.1',
            pairingCode: pairingCode || undefined
          });
          const notice = reg?.status === 'approved'
            ? (combinedLocal
              ? 'Local workstation approved and registered with this PC’s Main Server (loopback).'
              : 'Workstation approved and registered with the Main Server.')
            : 'Workstation registered as Pending — ask a Main Server admin to approve it.';
          setRegistrationNotice(notice);
          await saveDeviceConfig({
            deviceToken: reg?.deviceToken || '',
            workstationStatus: reg?.status || 'pending',
            deviceId: localDeviceId || reg?.workstation?.deviceId || '',
            installationMode: resolvedInstallationMode,
            allowSameMachine: Boolean(combinedLocal),
            localWorkstationEnabled: Boolean(combinedLocal)
          });
        } catch (regErr) {
          console.warn('Workstation registration deferred:', regErr);
          setRegistrationNotice(combinedLocal
            ? 'Local workstation registration deferred. Ensure the Main Server on this PC is running, then retry with a pairing code if required.'
            : 'Could not register with Main Server yet. You can retry after the admin issues a pairing code.');
        }
      }

      setSuccessMsg('Setup completed successfully!');

      // Clear sensitive password credentials from memory upon successful setup completion
      setAdminAccount({
        username: '',
        password: '',
        confirmPassword: '',
        fullName: '',
        email: ''
      });

      const confirmedHost = resolvedHost;
      const confirmedPort = networkConfig.serverPort || detectActivePort();
      setConfirmedSummary({
        hospitalName: hospitalInfo.hospitalName.trim() || 'Queue Management System',
        deviceRole: selectedRole,
        serverAddress: `http://${confirmedHost}:${confirmedPort}`
      });

      setCurrentStep(7);
    } catch (err) {
      console.error('Failed to complete setup:', err);

      // Check authoritative setup status before reporting terminal failure
      try {
        const statusRes = await settingsService.checkSetupStatus();
        if (statusRes && statusRes.isSetupComplete) {
          console.log('✅ Authoritative status confirmed setup is already completed.');
          const deviceConfigData = {
            setupCompleted: false,
            deviceRole: selectedRole,
            serverHost: networkConfig.serverHost,
            serverPort: networkConfig.serverPort,
            hospitalName: hospitalInfo.hospitalName
          };
          await saveDeviceConfig(deviceConfigData);
          setContextDeviceRole(selectedRole);
          setConfirmedSummary({
            hospitalName: hospitalInfo.hospitalName.trim() || 'Queue Management System',
            deviceRole: selectedRole,
            serverAddress: `http://${networkConfig.serverHost || (selectedRole === 'server' ? '127.0.0.1' : '')}:${networkConfig.serverPort || detectActivePort()}`
          });
          setCurrentStep(7);
          return;
        }
      } catch (statusErr) {
        console.warn('Could not verify authoritative setup status:', statusErr);
      }

      setErrorMsg(err.message || 'Failed to save setup configuration. Please check the connection and try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Launch Configured Interface with duplicate click protection and history replacement
  const handleLaunchApp = async () => {
    if (isLaunching) return;
    setIsLaunching(true);
    setLaunchError('');

    try {
      await saveDeviceConfig({ setupCompleted: true });
      setIsSetupComplete(true);
      if (onSetupComplete) {
        onSetupComplete();
      }

      let targetRoute = '/admin';
      switch (selectedRole) {
        case 'counter':
          targetRoute = '/counter/select';
          break;
        case 'dispenser':
          targetRoute = '/dispenser';
          break;
        case 'waiting':
          targetRoute = '/waiting';
          break;
        case 'department':
          targetRoute = '/department/MAIN';
          break;
        case 'reception':
          targetRoute = '/reception';
          break;
        case 'server':
        default:
          targetRoute = '/admin';
          break;
      }

      // Replace current location so Back does not reopen setup wizard
      navigate(targetRoute, { replace: true });
    } catch (err) {
      console.error('Failed to open application:', err);
      setLaunchError('Failed to open application. Please click retry.');
      setIsLaunching(false);
    }
  };

  return (
    <div className="qms-wizard-wrapper">
      <div className="qms-wizard-container">

        {/* Compact Header */}
        <header className="qms-wizard-header">
          <div className="qms-wizard-brand">
            <div className="qms-wizard-logo-wrap">
              <HospitalIcon size={28} />
            </div>
            <div className="qms-wizard-brand-text">
              <h1 className="qms-wizard-app-name">HitzQMS</h1>
              <span className="qms-wizard-step-name">Initial setup</span>
            </div>
          </div>
        </header>

        {/* Two-Column Body */}
        <div className="qms-wizard-layout">
          {/* Left Step Navigator (248px) */}
          <aside className="qms-wizard-sidebar" aria-label="Setup progress">
            <div className="qms-sidebar-top">
              <div className="qms-step-nav-list" role="list">
                {STEPS.map((s, idx) => {
                  const isCompletePage = currentStep === 7;
                  const isActive = currentStep === s.num;
                  const isCompleted = currentStep > s.num || isCompletePage;
                  const isFuture = currentStep < s.num;

                  return (
                    <button
                      key={s.num}
                      type="button"
                      className={`qms-step-nav-item ${isActive ? 'active' : ''} ${isCompleted ? 'completed' : ''} ${isFuture ? 'future' : ''} ${isCompletePage ? 'wizard-completed' : ''}`}
                      role="listitem"
                      aria-current={isActive ? 'step' : undefined}
                      aria-disabled={isFuture || isCompletePage ? 'true' : undefined}
                      disabled={isFuture || isCompletePage}
                      onClick={() => !isCompletePage && handleStepNavigation(s.num)}
                    >
                      <div className="qms-step-circle-col">
                        <div className="qms-step-circle">
                          {isCompleted ? '✓' : s.num}
                        </div>
                        {idx < STEPS.length - 1 && (
                          <div className={`qms-step-connector ${currentStep > s.num || isCompletePage ? 'completed' : ''}`} />
                        )}
                      </div>
                      <span className="qms-step-label">{s.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="qms-wizard-sidebar-bottom">
              <span>Configure this device for your organization.</span>
            </div>
          </aside>

          {/* Right Content Area + Footer */}
          <main className="qms-wizard-main">
            {errorMsg && (
              <div className="qms-wizard-alert-error" role="alert">
                <AlertTriangle size={18} aria-hidden="true" />
                <span>{errorMsg}</span>
              </div>
            )}

            <div className="qms-wizard-content-scroll" ref={contentScrollRef}>
              {/* STEP 1: WELCOME */}
              {currentStep === 1 && (
                <div className="qms-welcome-container">
                  <div className="qms-welcome-meta">STEP 1 OF 7</div>
                  <h2 className="qms-welcome-heading" tabIndex={-1} ref={currentStep === 1 ? stepHeadingRef : null}>
                    Welcome to HitzQMS
                  </h2>
                  <p className="qms-welcome-intro">
                    Set up your organization details, connect this device, and secure administrator access.
                  </p>

                  <div className="qms-welcome-features">
                    <div className="qms-feature-row">
                      <div className="qms-feature-badge">
                        <HospitalIcon size={26} />
                      </div>
                      <div className="qms-feature-body">
                        <h3 className="qms-feature-title">Your organization, your identity</h3>
                        <p className="qms-feature-desc">Add the name and logo shown across your system.</p>
                      </div>
                    </div>

                    <div className="qms-feature-row">
                      <div className="qms-feature-badge">
                        <LanNetworkIcon size={26} />
                      </div>
                      <div className="qms-feature-body">
                        <h3 className="qms-feature-title">Connected service across your LAN</h3>
                        <p className="qms-feature-desc">Connect counters, dispensers, and waiting displays.</p>
                      </div>
                    </div>

                    <div className="qms-feature-row">
                      <div className="qms-feature-badge">
                        <ShieldCheckIcon size={26} />
                      </div>
                      <div className="qms-feature-body">
                        <h3 className="qms-feature-title">Secure administration</h3>
                        <p className="qms-feature-desc">Create an administrator account to manage your setup.</p>
                      </div>
                    </div>
                  </div>

                  <div className="qms-welcome-notice" role="status">
                    <div className="qms-notice-icon-wrap">
                      <InfoIcon size={20} />
                    </div>
                    <div className="qms-notice-separator" />
                    <div className="qms-notice-text">
                      Internet is optional for local operation. Connected devices need access to the main server.
                    </div>
                  </div>
                </div>
              )}

              {/* STEP 2: ORGANIZATION INFORMATION */}
              {currentStep === 2 && (
                <div className="qms-step-container">
                  <div className="qms-step-meta">STEP 2 OF 7</div>
                  <h2
                    ref={currentStep === 2 ? stepHeadingRef : null}
                    tabIndex={-1}
                    className="qms-step-heading"
                  >
                    Organization information
                  </h2>
                  <p className="qms-step-intro">
                    Add the details used on your tickets and displays.
                  </p>

                  <div className="qms-form-body">
                    {/* Organization Name */}
                    <div className="qms-form-group">
                      <label htmlFor="input-hospital-name" className="qms-form-label">
                        Organization name
                      </label>
                      <input
                        id="input-hospital-name"
                        ref={hospitalNameInputRef}
                        type="text"
                        className={`qms-form-input ${fieldErrors.hospitalName ? 'has-error' : ''}`}
                        placeholder="e.g. Acme Corporation or City Center"
                        value={hospitalInfo.hospitalName}
                        onChange={e => {
                          setHospitalInfo({ ...hospitalInfo, hospitalName: e.target.value });
                          if (fieldErrors.hospitalName) {
                            setFieldErrors(prev => ({ ...prev, hospitalName: '' }));
                            setErrorMsg('');
                          }
                        }}
                        aria-invalid={Boolean(fieldErrors.hospitalName)}
                        aria-describedby={fieldErrors.hospitalName ? 'error-hospital-name' : undefined}
                      />
                      {fieldErrors.hospitalName && (
                        <div id="error-hospital-name" className="qms-field-error" role="alert">
                          {fieldErrors.hospitalName}
                        </div>
                      )}
                    </div>

                    {/* Organization Logo (Optional) */}
                    <div className="qms-form-group">
                      <label className="qms-form-label">
                        Organization logo (optional)
                      </label>

                      {/* Hidden Native File Input */}
                      <input
                        type="file"
                        ref={logoFileInputRef}
                        accept="image/png, image/jpeg, image/svg+xml, .png, .jpg, .jpeg, .svg"
                        onChange={handleLogoFileSelect}
                        style={{ display: 'none' }}
                        tabIndex={-1}
                        aria-hidden="true"
                      />

                      {/* Upload Dropzone (When No Logo Selected) */}
                      {!hospitalInfo.hospitalLogo && !logoPreview ? (
                        <div
                          className={`qms-logo-dropzone ${isDragging ? 'is-dragging' : ''}`}
                          onDragOver={handleDragOver}
                          onDragLeave={handleDragLeave}
                          onDrop={handleDrop}
                          onClick={() => logoFileInputRef.current && logoFileInputRef.current.click()}
                          onKeyDown={handleDropzoneKeyDown}
                          tabIndex={0}
                          role="button"
                          aria-label="Upload organization logo. Choose an image or drag it here. Formats: PNG, JPG, or SVG up to 5MB."
                        >
                          <div className="qms-dropzone-left">
                            <div className="qms-dropzone-icon">
                              <CloudUploadIcon size={34} />
                            </div>
                            <div className="qms-dropzone-text">
                              <span className="qms-dropzone-prompt">
                                <strong>Choose an image</strong> or drag it here
                              </span>
                              <span className="qms-dropzone-hint">Use a clear organization logo.</span>
                            </div>
                          </div>
                          <button
                            type="button"
                            className="qms-btn-browse"
                            onClick={(e) => {
                              e.stopPropagation();
                              logoFileInputRef.current && logoFileInputRef.current.click();
                            }}
                          >
                            Browse files
                          </button>
                        </div>
                      ) : (
                        /* Selected Logo Preview Card */
                        <div className="qms-logo-preview-card">
                          <div className="qms-preview-left">
                            <img
                              src={logoPreview || hospitalInfo.hospitalLogo}
                              alt="Organization Logo"
                              className="qms-preview-thumb"
                            />
                            <div className="qms-preview-info">
                              <span className="qms-preview-filename">
                                {logoFileName || (hospitalInfo.hospitalLogo.split('/').pop() || 'Organization Logo')}
                              </span>
                              <span className="qms-preview-size">
                                {logoFileSize || (logoUploading ? 'Uploading...' : 'Uploaded')}
                              </span>
                            </div>
                          </div>
                          <div className="qms-preview-actions">
                            <button
                              type="button"
                              className="qms-btn-preview-replace"
                              onClick={() => logoFileInputRef.current && logoFileInputRef.current.click()}
                            >
                              Replace
                            </button>
                            <button
                              type="button"
                              className="qms-btn-preview-remove"
                              onClick={handleRemoveLogo}
                            >
                              Remove
                            </button>
                          </div>
                        </div>
                      )}

                      {fieldErrors.hospitalLogo && (
                        <div className="qms-field-error" role="alert">
                          {fieldErrors.hospitalLogo}
                        </div>
                      )}
                    </div>

                    {/* Organization Address */}
                    <div className="qms-form-group">
                      <label htmlFor="input-hospital-address" className="qms-form-label">
                        Organization address
                      </label>
                      <textarea
                        id="input-hospital-address"
                        className="qms-form-textarea"
                        placeholder="Street address, area and city"
                        rows={3}
                        value={hospitalInfo.address}
                        onChange={e => setHospitalInfo({ ...hospitalInfo, address: e.target.value })}
                      />
                    </div>

                    {/* Phone Number (Optional) and Email Address (Optional) */}
                    <div className="qms-form-grid-2col">
                      <div className="qms-form-group">
                        <label htmlFor="input-hospital-phone" className="qms-form-label">
                          Phone number (optional)
                        </label>
                        <input
                          id="input-hospital-phone"
                          type="tel"
                          className="qms-form-input"
                          placeholder="+92 300 1234567"
                          value={hospitalInfo.phone}
                          onChange={e => setHospitalInfo({ ...hospitalInfo, phone: e.target.value })}
                        />
                      </div>

                      <div className="qms-form-group">
                        <label htmlFor="input-hospital-email" className="qms-form-label">
                          Email address (optional)
                        </label>
                        <input
                          id="input-hospital-email"
                          type="email"
                          className="qms-form-input"
                          placeholder="info@organization.com"
                          value={hospitalInfo.email}
                          onChange={e => setHospitalInfo({ ...hospitalInfo, email: e.target.value })}
                        />
                      </div>
                    </div>

                    {/* Settings Note */}
                    <p className="qms-settings-note">
                      You can update these details later in Settings.
                    </p>
                  </div>
                </div>
              )}

              {/* STEP 3: DEVICE ROLE CONFIGURATION */}
              {currentStep === 3 && (
                <div className="qms-step-container">
                  <div className="qms-step-meta">STEP 3 OF 7</div>
                  <h2
                    ref={currentStep === 3 ? stepHeadingRef : null}
                    tabIndex={-1}
                    className="qms-step-heading"
                  >
                    Choose this device’s role
                  </h2>
                  <p className="qms-step-intro">
                    Select how this computer will be used in your organization.
                  </p>

                  <fieldset
                    ref={roleSectionRef}
                    tabIndex={-1}
                    className="qms-role-fieldset"
                    role="radiogroup"
                    aria-label="Choose this device’s role"
                  >
                    <legend className="sr-only">Choose this device’s role</legend>
                    <div className="qms-role-grid">
                      {(installerModeLocked
                        ? (installationMode === 'client'
                          ? DEVICE_ROLES.filter((r) => WORKSTATION_ROLE_IDS.has(r.id))
                          : (localWorkstationEnabled
                            ? DEVICE_ROLES
                            : DEVICE_ROLES.filter((r) => r.id === 'server')))
                        : DEVICE_ROLES
                      ).map(role => {
                        const isSelected = selectedRole === role.id;
                        const RoleIcon = role.Icon;
                        return (
                          <label
                            key={role.id}
                            htmlFor={`role-input-${role.id}`}
                            className={`qms-role-card ${isSelected ? 'selected' : ''}`}
                            id={`role-card-${role.id}`}
                          >
                            <input
                              type="radio"
                              id={`role-input-${role.id}`}
                              name="deviceRole"
                              value={role.id}
                              checked={isSelected}
                              onChange={() => {
                                setSelectedRole(role.id);
                                if (fieldErrors.selectedRole) {
                                  setFieldErrors(prev => ({ ...prev, selectedRole: '' }));
                                }
                              }}
                              className="qms-sr-only-radio"
                            />
                            <div className="qms-role-card-header">
                              <div className="qms-role-icon-wrap">
                                <RoleIcon size={30} />
                              </div>
                              <div className={`qms-role-radio ${isSelected ? 'checked' : ''}`} aria-hidden="true">
                                <div className={`qms-radio-circle ${isSelected ? 'checked' : ''}`}>
                                  {isSelected && <span className="qms-radio-dot" />}
                                </div>
                              </div>
                            </div>
                            <div className="qms-role-card-body">
                              <h3 className="qms-role-title">{role.title}</h3>
                              <p className="qms-role-desc">{role.desc}</p>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>

                  {fieldErrors.selectedRole && (
                    <div className="qms-field-error" role="alert" style={{ marginBottom: '14px' }}>
                      {fieldErrors.selectedRole}
                    </div>
                  )}

                  {/* Notice beneath the cards */}
                  <div className="qms-step-notice" role="status">
                    <div className="qms-notice-icon-wrap">
                      <InfoIcon size={20} />
                    </div>
                    <div className="qms-notice-text">
                      {localWorkstationEnabled && installationMode === 'server'
                        ? 'This PC hosts the Main Server. Choose Main server for the admin console, or a local workstation role (Dispenser, Counter, …). installationMode stays server; the local UI connects via http://127.0.0.1.'
                        : 'Choose Main server on the computer hosting QMS. Other devices connect to it over the local network.'}
                    </div>
                  </div>
                </div>
              )}

              {/* STEP 4: NETWORK CONNECTION */}
              {currentStep === 4 && (
                <div className="qms-step-container">
                  <div className="qms-step-meta">STEP 4 OF 7</div>
                  <h2
                    ref={currentStep === 4 ? stepHeadingRef : null}
                    tabIndex={-1}
                    className="qms-step-heading"
                  >
                    Network connection
                  </h2>
                  <p className="qms-step-intro">
                    Set the address used to connect devices to your main server.
                  </p>

                  <div className="qms-role-badge-wrap">
                    <span className="qms-role-badge">
                      Device role: {DEVICE_ROLES.find(r => r.id === selectedRole)?.title || 'Main server'}
                    </span>
                  </div>

                  <div className="qms-network-section">
                    <h3 className="qms-section-subtitle">Server address</h3>

                    {/* Server Hostname & DHCP Guidance for Server Role */}
                    {selectedRole === 'server' && (
                      <div className="qms-step-notice" style={{ marginBottom: '16px' }} role="status">
                        <div className="qms-notice-icon-wrap">
                          <InfoIcon size={20} />
                        </div>
                        <div className="qms-notice-text">
                          <strong>Server Hostname:</strong> <code style={{ background: '#E2E8F0', padding: '2px 6px', borderRadius: '4px', fontWeight: 600 }}>{networkConfig.hostname || 'SERVER-PC'}</code>
                          <br />
                          <em>Network Tip:</em> For long-term reliability against DHCP address changes, configure a static IP or DHCP MAC reservation on your local router for this server.
                        </div>
                      </div>
                    )}

                    {/* Guidance for Client / Combined Local Workstations */}
                    {selectedRole !== 'server' && (
                      <div className="qms-step-notice" style={{ marginBottom: '16px' }} role="status">
                        <div className="qms-notice-icon-wrap">
                          <InfoIcon size={20} />
                        </div>
                        <div className="qms-notice-text">
                          {isCombinedLocalRole || (installationMode === 'server' && localWorkstationEnabled)
                            ? (
                              <>
                                <strong>Combined same-machine mode:</strong> this local workstation connects to the Main Server on this PC through{' '}
                                <code style={{ background: '#E2E8F0', padding: '2px 6px', borderRadius: '4px', fontWeight: 600 }}>http://127.0.0.1:{networkConfig.serverPort || detectActivePort()}</code>.
                                {' '}Other computers continue to use this PC’s LAN IP. installationMode remains server.
                              </>
                            )
                            : (
                              <>
                                Enter the Main Server IP address (e.g. 192.168.1.50) or computer hostname. Client terminals must connect to the Main Server—not their own local IP address.
                                Installation role only identifies this computer; user login permissions remain separate.
                              </>
                            )}
                        </div>
                      </div>
                    )}

                    {selectedRole !== 'server' && (
                      <div className="qms-form-group" style={{ marginBottom: '14px' }}>
                        <label htmlFor="input-pairing-code" className="qms-form-label">
                          Pairing code (optional — from Main Server admin)
                        </label>
                        <input
                          id="input-pairing-code"
                          type="text"
                          inputMode="numeric"
                          className="qms-form-input"
                          value={pairingCode}
                          placeholder="6-digit code for immediate approval"
                          onChange={(e) => setPairingCode(e.target.value.replace(/[^\d]/g, '').slice(0, 8))}
                        />
                        <span className="qms-input-hint">
                          Without a pairing code this workstation registers as Pending until an administrator approves it in Network &amp; Screens.
                        </span>
                      </div>
                    )}

                    {/* Network Adapter Selection for Server */}
                    {selectedRole === 'server' && availableInterfaces.length > 0 && (
                      <div className="qms-form-group" style={{ marginBottom: '14px' }}>
                        <label htmlFor="select-network-interface" className="qms-form-label">
                          Local LAN Network Adapter
                        </label>
                        <select
                          id="select-network-interface"
                          className="qms-form-input"
                          value={networkConfig.serverHost}
                          onChange={(e) => {
                            const chosenIp = e.target.value;
                            setNetworkConfig(prev => ({ ...prev, serverHost: chosenIp, detectedIp: chosenIp }));
                          }}
                        >
                          {availableInterfaces.map(iface => (
                            <option key={`${iface.name}-${iface.address}`} value={iface.address}>
                              {iface.name} ({iface.address}) {iface.isPreferred ? '— Recommended Local LAN' : ''}
                            </option>
                          ))}
                          <option value="127.0.0.1">Localhost only (127.0.0.1)</option>
                        </select>
                        <span className="qms-input-hint">
                          Select the physical network adapter connected to your local network.
                        </span>
                      </div>
                    )}

                    <div className="qms-server-address-row">
                      <div className="qms-form-group qms-host-col">
                        <label htmlFor="input-server-host" className="qms-form-label">
                          Server IP or hostname
                        </label>
                        <input
                          id="input-server-host"
                          ref={serverHostInputRef}
                          type="text"
                          className={`qms-form-input ${(selectedRole === 'server' || isCombinedLocalRole) ? 'is-readonly' : ''} ${fieldErrors.serverHost ? 'has-error' : ''}`}
                          value={isCombinedLocalRole ? '127.0.0.1' : networkConfig.serverHost}
                          readOnly={selectedRole === 'server' || isCombinedLocalRole}
                          placeholder={selectedRole === 'server' || isCombinedLocalRole ? '127.0.0.1' : 'e.g. 192.168.1.100 or qms-server'}
                          onChange={e => {
                            if (selectedRole !== 'server' && !isCombinedLocalRole) {
                              setNetworkConfig(prev => ({ ...prev, serverHost: e.target.value }));
                              if (fieldErrors.serverHost) {
                                setFieldErrors(prev => ({ ...prev, serverHost: '' }));
                              }
                            }
                          }}
                          aria-invalid={Boolean(fieldErrors.serverHost)}
                          aria-describedby={fieldErrors.serverHost ? 'error-server-host' : 'help-server-host'}
                        />
                        <span id="help-server-host" className="qms-input-hint">
                          {selectedRole === 'server'
                            ? (networkConfig.detectedIp && networkConfig.detectedIp !== '127.0.0.1'
                              ? 'Selected LAN address for this server. Client terminals connect using this address.'
                              : 'Operating locally on 127.0.0.1. Connect to a local network to allow other devices to connect.')
                            : (isCombinedLocalRole
                              ? 'Same-machine combined mode uses loopback 127.0.0.1 with the actual Main Server port.'
                              : 'Enter the IP address or hostname of the computer running Main server.')}
                        </span>
                        {fieldErrors.serverHost && (
                          <div id="error-server-host" className="qms-field-error" role="alert">
                            {fieldErrors.serverHost}
                          </div>
                        )}
                      </div>

                      <div className="qms-form-group qms-port-col">
                        <label htmlFor="input-server-port" className="qms-form-label">
                          Port
                        </label>
                        <input
                          id="input-server-port"
                          ref={serverPortInputRef}
                          type="number"
                          className={`qms-form-input ${fieldErrors.serverPort ? 'has-error' : ''}`}
                          value={networkConfig.serverPort}
                          min={1}
                          max={65535}
                          onChange={e => {
                            const val = e.target.value === '' ? '' : parseInt(e.target.value, 10);
                            setNetworkConfig(prev => ({ ...prev, serverPort: val }));
                            if (fieldErrors.serverPort) {
                              setFieldErrors(prev => ({ ...prev, serverPort: '' }));
                            }
                          }}
                          aria-invalid={Boolean(fieldErrors.serverPort)}
                          aria-describedby={fieldErrors.serverPort ? 'error-server-port' : undefined}
                        />
                        {fieldErrors.serverPort && (
                          <div id="error-server-port" className="qms-field-error" role="alert">
                            {fieldErrors.serverPort}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Local Network Address Panel */}
                    <div className="qms-address-preview-panel">
                      <span className="qms-preview-panel-label">Local network address</span>
                      <div className="qms-address-preview-box">
                        <code className="qms-address-code">
                          {`http://${networkConfig.serverHost || (selectedRole === 'server' ? '127.0.0.1' : '...')}:${networkConfig.serverPort || detectActivePort()}`}
                        </code>
                        <button
                          type="button"
                          className={`qms-btn-copy-address ${copiedAddress ? 'copied' : ''}`}
                          onClick={handleCopyAddress}
                          title="Copy local network address"
                          aria-label={copiedAddress ? 'Copied local network address' : 'Copy local network address to clipboard'}
                        >
                          {copiedAddress ? (
                            <span className="qms-copy-feedback-text">
                              <CheckIcon size={16} />
                              <span>Copied</span>
                            </span>
                          ) : (
                            <CopyIcon size={18} />
                          )}
                        </button>
                      </div>
                    </div>

                    {/* Connection Check Section */}
                    <div className="qms-connection-check-section">
                      <h3 className="qms-section-subtitle">Connection check</h3>
                      <p className="qms-connection-desc">Check whether this device can reach the QMS server.</p>

                      <div className="qms-connection-action-row">
                        <button
                          type="button"
                          className="qms-btn-test-connection"
                          onClick={handleTestConnection}
                          disabled={testingConnection}
                          id="btn-test-connection"
                        >
                          Test connection
                        </button>

                        <div className="qms-connection-status" role="status" aria-live="polite">
                          {connectionTestState === 'initial' && (
                            <div className="qms-status-badge qms-status-initial">
                              <NeutralCircleIcon size={18} />
                              <span>Not tested yet</span>
                            </div>
                          )}
                          {connectionTestState === 'running' && (
                            <div className="qms-status-badge qms-status-running">
                              <SpinnerIcon size={18} />
                              <span>Checking connection…</span>
                            </div>
                          )}
                          {connectionTestState === 'success' && (
                            <div className="qms-status-badge qms-status-success">
                              <SuccessCircleIcon size={18} />
                              <span>QMS server reachable</span>
                            </div>
                          )}
                          {connectionTestState === 'failure' && (
                            <div className="qms-status-badge qms-status-failure">
                              <ErrorCircleIcon size={18} />
                              <div className="qms-failure-text-wrap">
                                <span className="qms-failure-title">
                                  {connectionErrorType === 'unreachable' && 'Server Unreachable'}
                                  {connectionErrorType === 'incompatible_endpoint' && 'Incompatible Endpoint'}
                                  {connectionErrorType === 'database_initializing' && 'Database Initializing'}
                                  {connectionErrorType === 'database_unavailable' && 'Database Unavailable'}
                                  {(!connectionErrorType || !['unreachable', 'incompatible_endpoint', 'database_initializing', 'database_unavailable'].includes(connectionErrorType)) && 'Cannot reach QMS server'}
                                </span>
                                {testErrorMessage && (
                                  <span className="qms-failure-explanation">{testErrorMessage}</span>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Internet is Optional Notice */}
                    <div className="qms-optional-internet-notice" role="status">
                      <div className="qms-notice-icon-wrap">
                        <InfoIcon size={20} />
                      </div>
                      <div className="qms-notice-content">
                        <div className="qms-notice-title">Internet is optional</div>
                        <div className="qms-notice-body">
                          Local queue operations continue without internet while the server and local network remain available.
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* STEP 5: CREATE ADMINISTRATOR ACCOUNT */}
              {currentStep === 5 && (
                <div className="qms-step-container">
                  <div className="qms-step-meta">STEP 5 OF 7</div>

                  {needsLocalAdminAccount ? (
                    <>
                      <h2
                        ref={currentStep === 5 ? stepHeadingRef : null}
                        tabIndex={-1}
                        className="qms-step-heading"
                      >
                        Create your administrator account
                      </h2>
                      <p className="qms-step-intro">
                        {WORKSTATION_ROLE_IDS.has(selectedRole)
                          ? 'This PC hosts the Main Server. Create the administrator account used to manage HitzQMS, then the local workstation role will register against loopback.'
                          : 'Choose the sign-in details used to manage HitzQMS.'}
                      </p>

                      <div className="qms-admin-badge-wrap">
                        <span className="qms-admin-badge">
                          <ShieldLockIcon size={16} />
                          <span>Administrator access</span>
                        </span>
                      </div>

                      {/* Full-width Username field */}
                      <div className="qms-form-group qms-admin-username-group">
                        <label htmlFor="input-admin-username" className="qms-form-label required-field">
                          Username
                        </label>
                        <input
                          id="input-admin-username"
                          ref={adminUsernameInputRef}
                          type="text"
                          autoComplete="username"
                          className={`qms-form-input ${fieldErrors.adminUsername ? 'has-error' : ''}`}
                          placeholder="Choose a username"
                          value={adminAccount.username}
                          onChange={e => {
                            setAdminAccount(prev => ({ ...prev, username: e.target.value }));
                            if (fieldErrors.adminUsername) {
                              setFieldErrors(prev => ({ ...prev, adminUsername: '' }));
                            }
                          }}
                          aria-required="true"
                          aria-invalid={Boolean(fieldErrors.adminUsername)}
                          aria-describedby={fieldErrors.adminUsername ? 'error-admin-username' : 'help-admin-username'}
                        />
                        <span id="help-admin-username" className="qms-input-hint">
                          Use this username to sign in to the admin dashboard.
                        </span>
                        {fieldErrors.adminUsername && (
                          <div id="error-admin-username" className="qms-field-error" role="alert">
                            {fieldErrors.adminUsername}
                          </div>
                        )}
                      </div>

                      {/* Equal-width 2-column Password and Confirm password */}
                      <div className="qms-form-row-2col">
                        <div className="qms-form-group">
                          <label htmlFor="input-admin-password" className="qms-form-label required-field">
                            Password
                          </label>
                          <div className="qms-password-input-wrap">
                            <input
                              id="input-admin-password"
                              ref={adminPasswordInputRef}
                              type={showPassword ? 'text' : 'password'}
                              autoComplete="new-password"
                              className={`qms-form-input qms-password-input ${fieldErrors.adminPassword ? 'has-error' : ''}`}
                              placeholder="Create a password"
                              value={adminAccount.password}
                              onChange={e => {
                                setAdminAccount(prev => ({ ...prev, password: e.target.value }));
                                if (fieldErrors.adminPassword) {
                                  setFieldErrors(prev => ({ ...prev, adminPassword: '' }));
                                }
                              }}
                              aria-required="true"
                              aria-invalid={Boolean(fieldErrors.adminPassword)}
                              aria-describedby={fieldErrors.adminPassword ? 'error-admin-password' : undefined}
                            />
                            <button
                              type="button"
                              className="qms-btn-toggle-password"
                              onClick={() => setShowPassword(prev => !prev)}
                              aria-label={showPassword ? 'Hide password' : 'Show password'}
                              title={showPassword ? 'Hide password' : 'Show password'}
                            >
                              {showPassword ? <EyeOffIcon size={18} /> : <EyeIcon size={18} />}
                            </button>
                          </div>
                          {fieldErrors.adminPassword && (
                            <div id="error-admin-password" className="qms-field-error" role="alert">
                              {fieldErrors.adminPassword}
                            </div>
                          )}
                        </div>

                        <div className="qms-form-group">
                          <label htmlFor="input-admin-confirm-password" className="qms-form-label required-field">
                            Confirm password
                          </label>
                          <div className="qms-password-input-wrap">
                            <input
                              id="input-admin-confirm-password"
                              ref={adminConfirmPasswordInputRef}
                              type={showConfirmPassword ? 'text' : 'password'}
                              autoComplete="new-password"
                              className={`qms-form-input qms-password-input ${fieldErrors.adminConfirmPassword ? 'has-error' : ''}`}
                              placeholder="Re-enter your password"
                              value={adminAccount.confirmPassword}
                              onChange={e => {
                                setAdminAccount(prev => ({ ...prev, confirmPassword: e.target.value }));
                                if (fieldErrors.adminConfirmPassword) {
                                  setFieldErrors(prev => ({ ...prev, adminConfirmPassword: '' }));
                                }
                              }}
                              aria-required="true"
                              aria-invalid={Boolean(fieldErrors.adminConfirmPassword)}
                              aria-describedby={fieldErrors.adminConfirmPassword ? 'error-admin-confirm-password' : undefined}
                            />
                            <button
                              type="button"
                              className="qms-btn-toggle-password"
                              onClick={() => setShowConfirmPassword(prev => !prev)}
                              aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                              title={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                            >
                              {showConfirmPassword ? <EyeOffIcon size={18} /> : <EyeIcon size={18} />}
                            </button>
                          </div>
                          {fieldErrors.adminConfirmPassword && (
                            <div id="error-admin-confirm-password" className="qms-field-error" role="alert">
                              {fieldErrors.adminConfirmPassword}
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Password Requirements Checklist */}
                      <div className="qms-password-requirements-card">
                        <div className="qms-requirements-title">Password requirements</div>
                        <div className="qms-requirements-list">
                          <div className={`qms-requirement-item ${passwordCriteria.minLength ? 'is-met' : ''}`}>
                            {passwordCriteria.minLength ? (
                              <SuccessCircleIcon size={16} />
                            ) : (
                              <NeutralCircleIcon size={16} />
                            )}
                            <span className="qms-req-text">At least 8 characters</span>
                          </div>
                          <div className={`qms-requirement-item ${passwordCriteria.passwordsMatch ? 'is-met' : ''}`}>
                            {passwordCriteria.passwordsMatch ? (
                              <SuccessCircleIcon size={16} />
                            ) : (
                              <NeutralCircleIcon size={16} />
                            )}
                            <span className="qms-req-text">Both passwords must match</span>
                          </div>
                        </div>
                      </div>

                      {/* Security Notice Box */}
                      <div className="qms-security-notice" role="status">
                        <div className="qms-notice-icon-wrap">
                          <LockIcon size={20} />
                        </div>
                        <div className="qms-notice-content">
                          <div className="qms-notice-title">Keep your sign-in details safe</div>
                          <div className="qms-notice-body">
                            This account will be created when you complete setup.
                          </div>
                        </div>
                      </div>
                    </>
                  ) : (
                    <>
                      <h2
                        ref={currentStep === 5 ? stepHeadingRef : null}
                        tabIndex={-1}
                        className="qms-step-heading"
                      >
                        Administrator &amp; Access Control
                      </h2>
                      <p className="qms-step-intro">
                        This client device connects dynamically to the Main server.
                      </p>

                      <div className="qms-role-badge-wrap">
                        <span className="qms-role-badge">
                          Device role: {DEVICE_ROLES.find(r => r.id === selectedRole)?.title || selectedRole}
                        </span>
                      </div>

                      <div className="qms-central-auth-card">
                        <div className="qms-central-auth-header">
                          <LanNetworkIcon size={24} />
                          <h3 className="qms-central-auth-title">Centralized Authentication</h3>
                        </div>
                        <p className="qms-central-auth-desc">
                          User accounts, counter assignments, and permissions are centrally managed on the Main server at{' '}
                          <code>{`http://${networkConfig.serverHost || '...'}:${networkConfig.serverPort || detectActivePort()}`}</code>.
                        </p>
                        <div className="qms-central-auth-subtext">
                          No local administrator account creation is required for this terminal. You can proceed directly to Review setup.
                        </div>
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* STEP 6: REVIEW SETUP */}
              {currentStep === 6 && (
                <div className="qms-step-container">
                  <div className="qms-step-meta">STEP 6 OF 7</div>
                  <h2
                    ref={currentStep === 6 ? stepHeadingRef : null}
                    tabIndex={-1}
                    className="qms-step-heading"
                  >
                    Review your setup
                  </h2>
                  <p className="qms-step-intro">
                    Check these details before completing setup.
                  </p>

                  <div className="qms-review-cards-list">
                    {/* Card 1: Organization Information */}
                    <div className="qms-review-card">
                      <div className="qms-review-card-icon-wrap">
                        <HospitalIcon size={24} />
                      </div>
                      <div className="qms-review-card-main">
                        <div className="qms-review-card-header">
                          <h3 className="qms-review-card-title">Organization details</h3>
                          <button
                            type="button"
                            className="qms-review-edit-btn"
                            onClick={() => handleStepNavigation(2)}
                            aria-label="Edit organization details"
                          >
                            Edit
                          </button>
                        </div>
                        <div className="qms-review-body">
                          <div className="qms-review-kv-row">
                            <span className="qms-review-key">Organization name</span>
                            <span className="qms-review-val">
                              {hospitalInfo.hospitalName?.trim() || 'Not provided'}
                            </span>
                          </div>
                          <div className="qms-review-kv-row">
                            <span className="qms-review-key">Address</span>
                            <span className="qms-review-val">
                              {hospitalInfo.address?.trim() || 'Not provided'}
                            </span>
                          </div>
                          {hospitalInfo.phone && hospitalInfo.phone.trim() && (
                            <div className="qms-review-kv-row">
                              <span className="qms-review-key">Phone</span>
                              <span className="qms-review-val">{hospitalInfo.phone.trim()}</span>
                            </div>
                          )}
                          {hospitalInfo.email && hospitalInfo.email.trim() && (
                            <div className="qms-review-kv-row">
                              <span className="qms-review-key">Email</span>
                              <span className="qms-review-val">{hospitalInfo.email.trim()}</span>
                            </div>
                          )}
                          {logoPreview && (
                            <div className="qms-review-kv-row">
                              <span className="qms-review-key">Logo</span>
                              <span className="qms-review-val qms-review-logo-val">
                                <img
                                  src={logoPreview}
                                  alt="Organization logo preview"
                                  className="qms-review-logo-preview"
                                />
                                <span>{logoFileName || 'Organization logo'}</span>
                              </span>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Card 2: Device Role */}
                    <div className="qms-review-card">
                      <div className="qms-review-card-icon-wrap">
                        <CounterMonitorIcon size={24} />
                      </div>
                      <div className="qms-review-card-main">
                        <div className="qms-review-card-header">
                          <h3 className="qms-review-card-title">Device role</h3>
                          <button
                            type="button"
                            className="qms-review-edit-btn"
                            onClick={() => handleStepNavigation(3)}
                            aria-label="Edit device role"
                          >
                            Edit
                          </button>
                        </div>
                        <div className="qms-review-body">
                          <div className="qms-review-role-display">
                            <div className="qms-review-role-title">
                              {DEVICE_ROLES.find(r => r.id === selectedRole)?.title || selectedRole}
                            </div>
                            <div className="qms-review-role-desc">
                              {DEVICE_ROLES.find(r => r.id === selectedRole)?.desc || ''}
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Card 3b: Optional Head Office cloud sync (Main Server) */}
                    {installationMode === 'server' && (
                      <div className="qms-review-card">
                        <div className="qms-review-card-icon-wrap">
                          <ServerRackIcon size={24} />
                        </div>
                        <div className="qms-review-card-main">
                          <div className="qms-review-card-header">
                            <h3 className="qms-review-card-title">Head Office sync status</h3>
                          </div>
                          <div className="qms-review-body">
                            <p className="qms-step-intro" style={{ marginTop: 0 }}>
                              Local tickets, printing, and displays work offline using local PostgreSQL.
                              Head Office HTTPS sync is optional and can be viewed or configured
                              after setup under Settings → Head Office Connection.
                            </p>
                            <div className="qms-review-kv-row">
                              <span className="qms-review-key">Status</span>
                              <span className="qms-review-val" data-testid="setup-review-head-office-status">
                                {cloudConfigStatus === 'checking'
                                  ? 'Checking cloud status…'
                                  : cloudStatusLabel || 'Available After Setup'}
                              </span>
                            </div>
                            {cloudStatusMessage && (
                              <div className="qms-review-kv-row">
                                <span className="qms-review-key">Detail</span>
                                <span className="qms-review-val" data-testid="setup-review-head-office-detail">
                                  {cloudStatusMessage}
                                </span>
                              </div>
                            )}
                            {cloudConfig.lastError &&
                              cloudConfigStatus !== 'enabled' &&
                              cloudConfigStatus !== 'checking' &&
                              cloudConfigStatus !== 'available_after_setup' && (
                                <div className="qms-review-kv-row">
                                  <span className="qms-review-key">Last error</span>
                                  <span className="qms-review-val" style={{ color: '#b91c1c' }}>
                                    {cloudConfig.lastError}
                                  </span>
                                </div>
                              )}
                            {cloudAlreadyProvisioned && (
                              <p className="qms-step-intro" style={{ marginTop: 12, fontSize: '0.85rem' }}>
                                Existing Head Office credentials stay on the server (not shown). Completing setup will not
                                clear them or turn sync off.
                              </p>
                            )}
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Card 3: Network Connection */}
                    <div className="qms-review-card">
                      <div className="qms-review-card-icon-wrap">
                        <LanNetworkIcon size={24} />
                      </div>
                      <div className="qms-review-card-main">
                        <div className="qms-review-card-header">
                          <h3 className="qms-review-card-title">Network connection</h3>
                          <button
                            type="button"
                            className="qms-review-edit-btn"
                            onClick={() => handleStepNavigation(4)}
                            aria-label="Edit network connection"
                          >
                            Edit
                          </button>
                        </div>
                        <div className="qms-review-body">
                          <div className="qms-review-kv-row">
                            <span className="qms-review-key">Server address</span>
                            <div className="qms-review-network-val">
                              <span className="qms-review-address-url">
                                {`http://${networkConfig.serverHost || (selectedRole === 'server' ? '127.0.0.1' : '...')}:${networkConfig.serverPort || detectActivePort()}`}
                              </span>
                              <div className="qms-review-network-badge-wrap">
                                {connectionTestState === 'success' ? (
                                  <span className="qms-review-badge qms-review-badge-success">
                                    <CheckIcon size={13} />
                                    <span>QMS server reachable</span>
                                  </span>
                                ) : connectionTestState === 'failure' ? (
                                  <span className="qms-review-badge qms-review-badge-failure">
                                    <ErrorCircleIcon size={13} />
                                    <span>Cannot reach QMS server</span>
                                  </span>
                                ) : (
                                  <span className="qms-review-badge qms-review-badge-neutral">
                                    <span>Connection not tested</span>
                                  </span>
                                )}
                              </div>
                            </div>
                            {selectedRole === 'server' && (
                              <div className="qms-review-kv-row" style={{ marginTop: '8px' }}>
                                <span className="qms-review-key">Setup token</span>
                                <div className="qms-review-network-val">
                                  <div className="qms-review-network-badge-wrap">
                                    {isCheckingToken ? (
                                      <span className="qms-review-badge qms-review-badge-neutral">
                                        <span>Checking token…</span>
                                      </span>
                                    ) : tokenReadiness.available ? (
                                      <span className="qms-review-badge qms-review-badge-success">
                                        <CheckIcon size={13} />
                                        <span>Setup token ready</span>
                                      </span>
                                    ) : tokenReadiness.status === 'permission_denied' ? (
                                      <span className="qms-review-badge qms-review-badge-failure">
                                        <ErrorCircleIcon size={13} />
                                        <span>Permission denied</span>
                                      </span>
                                    ) : tokenReadiness.status === 'backend_not_ready' ? (
                                      <span className="qms-review-badge qms-review-badge-neutral" style={{ color: '#D97706', borderColor: '#FCD34D' }}>
                                        <ErrorCircleIcon size={13} />
                                        <span>Backend not ready</span>
                                      </span>
                                    ) : tokenReadiness.status === 'setup_completed' ? (
                                      <span className="qms-review-badge qms-review-badge-neutral" style={{ color: '#2563EB', borderColor: '#93C5FD' }}>
                                        <CheckIcon size={13} />
                                        <span>Setup already complete</span>
                                      </span>
                                    ) : tokenReadiness.checked ? (
                                      <span className="qms-review-badge qms-review-badge-failure">
                                        <ErrorCircleIcon size={13} />
                                        <span>Setup token missing</span>
                                      </span>
                                    ) : (
                                      <span className="qms-review-badge qms-review-badge-neutral">
                                        <span>Checking token…</span>
                                      </span>
                                    )}
                                  </div>
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Card 4: Administrator */}
                    <div className="qms-review-card">
                      <div className="qms-review-card-icon-wrap">
                        <UserOutlineIcon size={24} />
                      </div>
                      <div className="qms-review-card-main">
                        <div className="qms-review-card-header">
                          <h3 className="qms-review-card-title">Administrator</h3>
                          {selectedRole === 'server' && (
                            <button
                              type="button"
                              className="qms-review-edit-btn"
                              onClick={() => handleStepNavigation(5)}
                              aria-label="Edit administrator account"
                            >
                              Edit
                            </button>
                          )}
                        </div>
                        <div className="qms-review-body">
                          {selectedRole === 'server' ? (
                            <div className="qms-review-kv-row">
                              <span className="qms-review-key">Username</span>
                              <div className="qms-review-admin-val">
                                <span className="qms-review-username">
                                  {adminAccount.username || 'admin'}
                                </span>
                                <span className="qms-review-subtext">Password is not displayed.</span>
                              </div>
                            </div>
                          ) : (
                            <div className="qms-review-client-auth">
                              <div className="qms-review-role-title">Centralized authentication</div>
                              <div className="qms-review-role-desc">
                                Client terminals authenticate against the Main server. No local administrator account is created.
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Token Readiness Actionable Warning with Non-Resetting Retry */}
                  {selectedRole === 'server' && tokenReadiness.checked && !tokenReadiness.available && (
                    <div
                      className="qms-review-notice"
                      role="alert"
                      style={{
                        backgroundColor: '#FEF2F2',
                        borderColor: '#FECACA',
                        marginBottom: '12px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: '12px'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 300px' }}>
                        <div className="qms-review-notice-icon" style={{ color: '#DC2626', flexShrink: 0 }}>
                          <ErrorCircleIcon size={20} />
                        </div>
                        <div className="qms-review-notice-text" style={{ color: '#991B1B' }}>
                          <strong>
                            {tokenReadiness.status === 'permission_denied' && 'Permission Denied: '}
                            {tokenReadiness.status === 'backend_not_ready' && 'Backend Not Ready: '}
                            {tokenReadiness.status === 'setup_completed' && 'Setup Already Complete: '}
                            {tokenReadiness.status === 'missing_token' && 'Setup Token Missing: '}
                            {!['permission_denied', 'backend_not_ready', 'setup_completed', 'missing_token'].includes(tokenReadiness.status) && 'Setup Token Required: '}
                          </strong>
                          {tokenReadiness.error || 'The local one-time setup token could not be verified.'}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: '8px', flexShrink: 0 }}>
                        {tokenReadiness.status === 'setup_completed' ? (
                          <button
                            type="button"
                            className="qms-btn qms-btn-primary"
                            style={{ padding: '6px 14px', fontSize: '13px' }}
                            onClick={() => navigate('/login', { replace: true })}
                          >
                            Go to Login
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="qms-btn qms-btn-secondary"
                            style={{ padding: '6px 14px', fontSize: '13px', cursor: isCheckingToken ? 'not-allowed' : 'pointer' }}
                            disabled={isCheckingToken}
                            onClick={verifyTokenReadiness}
                          >
                            {isCheckingToken ? 'Checking…' : 'Retry Readiness'}
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Notice Box */}
                  <div className="qms-review-notice" role="status">
                    <div className="qms-review-notice-icon">
                      <InfoIcon size={20} />
                    </div>
                    <div className="qms-review-notice-text">
                      Your settings will be saved when you select Complete setup.
                    </div>
                  </div>
                </div>
              )}

              {/* STEP 7: SETUP COMPLETE */}
              {currentStep === 7 && (
                <div className="qms-step-container qms-step-complete-container">
                  <div className="qms-step-meta">STEP 7 OF 7</div>

                  <div className="qms-complete-content">
                    {/* Restrained Green Success Icon */}
                    <div className="qms-complete-icon-wrap" aria-hidden="true">
                      <svg
                        width="38"
                        height="38"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="#16A34A"
                        strokeWidth="2.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                    </div>

                    <h2
                      ref={node => {
                        completeHeadingRef.current = node;
                        if (currentStep === 7) stepHeadingRef.current = node;
                      }}
                      tabIndex={-1}
                      className="qms-complete-heading"
                    >
                      Setup complete
                    </h2>
                    <p className="qms-complete-subheading">
                      Your settings have been saved.
                    </p>

                    {/* Saved Configuration Summary Card */}
                    <div className="qms-complete-summary-card" role="region" aria-label="Saved configuration summary">
                      <div className="qms-complete-kv-row">
                        <span className="qms-complete-key">Organization</span>
                        <span className="qms-complete-val">
                          {confirmedSummary.hospitalName || hospitalInfo.hospitalName?.trim() || 'Queue Management System'}
                        </span>
                      </div>
                      <div className="qms-complete-kv-row">
                        <span className="qms-complete-key">This device</span>
                        <span className="qms-complete-val">
                          {DEVICE_ROLES.find(r => r.id === (confirmedSummary.deviceRole || selectedRole))?.title || confirmedSummary.deviceRole || selectedRole}
                        </span>
                      </div>
                      {installationMode === 'server' && (
                        <div className="qms-complete-kv-row">
                          <span className="qms-complete-key">Cloud sync</span>
                          <span className="qms-complete-val">
                            {cloudConfigStatus === 'enabled'
                              ? cloudStatusLabel || 'Configured and connected'
                              : cloudConfigStatus === 'paused'
                                ? cloudStatusLabel || 'Credentials saved — sync paused'
                                : cloudConfigStatus === 'schema_incomplete'
                                  ? cloudStatusLabel || 'Credentials saved — schema incomplete'
                                  : cloudConfigStatus === 'offline'
                                    ? cloudStatusLabel || 'Configured — waiting for internet'
                                    : cloudConfigStatus === 'auth_error'
                                      ? cloudStatusLabel || 'Authentication/configuration error'
                                      : cloudConfigStatus === 'error'
                                        ? cloudStatusLabel || 'Configuration failed'
                                        : cloudConfigStatus === 'checking'
                                          ? 'Checking…'
                                          : cloudConfigStatus === 'available_after_setup'
                                            ? cloudStatusLabel || 'Available After Setup'
                                            : 'Not configured — local offline mode'}
                          </span>
                        </div>
                      )}
                      {installationMode === 'server' && cloudStatusMessage && (
                        <div className="qms-complete-kv-row">
                          <span className="qms-complete-key">Cloud detail</span>
                          <span className="qms-complete-val">{cloudStatusMessage}</span>
                        </div>
                      )}
                      {installationMode === 'server' &&
                        Array.isArray(cloudConfig.migrationGuidance) &&
                        cloudConfig.migrationGuidance.length > 0 && (
                          <div className="qms-complete-kv-row">
                            <span className="qms-complete-key">Cloud next steps</span>
                            <span className="qms-complete-val">
                              {cloudConfig.migrationGuidance[0]}
                            </span>
                          </div>
                        )}
                      <div className="qms-complete-kv-row qms-complete-address-row">
                        <span className="qms-complete-key">Server address</span>
                        <div className="qms-complete-address-box">
                          <code className="qms-complete-address-code">
                            {confirmedSummary.serverAddress || `http://${networkConfig.serverHost || (selectedRole === 'server' ? '127.0.0.1' : '')}:${networkConfig.serverPort || detectActivePort()}`}
                          </code>
                          <button
                            type="button"
                            className={`qms-btn-copy-address ${copiedSummaryAddress ? 'copied' : ''}`}
                            onClick={handleCopySavedAddress}
                            title={copiedSummaryAddress ? 'Copied to clipboard' : 'Copy server address'}
                            aria-label={copiedSummaryAddress ? 'Server address copied' : 'Copy server address to clipboard'}
                          >
                            {copiedSummaryAddress ? (
                              <span className="qms-copy-feedback-text">
                                <CheckIcon size={14} />
                                <span>Copied</span>
                              </span>
                            ) : (
                              <CopyIcon size={16} />
                            )}
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Role-Aware Guidance Alert */}
                    <div className="qms-complete-alert" role="status">
                      <div className="qms-complete-alert-icon">
                        <InfoIcon size={20} />
                      </div>
                      <div className="qms-complete-alert-text">
                        {(confirmedSummary.deviceRole || selectedRole) === 'server'
                          ? 'Sign in with your administrator account to continue.'
                          : ((confirmedSummary.deviceRole || selectedRole) === 'counter' || (confirmedSummary.deviceRole || selectedRole) === 'reception')
                            ? 'Sign in at this workstation with your staff account to continue.'
                            : 'This terminal will launch directly in display mode.'}
                      </div>
                    </div>

                    {/* Supporting Note */}
                    <div className="qms-complete-supporting-note">
                      {(confirmedSummary.deviceRole || selectedRole) === 'server' ? (
                        <>
                          <p>Keep the main server running so other devices can connect.</p>
                          <p>Internet is optional for local operation.</p>
                        </>
                      ) : (
                        <p>
                          This device is configured as {DEVICE_ROLES.find(r => r.id === (confirmedSummary.deviceRole || selectedRole))?.title || confirmedSummary.deviceRole || selectedRole}. Keep it connected to the local network to use QMS.
                        </p>
                      )}
                    </div>

                    {/* Recoverable Launch Error */}
                    {launchError && (
                      <div className="qms-complete-launch-error" role="alert">
                        <span>{launchError}</span>
                      </div>
                    )}
                  </div>
                </div>
              )}

            </div>

            {/* Shared Footer Navigation Buttons */}
            <footer className="qms-wizard-footer">
              <div className="qms-footer-left">
                {currentStep === 7 ? (
                  (confirmedSummary.deviceRole || selectedRole) === 'server' ? (
                    <span className="qms-footer-hint">You can update settings after signing in.</span>
                  ) : null
                ) : currentStep === 1 ? (
                  <button
                    type="button"
                    className="qms-btn-outline"
                    onClick={handleExitApp}
                    id="btn-wizard-exit"
                  >
                    Exit setup
                  </button>
                ) : currentStep < 7 ? (
                  <button
                    type="button"
                    className="qms-btn-outline"
                    onClick={handlePrevStep}
                    disabled={isSubmitting}
                    id="btn-wizard-back"
                  >
                    ← Back
                  </button>
                ) : null}
              </div>

              <div className="qms-footer-right">
                {currentStep === 1 ? (
                  <button
                    type="button"
                    className="qms-btn-primary"
                    onClick={handleNextStep}
                    id="btn-wizard-continue"
                  >
                    <span>Continue</span>
                    <ArrowRightIcon size={16} />
                  </button>
                ) : currentStep < 6 ? (
                  <button
                    type="button"
                    className="qms-btn-primary"
                    onClick={handleNextStep}
                    id="btn-wizard-next"
                  >
                    <span>Continue</span>
                    <ArrowRightIcon size={16} />
                  </button>
                ) : currentStep === 6 ? (
                  <button
                    type="button"
                    className="qms-btn-primary qms-btn-complete-setup"
                    onClick={handleCompleteSetupSubmit}
                    disabled={isSubmitting || (needsLocalAdminAccount && tokenReadiness.checked && !tokenReadiness.available)}
                    id="btn-wizard-complete"
                    aria-busy={isSubmitting}
                  >
                    {isSubmitting ? (
                      <>
                        <SpinnerIcon size={16} />
                        <span>Saving setup…</span>
                      </>
                    ) : (
                      <>
                        <CheckIcon size={16} />
                        <span>Complete setup</span>
                      </>
                    )}
                  </button>
                ) : currentStep === 7 ? (
                  <button
                    type="button"
                    className="qms-btn-primary qms-btn-launch-app"
                    onClick={handleLaunchApp}
                    disabled={isLaunching}
                    id="btn-wizard-launch"
                    aria-busy={isLaunching}
                  >
                    {isLaunching ? (
                      <>
                        <SpinnerIcon size={16} />
                        <span>Opening…</span>
                      </>
                    ) : (
                      <>
                        <span>Open HitzQMS</span>
                        <ArrowRightIcon size={16} />
                      </>
                    )}
                  </button>
                ) : null}
              </div>
            </footer>
          </main>
        </div>

      </div>
    </div>
  );
};

export default InitialSetup;
