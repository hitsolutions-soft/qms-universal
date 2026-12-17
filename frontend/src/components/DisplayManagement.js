import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Tv,
  Monitor,
  Building2,
  Plus,
  RefreshCw,
  Search,
  LayoutGrid,
  List,
  Copy,
  ExternalLink,
  QrCode,
  Wifi,
  WifiOff,
  Check,
  X,
  Sparkles,
  Server,
  Radio,
  MapPin,
  Settings2,
  Trash2,
  Power,
  Layers,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  Volume2,
  VolumeX,
  ChevronDown,
  Info,
  Globe,
  SlidersHorizontal,
  HelpCircle,
  MinusCircle,
  Film,
  Video,
  UploadCloud
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { displayService } from '../services/displayService';
import { DISPLAY_APPEARANCE_OPTIONS } from './AppearanceSelector';
import { normalizeDisplayAppearance } from '../utils/appearanceStorage';
import { adminService } from '../services/adminService';
import authStorage from '../utils/authStorage';
import { counterService } from '../services/counterService';
import { apiService } from '../services/apiService';
import { mediaService } from '../services/mediaService';
import { openExternalUrl } from '../utils/openExternalUrl';
import { useSocket } from '../context/SocketContext';
import '../styles/DisplayManagement.css';

const DisplayManagement = () => {
  const socket = useSocket();

  // Core Data
  const [displays, setDisplays] = useState([]);
  const [departments, setDepartments] = useState([]);
  const [counters, setCounters] = useState([]);
  const [mediaFiles, setMediaFiles] = useState([]);
  const [serverIp, setServerIp] = useState('127.0.0.1');
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  // Video Upload States
  const [isUploadingVideo, setIsUploadingVideo] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadPhase, setUploadPhase] = useState(''); // uploading | processing | ready
  const [uploadError, setUploadError] = useState(null);
  const [ffmpegToolsStatus, setFfmpegToolsStatus] = useState(null);

  // Authoritative Socket Presence State
  const [activeSocketDisplays, setActiveSocketDisplays] = useState(new Set());
  const [hasPresenceSynced, setHasPresenceSynced] = useState(false);

  // Filters & Views
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all'); // all, online, offline, enabled, disabled
  const [typeFilter, setTypeFilter] = useState('all'); // all, waiting, department, reception, counter, custom
  const [deptFilter, setDeptFilter] = useState('all');
  const [viewMode, setViewMode] = useState(() => {
    return localStorage.getItem('display_view_mode') || 'grid';
  });

  // Modal State
  const [showModal, setShowModal] = useState(false);
  const [editingDisplay, setEditingDisplay] = useState(null);
  const [modalTab, setModalTab] = useState('general'); // general, routing, branding, connection
  const [formDeptSearch, setFormDeptSearch] = useState('');
  const [formCounterSearch, setFormCounterSearch] = useState('');

  // Interactive & Feedback States
  const [toast, setToast] = useState(null);
  const [copiedStates, setCopiedStates] = useState({});
  const [qrModalDisplay, setQrModalDisplay] = useState(null);
  const [displayToDelete, setDisplayToDelete] = useState(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [testingStatus, setTestingStatus] = useState({}); // { [displayId]: { status: 'loading' | 'online' | 'error', message: string, time: string } }
  const [togglingId, setTogglingId] = useState(null);

  // Form State
  const [formData, setFormData] = useState({
    displayId: '',
    name: '',
    location: '',
    type: 'waiting',
    departments: [],
    counters: [],
    enabled: true,
    settings: {
      showLogo: true,
      showAds: true,
      adInterval: 30,
      theme: 'default',
      colorTheme: 'navy',
      displayTitle: '',
      subtitle: 'QUEUE MANAGEMENT SYSTEM',
      customMessage: 'Welcome • Please wait for your ticket number to be called • Thank you for your patience',
      soundNotifications: true,
      layout: 'standard',
      mediaId: '',
      videoUrl: '',
      videoSound: false,
      videoVolume: 0.8
    }
  });

  // Lock background scroll when any modal is open
  useEffect(() => {
    const isAnyModalOpen = showModal || qrModalDisplay || displayToDelete;
    if (isAnyModalOpen) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = '';
    }
    return () => {
      document.body.style.overflow = '';
    };
  }, [showModal, qrModalDisplay, displayToDelete]);

  const showToast = useCallback((message, type = 'info', title = null) => {
    setToast({ message, type, title });
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, []);

  const handleViewModeChange = (mode) => {
    setViewMode(mode);
    localStorage.setItem('display_view_mode', mode);
  };

  const setCopiedIndicator = (key) => {
    setCopiedStates(prev => ({ ...prev, [key]: true }));
    setTimeout(() => {
      setCopiedStates(prev => ({ ...prev, [key]: false }));
    }, 2500);
  };

  // Build clean server URL dynamically
  const serverAddressUrl = useMemo(() => {
    const host = (serverIp && serverIp !== '127.0.0.1' && serverIp !== 'localhost')
      ? serverIp
      : (window.location.hostname && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1'
        ? window.location.hostname
        : serverIp || '127.0.0.1');
    const port = window.location.port || '5200';
    return `${window.location.protocol || 'http:'}//${host}:${port}`;
  }, [serverIp]);

  // URL Helper strictly anchored to serverAddressUrl
  const getDisplayLink = useCallback((display) => {
    if (!display) return serverAddressUrl;
    if (display.deviceLink) return display.deviceLink;

    const baseHost = serverAddressUrl;
    if (display.type === 'department') {
      const dept = display.department || (Array.isArray(display.departments) && display.departments[0]);
      if (dept) {
        const deptCode = typeof dept === 'object' ? (dept.code || dept.name) : dept;
        if (deptCode) return `${baseHost}/#/department/${encodeURIComponent(deptCode)}`;
      }
    }
    if (display.type === 'reception') {
      return `${baseHost}/#/reception/${display.displayId || display._id || display.id}`;
    }
    if (display.type === 'counter') {
      const counterId = display.counterId || display.counter || (Array.isArray(display.counters) && display.counters[0]);
      // Prefer immutable DB UUID — counter numbers are not unique across departments
      const cVal = typeof counterId === 'object'
        ? (counterId.id || counterId._id || counterId.counterNumber)
        : counterId;
      return `${baseHost}/#/waiting/counter/${cVal || ''}`;
    }
    return `${baseHost}/#/waiting/${display.displayId || display._id || display.id}`;
  }, [serverAddressUrl]);

  const handleCopyLink = useCallback((url, key) => {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(() => {
        setCopiedIndicator(key);
        showToast(`Copied display URL to clipboard: ${url}`, 'success', 'URL Copied');
      }).catch(() => {
        showToast(`Device URL: ${url}`, 'info');
      });
    } else {
      showToast(`Device URL: ${url}`, 'info');
    }
  }, [showToast]);

  const handleOpenDisplayDevice = useCallback((display) => {
    const link = getDisplayLink(display);
    console.log(`🌐 Launching waiting display: ${link}`);
    openExternalUrl(link, `Display_${display.displayId || display._id}`, 'width=1366,height=768,menubar=no,toolbar=no,location=no');
  }, [getDisplayLink]);

  // Load Data with Authoritative Presence Snapshot
  const loadData = useCallback(async (isManualRefresh = false) => {
    if (isManualRefresh) setIsRefreshing(true);
    try {
      if (!isManualRefresh) setIsLoading(true);
      const [dispData, deptsData, countersData, presenceRes, mediaRes, toolsRes] = await Promise.all([
        displayService.getAllDisplays().catch(err => {
          console.error('Error loading displays:', err);
          return { success: false, displays: [], serverIp: '127.0.0.1' };
        }),
        adminService.getDepartments().catch(err => {
          console.error('Error loading departments:', err);
          return [];
        }),
        counterService.getAllCounters().catch(err => {
          console.error('Error loading counters:', err);
          return [];
        }),
        apiService.get('/system/presence').catch(() => null),
        mediaService.getMediaList().catch(() => []),
        mediaService.getToolsStatus().catch(() => null)
      ]);

      if (dispData && dispData.success) {
        setDisplays(dispData.displays || []);
        if (dispData.serverIp) setServerIp(dispData.serverIp);
      } else {
        setDisplays(Array.isArray(dispData) ? dispData : (dispData?.displays || []));
      }

      setDepartments(Array.isArray(deptsData) ? deptsData : []);
      setCounters(Array.isArray(countersData) ? countersData : []);
      setMediaFiles(Array.isArray(mediaRes) ? mediaRes : []);
      if (toolsRes && toolsRes.tools) setFfmpegToolsStatus(toolsRes.tools);

      // Presence synchronization
      if (presenceRes && presenceRes.success && presenceRes.presence) {
        const { displays: activeIds = [] } = presenceRes.presence;
        setActiveSocketDisplays(new Set(activeIds.map(id => String(id))));
        setHasPresenceSynced(true);
      }

      if (isManualRefresh) {
        showToast('Display status refreshed successfully', 'success');
      }
    } catch (err) {
      console.error('Failed to load display management data:', err);
      showToast('Failed to refresh display screens', 'error');
    } finally {
      setIsLoading(false);
      if (isManualRefresh) setIsRefreshing(false);
    }
  }, [showToast]);

  // Realtime Socket Presence Handlers
  useEffect(() => {
    loadData();

    if (!socket) return;

    const handlePresenceSnapshot = (snapshot) => {
      if (snapshot && Array.isArray(snapshot.displays)) {
        setActiveSocketDisplays(new Set(snapshot.displays.map(id => String(id))));
        setHasPresenceSynced(true);
      }
    };

    const handleDisplayStatusUpdated = (data) => {
      if (data && data.displayId) {
        const isOnline = Boolean(data.status === 'online');
        setActiveSocketDisplays(prev => {
          const next = new Set(prev);
          if (isOnline) {
            next.add(String(data.displayId));
          } else {
            next.delete(String(data.displayId));
          }
          return next;
        });
        setHasPresenceSynced(true);
      }
    };

    const handleDisplayChanged = () => {
      loadData(true);
    };

    const handleDisconnect = () => {
      setHasPresenceSynced(false);
      setActiveSocketDisplays(new Set());
    };

    const handleConnect = () => {
      loadData(true);
      const token = authStorage.getAccessToken();
      if (token) {
        socket.emit('request-presence-snapshot', { token }, (res) => {
          if (res?.success && res.presence?.displays) {
            setActiveSocketDisplays(new Set(res.presence.displays.map(id => String(id))));
            setHasPresenceSynced(true);
          }
        });
      }
    };

    const handleMediaUpdated = () => {
      mediaService.getMediaList().then(list => setMediaFiles(list || [])).catch(() => {});
    };

    socket.on('presence-snapshot', handlePresenceSnapshot);
    socket.on('display-status-updated', handleDisplayStatusUpdated);
    socket.on('display-updated', handleDisplayChanged);
    socket.on('media-updated', handleMediaUpdated);
    socket.on('disconnect', handleDisconnect);
    socket.on('connect', handleConnect);
    socket.on('reconnect', handleConnect);

    return () => {
      socket.off('presence-snapshot', handlePresenceSnapshot);
      socket.off('display-status-updated', handleDisplayStatusUpdated);
      socket.off('display-updated', handleDisplayChanged);
      socket.off('media-updated', handleMediaUpdated);
      socket.off('disconnect', handleDisconnect);
      socket.off('connect', handleConnect);
      socket.off('reconnect', handleConnect);
    };
  }, [socket, loadData]);

  // Modal Open Handlers
  const handleOpenAddModal = async () => {
    setEditingDisplay(null);
    setModalTab('general');
    setFormDeptSearch('');
    setFormCounterSearch('');

    let generatedId = `WAIT-${String(displays.length + 1).padStart(2, '0')}`;
    try {
      const idRes = await displayService.generateDisplayId();
      if (idRes && idRes.displayId) {
        generatedId = idRes.displayId;
      }
    } catch (e) {
      console.warn('Auto ID fallback used:', e);
    }

    setFormData({
      displayId: generatedId,
      name: `Waiting Screen (${generatedId})`,
      location: 'Main OPD Lobby',
      type: 'waiting',
      departments: departments.map(d => d._id || d.id),
      counters: counters.map(c => c._id || c.id),
      enabled: true,
      settings: {
        showLogo: true,
        showAds: true,
        adInterval: 30,
        theme: 'default',
        colorTheme: 'navy',
        displayTitle: '',
        subtitle: 'QUEUE MANAGEMENT SYSTEM',
        customMessage: 'Welcome • Please wait for your ticket number to be called • Thank you for your patience',
        soundNotifications: true,
        layout: 'standard',
        mediaId: '',
        videoUrl: '',
        videoSound: false,
        videoVolume: 0.8
      }
    });
    setShowModal(true);
  };

  const handleOpenEditModal = (display) => {
    setEditingDisplay(display);
    setModalTab('general');
    setFormDeptSearch('');
    setFormCounterSearch('');

    const assignedDeptIds = Array.isArray(display.departments)
      ? display.departments.map(d => (typeof d === 'object' ? (d._id || d.id) : d))
      : (display.department ? [typeof display.department === 'object' ? (display.department._id || display.department.id) : display.department] : []);

    const assignedCounterIds = Array.isArray(display.counters)
      ? display.counters.map(c => (typeof c === 'object' ? (c._id || c.id) : c))
      : (display.counter ? [typeof display.counter === 'object' ? (display.counter._id || display.counter.id) : display.counter] : []);

    const isUniversal = display.settings?.layout === 'universal' || (display.type === 'universal' && display.settings?.layout !== 'standard');
    setFormData({
      displayId: display.displayId || '',
      name: display.name || '',
      location: display.location || '',
      type: isUniversal ? 'universal' : (display.type || 'waiting'),
      departments: assignedDeptIds,
      counters: assignedCounterIds,
      enabled: display.enabled !== undefined ? display.enabled : true,
      settings: {
        showLogo: display.settings?.showLogo !== false,
        showAds: display.settings?.showAds !== false,
        adInterval: display.settings?.adInterval || 30,
        theme: display.settings?.theme || 'default',
        colorTheme: normalizeDisplayAppearance(display.settings?.colorTheme) || normalizeDisplayAppearance(display.settings?.theme) || 'navy',
        displayTitle: display.settings?.displayTitle || '',
        subtitle: display.settings?.subtitle || 'QUEUE MANAGEMENT SYSTEM',
        customMessage: display.settings?.customMessage || '',
        soundNotifications: isUniversal ? display.settings?.soundNotifications === true : display.settings?.soundNotifications !== false,
        layout: isUniversal ? 'universal' : 'standard',
        mediaId: display.settings?.mediaId || '',
        videoUrl: display.settings?.videoUrl || '',
        videoSound: false,
        videoVolume: typeof display.settings?.videoVolume === 'number' ? display.settings.videoVolume : 0.8
      }
    });
    setShowModal(true);
  };

  const handleAutoGenerateId = async () => {
    try {
      const idRes = await displayService.generateDisplayId();
      if (idRes.displayId) {
        setFormData(prev => ({
          ...prev,
          displayId: idRes.displayId,
          name: prev.name.includes('WAIT-') ? `Waiting Screen (${idRes.displayId})` : prev.name
        }));
        showToast(`Generated ID: ${idRes.displayId}`, 'info');
      }
    } catch (e) {
      console.error(e);
    }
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
      setFormData(prev => ({ ...prev, departments: departments.map(d => d._id || d.id) }));
    }
  };

  const handleCounterToggle = (counterId) => {
    setFormData(prev => {
      const exists = prev.counters.includes(counterId);
      const updated = exists
        ? prev.counters.filter(id => id !== counterId)
        : [...prev.counters, counterId];
      return { ...prev, counters: updated };
    });
  };

  const handleSelectAllCounters = () => {
    if (formData.counters.length === counters.length) {
      setFormData(prev => ({ ...prev, counters: [] }));
    } else {
      setFormData(prev => ({ ...prev, counters: counters.map(c => c._id || c.id) }));
    }
  };

  const handleVideoFileSelect = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsUploadingVideo(true);
    setUploadProgress(0);
    setUploadPhase('uploading');
    setUploadError(null);

    try {
      if (ffmpegToolsStatus && ffmpegToolsStatus.ready === false) {
        throw new Error(ffmpegToolsStatus.installHint || 'FFmpeg / FFprobe are required before video upload.');
      }

      const data = new FormData();
      data.append('video', file);
      // Safe replacement: keep Video A on displays until processing finishes and apply succeeds.
      const targetDisplayKey = editingDisplay
        ? (editingDisplay._id || editingDisplay.id || editingDisplay.displayId)
        : null;
      if (targetDisplayKey) {
        data.append('applyDisplayId', String(targetDisplayKey));
      }
      if (formData.settings?.mediaId) {
        data.append('previousMediaId', String(formData.settings.mediaId));
      }

      const res = await mediaService.uploadMedia(data, (percent) => {
        setUploadProgress(percent);
        setUploadPhase(percent >= 50 ? 'processing' : 'uploading');
      });

      if (res && res.success && res.media) {
        setUploadPhase('ready');
        setUploadProgress(100);
        const applied = Array.isArray(res.appliedDisplays) && res.appliedDisplays.length > 0;
        showToast(
          applied
            ? `Video "${res.media.originalFilename || res.media.filename}" processed and applied to Universal WAT displays.`
            : `Video "${res.media.originalFilename || res.media.filename}" processed. Save the display to assign it.`,
          'success'
        );
        setMediaFiles(prev => [res.media, ...prev.filter(m => m.id !== res.media.id)]);
        setFormData(prev => ({
          ...prev,
          settings: {
            ...prev.settings,
            mediaId: res.media.id,
            videoUrl: res.media.streamUrl || `/api/media/${res.media.id}/stream?v=${res.media.id}`,
            mediaVersion: res.media.id
          }
        }));
        if (applied) {
          loadData(true);
        }
      }
    } catch (err) {
      console.error('Video upload failed:', err);
      const msg = err.response?.data?.error || err.message || 'Upload failed';
      setUploadError(msg);
      setUploadPhase('');
      showToast(`Upload failed: ${msg}. The previously active video (if any) remains on displays.`, 'error');
    } finally {
      setIsUploadingVideo(false);
      e.target.value = '';
    }
  };

  const handleSaveDisplay = async (e) => {
    e.preventDefault();
    if (isSaving) return; // Prevent double submit
    if (!formData.displayId?.trim() || !formData.name?.trim()) {
      showToast('Display ID and Screen Name are required', 'error', 'Validation Error');
      return;
    }

    setIsSaving(true);
    try {
      // Normalize Universal vs Standard layout and type consistency
      const payload = { ...formData };
      const isUniversal = payload.settings?.layout === 'universal' || payload.type === 'universal';
      if (isUniversal) {
        payload.type = 'universal';
        payload.settings = {
          ...payload.settings,
          layout: 'universal',
          videoSound: false,
          soundNotifications: payload.settings?.soundNotifications === true
        };
        payload.departments = departments.map(d => d._id || d.id);
      } else {
        if (payload.type === 'universal') payload.type = 'waiting';
        payload.settings = { ...payload.settings, layout: 'standard', videoSound: false };
      }

      if (editingDisplay) {
        await displayService.updateDisplay(editingDisplay._id || editingDisplay.id || editingDisplay.displayId, payload);
        showToast(`Display "${payload.name}" (${payload.displayId}) updated successfully`, 'success', 'Changes Saved');
        setShowModal(false);
      } else {
        const createRes = await displayService.createDisplay(payload);
        showToast(`Display "${payload.name}" (${payload.displayId}) registered successfully`, 'success', 'Display Created');
        setShowModal(false);
        // Show final verified LAN link and live QR code only after successful registration
        const savedDisplay = (createRes && (createRes.display || createRes.data)) || { ...payload };
        setQrModalDisplay(savedDisplay);
      }
      loadData(true);
    } catch (err) {
      const errorMsg = (err.response && err.response.data && (err.response.data.error || err.response.data.message))
        || err.message
        || 'Error saving display screen configuration';
      showToast(errorMsg, 'error', 'Save Failed');
      // Inputs in formData are strictly preserved; modal remains open
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggleEnable = async (display) => {
    const targetId = display._id || display.id || display.displayId;
    const targetState = !display.enabled;
    setTogglingId(targetId);

    // Optimistic UI update
    setDisplays(prev => prev.map(d => (d._id === targetId || d.id === targetId || d.displayId === targetId) ? { ...d, enabled: targetState } : d));

    try {
      await displayService.toggleDisplayStatus(targetId, targetState);
      showToast(`Display ${display.displayId} is now ${targetState ? 'ENABLED & Active' : 'DISABLED & Suspended'}`, targetState ? 'success' : 'warning');
      loadData(true);
    } catch (err) {
      // Rollback optimistic update
      setDisplays(prev => prev.map(d => (d._id === targetId || d.id === targetId || d.displayId === targetId) ? { ...d, enabled: !targetState } : d));
      showToast('Failed to toggle display status on server', 'error');
    } finally {
      setTogglingId(null);
    }
  };

  // Queue announcements stay independently controllable. Advertisement video stays silent.
  const handleToggleAnnouncements = async (display) => {
    const isUniv = display.settings?.layout === 'universal' || (display.type === 'universal' && display.settings?.layout !== 'standard');
    const currentAnnouncements = isUniv
      ? display.settings?.soundNotifications === true
      : display.settings?.soundNotifications !== false;
    const nextAnnouncements = !currentAnnouncements;
    try {
      const displayId = display._id || display.id;
      const updatedSettings = {
        ...display.settings,
        soundNotifications: nextAnnouncements
      };
      await displayService.updateDisplay(displayId, { settings: updatedSettings });
      setDisplays(prev => prev.map(d => {
        if ((d._id || d.id) === displayId) {
          return { ...d, settings: { ...d.settings, soundNotifications: nextAnnouncements } };
        }
        return d;
      }));
      showToast(
        `Display ${display.displayId}: Queue announcements ${nextAnnouncements ? 'unmuted' : 'muted'}`,
        'success'
      );
    } catch (err) {
      console.error('Failed to toggle announcements:', err);
      showToast('Failed to update announcements preference', 'error');
    }
  };

  // Read-only endpoint connectivity test
  const handleTestConnection = async (display) => {
    const idKey = display.displayId || display._id || display.id;
    setTestingStatus(prev => ({
      ...prev,
      [idKey]: { status: 'loading', message: 'Pinging display endpoint...', time: new Date().toLocaleTimeString() }
    }));

    try {
      const res = await displayService.testConnection(display.displayId || display._id);
      if (res && res.success) {
        setTestingStatus(prev => ({
          ...prev,
          [idKey]: { status: 'online', message: 'Endpoint Verified (LAN 200 OK)', time: new Date().toLocaleTimeString() }
        }));
        showToast(`Endpoint Verified: Display ${display.displayId} route reachable`, 'success', 'Ping OK');
      } else {
        setTestingStatus(prev => ({
          ...prev,
          [idKey]: { status: 'error', message: 'Endpoint Unreachable', time: new Date().toLocaleTimeString() }
        }));
        showToast(`Connection Check: ${display.displayId} endpoint did not respond`, 'error', 'Ping Timeout');
      }
    } catch (err) {
      setTestingStatus(prev => ({
        ...prev,
        [idKey]: { status: 'error', message: err.message || 'Connection Error', time: new Date().toLocaleTimeString() }
      }));
      showToast(`Connection Error for ${display.displayId}: ${err.message}`, 'error', 'Network Error');
    }
  };

  // Confirm and delete display
  const handleConfirmDelete = async () => {
    if (!displayToDelete) return;
    setIsDeleting(true);
    try {
      const targetId = displayToDelete._id || displayToDelete.id || displayToDelete.displayId;
      await displayService.deleteDisplay(targetId);
      showToast(`Display ${displayToDelete.displayId} deactivated and removed`, 'success', 'Display Removed');
      setDisplayToDelete(null);
      loadData(true);
    } catch (err) {
      showToast(err.message || 'Error deleting display screen', 'error');
    } finally {
      setIsDeleting(false);
    }
  };

  // Authoritative status resolution for a display
  const getDisplayStatus = useCallback((display) => {
    if (display.enabled === false) {
      return { key: 'disabled', label: 'Disabled', badgeClass: 'disabled' };
    }
    if (!hasPresenceSynced) {
      return { key: 'unknown', label: 'Unknown connection', badgeClass: 'unknown' };
    }
    const isOnline = activeSocketDisplays.has(String(display.displayId)) ||
                     activeSocketDisplays.has(String(display._id)) ||
                     activeSocketDisplays.has(String(display.id));
    if (isOnline) {
      return { key: 'online', label: 'Online', badgeClass: 'online' };
    }
    return { key: 'offline', label: 'Offline', badgeClass: 'offline' };
  }, [hasPresenceSynced, activeSocketDisplays]);

  // Aggregate KPI stats
  const totalCount = displays.length;
  const disabledCount = displays.filter(d => d.enabled === false).length;
  const onlineCount = useMemo(() => {
    if (!hasPresenceSynced) return 0;
    return displays.filter(d => d.enabled !== false && (
      activeSocketDisplays.has(String(d.displayId)) ||
      activeSocketDisplays.has(String(d._id)) ||
      activeSocketDisplays.has(String(d.id))
    )).length;
  }, [displays, hasPresenceSynced, activeSocketDisplays]);

  const offlineCount = useMemo(() => {
    if (!hasPresenceSynced) return 0;
    return displays.filter(d => d.enabled !== false && !(
      activeSocketDisplays.has(String(d.displayId)) ||
      activeSocketDisplays.has(String(d._id)) ||
      activeSocketDisplays.has(String(d.id))
    )).length;
  }, [displays, hasPresenceSynced, activeSocketDisplays]);

  // Filtered displays
  const filteredDisplays = useMemo(() => {
    return displays.filter(d => {
      const statusInfo = getDisplayStatus(d);

      // Status filter
      if (statusFilter === 'online' && statusInfo.key !== 'online') return false;
      if (statusFilter === 'offline' && statusInfo.key !== 'offline') return false;
      if (statusFilter === 'disabled' && d.enabled !== false) return false;
      if (statusFilter === 'enabled' && d.enabled === false) return false;

      // Type filter
      if (typeFilter !== 'all') {
        if ((d.type || 'waiting') !== typeFilter) return false;
      }

      // Department filter
      if (deptFilter !== 'all') {
        const assigned = Array.isArray(d.departments) ? d.departments : [];
        if (assigned.length > 0) {
          const matchesDept = assigned.some(dep => {
            const depId = typeof dep === 'object' ? (dep._id || dep.id) : dep;
            return depId === deptFilter;
          });
          if (!matchesDept) return false;
        }
      }

      // Search query filter
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const matchId = (d.displayId || '').toLowerCase().includes(q);
        const matchName = (d.name || '').toLowerCase().includes(q);
        const matchLocation = (d.location || '').toLowerCase().includes(q);
        const matchType = (d.type || '').toLowerCase().includes(q);
        const matchDepts = Array.isArray(d.departments) && d.departments.some(dept => {
          if (typeof dept === 'object') {
            return (dept.name || '').toLowerCase().includes(q) || (dept.code || '').toLowerCase().includes(q);
          }
          return String(dept).toLowerCase().includes(q);
        });

        if (!matchId && !matchName && !matchLocation && !matchType && !matchDepts) {
          return false;
        }
      }

      return true;
    });
  }, [displays, searchQuery, statusFilter, typeFilter, deptFilter, getDisplayStatus]);

  // Format Screen Type Label
  const formatScreenType = (type, settings) => {
    if (settings?.layout === 'universal' || type === 'universal') {
      return 'Universal Display (80/20)';
    }
    switch (type) {
      case 'waiting': return 'Waiting area (standard)';
      case 'department': return 'Department dedicated';
      case 'reception': return 'Reception overview';
      case 'counter': return 'Counter dedicated';
      case 'custom': return 'Custom information';
      default: return type ? `${type.charAt(0).toUpperCase()}${type.slice(1)} display` : 'Waiting display';
    }
  };

  // Get department badges data
  const getDepartmentBadges = (display) => {
    if (display.settings?.layout === 'universal' || display.type === 'universal') {
      return [{ name: 'All Departments (Universal)', prefix: 'ALL', isAll: true }];
    }
    if (!Array.isArray(display.departments) || display.departments.length === 0) {
      return [{ name: 'All Departments', prefix: 'ALL', isAll: true }];
    }
    return display.departments.map(d => {
      if (typeof d === 'object' && d !== null) {
        return { name: d.name || 'Department', prefix: d.prefix || '•', id: d._id || d.id };
      }
      const found = departments.find(dep => dep._id === d || dep.id === d);
      return found ? { name: found.name, prefix: found.prefix || '•', id: found._id || found.id } : { name: 'Dept', prefix: '•', id: d };
    });
  };

  // Filtered Depts & Counters in Modal
  const modalFilteredDepts = useMemo(() => {
    if (!formDeptSearch.trim()) return departments;
    const q = formDeptSearch.toLowerCase();
    return departments.filter(d => (d.name || '').toLowerCase().includes(q) || (d.code || '').toLowerCase().includes(q));
  }, [departments, formDeptSearch]);

  const modalFilteredCounters = useMemo(() => {
    if (!formCounterSearch.trim()) return counters;
    const q = formCounterSearch.toLowerCase();
    return counters.filter(c => String(c.counterNumber).includes(q) || (c.name || '').toLowerCase().includes(q));
  }, [counters, formCounterSearch]);

  return (
    <div className="wdisp-root">
      {/* Toast Notification */}
      {toast && (
        <div className={`wdisp-toast ${toast.type}`}>
          <div className="wdisp-toast-icon">
            {toast.type === 'error' ? (
              <AlertCircle size={18} />
            ) : toast.type === 'success' ? (
              <CheckCircle2 size={18} />
            ) : toast.type === 'warning' ? (
              <AlertCircle size={18} />
            ) : (
              <Info size={18} />
            )}
          </div>
          <div className="wdisp-toast-body">
            {toast.title && <div className="wdisp-toast-title">{toast.title}</div>}
            <div className="wdisp-toast-msg">{toast.message}</div>
          </div>
          <button className="wdisp-toast-close" onClick={() => setToast(null)} title="Dismiss">
            <X size={14} />
          </button>
        </div>
      )}

      {/* 1. Page Header (Left-aligned 26px heading, 13px subtitle) */}
      <div className="wdisp-header-section">
        <h1 className="wdisp-page-heading">Waiting Displays</h1>
      </div>

      {/* 2. Four Compact Summary Cards (One Row) */}
      <div className="wdisp-summary-grid-4">
        {/* Total Displays */}
        <div className="wdisp-summary-card">
          <div className="wdisp-summary-icon blue">
            <Monitor size={22} />
          </div>
          <div className="wdisp-summary-info">
            <span className="wdisp-summary-label">Total Displays</span>
            <span className="wdisp-summary-val">{totalCount}</span>
          </div>
        </div>

        {/* Online (Authoritative presence) */}
        <div className="wdisp-summary-card">
          <div className="wdisp-summary-icon green">
            <Wifi size={22} />
          </div>
          <div className="wdisp-summary-info">
            <span className="wdisp-summary-label">Online</span>
            <span className={`wdisp-summary-val ${!hasPresenceSynced ? 'text-status' : ''}`}>
              {hasPresenceSynced ? onlineCount : '—'}
            </span>
            <span className="wdisp-summary-sub">
              {hasPresenceSynced ? (onlineCount === 1 ? '1 active on LAN' : `${onlineCount} active on LAN`) : 'Awaiting verification'}
            </span>
          </div>
        </div>

        {/* Offline */}
        <div className="wdisp-summary-card">
          <div className="wdisp-summary-icon red">
            <WifiOff size={22} />
          </div>
          <div className="wdisp-summary-info">
            <span className="wdisp-summary-label">Offline</span>
            <span className={`wdisp-summary-val ${!hasPresenceSynced ? 'text-status' : ''}`}>
              {hasPresenceSynced ? offlineCount : '—'}
            </span>
            <span className="wdisp-summary-sub">
              {hasPresenceSynced ? (offlineCount === 1 ? '1 offline' : `${offlineCount} offline`) : 'Awaiting verification'}
            </span>
          </div>
        </div>

        {/* Disabled */}
        <div className="wdisp-summary-card">
          <div className="wdisp-summary-icon slate">
            <MinusCircle size={22} />
          </div>
          <div className="wdisp-summary-info">
            <span className="wdisp-summary-label">Disabled</span>
            <span className="wdisp-summary-val">{disabledCount}</span>
            <span className="wdisp-summary-sub">
              {disabledCount === 1 ? '1 disabled screen' : `${disabledCount} disabled`}
            </span>
          </div>
        </div>
      </div>

      {/* 3. Compact Server Address Strip */}
      <div className="wdisp-server-strip">
        <div className="wdisp-server-icon-wrap">
          <Server size={16} />
        </div>
        <span className="wdisp-server-label">Server address</span>
        <code className="wdisp-server-url">{serverAddressUrl}</code>
        <button
          className={`wdisp-btn-copy-server ${copiedStates['server_ip'] ? 'copied' : ''}`}
          onClick={() => handleCopyLink(serverAddressUrl, 'server_ip')}
          title="Copy server address"
          aria-label="Copy server address"
        >
          {copiedStates['server_ip'] ? <Check size={16} /> : <Copy size={16} />}
        </button>
      </div>

      {/* 4. Responsive Action Toolbar */}
      <div className="wdisp-toolbar-card">
        <div className="wdisp-toolbar-left">
          {/* Search Input */}
          <div className="wdisp-search-box">
            <Search size={16} className="search-icon" />
            <input
              type="text"
              className="wdisp-search-input"
              placeholder="Search displays..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                className="wdisp-btn-clear-search"
                onClick={() => setSearchQuery('')}
                title="Clear search"
                aria-label="Clear search"
              >
                <X size={14} />
              </button>
            )}
          </div>

          {/* Status Filter Dropdown */}
          <div className="wdisp-select-wrap">
            <select
              className="wdisp-select-control"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              aria-label="Filter by connection status"
            >
              <option value="all">All Statuses</option>
              <option value="online">Online</option>
              <option value="offline">Offline</option>
              <option value="enabled">Enabled</option>
              <option value="disabled">Disabled</option>
            </select>
            <ChevronDown size={14} className="wdisp-select-chevron" />
          </div>

          {/* Department Filter Dropdown */}
          <div className="wdisp-select-wrap">
            <select
              className="wdisp-select-control"
              value={deptFilter}
              onChange={(e) => setDeptFilter(e.target.value)}
              aria-label="Filter by department"
            >
              <option value="all">All Departments</option>
              {departments.map((dept) => (
                <option key={dept._id || dept.id} value={dept._id || dept.id}>
                  {dept.name}
                </option>
              ))}
            </select>
            <ChevronDown size={14} className="wdisp-select-chevron" />
          </div>

          {/* Screen Type Filter Dropdown */}
          <div className="wdisp-select-wrap">
            <select
              className="wdisp-select-control"
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              aria-label="Filter by screen type"
            >
              <option value="all">All Screen Types</option>
              <option value="waiting">Waiting display</option>
              <option value="department">Department dedicated</option>
              <option value="reception">Reception overview</option>
              <option value="counter">Counter dedicated</option>
              <option value="custom">Custom info</option>
            </select>
            <ChevronDown size={14} className="wdisp-select-chevron" />
          </div>
        </div>

        <div className="wdisp-toolbar-right">
          {/* View Mode Switcher */}
          <div className="wdisp-view-group">
            <button
              className={`wdisp-btn-view ${viewMode === 'grid' ? 'active' : ''}`}
              onClick={() => handleViewModeChange('grid')}
              title="Grid Cards View"
              aria-label="Switch to grid view"
            >
              <LayoutGrid size={16} />
            </button>
            <button
              className={`wdisp-btn-view ${viewMode === 'table' ? 'active' : ''}`}
              onClick={() => handleViewModeChange('table')}
              title="Dense Table View"
              aria-label="Switch to list view"
            >
              <List size={16} />
            </button>
          </div>

          {/* Refresh Button */}
          <button
            className="wdisp-btn-refresh"
            onClick={() => loadData(true)}
            disabled={isRefreshing}
            title="Refresh Display Data"
            aria-label="Refresh displays"
          >
            <RefreshCw size={16} className={isRefreshing ? 'spin-icon' : ''} />
          </button>

          {/* Register Display Button */}
          <button
            className="wdisp-btn-primary"
            onClick={handleOpenAddModal}
            title="Register a new display screen"
          >
            <Plus size={16} />
            <span>Register Display</span>
          </button>
        </div>
      </div>

      {/* 5. Main Displays Content */}
      <main className="wdisp-main-content">
        {isLoading ? (
          <div className="wdisp-state-card">
            <RefreshCw size={36} className="spin-icon" style={{ color: '#0284C7' }} />
            <h3 className="wdisp-empty-title">Loading Waiting Displays...</h3>
            <p className="wdisp-empty-desc">Synchronizing display configuration and live connection status</p>
          </div>
        ) : filteredDisplays.length === 0 ? (
          <div className="wdisp-state-card">
            <div className="wdisp-empty-icon-wrap">
              <Tv size={28} />
            </div>
            {searchQuery || statusFilter !== 'all' || typeFilter !== 'all' || deptFilter !== 'all' ? (
              <>
                <h3 className="wdisp-empty-title">No Displays Found</h3>
                <p className="wdisp-empty-desc">No displays match your current search and filter criteria. Try resetting filters.</p>
                <button
                  className="wdisp-btn-action-outline"
                  onClick={() => {
                    setSearchQuery('');
                    setStatusFilter('all');
                    setTypeFilter('all');
                    setDeptFilter('all');
                  }}
                >
                  <RefreshCw size={14} />
                  <span>Reset Filters</span>
                </button>
              </>
            ) : (
              <>
                <h3 className="wdisp-empty-title">No Waiting Displays Configured</h3>
                <p className="wdisp-empty-desc">Register your first digital waiting screen or TV display to stream live queue calls.</p>
                <button className="wdisp-btn-primary" onClick={handleOpenAddModal}>
                  <Plus size={16} />
                  <span>Register First Display</span>
                </button>
              </>
            )}
          </div>
        ) : viewMode === 'grid' ? (
          /* GRID VIEW */
          <div className="wdisp-card-list">
            {filteredDisplays.map((display) => {
              const statusInfo = getDisplayStatus(display);
              const isEnabled = display.enabled !== false;
              const idKey = display.displayId || display._id || display.id;
              const displayUrl = getDisplayLink(display);
              const isToggling = togglingId === (display._id || display.id || display.displayId);
              const testFeedback = testingStatus[idKey];
              const deptBadges = getDepartmentBadges(display);
              const assignedCounters = Array.isArray(display.counters) ? display.counters : [];

              return (
                <div
                  key={display._id || display.id || display.displayId}
                  className={`wdisp-device-card ${!isEnabled ? 'is-disabled' : ''}`}
                >
                  {/* Top Header Strip */}
                  <div className="wdisp-card-top">
                    <div className="wdisp-identity-wrap">
                      <div className="wdisp-screen-icon-box">
                        <Monitor size={22} />
                      </div>
                      <div className="wdisp-title-stack">
                        <h3 className="wdisp-title-name" title={display.name}>
                          {display.name}
                        </h3>
                        <div className="wdisp-title-id">
                          Display ID: {display.displayId}
                        </div>
                      </div>
                    </div>

                    <div className="wdisp-top-controls">
                      {/* Connection Status Badge */}
                      <span className={`wdisp-status-pill ${statusInfo.badgeClass}`}>
                        {statusInfo.key === 'unknown' ? (
                          <HelpCircle size={14} className="status-icon-unknown" />
                        ) : (
                          <span className={`status-dot ${statusInfo.key === 'online' ? 'green' : statusInfo.key === 'offline' ? 'red' : 'gray'}`}></span>
                        )}
                        <span>{statusInfo.label}</span>
                      </span>

                      <div className="wdisp-v-divider"></div>

                      {/* Enabled Toggle */}
                      <div className="wdisp-toggle-group">
                        <span className="wdisp-toggle-label">Enabled</span>
                        <label className="wdisp-toggle-switch" title={isEnabled ? 'Click to Disable' : 'Click to Enable'}>
                          <input
                            type="checkbox"
                            checked={isEnabled}
                            disabled={isToggling}
                            onChange={() => handleToggleEnable(display)}
                          />
                          <span className="wdisp-toggle-slider"></span>
                        </label>
                      </div>
                    </div>
                  </div>

                  {/* 3-Column Middle Body Details */}
                  <div className="wdisp-card-body-3col">
                    {/* Column 1: Location */}
                    <div className="wdisp-col-item">
                      <div className="wdisp-col-header">
                        <MapPin size={13} />
                        <span>Location</span>
                      </div>
                      <div className="wdisp-col-content">
                        <span className="wdisp-location-text">
                          {display.location || 'Main OPD Lobby'}
                        </span>
                      </div>
                    </div>

                    {/* Column 2: Screen Type */}
                    <div className="wdisp-col-item">
                      <div className="wdisp-col-header">
                        <Tv size={13} />
                        <span>Screen Type</span>
                      </div>
                      <div className="wdisp-col-content">
                        <span className="wdisp-type-text">
                          {formatScreenType(display.type, display.settings)}
                        </span>
                      </div>
                    </div>

                    {/* Column 3: Assigned Departments & Counters */}
                    <div className="wdisp-col-item">
                      <div className="wdisp-col-header">
                        <Building2 size={13} />
                        <span>Assigned Departments</span>
                      </div>
                      <div className="wdisp-col-content">
                        <div className="wdisp-dept-pills-row">
                          {deptBadges.map((badge, idx) => (
                            <span
                              key={badge.id || idx}
                              className={`wdisp-dept-tag ${badge.isAll ? 'all-depts' : ''}`}
                            >
                              {badge.name}
                            </span>
                          ))}
                          {assignedCounters.length > 0 && (
                            <span className="wdisp-counter-tag" title={`${assignedCounters.length} counters mapped`}>
                              <Monitor size={11} style={{ marginRight: 3 }} />
                              {assignedCounters.length} Counter{assignedCounters.length > 1 ? 's' : ''}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Universal Display Audio Controls */}
                  {display.settings?.layout === 'universal' || (display.type === 'universal' && display.settings?.layout !== 'standard') ? (
                    <div className="wdisp-audio-controls-row">
                      <div className="wdisp-audio-control-label">
                        <Volume2 size={13} color="#0284C7" />
                        <span>Audio Controls:</span>
                      </div>
                      <div className="wdisp-audio-btn-group">
                        <button
                          type="button"
                          className={`wdisp-btn-audio-toggle ${display.settings?.soundNotifications === true ? 'unmuted' : 'muted'}`}
                          onClick={() => handleToggleAnnouncements(display)}
                          title={display.settings?.soundNotifications === true ? "Queue announcements are unmuted (Click to Mute)" : "Queue announcements are muted (Click to Unmute)"}
                        >
                          {display.settings?.soundNotifications === true ? <Volume2 size={13} /> : <VolumeX size={13} />}
                          <span>Announcements: <strong>{display.settings?.soundNotifications === true ? 'Unmuted' : 'Muted'}</strong></span>
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {/* Bottom LAN URL Strip */}
                  <div className="wdisp-screen-url-bar">
                    <span className="wdisp-screen-url-label">Display URL (LAN)</span>
                    <a
                      href={displayUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="wdisp-screen-url-link"
                      title={displayUrl}
                    >
                      {displayUrl}
                    </a>
                    <button
                      className={`wdisp-btn-copy-url ${copiedStates[`card_url_${idKey}`] ? 'copied' : ''}`}
                      onClick={() => handleCopyLink(displayUrl, `card_url_${idKey}`)}
                      title="Copy Display LAN URL"
                      aria-label="Copy Display URL"
                    >
                      {copiedStates[`card_url_${idKey}`] ? <Check size={16} /> : <Copy size={16} />}
                    </button>
                  </div>

                  {/* Ping test feedback banner if active */}
                  {testFeedback && (
                    <div className={`wdisp-ping-feedback ${testFeedback.status}`}>
                      <Radio size={13} />
                      <span>{testFeedback.message}</span>
                      <span style={{ fontSize: 11, opacity: 0.8 }}>({testFeedback.time})</span>
                    </div>
                  )}

                  {/* Action Buttons Row */}
                  <div className="wdisp-card-actions-row">
                    <button
                      className="wdisp-btn-action-launch"
                      onClick={() => handleOpenDisplayDevice(display)}
                      title="Open Waiting Display in browser / window"
                    >
                      <ExternalLink size={15} />
                      <span>Open Display</span>
                    </button>

                    <button
                      className="wdisp-btn-action-outline"
                      onClick={() => handleTestConnection(display)}
                      title="Check LAN connection reachability"
                    >
                      <Radio size={14} />
                      <span>Check Connection</span>
                    </button>

                    <button
                      className="wdisp-btn-action-outline"
                      onClick={() => setQrModalDisplay(display)}
                      title="View Smart TV Setup QR Code"
                    >
                      <QrCode size={14} />
                      <span>QR Code</span>
                    </button>

                    <button
                      className="wdisp-btn-action-outline"
                      onClick={() => handleOpenEditModal(display)}
                      title="Edit screen settings & assignments"
                    >
                      <Settings2 size={14} />
                      <span>Edit</span>
                    </button>

                    <button
                      className="wdisp-btn-action-outline danger"
                      onClick={() => setDisplayToDelete(display)}
                      title="Deactivate and remove display"
                    >
                      <Trash2 size={14} />
                      <span>Delete</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          /* TABLE VIEW */
          <div className="wdisp-table-card">
            <div className="wdisp-table-responsive">
              <table className="wdisp-data-table">
                <thead>
                  <tr>
                    <th>Display Name & ID</th>
                    <th>Status</th>
                    <th>Screen Type & Location</th>
                    <th>Assigned Departments</th>
                    <th>Audio Controls</th>
                    <th>Display URL (LAN)</th>
                    <th>Enabled</th>
                    <th style={{ textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredDisplays.map((display) => {
                    const statusInfo = getDisplayStatus(display);
                    const isEnabled = display.enabled !== false;
                    const idKey = display.displayId || display._id || display.id;
                    const displayUrl = getDisplayLink(display);
                    const isToggling = togglingId === (display._id || display.id || display.displayId);
                    const deptBadges = getDepartmentBadges(display);

                    return (
                      <tr key={display._id || display.id || display.displayId} className={!isEnabled ? 'row-disabled' : ''}>
                        {/* Display Name & ID */}
                        <td>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                            <span style={{ fontWeight: 700, color: '#0F172A', fontSize: 14 }}>{display.name}</span>
                            <span style={{ fontSize: 12, color: '#64748B' }}>ID: {display.displayId}</span>
                          </div>
                        </td>

                        {/* Status */}
                        <td>
                          <span className={`wdisp-status-pill ${statusInfo.badgeClass}`}>
                            {statusInfo.key === 'unknown' ? (
                              <HelpCircle size={13} className="status-icon-unknown" />
                            ) : (
                              <span className={`status-dot ${statusInfo.key === 'online' ? 'green' : statusInfo.key === 'offline' ? 'red' : 'gray'}`}></span>
                            )}
                            <span>{statusInfo.label}</span>
                          </span>
                        </td>

                        {/* Screen Type & Location */}
                        <td>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                            <span style={{ fontWeight: 600, color: '#334155' }}>{formatScreenType(display.type, display.settings)}</span>
                            <span style={{ fontSize: 12, color: '#64748B', display: 'flex', alignItems: 'center', gap: 3 }}>
                              <MapPin size={11} /> {display.location || 'Main OPD Lobby'}
                            </span>
                          </div>
                        </td>

                        {/* Departments */}
                        <td>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                            {deptBadges.slice(0, 2).map((b, idx) => (
                              <span key={b.id || idx} className={`wdisp-dept-tag ${b.isAll ? 'all-depts' : ''}`}>
                                {b.name}
                              </span>
                            ))}
                            {deptBadges.length > 2 && (
                              <span className="wdisp-dept-tag all-depts">+{deptBadges.length - 2}</span>
                            )}
                          </div>
                        </td>

                        {/* Audio Controls */}
                        <td>
                          {display.settings?.layout === 'universal' || (display.type === 'universal' && display.settings?.layout !== 'standard') ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                              <button
                                type="button"
                                className={`wdisp-btn-audio-toggle compact ${display.settings?.soundNotifications === true ? 'unmuted' : 'muted'}`}
                                onClick={() => handleToggleAnnouncements(display)}
                                title={display.settings?.soundNotifications === true ? "Announcements are unmuted" : "Announcements are muted"}
                              >
                                {display.settings?.soundNotifications === true ? <Volume2 size={11} /> : <VolumeX size={11} />}
                                <span>Calls: {display.settings?.soundNotifications === true ? 'Unmuted' : 'Muted'}</span>
                              </button>
                            </div>
                          ) : (
                            <span style={{ fontSize: 11, color: '#64748B' }}>Standard</span>
                          )}
                        </td>

                        {/* Display URL */}
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span style={{ fontFamily: 'Consolas, monospace', fontSize: 12, color: '#0284C7', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {displayUrl}
                            </span>
                            <button
                              className={`wdisp-btn-copy-url ${copiedStates[`tbl_url_${idKey}`] ? 'copied' : ''}`}
                              onClick={() => handleCopyLink(displayUrl, `tbl_url_${idKey}`)}
                              title="Copy URL"
                              style={{ width: 34, height: 34, minWidth: 34, minHeight: 34 }}
                            >
                              {copiedStates[`tbl_url_${idKey}`] ? <Check size={14} /> : <Copy size={14} />}
                            </button>
                          </div>
                        </td>

                        {/* Enabled Switch */}
                        <td>
                          <label className="wdisp-toggle-switch" title={isEnabled ? 'Click to Disable' : 'Click to Enable'}>
                            <input
                              type="checkbox"
                              checked={isEnabled}
                              disabled={isToggling}
                              onChange={() => handleToggleEnable(display)}
                            />
                            <span className="wdisp-toggle-slider"></span>
                          </label>
                        </td>

                        {/* Actions */}
                        <td style={{ textAlign: 'right' }}>
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            <button
                              className="wdisp-btn-action-launch"
                              style={{ height: 36, minHeight: 36, padding: '0 12px', fontSize: 12 }}
                              onClick={() => handleOpenDisplayDevice(display)}
                              title="Open Display"
                            >
                              <ExternalLink size={13} />
                              <span>Open</span>
                            </button>
                            <button
                              className="wdisp-btn-action-outline"
                              style={{ height: 36, minHeight: 36, padding: '0 10px', fontSize: 12 }}
                              onClick={() => setQrModalDisplay(display)}
                              title="QR Code"
                            >
                              <QrCode size={13} />
                            </button>
                            <button
                              className="wdisp-btn-action-outline"
                              style={{ height: 36, minHeight: 36, padding: '0 10px', fontSize: 12 }}
                              onClick={() => handleOpenEditModal(display)}
                              title="Edit Display"
                            >
                              <Settings2 size={13} />
                            </button>
                            <button
                              className="wdisp-btn-action-outline danger"
                              style={{ height: 36, minHeight: 36, padding: '0 10px', fontSize: 12 }}
                              onClick={() => setDisplayToDelete(display)}
                              title="Delete Display"
                            >
                              <Trash2 size={13} />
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
      </main>

      {/* =========================================================================
          Add / Edit Display Modal (Multi-Tab Enterprise Experience)
          ========================================================================= */}
      {showModal && (
        <div className="wdisp-modal-backdrop" onClick={() => !isSaving && setShowModal(false)}>
          <div className="wdisp-modal-card" onClick={(e) => e.stopPropagation()}>
            {/* Modal Header */}
            <div className="wdisp-modal-header">
              <div className="wdisp-modal-title-wrap">
                <div className="wdisp-modal-badge blue">
                  <Tv size={20} />
                </div>
                <div className="wdisp-modal-text-stack">
                  <h3 className="wdisp-modal-heading">
                    {editingDisplay
                      ? `Configure Display (${editingDisplay.displayId})`
                      : 'Register New Waiting Area Display'}
                  </h3>
                  <p className="wdisp-modal-subheading">
                    Configure screen identity, multi-department routing, ticker branding, and audio alerts
                  </p>
                </div>
              </div>
              <button
                className="wdisp-modal-close-btn"
                onClick={() => !isSaving && setShowModal(false)}
                title="Close modal"
                aria-label="Close dialog"
              >
                <X size={18} />
              </button>
            </div>

            {/* Modal Tabs Bar */}
            <div className="wdisp-modal-tabs-bar">
              <button
                type="button"
                className={`wdisp-tab-item ${modalTab === 'general' ? 'active' : ''}`}
                onClick={() => setModalTab('general')}
              >
                <Tv size={14} />
                <span>General Info</span>
              </button>
              <button
                type="button"
                className={`wdisp-tab-item ${modalTab === 'routing' ? 'active' : ''}`}
                onClick={() => setModalTab('routing')}
              >
                <Layers size={14} />
                <span>Departments & Counters</span>
                <span className="wdisp-tab-badge">
                  {formData.departments.length === 0 ? 'All' : formData.departments.length}
                </span>
              </button>
              <button
                type="button"
                className={`wdisp-tab-item ${modalTab === 'branding' ? 'active' : ''}`}
                onClick={() => setModalTab('branding')}
              >
                <Sparkles size={14} />
                <span>Branding & Ticker</span>
              </button>
              <button
                type="button"
                className={`wdisp-tab-item ${modalTab === 'connection' ? 'active' : ''}`}
                onClick={() => setModalTab('connection')}
              >
                <Globe size={14} />
                <span>LAN & TV Link</span>
              </button>
            </div>

            {/* Modal Form */}
            <form onSubmit={handleSaveDisplay}>
              <div className="wdisp-modal-body">
                {/* TAB 1: GENERAL INFO */}
                {modalTab === 'general' && (
                  <div>
                    <div className="wdisp-form-grid-2">
                      {/* Display ID */}
                      <div className="wdisp-field-group">
                        <label className="wdisp-field-label required">
                          Display Device ID
                        </label>
                        <div className="wdisp-input-with-action">
                          <input
                            type="text"
                            className="wdisp-input-control mono"
                            value={formData.displayId}
                            onChange={(e) =>
                              setFormData({ ...formData, displayId: e.target.value.toUpperCase().trim() })
                            }
                            placeholder="e.g. WAIT-01"
                            required
                          />
                          {!editingDisplay && (
                            <button
                              type="button"
                              className="wdisp-btn-inline-action"
                              onClick={handleAutoGenerateId}
                              title="Auto-generate next unique Display ID"
                            >
                              <Sparkles size={13} />
                              <span>Auto ID</span>
                            </button>
                          )}
                        </div>
                        <span className="wdisp-field-hint">Unique identifier used in URL routing (e.g. /#/waiting/WAIT-01)</span>
                      </div>

                      {/* Display Name */}
                      <div className="wdisp-field-group">
                        <label className="wdisp-field-label required">
                          Display Screen Name
                        </label>
                        <input
                          type="text"
                          className="wdisp-input-control"
                          value={formData.name}
                          onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                          placeholder="e.g. Ground Floor OPD Waiting Area TV"
                          required
                        />
                        <span className="wdisp-field-hint">Descriptive name for identification in the management console</span>
                      </div>

                      {/* Placement Location */}
                      <div className="wdisp-field-group">
                        <label className="wdisp-field-label">
                          Placement Location / Wing
                        </label>
                        <input
                          type="text"
                          className="wdisp-input-control"
                          value={formData.location}
                          onChange={(e) => setFormData({ ...formData, location: e.target.value })}
                          placeholder="e.g. Main OPD Lobby, North Wing, 1st Floor"
                        />
                        <span className="wdisp-field-hint">Physical location where this screen or monitor is mounted</span>
                      </div>

                      {/* Display Type */}
                      <div className="wdisp-field-group">
                        <label className="wdisp-field-label">
                          Display Screen Type
                        </label>
                        <select
                          className="wdisp-select-control-field"
                          value={formData.type}
                          onChange={(e) => {
                            const newType = e.target.value;
                            const isUniversal = newType === 'universal';
                            setFormData({
                              ...formData,
                              type: newType,
                              settings: {
                                ...formData.settings,
                                layout: isUniversal ? 'universal' : 'standard'
                              },
                              departments: isUniversal ? departments.map(d => d._id || d.id) : formData.departments
                            });
                          }}
                        >
                          <option value="waiting">Waiting Area Screen (Standard Multi-Dept TV)</option>
                          <option value="universal">Universal Display (80% Video / 20% Multi-Dept Live Queue)</option>
                          <option value="department">Department Dedicated Screen</option>
                          <option value="reception">Reception Overview Screen</option>
                          <option value="counter">Counter Dedicated Screen</option>
                          <option value="custom">Custom Information Signage</option>
                        </select>
                        <span className="wdisp-field-hint">Defines the default layout and content format rendered on the screen</span>
                      </div>

                      {/* Layout Mode (Standard Waiting Area vs Universal Display) */}
                      <div className="wdisp-field-group">
                        <label className="wdisp-field-label">
                          Display Layout Mode
                        </label>
                        <select
                          className="wdisp-select-control-field"
                          value={formData.settings?.layout || 'standard'}
                          onChange={(e) => {
                            const isUniversal = e.target.value === 'universal';
                            setFormData({
                              ...formData,
                              type: isUniversal ? 'universal' : 'waiting',
                              settings: {
                                ...formData.settings,
                                layout: e.target.value
                              },
                              departments: isUniversal ? departments.map(d => d._id || d.id) : formData.departments
                            });
                          }}
                        >
                          <option value="standard">Standard Waiting-Area Layout (Multi-Dept Split View)</option>
                          <option value="universal">Universal Display (80% Video / 20% Multi-Dept Live Queue)</option>
                        </select>
                        <span className="wdisp-field-hint">
                          {formData.settings?.layout === 'universal'
                            ? 'Universal Mode: Left 80% plays video advertisement; Right 20% displays live serving tickets across all active departments.'
                            : 'Standard Mode: Traditional waiting display with large serving card, waiting queue, and recent calls.'}
                        </span>
                      </div>
                    </div>

                    {/* Universal Mode Video & Sound Settings */}
                    {formData.settings?.layout === 'universal' && (
                      <div style={{ marginTop: 14, padding: 14, background: '#F0F9FF', borderRadius: 8, border: '1px solid #BAE6FD' }}>
                        <div style={{ fontSize: 13, fontWeight: 700, color: '#0369A1', display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 }}>
                          <Film size={16} />
                          <span>Universal Display Video Advertisement</span>
                        </div>

                        {ffmpegToolsStatus && ffmpegToolsStatus.ready === false && (
                          <div style={{ marginBottom: 12, padding: 10, background: '#FEF3C7', border: '1px solid #F59E0B', borderRadius: 6, fontSize: 12, color: '#92400E', display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
                            <div>
                              <strong>Video processing unavailable on the Main Server.</strong>{' '}
                              FFmpeg/FFprobe are checked remotely on the Main Server (not on this workstation).
                              {ffmpegToolsStatus.ffmpegReady === false && (
                                <div style={{ marginTop: 4 }}>FFmpeg: missing or unhealthy{ffmpegToolsStatus.ffmpegError ? ` (${ffmpegToolsStatus.ffmpegError})` : ''}.</div>
                              )}
                              {ffmpegToolsStatus.ffprobeReady === false && (
                                <div style={{ marginTop: 4 }}>FFprobe: missing or unhealthy{ffmpegToolsStatus.ffprobeError ? ` (${ffmpegToolsStatus.ffprobeError})` : ''}.</div>
                              )}
                              <div style={{ marginTop: 4 }}>{ffmpegToolsStatus.installHint}</div>
                            </div>
                          </div>
                        )}

                        {(() => {
                          const active = mediaFiles.find(m => m.id === formData.settings?.mediaId);
                          if (!active) return null;
                          const mins = Math.floor(Number(active.duration || 0) / 60);
                          const secs = Math.round(Number(active.duration || 0) % 60);
                          return (
                            <div style={{ marginBottom: 12, padding: 10, background: '#ECFDF5', border: '1px solid #A7F3D0', borderRadius: 6, fontSize: 12, color: '#065F46' }}>
                              <div style={{ fontWeight: 700, marginBottom: 4 }}>Current active video</div>
                              <div>{active.originalFilename || active.filename}</div>
                              <div style={{ marginTop: 4, color: '#047857' }}>
                                Duration: {mins}m {secs}s
                                {active.fileSize ? ` • Size: ${(active.fileSize / (1024 * 1024)).toFixed(1)} MB` : ''}
                                {' • Status: ready'}
                              </div>
                            </div>
                          );
                        })()}

                        {/* Video Selection Dropdown */}
                        <div className="wdisp-field-group" style={{ marginBottom: 12 }}>
                          <label className="wdisp-field-label" style={{ fontSize: 12 }}>Select Assigned Video</label>
                          <select
                            className="wdisp-select-control-field"
                            value={formData.settings?.mediaId || ''}
                            onChange={(e) => {
                              const selectedId = e.target.value;
                              const found = mediaFiles.find(m => m.id === selectedId);
                              setFormData({
                                ...formData,
                                settings: {
                                  ...formData.settings,
                                  mediaId: selectedId,
                                  videoUrl: found ? found.streamUrl || `/api/media/${found.id}/stream?v=${found.id}` : '',
                                  mediaVersion: found ? found.id : ''
                                }
                              });
                            }}
                          >
                            <option value="">-- No Video Assigned (Default Organization Info Placeholder) --</option>
                            {mediaFiles.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.originalFilename || m.filename} ({Math.round(m.duration || 0)}s • {((m.fileSize || 0) / (1024 * 1024)).toFixed(1)} MB)
                              </option>
                            ))}
                          </select>
                          <span className="wdisp-field-hint">
                            Select from verified server videos. Playback loops continuously until replaced.
                          </span>
                        </div>

                        {/* Video Upload Section */}
                        <div style={{ background: 'var(--bg-card)', padding: 10, borderRadius: 6, border: '1px dashed var(--primary-light)', marginBottom: 12 }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-main)', fontWeight: 600 }}>
                              <UploadCloud size={16} color="var(--primary)" />
                              <span>Replace / Upload Video (Max 60 Minutes)</span>
                            </div>
                            <label className="btn-secondary-action" style={{ cursor: isUploadingVideo || ffmpegToolsStatus?.ready === false ? 'not-allowed' : 'pointer', padding: '4px 10px', fontSize: 12, margin: 0 }}>
                              <input
                                type="file"
                                accept=".mp4,.mov,.mkv,.avi,.webm,.wmv,.m4v,.mpg,.mpeg,.3gp,.ts,.mts,.m2ts,.flv,.ogv,video/*"
                                style={{ display: 'none' }}
                                disabled={isUploadingVideo || ffmpegToolsStatus?.ready === false}
                                onChange={handleVideoFileSelect}
                              />
                              <span>{isUploadingVideo ? (uploadPhase === 'processing' ? 'Processing...' : 'Uploading...') : 'Browse Video...'}</span>
                            </label>
                          </div>
                          <span className="wdisp-field-hint" style={{ marginTop: 6, display: 'block', fontSize: 11 }}>
                            Accepted: MP4, MOV, MKV, AVI, WebM, WMV, M4V, MPG/MPEG, 3GP, TS and other FFmpeg-decodable formats.
                            Max duration 60 minutes. Max size {(ffmpegToolsStatus?.maxFileSizeBytes ? (ffmpegToolsStatus.maxFileSizeBytes / (1024 * 1024 * 1024)).toFixed(0) : '2')} GB.
                            Current video keeps playing until the new upload is fully processed and verified.
                          </span>

                          {isUploadingVideo && (
                            <div style={{ marginTop: 8 }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--primary-hover)', marginBottom: 4 }}>
                                <span>
                                  {uploadPhase === 'processing'
                                    ? 'Server is validating and converting video (current display keeps playing)...'
                                    : 'Streaming upload to server...'}
                                </span>
                                <span>{uploadProgress}%</span>
                              </div>
                              <div style={{ width: '100%', height: 6, background: 'var(--border-color)', borderRadius: 3, overflow: 'hidden' }}>
                                <div style={{ width: `${uploadProgress}%`, height: '100%', background: 'var(--primary)', transition: 'width 0.2s' }}></div>
                              </div>
                            </div>
                          )}

                          {uploadError && (
                            <div style={{ marginTop: 8, fontSize: 12, color: '#DC2626', display: 'flex', alignItems: 'center', gap: 4 }}>
                              <AlertCircle size={14} />
                              <span>{uploadError}</span>
                            </div>
                          )}
                        </div>

                        {/* Independent Audio Controls for Universal Display */}
                        <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
                          <div style={{ background: 'var(--bg-card)', padding: '10px 14px', borderRadius: 6, border: '1px solid var(--border-color)' }}>
                            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-main)' }}>Advertisement video stays silent</div>
                            <span className="wdisp-field-hint" style={{ fontSize: 11 }}>
                              Waiting-area advertisement videos play with no sound. Queue announcements are controlled separately.
                            </span>
                          </div>

                          {/* Queue Announcements Control */}
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: 'var(--bg-card)', padding: '10px 14px', borderRadius: 6, border: '1px solid var(--border-color)' }}>
                            <div>
                              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: 6 }}>
                                {formData.settings?.soundNotifications === true ? <Volume2 size={16} color="var(--primary)" /> : <VolumeX size={16} color="var(--text-secondary)" />}
                                <span>Queue Announcements: {formData.settings?.soundNotifications === true ? <span style={{ color: 'var(--primary)' }}>Unmuted</span> : <span style={{ color: 'var(--text-secondary)' }}>Muted</span>}</span>
                              </div>
                              <span className="wdisp-field-hint" style={{ fontSize: 11 }}>
                                Defaults to muted for Universal Displays. Muting stops current speech and discards pending queue announcements. Unmuting plays future calls. Visual queue updates continue.
                              </span>
                            </div>
                            <label className="wdisp-toggle-switch">
                              <input
                                type="checkbox"
                                checked={formData.settings?.soundNotifications === true}
                                onChange={(e) => setFormData({
                                  ...formData,
                                  settings: { ...formData.settings, soundNotifications: e.target.checked }
                                })}
                              />
                              <span className="wdisp-toggle-slider"></span>
                            </label>
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Enable Toggle on Save */}
                    <div style={{ marginTop: 16, padding: '12px 14px', background: '#F8FAFC', borderRadius: 8, border: '1px solid #E2E8F0', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div>
                        <div style={{ fontSize: 13, fontWeight: 600, color: '#0F172A', display: 'flex', alignItems: 'center', gap: 6 }}>
                          <CheckCircle2 size={16} color="#10B981" />
                          <span>Enable Display Device</span>
                        </div>
                        <span className="wdisp-field-hint">Allow screen to connect to WebSocket and stream real-time queue calls</span>
                      </div>
                      <label className="wdisp-toggle-switch">
                        <input
                          type="checkbox"
                          checked={formData.enabled}
                          onChange={(e) => setFormData({ ...formData, enabled: e.target.checked })}
                        />
                        <span className="wdisp-toggle-slider"></span>
                      </label>
                    </div>
                  </div>
                )}

                {/* TAB 2: ROUTING (DEPARTMENTS & COUNTERS) */}
                {modalTab === 'routing' && (
                  <div>
                    {/* Department Routing */}
                    <div style={{ marginBottom: 18 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                        <label className="wdisp-field-label" style={{ fontSize: 13 }}>
                          <Building2 size={15} color="#0284C7" style={{ marginRight: 4 }} />
                          Department Queue Routing
                        </label>
                        <button
                          type="button"
                          className="wdisp-btn-inline-action"
                          style={{ height: 32, minHeight: 32, fontSize: 11 }}
                          onClick={handleSelectAllDepartments}
                        >
                          {formData.departments.length === departments.length ? 'Deselect All' : 'Select All Departments'}
                        </button>
                      </div>

                      <div style={{ position: 'relative', marginBottom: 8 }}>
                        <input
                          type="text"
                          className="wdisp-input-control"
                          style={{ height: 36, minHeight: 36, fontSize: 12 }}
                          placeholder="Filter departments..."
                          value={formDeptSearch}
                          onChange={(e) => setFormDeptSearch(e.target.value)}
                        />
                      </div>

                      <div className="wdisp-dept-matrix-grid">
                        {modalFilteredDepts.map((dept) => {
                          const deptId = dept._id || dept.id;
                          const isChecked = formData.departments.includes(deptId);
                          return (
                            <div
                              key={deptId}
                              className={`wdisp-dept-card-choice ${isChecked ? 'selected' : ''}`}
                              onClick={() => handleDepartmentToggle(deptId)}
                            >
                              <span className="wdisp-dept-choice-prefix">{dept.prefix || '•'}</span>
                              <span className="wdisp-dept-choice-name">{dept.name}</span>
                              {isChecked && <Check size={14} color="#0284C7" />}
                            </div>
                          );
                        })}
                      </div>
                      <span className="wdisp-field-hint" style={{ marginTop: 6, display: 'block' }}>
                        {formData.departments.length === 0
                          ? '💡 No specific department selected: Display will automatically show tickets from ALL departments.'
                          : `✓ Display will filter and only broadcast queue calls from ${formData.departments.length} selected department(s).`}
                      </span>
                    </div>

                    {/* Counter Routing */}
                    <div style={{ borderTop: '1px solid #E2E8F0', paddingTop: 14 }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                        <label className="wdisp-field-label" style={{ fontSize: 13 }}>
                          <Monitor size={15} color="#0284C7" style={{ marginRight: 4 }} />
                          Counter Grid Routing
                        </label>
                        <button
                          type="button"
                          className="wdisp-btn-inline-action"
                          style={{ height: 32, minHeight: 32, fontSize: 11 }}
                          onClick={handleSelectAllCounters}
                        >
                          {formData.counters.length === counters.length ? 'Deselect All' : 'Select All Counters'}
                        </button>
                      </div>

                      <div style={{ position: 'relative', marginBottom: 8 }}>
                        <input
                          type="text"
                          className="wdisp-input-control"
                          style={{ height: 36, minHeight: 36, fontSize: 12 }}
                          placeholder="Filter counters..."
                          value={formCounterSearch}
                          onChange={(e) => setFormCounterSearch(e.target.value)}
                        />
                      </div>

                      <div className="wdisp-dept-matrix-grid">
                        {modalFilteredCounters.map((c) => {
                          const cId = c._id || c.id;
                          const isChecked = formData.counters.includes(cId);
                          return (
                            <div
                              key={cId}
                              className={`wdisp-dept-card-choice ${isChecked ? 'selected' : ''}`}
                              onClick={() => handleCounterToggle(cId)}
                            >
                              <span className="wdisp-dept-choice-prefix">C{c.counterNumber}</span>
                              <span className="wdisp-dept-choice-name">{c.name || `Counter ${c.counterNumber}`}</span>
                              {isChecked && <Check size={14} color="#0284C7" />}
                            </div>
                          );
                        })}
                      </div>
                      <span className="wdisp-field-hint" style={{ marginTop: 6, display: 'block' }}>
                        {formData.counters.length === 0
                          ? '💡 All active organization counters will be visible in the bottom counter status bar.'
                          : `✓ Display will restrict its bottom counter matrix to ${formData.counters.length} selected counter(s).`}
                      </span>
                    </div>
                  </div>
                )}

                {/* TAB 3: BRANDING & TICKER */}
                {modalTab === 'branding' && (
                  <div>
                    <div className="wdisp-form-grid-2">
                      <div className="wdisp-field-group full-width">
                        <label className="wdisp-field-label">Header Organization Title</label>
                        <input
                          type="text"
                          className="wdisp-input-control"
                          value={formData.settings.displayTitle}
                          onChange={(e) =>
                            setFormData({
                              ...formData,
                              settings: { ...formData.settings, displayTitle: e.target.value }
                            })
                          }
                          placeholder="e.g. My Organization Name"
                        />
                      </div>

                      <div className="wdisp-field-group full-width">
                        <label className="wdisp-field-label">Header Subtitle / Tagline</label>
                        <input
                          type="text"
                          className="wdisp-input-control"
                          value={formData.settings.subtitle}
                          onChange={(e) =>
                            setFormData({
                              ...formData,
                              settings: { ...formData.settings, subtitle: e.target.value }
                            })
                          }
                          placeholder="e.g. QUEUE MANAGEMENT SYSTEM"
                        />
                      </div>

                      <div className="wdisp-field-group full-width">
                        <label className="wdisp-field-label">Scrolling Announcement / Ticker Message</label>
                        <textarea
                          className="wdisp-textarea-control"
                          rows={2}
                          value={formData.settings.customMessage}
                          onChange={(e) =>
                            setFormData({
                              ...formData,
                              settings: { ...formData.settings, customMessage: e.target.value }
                            })
                          }
                          placeholder="e.g. Welcome • Please wait for your ticket number to be called • Thank you for your patience"
                        />
                      </div>

                      <div className="wdisp-field-group">
                        <label className="wdisp-field-label">Ad / Media Rotation Interval (seconds)</label>
                        <input
                          type="number"
                          min={5}
                          max={300}
                          className="wdisp-input-control"
                          value={formData.settings.adInterval}
                          onChange={(e) =>
                            setFormData({
                              ...formData,
                              settings: { ...formData.settings, adInterval: parseInt(e.target.value) || 30 }
                            })
                          }
                        />
                      </div>

                      <div className="wdisp-field-group">
                        <label className="wdisp-field-label" htmlFor="display-color-theme">Screen Visual Theme</label>
                        <select
                          id="display-color-theme"
                          className="wdisp-select-control-field"
                          value={formData.settings.colorTheme || 'navy'}
                          onChange={(e) =>
                            setFormData({
                              ...formData,
                              settings: { ...formData.settings, colorTheme: e.target.value }
                            })
                          }
                        >
                          {DISPLAY_APPEARANCE_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>{opt.label}</option>
                          ))}
                        </select>
                      </div>
                    </div>

                    {/* Toggles */}
                    <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 10, background: '#F8FAFC', padding: 12, borderRadius: 8, border: '1px solid #E2E8F0' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <div>
                          <div style={{ fontSize: 13, fontWeight: 600, color: '#0F172A', display: 'flex', alignItems: 'center', gap: 6 }}>
                            <Volume2 size={16} color="#0284C7" />
                            <span>Voice & Audio Chime Announcements</span>
                          </div>
                          <span className="wdisp-field-hint">Play voice call announcements and chimes when counter calls applicant</span>
                        </div>
                        <label className="wdisp-toggle-switch">
                          <input
                            type="checkbox"
                            checked={formData.settings.soundNotifications}
                            onChange={(e) =>
                              setFormData({
                                ...formData,
                                settings: { ...formData.settings, soundNotifications: e.target.checked }
                              })
                            }
                          />
                          <span className="wdisp-toggle-slider"></span>
                        </label>
                      </div>

                      <div style={{ height: 1, background: '#E2E8F0' }}></div>

                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <div>
                          <div style={{ fontSize: 13, fontWeight: 600, color: '#0F172A', display: 'flex', alignItems: 'center', gap: 6 }}>
                            <Sparkles size={16} color="#D97706" />
                            <span>Show Information &amp; Media Promotions Banner</span>
                          </div>
                          <span className="wdisp-field-hint">Display rotating informational slides alongside ticket callouts</span>
                        </div>
                        <label className="wdisp-toggle-switch">
                          <input
                            type="checkbox"
                            checked={formData.settings.showAds}
                            onChange={(e) =>
                              setFormData({
                                ...formData,
                                settings: { ...formData.settings, showAds: e.target.checked }
                              })
                            }
                          />
                          <span className="wdisp-toggle-slider"></span>
                        </label>
                      </div>
                    </div>
                  </div>
                )}

                {/* TAB 4: CONNECTION & LAN ACCESS */}
                {modalTab === 'connection' && (
                  <div className="wdisp-qr-container">
                    {!editingDisplay && (
                      <div style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        background: '#EFF6FF',
                        border: '1px solid #BFDBFE',
                        borderRadius: 8,
                        padding: '10px 14px',
                        marginBottom: 14,
                        color: '#1E40AF',
                        fontSize: 13,
                        textAlign: 'left',
                        width: '100%'
                      }}>
                        <Info size={18} style={{ flexShrink: 0, color: '#3B82F6' }} />
                        <div>
                          <strong>PREVIEW ONLY — Screen Not Yet Registered.</strong>
                          <div style={{ fontSize: 12, color: '#1E3A8A', marginTop: 2 }}>
                            This URL and QR code will activate upon registration. The final live connection will be confirmed once registered.
                          </div>
                        </div>
                      </div>
                    )}
                    <div style={{ textAlign: 'left', width: '100%', marginBottom: 6 }}>
                      <span className="wdisp-field-label" style={{ fontSize: 13, marginBottom: 6 }}>
                        <Globe size={15} color="#0284C7" style={{ marginRight: 4 }} />
                        {editingDisplay ? 'Direct LAN Broadcast URL' : 'Direct LAN Broadcast URL (Preview)'}
                      </span>
                      <div className="wdisp-screen-url-bar">
                        <code className="wdisp-screen-url-link">
                          {`${serverAddressUrl}/#/waiting/${formData.displayId || 'WAIT-01'}`}
                        </code>
                        <button
                          type="button"
                          className={`wdisp-btn-copy-url ${copiedStates['modal_url'] ? 'copied' : ''}`}
                          onClick={() => handleCopyLink(`${serverAddressUrl}/#/waiting/${formData.displayId || 'WAIT-01'}`, 'modal_url')}
                          title="Copy URL"
                        >
                          {copiedStates['modal_url'] ? <Check size={16} /> : <Copy size={16} />}
                        </button>
                      </div>
                    </div>

                    <div className="wdisp-qr-svg-wrap" style={{ position: 'relative' }}>
                      <QRCodeSVG
                        value={`${serverAddressUrl}/#/waiting/${formData.displayId || 'WAIT-01'}`}
                        size={140}
                        bgColor="#ffffff"
                        fgColor="#0f172a"
                        level="M"
                      />
                      {!editingDisplay && (
                        <div style={{
                          position: 'absolute',
                          bottom: 4,
                          left: '50%',
                          transform: 'translateX(-50%)',
                          background: 'rgba(15, 23, 42, 0.85)',
                          color: '#fff',
                          fontSize: 10,
                          fontWeight: 700,
                          padding: '2px 8px',
                          borderRadius: 4,
                          letterSpacing: 0.5,
                          whiteSpace: 'nowrap'
                        }}>
                          PREVIEW
                        </div>
                      )}
                    </div>

                    <div className="wdisp-qr-steps">
                      <div className="wdisp-qr-step">
                        <span className="wdisp-qr-step-num">1</span>
                        <span>Connect the TV, Amazon Firestick, or Android TV Box to the organization LAN or WiFi network.</span>
                      </div>
                      <div className="wdisp-qr-step">
                        <span className="wdisp-qr-step-num">2</span>
                        <span>Open the TV web browser (Chrome, Silk, or Android TV Browser) and navigate to the LAN URL or scan this QR Code.</span>
                      </div>
                      <div className="wdisp-qr-step">
                        <span className="wdisp-qr-step-num">3</span>
                        <span>Press <kbd style={{ background: '#E2E8F0', padding: '1px 5px', borderRadius: 4, fontWeight: 700 }}>F11</kbd> or tap fullscreen toggle to lock into kiosk mode.</span>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Modal Footer */}
              <div className="wdisp-modal-footer">
                <button
                  type="button"
                  className="wdisp-btn-modal-cancel"
                  onClick={() => !isSaving && setShowModal(false)}
                  disabled={isSaving}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="wdisp-btn-modal-confirm"
                  disabled={isSaving}
                >
                  {isSaving ? (
                    <>
                      <RefreshCw size={15} className="spin-icon" />
                      <span>Saving Display...</span>
                    </>
                  ) : editingDisplay ? (
                    <>
                      <Check size={15} />
                      <span>Save Changes</span>
                    </>
                  ) : (
                    <>
                      <Plus size={15} />
                      <span>Register Display</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* =========================================================================
          Standalone QR Code Modal
          ========================================================================= */}
      {qrModalDisplay && (
        <div className="wdisp-modal-backdrop" onClick={() => setQrModalDisplay(null)}>
          <div className="wdisp-modal-card narrow" onClick={(e) => e.stopPropagation()}>
            <div className="wdisp-modal-header">
              <div className="wdisp-modal-title-wrap">
                <div className="wdisp-modal-badge blue">
                  <QrCode size={18} />
                </div>
                <div className="wdisp-modal-text-stack">
                  <h3 className="wdisp-modal-heading">Smart TV & Tablet Link</h3>
                  <p className="wdisp-modal-subheading">Scan QR Code or copy broadcast URL</p>
                </div>
              </div>
              <button
                className="wdisp-modal-close-btn"
                onClick={() => setQrModalDisplay(null)}
                title="Close dialog"
                aria-label="Close dialog"
              >
                <X size={16} />
              </button>
            </div>

            <div className="wdisp-modal-body">
              <div className="wdisp-qr-container">
                <div className="wdisp-qr-svg-wrap">
                  <QRCodeSVG
                    value={getDisplayLink(qrModalDisplay)}
                    size={180}
                    bgColor="#ffffff"
                    fgColor="#0f172a"
                    level="H"
                  />
                </div>

                <div style={{ textAlign: 'center' }}>
                  <h4 style={{ margin: '0 0 2px 0', fontSize: 16, fontWeight: 700, color: '#0F172A' }}>
                    {qrModalDisplay.name}
                  </h4>
                  <span style={{ fontSize: 12, color: '#64748B' }}>
                    ID: {qrModalDisplay.displayId} • {qrModalDisplay.location || 'Main OPD Lobby'}
                  </span>
                </div>

                <div className="wdisp-screen-url-bar" style={{ width: '100%' }}>
                  <code className="wdisp-screen-url-link">{getDisplayLink(qrModalDisplay)}</code>
                  <button
                    className={`wdisp-btn-copy-url ${copiedStates['qr_url_copy'] ? 'copied' : ''}`}
                    onClick={() => handleCopyLink(getDisplayLink(qrModalDisplay), 'qr_url_copy')}
                    title="Copy LAN URL"
                  >
                    {copiedStates['qr_url_copy'] ? <Check size={16} /> : <Copy size={16} />}
                  </button>
                </div>

                <div className="wdisp-qr-steps">
                  <div className="wdisp-qr-step">
                    <span className="wdisp-qr-step-num">1</span>
                    <span>Connect smart TV or tablet to the organization WiFi or LAN.</span>
                  </div>
                  <div className="wdisp-qr-step">
                    <span className="wdisp-qr-step-num">2</span>
                    <span>Scan this QR code with the TV browser or camera.</span>
                  </div>
                  <div className="wdisp-qr-step">
                    <span className="wdisp-qr-step-num">3</span>
                    <span>The display connects to live queue broadcasts automatically.</span>
                  </div>
                </div>
              </div>
            </div>

            <div className="wdisp-modal-footer">
              <button
                type="button"
                className="wdisp-btn-modal-cancel"
                onClick={() => setQrModalDisplay(null)}
              >
                Close
              </button>
              <button
                type="button"
                className="wdisp-btn-modal-confirm"
                onClick={() => {
                  handleOpenDisplayDevice(qrModalDisplay);
                  setQrModalDisplay(null);
                }}
              >
                <ExternalLink size={14} />
                <span>Open Screen Now</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =========================================================================
          Delete Confirmation Dialog
          ========================================================================= */}
      {displayToDelete && (
        <div className="wdisp-modal-backdrop" onClick={() => !isDeleting && setDisplayToDelete(null)}>
          <div className="wdisp-modal-card narrow" onClick={(e) => e.stopPropagation()}>
            <div className="wdisp-modal-header">
              <div className="wdisp-modal-title-wrap">
                <div className="wdisp-modal-badge red">
                  <AlertTriangle size={18} />
                </div>
                <div className="wdisp-modal-text-stack">
                  <h3 className="wdisp-modal-heading">Deactivate Waiting Display</h3>
                  <p className="wdisp-modal-subheading">Confirm removal of screen device</p>
                </div>
              </div>
              <button
                className="wdisp-modal-close-btn"
                onClick={() => !isDeleting && setDisplayToDelete(null)}
                title="Close dialog"
                aria-label="Close dialog"
              >
                <X size={16} />
              </button>
            </div>

            <div className="wdisp-modal-body">
              <p className="wdisp-confirm-msg">
                Are you sure you want to deactivate and remove Display <strong>"{displayToDelete.name}"</strong> ({displayToDelete.displayId})?
              </p>
              <ul className="wdisp-impact-list">
                <li>Connected TV screens streaming this display URL will be disconnected.</li>
                <li>Display configuration and branding preferences will be archived.</li>
                <li>This action can be reversed by re-registering the same display ID.</li>
              </ul>
            </div>

            <div className="wdisp-modal-footer">
              <button
                type="button"
                className="wdisp-btn-modal-cancel"
                onClick={() => !isDeleting && setDisplayToDelete(null)}
                disabled={isDeleting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="wdisp-btn-modal-confirm danger"
                onClick={handleConfirmDelete}
                disabled={isDeleting}
              >
                {isDeleting ? (
                  <>
                    <RefreshCw size={14} className="spin-icon" />
                    <span>Removing...</span>
                  </>
                ) : (
                  <>
                    <Trash2 size={14} />
                    <span>Confirm Deactivation</span>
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

export default DisplayManagement;
