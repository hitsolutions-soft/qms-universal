import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Ticket,
  Monitor,
  Plus,
  RefreshCw,
  Search,
  LayoutGrid,
  List,
  KeyRound,
  Eye,
  EyeOff,
  Copy,
  ExternalLink,
  QrCode,
  MapPin,
  Settings2,
  Trash2,
  Globe,
  Wifi,
  WifiOff,
  Check,
  X,
  ShieldCheck,
  Sparkles,
  Server,
  Printer,
  ChevronDown,
  AlertCircle,
  AlertTriangle,
  HelpCircle,
  User,
  Network,
  CheckCircle2,
  Info,
  MinusCircle,
  MessageSquareHeart
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import {
  resolveDispenserPrintSettings,
  normalizePrintMode,
  PRINT_MODES,
  RECEIPT_TEMPLATES
} from '../utils/printRouting';
import { isBrowserBridgeAvailable } from '../utils/browserPrintBridge';
import { dispenserService } from '../services/dispenserService';
import { feedbackService } from '../services/feedbackService';
import { adminService } from '../services/adminService';
import { apiService } from '../services/apiService';
import { openExternalUrl } from '../utils/openExternalUrl';
import { useSocket } from '../context/SocketContext';
import { useSettings } from '../context/SettingsContext';
import '../styles/DispenserManagement.css';

const BASE36_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';

// Random [0-9a-z] string from the browser's cryptographic generator (works on plain-http LAN pages too).
// Masking to 6 bits and rejecting values >= 36 keeps every character equally likely.
function secureRandomBase36(length) {
  let out = '';
  const bytes = new Uint8Array(32);
  while (out.length < length) {
    window.crypto.getRandomValues(bytes);
    for (let i = 0; i < bytes.length && out.length < length; i++) {
      const value = bytes[i] & 63;
      if (value < 36) out += BASE36_CHARS[value];
    }
  }
  return out;
}

const DispenserManagement = () => {
  const socket = useSocket();
  const { settings } = useSettings();

  // Core Data
  const [dispensers, setDispensers] = useState([]);
  const [departments, setDepartments] = useState([]);
  const [questionnaires, setQuestionnaires] = useState([]);
  const [serverIp, setServerIp] = useState('127.0.0.1');
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  // Authoritative Socket Presence State
  const [activeSocketDispensers, setActiveSocketDispensers] = useState(new Set());
  const [hasPresenceSynced, setHasPresenceSynced] = useState(false);
  const [testingStatus, setTestingStatus] = useState({}); // { [dispId]: { status: 'loading'|'success'|'error', message, time } }

  // Filter & View State
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all'); // all, online, offline, disabled, enabled
  const [deptFilter, setDeptFilter] = useState('all');
  const [viewMode, setViewMode] = useState(() => {
    return localStorage.getItem('dispenser_view_mode') || 'grid';
  });

  // Modal Dialogs
  const [showModal, setShowModal] = useState(false);
  const [editingDispenser, setEditingDispenser] = useState(null);
  const [modalTab, setModalTab] = useState('general'); // general, security, kiosk
  const [formDeptSearch, setFormDeptSearch] = useState('');
  const [qrModalDispenser, setQrModalDispenser] = useState(null);
  const [dispenserToRotate, setDispenserToRotate] = useState(null);
  const [rotatedCredentials, setRotatedCredentials] = useState(null);
  const [dispenserToDelete, setDispenserToDelete] = useState(null);
  const [isRotating, setIsRotating] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [togglingId, setTogglingId] = useState(null);

  // UI Interactive
  const [toast, setToast] = useState(null);
  const [visiblePasswords, setVisiblePasswords] = useState({});
  const [copiedStates, setCopiedStates] = useState({}); // { [key]: boolean }
  const [showModalPassword, setShowModalPassword] = useState(false);

  // Printer Diagnostics State
  const [availablePrinters, setAvailablePrinters] = useState([]);
  const [eligiblePrinters, setEligiblePrinters] = useState([]);
  const [printerSelectionStatus, setPrinterSelectionStatus] = useState('ready');
  const [isLoadingPrinters, setIsLoadingPrinters] = useState(false);
  const [isTestingPrint, setIsTestingPrint] = useState(false);
  const [testPrintFeedback, setTestPrintFeedback] = useState(null);
  const [printerCheckStatus, setPrinterCheckStatus] = useState({}); // { [dispId]: { status, message, details, time } }
  const [checkingPrinterId, setCheckingPrinterId] = useState(null);
  const [modalKioskPrinters, setModalKioskPrinters] = useState([]);

  // Registration / Edit Form State
  const [formData, setFormData] = useState({
    dispenserId: '',
    name: '',
    location: '',
    departments: [],
    enabled: true,
    username: '',
    password: '',
    passwordChanged: false,
    idSource: 'auto',
    clientRequestId: '',
    deviceMode: 'ticket',
    feedbackSettings: {
      questionnaireId: '',
      defaultLanguage: 'en',
      autoResetSeconds: 6,
      inactivityTimeoutSeconds: 45,
      allowTicketLink: true
    },
    settings: {
      welcomeMessage: 'Ticket Dispenser',
      welcomeSubtitle: 'Issue new ticket to visitors',
      instructions: 'Select your department to get your queue ticket.',
      printEnabled: true,
      autoPrint: true,
      printMode: PRINT_MODES.SERVER_PRINTER,
      useLocalPrinter: false,
      printerName: '',
      paperWidth: '80mm',
      receiptTemplate: RECEIPT_TEMPLATES.STANDARD,
      printerConfirmed: false
    }
  });
  const [fieldErrors, setFieldErrors] = useState({});
  const [receiptPreviewHtml, setReceiptPreviewHtml] = useState(null);
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);

  // QR printing on/off for ticket receipts (null = still loading)
  const [qrPrintingEnabled, setQrPrintingEnabled] = useState(null);
  const [qrPrintingSaving, setQrPrintingSaving] = useState(false);

  useEffect(() => {
    let active = true;
    apiService.get('/receipt-templates/qr-printing')
      .then((res) => { if (active && res && res.success) setQrPrintingEnabled(res.enabled !== false); })
      .catch(() => { if (active) setQrPrintingEnabled(true); });
    return () => { active = false; };
  }, []);

  const showToast = useCallback((message, type = 'info', title = null) => {
    setToast({ message, type, title });
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, []);

  const handleSetViewMode = (mode) => {
    setViewMode(mode);
    localStorage.setItem('dispenser_view_mode', mode);
  };

  const [revealedPasswords, setRevealedPasswords] = useState({});
  const [isRevealingDispenser, setIsRevealingDispenser] = useState(false);

  const togglePasswordVisibility = async (dispenserOrId) => {
    const dispKey = typeof dispenserOrId === 'object' && dispenserOrId !== null
      ? (dispenserOrId.id || dispenserOrId._id || dispenserOrId.dispenserId)
      : dispenserOrId;
    const dispenserObj = typeof dispenserOrId === 'object' && dispenserOrId !== null
      ? dispenserOrId
      : (dispensers.find(d => (d.id || d._id || d.dispenserId) === dispKey) || null);

    if (revealedPasswords[dispKey]) {
      setVisiblePasswords(prev => ({
        ...prev,
        [dispKey]: !prev[dispKey]
      }));
      return;
    }

    if (!dispenserObj) return;
    const dispId = dispenserObj.id || dispenserObj._id || dispenserObj.dispenserId;

    try {
      setIsRevealingDispenser(true);
      const res = await dispenserService.revealDispenserPassword(dispId);
      if (res && res.success && res.retrievable) {
        setRevealedPasswords(prev => ({ ...prev, [dispKey]: res.password }));
        setVisiblePasswords(prev => ({ ...prev, [dispKey]: true }));
        showToast('Credentials revealed successfully', 'success');
      } else if (res && (res.code === 'PASSWORD_NOT_RETRIEVABLE' || !res.retrievable)) {
        setRevealedPasswords(prev => ({ ...prev, [dispKey]: 'Current password cannot be retrieved' }));
        setVisiblePasswords(prev => ({ ...prev, [dispKey]: true }));
        showToast('Current password cannot be retrieved', 'warning');
      }
    } catch (err) {
      const errCode = err.response?.data?.code;
      const status = err.response?.status;
      let msg;
      if (status === 401 || errCode === 'AUTH_REQUIRED' || errCode === 'TOKEN_EXPIRED' || errCode === 'TOKEN_INVALID' || errCode === 'SESSION_REVOKED' || errCode === 'IDLE_TIMEOUT') {
        msg = 'Session expired. Please sign in again.';
      } else if (status === 403 || errCode === 'INSUFFICIENT_PERMISSIONS') {
        msg = 'Access denied: Administrator privileges required.';
      } else if (errCode === 'PASSWORD_NOT_RETRIEVABLE') {
        msg = 'Current password cannot be retrieved';
        setRevealedPasswords(prev => ({ ...prev, [dispKey]: 'Current password cannot be retrieved' }));
        setVisiblePasswords(prev => ({ ...prev, [dispKey]: true }));
      } else if (status === 500 && (errCode === 'VAULT_DECRYPTION_FAILED' || err.response?.data?.error === 'Failed to decrypt credential from vault')) {
        msg = 'Vault decryption failed: Unable to decrypt stored credential.';
      } else {
        msg = err.response?.data?.message || err.message || 'Failed to reveal kiosk credentials.';
      }
      showToast(msg, 'error');
    } finally {
      setIsRevealingDispenser(false);
    }
  };

  const setCopiedIndicator = (key) => {
    setCopiedStates(prev => ({ ...prev, [key]: true }));
    setTimeout(() => {
      setCopiedStates(prev => ({ ...prev, [key]: false }));
    }, 2000);
  };

  // Build clean server URL
  const serverAddressUrl = useMemo(() => {
    const host = (serverIp && serverIp !== '127.0.0.1' && serverIp !== 'localhost')
      ? serverIp
      : (window.location.hostname && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1'
        ? window.location.hostname
        : serverIp || '127.0.0.1');
    const port = window.location.port || '5200';
    return `http://${host}:${port}`;
  }, [serverIp]);

  // Prefer server-issued bound login link; preserve legacy kiosk path as fallback only
  const getCleanDispenserLink = useCallback((dispenser) => {
    if (!dispenser) return serverAddressUrl;
    if (dispenser.loginUrl) return dispenser.loginUrl;
    if (dispenser.deviceLink && String(dispenser.deviceLink).includes('/login/dispenser')) {
      return dispenser.deviceLink;
    }
    if (dispenser.deviceLoginToken) {
      return `${serverAddressUrl}/#/login/dispenser?t=${encodeURIComponent(dispenser.deviceLoginToken)}`;
    }
    // Preserve existing valid kiosk bookmarks when opaque token is not yet available
    return `${serverAddressUrl}/#/dispenser/${dispenser.dispenserId}`;
  }, [serverAddressUrl]);

  // Load Data with Authoritative Presence Snapshot
  const loadData = useCallback(async (isSilent = false) => {
    try {
      if (!isSilent) setIsLoading(true);
      setIsRefreshing(true);

      const [dispData, deptsData, presenceRes, qRes] = await Promise.all([
        dispenserService.getAllDispensers().catch(err => {
          console.error('Error loading dispensers:', err);
          return { success: false, dispensers: [], serverIp: '127.0.0.1' };
        }),
        adminService.getDepartments().catch(err => {
          console.error('Error loading departments:', err);
          return [];
        }),
        apiService.get('/system/presence').catch(() => null),
        feedbackService.listQuestionnaires({ includeInactive: 'false' }).catch(() => ({ questionnaires: [] }))
      ]);

      if (qRes && Array.isArray(qRes.questionnaires)) {
        setQuestionnaires(qRes.questionnaires);
      }

      if (dispData && dispData.success) {
        setDispensers(dispData.dispensers || []);
        if (dispData.serverIp) setServerIp(dispData.serverIp);
      } else if (dispData && Array.isArray(dispData.dispensers)) {
        setDispensers(dispData.dispensers);
        if (dispData.serverIp) setServerIp(dispData.serverIp);
      } else {
        setDispensers([]);
      }

      setDepartments(Array.isArray(deptsData) ? deptsData : []);

      // Presence synchronization
      if (presenceRes && presenceRes.success && presenceRes.presence) {
        const { dispensers: activeIds = [] } = presenceRes.presence;
        setActiveSocketDispensers(new Set(activeIds.map(id => String(id))));
        setHasPresenceSynced(true);
      }
    } catch (err) {
      console.error('Failed to load dispenser management data:', err);
      showToast('Failed to load dispenser devices', 'error');
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, [showToast]);

  // Realtime Socket Presence Handlers
  useEffect(() => {
    loadData();

    if (!socket) return;

    const handlePresenceSnapshot = (snapshot) => {
      if (snapshot && Array.isArray(snapshot.dispensers)) {
        setActiveSocketDispensers(new Set(snapshot.dispensers.map(id => String(id))));
        setHasPresenceSynced(true);
      }
    };

    const handleDispenserStatusUpdated = (data) => {
      if (data && data.dispenserId) {
        const isOnline = Boolean(data.online || data.status === 'online');
        setActiveSocketDispensers(prev => {
          const next = new Set(prev);
          if (isOnline) {
            next.add(String(data.dispenserId));
          } else {
            next.delete(String(data.dispenserId));
          }
          return next;
        });
        setHasPresenceSynced(true);
      }
    };

    const handleDispenserChanged = () => {
      loadData(true);
    };

    const handleDisconnect = () => {
      setHasPresenceSynced(false);
      setActiveSocketDispensers(new Set());
    };

    socket.on('presence-snapshot', handlePresenceSnapshot);
    socket.on('dispenser-status-updated', handleDispenserStatusUpdated);
    socket.on('dispenser-status', handleDispenserStatusUpdated);
    socket.on('dispenser-updated', handleDispenserChanged);
    socket.on('disconnect', handleDisconnect);

    return () => {
      socket.off('presence-snapshot', handlePresenceSnapshot);
      socket.off('dispenser-status-updated', handleDispenserStatusUpdated);
      socket.off('dispenser-status', handleDispenserStatusUpdated);
      socket.off('dispenser-updated', handleDispenserChanged);
      socket.off('disconnect', handleDisconnect);
    };
  }, [socket, loadData]);

  // Printer Detection — enumerate ONLY on the device that will print; never silent cross-device fallback
  const fetchPrinters = useCallback(async (forceMode = null) => {
    try {
      setIsLoadingPrinters(true);
      const mode = forceMode || normalizePrintMode(
        formData.settings?.printMode,
        formData.settings?.useLocalPrinter
      );

      if (mode === PRINT_MODES.ELECTRON_LOCAL) {
        // Target device is the physical dispenser PC, NOT the admin PC. Never substitute admin PC's printers!
        setAvailablePrinters([]);
        setEligiblePrinters([]);
        setPrinterSelectionStatus('local_device');
        return;
      }

      if (mode === PRINT_MODES.BROWSER_BRIDGE) {
        // QZ Tray printer list (if connected); otherwise empty — admin must type/select after installing QZ
        setAvailablePrinters([]);
        setEligiblePrinters([]);
        setPrinterSelectionStatus(isBrowserBridgeAvailable() ? 'bridge_manual' : 'bridge_unavailable');
        return;
      }

      // server_printer: enumerate printers on the QMS server host
      const res = await dispenserService.getPrinters().catch(err => {
        console.error('Failed to get server printers:', err);
        return null;
      });

      if (res && res.success) {
        setAvailablePrinters(res.printers || []);
        setEligiblePrinters(res.eligiblePrinters || []);
        setPrinterSelectionStatus(res.selectionMode || res.selectionStatus || 'ready');
      } else {
        setAvailablePrinters([]);
        setEligiblePrinters([]);
        setPrinterSelectionStatus('no_eligible');
      }
    } catch (err) {
      console.error('Error fetching printers:', err);
    } finally {
      setIsLoadingPrinters(false);
    }
  }, [formData.settings?.printMode, formData.settings?.useLocalPrinter]);

  useEffect(() => {
    fetchPrinters();
  }, [fetchPrinters]);

  const handleReceiptPreview = async () => {
    try {
      setIsLoadingPreview(true);
      const res = await dispenserService.previewReceipt({
        paperWidth: formData.settings?.paperWidth || '80mm',
        receiptTemplate: formData.settings?.receiptTemplate || RECEIPT_TEMPLATES.STANDARD,
        ticketNumber: 'A001',
        departmentName: 'General Outpatient',
        departmentCode: 'A',
        isTestPrint: true
      });
      if (res?.html) {
        setReceiptPreviewHtml(res.html);
      } else {
        throw new Error(res?.error || 'Preview unavailable');
      }
    } catch (err) {
      showToast(err.message || 'Could not load receipt preview', 'error');
      setReceiptPreviewHtml(null);
    } finally {
      setIsLoadingPreview(false);
    }
  };

  // Diagnostic test print — respects explicit print mode; never silent cross-device fallback
  const handleTestPrint = async () => {
    try {
      setIsTestingPrint(true);
      setTestPrintFeedback(null);

      const printCfg = resolveDispenserPrintSettings(formData.settings || {});
      const targetPrinter = (printCfg.printerName || '').trim();
      const paperWidth = printCfg.paperWidth;
      const receiptTemplate = printCfg.receiptTemplate;

      if (!targetPrinter) {
        const msg = 'Printer not configured';
        const details =
          'Open Screen & Printing, choose Print Mode, then select (or type) a target printer. Use Refresh Devices if the list is empty. Preview Receipt still works without a printer; test printing cannot run until a printer is selected and saved.';
        setTestPrintFeedback({ type: 'error', message: msg, details });
        showToast(msg, 'error', 'Printer not configured');
        return;
      }

      if (printCfg.printMode === PRINT_MODES.ELECTRON_LOCAL) {
        const activeCustomization = printCfg.receiptCustomization || formData.settings?.receiptCustomization || settings?.dispenser_settings?.receiptCustomization || undefined;
        if (window.electronAPI && typeof window.electronAPI.printLocalReceipt === 'function') {
          const localRes = await window.electronAPI.printLocalReceipt({
            ticketNumber: 'TEST-001',
            departmentName: 'DISPENSER HARDWARE TEST',
            hospitalName: (settings?.hospitalName?.trim() || 'Queue Management System').toUpperCase(),
            hospitalLogo: settings?.hospitalLogo || undefined,
            paperWidth,
            receiptTemplate,
            customization: activeCustomization,
            date: new Date().toLocaleDateString('en-PK'),
            time: new Date().toLocaleTimeString('en-PK'),
            isTestPrint: true,
            isReprint: false
          }, { printerName: targetPrinter });
          if (localRes && localRes.submitted) {
            const msg = `Local test print submitted to dispenser printer "${localRes.printerName || targetPrinter || 'Default'}" via Electron.`;
            setTestPrintFeedback({
              type: 'success',
              message: msg,
              details: 'Spooler acceptance only — physical paper/cut/speed NOT TESTED without hardware.'
            });
            showToast(msg, 'success', 'Local Print Accepted');
            return;
          }
          throw new Error(localRes?.error || 'Local printer rejected test job');
        }
        throw new Error('Electron local mode requires the Electron kiosk app on this PC. Refusing server fallback.');
      }

      if (printCfg.printMode === PRINT_MODES.BROWSER_BRIDGE) {
        throw new Error('Browser bridge test print requires QZ Tray on the kiosk device. Configure and test from that browser session. See docs/PRINTING_SETUP.md.');
      }

      const activeCustomization = printCfg.receiptCustomization || formData.settings?.receiptCustomization || settings?.dispenser_settings?.receiptCustomization || undefined;
      const res = await dispenserService.testPrint({
        printerName: targetPrinter || undefined,
        paperWidth,
        receiptTemplate,
        customization: activeCustomization
      });

      if (res && res.success) {
        const timing = res.timings?.totalDurationMs ? ` (${res.timings.totalDurationMs}ms)` : '';
        const msg = `Test print submitted to SERVER spooler on "${res.printerName}".${timing}`;
        setTestPrintFeedback({
          type: 'success',
          message: msg,
          details: 'Spooler acceptance only — physical paper/cut/speed NOT TESTED without hardware. No queue token issued.'
        });
        showToast(msg, 'success', 'Spooler Job Accepted');
      } else {
        const errorMsg = res?.message || res?.error || 'Failed to submit test print';
        setTestPrintFeedback({
          type: 'error',
          message: errorMsg,
          details: res?.code === 'NO_ELIGIBLE_PRINTER'
            ? 'No physical receipt printer found on the server. Virtual printers are excluded.'
            : 'Check printer hardware connection and Windows drivers on the print device.'
        });
        showToast(errorMsg, 'error', 'Printer Error');
      }
    } catch (err) {
      const errorMsg = err.message || 'Error communicating with printer service';
      setTestPrintFeedback({
        type: 'error',
        message: errorMsg,
        details: 'Verify print mode matches the device that owns the printer.'
      });
      showToast(errorMsg, 'error', 'Printer Error');
    } finally {
      setIsTestingPrint(false);
    }
  };

  // Open Add Modal
  const handleOpenAddModal = async () => {
    setEditingDispenser(null);
    setModalTab('general');
    setFormDeptSearch('');
    setShowModalPassword(false);
    setTestPrintFeedback(null);
    setFieldErrors({});
    fetchPrinters();

    let generatedId = 'DISP-01';
    try {
      const idRes = await dispenserService.generateDispenserId();
      if (idRes?.dispenserId) {
        generatedId = idRes.dispenserId;
      }
    } catch (e) {
      console.error('Auto ID generation fallback:', e);
    }

    const cleanUser = `dispenser_${generatedId.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
    const cleanPass = 'Disp#' + secureRandomBase36(6) + '!';
    const clientRequestId = (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : `disp-reg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

    setFormData({
      dispenserId: generatedId,
      name: `Ticket Dispenser (${generatedId})`,
      location: 'Main Reception Lobby',
      deviceMode: 'ticket',
      feedbackSettings: {
        questionnaireId: '',
        defaultLanguage: 'en',
        autoResetSeconds: 6,
        inactivityTimeoutSeconds: 45,
        allowTicketLink: true
      },
      departments: departments.map(d => d._id),
      enabled: true,
      username: cleanUser,
      password: cleanPass,
      passwordChanged: true,
      idSource: 'auto',
      clientRequestId,
      settings: {
        welcomeMessage: 'Ticket Dispenser',
        welcomeSubtitle: 'Issue new ticket to visitors',
        instructions: 'Select your department to get your queue ticket.',
        printEnabled: true,
        autoPrint: true,
        printMode: PRINT_MODES.SERVER_PRINTER,
        useLocalPrinter: false,
        printerName: '',
        paperWidth: '80mm',
        receiptTemplate: RECEIPT_TEMPLATES.STANDARD,
        printerConfirmed: false
      }
    });
    setReceiptPreviewHtml(null);
    setShowModal(true);
  };

  // Open Edit Modal
  const handleOpenEditModal = (dispenser) => {
    setEditingDispenser(dispenser);
    setModalTab('general');
    setFormDeptSearch('');
    setShowModalPassword(false);
    setTestPrintFeedback(null);
    setFieldErrors({});
    setReceiptPreviewHtml(null);

    const printCfg = resolveDispenserPrintSettings(dispenser.settings || {});
    const resolvedMode = String(dispenser.deviceMode || dispenser.device_mode || 'ticket').toLowerCase();
    if (resolvedMode !== 'feedback') {
      fetchPrinters(printCfg.printMode);
    }

    const assignedDeptIds = Array.isArray(dispenser.departments)
      ? dispenser.departments.map(d => (typeof d === 'object' && d !== null ? d._id : d))
      : [];
    const existingFb = dispenser.feedbackSettings || dispenser.feedback_settings || {};

    setFormData({
      dispenserId: dispenser.dispenserId,
      name: dispenser.name || (resolvedMode === 'feedback' ? `Feedback Kiosk (${dispenser.dispenserId})` : `Ticket Dispenser (${dispenser.dispenserId})`),
      location: dispenser.location || '',
      deviceMode: resolvedMode,
      feedbackSettings: {
        questionnaireId: existingFb.questionnaireId || '',
        defaultLanguage: existingFb.defaultLanguage || 'en',
        autoResetSeconds: Number(existingFb.autoResetSeconds || 6),
        inactivityTimeoutSeconds: Number(existingFb.inactivityTimeoutSeconds || 45),
        allowTicketLink: existingFb.allowTicketLink !== false
      },
      departments: assignedDeptIds,
      enabled: dispenser.enabled !== false,
      username: dispenser.username || `dispenser_${dispenser.dispenserId.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
      password: '',
      passwordChanged: false,
      idSource: 'manual',
      clientRequestId: '',
      settings: {
        welcomeMessage: dispenser.settings?.welcomeMessage || 'Ticket Dispenser',
        welcomeSubtitle: dispenser.settings?.welcomeSubtitle || 'Issue new ticket to visitors',
        instructions: dispenser.settings?.instructions || 'Select your department to get your queue ticket.',
        printEnabled: dispenser.settings?.printEnabled !== false,
        autoPrint: dispenser.settings?.autoPrint !== false,
        printMode: printCfg.printMode,
        useLocalPrinter: printCfg.useLocalPrinter,
        printerName: printCfg.printerName,
        paperWidth: printCfg.paperWidth,
        receiptTemplate: printCfg.receiptTemplate,
        printerConfirmed: printCfg.printerConfirmed
      }
    });
    setShowModal(true);
  };

  const handleAutoGenerateId = async () => {
    try {
      const idRes = await dispenserService.generateDispenserId();
      if (idRes?.dispenserId) {
        setFieldErrors((prev) => {
          const next = { ...prev };
          delete next.dispenserId;
          return next;
        });
        setFormData(prev => ({
          ...prev,
          dispenserId: idRes.dispenserId,
          idSource: 'auto',
          name: prev.name.includes('DISP-') ? `Ticket Dispenser (${idRes.dispenserId})` : prev.name,
          username: `dispenser_${idRes.dispenserId.toLowerCase().replace(/[^a-z0-9]/g, '')}`
        }));
        showToast(`Suggested ID: ${idRes.dispenserId}`, 'success');
      }
    } catch (e) {
      console.error(e);
      showToast('Could not auto-generate ID', 'error');
    }
  };

  const handleRandomizePassword = () => {
    const newPass = 'Disp#' + secureRandomBase36(6) + '!';
    setFormData(prev => ({ ...prev, password: newPass, passwordChanged: true }));
    showToast('Generated fresh secure password', 'info');
  };

  const handleDepartmentToggle = (deptId) => {
    setFormData(prev => {
      const exists = prev.departments.includes(deptId);
      const updated = exists
        ? prev.departments.filter(id => id !== deptId)
        : [...prev.departments, deptId];
      return { ...prev, departments: updated };
    });
  };

  const handleSelectAllDepartments = () => {
    if (formData.departments.length === departments.length) {
      setFormData(prev => ({ ...prev, departments: [] }));
    } else {
      setFormData(prev => ({ ...prev, departments: departments.map(d => d._id) }));
    }
  };

  const handleMoveDeptOrder = (currentIndex, targetIndex) => {
    if (targetIndex < 0 || targetIndex >= formData.departments.length) return;
    const newDepts = [...formData.departments];
    const item = newDepts.splice(currentIndex, 1)[0];
    newDepts.splice(targetIndex, 0, item);
    setFormData(prev => ({ ...prev, departments: newDepts }));
  };

  // Save Dispenser
  const handleSaveDispenser = async (e) => {
    if (e && e.preventDefault) e.preventDefault();
    if (isSaving) return;
    if (!formData.dispenserId.trim() || !formData.name.trim()) {
      const nextErrors = {};
      if (!formData.dispenserId.trim()) nextErrors.dispenserId = 'Dispenser ID is required';
      if (!formData.name.trim()) nextErrors.name = 'Device name is required';
      setFieldErrors(nextErrors);
      showToast('Dispenser ID and Device Name are required', 'error');
      return;
    }

    try {
      setIsSaving(true);
      setFieldErrors({});
      if (editingDispenser) {
        const payload = { ...formData };
        if (String(payload.deviceMode || 'ticket').toLowerCase() === 'feedback') {
          payload.settings = { ...payload.settings, printEnabled: false, autoPrint: false };
        }
        const explicitPassword = Boolean(formData.passwordChanged) && String(formData.password || '').trim();
        if (explicitPassword) {
          payload.password = String(formData.password).trim();
          payload.passwordChanged = true;
        } else {
          delete payload.password;
          delete payload.passwordChanged;
        }
        const result = await dispenserService.updateDispenser(
          editingDispenser._id || editingDispenser.id || editingDispenser.dispenserId,
          payload
        );
        const savedId = result?.dispenser?.dispenserId || formData.dispenserId;
        showToast(`${String(payload.deviceMode).toLowerCase() === 'feedback' ? 'Feedback Kiosk' : 'Dispenser'} ${savedId} updated successfully`, 'success');
      } else {
        const payload = {
          ...formData,
          ...(String(formData.deviceMode || 'ticket').toLowerCase() === 'feedback'
            ? { settings: { ...formData.settings, printEnabled: false, autoPrint: false } }
            : {}),
          idSource: formData.idSource || 'auto',
          clientRequestId: formData.clientRequestId
            || ((typeof crypto !== 'undefined' && crypto.randomUUID)
              ? crypto.randomUUID()
              : `disp-reg-${Date.now()}`)
        };
        // Persist request id so a lost-response retry cannot create a second dispenser
        if (!formData.clientRequestId) {
          setFormData((prev) => ({ ...prev, clientRequestId: payload.clientRequestId }));
        }
        const result = await dispenserService.createDispenser(payload);
        const savedId = result?.dispenser?.dispenserId || formData.dispenserId;
        showToast(
          result?.replayed
            ? `Dispenser ${savedId} already registered for this request`
            : `Dispenser ${savedId} registered successfully`,
          'success'
        );
      }
      setShowModal(false);
      loadData(true);
    } catch (err) {
      // Preserve all entered settings; surface field-level validation when present
      if (err?.fields && typeof err.fields === 'object') {
        setFieldErrors(err.fields);
      } else if (err?.field) {
        setFieldErrors({ [err.field]: err.message });
      }
      showToast(err.message || 'Error saving dispenser device', 'error');
    } finally {
      setIsSaving(false);
    }
  };

  // Toggle Enabled (Separate from Online/Offline connection presence)
  const handleToggleEnable = async (dispenser) => {
    const targetState = !dispenser.enabled;
    const dispKey = dispenser._id || dispenser.id || dispenser.dispenserId;
    try {
      setTogglingId(dispKey);
      // Optimistic state
      setDispensers(prev => prev.map(d => (d._id === dispenser._id || d.dispenserId === dispenser.dispenserId ? { ...d, enabled: targetState } : d)));
      await dispenserService.toggleDispenserStatus(dispKey, targetState);
      showToast(`Dispenser ${dispenser.dispenserId} is now ${targetState ? 'ENABLED' : 'DISABLED'}`, targetState ? 'success' : 'info');
      loadData(true);
    } catch (err) {
      showToast('Failed to update dispenser enabled status', 'error');
      loadData(true);
    } finally {
      setTogglingId(null);
    }
  };

  // Connection Check (Strictly READ-ONLY diagnostic route verification)
  const handleTestConnection = async (dispenser) => {
    const dispId = dispenser.dispenserId;
    try {
      setTestingStatus(prev => ({
        ...prev,
        [dispId]: { status: 'loading', message: 'Verifying endpoint...', time: 'now' }
      }));

      const startTime = Date.now();
      const res = await dispenserService.testConnection(dispId);
      const latency = Date.now() - startTime;

      if (res.success) {
        setTestingStatus(prev => ({
          ...prev,
          [dispId]: {
            status: 'success',
            message: `Endpoint verified (${latency}ms)`,
            time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          }
        }));
        showToast(`✅ ${dispId}: Endpoint verified (${latency}ms API response)`, 'success', 'Endpoint Ready');
      } else {
        setTestingStatus(prev => ({
          ...prev,
          [dispId]: {
            status: 'error',
            message: 'Endpoint unreachable',
            time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          }
        }));
        showToast(`❌ Connection check failed for ${dispId}`, 'error');
      }
    } catch (err) {
      setTestingStatus(prev => ({
        ...prev,
        [dispId]: {
          status: 'error',
          message: 'Check error',
          time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        }
      }));
      showToast(`❌ Check error for ${dispId}: ${err.message}`, 'error');
    }
  };

  // Printer Connection Check using actual target device
  const handleCheckPrinterConnection = async (dispenser) => {
    const dispId = dispenser.dispenserId || dispenser.id;
    try {
      setCheckingPrinterId(dispId);
      setPrinterCheckStatus(prev => ({
        ...prev,
        [dispId]: { status: 'loading', message: 'Checking target device printer...', time: 'now' }
      }));

      const targetId = dispenser._id || dispenser.id || dispenser.dispenserId;
      const res = await dispenserService.checkPrinter(targetId);
      const targetPrinter = res.targetPrinter || res.printerName || dispenser.settings?.printerName || 'Default';

      if (res.success && res.status === 'ready') {
        const msg = res.message || `${targetPrinter} is ready on ${res.targetDevice || 'target device'}`;
        setPrinterCheckStatus(prev => ({
          ...prev,
          [dispId]: {
            status: 'ready',
            message: msg,
            time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            details: res
          }
        }));
        if (Array.isArray(res.printers) && res.printers.length) {
          setModalKioskPrinters(res.printers);
        }
        setTestPrintFeedback({
          type: 'success',
          message: msg,
          details: 'Physical printer connectivity verified on target device.'
        });
        showToast(`✅ ${dispId}: ${msg}`, 'success', 'Printer Connection Verified');
      } else {
        const status = res.status || (res.verified === false ? 'not_verified' : 'offline');
        const msg = res.message || res.setupProblem || res.error || (status === 'not_verified' ? 'Not verified (Target device unreachable)' : 'Printer problem');
        setPrinterCheckStatus(prev => ({
          ...prev,
          [dispId]: {
            status,
            message: msg,
            time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            details: res
          }
        }));
        if (Array.isArray(res.printers) && res.printers.length) {
          setModalKioskPrinters(res.printers);
        }
        setTestPrintFeedback({
          type: 'error',
          message: status === 'not_verified' ? 'Target device not verified' : 'Printer check problem',
          details: res.setupProblem || msg
        });
        showToast(
          status === 'not_verified'
            ? `⚠️ ${dispId}: Target device did not respond. Printer status: Not verified.`
            : `❌ ${dispId}: ${msg}`,
          status === 'not_verified' ? 'warning' : 'error',
          'Printer Check Result'
        );
      }
    } catch (err) {
      setPrinterCheckStatus(prev => ({
        ...prev,
        [dispId]: {
          status: 'error',
          message: err.message || 'Printer check failed',
          time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        }
      }));
      showToast(`❌ Printer check failed for ${dispId}: ${err.message}`, 'error', 'Printer Check Failed');
    } finally {
      setCheckingPrinterId(null);
    }
  };

  // Rotate Credentials (Protected modal confirmation)
  const handleConfirmRotateCredentials = async () => {
    if (!dispenserToRotate) return;
    try {
      setIsRotating(true);
      const targetId = dispenserToRotate._id || dispenserToRotate.id || dispenserToRotate.dispenserId;
      const res = await dispenserService.regenerateCredentials(targetId);
      if (res && res.success) {
        setRotatedCredentials({
          dispenserId: dispenserToRotate.dispenserId,
          name: dispenserToRotate.name,
          username: dispenserToRotate.username,
          password: res.password,
          deviceLink: getCleanDispenserLink(dispenserToRotate)
        });
        showToast(`New password generated for ${dispenserToRotate.dispenserId}`, 'success', 'Credentials Rotated');
        loadData(true);
      } else {
        showToast('Failed to regenerate credentials', 'error');
      }
    } catch (err) {
      showToast(err.message || 'Error regenerating credentials', 'error');
    } finally {
      setIsRotating(false);
      setDispenserToRotate(null);
    }
  };

  // Deactivate Dispenser (Protected modal confirmation)
  const handleConfirmDeleteDispenser = async () => {
    if (!dispenserToDelete) return;
    try {
      setIsDeleting(true);
      const targetId = dispenserToDelete._id || dispenserToDelete.id || dispenserToDelete.dispenserId;
      await dispenserService.deleteDispenser(targetId);
      showToast(`Dispenser ${dispenserToDelete.dispenserId} deactivated`, 'success');
      loadData(true);
    } catch (err) {
      showToast('Error deactivating dispenser', 'error');
    } finally {
      setIsDeleting(false);
      setDispenserToDelete(null);
    }
  };

  // Launch Kiosk Screen
  const handleOpenDispenserDevice = (dispenser) => {
    const link = getCleanDispenserLink(dispenser);
    openExternalUrl(link, `Dispenser_${dispenser.dispenserId}`, 'width=1280,height=800,menubar=no,toolbar=no,location=no');
  };

  // Copy Helpers
  const handleCopyText = (text, key, successMsg) => {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => {
        setCopiedIndicator(key);
        showToast(successMsg, 'success');
      }).catch(() => {
        showToast(`Text: ${text}`, 'info');
      });
    } else {
      showToast(`Text: ${text}`, 'info');
    }
  };

  // Department pill details
  const getDepartmentNames = (dispenser) => {
    if (!Array.isArray(dispenser.departments) || dispenser.departments.length === 0) {
      return [{ name: 'All Departments', prefix: 'ALL', isAll: true }];
    }
    return dispenser.departments.map(d => {
      if (typeof d === 'object' && d !== null) {
        return { name: d.name || 'Department', prefix: d.prefix || '•', id: d._id || d.id };
      }
      const found = departments.find(dep => dep._id === d || dep.id === d);
      return found ? { name: found.name, prefix: found.prefix || '•', id: found._id || found.id } : { name: 'Dept', prefix: '•', id: d };
    });
  };

  // Authoritative Connection Status evaluation for a dispenser
  const getDispenserStatus = useCallback((dispenser) => {
    if (dispenser.enabled === false) {
      return { key: 'disabled', label: 'Disabled', badgeClass: 'disabled' };
    }
    if (!hasPresenceSynced) {
      return { key: 'unknown', label: 'Unknown connection', badgeClass: 'unknown' };
    }
    const isOnline = activeSocketDispensers.has(String(dispenser.dispenserId)) ||
                     activeSocketDispensers.has(String(dispenser._id)) ||
                     activeSocketDispensers.has(String(dispenser.id));
    if (isOnline) {
      return { key: 'online', label: 'Online', badgeClass: 'online' };
    }
    return { key: 'offline', label: 'Offline', badgeClass: 'offline' };
  }, [hasPresenceSynced, activeSocketDispensers]);

  // Aggregate KPI stats
  const totalCount = dispensers.length;
  const disabledCount = dispensers.filter(d => d.enabled === false).length;
  const onlineCount = useMemo(() => {
    if (!hasPresenceSynced) return 0;
    return dispensers.filter(d => d.enabled !== false && (
      activeSocketDispensers.has(String(d.dispenserId)) ||
      activeSocketDispensers.has(String(d._id)) ||
      activeSocketDispensers.has(String(d.id))
    )).length;
  }, [dispensers, hasPresenceSynced, activeSocketDispensers]);

  const offlineCount = useMemo(() => {
    if (!hasPresenceSynced) return 0;
    return dispensers.filter(d => d.enabled !== false && !(
      activeSocketDispensers.has(String(d.dispenserId)) ||
      activeSocketDispensers.has(String(d._id)) ||
      activeSocketDispensers.has(String(d.id))
    )).length;
  }, [dispensers, hasPresenceSynced, activeSocketDispensers]);

  // Filtered dispensers
  const filteredDispensers = useMemo(() => {
    return dispensers.filter(disp => {
      const statusInfo = getDispenserStatus(disp);

      // Status filter
      if (statusFilter === 'online' && statusInfo.key !== 'online') return false;
      if (statusFilter === 'offline' && statusInfo.key !== 'offline') return false;
      if (statusFilter === 'disabled' && disp.enabled !== false) return false;
      if (statusFilter === 'enabled' && disp.enabled === false) return false;

      // Department filter
      if (deptFilter !== 'all') {
        const assigned = Array.isArray(disp.departments)
          ? disp.departments.map(d => (typeof d === 'object' && d !== null ? (d._id || d.id) : d))
          : [];
        if (assigned.length > 0 && !assigned.includes(deptFilter)) {
          return false;
        }
      }

      // Search query
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const idMatch = (disp.dispenserId || '').toLowerCase().includes(q);
        const nameMatch = (disp.name || '').toLowerCase().includes(q);
        const locMatch = (disp.location || '').toLowerCase().includes(q);
        const userMatch = (disp.username || '').toLowerCase().includes(q);

        let deptMatch = false;
        if (Array.isArray(disp.departments)) {
          deptMatch = disp.departments.some(d => {
            if (typeof d === 'object' && d !== null) {
              return (d.name || '').toLowerCase().includes(q) || (d.prefix || '').toLowerCase().includes(q);
            }
            const foundDept = departments.find(dep => dep._id === d || dep.id === d);
            return foundDept && (foundDept.name.toLowerCase().includes(q) || (foundDept.prefix || '').toLowerCase().includes(q));
          });
        }

        return idMatch || nameMatch || locMatch || userMatch || deptMatch;
      }

      return true;
    });
  }, [dispensers, statusFilter, deptFilter, searchQuery, departments, getDispenserStatus]);

  return (
    <div className="disp-root">
      {/* Toast Feedback */}
      {toast && (
        <div className={`disp-toast ${toast.type}`}>
          <div className="disp-toast-icon">
            {toast.type === 'error' ? <AlertCircle size={18} /> : toast.type === 'success' ? <CheckCircle2 size={18} /> : <Info size={18} />}
          </div>
          <div className="disp-toast-body">
            {toast.title && <div className="disp-toast-title">{toast.title}</div>}
            <div className="disp-toast-msg">{toast.message}</div>
          </div>
          <button className="disp-toast-close" onClick={() => setToast(null)} title="Dismiss">
            <X size={14} />
          </button>
        </div>
      )}

      {/* 1. Page Header (Left-aligned 26px heading, 13px subtitle) */}
      <div className="disp-header-section disp-header-with-actions">
        <h1 className="disp-page-heading">Ticket Dispensers</h1>
        <button
          type="button"
          className={`disp-qr-toggle ${qrPrintingEnabled === false ? 'off' : 'on'}`}
          disabled={qrPrintingEnabled === null || qrPrintingSaving}
          aria-pressed={qrPrintingEnabled !== false}
          title="Turn the QR code on printed tickets on or off"
          onClick={async () => {
            const next = !(qrPrintingEnabled !== false);
            setQrPrintingSaving(true);
            try {
              const res = await apiService.put('/receipt-templates/qr-printing', { enabled: next });
              if (res && res.success) {
                setQrPrintingEnabled(res.enabled !== false);
                showToast(next ? 'QR code will be printed on new tickets.' : 'QR code will not be printed on new tickets.', 'success', `QR Printing ${next ? 'ON' : 'OFF'}`);
              } else {
                showToast(res?.error || 'Could not change QR printing.', 'error');
              }
            } catch (err) {
              showToast(err.message || 'Could not change QR printing.', 'error');
            } finally {
              setQrPrintingSaving(false);
            }
          }}
        >
          <QrCode size={16} />
          <span>QR Printing: {qrPrintingEnabled === null ? '…' : (qrPrintingEnabled ? 'ON' : 'OFF')}</span>
        </button>
      </div>

      {/* 2. Four Compact Summary Cards (One Row) */}
      <div className="disp-summary-grid-4">
        {/* Total Dispensers */}
        <div className="disp-summary-card">
          <div className="disp-summary-icon blue">
            <Ticket size={22} />
          </div>
          <div className="disp-summary-info">
            <span className="disp-summary-label">Total Dispensers</span>
            <span className="disp-summary-val">{totalCount}</span>
          </div>
        </div>

        {/* Online (Authoritative presence) */}
        <div className="disp-summary-card">
          <div className="disp-summary-icon green">
            <Wifi size={22} />
          </div>
          <div className="disp-summary-info">
            <span className="disp-summary-label">Online</span>
            <span className={`disp-summary-val ${!hasPresenceSynced ? 'text-status' : ''}`}>
              {hasPresenceSynced ? onlineCount : 'Unknown'}
            </span>
            <span className="disp-summary-sub">
              {hasPresenceSynced ? (onlineCount === 1 ? '1 active on LAN' : `${onlineCount} active on LAN`) : 'Presence not synced'}
            </span>
          </div>
        </div>

        {/* Offline */}
        <div className="disp-summary-card">
          <div className="disp-summary-icon red">
            <WifiOff size={22} />
          </div>
          <div className="disp-summary-info">
            <span className="disp-summary-label">Offline</span>
            <span className={`disp-summary-val ${!hasPresenceSynced ? 'text-status' : ''}`}>
              {hasPresenceSynced ? offlineCount : 'Unknown'}
            </span>
            <span className="disp-summary-sub">
              {hasPresenceSynced ? (offlineCount === 1 ? '1 offline' : `${offlineCount} offline`) : 'Presence not synced'}
            </span>
          </div>
        </div>

        {/* Disabled */}
        <div className="disp-summary-card">
          <div className="disp-summary-icon slate">
            <MinusCircle size={22} />
          </div>
          <div className="disp-summary-info">
            <span className="disp-summary-label">Disabled</span>
            <span className="disp-summary-val">{disabledCount}</span>
            <span className="disp-summary-sub">
              {disabledCount === 1 ? '1 disabled kiosk' : `${disabledCount} disabled kiosks`}
            </span>
          </div>
        </div>
      </div>

      {/* 3. Compact Server Address Strip */}
      <div className="disp-server-strip">
        <div className="disp-server-icon-wrap">
          <Server size={16} />
        </div>
        <span className="disp-server-label">Server address</span>
        <a
          href={serverAddressUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="disp-server-url"
          title="Open server base URL"
        >
          {serverAddressUrl}
        </a>
        <button
          className={`disp-btn-copy-server ${copiedStates['server-ip'] ? 'copied' : ''}`}
          onClick={() => handleCopyText(serverAddressUrl, 'server-ip', 'Server address copied!')}
          title="Copy server address"
          aria-label="Copy server address"
        >
          {copiedStates['server-ip'] ? <Check size={15} /> : <Copy size={15} />}
        </button>
      </div>

      {/* 4. Responsive Action Toolbar */}
      <div className="disp-toolbar-card">
        <div className="disp-toolbar-left">
          {/* Search Box */}
          <div className="disp-search-box">
            <Search size={15} className="search-icon" />
            <input
              type="text"
              className="disp-search-input"
              placeholder="Search dispensers..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                className="disp-btn-clear-search"
                onClick={() => setSearchQuery('')}
                title="Clear search"
              >
                <X size={14} />
              </button>
            )}
          </div>

          {/* Status Filter */}
          <div className="disp-select-wrap">
            <select
              className="disp-select-control"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              aria-label="Filter by status"
            >
              <option value="all">All Statuses</option>
              <option value="online">Online</option>
              <option value="offline">Offline</option>
              <option value="enabled">Enabled</option>
              <option value="disabled">Disabled</option>
            </select>
            <ChevronDown size={14} className="disp-select-chevron" />
          </div>

          {/* Department Filter */}
          <div className="disp-select-wrap">
            <select
              className="disp-select-control"
              value={deptFilter}
              onChange={(e) => setDeptFilter(e.target.value)}
              aria-label="Filter by department"
            >
              <option value="all">All Departments</option>
              {departments.map(d => (
                <option key={d._id || d.id} value={d._id || d.id}>
                  {d.name} {d.prefix ? `(${d.prefix})` : ''}
                </option>
              ))}
            </select>
            <ChevronDown size={14} className="disp-select-chevron" />
          </div>
        </div>

        <div className="disp-toolbar-right">
          {/* View Toggle */}
          <div className="disp-view-group">
            <button
              className={`disp-btn-view ${viewMode === 'grid' ? 'active' : ''}`}
              onClick={() => handleSetViewMode('grid')}
              title="Grid Card View"
              aria-label="Grid View"
            >
              <LayoutGrid size={16} />
            </button>
            <button
              className={`disp-btn-view ${viewMode === 'table' ? 'active' : ''}`}
              onClick={() => handleSetViewMode('table')}
              title="Table List View"
              aria-label="Table View"
            >
              <List size={16} />
            </button>
          </div>

          {/* Refresh Button */}
          <button
            className="disp-btn-refresh"
            onClick={() => loadData(false)}
            disabled={isRefreshing}
            title="Refresh dispenser list & presence"
            aria-label="Refresh"
          >
            <RefreshCw size={15} className={isRefreshing ? 'spin-icon' : ''} />
          </button>

          {/* Register Dispenser Button */}
          <button
            className="disp-btn-primary"
            onClick={handleOpenAddModal}
            title="Register a new ticket dispenser kiosk"
          >
            <Plus size={16} />
            <span>Register Dispenser</span>
          </button>
        </div>
      </div>

      {/* 5. Main Content Area (Grid or Table) */}
      {isLoading ? (
        <div className="disp-empty-state">
          <div className="disp-empty-icon">
            <RefreshCw size={24} className="spin-icon" />
          </div>
          <h3>Loading Ticket Dispensers</h3>
          <p>Syncing dispenser records and checking presence telemetry...</p>
        </div>
      ) : filteredDispensers.length === 0 ? (
        <div className="disp-empty-state">
          <div className="disp-empty-icon">
            <Ticket size={24} />
          </div>
          {dispensers.length === 0 ? (
            <>
              <h3>No Ticket Dispensers Registered</h3>
              <p>Register your first touchscreen kiosk to start issuing queue tickets to visitors.</p>
              <button className="disp-btn-primary" onClick={handleOpenAddModal} style={{ marginTop: '8px' }}>
                <Plus size={16} />
                <span>Register Dispenser</span>
              </button>
            </>
          ) : (
            <>
              <h3>No Matching Dispensers</h3>
              <p>No dispenser records matched your active search query or filter criteria.</p>
              <button
                className="disp-btn-action-outline"
                onClick={() => {
                  setSearchQuery('');
                  setStatusFilter('all');
                  setDeptFilter('all');
                }}
                style={{ marginTop: '8px' }}
              >
                <X size={14} />
                <span>Reset Filters</span>
              </button>
            </>
          )}
        </div>
      ) : viewMode === 'grid' ? (
        /* ================= GRID CARD VIEW ================= */
        <div className="disp-card-list">
          {filteredDispensers.map(dispenser => {
            const isEnabled = dispenser.enabled !== false;
            const statusInfo = getDispenserStatus(dispenser);
            const deptTags = getDepartmentNames(dispenser);
            const dispKey = dispenser._id || dispenser.id || dispenser.dispenserId;
            const revealedVal = revealedPasswords[dispKey];
            const isPassVisible = visiblePasswords[dispKey] && Boolean(revealedVal);
            const cleanLink = getCleanDispenserLink(dispenser);
            const isToggling = togglingId === dispKey;
            const deviceMode = String(dispenser.deviceMode || dispenser.device_mode || 'ticket').toLowerCase();
            const isFeedbackOnly = deviceMode === 'feedback';
            const isHybrid = deviceMode === 'hybrid';
            const assignedQId = (dispenser.feedbackSettings || dispenser.feedback_settings || {}).questionnaireId || '';
            const assignedQ = assignedQId ? questionnaires.find((q) => q.id === assignedQId) : null;

            return (
              <div
                key={dispKey}
                className={`disp-device-card ${!isEnabled ? 'is-disabled' : ''}`}
              >
                {/* Card Top: Identity, Status Badge, and Enabled Toggle */}
                <div className="disp-card-top">
                  <div className="disp-identity-wrap">
                    <div
                      className="disp-kiosk-icon-box"
                      style={isFeedbackOnly ? { background: 'linear-gradient(135deg, #0f766e, #14b8a6)', color: '#ffffff' } : undefined}
                    >
                      {isFeedbackOnly ? <MessageSquareHeart size={22} /> : <Ticket size={22} />}
                    </div>
                    <div className="disp-title-stack">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <h2 className="disp-title-name">{dispenser.name || dispenser.dispenserId}</h2>
                        {isFeedbackOnly && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 8px', borderRadius: 999, fontSize: 11, fontWeight: 700, background: '#ccfbf1', color: '#0f766e' }}>
                            Feedback Kiosk
                          </span>
                        )}
                        {isHybrid && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 8px', borderRadius: 999, fontSize: 11, fontWeight: 700, background: '#e0e7ff', color: '#3730a3' }}>
                            Hybrid Mode
                          </span>
                        )}
                      </div>
                      <span className="disp-title-id">{dispenser.dispenserId}</span>
                    </div>
                  </div>

                  <div className="disp-top-controls">
                    {/* Status Badge */}
                    <div className={`disp-status-pill ${statusInfo.badgeClass}`}>
                      {statusInfo.key === 'unknown' ? (
                        <HelpCircle size={14} className="status-icon-unknown" />
                      ) : (
                        <span className={`status-dot ${statusInfo.key === 'online' ? 'green' : statusInfo.key === 'offline' ? 'red' : 'gray'}`}></span>
                      )}
                      <span>{statusInfo.label}</span>
                    </div>

                    <div className="disp-v-divider"></div>

                    {/* Enabled Switch */}
                    <div className="disp-toggle-group">
                      <span className="disp-toggle-label">Enabled</span>
                      <label
                        className="disp-toggle-switch"
                        title={isEnabled ? 'Disable dispenser kiosk' : 'Enable dispenser kiosk'}
                      >
                        <input
                          type="checkbox"
                          checked={isEnabled}
                          disabled={isToggling}
                          onChange={() => handleToggleEnable(dispenser)}
                        />
                        <span className="disp-toggle-slider"></span>
                      </label>
                    </div>
                  </div>
                </div>

                {/* 3-Column Middle Details */}
                <div className="disp-card-body-3col">
                  {/* Column 1: Location */}
                  <div className="disp-col-item">
                    <div className="disp-col-header">
                      <MapPin size={14} />
                      <span>Location</span>
                    </div>
                    <div className="disp-col-content">
                      <span className="disp-location-text">
                        {dispenser.location || 'Main Reception Lobby'}
                      </span>
                    </div>
                  </div>

                  {/* Column 2: Assigned Departments */}
                  <div className="disp-col-item">
                    <div className="disp-col-header">
                      <Network size={14} />
                      <span>Assigned Departments</span>
                    </div>
                    <div className="disp-col-content">
                      <div className="disp-dept-pills-row">
                        {deptTags.map((d, i) => (
                          <span key={d.id || i} className={`disp-dept-tag ${d.isAll ? 'all-depts' : ''}`}>
                            {d.name}
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Column 3: Access */}
                  <div className="disp-col-item">
                    <div className="disp-col-header">
                      <User size={14} />
                      <span>Access</span>
                    </div>
                    <div className="disp-col-content">
                      <div className="disp-access-grid">
                        <div className="disp-access-row">
                          <span className="disp-access-label">Username</span>
                          <span className="disp-access-val">{dispenser.username || 'HITs'}</span>
                        </div>
                        <div className="disp-access-row">
                          <span className="disp-access-label">Password</span>
                          <span className="disp-access-val mono" title={revealedVal || 'Stored credential'}>
                            {isPassVisible ? revealedVal : '••••••••'}
                          </span>
                          <div className="disp-access-actions">
                            <button
                              className="disp-btn-mini-icon"
                              onClick={() => togglePasswordVisibility(dispenser)}
                              title={isPassVisible ? 'Mask password' : 'Show password'}
                              aria-label={isPassVisible ? 'Mask password' : 'Show password'}
                            >
                              {isPassVisible ? <EyeOff size={14} /> : <Eye size={14} />}
                            </button>
                            <button
                              className={`disp-btn-mini-icon ${copiedStates[`cred-${dispKey}`] ? 'copied' : ''}`}
                              onClick={() => {
                                const text = `Username: ${dispenser.username || 'HITs'}\nPassword: ${revealedVal || ''}\nURL: ${cleanLink}`;
                                handleCopyText(text, `cred-${dispKey}`, 'Credentials copied to clipboard!');
                              }}
                              title="Copy credentials"
                              aria-label="Copy credentials"
                            >
                              {copiedStates[`cred-${dispKey}`] ? <Check size={14} /> : <Copy size={14} />}
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Printer Route Bar (Ticket/Hybrid) OR Feedback Kiosk Status Bar (Feedback-Only) */}
                {isFeedbackOnly ? (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 14px', background: '#f0fdfa', borderTop: '1px solid #ccfbf1', fontSize: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <MessageSquareHeart size={13} style={{ color: '#0f766e' }} />
                      <span style={{ fontWeight: 600, color: '#0f766e' }}>Questionnaire:</span>
                      <span style={{ color: '#134e4a' }}>
                        {assignedQ ? (assignedQ.title?.en || assignedQ.code) : 'Auto-resolve (Default / Department)'}
                      </span>
                    </div>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 8px', borderRadius: 4, fontSize: 11, fontWeight: 600, background: '#ccfbf1', color: '#0f766e' }}>
                      Feedback Only · No Printer
                    </span>
                  </div>
                ) : (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 14px', background: '#f8fafc', borderTop: '1px solid var(--border-color)', fontSize: 12 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Printer size={13} style={{ color: '#64748b' }} />
                    <span style={{ fontWeight: 600, color: '#334155' }}>
                      {dispenser.settings?.printMode === PRINT_MODES.ELECTRON_LOCAL
                        ? 'Electron Local'
                        : dispenser.settings?.printMode === PRINT_MODES.BROWSER_BRIDGE
                          ? 'Browser Bridge'
                          : 'Server Spooler'}
                    </span>
                    <span style={{ color: '#94a3b8' }}>:</span>
                    <span style={{ color: '#475569' }}>
                      {dispenser.settings?.printerName || '(Default)'}
                    </span>
                  </div>
                  <div>
                    {printerCheckStatus[dispKey] ? (
                      <span style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        padding: '2px 8px',
                        borderRadius: 4,
                        fontSize: 11,
                        fontWeight: 600,
                        background: printerCheckStatus[dispKey].status === 'ready' ? '#dcfce7' : printerCheckStatus[dispKey].status === 'not_verified' ? '#fef3c7' : '#fee2e2',
                        color: printerCheckStatus[dispKey].status === 'ready' ? '#166534' : printerCheckStatus[dispKey].status === 'not_verified' ? '#92400e' : '#991b1b'
                      }}>
                        {printerCheckStatus[dispKey].status === 'loading' && <RefreshCw size={11} className="spin-icon" />}
                        {printerCheckStatus[dispKey].status === 'ready' && <CheckCircle2 size={11} />}
                        {printerCheckStatus[dispKey].status === 'not_verified' && <AlertTriangle size={11} />}
                        {['offline', 'missing', 'error'].includes(printerCheckStatus[dispKey].status) && <AlertCircle size={11} />}
                        <span>
                          {printerCheckStatus[dispKey].status === 'ready'
                            ? 'Ready'
                            : printerCheckStatus[dispKey].status === 'loading'
                              ? 'Checking...'
                              : printerCheckStatus[dispKey].status === 'not_verified'
                                ? 'Not verified'
                                : printerCheckStatus[dispKey].status.toUpperCase()}
                        </span>
                      </span>
                    ) : (
                      <span style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        fontSize: 11,
                        color: dispenser.settings?.printMode === PRINT_MODES.SERVER_PRINTER ? '#64748b' : '#b45309',
                        background: dispenser.settings?.printMode === PRINT_MODES.SERVER_PRINTER ? '#f1f5f9' : '#fef3c7',
                        padding: '2px 8px',
                        borderRadius: 4
                      }}>
                        {dispenser.settings?.printMode === PRINT_MODES.SERVER_PRINTER ? (
                          <>
                            <Info size={11} />
                            <span>Server spooler</span>
                          </>
                        ) : (
                          <>
                            <AlertTriangle size={11} />
                            <span>Not verified (Remote)</span>
                          </>
                        )}
                      </span>
                    )}
                  </div>
                </div>
                )}

                {/* Bottom Kiosk URL Bar */}
                <div className="disp-kiosk-url-bar">
                  <Globe size={14} />
                  <span className="disp-kiosk-url-label">Kiosk URL (LAN)</span>
                  <a
                    href={cleanLink}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="disp-kiosk-url-link"
                    title={cleanLink}
                  >
                    {cleanLink}
                  </a>
                  <button
                    className={`disp-btn-mini-icon ${copiedStates[`url-${dispKey}`] ? 'copied' : ''}`}
                    onClick={() => handleCopyText(cleanLink, `url-${dispKey}`, 'Kiosk URL copied to clipboard!')}
                    title="Copy Kiosk URL"
                    aria-label="Copy Kiosk URL"
                  >
                    {copiedStates[`url-${dispKey}`] ? <Check size={14} /> : <Copy size={14} />}
                  </button>
                </div>

                {/* Action Buttons Row */}
                <div className="disp-card-actions-row">
                  <button
                    className="disp-btn-action-launch"
                    onClick={() => handleOpenDispenserDevice(dispenser)}
                    title={isFeedbackOnly ? 'Launch dedicated feedback kiosk screen' : 'Launch touch kiosk screen in browser/electron window'}
                  >
                    <ExternalLink size={15} />
                    <span>{isFeedbackOnly ? 'Launch Feedback Kiosk' : 'Launch Kiosk'}</span>
                  </button>

                  <button
                    className="disp-btn-action-outline"
                    onClick={() => handleTestConnection(dispenser)}
                    title="Check server endpoint reachability and route"
                  >
                    <Wifi size={15} />
                    <span>Check Connection</span>
                  </button>

                  {!isFeedbackOnly && (
                    <button
                      className="disp-btn-action-outline"
                      onClick={() => handleCheckPrinterConnection(dispenser)}
                      disabled={checkingPrinterId === (dispenser.dispenserId || dispenser.id)}
                      title="Check printer connection on the actual target device"
                    >
                      <Printer size={15} className={checkingPrinterId === (dispenser.dispenserId || dispenser.id) ? "spin-icon" : ""} />
                      <span>{checkingPrinterId === (dispenser.dispenserId || dispenser.id) ? "Checking..." : "Check Printer"}</span>
                    </button>
                  )}

                  <button
                    className="disp-btn-action-outline"
                    onClick={() => setQrModalDispenser(dispenser)}
                    title="View QR Code for mobile/tablet access"
                  >
                    <QrCode size={15} />
                    <span>QR Code</span>
                  </button>

                  <button
                    className="disp-btn-action-outline"
                    onClick={() => setDispenserToRotate(dispenser)}
                    title="Rotate kiosk security password"
                  >
                    <RefreshCw size={15} />
                    <span>Rotate Credentials</span>
                  </button>

                  <button
                    className="disp-btn-action-outline"
                    onClick={() => handleOpenEditModal(dispenser)}
                    title="Edit dispenser settings & departments"
                  >
                    <Settings2 size={15} />
                    <span>Edit</span>
                  </button>

                  <button
                    className="disp-btn-action-outline danger"
                    onClick={() => setDispenserToDelete(dispenser)}
                    title="Deactivate dispenser kiosk"
                  >
                    <Trash2 size={15} />
                    <span>Delete</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        /* ================= COMPACT TABLE VIEW ================= */
        <div className="disp-table-card">
          <div className="disp-table-responsive">
            <table className="disp-data-table">
              <thead>
                <tr>
                  <th>Dispenser Device</th>
                  <th>Location</th>
                  <th>Assigned Departments</th>
                  <th>Status & Enabled</th>
                  <th>Access (User / Pass)</th>
                  <th>Kiosk LAN URL</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredDispensers.map(dispenser => {
                  const isEnabled = dispenser.enabled !== false;
                  const statusInfo = getDispenserStatus(dispenser);
                  const deptTags = getDepartmentNames(dispenser);
                  const dispKey = dispenser._id || dispenser.id || dispenser.dispenserId;
                  const revealedVal = revealedPasswords[dispKey];
                  const isPassVisible = visiblePasswords[dispKey] && Boolean(revealedVal);
                  const cleanLink = getCleanDispenserLink(dispenser);
                  const isToggling = togglingId === dispKey;
                  const rowMode = String(dispenser.deviceMode || dispenser.device_mode || 'ticket').toLowerCase();
                  const rowFeedbackOnly = rowMode === 'feedback';

                  return (
                    <tr key={dispKey} className={!isEnabled ? 'is-disabled' : ''}>
                      <td>
                        <div className="disp-table-device-cell">
                          <div
                            className="disp-kiosk-icon-box"
                            style={{
                              width: 36,
                              height: 36,
                              minWidth: 36,
                              minHeight: 36,
                              ...(rowFeedbackOnly ? { background: 'linear-gradient(135deg, #0f766e, #14b8a6)', color: '#ffffff' } : {})
                            }}
                          >
                            {rowFeedbackOnly ? <MessageSquareHeart size={18} /> : <Ticket size={18} />}
                          </div>
                          <div>
                            <div style={{ fontWeight: 700, color: '#0F172A', display: 'flex', alignItems: 'center', gap: 6 }}>
                              <span>{dispenser.name || dispenser.dispenserId}</span>
                              {rowFeedbackOnly && (
                                <span style={{ fontSize: 10, fontWeight: 700, padding: '1px 6px', borderRadius: 999, background: '#ccfbf1', color: '#0f766e' }}>
                                  Feedback Only
                                </span>
                              )}
                              {rowMode === 'hybrid' && (
                                <span style={{ fontSize: 10, fontWeight: 700, padding: '1px 6px', borderRadius: 999, background: '#e0f2fe', color: '#0369a1' }}>
                                  Hybrid
                                </span>
                              )}
                            </div>
                            <div style={{ fontSize: 11, color: '#64748B', fontFamily: 'Consolas, monospace' }}>{dispenser.dispenserId}</div>
                          </div>
                        </div>
                      </td>
                      <td>
                        <span style={{ fontSize: 13, color: '#334155' }}>{dispenser.location || 'Main Reception Lobby'}</span>
                      </td>
                      <td>
                        <div className="disp-dept-pills-row">
                          {deptTags.slice(0, 3).map((d, i) => (
                            <span key={d.id || i} className={`disp-dept-tag ${d.isAll ? 'all-depts' : ''}`}>
                              {d.name}
                            </span>
                          ))}
                          {deptTags.length > 3 && (
                            <span className="disp-dept-tag" style={{ background: '#F1F5F9', color: '#64748B' }}>
                              +{deptTags.length - 3}
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span className={`disp-status-pill ${statusInfo.badgeClass}`}>
                            {statusInfo.key === 'unknown' ? (
                              <HelpCircle size={13} className="status-icon-unknown" />
                            ) : (
                              <span className={`status-dot ${statusInfo.key === 'online' ? 'green' : statusInfo.key === 'offline' ? 'red' : 'gray'}`}></span>
                            )}
                            <span>{statusInfo.label}</span>
                          </span>
                          <label className="disp-toggle-switch" style={{ width: 36, height: 20 }}>
                            <input
                              type="checkbox"
                              checked={isEnabled}
                              disabled={isToggling}
                              onChange={() => handleToggleEnable(dispenser)}
                            />
                            <span className="disp-toggle-slider"></span>
                          </label>
                        </div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ fontFamily: 'Consolas, monospace', fontSize: 12, color: '#0F172A' }} title={revealedVal || 'Stored credential'}>
                            {isPassVisible ? revealedVal : '••••••••'}
                          </span>
                          <button
                            className="disp-btn-mini-icon"
                            onClick={() => togglePasswordVisibility(dispenser)}
                            title={isPassVisible ? 'Mask' : 'Show'}
                          >
                            {isPassVisible ? <EyeOff size={13} /> : <Eye size={13} />}
                          </button>
                          <button
                            className={`disp-btn-mini-icon ${copiedStates[`cred-${dispKey}`] ? 'copied' : ''}`}
                            onClick={() => {
                              const text = `Username: ${dispenser.username || 'HITs'}\nPassword: ${revealedVal || ''}\nURL: ${cleanLink}`;
                              handleCopyText(text, `cred-${dispKey}`, 'Credentials copied!');
                            }}
                            title="Copy Credentials"
                          >
                            {copiedStates[`cred-${dispKey}`] ? <Check size={13} /> : <Copy size={13} />}
                          </button>
                        </div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, maxWidth: 220 }}>
                          <span style={{ fontFamily: 'Consolas, monospace', fontSize: 12, color: '#0284C7', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {cleanLink}
                          </span>
                          <button
                            className={`disp-btn-mini-icon ${copiedStates[`url-${dispKey}`] ? 'copied' : ''}`}
                            onClick={() => handleCopyText(cleanLink, `url-${dispKey}`, 'URL copied!')}
                            title="Copy URL"
                          >
                            {copiedStates[`url-${dispKey}`] ? <Check size={13} /> : <Copy size={13} />}
                          </button>
                        </div>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <div className="disp-table-actions-cell">
                          <button
                            className="disp-btn-action-outline"
                            style={{ height: 34, minHeight: 34, padding: '0 10px' }}
                            onClick={() => handleOpenDispenserDevice(dispenser)}
                            title="Launch Kiosk"
                          >
                            <ExternalLink size={14} />
                          </button>
                          <button
                            className="disp-btn-action-outline"
                            style={{ height: 34, minHeight: 34, padding: '0 10px' }}
                            onClick={() => handleTestConnection(dispenser)}
                            title="Check Connection"
                          >
                            <Wifi size={14} />
                          </button>
                          {!rowFeedbackOnly && (
                            <button
                              className="disp-btn-action-outline"
                              style={{ height: 34, minHeight: 34, padding: '0 10px' }}
                              onClick={() => handleCheckPrinterConnection(dispenser)}
                              disabled={checkingPrinterId === (dispenser.dispenserId || dispenser.id)}
                              title="Check Printer Connection on target device"
                            >
                              <Printer size={14} className={checkingPrinterId === (dispenser.dispenserId || dispenser.id) ? "spin-icon" : ""} />
                            </button>
                          )}
                          <button
                            className="disp-btn-action-outline"
                            style={{ height: 34, minHeight: 34, padding: '0 10px' }}
                            onClick={() => setQrModalDispenser(dispenser)}
                            title="QR Code"
                          >
                            <QrCode size={14} />
                          </button>
                          <button
                            className="disp-btn-action-outline"
                            style={{ height: 34, minHeight: 34, padding: '0 10px' }}
                            onClick={() => handleOpenEditModal(dispenser)}
                            title="Edit"
                          >
                            <Settings2 size={14} />
                          </button>
                          <button
                            className="disp-btn-action-outline danger"
                            style={{ height: 34, minHeight: 34, padding: '0 10px' }}
                            onClick={() => setDispenserToDelete(dispenser)}
                            title="Deactivate"
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ================= MODAL 1: REGISTER / EDIT DISPENSER ================= */}
      {showModal && (() => {
        const normalizedDeviceMode = String(formData.deviceMode || 'ticket').toLowerCase();
        const isFeedbackMode = normalizedDeviceMode === 'feedback';
        const isHybridMode = normalizedDeviceMode === 'hybrid';
        return (
        <div className="disp-modal-backdrop" onClick={() => setShowModal(false)}>
          <div className="disp-modal-card" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
            {/* Header */}
            <div className="disp-modal-header">
              <div className="disp-modal-title-wrap">
                <div
                  className="disp-modal-badge blue"
                  style={isFeedbackMode ? { background: 'linear-gradient(135deg, #0f766e, #14b8a6)', color: '#ffffff' } : undefined}
                >
                  {isFeedbackMode ? <MessageSquareHeart size={20} /> : <Ticket size={20} />}
                </div>
                <div className="disp-modal-text-stack">
                  <h3 className="disp-modal-heading">
                    {editingDispenser
                      ? (isFeedbackMode ? `Configure Feedback Kiosk (${editingDispenser.dispenserId})` : `Configure Dispenser (${editingDispenser.dispenserId})`)
                      : (isFeedbackMode ? 'Register Dedicated Feedback Kiosk' : 'Register New Ticket Dispenser')}
                  </h3>
                  <span className="disp-modal-subheading">
                    {isFeedbackMode
                      ? 'Configure a feedback-only touchscreen survey kiosk with zero ticket or printer controls.'
                      : 'Set up hardware identity, authentication credentials & department routing.'}
                  </span>
                </div>
              </div>
              <button
                type="button"
                className="disp-modal-close-btn"
                onClick={() => setShowModal(false)}
                aria-label="Close dialog"
              >
                <X size={18} />
              </button>
            </div>

            {/* Tabs */}
            <div className="disp-modal-tabs-bar">
              <button
                type="button"
                className={`disp-tab-item ${modalTab === 'general' ? 'active' : ''}`}
                onClick={() => setModalTab('general')}
              >
                <Monitor size={14} />
                <span>{isFeedbackMode ? 'General & Scope' : 'General & Routing'}</span>
              </button>
              <button
                type="button"
                className={`disp-tab-item ${modalTab === 'security' ? 'active' : ''}`}
                onClick={() => setModalTab('security')}
              >
                <KeyRound size={14} />
                <span>Security & Auth</span>
              </button>
              <button
                type="button"
                className={`disp-tab-item ${modalTab === 'kiosk' ? 'active' : ''}`}
                onClick={() => setModalTab('kiosk')}
              >
                {isFeedbackMode ? <MessageSquareHeart size={14} /> : <Printer size={14} />}
                <span>{isFeedbackMode ? 'Feedback Kiosk' : 'Screen & Printing'}</span>
              </button>
              {isHybridMode && (
                <button
                  type="button"
                  className={`disp-tab-item ${modalTab === 'feedback' ? 'active' : ''}`}
                  onClick={() => setModalTab('feedback')}
                >
                  <MessageSquareHeart size={14} />
                  <span>Feedback Kiosk</span>
                </button>
              )}
            </div>

            <form onSubmit={handleSaveDispenser}>
              <div className="disp-modal-body">
                {/* TAB 1: GENERAL & ROUTING */}
                {modalTab === 'general' && (
                  <div>
                    <div className="disp-form-grid-2">
                      <div className="disp-field-group">
                        <label className="disp-field-label required">
                          <span>Dispenser Hardware ID</span>
                        </label>
                        <div className="disp-input-with-action">
                          <input
                            type="text"
                            className={`disp-input-control mono ${fieldErrors.dispenserId ? 'disp-input-error' : ''}`}
                            value={formData.dispenserId}
                            onChange={(e) => {
                              setFieldErrors((prev) => {
                                const next = { ...prev };
                                delete next.dispenserId;
                                return next;
                              });
                              setFormData({
                                ...formData,
                                dispenserId: e.target.value.toUpperCase(),
                                idSource: editingDispenser ? 'manual' : 'manual'
                              });
                            }}
                            placeholder="e.g. DISP-01"
                            required
                            aria-invalid={Boolean(fieldErrors.dispenserId)}
                            aria-describedby={fieldErrors.dispenserId ? 'dispenser-id-error' : undefined}
                          />
                          {!editingDispenser && (
                            <button
                              type="button"
                              className="disp-btn-inline-action"
                              onClick={handleAutoGenerateId}
                              title="Suggest next available ID (confirmed at save)"
                              disabled={isSaving}
                            >
                              <Sparkles size={13} />
                              <span>Auto</span>
                            </button>
                          )}
                        </div>
                        {fieldErrors.dispenserId && (
                          <div id="dispenser-id-error" className="disp-field-error" role="alert">
                            {fieldErrors.dispenserId}
                          </div>
                        )}
                      </div>

                      <div className="disp-field-group">
                        <label className="disp-field-label required">
                          <span>Display Name</span>
                        </label>
                        <input
                          type="text"
                          className="disp-input-control"
                          value={formData.name}
                          onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                          placeholder="e.g. Main Lobby Kiosk"
                          required
                        />
                      </div>
                    </div>

                    <div className="disp-field-group">
                      <label className="disp-field-label">
                        <span>Physical Placement / Location</span>
                      </label>
                      <input
                        type="text"
                        className="disp-input-control"
                        value={formData.location}
                        onChange={(e) => setFormData({ ...formData, location: e.target.value })}
                        placeholder="e.g. Ground Floor Reception / Emergency Entrance"
                      />
                    </div>

                    <div className="disp-field-group">
                      <label className="disp-field-label">
                        <span>Kiosk Mode</span>
                      </label>
                      <select
                        className="disp-input-control"
                        value={formData.deviceMode || 'ticket'}
                        onChange={(e) => {
                          const nextMode = e.target.value;
                          setFormData((prev) => {
                            const updated = { ...prev, deviceMode: nextMode };
                            if (nextMode === 'feedback') {
                              updated.settings = { ...prev.settings, printEnabled: false, autoPrint: false };
                              if (!editingDispenser && prev.name.startsWith('Ticket Dispenser')) {
                                updated.name = prev.name.replace('Ticket Dispenser', 'Feedback Kiosk');
                              }
                            } else if (!editingDispenser && prev.name.startsWith('Feedback Kiosk')) {
                              updated.name = prev.name.replace('Feedback Kiosk', 'Ticket Dispenser');
                            }
                            return updated;
                          });
                        }}
                      >
                        <option value="ticket">Ticket Dispenser (Queue Issuance)</option>
                        <option value="feedback">Dedicated Feedback Kiosk (Feedback Only — No Tickets/Printer)</option>
                        <option value="hybrid">Hybrid (Ticket + Feedback Kiosk)</option>
                      </select>
                    </div>

                    {/* Department Routing Matrix */}
                    <div className="disp-field-group">
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <label className="disp-field-label">
                          <span>Assigned Departments ({formData.departments.length}/{departments.length})</span>
                        </label>
                        <button
                          type="button"
                          className="disp-btn-inline-action"
                          style={{ height: 28, minHeight: 28, padding: '0 8px', fontSize: 11 }}
                          onClick={handleSelectAllDepartments}
                        >
                          {formData.departments.length === departments.length ? 'Deselect All' : 'Select All'}
                        </button>
                      </div>

                      {departments.length > 6 && (
                        <input
                          type="text"
                          className="disp-input-control"
                          style={{ height: 34, minHeight: 34, marginTop: 4, fontSize: 12 }}
                          placeholder="Filter departments..."
                          value={formDeptSearch}
                          onChange={(e) => setFormDeptSearch(e.target.value)}
                        />
                      )}

                      <div className="disp-dept-matrix-grid">
                        {departments
                          .filter(dept => !formDeptSearch || dept.name.toLowerCase().includes(formDeptSearch.toLowerCase()) || (dept.prefix && dept.prefix.toLowerCase().includes(formDeptSearch.toLowerCase())))
                          .map(dept => {
                            const isChecked = formData.departments.includes(dept._id || dept.id);
                            return (
                              <label
                                key={dept._id || dept.id}
                                className={`disp-dept-card-choice ${isChecked ? 'selected' : ''}`}
                              >
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  onChange={() => handleDepartmentToggle(dept._id || dept.id)}
                                  style={{ display: 'none' }}
                                />
                                <span className="disp-dept-choice-prefix">{dept.prefix || '•'}</span>
                                <span className="disp-dept-choice-name" title={dept.name}>{dept.name}</span>
                                {isChecked && <Check size={14} style={{ color: '#0284C7' }} />}
                              </label>
                            );
                          })}
                      </div>

                      {!isFeedbackMode && formData.departments.length > 1 && (
                        <div style={{ marginTop: 14, borderTop: '1px solid #E2E8F0', paddingTop: 10 }}>
                          <label className="disp-field-label">
                            <span>Kiosk Button Display Order ({formData.departments.length} selected)</span>
                          </label>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 150, overflowY: 'auto', marginTop: 4 }}>
                            {formData.departments.map((deptId, idx) => {
                              const d = departments.find(dep => (dep._id || dep.id) === deptId);
                              if (!d) return null;
                              return (
                                <div key={deptId} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '5px 10px', background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 6 }}>
                                  <span style={{ fontSize: 12, fontWeight: 500, color: '#334155' }}>
                                    <strong style={{ color: '#0284C7', marginRight: 8 }}>#{idx + 1}</strong>
                                    {d.name} ({d.prefix || '•'})
                                  </span>
                                  <div style={{ display: 'flex', gap: 4 }}>
                                    <button
                                      type="button"
                                      disabled={idx === 0}
                                      onClick={() => handleMoveDeptOrder(idx, idx - 1)}
                                      className="disp-btn-inline-action"
                                      style={{ height: 24, minHeight: 24, padding: '0 6px', fontSize: 10, cursor: idx === 0 ? 'not-allowed' : 'pointer' }}
                                    >
                                      ▲ Up
                                    </button>
                                    <button
                                      type="button"
                                      disabled={idx === formData.departments.length - 1}
                                      onClick={() => handleMoveDeptOrder(idx, idx + 1)}
                                      className="disp-btn-inline-action"
                                      style={{ height: 24, minHeight: 24, padding: '0 6px', fontSize: 10, cursor: idx === formData.departments.length - 1 ? 'not-allowed' : 'pointer' }}
                                    >
                                      ▼ Down
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* TAB 2: SECURITY & AUTH */}
                {modalTab === 'security' && (
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 12, background: isFeedbackMode ? '#F0FDFA' : '#EFF6FF', border: isFeedbackMode ? '1px solid #99F6E4' : '1px solid #DBEAFE', borderRadius: 8, marginBottom: 14 }}>
                      <ShieldCheck size={18} style={{ color: isFeedbackMode ? '#0F766E' : '#0284C7', flexShrink: 0 }} />
                      <span style={{ fontSize: 12, color: isFeedbackMode ? '#115E59' : '#1E40AF', lineHeight: 1.4 }}>
                        {isFeedbackMode
                          ? 'These credentials authenticate this dedicated feedback kiosk so visitors can submit surveys securely without accessing queue or ticket controls.'
                          : 'These credentials allow kiosk touchscreens and tablets to authenticate securely and sync queue tickets.'}
                      </span>
                    </div>

                    <div className="disp-field-group">
                      <label className="disp-field-label">
                        <span>Dispenser Username</span>
                      </label>
                      <input
                        type="text"
                        className="disp-input-control mono"
                        value={formData.username}
                        onChange={(e) => setFormData({ ...formData, username: e.target.value })}
                        placeholder="e.g. dispenser_hits02"
                      />
                    </div>

                    <div className="disp-field-group">
                      <label className="disp-field-label">
                        <span>Dispenser Password</span>
                      </label>
                      <div className="disp-input-with-action">
                        <input
                          type={showModalPassword ? 'text' : 'password'}
                          className="disp-input-control mono"
                          value={formData.password}
                          onChange={(e) => setFormData({ ...formData, password: e.target.value, passwordChanged: true })}
                          placeholder={editingDispenser ? 'Leave blank to keep the current password' : 'e.g. Disp#Secret99'}
                        />
                        <button
                          type="button"
                          className="disp-btn-inline-action"
                          onClick={() => setShowModalPassword(prev => !prev)}
                          title={showModalPassword ? 'Mask password' : 'Show password'}
                          aria-label={showModalPassword ? 'Mask password' : 'Show password'}
                        >
                          {showModalPassword ? <EyeOff size={13} /> : <Eye size={13} />}
                          <span>{showModalPassword ? 'Hide' : 'Show'}</span>
                        </button>
                        <button
                          type="button"
                          className="disp-btn-inline-action"
                          onClick={handleRandomizePassword}
                          title="Generate fresh secure password"
                        >
                          <KeyRound size={13} />
                          <span>Generate</span>
                        </button>
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: 14, background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 8, marginTop: 14 }}>
                      <div>
                        <span style={{ fontSize: 13, fontWeight: 600, color: '#0F172A' }}>{isFeedbackMode ? 'Feedback Kiosk Enabled' : 'Dispenser Enabled'}</span>
                        <p style={{ margin: '2px 0 0 0', fontSize: 12, color: '#64748B' }}>
                          {isFeedbackMode
                            ? 'Allow this kiosk to collect visitor feedback when connected.'
                            : 'Allow this kiosk to issue tickets when connected.'}
                        </p>
                      </div>
                      <label className="disp-toggle-switch">
                        <input
                          type="checkbox"
                          checked={formData.enabled}
                          onChange={(e) => setFormData({ ...formData, enabled: e.target.checked })}
                        />
                        <span className="disp-toggle-slider"></span>
                      </label>
                    </div>
                  </div>
                )}

                {/* TAB 3/4: FEEDBACK KIOSK SETTINGS (Feedback Mode or Hybrid Mode Feedback Tab) */}
                {((modalTab === 'kiosk' && isFeedbackMode) || (modalTab === 'feedback' && isHybridMode)) && (
                  <div>
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: 12, background: '#F0FDFA', border: '1px solid #99F6E4', borderRadius: 8, marginBottom: 16 }}>
                      <MessageSquareHeart size={18} style={{ color: '#0F766E', flexShrink: 0, marginTop: 2 }} />
                      <div style={{ fontSize: 12, color: '#115E59', lineHeight: 1.45 }}>
                        {isHybridMode ? (
                          <><strong>Hybrid Kiosk Feedback Configuration</strong> — Configure the bilingual questionnaire and kiosk behavior shown when visitors tap &ldquo;Give Feedback&rdquo; on this ticket dispenser.</>
                        ) : (
                          <><strong>Feedback-Only Kiosk Mode</strong> — Ticket generation, receipt printing, printer routing, and queue counter controls are completely disabled on this device.</>
                        )}
                      </div>
                    </div>

                    <div className="disp-field-group">
                      <label className="disp-field-label">
                        <span>Assigned Questionnaire</span>
                      </label>
                      <select
                        className="disp-input-control"
                        value={formData.feedbackSettings?.questionnaireId || ''}
                        onChange={(e) => setFormData({
                          ...formData,
                          feedbackSettings: {
                            ...(formData.feedbackSettings || {}),
                            questionnaireId: e.target.value
                          }
                        })}
                      >
                        <option value="">Auto-resolve (Branch Default / Selected Department)</option>
                        {questionnaires
                          .filter((q) => q.publishedVersionNumber)
                          .map((q) => (
                            <option key={q.id} value={q.id}>
                              {q.title?.en || q.code} (v{q.publishedVersionNumber}{q.scope === 'global' ? ' · Head Office' : ''})
                            </option>
                          ))}
                      </select>
                      <div style={{ fontSize: 11, color: '#64748B', marginTop: 4 }}>
                        Only published questionnaires appear here. Create or publish forms under Settings → Feedback → Questionnaires.
                      </div>
                    </div>

                    <div className="disp-form-grid-2">
                      <div className="disp-field-group">
                        <label className="disp-field-label">
                          <span>Default Kiosk Language</span>
                        </label>
                        <select
                          className="disp-input-control"
                          value={formData.feedbackSettings?.defaultLanguage || 'en'}
                          onChange={(e) => setFormData({
                            ...formData,
                            feedbackSettings: {
                              ...(formData.feedbackSettings || {}),
                              defaultLanguage: e.target.value
                            }
                          })}
                        >
                          <option value="en">English (LTR)</option>
                          <option value="ur">Urdu / اردو (RTL)</option>
                        </select>
                      </div>

                      <div className="disp-field-group">
                        <label className="disp-field-label">
                          <span>Thank-You Auto-Reset (seconds)</span>
                        </label>
                        <input
                          type="number"
                          min={3}
                          max={30}
                          className="disp-input-control"
                          value={formData.feedbackSettings?.autoResetSeconds ?? 6}
                          onChange={(e) => setFormData({
                            ...formData,
                            feedbackSettings: {
                              ...(formData.feedbackSettings || {}),
                              autoResetSeconds: Number(e.target.value)
                            }
                          })}
                        />
                      </div>
                    </div>

                    <div className="disp-field-group">
                      <label className="disp-field-label">
                        <span>Inactivity Return to Welcome Screen (seconds)</span>
                      </label>
                      <input
                        type="number"
                        min={15}
                        max={180}
                        className="disp-input-control"
                        value={formData.feedbackSettings?.inactivityTimeoutSeconds ?? 45}
                        onChange={(e) => setFormData({
                          ...formData,
                          feedbackSettings: {
                            ...(formData.feedbackSettings || {}),
                            inactivityTimeoutSeconds: Number(e.target.value)
                          }
                        })}
                      />
                    </div>

                    <label style={{ display: 'flex', alignItems: 'center', gap: 10, padding: 12, background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 8, cursor: 'pointer', marginTop: 10 }}>
                      <input
                        type="checkbox"
                        checked={formData.feedbackSettings?.allowTicketLink !== false}
                        onChange={(e) => setFormData({
                          ...formData,
                          feedbackSettings: {
                            ...(formData.feedbackSettings || {}),
                            allowTicketLink: e.target.checked
                          }
                        })}
                      />
                      <div>
                        <div style={{ fontSize: 13, fontWeight: 600, color: '#0F172A' }}>Allow Optional Ticket-Linked Feedback</div>
                        <div style={{ fontSize: 11, color: '#64748B' }}>Let visitors optionally enter or scan their existing ticket number to associate feedback (never generates or prints tickets).</div>
                      </div>
                    </label>
                  </div>
                )}

                {modalTab === 'kiosk' && !isFeedbackMode && (
                  <div>
                    <div className="disp-field-group">
                      <label className="disp-field-label">
                        <span>Kiosk Welcome Header</span>
                      </label>
                      <input
                        type="text"
                        className="disp-input-control"
                        value={formData.settings.welcomeMessage}
                        onChange={(e) => setFormData({
                          ...formData,
                          settings: { ...formData.settings, welcomeMessage: e.target.value }
                        })}
                        placeholder="e.g. Ticket Dispenser"
                      />
                    </div>

                    <div className="disp-field-group">
                      <label className="disp-field-label">
                        <span>Kiosk Subtitle / Instructions</span>
                      </label>
                      <input
                        type="text"
                        className="disp-input-control"
                        value={formData.settings.welcomeSubtitle}
                        onChange={(e) => setFormData({
                          ...formData,
                          settings: { ...formData.settings, welcomeSubtitle: e.target.value }
                        })}
                        placeholder="e.g. Issue new ticket to visitors"
                      />
                    </div>

                    <div className="disp-field-group">
                      <label className="disp-field-label">
                        <span>Visitor Guidance Text</span>
                      </label>
                      <textarea
                        className="disp-textarea-control"
                        rows={3}
                        value={formData.settings.instructions}
                        onChange={(e) => setFormData({
                          ...formData,
                          settings: { ...formData.settings, instructions: e.target.value }
                        })}
                        placeholder="e.g. Select your department to get your queue ticket. Please wait for your turn."
                      />
                    </div>

                    <div className="disp-form-grid-2" style={{ marginTop: 10 }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 12, background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 8, cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={formData.settings.printEnabled}
                          onChange={(e) => setFormData({
                            ...formData,
                            settings: { ...formData.settings, printEnabled: e.target.checked }
                          })}
                        />
                        <div>
                          <div style={{ fontSize: 13, fontWeight: 600, color: '#0F172A' }}>Thermal Printer</div>
                          <div style={{ fontSize: 11, color: '#64748B' }}>Send print job to receipt printer</div>
                        </div>
                      </label>

                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 12, background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 8, cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={formData.settings.autoPrint}
                          onChange={(e) => setFormData({
                            ...formData,
                            settings: { ...formData.settings, autoPrint: e.target.checked }
                          })}
                        />
                        <div>
                          <div style={{ fontSize: 13, fontWeight: 600, color: '#0F172A' }}>Instant Auto-Print</div>
                          <div style={{ fontSize: 11, color: '#64748B' }}>Print token automatically on select</div>
                        </div>
                      </label>
                    </div>

                    {formData.settings.printEnabled && (
                      <div style={{ marginTop: 14, padding: 14, background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <Printer size={16} style={{ color: '#0284C7' }} />
                            <span style={{ fontSize: 13, fontWeight: 700, color: '#0F172A' }}>Receipt Printer Routing</span>
                          </div>
                          <button
                            type="button"
                            className="disp-btn-inline-action"
                            style={{ height: 30, minHeight: 30, padding: '0 8px', fontSize: 11 }}
                            onClick={() => fetchPrinters(formData.settings.printMode)}
                            disabled={isLoadingPrinters}
                          >
                            <RefreshCw size={12} className={isLoadingPrinters ? 'spin-icon' : ''} />
                            <span>{isLoadingPrinters ? 'Detecting...' : 'Refresh Devices'}</span>
                          </button>
                        </div>

                        <div className="disp-field-group">
                          <label className="disp-field-label"><span>Print Mode (explicit — no silent fallback)</span></label>
                          <select
                            className="disp-input-control"
                            value={formData.settings.printMode || PRINT_MODES.SERVER_PRINTER}
                            onChange={(e) => {
                              const mode = e.target.value;
                              setFormData({
                                ...formData,
                                settings: {
                                  ...formData.settings,
                                  printMode: mode,
                                  useLocalPrinter: mode === PRINT_MODES.ELECTRON_LOCAL,
                                  printerName: '',
                                  printerConfirmed: false
                                }
                              });
                              setReceiptPreviewHtml(null);
                              fetchPrinters(mode);
                            }}
                          >
                            <option value={PRINT_MODES.SERVER_PRINTER}>Server printer (print on QMS host)</option>
                            <option value={PRINT_MODES.ELECTRON_LOCAL}>Electron local (Windows kiosk PC)</option>
                            <option value={PRINT_MODES.BROWSER_BRIDGE}>Browser bridge — QZ Tray</option>
                          </select>
                          <div style={{ fontSize: 11, color: '#64748B', marginTop: 4 }}>
                            {formData.settings.printMode === PRINT_MODES.ELECTRON_LOCAL && 'Uses printers installed on the Electron kiosk. Never redirects to the server.'}
                            {formData.settings.printMode === PRINT_MODES.BROWSER_BRIDGE && 'Requires QZ Tray on the browser kiosk. Never redirects to the server. See docs/PRINTING_SETUP.md.'}
                            {formData.settings.printMode === PRINT_MODES.SERVER_PRINTER && 'Jobs print on Windows printers attached to the QMS server host only.'}
                          </div>
                        </div>

                        {(printerSelectionStatus === 'local_unavailable' || printerSelectionStatus === 'bridge_unavailable') && (
                          <div style={{ marginBottom: 10, padding: 8, borderRadius: 6, background: '#FEF3C7', border: '1px solid #FCD34D', fontSize: 12, color: '#92400E' }}>
                            {printerSelectionStatus === 'local_unavailable'
                              ? 'Electron local printers unavailable on this admin session. Configure printer name on the kiosk PC, or open admin inside the Electron app on that device.'
                              : 'QZ Tray not detected in this browser. Install QZ Tray on the kiosk and open this admin page from that device to verify.'}
                          </div>
                        )}

                        <div className="disp-field-group">
                          <label className="disp-field-label">
                            <span>
                              {formData.settings.printMode === PRINT_MODES.SERVER_PRINTER
                                ? 'Target Server Printer'
                                : formData.settings.printMode === PRINT_MODES.ELECTRON_LOCAL
                                  ? 'Target Local (Kiosk) Printer'
                                  : 'Target Bridge Printer Name'}
                            </span>
                          </label>
                          {formData.settings.printMode === PRINT_MODES.SERVER_PRINTER ? (
                            <select
                              className="disp-input-control"
                              value={formData.settings.printerName || ''}
                              onChange={(e) => setFormData({
                                ...formData,
                                settings: { ...formData.settings, printerName: e.target.value, printerConfirmed: false }
                              })}
                            >
                              <option value="">-- Select physical printer (required if multiple) --</option>
                              {eligiblePrinters.map(p => (
                                <option key={p.name} value={p.name}>
                                  {p.name} {p.isDefault ? '★ (Default)' : ''}
                                  {p.receiptCapability === 'UNKNOWN' ? ' — capability unknown' : ''}
                                  {p.isOffline ? ' — OFFLINE' : ''}
                                </option>
                              ))}
                              {availablePrinters.filter(p => p.isVirtualOrPrompt).map(p => (
                                <option key={`v-${p.name}`} value={p.name} disabled>
                                  {p.name} (virtual — excluded)
                                </option>
                              ))}
                            </select>
                          ) : (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                              <div style={{ display: 'flex', gap: 8 }}>
                                <input
                                  className="disp-input-control"
                                  type="text"
                                  placeholder={formData.settings.printMode === PRINT_MODES.ELECTRON_LOCAL ? "Exact Windows printer name on kiosk PC (e.g. Xprinter XP-80)" : "Exact Windows printer name for QZ Tray"}
                                  value={formData.settings.printerName || ''}
                                  onChange={(e) => setFormData({
                                    ...formData,
                                    settings: { ...formData.settings, printerName: e.target.value, printerConfirmed: false }
                                  })}
                                />
                                {editingDispenser && (
                                  <button
                                    type="button"
                                    className="disp-btn-inline-action"
                                    style={{ whiteSpace: 'nowrap' }}
                                    onClick={() => handleCheckPrinterConnection(editingDispenser)}
                                    disabled={checkingPrinterId === (editingDispenser.dispenserId || editingDispenser.id)}
                                    title="Query actual target kiosk device for installed printers"
                                  >
                                    <Printer size={13} className={checkingPrinterId === (editingDispenser.dispenserId || editingDispenser.id) ? 'spin-icon' : ''} />
                                    <span>{checkingPrinterId === (editingDispenser.dispenserId || editingDispenser.id) ? 'Querying...' : 'Query Kiosk'}</span>
                                  </button>
                                )}
                              </div>
                              {modalKioskPrinters.length > 0 && (
                                <div style={{ fontSize: 12, color: '#0369a1', display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                  <span>Discovered on kiosk:</span>
                                  {modalKioskPrinters.map(name => (
                                    <button
                                      key={name}
                                      type="button"
                                      style={{ padding: '2px 8px', borderRadius: 4, background: '#e0f2fe', border: '1px solid #bae6fd', fontSize: 11, cursor: 'pointer' }}
                                      onClick={() => setFormData({
                                        ...formData,
                                        settings: { ...formData.settings, printerName: name, printerConfirmed: true }
                                      })}
                                    >
                                      {name}
                                    </button>
                                  ))}
                                </div>
                              )}
                              <div style={{ fontSize: 11, color: '#64748B' }}>
                                {formData.settings.printMode === PRINT_MODES.ELECTRON_LOCAL
                                  ? 'Printers must be installed on the kiosk PC. Never substitutes the admin PC printer list.'
                                  : 'QZ Tray must discover this printer on the kiosk PC.'}
                              </div>
                            </div>
                          )}
                        </div>

                        {(formData.settings.printerName || '').trim() ? (
                          <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 12, fontSize: 12, color: '#334155', cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={Boolean(formData.settings.printerConfirmed)}
                              onChange={async (e) => {
                                const confirmed = e.target.checked;
                                setFormData({
                                  ...formData,
                                  settings: { ...formData.settings, printerConfirmed: confirmed }
                                });
                                if (formData.settings.printMode === PRINT_MODES.SERVER_PRINTER && formData.settings.printerName) {
                                  try {
                                    await dispenserService.confirmPrinter(formData.settings.printerName, confirmed);
                                  } catch (_) {}
                                }
                              }}
                            />
                            <span>
                              Administrator confirms this device is a receipt/thermal printer suitable for tickets
                              (capability is otherwise unknown — do not assume every physical printer is thermal).
                            </span>
                          </label>
                        ) : null}

                        <div className="disp-field-group">
                          <label className="disp-field-label"><span>Paper Width</span></label>
                          <div style={{ display: 'flex', gap: 10 }}>
                            <label style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 8, padding: 8, border: '1px solid var(--border-color)', borderRadius: 6, background: 'var(--bg-card)', cursor: 'pointer' }}>
                              <input
                                type="radio"
                                name="paperWidth"
                                value="80mm"
                                checked={formData.settings.paperWidth !== '58mm'}
                                onChange={() => setFormData({
                                  ...formData,
                                  settings: { ...formData.settings, paperWidth: '80mm' }
                                })}
                              />
                              <span style={{ fontSize: 12, fontWeight: 600 }}>80mm</span>
                            </label>
                            <label style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 8, padding: 8, border: '1px solid var(--border-color)', borderRadius: 6, background: 'var(--bg-card)', cursor: 'pointer' }}>
                              <input
                                type="radio"
                                name="paperWidth"
                                value="58mm"
                                checked={formData.settings.paperWidth === '58mm'}
                                onChange={() => setFormData({
                                  ...formData,
                                  settings: { ...formData.settings, paperWidth: '58mm' }
                                })}
                              />
                              <span style={{ fontSize: 12, fontWeight: 600 }}>58mm</span>
                            </label>
                          </div>
                        </div>

                        <div className="disp-field-group">
                          <label className="disp-field-label"><span>Receipt Template (independent of screen themes)</span></label>
                          <select
                            className="disp-input-control"
                            value={formData.settings.receiptTemplate || RECEIPT_TEMPLATES.STANDARD}
                            onChange={(e) => {
                              setFormData({
                                ...formData,
                                settings: { ...formData.settings, receiptTemplate: e.target.value }
                              });
                              setReceiptPreviewHtml(null);
                            }}
                          >
                            <option value={RECEIPT_TEMPLATES.COMPACT}>Compact</option>
                            <option value={RECEIPT_TEMPLATES.STANDARD}>Standard</option>
                            <option value={RECEIPT_TEMPLATES.LARGE_NUMBER}>Large Number</option>
                          </select>
                        </div>

                        {receiptPreviewHtml && (
                          <div style={{ marginTop: 10, marginBottom: 4, border: '1px solid #CBD5E1', borderRadius: 8, background: '#fff', overflow: 'hidden' }}>
                            <div style={{ padding: '6px 10px', background: '#F1F5F9', fontSize: 11, fontWeight: 600, color: '#475569' }}>
                              Receipt preview ({formData.settings.receiptTemplate} · {formData.settings.paperWidth}) — HTML only · no printer required
                            </div>
                            <iframe
                              title="Receipt preview"
                              sandbox=""
                              srcDoc={receiptPreviewHtml}
                              style={{
                                width: '100%',
                                height: 280,
                                border: 'none',
                                background: '#fff'
                              }}
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Print actions pinned above footer — ONLY for Ticket / Hybrid mode, NEVER Feedback Mode */}
              {modalTab === 'kiosk' && !isFeedbackMode && formData.settings.printEnabled && (
                <div className="disp-modal-print-bar" role="region" aria-label="Receipt preview and test print">
                  {!(formData.settings.printerName || '').trim() && (
                    <div className="disp-modal-print-bar-status" role="status">
                      <strong>Printer not configured</strong>
                      <span>
                        Select a target printer in the list above (or type the exact name for QZ Tray), then optionally confirm it is a receipt/thermal device. Preview Receipt works without a printer. Send Test Print stays disabled until a printer is selected. Save the dispenser when finished.
                      </span>
                    </div>
                  )}
                  <div className="disp-modal-print-bar-actions">
                    <span className="disp-print-hint">Preview works without hardware · Test print needs a selected printer</span>
                    <div className="disp-print-buttons">
                      <button
                        type="button"
                        className="disp-btn-inline-action"
                        onClick={handleReceiptPreview}
                        disabled={isLoadingPreview}
                        title="HTML preview only — does not require a configured printer or hardware"
                      >
                        <Eye size={13} />
                        <span>{isLoadingPreview ? 'Loading...' : 'Preview Receipt'}</span>
                      </button>
                      <button
                        type="button"
                        className="disp-btn-inline-action"
                        onClick={handleTestPrint}
                        disabled={isTestingPrint || !(formData.settings.printerName || '').trim()}
                        title={
                          !(formData.settings.printerName || '').trim()
                            ? 'Printer not configured — select a target printer first'
                            : 'Send diagnostic test print to the selected printer'
                        }
                      >
                        <Printer size={13} className={isTestingPrint ? 'spin-icon' : ''} />
                        <span>{isTestingPrint ? 'Printing...' : 'Send Test Print'}</span>
                      </button>
                      <button
                        type="button"
                        className="disp-btn-inline-action"
                        onClick={() => handleCheckPrinterConnection(editingDispenser || formData)}
                        disabled={checkingPrinterId === (editingDispenser?.dispenserId || formData.dispenserId)}
                        title="Query actual target device to verify printer connection"
                      >
                        <RefreshCw size={13} className={checkingPrinterId === (editingDispenser?.dispenserId || formData.dispenserId) ? 'spin-icon' : ''} />
                        <span>{checkingPrinterId === (editingDispenser?.dispenserId || formData.dispenserId) ? 'Checking...' : 'Check Connection'}</span>
                      </button>
                    </div>
                  </div>
                  {testPrintFeedback && (
                    <div className={`disp-modal-print-bar-feedback ${testPrintFeedback.type === 'success' ? 'ok' : 'err'}`}>
                      {testPrintFeedback.message}
                      {testPrintFeedback.details && (
                        <div style={{ marginTop: 4, opacity: 0.9 }}>{testPrintFeedback.details}</div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Footer */}
              <div className="disp-modal-footer">
                <button
                  type="button"
                  className="disp-btn-modal-cancel"
                  onClick={() => setShowModal(false)}
                  disabled={isSaving}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="disp-btn-modal-confirm"
                  disabled={isSaving}
                >
                  {isSaving ? (
                    <>
                      <RefreshCw size={15} className="spin-icon" />
                      <span>Saving...</span>
                    </>
                  ) : (
                    <>
                      <Check size={16} />
                      <span>
                        {editingDispenser
                          ? 'Save Changes'
                          : (isFeedbackMode ? 'Register Feedback Kiosk' : 'Register Dispenser')}
                      </span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
        );
      })()}

      {/* ================= MODAL 2: QR CODE LAUNCHER ================= */}
      {qrModalDispenser && (
        <div className="disp-modal-backdrop" onClick={() => setQrModalDispenser(null)}>
          <div className="disp-modal-card narrow" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
            <div className="disp-modal-header">
              <div className="disp-modal-title-wrap">
                <div className="disp-modal-badge blue">
                  <QrCode size={20} />
                </div>
                <div className="disp-modal-text-stack">
                  <h3 className="disp-modal-heading">Kiosk Mobile QR Launcher</h3>
                  <span className="disp-modal-subheading">{qrModalDispenser.name} ({qrModalDispenser.dispenserId})</span>
                </div>
              </div>
              <button
                type="button"
                className="disp-modal-close-btn"
                onClick={() => setQrModalDispenser(null)}
                aria-label="Close dialog"
              >
                <X size={18} />
              </button>
            </div>

            <div className="disp-modal-body">
              <div className="disp-qr-container">
                <div className="disp-qr-svg-wrap">
                  <QRCodeSVG
                    value={getCleanDispenserLink(qrModalDispenser)}
                    size={200}
                    level="H"
                    includeMargin={true}
                    bgColor="#ffffff"
                    fgColor="#0f172a"
                  />
                </div>
                <p style={{ margin: 0, fontSize: 13, color: '#64748B' }}>
                  Scan with any tablet, iPad, or mobile browser connected to the local organization WiFi / LAN network.
                </p>
                <div className="disp-qr-url-box">
                  <span className="disp-qr-url-text">{getCleanDispenserLink(qrModalDispenser)}</span>
                  <button
                    className="disp-btn-mini-icon"
                    onClick={() => handleCopyText(getCleanDispenserLink(qrModalDispenser), 'qr-url', 'URL copied!')}
                    title="Copy URL"
                  >
                    <Copy size={13} />
                  </button>
                </div>
              </div>
            </div>

            <div className="disp-modal-footer">
              <button
                type="button"
                className="disp-btn-modal-cancel"
                onClick={() => setQrModalDispenser(null)}
              >
                Close
              </button>
              <button
                type="button"
                className="disp-btn-modal-confirm"
                onClick={() => {
                  handleOpenDispenserDevice(qrModalDispenser);
                  setQrModalDispenser(null);
                }}
              >
                <ExternalLink size={15} />
                <span>Open Screen Now</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= MODAL 3: ROTATE CREDENTIALS CONFIRMATION ================= */}
      {dispenserToRotate && (
        <div className="disp-modal-backdrop" onClick={() => setDispenserToRotate(null)}>
          <div className="disp-modal-card narrow" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
            <div className="disp-modal-header">
              <div className="disp-modal-title-wrap">
                <div className="disp-modal-badge amber">
                  <KeyRound size={20} />
                </div>
                <div className="disp-modal-text-stack">
                  <h3 className="disp-modal-heading">Rotate Dispenser Credentials?</h3>
                  <span className="disp-modal-subheading">{dispenserToRotate.name} ({dispenserToRotate.dispenserId})</span>
                </div>
              </div>
              <button
                type="button"
                className="disp-modal-close-btn"
                onClick={() => setDispenserToRotate(null)}
                aria-label="Close dialog"
              >
                <X size={18} />
              </button>
            </div>

            <div className="disp-modal-body">
              <p className="disp-confirm-msg">
                Are you sure you want to rotate authentication credentials for <strong>"{dispenserToRotate.name}"</strong>?
              </p>
              <ul className="disp-impact-list">
                <li>A new random, secure password will be generated immediately.</li>
                <li>Physical kiosk sessions using the previous password may need to re-authenticate.</li>
                <li>LAN connection URLs will remain valid.</li>
              </ul>
            </div>

            <div className="disp-modal-footer">
              <button
                type="button"
                className="disp-btn-modal-cancel"
                onClick={() => setDispenserToRotate(null)}
                disabled={isRotating}
              >
                Cancel
              </button>
              <button
                type="button"
                className="disp-btn-modal-confirm"
                onClick={handleConfirmRotateCredentials}
                disabled={isRotating}
              >
                {isRotating ? (
                  <>
                    <RefreshCw size={15} className="spin-icon" />
                    <span>Rotating...</span>
                  </>
                ) : (
                  <>
                    <KeyRound size={15} />
                    <span>Confirm Rotate</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= MODAL 4: ROTATED CREDENTIALS DISPLAY ================= */}
      {rotatedCredentials && (
        <div className="disp-modal-backdrop" onClick={() => setRotatedCredentials(null)}>
          <div className="disp-modal-card narrow" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
            <div className="disp-modal-header">
              <div className="disp-modal-title-wrap">
                <div className="disp-modal-badge blue">
                  <CheckCircle2 size={20} />
                </div>
                <div className="disp-modal-text-stack">
                  <h3 className="disp-modal-heading">New Credentials Generated</h3>
                  <span className="disp-modal-subheading">{rotatedCredentials.name} ({rotatedCredentials.dispenserId})</span>
                </div>
              </div>
              <button
                type="button"
                className="disp-modal-close-btn"
                onClick={() => setRotatedCredentials(null)}
                aria-label="Close dialog"
              >
                <X size={18} />
              </button>
            </div>

            <div className="disp-modal-body">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div className="disp-field-group" style={{ marginBottom: 0 }}>
                  <label className="disp-field-label">Username</label>
                  <div className="disp-input-with-action">
                    <input
                      type="text"
                      readOnly
                      className="disp-input-control mono"
                      value={rotatedCredentials.username}
                    />
                    <button
                      type="button"
                      className="disp-btn-inline-action"
                      onClick={() => handleCopyText(rotatedCredentials.username, 'rot-user', 'Username copied!')}
                    >
                      <Copy size={13} />
                    </button>
                  </div>
                </div>

                <div className="disp-field-group" style={{ marginBottom: 0 }}>
                  <label className="disp-field-label">New Password</label>
                  <div className="disp-input-with-action">
                    <input
                      type="text"
                      readOnly
                      className="disp-input-control mono"
                      style={{ fontWeight: 700, color: '#0284C7' }}
                      value={rotatedCredentials.password}
                    />
                    <button
                      type="button"
                      className="disp-btn-inline-action"
                      onClick={() => handleCopyText(rotatedCredentials.password, 'rot-pass', 'New password copied!')}
                    >
                      <Copy size={13} />
                    </button>
                  </div>
                </div>

                <div className="disp-field-group" style={{ marginBottom: 0 }}>
                  <label className="disp-field-label">Kiosk URL</label>
                  <div className="disp-input-with-action">
                    <input
                      type="text"
                      readOnly
                      className="disp-input-control mono"
                      value={rotatedCredentials.deviceLink}
                    />
                    <button
                      type="button"
                      className="disp-btn-inline-action"
                      onClick={() => handleCopyText(rotatedCredentials.deviceLink, 'rot-link', 'Kiosk link copied!')}
                    >
                      <Copy size={13} />
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div className="disp-modal-footer">
              <button
                type="button"
                className="disp-btn-modal-confirm"
                onClick={() => setRotatedCredentials(null)}
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= MODAL 5: DEACTIVATE DISPENSER CONFIRMATION ================= */}
      {dispenserToDelete && (
        <div className="disp-modal-backdrop" onClick={() => setDispenserToDelete(null)}>
          <div className="disp-modal-card narrow" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
            <div className="disp-modal-header">
              <div className="disp-modal-title-wrap">
                <div className="disp-modal-badge red">
                  <AlertTriangle size={20} />
                </div>
                <div className="disp-modal-text-stack">
                  <h3 className="disp-modal-heading">Deactivate Ticket Dispenser?</h3>
                  <span className="disp-modal-subheading">This action can be re-enabled later.</span>
                </div>
              </div>
              <button
                type="button"
                className="disp-modal-close-btn"
                onClick={() => setDispenserToDelete(null)}
                aria-label="Close dialog"
              >
                <X size={18} />
              </button>
            </div>

            <div className="disp-modal-body">
              <p className="disp-confirm-msg">
                Are you sure you want to deactivate dispenser <strong>"{dispenserToDelete.name}"</strong> (ID: <code>{dispenserToDelete.dispenserId}</code>)?
              </p>
              <ul className="disp-impact-list">
                <li>Visitors will no longer be able to generate tickets from this physical kiosk.</li>
                <li>Existing tokens issued by this device remain valid in active queues.</li>
                <li>Device configuration and department assignments will be preserved.</li>
              </ul>
            </div>

            <div className="disp-modal-footer">
              <button
                type="button"
                className="disp-btn-modal-cancel"
                onClick={() => setDispenserToDelete(null)}
                disabled={isDeleting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="disp-btn-modal-confirm danger"
                onClick={handleConfirmDeleteDispenser}
                disabled={isDeleting}
              >
                {isDeleting ? (
                  <>
                    <RefreshCw size={15} className="spin-icon" />
                    <span>Deactivating...</span>
                  </>
                ) : (
                  <>
                    <Trash2 size={15} />
                    <span>Yes, Deactivate Dispenser</span>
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

export default DispenserManagement;
