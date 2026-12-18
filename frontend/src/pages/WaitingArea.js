import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useParams } from 'react-router-dom';
import { 
  Maximize2, 
  Minimize2, 
  Users, 
  CheckCircle2, 
  Clock, 
  Volume2, 
  VolumeX,
  Building2,
  AlertTriangle,
  Tv
} from 'lucide-react';
import { useSocket } from '../context/SocketContext';
import { useSettings } from '../context/SettingsContext';
import { useVoiceService, universalVoiceService } from '../services/voiceService';
import { departmentService } from '../services/departmentService';
import { ticketService } from '../services/ticketService';
import { displayService } from '../services/displayService';
import UniversalDisplayLayout from '../components/UniversalDisplayLayout';
import { normalizeDisplayAppearance } from '../utils/appearanceStorage';
import { useDeviceConnectionKeepalive } from '../hooks/useDeviceConnectionKeepalive';
import { useTranslation } from '../utils/i18n';
import '../styles/WaitingArea.css';

const WaitingArea = () => {
  const { displayId } = useParams();
  const socket = useSocket();
  const { ensureConnected } = socket;
  const { settings } = useSettings();
  const { t, dir, resolveLocalizedName } = useTranslation(settings?.waitingScreen?.language || settings?.language);
  const { voiceService, voiceStatus, queueInfo, processAnnouncement, addAnnouncementListener } = useVoiceService();

  // Resolve registered display identity from:
  // 1. Route params (:displayId)
  // 2. Query string (?displayId=, ?id=, ?screenId=)
  // 3. Validated session/local storage
  // Never default unidentified displays to WAIT-01 or an arbitrary active display.
  const resolveDisplayId = () => {
    if (displayId && typeof displayId === 'string' && displayId.trim()) {
      const clean = displayId.trim();
      try {
        if (typeof window !== 'undefined' && window.sessionStorage) {
          window.sessionStorage.setItem('qms_registered_display_id', clean);
        }
      } catch (_) {}
      return clean;
    }
    if (typeof window !== 'undefined') {
      try {
        const queryParams = new URLSearchParams(window.location.search || '');
        const qId = queryParams.get('displayId') || queryParams.get('id') || queryParams.get('screenId');
        if (qId && qId.trim()) {
          const clean = qId.trim();
          if (window.sessionStorage) window.sessionStorage.setItem('qms_registered_display_id', clean);
          return clean;
        }
        const stored = (window.sessionStorage && window.sessionStorage.getItem('qms_registered_display_id'))
          || (window.localStorage && window.localStorage.getItem('qms_registered_display_id'));
        if (stored && stored.trim()) {
          return stored.trim();
        }
      } catch (_) {}
    }
    return null;
  };

  const effectiveDisplayId = resolveDisplayId();
  const screenRoomId = effectiveDisplayId || null;
  
  // State variables
  const [currentTime, setCurrentTime] = useState(new Date());
  const [, setLastUpdate] = useState(new Date());
  const [, setTimeSinceLastUpdate] = useState(0);
  const [, setLoading] = useState(false);
  const [adIndex, setAdIndex] = useState(0);
  const [departments, setDepartments] = useState([]);
  const [queueData, setQueueData] = useState({});
  const [counters, setCounters] = useState([]);
  const [, setActiveCounters] = useState([]);

  // Display configuration & Real-time ticket lists
  const [displayConfig, setDisplayConfig] = useState(null);
  const [activeCalledTicket, setActiveCalledTicket] = useState(null);
  const [nextInQueueTickets, setNextInQueueTickets] = useState([]);
  const [recentlyServedTickets, setRecentlyServedTickets] = useState([]);
  
  const [displayNotFound, setDisplayNotFound] = useState(false);
  const [displayErrorMessage, setDisplayErrorMessage] = useState('');
  const loadSeqRef = useRef(0);
  const counterSeqRef = useRef(0);
  const displayNotFoundRef = useRef(false);
  displayNotFoundRef.current = displayNotFound;
  const displayConfigRetryRef = useRef(0);
  const lastSocketEventTimeRef = useRef(0);
  
  // Fullscreen state
  const [isFullscreen, setIsFullscreen] = useState(typeof document !== 'undefined' ? Boolean(document.fullscreenElement) : false);
  
  // Voice announcement state
  const [, setShowVoiceStatus] = useState(false);
  const [, setCentralizedStatus] = useState('connecting');
  
  // Logo error state
  const [logoError, setLogoError] = useState(false);
  
  // Announcement flash state (computed after settings resolve below)
  const announcementTimeoutRef = useRef(null);

  // QMS-009: Audio activation & readiness state
  const [audioActivationSuccess, setAudioActivationSuccess] = useState(false);

  // Proactively check browser autoplay capability and English voice availability on startup
  useEffect(() => {
    if (voiceService && typeof voiceService.checkAutoplayCapability === 'function') {
      voiceService.checkAutoplayCapability().catch(() => {});
    }
    if (voiceService && typeof voiceService.refreshEnglishVoiceStatus === 'function') {
      voiceService.refreshEnglishVoiceStatus();
    }
  }, [voiceService]);

  // Paused, deleted, or unknown displays must never keep playing or queueing announcements
  const isDisplayInactive = displayNotFound || displayConfig?.enabled === false || displayConfig?.status === 'deleted';
  useEffect(() => {
    if (isDisplayInactive && voiceService && typeof voiceService.stopAllAudio === 'function') {
      voiceService.stopAllAudio();
    }
  }, [isDisplayInactive, voiceService]);

  // Handle explicit user gesture to unlock audio pipeline
  const handleEnableAudio = useCallback(async () => {
    if (voiceService && typeof voiceService.unlockAudioPipeline === 'function') {
      try {
        const res = await voiceService.unlockAudioPipeline();
        if (res && res.success) {
          setAudioActivationSuccess(true);
          setTimeout(() => setAudioActivationSuccess(false), 5000);
        }
      } catch (err) {
        console.error('Failed to enable audio announcements:', err);
      }
    }
  }, [voiceService]);

  // Fullscreen toggle callback
  const toggleFullscreen = useCallback(() => {
    if (typeof document === 'undefined') return;
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(err => {
        console.warn('Fullscreen request notice:', err.message);
      });
    } else {
      if (document.exitFullscreen) {
        document.exitFullscreen().catch(err => {
          console.warn('Exit fullscreen notice:', err.message);
        });
      }
    }
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const handleFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    const handleKeyDown = (e) => {
      if (e.key === 'f' || e.key === 'F') {
        if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
        e.preventDefault();
        toggleFullscreen();
      }
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [toggleFullscreen]);

  // Event deduplication map
  const lastHandledEventsRef = useRef(new Map());

  // Timer references
  const timeIntervalRef = useRef(null);
  const updateIntervalRef = useRef(null);
  const adIntervalRef = useRef(null);
  const autoUpdateRef = useRef(null);
  const voiceStatusRef = useRef(null);

  // Get theme settings
  const themeConfig = settings?.themes || {};
  const textFontFamily = themeConfig.fontFamily || 'Inter, sans-serif';

  // Get organization info
  const hospitalTitle = settings?.hospitalName || 'Queue Management System';
  const hospitalLogoRaw = settings?.hospitalLogo || '';
  const baseUrl = typeof window !== 'undefined' 
    ? (window.__QMS_CONFIG__?.SOCKET_URL || `${window.location.protocol}//${window.location.host}`)
    : (process.env.REACT_APP_SOCKET_URL || 'http://localhost:5200');
  const hospitalLogoImage = hospitalLogoRaw 
    ? (hospitalLogoRaw.startsWith('http') 
        ? hospitalLogoRaw 
        : `${baseUrl}${hospitalLogoRaw}`)
    : '';

  // Get display-specific or global waiting screen settings
  const dispSettings = displayConfig?.settings || {};
  const waitingSettings = settings?.waitingScreen || {};

  const isUniversalMode = displayConfig?.settings?.layout === 'universal' || (displayConfig?.type === 'universal' && displayConfig?.settings?.layout !== 'standard');
  const isDisplayEnabled = displayConfig?.enabled !== false;
  const screenTheme = normalizeDisplayAppearance(dispSettings.colorTheme) || normalizeDisplayAppearance(dispSettings.theme) || undefined;
  const showAds = dispSettings.showAds !== undefined ? dispSettings.showAds : (waitingSettings.showAds !== false);
  // Queue Settings master switches gate every waiting display (per-display mute still applies)
  const globalSoundEnabled = settings?.soundNotifications !== false;
  const visualAnnouncementsEnabled = settings?.displayAnnouncements !== false;
  const soundNotifications = globalSoundEnabled && (isUniversalMode
    ? dispSettings.soundNotifications === true
    : (dispSettings.soundNotifications !== undefined ? dispSettings.soundNotifications : (waitingSettings.soundNotifications !== false)));
  // Queue Settings → Waiting Screen Announcements can suppress visual flash independently
  const isAnnouncing = Boolean(voiceStatus?.isAnnouncing) && visualAnnouncementsEnabled;
  const customMessage = dispSettings.customMessage || waitingSettings.customMessage || '';
  const displayTitle = dispSettings.displayTitle || waitingSettings.displayTitle || hospitalTitle || displayConfig?.name || 'Queue Management System';
  const displaySubtitle = dispSettings.subtitle || waitingSettings.subtitle || 'QUEUE MANAGEMENT SYSTEM';
  const showClockDate = dispSettings.showClockDate !== undefined ? dispSettings.showClockDate : (waitingSettings.showClockDate !== false);
  const showBranding = dispSettings.showBranding !== undefined ? dispSettings.showBranding : (waitingSettings.showBranding !== false);
  const showCurrentTicket = dispSettings.showCurrentTicket !== undefined ? dispSettings.showCurrentTicket : (waitingSettings.showCurrentTicket !== false);
  const showWaitingQueue = dispSettings.showWaitingQueue !== undefined ? dispSettings.showWaitingQueue : (waitingSettings.showWaitingQueue !== false);

  const safeStr = (val, fallback = '') => {
    if (val === null || val === undefined) return fallback;
    if (typeof val === 'string') return val;
    if (typeof val === 'number') return String(val);
    if (typeof val === 'object') {
      return val.name || val.title || val.label || val.ticketNumber || val.code || fallback;
    }
    return String(val);
  };

  // Get advertisements from settings
  const advertisements = settings?.advertisements || [];

  // Active state refs to allow socket event handlers to access current state without recreating listeners
  const displayConfigRef = useRef(displayConfig);
  const countersRef = useRef(counters);
  const departmentsRef = useRef(departments);
  const settingsRef = useRef(settings);
  const activeCalledTicketRef = useRef(activeCalledTicket);

  displayConfigRef.current = displayConfig;
  countersRef.current = counters;
  departmentsRef.current = departments;
  settingsRef.current = settings;
  activeCalledTicketRef.current = activeCalledTicket;

  const processAnnouncementRef = useRef(processAnnouncement);
  processAnnouncementRef.current = processAnnouncement;

  // Helper: check if a ticket / counter matches this display's filters
  const matchesDisplayFilters = useCallback((ticket, counter) => {
    const config = displayConfigRef.current;
    if (!config) return true;

    // Disabled, deleted, or missing displays must NEVER match any tickets or live activity
    if (config.enabled === false || config.is_deleted === true || config.status === 'deleted') {
      return false;
    }

    // In Universal mode, ALWAYS accept all active departments and counters
    const isUniversal = config.settings?.layout === 'universal' || (config.type === 'universal' && config.settings?.layout !== 'standard');
    if (isUniversal) return true;

    // Check department filter
    const assignedDepts = Array.isArray(config.departments) ? config.departments : [];
    if (assignedDepts.length > 0 && ticket) {
      const ticketDeptId = ticket.department_id || ticket.departmentId || ticket.department?._id || ticket.department?.id || (typeof ticket.department === 'string' ? ticket.department : null);
      const deptMatches = assignedDepts.some(d => {
        const dId = typeof d === 'object' ? (d._id || d.id) : d;
        return String(dId) === String(ticketDeptId);
      });
      if (!deptMatches) return false;
    }

    // Check counter filter
    const assignedCounters = Array.isArray(config.counters) ? config.counters : [];
    if (assignedCounters.length > 0 && counter) {
      const counterId = counter._id || counter.id || counter;
      const counterMatches = assignedCounters.some(c => {
        const cId = typeof c === 'object' ? (c._id || c.id) : c;
        return String(cId) === String(counterId);
      });
      if (!counterMatches) return false;
    }

    return true;
  }, []);

  const matchesDisplayFiltersRef = useRef(matchesDisplayFilters);
  matchesDisplayFiltersRef.current = matchesDisplayFilters;

  // Sort counters: Busy counters first, then by counter number
  const sortCountersByStatus = (countersData) => {
    if (!Array.isArray(countersData)) return [];
    return [...countersData].sort((a, b) => {
      if (a.status === 'busy' && b.status !== 'busy') return -1;
      if (a.status !== 'busy' && b.status === 'busy') return 1;
      return (a.counterNumber || 0) - (b.counterNumber || 0);
    });
  };

  const updateActiveCounters = (countersData) => {
    if (!countersData || !Array.isArray(countersData)) {
      setActiveCounters([]);
      return;
    }
    const activeList = countersData.filter(counter => counter.status === 'active' || counter.status === 'busy');
    setActiveCounters(activeList);
  };

  const loadDisplayConfig = useCallback(async () => {
    if (!effectiveDisplayId) {
      setDisplayNotFound(true);
      setDisplayErrorMessage('Unregistered Display Screen: This screen has not been linked to a registered display identity. Please launch this display using its assigned display link (e.g., /#/waiting/:displayId).');
      setDisplayConfig(null);
      return;
    }
    try {
      const config = await displayService.getDisplay(effectiveDisplayId);
      if (config) {
        displayConfigRetryRef.current = 0;
        setDisplayConfig(config);
        setDisplayNotFound(false);
        if (config.enabled === false) {
          setDisplayErrorMessage(`Display screen "${config.displayId || effectiveDisplayId}" is currently disabled.`);
        }
      } else {
        setDisplayNotFound(true);
        setDisplayErrorMessage(`Display screen "${effectiveDisplayId}" is not registered or has been removed.`);
        setDisplayConfig(null);
      }
    } catch (e) {
      const status = e?.response?.status || e?.status || e?.statusCode;
      const msg = String(e?.response?.data?.message || e?.message || '');
      const transient = status >= 500 || status === 408 || status === 429
        || /reconnecting|temporarily unavailable|network|timeout|failed to fetch|ECONN|socket/i.test(msg);
      const missing = !transient && (
        status === 404
        || e?.code === 'DISPLAY_NOT_FOUND'
        || /not registered|has been removed|not found/i.test(msg)
      );
      if (missing) {
        console.error('Display config missing:', msg);
        setDisplayNotFound(true);
        setDisplayConfig(null);
        setDisplayErrorMessage(msg || `Display screen "${effectiveDisplayId}" is not registered or has been removed.`);
        return;
      }
      console.warn('Transient display config load failed; keeping the current screen:', msg);
      if (displayConfigRetryRef.current < 5) {
        const attempt = ++displayConfigRetryRef.current;
        setTimeout(() => { loadDisplayConfig(); }, 1200 * attempt);
      }
    }
  }, [effectiveDisplayId]);

  const loadDepartments = useCallback(async () => {
    try {
      const departmentsData = await departmentService.getDepartments();
      const activeDepartments = Array.isArray(departmentsData) ? departmentsData.filter(dept => dept.active !== false) : [];
      setDepartments(activeDepartments);
    } catch (error) {
      console.error('Error loading departments:', error);
    }
  }, []);

  const loadCounters = useCallback(async () => {
    const currentSeq = ++counterSeqRef.current;
    try {
      // Use the scoped, sanitized public display payload (authoritative now-serving set, no PII)
      if (!displayId) {
        if (currentSeq === counterSeqRef.current) {
          setCounters([]);
          updateActiveCounters([]);
        }
        return;
      }
      const targetId = displayId;
      const liveData = await displayService.getDisplayData(targetId);
      if (currentSeq !== counterSeqRef.current) {
        return; // Delayed response superseded by a newer request
      }
      const countersData = Array.isArray(liveData?.counters) ? liveData.counters : [];
      const scopedCounters = countersData.filter(c => matchesDisplayFiltersRef.current(
        { department_id: c.departmentId || c.department?.id || c.department?._id },
        c
      ));
      const sortedCounters = sortCountersByStatus(scopedCounters);
      setCounters(sortedCounters);
      updateActiveCounters(sortedCounters);

      // Check if any in-scope counter has a currently active ticket
      const busyCounterWithTicket = sortedCounters.find(c => (c.status === 'busy' || c.status === 'serving') && c.currentTicket);
      if (busyCounterWithTicket && busyCounterWithTicket.currentTicket) {
        const t = busyCounterWithTicket.currentTicket;
        setActiveCalledTicket(prev => {
          if (!prev) {
            return {
              ticketNumber: t.ticketNumber || t.ticket_number || t.number || safeStr(t),
              counterNumber: busyCounterWithTicket.counterNumber || busyCounterWithTicket.counter_number || 1,
              counterId: busyCounterWithTicket._id || busyCounterWithTicket.id,
              departmentName: t.department?.name || busyCounterWithTicket.department?.name || 'General',
              calledAt: t.calledAt || new Date(),
              isRecall: t.isRecall || false
            };
          }
          return prev;
        });
      }
    } catch (error) {
      console.warn('⚠️ Transient error loading counters (preserving cached display state):', error?.message || error);
      // Preserve existing cached counters and active counters rather than blanking display to zero
    }
  }, [displayId]);

  const loadQueueData = useCallback(async () => {
    const currentSeq = ++loadSeqRef.current;
    const reqStart = Date.now();
    try {
      if (!displayId) {
        setDisplayNotFound(true);
        setDisplayErrorMessage('This waiting display link is missing a device identity.');
        return;
      }
      const targetId = displayId;
      const liveData = await displayService.getDisplayData(targetId);

      // Guard: Delayed REST response must not overwrite newer state
      if (currentSeq !== loadSeqRef.current) {
        console.log(`⏱️ Discarded delayed REST response #${currentSeq} (superseded by #${loadSeqRef.current})`);
        return;
      }

      if (liveData && (liveData.notFound || liveData.error === 'DISPLAY_NOT_FOUND')) {
        setDisplayNotFound(true);
        setDisplayErrorMessage(liveData.message || `Display screen "${targetId}" is not registered or has been removed.`);
        return;
      }

      if (liveData && liveData.display) {
        setDisplayConfig(liveData.display);
        setDisplayNotFound(false);
      }

      // If display is disabled, clear live tickets
      if (liveData?.display?.enabled === false) {
        setActiveCalledTicket(null);
        setRecentlyServedTickets([]);
        return;
      }

      // Only update tickets if no real-time socket event occurred while request was in-flight
      const isSocketStateNewer = lastSocketEventTimeRef.current > reqStart;

      if (liveData && Array.isArray(liveData.currentTickets)) {
        const filteredTickets = liveData.currentTickets.filter(t => matchesDisplayFiltersRef.current(t, t.assignedCounter));
        setRecentlyServedTickets(filteredTickets);
        const topTicket = filteredTickets[0];
        if (!isSocketStateNewer && topTicket && (!activeCalledTicketRef.current || topTicket.ticketNumber !== activeCalledTicketRef.current.ticketNumber)) {
          setActiveCalledTicket({
            ticketNumber: topTicket.ticketNumber || topTicket.ticket_number || topTicket.number,
            counterNumber: topTicket.assignedCounter?.counterNumber || topTicket.assignedCounter?.counter_number || topTicket.assignedCounterNumber || topTicket.assigned_counter_number || 1,
            counterId: topTicket.assignedCounter?._id || topTicket.assignedCounter?.id || topTicket.assignedCounter,
            departmentName: topTicket.department?.name || 'General',
            calledAt: topTicket.calledAt || new Date(),
            isRecall: topTicket.isRecall || false
          });
        } else if (!isSocketStateNewer && filteredTickets.length === 0) {
          const isRecentSocketCall = (Date.now() - (lastSocketEventTimeRef.current || 0)) < 10000;
          if (!isRecentSocketCall || !activeCalledTicketRef.current) {
            setActiveCalledTicket(null);
          }
        }
      }

      // Update counters if provided and not superseded by socket
      const isRecentSocketCall = (Date.now() - (lastSocketEventTimeRef.current || 0)) < 10000;
      if (!isSocketStateNewer && liveData && Array.isArray(liveData.counters)) {
        let incomingCounters = liveData.counters;
        if (isRecentSocketCall && activeCalledTicketRef.current) {
          const activeCId = activeCalledTicketRef.current.counterId;
          const exists = incomingCounters.some(c => String(c._id || c.id) === String(activeCId) && c.status === 'busy');
          if (!exists && countersRef.current?.length > 0) {
            incomingCounters = countersRef.current;
          }
        }
        const sortedCounters = sortCountersByStatus(incomingCounters);
        setCounters(sortedCounters);
        updateActiveCounters(sortedCounters);
      }

      const queueStats = await ticketService.getQueueStats().catch(() => []);
      const allWaiting = [];
      const newQueueData = {};

      if (Array.isArray(queueStats)) {
        queueStats.forEach(stat => {
          if (Array.isArray(stat.waitingTickets)) {
            stat.waitingTickets.forEach(t => {
              allWaiting.push({
                ...t,
                deptName: stat.departmentName || t.department?.name || 'General'
              });
            });
          }
        });
      }

      setNextInQueueTickets(allWaiting.slice(0, 10));

      const currentDepts = departmentsRef.current || [];
      const currentCounters = countersRef.current || [];

      currentDepts.forEach(dept => {
        const deptId = dept._id || dept.id;
        const deptStats = Array.isArray(queueStats) ? (queueStats.find(stat => (stat.departmentId === deptId || stat.departmentId === dept.id)) || {}) : {};
        const waitingTickets = deptStats.waitingTickets || [];
        const servedToday = deptStats.servedToday || 0;
        
        const deptCounters = currentCounters.filter(counter => {
          const cDeptId = counter.department?._id || counter.department?.id || counter.department;
          return (cDeptId === deptId) && (counter.status === 'active' || counter.status === 'busy');
        });
        
        const currentTicket = currentCounters.find(counter => {
          const cDeptId = counter.department?._id || counter.department?.id || counter.department;
          return (cDeptId === deptId) && counter.currentTicket;
        })?.currentTicket;

        newQueueData[deptId] = {
          waitingCount: waitingTickets.length,
          servedToday: servedToday,
          avgWaitTime: dept.estimatedWaitTime || 15,
          activeCounters: deptCounters.length,
          currentTicket: currentTicket,
          waitingTickets: waitingTickets
        };
      });
      
      setQueueData(newQueueData);
    } catch (error) {
      console.error('Error loading queue data from database:', error);
      if (error?.response?.status === 404 || error?.status === 404 || error?.statusCode === 404 || error?.code === 'DISPLAY_NOT_FOUND' || error?.message?.includes('not found')) {
        setDisplayNotFound(true);
        setDisplayErrorMessage(error?.response?.data?.message || error?.message || `Display screen "${effectiveDisplayId}" is not registered or has been removed.`);
      }
    }
  }, [effectiveDisplayId]);

  const loadInitialData = useCallback(async () => {
    if (!effectiveDisplayId) {
      setDisplayNotFound(true);
      setDisplayErrorMessage('Unregistered Display Screen: This screen has not been linked to a registered display identity. Please launch this display using its assigned display link (e.g., /#/waiting/:displayId).');
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      await loadDisplayConfig();
      await loadDepartments();
      await loadCounters();
      await loadQueueData();
      setLastUpdate(new Date());
      setTimeSinceLastUpdate(0);
    } catch (error) {
      console.error('Error loading initial data:', error);
    } finally {
      setLoading(false);
    }
  }, [effectiveDisplayId, loadDisplayConfig, loadDepartments, loadCounters, loadQueueData]);

  const loadInitialDataRef = useRef(loadInitialData);
  loadInitialDataRef.current = loadInitialData;
  const loadDepartmentsRef = useRef(loadDepartments);
  loadDepartmentsRef.current = loadDepartments;
  const loadCountersRef = useRef(loadCounters);
  loadCountersRef.current = loadCounters;
  const loadQueueDataRef = useRef(loadQueueData);
  loadQueueDataRef.current = loadQueueData;
  const loadDisplayConfigRef = useRef(loadDisplayConfig);
  loadDisplayConfigRef.current = loadDisplayConfig;

  useDeviceConnectionKeepalive({
    bindingKey: screenRoomId ? `waiting:${screenRoomId}` : null,
    joinEvent: 'join-waiting-screen',
    joinPayload: screenRoomId,
    heartbeatEvent: 'display-heartbeat',
    heartbeatPayload: screenRoomId,
    enableWakeLock: true,
    onRestored: async () => {
      if (screenRoomId && socket?.socket?.connected) {
        socket.socket.emit('join-display', screenRoomId);
        socket.socket.emit('waiting-screen-ready', { screenId: screenRoomId, timestamp: new Date() });
      } else if (screenRoomId && socket?.emit) {
        socket.emit('join-display', screenRoomId);
        socket.emit('waiting-screen-ready', { screenId: screenRoomId, timestamp: new Date() });
      }
      if (loadInitialDataRef.current) loadInitialDataRef.current();
    },
  });

  // Voice service settings sync
  useEffect(() => {
    if (socket) {
      voiceService.setSocket(socket);
    }
  }, [socket, voiceService]);

  useEffect(() => {
    const voiceSettings = settings?.voiceSettings || {};
    const langRaw = voiceSettings.language || settings?.language || 'urdu';
    const language =
      String(langRaw).toLowerCase() === 'en' || String(langRaw).toLowerCase() === 'english'
        ? 'english'
        : String(langRaw).toLowerCase() === 'both' || String(langRaw).toLowerCase() === 'bilingual'
          ? 'both'
          : String(langRaw).toLowerCase() === 'ur' || String(langRaw).toLowerCase() === 'urdu'
            ? 'urdu'
            : (String(langRaw).toLowerCase() || 'urdu');
    voiceService.updateSettings({
      soundNotifications: soundNotifications,
      autoPlay: voiceSettings.autoPlay !== false,
      voiceVolume: typeof voiceSettings.volume === 'number' ? voiceSettings.volume : 1.0,
      voiceRate: typeof voiceSettings.rate === 'number' ? voiceSettings.rate : 0.85,
      voicePitch: typeof voiceSettings.pitch === 'number' ? voiceSettings.pitch : 1.1,
      language
    });
  }, [soundNotifications, voiceService, settings?.voiceSettings, settings?.language]);

  const prevSoundNotificationsRef = useRef(soundNotifications);
  useEffect(() => {
    if (prevSoundNotificationsRef.current && !soundNotifications) {
      console.log('🔇 Announcements transitioned to muted: stopping all audio and clearing queue');
      if (universalVoiceService && typeof universalVoiceService.stopAllAudio === 'function') {
        universalVoiceService.stopAllAudio();
      }
      if (voiceService && typeof voiceService.stopAllAudio === 'function') {
        voiceService.stopAllAudio();
      }
    }
    prevSoundNotificationsRef.current = soundNotifications;
  }, [soundNotifications, voiceService]);

  useEffect(() => {
    if (voiceStatus.isSpeaking || voiceStatus.isProcessingQueue || queueInfo.queueLength > 0) {
      setShowVoiceStatus(true);
      if (voiceStatusRef.current) {
        clearTimeout(voiceStatusRef.current);
      }
      voiceStatusRef.current = setTimeout(() => {
        setShowVoiceStatus(false);
      }, 5000);
    }
  }, [voiceStatus.isSpeaking, voiceStatus.isProcessingQueue, queueInfo.queueLength]);

  const cleanupIntervals = () => {
    if (timeIntervalRef.current) clearInterval(timeIntervalRef.current);
    if (updateIntervalRef.current) clearInterval(updateIntervalRef.current);
    if (adIntervalRef.current) clearTimeout(adIntervalRef.current);
    if (autoUpdateRef.current) clearInterval(autoUpdateRef.current);
    if (voiceStatusRef.current) clearTimeout(voiceStatusRef.current);
    if (announcementTimeoutRef.current) clearTimeout(announcementTimeoutRef.current);
  };

  // Main lifecycle & Socket listeners - stable initialization
  useEffect(() => {
    loadInitialDataRef.current();

    // Apply theme settings
    document.body.style.fontFamily = textFontFamily;

    // Set up intervals
    timeIntervalRef.current = setInterval(() => {
      setCurrentTime(new Date());
    }, 1000);

    autoUpdateRef.current = setInterval(() => {
      loadCountersRef.current();
      loadQueueDataRef.current();
      setLastUpdate(new Date());
    }, 30000);

    updateIntervalRef.current = setInterval(() => {
      setTimeSinceLastUpdate(prev => prev + 1);
    }, 1000);

    if (!socket) return cleanupIntervals;

    // Only subscribe when this URL identifies a concrete display — never join WAIT-01 as a fallback
    // Heartbeat + wake lock + resume rejoin handled by useDeviceConnectionKeepalive
    if (screenRoomId) {
      socket.emit('join-waiting-screen', screenRoomId);
      socket.emit('join-display', screenRoomId);
      socket.emit('waiting-screen-ready', { screenId: screenRoomId, timestamp: new Date() });
    }

    const onDisplayUnavailable = (payload) => {
      setDisplayNotFound(true);
      setDisplayConfig(null);
      setDisplayErrorMessage(payload?.message || 'This waiting display is unavailable.');
    };
    socket.on('display-unavailable', onDisplayUnavailable);

    const handleConnect = () => {
      console.log('🔄 Socket connected/reconnected: re-joining waiting screen and refreshing data');
      if (screenRoomId) {
        socket.emit('join-waiting-screen', screenRoomId);
        socket.emit('join-display', screenRoomId);
        socket.emit('waiting-screen-ready', { screenId: screenRoomId, timestamp: new Date() });
      }
      setCentralizedStatus('connected');
      loadInitialDataRef.current();
    };

    const handleDisconnect = () => {
      console.log('⚠️ Socket disconnected from server — reconnecting');
      setCentralizedStatus('reconnecting');
      if (typeof ensureConnected === 'function') {
        ensureConnected({ reason: 'waiting-disconnect', maxAttempts: 5 }).catch(() => {});
      }
    };

    const handleCentralizedReady = () => {
      setCentralizedStatus('connected');
    };

    // Voice announcement handling with department and counter routing
    const handleVoiceAnnouncement = (data) => {
      if (!data) return;

      const config = displayConfigRef.current;
      // Disabled, deleted, or missing displays must NEVER play announcements
      if (config && (config.enabled === false || config.is_deleted === true || config.status === 'deleted')) {
        console.log(`🔇 Audio suppressed: Display is disabled or deleted`);
        return;
      }
      if (displayNotFoundRef.current) {
        return;
      }

      // Filter against display department and counter restrictions
      const isUniversal = config?.settings?.layout === 'universal' || (config?.type === 'universal' && config?.settings?.layout !== 'standard');
      const globalAudioOn = settingsRef.current?.soundNotifications !== false;
      const soundEnabled = globalAudioOn && (isUniversal
        ? config?.settings?.soundNotifications !== false
        : (config?.settings?.soundNotifications !== false && waitingSettings.soundNotifications !== false));
      if (!soundEnabled) {
        console.log(`🔇 Audio routing: Announcements muted for this display (${config?.displayId || displayId}); dropping announcement`);
        return;
      }

      if (config && !isUniversal) {
        // Department routing check
        const assignedDepts = Array.isArray(config.departments) ? config.departments : [];
        let resolvedDeptId = data.departmentId || data.department_id;
        if (!resolvedDeptId && data.department) {
          resolvedDeptId = typeof data.department === 'object'
            ? (data.department._id || data.department.id)
            : data.department;
        }
        if (!resolvedDeptId && (data.counterId || data.counter_id)) {
          const targetCounterId = data.counterId || data.counter_id;
          const matchedCounter = (countersRef.current || []).find(c =>
            String(c._id || c.id) === String(targetCounterId)
          );
          if (matchedCounter) {
            resolvedDeptId = matchedCounter.departmentId || matchedCounter.department_id;
          }
        }
        if (!resolvedDeptId && data.ticketNumber && Array.isArray(departmentsRef.current)) {
          const matchedDept = (departmentsRef.current || []).find(d => {
            const prefix = d.prefix || d.code;
            return prefix && String(data.ticketNumber).toUpperCase().startsWith(String(prefix).toUpperCase());
          });
          if (matchedDept) {
            resolvedDeptId = matchedDept._id || matchedDept.id;
          }
        }

        if (assignedDepts.length > 0) {
          if (!resolvedDeptId) {
            console.log(`🔇 Audio routing: Announcement for Ticket ${data.ticketNumber} has unresolvable department; suppressed for scoped display`);
            return;
          }

          const deptMatches = assignedDepts.some(d => {
            const dId = typeof d === 'object' ? (d._id || d.id) : d;
            return String(dId) === String(resolvedDeptId);
          });
          if (!deptMatches) {
            console.log(`🔇 Audio routing: Announcement for Ticket ${data.ticketNumber} (Dept: ${resolvedDeptId}) suppressed for this display`);
            return;
          }
        }

        // Counter routing check
        const assignedCounters = Array.isArray(config.counters) ? config.counters : [];
        if (assignedCounters.length > 0) {
          let resolvedCounterId = data.counterId || data.counter_id;
          if (!resolvedCounterId && data.counterNumber) {
            const matchedCounter = (countersRef.current || []).find(c =>
              Number(c.counterNumber) === Number(data.counterNumber) &&
              (!resolvedDeptId || String(c.departmentId || c.department_id) === String(resolvedDeptId))
            );
            if (matchedCounter) {
              resolvedCounterId = matchedCounter._id || matchedCounter.id;
            }
          }

          if (!resolvedCounterId) {
            console.log(`🔇 Audio routing: Announcement for Ticket ${data.ticketNumber} has unresolvable counter; suppressed for counter-scoped display`);
            return;
          }

          const counterMatches = assignedCounters.some(c => {
            const cId = typeof c === 'object' ? (c._id || c.id) : c;
            return String(cId) === String(resolvedCounterId);
          });
          if (!counterMatches) {
            console.log(`🔇 Audio routing: Announcement for Ticket ${data.ticketNumber} (Counter: ${resolvedCounterId}) suppressed for this display`);
            return;
          }
        }
      }

      // Deduplicate by unique announcement event ID only.
      // Intentional Recall always carries a fresh announcementId — never suppress those.
      // Without an ID, use a short debounce only (do not key solely on ticket+counter+call/recall).
      const voiceEventId = data.announcementId || data.attentionEventId || data.id || null;
      const nowVoice = Date.now();
      if (voiceEventId) {
        const voiceDedupKey = `voice_${voiceEventId}`;
        const lastVoiceHandled = lastHandledEventsRef.current.get(voiceDedupKey);
        if (lastVoiceHandled && (nowVoice - lastVoiceHandled < 15000)) {
          console.log(`🔇 Duplicate voice announcement suppressed: ${voiceDedupKey}`);
          return;
        }
        lastHandledEventsRef.current.set(voiceDedupKey, nowVoice);
      } else {
        const fallbackKey = `voice_fallback_${data.ticketNumber}_${data.counterNumber}_${data.isRecall ? 'recall' : 'call'}`;
        const lastFallback = lastHandledEventsRef.current.get(fallbackKey);
        const fallbackWindowMs = data.isRecall ? 400 : 800;
        if (lastFallback && (nowVoice - lastFallback < fallbackWindowMs)) {
          console.log(`🔇 Rapid duplicate voice announcement without ID suppressed: ${fallbackKey}`);
          return;
        }
        lastHandledEventsRef.current.set(fallbackKey, nowVoice);
      }
      if (lastHandledEventsRef.current.size > 200) {
        const cutoff = nowVoice - 60000;
        for (const [k, v] of lastHandledEventsRef.current.entries()) {
          if (v < cutoff) lastHandledEventsRef.current.delete(k);
        }
      }

      processAnnouncementRef.current(data).catch(err => {
        console.error('Voice playback error:', err);
      });
    };

    // Immediate token called
    const handleTokenCalled = (data) => {
      lastSocketEventTimeRef.current = Date.now();
      if (!data || !data.ticket) return;
      const config = displayConfigRef.current;
      if (config && (config.enabled === false || config.is_deleted === true || config.status === 'deleted')) {
        return;
      }
      if (displayNotFoundRef.current) return;

      const t = data.ticket;
      const c = data.counter || {};

      if (!matchesDisplayFiltersRef.current(t, c)) {
        return;
      }

      const tNum = t.ticketNumber || t.ticket_number || t.number;
      const cNum = c.counterNumber || c.counter_number || t.assignedCounterNumber || t.assigned_counter_number || t.assignedCounter?.counterNumber || t.assignedCounter?.counter_number || (typeof c === 'number' ? c : 1);
      const deptName = t.department?.name || c.department?.name || 'General';

      // Deduplication check: deduplicate by announcement event ID to prevent duplicate delivery
      // while guaranteeing that each authorized Recall (which receives a fresh ID) is never suppressed.
      const eventId = data.announcementId || data.attentionEventId || (data.ticket && (data.ticket.calledAt || data.ticket.called_at));
      const dedupKey = eventId ? `event_${eventId}` : `called_${tNum}_${cNum}`;
      const now = Date.now();
      const lastHandled = lastHandledEventsRef.current.get(dedupKey);
      if (lastHandled && (now - lastHandled < 15000)) {
        return;
      }
      lastHandledEventsRef.current.set(dedupKey, now);
      if (lastHandledEventsRef.current.size > 200) {
        const cutoff = now - 60000;
        for (const [k, v] of lastHandledEventsRef.current.entries()) {
          if (v < cutoff) lastHandledEventsRef.current.delete(k);
        }
      }

      // Update active called ticket immediately
      setActiveCalledTicket({
        ticketNumber: tNum,
        counterNumber: cNum,
        counterId: c._id || c.id || t.assignedCounter?._id || t.assignedCounter?.id || t.assignedCounter,
        departmentName: deptName,
        calledAt: new Date(),
        isRecall: false
      });

      // Update recently served list
      setRecentlyServedTickets(prev => {
        const filtered = prev.filter(item => item.ticketNumber !== tNum);
        return [{
          _id: t._id || t.id || Date.now(),
          ticketNumber: tNum,
          assignedCounter: { counterNumber: cNum },
          department: { name: deptName },
          calledAt: new Date()
        }, ...filtered].slice(0, 10);
      });

      // Update counters state
      setCounters(prev => {
        let found = false;
        const updated = (prev || []).map(counter => {
          const counterId = counter._id || counter.id;
          const targetId = c._id || c.id;
          const isSame = (counterId && targetId)
            ? String(counterId) === String(targetId)
            : (counter.counterNumber === cNum && String(counter.departmentId || counter.department_id) === String(c.departmentId || c.department_id));
          if (isSame) {
            found = true;
            return {
              ...counter,
              currentTicket: t,
              status: 'busy',
              lastActivity: new Date()
            };
          }
          return counter;
        });

        if (!found && (c._id || c.id || cNum)) {
          updated.push({
            _id: c._id || c.id || `c-${cNum}`,
            id: c._id || c.id || `c-${cNum}`,
            counterNumber: cNum,
            departmentId: c.departmentId || c.department_id || t.departmentId || t.department_id,
            name: c.name || `Counter ${cNum}`,
            status: 'busy',
            department: t.department || c.department,
            currentTicket: t,
            lastActivity: new Date()
          });
        }

        const sorted = sortCountersByStatus(updated);
        updateActiveCounters(sorted);
        return sorted;
      });

      setLastUpdate(new Date());
      setTimeSinceLastUpdate(0);
    };

    // Immediate token recalled
    const handleTokenRecalled = (data) => {
      lastSocketEventTimeRef.current = Date.now();
      if (!data || !data.ticket) return;
      const config = displayConfigRef.current;
      if (config && (config.enabled === false || config.is_deleted === true || config.status === 'deleted')) {
        return;
      }
      if (displayNotFoundRef.current) return;

      const t = data.ticket;
      const c = data.counter || {};

      if (!matchesDisplayFiltersRef.current(t, c)) {
        return;
      }

      const tNum = t.ticketNumber || t.ticket_number || t.number;
      const cNum = c.counterNumber || c.counter_number || t.assignedCounterNumber || t.assigned_counter_number || t.assignedCounter?.counterNumber || t.assignedCounter?.counter_number || (typeof c === 'number' ? c : 1);
      const deptName = t.department?.name || c.department?.name || 'General';

      // Deduplicate by unique event ID only. Never key solely on calledAt —
      // repeated Recall of the same ticket must still update the display.
      const eventId = data.eventId || data.announcementId || data.attentionEventId || null;
      const dedupKey = eventId
        ? `event_${eventId}`
        : `recalled_${tNum}_${cNum}_${data.timestamp || data.ticket?.callCount || data.ticket?.call_count || Date.now()}`;
      const now = Date.now();
      const lastHandled = lastHandledEventsRef.current.get(dedupKey);
      if (eventId && lastHandled && (now - lastHandled < 15000)) {
        return;
      }
      if (!eventId && lastHandled && (now - lastHandled < 1500)) {
        return;
      }
      lastHandledEventsRef.current.set(dedupKey, now);
      if (lastHandledEventsRef.current.size > 200) {
        const cutoff = now - 60000;
        for (const [k, v] of lastHandledEventsRef.current.entries()) {
          if (v < cutoff) lastHandledEventsRef.current.delete(k);
        }
      }

      setActiveCalledTicket({
        ticketNumber: tNum,
        counterNumber: cNum,
        counterId: c._id || c.id || t.assignedCounter?._id || t.assignedCounter?.id || t.assignedCounter,
        departmentName: deptName,
        calledAt: new Date(),
        isRecall: true
      });

      setCounters(prev => {
        const updated = prev.map(counter => {
          const counterId = counter._id || counter.id;
          const targetId = c._id || c.id;
          const counterDept = counter.departmentId || counter.department_id || counter.department?.id || counter.department?._id;
          const targetDept = c.departmentId || c.department_id || c.department?.id || c.department?._id || t.departmentId || t.department_id;
          const isSame = (counterId && targetId)
            ? String(counterId) === String(targetId)
            : (counter.counterNumber === cNum && (!counterDept || !targetDept || String(counterDept) === String(targetDept)));
          if (isSame) {
            return {
              ...counter,
              currentTicket: { ...t, isRecall: true },
              status: 'busy',
              lastActivity: new Date()
            };
          }
          return counter;
        });
        const sorted = sortCountersByStatus(updated);
        updateActiveCounters(sorted);
        return sorted;
      });

      setLastUpdate(new Date());
      setTimeSinceLastUpdate(0);
    };

    // Token completed / skipped / cancelled / held
    const handleTokenTerminal = (data) => {
      lastSocketEventTimeRef.current = Date.now();
      const termTicket = data?.ticket;
      const termCounter = data?.counter;

      if (termTicket) {
        const tNum = termTicket.ticketNumber || termTicket.ticket_number || termTicket.number;
        const cNum = termCounter?.counterNumber || termCounter?.counter_number || termTicket.assignedCounter?.counterNumber || termTicket.assignedCounter?.counter_number || termTicket.assignedCounterNumber || termTicket.assigned_counter_number || 1;

        // Deduplication check
        const dedupKey = `terminal_${tNum}_${cNum}`;
        const now = Date.now();
        const lastHandled = lastHandledEventsRef.current.get(dedupKey);
        if (lastHandled && (now - lastHandled < 1500)) {
          return;
        }
        lastHandledEventsRef.current.set(dedupKey, now);

        // Move to recently served list
        setRecentlyServedTickets(prev => {
          const filtered = prev.filter(item => item.ticketNumber !== tNum);
          return [{
            _id: termTicket._id || termTicket.id || Date.now(),
            ticketNumber: tNum,
            assignedCounter: { counterNumber: cNum },
            department: { name: termTicket.department?.name || 'General' },
            calledAt: termTicket.calledAt || new Date()
          }, ...filtered].slice(0, 10);
        });

        // Clear active called ticket if matching
        setActiveCalledTicket(prev => {
          if (prev && prev.ticketNumber === tNum) {
            // Find another currently busy counter
            const otherBusy = countersRef.current.find(c => {
              const cId = c._id || c.id;
              const termId = termCounter?._id || termCounter?.id;
              return cId !== termId && c.status === 'busy' && c.currentTicket;
            });
            if (otherBusy && otherBusy.currentTicket) {
              return {
                ticketNumber: otherBusy.currentTicket.ticketNumber || otherBusy.currentTicket.number,
                counterNumber: otherBusy.counterNumber,
                counterId: otherBusy._id || otherBusy.id,
                departmentName: otherBusy.department?.name || 'General',
                calledAt: otherBusy.currentTicket.calledAt || new Date()
              };
            }
            return null;
          }
          return prev;
        });
      }

      // Update counter state to active/idle
      if (termCounter) {
        setCounters(prev => {
          const updated = prev.map(c => {
            const cId = c._id || c.id;
            const termId = termCounter._id || termCounter.id;
            const cDept = c.departmentId || c.department_id || c.department?.id || c.department?._id;
            const termDept = termCounter.departmentId || termCounter.department_id || termCounter.department?.id || termCounter.department?._id;
            const isSame = (cId && termId)
              ? String(cId) === String(termId)
              : (c.counterNumber === termCounter.counterNumber && (!cDept || !termDept || String(cDept) === String(termDept)));
            if (isSame) {
              return {
                ...c,
                currentTicket: null,
                status: 'active',
                lastActivity: new Date()
              };
            }
            return c;
          });
          const sorted = sortCountersByStatus(updated);
          updateActiveCounters(sorted);
          return sorted;
        });
      }

      setLastUpdate(new Date());
      setTimeSinceLastUpdate(0);
    };

    // Display configuration updates
    const handleDisplayUpdate = (data) => {
      if (data && data.type === 'delete' && (data.displayId === displayId || data.id === displayId)) {
        setDisplayNotFound(true);
        setDisplayErrorMessage(`Display screen "${displayId}" has been removed and is no longer available.`);
        setDisplayConfig(prev => prev ? { ...prev, enabled: false, status: 'deleted', is_deleted: true } : null);
        if (displayConfigRef.current) {
          displayConfigRef.current.enabled = false;
          displayConfigRef.current.status = 'deleted';
          displayConfigRef.current.is_deleted = true;
        }
        setActiveCalledTicket(null);
        setRecentlyServedTickets([]);
        if (universalVoiceService && typeof universalVoiceService.stopAllAudio === 'function') {
          universalVoiceService.stopAllAudio();
        }
        if (voiceService && typeof voiceService.stopAllAudio === 'function') {
          voiceService.stopAllAudio();
        }
        return;
      }

      if (data && data.display) {
        if (!displayId || data.display.displayId === displayId || data.display._id === displayId || data.display.id === displayId) {
          const updatedDisp = data.display;
          setDisplayConfig(updatedDisp);
          displayConfigRef.current = updatedDisp;

          if (updatedDisp.enabled === false) {
            setActiveCalledTicket(null);
            setRecentlyServedTickets([]);
            if (universalVoiceService && typeof universalVoiceService.stopAllAudio === 'function') {
              universalVoiceService.stopAllAudio();
            }
            if (voiceService && typeof voiceService.stopAllAudio === 'function') {
              voiceService.stopAllAudio();
            }
            return;
          }

          const isUniv = updatedDisp?.settings?.layout === 'universal' || (updatedDisp?.type === 'universal' && updatedDisp?.settings?.layout !== 'standard');
          const isAnnounceEnabled = isUniv
            ? updatedDisp?.settings?.soundNotifications === true
            : (updatedDisp?.settings?.soundNotifications !== false && waitingSettings.soundNotifications !== false);

          if (!isAnnounceEnabled) {
            console.log('🔇 Display update received with announcements muted: stopping current audio and clearing queue');
            if (universalVoiceService && typeof universalVoiceService.stopAllAudio === 'function') {
              universalVoiceService.stopAllAudio();
            }
            if (voiceService && typeof voiceService.stopAllAudio === 'function') {
              voiceService.stopAllAudio();
            }
          }

          // Prune active called ticket if it no longer matches the updated department/counter scope
          setActiveCalledTicket(prev => {
            if (prev && !matchesDisplayFiltersRef.current({ ticketNumber: prev.ticketNumber, department_id: prev.departmentId, department: { name: prev.departmentName } }, { _id: prev.counterId, counterNumber: prev.counterNumber })) {
              return null;
            }
            return prev;
          });

          // Prune recently served list against new scope
          setRecentlyServedTickets(prev => {
            return prev.filter(item => matchesDisplayFiltersRef.current(item, item.assignedCounter));
          });

          // Prune pending voice queue when display departments or counters change
          if (universalVoiceService && typeof universalVoiceService.filterQueue === 'function') {
            universalVoiceService.filterQueue(data.display.departments, data.display.counters);
          } else if (voiceService && typeof voiceService.filterQueue === 'function') {
            voiceService.filterQueue(data.display.departments, data.display.counters);
          }

          // Authoritatively reload counters and queue data for the new scope
          loadCountersRef.current();
          loadQueueDataRef.current();
        }
      } else {
        loadDisplayConfigRef.current();
      }
    };

    const handleDisplayStatusUpdate = (data) => {
      if (data && (!displayId || data.displayId === displayId)) {
        setDisplayConfig(prev => prev ? { ...prev, enabled: data.enabled, status: data.status } : prev);
        if (displayConfigRef.current) {
          displayConfigRef.current.enabled = data.enabled;
          displayConfigRef.current.status = data.status;
        }
        if (data.enabled === false) {
          setActiveCalledTicket(null);
          setRecentlyServedTickets([]);
          if (universalVoiceService && typeof universalVoiceService.stopAllAudio === 'function') {
            universalVoiceService.stopAllAudio();
          }
          if (voiceService && typeof voiceService.stopAllAudio === 'function') {
            voiceService.stopAllAudio();
          }
        }
      }
    };

    const handleQueueUpdate = () => {
      loadQueueDataRef.current();
    };

    const handleCounterUpdate = (updatedCounter) => {
      if (!updatedCounter) return;
      const uId = updatedCounter._id || updatedCounter.id;
      const cNum = updatedCounter.counterNumber;

      const isCounterBusyWithTicket = (updatedCounter.status === 'busy') || Boolean(updatedCounter.currentTicket || updatedCounter.currentTicketId || updatedCounter.current_ticket_id);

      // Only if this counter is genuinely idle (no active ticket) and was serving the active ticket, clear it
      if (!isCounterBusyWithTicket) {
        setActiveCalledTicket(prev => {
          const isTargetCounter = (prev && prev.counterId && uId) 
            ? String(prev.counterId) === String(uId)
            : (prev && prev.counterNumber && cNum && prev.counterNumber === cNum);
          if (prev && isTargetCounter) {
            const otherBusy = countersRef.current.find(c => {
              const otherId = c._id || c.id;
              const hasTicket = c.status === 'busy' && (c.currentTicket || c.currentTicketId || c.current_ticket_id);
              return otherId !== uId && hasTicket;
            });
            if (otherBusy && otherBusy.currentTicket && matchesDisplayFiltersRef.current(otherBusy.currentTicket, otherBusy)) {
              return {
                ticketNumber: otherBusy.currentTicket.ticketNumber || otherBusy.currentTicket.number,
                counterNumber: otherBusy.counterNumber,
                counterId: otherBusy._id || otherBusy.id,
                departmentName: otherBusy.department?.name || 'General',
                calledAt: otherBusy.currentTicket.calledAt || new Date()
              };
            }
            return null;
          }
          return prev;
        });
      }

      setCounters(prev => {
        const exists = prev.some(c => (c._id || c.id) === uId);
        const updated = exists 
          ? prev.map(c => ((c._id || c.id) === uId) ? updatedCounter : c)
          : [...prev, updatedCounter];
        const sorted = sortCountersByStatus(updated);
        updateActiveCounters(sorted);
        return sorted;
      });
    };

    // QMS-005: Handle token-transferred to clear source display immediately without reload
    const handleTokenTransferred = (data) => {
      lastSocketEventTimeRef.current = Date.now();
      if (!data) return;
      const origTicket = data.originalTicket || data.ticket;
      const origCounter = data.originalCounter || data.counter;
      const tNum = origTicket?.ticketNumber || origTicket?.ticket_number || origTicket?.number;
      const cNum = origCounter?.counterNumber || origCounter?.counter_number;

      // Clear active called ticket if it matches the transferred ticket or originating counter
      setActiveCalledTicket(prev => {
        if (!prev) return null;
        if (!tNum && !cNum) return null;
        if ((tNum && (prev.ticketNumber === tNum || prev.ticket_number === tNum)) || (cNum && prev.counterNumber === cNum)) {
          // Find another currently busy counter matching display filters
          const otherBusy = countersRef.current.find(c => {
            const cId = c._id || c.id;
            const termId = origCounter?._id || origCounter?.id;
            return cId !== termId && c.status === 'busy' && c.currentTicket;
          });
          if (otherBusy && otherBusy.currentTicket && matchesDisplayFiltersRef.current(otherBusy.currentTicket, otherBusy)) {
            return {
              ticketNumber: otherBusy.currentTicket.ticketNumber || otherBusy.currentTicket.ticket_number || otherBusy.currentTicket.number,
              counterNumber: otherBusy.counterNumber,
              counterId: otherBusy._id || otherBusy.id,
              departmentName: otherBusy.department?.name || 'General',
              calledAt: otherBusy.currentTicket.calledAt || new Date()
            };
          }
          return null;
        }
        return prev;
      });

      if (tNum) {
        setRecentlyServedTickets(prev => prev.filter(item => (item.ticketNumber !== tNum && item.ticket_number !== tNum)));
      }

      if (origCounter) {
        setCounters(prev => {
          const updated = prev.map(c => {
            const cId = c._id || c.id;
            const termId = origCounter._id || origCounter.id;
            const cDept = c.departmentId || c.department_id || c.department?.id || c.department?._id;
            const origDept = origCounter.departmentId || origCounter.department_id || origCounter.department?.id || origCounter.department?._id || origTicket?.department_id || origTicket?.departmentId;
            const isSame = (cId && termId)
              ? String(cId) === String(termId)
              : (cNum && c.counterNumber === cNum && (!cDept || !origDept || String(cDept) === String(origDept)));
            if (isSame) {
              return {
                ...c,
                currentTicket: null,
                status: 'active',
                lastActivity: new Date()
              };
            }
            return c;
          });
          const sorted = sortCountersByStatus(updated);
          updateActiveCounters(sorted);
          return sorted;
        });
      }

      loadQueueDataRef.current();
      setLastUpdate(new Date());
      setTimeSinceLastUpdate(0);
    };

    socket.on('connect', handleConnect);
    socket.on('reconnect', handleConnect);
    socket.on('disconnect', handleDisconnect);
    socket.on('centralized-system-ready', handleCentralizedReady);
    socket.on('urdu-voice-announcement', handleVoiceAnnouncement);
    socket.on('token-called', handleTokenCalled);
    socket.on('ticket-called', handleTokenCalled);
    socket.on('token-recalled', handleTokenRecalled);
    socket.on('ticket-recalled', handleTokenRecalled);
    socket.on('token-completed', handleTokenTerminal);
    socket.on('ticket-completed', handleTokenTerminal);
    socket.on('token-skipped', handleTokenTerminal);
    socket.on('ticket-skipped', handleTokenTerminal);
    socket.on('ticket-cancelled', handleTokenTerminal);
    socket.on('token-cancelled', handleTokenTerminal);
    socket.on('ticket-held', handleTokenTerminal);
    socket.on('token-held', handleTokenTerminal);
    socket.on('token-transferred', handleTokenTransferred);
    socket.on('ticket-transferred', handleTokenTransferred);
    socket.on('ticket-transferred-out', handleTokenTransferred);
    socket.on('ticket-generated', handleQueueUpdate);
    socket.on('ticket-resumed', handleQueueUpdate);
    socket.on('queue-count-updated', handleQueueUpdate);
    socket.on('pending-queue-cleared',handleQueueUpdate);
    socket.on('queue-updated', handleQueueUpdate);
    socket.on('department-updated', () => loadDepartmentsRef.current());
    socket.on('counter-updated', handleCounterUpdate);
    socket.on('display-updated', handleDisplayUpdate);
    socket.on('display-status-updated', handleDisplayStatusUpdate);
    const handleMediaUpdated = (payload) => {
      // Displays already switch via display-updated when applyDisplayId was used.
      // Also refresh config on reconnect-style media events so mediaId/version stays current.
      const currentMediaId = displayConfigRef.current?.settings?.mediaId;
      if (payload && payload.type === 'create' && payload.media) {
        const applied = Array.isArray(payload.appliedDisplayIds) ? payload.appliedDisplayIds : [];
        const matchesDisplay = !displayId || applied.length === 0
          || applied.includes(displayId)
          || applied.includes(displayConfigRef.current?.displayId);
        if (matchesDisplay || (currentMediaId && payload.media.id !== currentMediaId)) {
          loadDisplayConfigRef.current();
        }
      } else if (payload && payload.type === 'delete' && currentMediaId && String(payload.mediaId) === String(currentMediaId)) {
        loadDisplayConfigRef.current();
      }
    };
    socket.on('media-updated', handleMediaUpdated);
    socket.on('reload-display-data', () => loadInitialDataRef.current());
    socket.on('force-reload-waiting', () => loadInitialDataRef.current());
    
    const handleDbReconnected = () => {
      console.log('🔄 Database reconnected event received, refreshing display snapshot');
      loadInitialDataRef.current();
    };
    const handleDbStatus = (data) => {
      if (data?.connected) {
        loadInitialDataRef.current();
      }
    };
    socket.on('database-reconnected', handleDbReconnected);
    socket.on('database-status', handleDbStatus);

    const handleWindowDbStatus = (e) => {
      if (e?.detail?.connected) {
        loadInitialDataRef.current();
      }
    };
    window.addEventListener('qms:database-status', handleWindowDbStatus);
    window.addEventListener('qms:connection-status', handleWindowDbStatus);

    const handleResetAllTickets = () => {
      console.log('🔄 All tickets reset event received, clearing live tickets and audio on waiting display');
      setActiveCalledTicket(null);
      setRecentlyServedTickets([]);
      setNextInQueueTickets([]);
      setQueueData({});
      if (universalVoiceService && typeof universalVoiceService.stopAllAudio === 'function') {
        universalVoiceService.stopAllAudio();
      }
      if (voiceService && typeof voiceService.stopAllAudio === 'function') {
        voiceService.stopAllAudio();
      }
      loadInitialDataRef.current();
    };

    socket.on('all-tickets-reset', handleResetAllTickets);
    socket.on('tickets-cleared', handleResetAllTickets);
    socket.on('clear-announcements', handleResetAllTickets);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        if (typeof ensureConnected === 'function') {
          ensureConnected({ reason: 'waiting-visibility', maxAttempts: 5 })
            .then(() => loadInitialDataRef.current())
            .catch(() => loadInitialDataRef.current());
        } else {
          loadInitialDataRef.current();
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('qms:database-status', handleWindowDbStatus);
      window.removeEventListener('qms:connection-status', handleWindowDbStatus);
      cleanupIntervals();
      socket.off('connect', handleConnect);
      socket.off('reconnect', handleConnect);
      socket.off('disconnect', handleDisconnect);
      socket.off('centralized-system-ready', handleCentralizedReady);
      socket.off('urdu-voice-announcement', handleVoiceAnnouncement);
      socket.off('token-called', handleTokenCalled);
      socket.off('ticket-called', handleTokenCalled);
      socket.off('token-recalled', handleTokenRecalled);
      socket.off('ticket-recalled', handleTokenRecalled);
      socket.off('token-completed', handleTokenTerminal);
      socket.off('ticket-completed', handleTokenTerminal);
      socket.off('token-skipped', handleTokenTerminal);
      socket.off('ticket-skipped', handleTokenTerminal);
      socket.off('ticket-cancelled', handleTokenTerminal);
      socket.off('token-cancelled', handleTokenTerminal);
      socket.off('ticket-held', handleTokenTerminal);
      socket.off('token-held', handleTokenTerminal);
      socket.off('token-transferred', handleTokenTransferred);
      socket.off('ticket-transferred', handleTokenTransferred);
      socket.off('ticket-transferred-out', handleTokenTransferred);
      socket.off('ticket-generated', handleQueueUpdate);
      socket.off('ticket-resumed', handleQueueUpdate);
      socket.off('queue-count-updated', handleQueueUpdate);
      socket.off('pending-queue-cleared',handleQueueUpdate);
      socket.off('queue-updated', handleQueueUpdate);
      socket.off('department-updated', () => loadDepartmentsRef.current());
      socket.off('counter-updated', handleCounterUpdate);
      socket.off('display-updated', handleDisplayUpdate);
      socket.off('display-status-updated', handleDisplayStatusUpdate);
      socket.off('media-updated', handleMediaUpdated);
      socket.off('display-unavailable', onDisplayUnavailable);
      socket.off('reload-display-data', () => loadInitialDataRef.current());
      socket.off('force-reload-waiting', () => loadInitialDataRef.current());
      socket.off('database-reconnected', handleDbReconnected);
      socket.off('database-status', handleDbStatus);
      socket.off('all-tickets-reset', handleResetAllTickets);
      socket.off('tickets-cleared', handleResetAllTickets);
      socket.off('clear-announcements', handleResetAllTickets);
    };
  }, [displayId, socket, textFontFamily]);

  // Advertisements ticker
  const getAdvertisements = () => {
    if (advertisements.length > 0 && showAds) {
      const activeAds = advertisements.filter(ad => ad.active);
      if (activeAds.length > 0) {
        return activeAds.map(ad => ({
          type: ad.type || 'text',
          video: ad.video,
          image: ad.image,
          duration: ad.duration,
          content: ad.text,
          title: ad.title || "Information",
          subtitle: ad.subtitle || "Quality Healthcare Services"
        }));
      }
    }
    return [
      { 
        type: 'text', 
        duration: 30,
        content: `Welcome to ${hospitalTitle} • Please wait for your ticket to be called`,
        title: "Welcome",
        subtitle: "Serving You with Excellence"
      }
    ];
  };

  const currentAdvertisements = getAdvertisements();

  useEffect(() => {
    if (adIntervalRef.current) {
      clearTimeout(adIntervalRef.current);
      adIntervalRef.current = null;
    }

    if (!showAds) return;
    const ads = getAdvertisements();
    if (ads.length <= 1) return;

    const ad = ads[adIndex % ads.length];
    if (ad?.type === 'video' && ad?.video) return;

    const durationSeconds = Number(ad?.duration) > 0 ? Number(ad.duration) : 30;
    adIntervalRef.current = setTimeout(() => {
      setAdIndex(prev => (prev + 1) % ads.length);
    }, durationSeconds * 1000);

    return () => {
      if (adIntervalRef.current) {
        clearTimeout(adIntervalRef.current);
        adIntervalRef.current = null;
      }
    };
  }, [advertisements, adIndex, showAds, hospitalTitle]);

  // Unknown or Deleted Display Screen State
  if (displayNotFound || displayConfig?.status === 'deleted' || displayConfig?.isDeleted) {
    return (
      <div className="tv-display-paused-screen tv-display-not-found-screen" dir={dir}>
        <div className="tv-paused-icon-circle" style={{ borderColor: '#ef4444', background: 'rgba(239, 68, 68, 0.1)' }}>
          <AlertTriangle size={40} style={{ color: '#ef4444' }} aria-hidden="true" />
        </div>
        <h1 className="tv-paused-title" style={{ color: '#ef4444' }}>
          DISPLAY UNAVAILABLE
        </h1>
        <p className="tv-paused-desc">
          {displayErrorMessage || `This waiting screen (${displayConfig?.displayId || displayId || 'UNKNOWN'}) is not registered or has been removed.`}
        </p>
        <div className="tv-paused-footer">
          Please verify the display URL or configure this screen in Display Management.
        </div>
      </div>
    );
  }

  // Disabled Display Screen State
  if (!isDisplayEnabled) {
    return (
      <div className="tv-display-paused-screen" dir={dir} data-qms-appearance={screenTheme}>
        <div className="tv-paused-icon-circle">
          <Tv size={40} aria-hidden="true" />
        </div>
        <h1 className="tv-paused-title">
          DISPLAY PAUSED
        </h1>
        <p className="tv-paused-desc">
          This waiting screen (<strong>{displayConfig?.displayId || displayId || 'MAIN'}</strong>) is currently unavailable.
        </p>
        <div className="tv-paused-footer">
          Display will automatically activate once enabled from Admin Dashboard.
        </div>
      </div>
    );
  }

  // Universal Display Mode (75% Video / 25% Live Multi-Department Queue)
  if (isUniversalMode) {
    return (
      <UniversalDisplayLayout
        colorTheme={screenTheme}
        displayConfig={displayConfig}
        counters={counters}
        departments={departments}
        queueData={queueData}
        activeCalledTicket={activeCalledTicket}
        nextInQueueTickets={nextInQueueTickets}
        recentlyServedTickets={recentlyServedTickets}
        socket={socket}
        voiceStatus={voiceStatus}
        handleEnableAudio={handleEnableAudio}
        audioActivationSuccess={audioActivationSuccess}
        isFullscreen={isFullscreen}
        toggleFullscreen={toggleFullscreen}
        currentTime={currentTime}
        hospitalLogoImage={hospitalLogoImage}
        organizationName={displayTitle}
        logoError={logoError}
        setLogoError={setLogoError}
        isAnnouncing={isAnnouncing}
        addAnnouncementListener={addAnnouncementListener}
        soundNotifications={soundNotifications}
      />
    );
  }

  const activeTicketNum = activeCalledTicket?.ticketNumber || null;
  const activeCounterNum = activeCalledTicket?.counterNumber || null;
  const activeDeptName = activeCalledTicket?.departmentName || null;

  // Determine if this display represents an actual configured destination context
  const isCounterDisplay = displayConfig?.type === 'counter' || (Array.isArray(displayConfig?.counters) && displayConfig.counters.length === 1);
  const configuredCounterNum = isCounterDisplay 
    ? (displayConfig?.counterNumber || displayConfig?.counter?.counterNumber || (Array.isArray(displayConfig?.counters) && (displayConfig.counters[0]?.counterNumber || displayConfig.counters[0])))
    : null;

  const isDeptDisplay = displayConfig?.type === 'department' || (Array.isArray(displayConfig?.departments) && displayConfig.departments.length === 1);
  const configuredDeptName = isDeptDisplay 
    ? (displayConfig?.departmentName || displayConfig?.department?.name || (Array.isArray(displayConfig?.departments) && (displayConfig.departments[0]?.name || displayConfig.departments[0])))
    : null;

  const hasActiveCall = Boolean(activeTicketNum);
  const destinationCounter = hasActiveCall ? activeCounterNum : configuredCounterNum;
  const destinationDept = hasActiveCall ? activeDeptName : configuredDeptName;

  return (
    <div
      className="waiting-area-tv-screen"
      dir={dir}
      data-qms-appearance={screenTheme}
      style={waitingSettings.backgroundColor ? { backgroundColor: waitingSettings.backgroundColor } : undefined}
    >
      {/* Top Navy Header Bar */}
      <div className="tv-header-navy-bar">
        {showBranding && (
          <div className="tv-header-branding">
            <div className={`tv-hospital-logo-icon${hospitalLogoImage && !logoError ? '' : ' tv-logo-fallback'}`}>
              {hospitalLogoImage && !logoError ? (
                <img
                  className="tv-hospital-logo-img"
                  src={hospitalLogoImage}
                  alt=""
                  aria-hidden="true"
                  onError={() => setLogoError(true)}
                />
              ) : (
                <Building2 size={56} aria-hidden="true" />
              )}
            </div>
            <div className="tv-hospital-text">
              <h1 className="tv-hospital-title">{safeStr(displayTitle, 'Queue Management System')}</h1>
              <span className="tv-hospital-subtitle">{safeStr(displaySubtitle, 'QUEUE MANAGEMENT SYSTEM')}</span>
            </div>
          </div>
        )}

        <div className="tv-header-controls-group">
          {/* Audio readiness: minimal "Start announcements" action shown ONLY when browser autoplay policy blocks audio */}
          {voiceStatus.autoplayBlocked && (
            <button
              id="header-enable-audio-btn"
              type="button"
              className="tv-header-audio-btn tv-audio-blocked-btn"
              onClick={handleEnableAudio}
              title="Browser blocked audio autoplay. Click to enable sound."
              aria-label="Enable sound"
            >
              <VolumeX size={15} />
              <span>Enable sound</span>
            </button>
          )}

          {/* Connection Status Indicator */}
          <div className={`tv-connection-pill status-${socket?.socket?.connected || socket?.connected || socket?.isConnected ? 'connected' : (socket?.connectionStatus === 'reconnecting' ? 'reconnecting' : 'disconnected')}`} title={`Socket Status: ${socket?.socket?.connected || socket?.connected || socket?.isConnected ? 'CONNECTED' : (socket?.connectionStatus || 'DISCONNECTED').toUpperCase()}`}>
            <span className="status-dot"></span>
            <span className="status-text">
              {socket?.socket?.connected || socket?.connected || socket?.isConnected ? t('app.live') : socket?.connectionStatus === 'reconnecting' ? t('app.reconnecting') : t('app.offline')}
            </span>
          </div>

          {/* Fullscreen Button */}
          <button 
            type="button" 
            className="tv-fullscreen-btn" 
            onClick={toggleFullscreen} 
            title="Toggle Fullscreen (F)"
            aria-label="Toggle Fullscreen"
          >
            {isFullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>

          {showClockDate && (
            <div className="tv-header-time-group">
              <span className="tv-date-text">{currentTime.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' })}</span>
              <span className="tv-separator"></span>
              <span className="tv-time-text">{currentTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
            </div>
          )}
        </div>
      </div>

      {/* English voice missing on this display — never substitute another language */}
      {!voiceStatus.autoplayBlocked &&
        voiceStatus.englishVoiceState === 'unavailable' &&
        (String(settings?.voiceSettings?.language || settings?.language || '').toLowerCase() === 'english' ||
          String(settings?.voiceSettings?.language || '').toLowerCase() === 'en' ||
          String(settings?.voiceSettings?.language || '').toLowerCase() === 'both' ||
          String(settings?.voiceSettings?.language || '').toLowerCase() === 'bilingual') && (
        <div
          id="tv-english-voice-diagnostic-banner"
          className="tv-audio-activation-banner"
          role="alert"
          aria-live="assertive"
          data-diagnostic="english_voice_unavailable"
        >
          <div className="banner-left">
            <VolumeX size={22} className="pulse-alert-icon" />
            <div className="banner-text-block">
              <span className="banner-primary-text">English Voice Unavailable on This Display</span>
              <span className="banner-secondary-text">
                {(voiceStatus.englishVoiceDiagnostic && voiceStatus.englishVoiceDiagnostic.message) ||
                  'No approved English speech voice is installed. English announcements will not play. Urdu audio will not be substituted for English.'}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Explicit queue overload diagnostic (accepted live calls were preserved) */}
      {!voiceStatus.autoplayBlocked && voiceStatus.queueOverloadDiagnostic && (
        <div
          id="tv-voice-queue-overload-banner"
          className="tv-audio-activation-banner"
          role="status"
          aria-live="polite"
          data-diagnostic="queue_overload"
        >
          <div className="banner-left">
            <VolumeX size={22} />
            <div className="banner-text-block">
              <span className="banner-primary-text">Announcement Queue Full</span>
              <span className="banner-secondary-text">
                {voiceStatus.queueOverloadDiagnostic.message}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* QMS-009: Accessible Audio Activation Banner for Unattended / Fresh Browser Sessions */}
      {voiceStatus.autoplayBlocked && (
        <div
          id="tv-audio-activation-banner"
          className="tv-audio-activation-banner"
          role="alert"
          aria-live="assertive"
        >
          <div className="banner-left">
            <VolumeX size={22} className="pulse-alert-icon" />
            <div className="banner-text-block">
              <span className="banner-primary-text">Audio Announcements Blocked by Browser</span>
              <span className="banner-secondary-text">Modern browsers require user interaction to allow voice playback on unattended displays.</span>
            </div>
          </div>
          <button
            id="enable-announcements-btn"
            type="button"
            className="tv-banner-enable-btn"
            onClick={handleEnableAudio}
            tabIndex={0}
            aria-label="Enable sound"
            autoFocus
          >
            <Volume2 size={18} />
            <span>Enable sound</span>
          </button>
        </div>
      )}

      {audioActivationSuccess && (
        <div id="tv-audio-success-banner" className="tv-audio-success-banner" role="status">
          <CheckCircle2 size={18} />
          <span>Audio pipeline active (browser audio unlocked)</span>
        </div>
      )}

      {/* Main TV Display Content Grid */}
      <div className="tv-main-display-grid">
        {/* Left Section: NOW SERVING Giant Card */}
        {showCurrentTicket && (
          <div className={`tv-now-serving-card-large ${isAnnouncing ? 'announcing-flash' : ''} ${!hasActiveCall ? 'is-empty-state' : ''}`}>
            <div className="now-serving-top-pill">
              <Volume2 size={16} />
              <span>{hasActiveCall ? t('display.nowServing') : t('display.waitingList')}</span>
            </div>

            <div className={`now-serving-token-giant ${!hasActiveCall ? 'token-placeholder' : ''}`}>
              {hasActiveCall ? activeTicketNum : '---'}
            </div>

            {hasActiveCall ? (
              <>
                {destinationCounter && (
                  <>
                    <div className="now-serving-counter-at">{t('display.proceedTo')}</div>
                    <div className="now-serving-counter-title">{t('display.counter')} {destinationCounter}</div>
                  </>
                )}
                {destinationDept && (
                  <div className="now-serving-dept-badge">
                    <Building2 size={15} />
                    <span>{String(destinationDept).toUpperCase()}</span>
                  </div>
                )}
                <div className="now-serving-bottom-alert">
                  <Volume2 size={18} />
                  <span>
                    {`${t('display.proceedTo')} ${destinationCounter ? `${t('display.counter')} ${destinationCounter}` : t('display.counter')}`}
                  </span>
                </div>
              </>
            ) : (
              <>
                {/* Single un-duplicated empty state message */}
                <div className="now-serving-empty-title">{t('display.noActiveCalls')}</div>
                {/* Show destination information only when it represents actual configured context */}
                {destinationCounter && (
                  <div className="now-serving-counter-title">{t('display.counter')} {destinationCounter}</div>
                )}
                {destinationDept && (
                  <div className="now-serving-dept-badge">
                    <Building2 size={15} />
                    <span>{String(destinationDept).toUpperCase()}</span>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* Right Column: Next in Queue & Recently Served */}
        {showWaitingQueue && (
          <div className="tv-right-queues-column">
            {/* Top: Next in Queue */}
            <div className="tv-queue-card">
              <div className="card-header-blue-title">
                <Users size={18} />
                <span>{t('display.nextInQueue')}</span>
              </div>
              <div className="tv-table-wrapper">
                <table className={`tv-queue-table ${(!nextInQueueTickets || nextInQueueTickets.length === 0) ? 'is-empty' : ''}`}>
                  <tbody>
                    {nextInQueueTickets && nextInQueueTickets.length > 0 ? (
                      nextInQueueTickets.slice(0, 5).map((row, idx) => (
                        <tr key={row._id || idx}>
                          <td className="ticket-cell-blue">{safeStr(row.ticketNumber || row.number)}</td>
                          <td>{safeStr(row.deptName || row.department?.name || 'General')}</td>
                          <td className="right-cell">{row.assignedCounter ? `${t('display.counter')} ${row.assignedCounter.counterNumber || row.assignedCounter}` : t('dashboard.waiting')}</td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan="3" className="tv-empty-queue-cell">
                          {t('display.noWaiting')}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Bottom: Recently Served */}
            <div className="tv-queue-card">
              <div className="card-header-green-title">
                <CheckCircle2 size={18} />
                <span>{t('display.recentlyCalled')}</span>
              </div>
              <div className="tv-table-wrapper">
                <table className={`tv-queue-table ${(!recentlyServedTickets || recentlyServedTickets.length === 0) ? 'is-empty' : ''}`}>
                  <tbody>
                    {recentlyServedTickets && recentlyServedTickets.length > 0 ? (
                      recentlyServedTickets.slice(0, 5).map((row, idx) => {
                        const tNum = safeStr(row.ticketNumber || row.number);
                        const cNum = row.assignedCounter ? (typeof row.assignedCounter === 'object' ? row.assignedCounter.counterNumber : row.assignedCounter) : (row.assignedCounterNumber || '1');
                        const timeStr = row.calledAt ? new Date(row.calledAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
                        return (
                          <tr key={row._id || idx}>
                            <td className="ticket-cell-green">{tNum}</td>
                            <td>{t('display.counter')} {cNum}</td>
                            <td className="right-cell muted-text">{timeStr}</td>
                          </tr>
                        );
                      })
                    ) : (
                      <tr>
                        <td colSpan="3" className="tv-empty-queue-cell">
                          {t('display.noActiveCalls')}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Bottom Row: OTHER DEPARTMENTS Grid */}
      <div className="tv-other-departments-section">
        <div className="section-title-small">
          <Building2 size={15} />
          <span>{t('nav.departments')}</span>
        </div>
        <div className="other-depts-grid-6">
          {departments && departments.length > 0 ? (
            departments.slice(0, 6).map((dept, idx) => {
              const colorArr = ['blue', 'green', 'purple', 'amber', 'red', 'cyan'];
              const deptColor = colorArr[idx % colorArr.length];
              const deptStats = queueData[dept._id] || {};
              const waitingCount = deptStats.waitingCount !== undefined ? deptStats.waitingCount : 0;
              const currentTicketNum = deptStats.currentTicket ? (deptStats.currentTicket.ticketNumber || deptStats.currentTicket) : '---';

              return (
                <div key={dept._id || idx} className="other-dept-tv-card">
                  <span className={`other-dept-header-title text-${deptColor}`}>{safeStr(resolveLocalizedName(dept)).toUpperCase()}</span>
                  <span className={`other-dept-ticket-bold text-${deptColor}`}>{safeStr(currentTicketNum)}</span>
                  <span className={`other-dept-counter-pill bg-${deptColor}`}>{t('display.department')}</span>
                  <div className="other-dept-waiting-row">
                    <Users size={13} />
                    <span><strong>{waitingCount}</strong> {t('dashboard.waiting')}</span>
                  </div>
                </div>
              );
            })
          ) : (
            <div style={{ color: '#94a3b8', fontSize: '13px', padding: '6px 10px' }}>
              {t('dispenser.noDepartments')}
            </div>
          )}
        </div>
      </div>

      {/* Bottom Ticker Footer */}
      <div className="tv-bottom-navy-ticker-bar">
        <div className="ticker-left-msg">
          <Volume2 size={14} />
          <span>{safeStr(customMessage || t('display.tickerFallback'))}</span>
        </div>
        <div className="ticker-right-branding">
          {t('app.title')}
        </div>
      </div>
    </div>
  );
};

export default WaitingArea;

