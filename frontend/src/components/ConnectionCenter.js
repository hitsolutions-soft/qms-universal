import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  Activity,
  Tv,
  Ticket,
  Monitor,
  Building2,
  Users,
  ListOrdered,
  RefreshCw,
  Search,
  Check,
  Link,
  Copy,
  ExternalLink,
  QrCode,
  ShieldCheck,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  Radio,
  ChevronDown,
  ChevronRight,
  Info,
  Globe,
  HardDrive,
  Network,
  Play,
  LayoutGrid,
  List
} from 'lucide-react';
import { useSocket } from '../context/SocketContext';
import { apiService } from '../services/apiService';
import { displayService } from '../services/displayService';
import { dispenserService } from '../services/dispenserService';
import { counterService } from '../services/counterService';
import { workstationService } from '../services/workstationService';
import { openExternalUrl } from '../utils/openExternalUrl';
import '../styles/ConnectionCenter.css';

/**
 * Screen Connections — admin page for opening display/counter/dispenser links.
 * Essentials stay visible; diagnostics live under Advanced.
 */
const ConnectionCenter = () => {
  const socket = useSocket();

  const [networkData, setNetworkData] = useState(null);
  const [displays, setDisplays] = useState([]);
  const [dispensers, setDispensers] = useState([]);
  const [counters, setCounters] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [error, setError] = useState(null);
  const [selectedIp, setSelectedIp] = useState('');

  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState('all');
  const [viewMode, setViewMode] = useState('table');

  const [copiedId, setCopiedId] = useState(null);
  const [activeQrModal, setActiveQrModal] = useState(null);
  const [showFirewallModal, setShowFirewallModal] = useState(false);
  const [firewallCopied, setFirewallCopied] = useState(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [isTestingAll, setIsTestingAll] = useState(false);
  const [toastNotification, setToastNotification] = useState(null);

  const [activeSocketDevices, setActiveSocketDevices] = useState(new Map());
  const [hasPresenceSynced, setHasPresenceSynced] = useState(false);
  const [endpointDiagnostics, setEndpointDiagnostics] = useState({});
  const [testingDeviceMap, setTestingDeviceMap] = useState({});
  const [registeredWorkstations, setRegisteredWorkstations] = useState([]);
  const [pairingInfo, setPairingInfo] = useState(null);
  const [workstationBusyId, setWorkstationBusyId] = useState('');
  const [issuedDeviceToken, setIssuedDeviceToken] = useState(null);

  const showToast = useCallback((message, type = 'info') => {
    setToastNotification({ message, type });
    setTimeout(() => setToastNotification(null), 3500);
  }, []);

  const fetchAllFleetData = useCallback(async (isManual = false) => {
    if (isManual) setIsRefreshing(true);
    setError(null);

    try {
      const [netRes, dispRes, kioskRes, counterRes, presenceRes, wsRes] = await Promise.allSettled([
        apiService.get('/system/network-info'),
        displayService.getAllDisplays(),
        dispenserService.getAllDispensers(),
        counterService.getAllCounters ? counterService.getAllCounters() : apiService.get('/counters'),
        apiService.get('/system/presence'),
        workstationService.list()
      ]);

      if (netRes.status === 'fulfilled' && (netRes.value?.success || netRes.value?.serverIP)) {
        setNetworkData(netRes.value);
        if (!selectedIp && netRes.value.serverIP) {
          setSelectedIp(netRes.value.serverIP);
        }
      }

      if (dispRes.status === 'fulfilled') {
        const raw = dispRes.value;
        const list = Array.isArray(raw) ? raw : (raw?.displays || []);
        setDisplays(list.filter(d => !d.isDeleted && !d.is_deleted));
      }

      if (kioskRes.status === 'fulfilled') {
        const raw = kioskRes.value;
        const list = Array.isArray(raw) ? raw : (raw?.dispensers || []);
        setDispensers(list.filter(d => !d.isDeleted && !d.is_deleted));
      }

      if (counterRes.status === 'fulfilled') {
        const raw = counterRes.value;
        const list = Array.isArray(raw) ? raw : (raw?.counters || []);
        setCounters(list.filter(c => !c.isDeleted && !c.is_deleted));
      }

      if (wsRes.status === 'fulfilled' && wsRes.value?.success) {
        setRegisteredWorkstations(Array.isArray(wsRes.value.workstations) ? wsRes.value.workstations : []);
      }

      if (presenceRes.status === 'fulfilled' && presenceRes.value?.success && presenceRes.value?.presence) {
        const { displays: pDisp = [], dispensers: pKiosk = [], counters: pCtr = [], timestamp } = presenceRes.value.presence;
        const snapshotTime = timestamp ? new Date(timestamp).getTime() : Date.now();
        const activeIds = new Set([
          ...pDisp.map(id => 'display-' + id),
          ...pKiosk.map(id => 'dispenser-' + id),
          ...pCtr.map(id => 'counter-' + id)
        ]);

        setActiveSocketDevices(prev => {
          const next = new Map(prev);
          activeIds.forEach(key => {
            const existing = next.get(key);
            if (!existing || snapshotTime >= existing.timestamp) {
              next.set(key, { isOnline: true, timestamp: snapshotTime });
            }
          });
          for (const [key, val] of next.entries()) {
            if (!activeIds.has(key) && val.timestamp <= snapshotTime) {
              next.set(key, { isOnline: false, timestamp: snapshotTime });
            }
          }
          return next;
        });
        setHasPresenceSynced(true);
      }
    } catch (err) {
      console.error('Error fetching fleet connectivity data:', err);
      setError(err.message || 'Failed to load device monitoring data');
    } finally {
      setIsLoading(false);
      if (isManual) {
        setTimeout(() => setIsRefreshing(false), 400);
      }
    }
  }, [selectedIp]);

  useEffect(() => {
    fetchAllFleetData(false);
  }, [fetchAllFleetData]);

  useEffect(() => {
    if (!socket) return;

    const handlePresenceSnapshot = (snapshot) => {
      if (!snapshot) return;
      const snapshotTime = snapshot.timestamp ? new Date(snapshot.timestamp).getTime() : Date.now();
      const { displays: pDisp = [], dispensers: pKiosk = [], counters: pCtr = [] } = snapshot;
      const activeIds = new Set([
        ...pDisp.map(id => 'display-' + id),
        ...pKiosk.map(id => 'dispenser-' + id),
        ...pCtr.map(id => 'counter-' + id)
      ]);

      setActiveSocketDevices(prev => {
        const next = new Map(prev);
        activeIds.forEach(key => {
          const existing = next.get(key);
          if (!existing || snapshotTime >= existing.timestamp) {
            next.set(key, { isOnline: true, timestamp: snapshotTime });
          }
        });
        for (const [key, val] of next.entries()) {
          if (!activeIds.has(key) && val.timestamp <= snapshotTime) {
            next.set(key, { isOnline: false, timestamp: snapshotTime });
          }
        }
        return next;
      });
      setHasPresenceSynced(true);
    };

    const markOnline = (prefix, id) => {
      if (!id) return;
      setActiveSocketDevices(prev => {
        const next = new Map(prev);
        next.set(`${prefix}-${id}`, { isOnline: true, timestamp: Date.now() });
        return next;
      });
    };

    const markOffline = (prefix, id) => {
      if (!id) return;
      setActiveSocketDevices(prev => {
        const next = new Map(prev);
        next.set(`${prefix}-${id}`, { isOnline: false, timestamp: Date.now() });
        return next;
      });
    };

    const handleDisplayStatus = (data) => {
      const id = data?.displayId || data?.id || data?.display?.id;
      if (data?.status === 'offline' || data?.online === false) markOffline('display', id);
      else markOnline('display', id);
    };

    const handleDispenserStatus = (data) => {
      const id = data?.dispenserId || data?.id || data?.dispenser?.id;
      if (data?.status === 'offline' || data?.online === false) markOffline('dispenser', id);
      else markOnline('dispenser', id);
    };

    const handleCounterStatus = (data) => {
      const id = data?.counterId || data?.id || data?.counter?.id;
      if (data?.status === 'offline' || data?.online === false) markOffline('counter', id);
      else markOnline('counter', id);
    };

    const handleGenericSync = () => fetchAllFleetData(false);
    const handleDisconnect = () => setHasPresenceSynced(false);
    const handleReconnect = () => {
      socket.emit('request-presence-snapshot');
      fetchAllFleetData(false);
    };

    socket.emit('request-presence-snapshot');
    socket.on('presence-snapshot', handlePresenceSnapshot);
    socket.on('disconnect', handleDisconnect);
    socket.on('connect', handleReconnect);
    socket.on('reconnect', handleReconnect);
    socket.on('display-status-updated', handleDisplayStatus);
    socket.on('display-updated', handleGenericSync);
    socket.on('dispenser-status-updated', handleDispenserStatus);
    socket.on('dispenser-updated', handleGenericSync);
    socket.on('counter-status-changed', handleCounterStatus);
    socket.on('counter-updated', handleGenericSync);
    socket.on('workstations-updated', handleGenericSync);

    return () => {
      socket.off('presence-snapshot', handlePresenceSnapshot);
      socket.off('disconnect', handleDisconnect);
      socket.off('connect', handleReconnect);
      socket.off('reconnect', handleReconnect);
      socket.off('display-status-updated', handleDisplayStatus);
      socket.off('display-updated', handleGenericSync);
      socket.off('dispenser-status-updated', handleDispenserStatus);
      socket.off('dispenser-updated', handleGenericSync);
      socket.off('counter-status-changed', handleCounterStatus);
      socket.off('counter-updated', handleGenericSync);
      socket.off('workstations-updated', handleGenericSync);
    };
  }, [socket, fetchAllFleetData]);

  const handleIssuePairingCode = async () => {
    try {
      const res = await workstationService.createPairingCode(15);
      if (res?.success && res.code) {
        setPairingInfo({ code: res.code, expiresAt: res.expiresAt });
        showToast(`Pairing code ${res.code} issued (15 min)`, 'success');
      } else {
        showToast(res?.error || 'Could not issue pairing code', 'error');
      }
    } catch (err) {
      showToast(err.message || 'Could not issue pairing code', 'error');
    }
  };

  const handleApproveWorkstation = async (ws) => {
    const id = ws.id || ws.deviceId;
    if (!id) return;
    setWorkstationBusyId(id);
    try {
      const res = await workstationService.approve(id);
      if (res?.success) {
        if (res.deviceToken) {
          setIssuedDeviceToken({ deviceId: ws.deviceId, token: res.deviceToken, name: ws.deviceName });
        }
        showToast(`Approved ${ws.deviceName || ws.deviceId}`, 'success');
        fetchAllFleetData(false);
      } else {
        showToast(res?.error || 'Approve failed', 'error');
      }
    } catch (err) {
      showToast(err.message || 'Approve failed', 'error');
    } finally {
      setWorkstationBusyId('');
    }
  };

  const handleDisableWorkstation = async (ws) => {
    const id = ws.id || ws.deviceId;
    if (!id) return;
    setWorkstationBusyId(id);
    try {
      const res = await workstationService.disable(id);
      if (res?.success) {
        showToast(`Disabled ${ws.deviceName || ws.deviceId}`, 'success');
        fetchAllFleetData(false);
      } else {
        showToast(res?.error || 'Disable failed', 'error');
      }
    } catch (err) {
      showToast(err.message || 'Disable failed', 'error');
    } finally {
      setWorkstationBusyId('');
    }
  };

  const activePort = networkData?.port || 5200;
  const currentIp = selectedIp || networkData?.serverIP || 'localhost';
  const serverAddressUrl = `http://${currentIp}:${activePort}`;

  const resolveAssignment = (disp) => {
    if (disp.type === 'department') {
      const dept = disp.department || (Array.isArray(disp.departments) && disp.departments[0]);
      if (!dept) return 'Unassigned department';
      return typeof dept === 'object' ? (dept.name || dept.code || 'Department') : String(dept);
    }
    if (disp.type === 'counter') {
      const c = disp.counterId || disp.counter || (Array.isArray(disp.counters) && disp.counters[0]);
      if (!c) return 'Unassigned counter';
      if (typeof c === 'object') {
        const num = c.counterNumber ?? c.counter_number;
        const deptName = c.department?.name;
        return deptName ? `${deptName} · Counter ${num}` : `Counter ${num || c.id || ''}`;
      }
      return `Counter ${c}`;
    }
    if (Array.isArray(disp.departments) && disp.departments.length) {
      return disp.departments.map(d => (typeof d === 'object' ? d.name : d)).filter(Boolean).join(', ');
    }
    return disp.location || '—';
  };

  const registeredDevices = useMemo(() => {
    const list = [];

    displays.forEach(disp => {
      const dispId = disp.displayId || disp.id || disp._id;
      if (!dispId && !disp.deviceLink && !disp.viewToken) return;

      let route;
      if (disp.deviceLink && String(disp.deviceLink).includes('/#/')) {
        route = '/#/' + String(disp.deviceLink).split('/#/')[1];
      } else if (disp.type === 'department') {
        const dept = disp.department || (Array.isArray(disp.departments) && disp.departments[0]);
        const deptCode = typeof dept === 'object' ? (dept.code || dept.name) : dept;
        route = '/#/department/' + encodeURIComponent(deptCode || 'MAIN');
      } else if (disp.type === 'reception') {
        route = '/#/reception/' + (disp.viewToken || dispId);
      } else if (disp.type === 'counter') {
        const cRef = disp.counterId || (Array.isArray(disp.counters) && disp.counters[0]);
        const cVal = typeof cRef === 'object' ? (cRef.id || cRef._id) : cRef;
        route = '/#/waiting/counter/' + (cVal || '');
      } else {
        route = '/#/waiting/' + (disp.viewToken || dispId);
      }

      const uid = 'display-' + (disp.id || dispId);
      const socketState = activeSocketDevices.get(uid) ||
        activeSocketDevices.get('display-' + dispId) ||
        activeSocketDevices.get('display-' + disp.id);
      const diag = endpointDiagnostics[uid];

      let connBadge = 'unknown';
      let connLabel = 'Unknown';
      let presenceDesc = 'Status awaiting verification';

      if (!hasPresenceSynced) {
        connBadge = 'unknown';
        connLabel = 'Unknown';
        presenceDesc = 'Synchronizing presence snapshot...';
      } else if (socketState?.isOnline) {
        connBadge = 'online';
        connLabel = 'Online';
        presenceDesc = 'Active device socket connected';
      } else if (disp.status === 'offline' || disp.enabled === false) {
        connBadge = 'offline';
        connLabel = 'Offline';
        presenceDesc = disp.enabled === false ? 'Device disabled' : 'Recorded offline';
      } else if (diag?.tested && diag.reachable) {
        connBadge = 'endpoint_ready';
        connLabel = 'Ready';
        presenceDesc = `Endpoint verified (${diag.apiDurationMs}ms)`;
      } else if (diag?.tested && !diag.reachable) {
        connBadge = 'offline';
        connLabel = 'Offline';
        presenceDesc = diag.message || 'Endpoint unreachable';
      }

      const displayName = disp.name || `Display (${dispId})`;
      const assignment = resolveAssignment(disp);

      list.push({
        uid,
        id: dispId,
        rawId: disp.id || disp._id || dispId,
        name: displayName,
        displayLabel: displayName,
        assignment,
        category: 'display',
        typeLabel: disp.type === 'department' ? 'Department display'
          : (disp.type === 'reception' ? 'Reception display'
            : (disp.type === 'counter' ? 'Counter display' : 'Waiting display')),
        location: disp.location || '',
        connBadge,
        connLabel,
        presenceDesc,
        isSocketOnline: Boolean(socketState?.isOnline),
        isEndpointTested: Boolean(diag?.tested),
        endpointSuccess: Boolean(diag?.reachable),
        apiDurationMs: diag?.apiDurationMs || null,
        enabled: disp.enabled !== false,
        lastSeenTimestamp: disp.last_ping || disp.lastPing || disp.updated_at || disp.updatedAt || null,
        route,
        url: (disp.deviceLink && String(disp.deviceLink).startsWith('http'))
          ? disp.deviceLink
          : (serverAddressUrl + route),
        recommendedDevice: 'Smart TV / Monitor'
      });
    });

    counters.forEach(counter => {
      const counterNumber = counter.counterNumber || counter.counter_number || counter.number || 1;
      const counterCode = counter.counterCode || `CTR-${String(counterNumber).padStart(2, '0')}`;
      const counterDbId = counter.id || counter._id;
      const uid = 'counter-' + (counterDbId || counterNumber);
      const socketState = activeSocketDevices.get(uid) ||
        activeSocketDevices.get('counter-' + counterDbId);
      const diag = endpointDiagnostics[uid];

      let connBadge = 'unknown';
      let connLabel = 'Unknown';
      let presenceDesc = 'Status awaiting verification';

      if (!hasPresenceSynced) {
        connBadge = 'unknown';
        connLabel = 'Unknown';
      } else if (socketState?.isOnline) {
        connBadge = 'online';
        connLabel = 'Online';
        presenceDesc = 'Operator/station socket active';
      } else if (counter.status === 'offline' || counter.enabled === false) {
        connBadge = 'offline';
        connLabel = 'Offline';
        presenceDesc = counter.enabled === false ? 'Counter disabled' : 'Counter offline';
      } else if (diag?.tested && diag.reachable) {
        connBadge = 'endpoint_ready';
        connLabel = 'Ready';
        presenceDesc = `Endpoint verified (${diag.apiDurationMs}ms)`;
      } else if (diag?.tested && !diag.reachable) {
        connBadge = 'offline';
        connLabel = 'Offline';
        presenceDesc = diag.message || 'Unreachable';
      }

      const counterName = counter.name || `Counter ${counterNumber}`;
      const deptName = counter.department?.name || counter.departmentName || '';
      // Patient-facing counter screen keyed by immutable DB UUID
      const route = `/#/waiting/counter/${counterDbId}`;
      const patientUrl = counter.patientScreenLink || counter.counterScreenLink || (serverAddressUrl + route);

      list.push({
        uid,
        id: counterCode,
        rawId: counterDbId || counterNumber,
        name: counterName,
        displayLabel: counterName,
        assignment: deptName ? `${deptName} · Counter ${counterNumber}` : `Counter ${counterNumber}`,
        category: 'counter',
        typeLabel: 'Counter screen',
        location: deptName || `Station #${counterNumber}`,
        connBadge,
        connLabel,
        presenceDesc,
        isSocketOnline: Boolean(socketState?.isOnline),
        isEndpointTested: Boolean(diag?.tested),
        endpointSuccess: Boolean(diag?.reachable),
        apiDurationMs: diag?.apiDurationMs || null,
        enabled: counter.enabled !== false,
        lastSeenTimestamp: counter.lastActivity || counter.last_activity || counter.updated_at || counter.updatedAt || null,
        route,
        url: patientUrl,
        operatorUrl: counter.directLink || `${serverAddressUrl}/#/counter/${counterDbId}`,
        recommendedDevice: 'Counter monitor'
      });
    });

    dispensers.forEach(kiosk => {
      const kioskId = kiosk.dispenserId || kiosk.dispenser_id || kiosk.id || 'DISP-01';
      const uid = 'dispenser-' + (kiosk.id || kioskId);
      const socketState = activeSocketDevices.get(uid) ||
        activeSocketDevices.get('dispenser-' + kioskId) ||
        activeSocketDevices.get('dispenser-' + kiosk.id);
      const diag = endpointDiagnostics[uid];

      let connBadge = 'unknown';
      let connLabel = 'Unknown';
      let presenceDesc = 'Status awaiting verification';

      if (!hasPresenceSynced) {
        connBadge = 'unknown';
        connLabel = 'Unknown';
      } else if (socketState?.isOnline) {
        connBadge = 'online';
        connLabel = 'Online';
        presenceDesc = 'Kiosk socket connected';
      } else if (kiosk.status === 'offline' || kiosk.enabled === false) {
        connBadge = 'offline';
        connLabel = 'Offline';
        presenceDesc = kiosk.enabled === false ? 'Dispenser disabled' : 'Offline';
      } else if (diag?.tested && diag.reachable) {
        connBadge = 'endpoint_ready';
        connLabel = 'Ready';
        presenceDesc = `Endpoint verified (${diag.apiDurationMs}ms)`;
      } else if (diag?.tested && !diag.reachable) {
        connBadge = 'offline';
        connLabel = 'Offline';
        presenceDesc = diag.message || 'Unreachable';
      }

      const dispenserName = kiosk.name || `Ticket Dispenser (${kioskId})`;
      let route = `/#/dispenser/${kioskId}`;
      const boundLink = kiosk.loginUrl || kiosk.deviceLink;
      if (boundLink && String(boundLink).includes('/#/')) {
        route = '/#/' + String(boundLink).split('/#/')[1];
      } else if (kiosk.deviceLoginToken) {
        route = `/#/login/dispenser?t=${encodeURIComponent(kiosk.deviceLoginToken)}`;
      }

      list.push({
        uid,
        id: kioskId,
        rawId: kiosk.id || kiosk._id || kioskId,
        name: dispenserName,
        displayLabel: dispenserName,
        assignment: kiosk.location || '—',
        category: 'dispenser',
        typeLabel: 'Ticket dispenser',
        location: kiosk.location || '',
        connBadge,
        connLabel,
        presenceDesc,
        isSocketOnline: Boolean(socketState?.isOnline),
        isEndpointTested: Boolean(diag?.tested),
        endpointSuccess: Boolean(diag?.reachable),
        apiDurationMs: diag?.apiDurationMs || null,
        enabled: kiosk.enabled !== false,
        lastSeenTimestamp: kiosk.last_ping || kiosk.lastPing || kiosk.updated_at || kiosk.updatedAt || null,
        route,
        url: boundLink && String(boundLink).startsWith('http') ? boundLink : (serverAddressUrl + route),
        recommendedDevice: 'Touchscreen kiosk'
      });
    });

    return list;
  }, [displays, counters, dispensers, activeSocketDevices, endpointDiagnostics, serverAddressUrl, hasPresenceSynced]);

  const filteredDevices = useMemo(() => {
    let result = registeredDevices.filter(dev => {
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const hay = `${dev.name} ${dev.displayLabel} ${dev.assignment} ${dev.id} ${dev.typeLabel} ${dev.location}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (typeFilter === 'waiting' && dev.category !== 'display') return false;
      if (typeFilter === 'counter' && dev.category !== 'counter') return false;
      if (typeFilter === 'dispenser' && dev.category !== 'dispenser') return false;
      return true;
    });

    result.sort((a, b) => {
      const rank = { online: 1, endpoint_ready: 2, unknown: 3, offline: 4 };
      const diff = (rank[a.connBadge] || 5) - (rank[b.connBadge] || 5);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name);
    });
    return result;
  }, [registeredDevices, searchQuery, typeFilter]);

  const coverageStats = useMemo(() => {
    const total = registeredDevices.length;
    const onlineConfirmed = registeredDevices.filter(d => d.isSocketOnline).length;
    const endpointsTested = registeredDevices.filter(d => d.isEndpointTested).length;
    const endpointsReachable = registeredDevices.filter(d => d.isEndpointTested && d.endpointSuccess).length;
    const offlineCount = registeredDevices.filter(d => d.connBadge === 'offline').length;
    return { total, onlineConfirmed, endpointsTested, endpointsReachable, offlineCount };
  }, [registeredDevices]);

  const systemScreenLinks = useMemo(() => [
    { id: 'counter-select', title: 'Counter Console Select', route: '/#/counter/select', url: `${serverAddressUrl}/#/counter/select`, icon: Monitor },
    { id: 'queue-control', title: 'Queue Control', route: '/#/queue-control', url: `${serverAddressUrl}/#/queue-control`, icon: ListOrdered },
    { id: 'waiting-display', title: 'Waiting Display', route: '/#/waiting', url: `${serverAddressUrl}/#/waiting`, icon: Tv },
    { id: 'department-display', title: 'Department Display', route: '/#/department/MAIN', url: `${serverAddressUrl}/#/department/MAIN`, icon: Building2 },
    { id: 'reception-display', title: 'Reception Display', route: '/#/reception', url: `${serverAddressUrl}/#/reception`, icon: Users },
    { id: 'ticket-dispenser', title: 'Ticket Dispenser', route: '/#/dispenser', url: `${serverAddressUrl}/#/dispenser`, icon: Ticket }
  ], [serverAddressUrl]);

  const formatTimeAgo = (timestamp) => {
    if (!timestamp) return 'Never';
    try {
      const date = new Date(timestamp);
      if (isNaN(date.getTime())) return 'Never';
      const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
      if (diffSec < 10) return 'Just now';
      if (diffSec < 60) return `${diffSec}s ago`;
      const diffMin = Math.floor(diffSec / 60);
      if (diffMin < 60) return `${diffMin} min ago`;
      const diffHr = Math.floor(diffMin / 60);
      if (diffHr < 24) return `${diffHr} hours ago`;
      return `${Math.floor(diffHr / 24)} days ago`;
    } catch (_) {
      return 'Never';
    }
  };

  const handleCopyText = (text, id) => {
    navigator.clipboard.writeText(text).then(() => {
      setCopiedId(id);
      showToast('Link copied to clipboard', 'success');
      setTimeout(() => setCopiedId(null), 2500);
    }).catch(() => {
      showToast('Failed to copy to clipboard', 'error');
    });
  };

  const handleOpenScreen = (screenUrl) => {
    openExternalUrl(screenUrl);
  };

  const handleTestDevice = async (device) => {
    const uid = device.uid;
    setTestingDeviceMap(prev => ({ ...prev, [uid]: true }));
    const startTime = performance.now();
    try {
      if (device.category === 'display') {
        await displayService.testConnection(device.rawId);
      } else if (device.category === 'dispenser') {
        await dispenserService.testConnection(device.rawId);
      } else if (device.category === 'counter') {
        await apiService.post('/counters/' + device.rawId + '/test-connection', {});
      } else {
        await apiService.get('/system/status');
      }
      const elapsed = Math.round(performance.now() - startTime);
      setEndpointDiagnostics(prev => ({
        ...prev,
        [uid]: { tested: true, reachable: true, apiDurationMs: elapsed, message: 'Endpoint reachable', timestamp: new Date() }
      }));
      showToast(`${device.name}: endpoint verified (${elapsed}ms)`, 'info');
    } catch (err) {
      const elapsed = Math.round(performance.now() - startTime);
      setEndpointDiagnostics(prev => ({
        ...prev,
        [uid]: { tested: true, reachable: false, apiDurationMs: elapsed, message: err.message || 'Unreachable', timestamp: new Date() }
      }));
      showToast(`Endpoint test failed for ${device.name}`, 'error');
    } finally {
      setTestingDeviceMap(prev => ({ ...prev, [uid]: false }));
    }
  };

  const handleTestAllDevices = async () => {
    if (registeredDevices.length === 0) return;
    setIsTestingAll(true);
    await Promise.allSettled(registeredDevices.map(device => handleTestDevice(device)));
    setIsTestingAll(false);
    showToast('Endpoint scan complete', 'success');
  };

  const copyFirewallRule = (type = 'ps') => {
    const cmd = type === 'ps'
      ? `New-NetFirewallRule -DisplayName "QMS Server Port ${activePort}" -Direction Inbound -LocalPort ${activePort} -Protocol TCP -Action Allow -Profile Domain,Private`
      : `netsh advfirewall firewall add rule name="QMS Server Port ${activePort}" dir=in action=allow protocol=TCP localport=${activePort} profile=private,domain`;
    navigator.clipboard.writeText(cmd).then(() => {
      setFirewallCopied(type);
      showToast(type === 'ps' ? 'PowerShell command copied!' : 'CMD command copied!', 'success');
      setTimeout(() => setFirewallCopied(null), 2500);
    });
  };

  const renderStatusBadge = (device) => {
    if (device.connBadge === 'online') {
      return (
        <span className="conn-badge online" title={device.presenceDesc}>
          <span className="badge-dot green"></span>
          <span>Online</span>
        </span>
      );
    }
    if (device.connBadge === 'offline') {
      return (
        <span className="conn-badge offline" title={device.presenceDesc}>
          <span className="badge-dot red"></span>
          <span>Offline</span>
        </span>
      );
    }
    if (device.connBadge === 'endpoint_ready') {
      return (
        <span className="conn-badge endpoint-ready" title={device.presenceDesc}>
          <span className="badge-dot cyan"></span>
          <span>Ready</span>
        </span>
      );
    }
    return (
      <span className="conn-badge unknown" title={device.presenceDesc}>
        <span>Unknown</span>
      </span>
    );
  };

  const renderActionButtons = (device, { includeTest = false } = {}) => {
    const isCopied = copiedId === device.uid;
    const isTestingThis = testingDeviceMap[device.uid];
    return (
      <div className="actions-button-group">
        <button
          className={'btn-action-square ' + (isCopied ? 'copied' : '')}
          onClick={() => handleCopyText(device.url, device.uid)}
          title="Copy Link"
          aria-label="Copy Link"
        >
          {isCopied ? <Check size={16} /> : <Link size={16} />}
        </button>
        <button
          className="btn-action-square"
          onClick={() => handleOpenScreen(device.url)}
          title="Open Screen"
          aria-label="Open Screen"
        >
          <ExternalLink size={16} />
        </button>
        <button
          className="btn-action-square"
          onClick={() => setActiveQrModal({
            id: device.id,
            name: device.name,
            type: device.typeLabel,
            location: device.assignment || device.location,
            url: device.url,
            recommended: device.recommendedDevice
          })}
          title="QR Code"
          aria-label="QR Code"
        >
          <QrCode size={16} />
        </button>
        {includeTest && (
          <button
            className={'btn-action-square ' + (isTestingThis ? 'testing' : '')}
            onClick={() => handleTestDevice(device)}
            disabled={isTestingThis}
            title="Test Connection"
            aria-label="Test Connection"
          >
            <Activity size={16} className={isTestingThis ? 'spin-icon' : ''} />
          </button>
        )}
      </div>
    );
  };

  if (isLoading && !networkData) {
    return (
      <div className="screen-conn-wrapper">
        <div className="screen-conn-loading">
          <RefreshCw size={24} className="spin-icon" />
          <span>Loading screen connections...</span>
        </div>
      </div>
    );
  }

  if (error && !networkData) {
    return (
      <div className="screen-conn-wrapper">
        <div className="screen-conn-error-card">
          <AlertTriangle size={32} className="error-icon" />
          <h3>Unable to Load Screen Connections</h3>
          <p>{error}</p>
          <button className="btn-conn-retry" onClick={() => fetchAllFleetData(true)}>
            <RefreshCw size={15} />
            <span>Retry</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="screen-conn-wrapper">
      {toastNotification && (
        <div className={'screen-conn-toast ' + toastNotification.type}>
          {toastNotification.type === 'success' ? <CheckCircle2 size={16} />
            : toastNotification.type === 'error' ? <AlertTriangle size={16} />
              : <Info size={16} />}
          <span>{toastNotification.message}</span>
        </div>
      )}

      <div className="screen-conn-header">
        <h2 className="screen-conn-title">Screen Connections</h2>
      </div>

      <div className="server-address-strip">
        <div className="server-address-left">
          <span className="server-address-label">Server address</span>
          <div className="server-address-input-wrap">
            <input
              type="text"
              readOnly
              value={serverAddressUrl}
              className="server-address-input"
              onClick={(e) => e.target.select()}
            />
            <button
              className={'btn-server-copy ' + (copiedId === 'server-address' ? 'copied' : '')}
              onClick={() => handleCopyText(serverAddressUrl, 'server-address')}
              title="Copy server address"
            >
              {copiedId === 'server-address' ? <Check size={14} /> : <Copy size={14} />}
            </button>
          </div>
        </div>
        <button
          className={'btn-quiet-refresh ' + (isRefreshing ? 'refreshing' : '')}
          onClick={() => fetchAllFleetData(true)}
          disabled={isRefreshing}
          title="Refresh"
        >
          <RefreshCw size={14} className={isRefreshing ? 'spin-icon' : ''} />
        </button>
      </div>

      <div className="registered-devices-card" style={{ marginBottom: 16 }}>
        <div className="devices-table-toolbar">
          <h3 className="toolbar-section-title">Registered Workstations</h3>
          <div className="toolbar-actions-group">
            <button
              type="button"
              className="btn-quiet-refresh"
              onClick={handleIssuePairingCode}
              title="Issue pairing code"
            >
              <ShieldCheck size={14} />
              <span style={{ marginLeft: 6 }}>Issue pairing code</span>
            </button>
          </div>
        </div>
        {pairingInfo && (
          <div className="server-address-strip" style={{ marginBottom: 12 }}>
            <div className="server-address-left">
              <span className="server-address-label">Active pairing code</span>
              <strong style={{ fontSize: 22, letterSpacing: 2 }}>{pairingInfo.code}</strong>
              <span className="server-address-label">
                Expires {pairingInfo.expiresAt ? new Date(pairingInfo.expiresAt).toLocaleString() : ''}
              </span>
            </div>
          </div>
        )}
        {issuedDeviceToken && (
          <div className="screen-conn-toast warning" style={{ position: 'relative', marginBottom: 12 }}>
            <AlertTriangle size={16} />
            <span>
              Device token for <strong>{issuedDeviceToken.name || issuedDeviceToken.deviceId}</strong> — copy once:&nbsp;
              <code style={{ userSelect: 'all' }}>{issuedDeviceToken.token}</code>
            </span>
            <button type="button" className="btn-server-copy" onClick={() => handleCopyText(issuedDeviceToken.token, 'device-token')}>
              <Copy size={14} />
            </button>
          </div>
        )}
        <div className="devices-table-scroll">
          <table className="devices-table">
            <thead>
              <tr>
                <th>Device name</th>
                <th>Device ID</th>
                <th>Role</th>
                <th>Hostname</th>
                <th>IP</th>
                <th>Connection</th>
                <th>Status</th>
                <th>Version</th>
                <th>Last heartbeat</th>
                <th>Assigned</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {registeredWorkstations.length === 0 ? (
                <tr>
                  <td colSpan={11} style={{ textAlign: 'center', opacity: 0.7 }}>
                    No registered workstations yet. Install the same universal installer on a client PC and complete first-run setup.
                  </td>
                </tr>
              ) : (
                registeredWorkstations.map((ws) => {
                  const rowId = ws.id || ws.deviceId;
                  const busy = workstationBusyId === rowId;
                  return (
                    <tr key={rowId}>
                      <td>{ws.deviceName || '—'}</td>
                      <td><code style={{ fontSize: 11 }}>{ws.deviceId}</code></td>
                      <td>{ws.deviceRole}</td>
                      <td>{ws.hostname || '—'}</td>
                      <td>{ws.ipAddress || '—'}</td>
                      <td>
                        <span className={ws.isOnline ? 'status-online' : 'status-offline'}>
                          {ws.connection || (ws.isOnline ? 'online' : 'offline')}
                        </span>
                      </td>
                      <td>{ws.status}</td>
                      <td>{ws.softwareVersion || '—'}</td>
                      <td>{ws.lastHeartbeatAt ? new Date(ws.lastHeartbeatAt).toLocaleString() : '—'}</td>
                      <td>
                        {ws.assignedEntityType
                          ? `${ws.assignedEntityType}:${ws.assignedEntityId || ''}`
                          : '—'}
                      </td>
                      <td>
                        {ws.status === 'pending' && (
                          <button type="button" className="btn-action-square" disabled={busy} onClick={() => handleApproveWorkstation(ws)} title="Approve">
                            <CheckCircle2 size={14} />
                          </button>
                        )}
                        {ws.status !== 'disabled' && (
                          <button type="button" className="btn-action-square" disabled={busy} onClick={() => handleDisableWorkstation(ws)} title="Disable">
                            <XCircle size={14} />
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="registered-devices-card">
        <div className="devices-table-toolbar">
          <h3 className="toolbar-section-title">Screens</h3>
          <div className="toolbar-actions-group">
            <div className="devices-search-box">
              <Search size={14} className="search-icon" />
              <input
                type="text"
                placeholder="Search screens"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="devices-search-input"
              />
              {searchQuery && (
                <button className="btn-clear-search" onClick={() => setSearchQuery('')}>
                  <XCircle size={14} />
                </button>
              )}
            </div>
            <div className="filter-select-wrap">
              <select
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value)}
                className="filter-select"
              >
                <option value="all">All Types</option>
                <option value="waiting">Waiting / Display</option>
                <option value="counter">Counter screen</option>
                <option value="dispenser">Ticket dispenser</option>
              </select>
              <ChevronDown size={13} className="dropdown-arrow" />
            </div>
            <div className="view-mode-toggle-group">
              <button
                className={'btn-view-mode ' + (viewMode === 'table' ? 'active' : '')}
                onClick={() => setViewMode('table')}
                title="Table View"
              >
                <List size={15} />
              </button>
              <button
                className={'btn-view-mode ' + (viewMode === 'grid' ? 'active' : '')}
                onClick={() => setViewMode('grid')}
                title="Grid View"
              >
                <LayoutGrid size={15} />
              </button>
            </div>
          </div>
        </div>

        {viewMode === 'table' ? (
          <div className="table-responsive-container">
            <table className="devices-table">
              <thead>
                <tr>
                  <th className="th-device">Screen</th>
                  <th className="th-type">Type</th>
                  <th className="th-device">Assigned</th>
                  <th className="th-connection">Status</th>
                  <th className="th-actions">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredDevices.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="td-empty">
                      <div className="empty-devices-state">
                        <Search size={22} className="empty-icon" />
                        <p>No screens match the current filters.</p>
                      </div>
                    </td>
                  </tr>
                ) : (
                  filteredDevices.map((device) => (
                    <tr key={device.uid} className="device-row">
                      <td className="td-device">
                        <span className="device-display-name">{device.displayLabel}</span>
                      </td>
                      <td className="td-type">
                        <span className="device-type-label">{device.typeLabel}</span>
                      </td>
                      <td className="td-device">
                        <span className="device-type-label">{device.assignment}</span>
                      </td>
                      <td className="td-connection">{renderStatusBadge(device)}</td>
                      <td className="td-actions">{renderActionButtons(device)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="devices-cards-grid">
            {filteredDevices.map((device) => (
              <div key={device.uid} className="device-grid-card">
                <div className="grid-card-header">
                  <div>
                    <h4 className="grid-card-title">{device.name}</h4>
                    <p className="grid-card-meta">{device.typeLabel} · {device.assignment}</p>
                  </div>
                  {renderStatusBadge(device)}
                </div>
                <div className="grid-card-actions-bar">
                  {renderActionButtons(device)}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Advanced: diagnostics, firewall, generic links, server details */}
      <div className="server-details-accordion">
        <button
          className="accordion-toggle-btn"
          onClick={() => setShowAdvanced(prev => !prev)}
          aria-expanded={showAdvanced}
        >
          <div className="accordion-title-row">
            {showAdvanced ? <ChevronDown size={15} className="accordion-arrow" /> : <ChevronRight size={15} className="accordion-arrow" />}
            <span className="accordion-heading">Advanced</span>
            <span className="accordion-description">Diagnostics, firewall, server details</span>
          </div>
        </button>

        {showAdvanced && (
          <div className="accordion-content-panel">
            <div className="screen-conn-summary-grid" style={{ marginBottom: 16 }}>
              <div className="conn-summary-card">
                <div className="summary-icon-circle blue"><Monitor size={20} /></div>
                <div className="summary-content">
                  <span className="summary-label">Registered</span>
                  <span className="summary-value">{coverageStats.total}</span>
                </div>
              </div>
              <div className="conn-summary-card">
                <div className="summary-icon-circle green"><Monitor size={20} /></div>
                <div className="summary-content">
                  <span className="summary-label">Online</span>
                  <span className="summary-value">{coverageStats.onlineConfirmed || '—'}</span>
                </div>
              </div>
              <div className="conn-summary-card">
                <div className="summary-icon-circle red"><Monitor size={20} /></div>
                <div className="summary-content">
                  <span className="summary-label">Offline</span>
                  <span className="summary-value">{coverageStats.offlineCount || '—'}</span>
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
              <button
                className="btn-test-all"
                onClick={handleTestAllDevices}
                disabled={isTestingAll || registeredDevices.length === 0}
              >
                <Play size={12} className={isTestingAll ? 'spin-icon' : ''} fill="currentColor" />
                <span>{isTestingAll ? 'Testing...' : 'Test All Endpoints'}</span>
              </button>
              <button className="btn-firewall-rules" onClick={() => setShowFirewallModal(true)}>
                <ShieldCheck size={15} />
                <span>Firewall Rules</span>
              </button>
            </div>

            <div className="table-responsive-container" style={{ marginBottom: 16 }}>
              <table className="devices-table">
                <thead>
                  <tr>
                    <th>Device</th>
                    <th>Last Seen</th>
                    <th>Diagnostics</th>
                    <th>Test</th>
                  </tr>
                </thead>
                <tbody>
                  {registeredDevices.map(device => (
                    <tr key={'adv-' + device.uid}>
                      <td>{device.displayLabel}</td>
                      <td>{formatTimeAgo(device.lastSeenTimestamp)}</td>
                      <td>
                        <span title={device.presenceDesc}>
                          {device.presenceDesc}
                          {device.apiDurationMs != null ? ` · ${device.apiDurationMs}ms` : ''}
                        </span>
                      </td>
                      <td>{renderActionButtons(device, { includeTest: true })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="server-details-grid" style={{ marginBottom: 16 }}>
              <div className="detail-item">
                <div className="detail-label"><HardDrive size={13} /><span>Host Computer</span></div>
                <span className="detail-value">{networkData?.hostname || 'SERVER-PC'}</span>
              </div>
              <div className="detail-item">
                <div className="detail-label"><Network size={13} /><span>Active LAN IP</span></div>
                {networkData?.allInterfaces && networkData.allInterfaces.length > 1 ? (
                  <div className="adapter-selector-wrap">
                    <select
                      value={selectedIp}
                      onChange={(e) => {
                        setSelectedIp(e.target.value);
                        showToast(`Switched LAN IP to ${e.target.value}`, 'info');
                      }}
                      className="adapter-select"
                    >
                      {networkData.allInterfaces.map((iface, idx) => (
                        <option key={idx} value={iface.address}>
                          {iface.name}: {iface.address}
                        </option>
                      ))}
                    </select>
                    <ChevronDown size={13} className="adapter-dropdown-arrow" />
                  </div>
                ) : (
                  <span className="detail-value mono">{currentIp}:{activePort}</span>
                )}
              </div>
              <div className="detail-item">
                <div className="detail-label"><Globe size={13} /><span>Protocols</span></div>
                <div className="protocols-row">
                  <span className="proto-tag"><Radio size={11} /> Socket.IO</span>
                  <span className="proto-tag"><Globe size={11} /> REST API</span>
                </div>
              </div>
            </div>

            <div className="screen-links-card" style={{ boxShadow: 'none', border: '1px solid #e2e8f0' }}>
              <div className="screen-links-header">
                <h3 className="screen-links-title">Generic Screen Links</h3>
                <p className="screen-links-subtitle">System routes (not tied to a registered device).</p>
              </div>
              <div className="screen-links-grid">
                {systemScreenLinks.map((linkItem) => {
                  const IconComp = linkItem.icon;
                  const isCopied = copiedId === linkItem.id;
                  return (
                    <div key={linkItem.id} className="screen-link-item" onClick={() => handleOpenScreen(linkItem.url)} role="button" tabIndex={0}>
                      <div className="link-item-left">
                        <IconComp size={17} className="link-item-icon" />
                        <span className="link-item-title">{linkItem.title}</span>
                      </div>
                      <div className="link-item-actions-group" onClick={(e) => e.stopPropagation()}>
                        <button
                          className={'btn-link-action ' + (isCopied ? 'copied' : '')}
                          onClick={() => handleCopyText(linkItem.url, linkItem.id)}
                        >
                          {isCopied ? <Check size={14} /> : <Copy size={14} />}
                        </button>
                        <button className="btn-link-action" onClick={() => handleOpenScreen(linkItem.url)}>
                          <ExternalLink size={14} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </div>

      {activeQrModal && (
        <div className="conn-modal-overlay" onClick={() => setActiveQrModal(null)}>
          <div className="conn-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="conn-modal-header">
              <div className="conn-modal-title-group">
                <div className="modal-qr-icon"><QrCode size={20} /></div>
                <div>
                  <h4 className="modal-title">{activeQrModal.name}</h4>
                  <p className="modal-subtitle">{activeQrModal.type} · {activeQrModal.location}</p>
                </div>
              </div>
              <button className="btn-modal-close" onClick={() => setActiveQrModal(null)}>
                <XCircle size={20} />
              </button>
            </div>
            <div className="conn-modal-body">
              <div className="modal-qr-viewport">
                <div className="qr-container-box">
                  <QRCodeSVG value={activeQrModal.url} size={220} bgColor="#FFFFFF" fgColor="#0F172A" level="H" includeMargin={true} />
                </div>
              </div>
              <div className="modal-url-strip">
                <label className="modal-url-label">Screen URL</label>
                <div className="modal-url-box">
                  <input type="text" readOnly value={activeQrModal.url} className="modal-url-input" onClick={(e) => e.target.select()} />
                  <button
                    className={'btn-modal-copy ' + (copiedId === 'qr-url-copy' ? 'copied' : '')}
                    onClick={() => handleCopyText(activeQrModal.url, 'qr-url-copy')}
                  >
                    {copiedId === 'qr-url-copy' ? <Check size={14} /> : <Copy size={14} />}
                    <span>{copiedId === 'qr-url-copy' ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
              </div>
            </div>
            <div className="conn-modal-footer">
              <button className="btn-modal-launch" onClick={() => handleOpenScreen(activeQrModal.url)}>
                <ExternalLink size={15} />
                <span>Open Screen</span>
              </button>
              <button className="btn-modal-dismiss" onClick={() => setActiveQrModal(null)}>Close</button>
            </div>
          </div>
        </div>
      )}

      {showFirewallModal && (
        <div className="conn-modal-overlay" onClick={() => setShowFirewallModal(false)}>
          <div className="conn-modal-card firewall-modal" onClick={(e) => e.stopPropagation()}>
            <div className="conn-modal-header">
              <div className="conn-modal-title-group">
                <div className="modal-firewall-icon"><ShieldCheck size={20} /></div>
                <div>
                  <h4 className="modal-title">Windows Firewall Rules</h4>
                  <p className="modal-subtitle">Open inbound TCP port {activePort} for LAN screens.</p>
                </div>
              </div>
              <button className="btn-modal-close" onClick={() => setShowFirewallModal(false)}>
                <XCircle size={20} />
              </button>
            </div>
            <div className="conn-modal-body">
              <div className="firewall-command-block">
                <span className="cmd-label">PowerShell (Administrator):</span>
                <div className="cmd-code-row">
                  <code>{`New-NetFirewallRule -DisplayName "QMS Server Port ${activePort}" -Direction Inbound -LocalPort ${activePort} -Protocol TCP -Action Allow -Profile Domain,Private`}</code>
                  <button className={'btn-cmd-copy ' + (firewallCopied === 'ps' ? 'copied' : '')} onClick={() => copyFirewallRule('ps')}>
                    {firewallCopied === 'ps' ? <Check size={14} /> : <Copy size={14} />}
                    <span>{firewallCopied === 'ps' ? 'Copied!' : 'Copy'}</span>
                  </button>
                </div>
              </div>
              <div className="firewall-command-block">
                <span className="cmd-label">Command Prompt (Administrator):</span>
                <div className="cmd-code-row">
                  <code>{`netsh advfirewall firewall add rule name="QMS Server Port ${activePort}" dir=in action=allow protocol=TCP localport=${activePort} profile=private,domain`}</code>
                  <button className={'btn-cmd-copy ' + (firewallCopied === 'cmd' ? 'copied' : '')} onClick={() => copyFirewallRule('cmd')}>
                    {firewallCopied === 'cmd' ? <Check size={14} /> : <Copy size={14} />}
                    <span>{firewallCopied === 'cmd' ? 'Copied!' : 'Copy'}</span>
                  </button>
                </div>
              </div>
            </div>
            <div className="conn-modal-footer">
              <button className="btn-modal-dismiss" onClick={() => setShowFirewallModal(false)}>Done</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ConnectionCenter;
