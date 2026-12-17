import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { ticketService } from "../services/ticketService";
import { dispenserService } from "../services/dispenserService";
import { useSettings } from "../context/SettingsContext";
import { authService } from "../services/authService";
import { useSocket } from "../context/SocketContext";
import { apiService } from "../services/apiService";
import { useDeviceConnectionKeepalive } from "../hooks/useDeviceConnectionKeepalive";
import OrganizationBrand from "../components/OrganizationBrand";
import { resolveOrganizationName } from "../utils/organizationBranding";
import {
  resolveDispenserPrintSettings,
  PRINT_MODES,
  makePrintRequestId
} from "../utils/printRouting";
import { printViaBrowserBridge, isBrowserBridgeAvailable, checkBridgeConnection } from "../utils/browserPrintBridge";
import {
  Maximize2,
  Minimize2,
  MessageSquareHeart,
  RefreshCw,
  AlertTriangle,
  Ban,
  Printer,
  Hand,
  CheckCircle2,
  RotateCw,
  Users,
  ArrowRight,
  ArrowLeft,
  Loader2,
  Building2,
  Info,
  Receipt,
  X,
  Bell,
  UserCheck,
  ClipboardList,
  IdCard,
  Briefcase,
  Headphones,
  Globe
} from "lucide-react";
import { useTranslation, normalizeUiLanguage } from "../utils/i18n";
import FeedbackDispenser from "./FeedbackDispenser";
import "../styles/TicketDispenser.css";

const TicketDispenserKiosk = () => {
  const { settings } = useSettings();
  const [kioskLangOverride, setKioskLangOverride] = useState(null);
  const { lang: kioskLang, isRtl, dir, t, resolveLocalizedName } = useTranslation(kioskLangOverride);
  const navigate = useNavigate();
  const params = useParams();
  const {
    socket: ioSocket,
    isConnected,
    ensureConnected,
    on,
    off,
  } = useSocket();

  // Core Data States
  const [departmentsList, setDepartmentsList] = useState([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [currentDispenser, setCurrentDispenser] = useState(null);
  const [dispenserDisabled, setDispenserDisabled] = useState(false);
  const [disabledMessage, setDisabledMessage] = useState("");
  // 'online' | 'reconnecting' | 'offline' — offline only for genuine network/app failure
  const [connectionStatus, setConnectionStatus] = useState("online");

  // Kiosk Non-Blocking Status & Hardware State
  const [kioskStatus, setKioskStatus] = useState(null); // { type: 'printing'|'collect'|'error'|'uncertain', message: string, ticketNumber?: string, canRetry?: boolean, isUncertain?: boolean }
  const [retainedTicket, setRetainedTicket] = useState(null); // Preserved for safe reprint without creating duplicate
  const [printerSetupWarning, setPrinterSetupWarning] = useState(null); // Pre-flight setup alert banner
  const [isReprinting, setIsReprinting] = useState(false);
  const [retryModalOpen, setRetryModalOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [activeDeptId, setActiveDeptId] = useState(null);
  const [feedbackModeActive, setFeedbackModeActive] = useState(false);
  const autoDismissTimerRef = useRef(null);

  // Interaction & Debounce States
  const [printingStates, setPrintingStates] = useState({});
  const [currentTime, setCurrentTime] = useState(new Date());
  // Fullscreen State & Synchronization
  const [isFullscreen, setIsFullscreen] = useState(
    typeof document !== "undefined"
      ? Boolean(
          document.fullscreenElement ||
          document.webkitFullscreenElement ||
          document.mozFullScreenElement ||
          document.msFullscreenElement
        )
      : false
  );
  const printQueueRef = useRef(new Map());
  const isIssuingRef = useRef(false);
  const inFlightAbortControllerRef = useRef(null);
  const lastReloadTimeRef = useRef(Date.now());
  const autoReloadIntervalRef = useRef(null);
  const clockIntervalRef = useRef(null);
  const pendingRequestIdByDeptRef = useRef(new Map()); // departmentId -> requestId
  const pendingDeptTapRef = useRef(null); // held department during reconnect (single)
  const offlineSinceRef = useRef(null);
  const generateNewTicketRef = useRef(null);
  const processedTestPrintIdsRef = useRef(new Map()); // requestId -> timestamp
  const queueReloadTimerRef = useRef(null);
  const deferredQueueReloadRef = useRef(false);

  // Extract dispenserId from params or hash route (e.g. /#/dispenser/DISP-01)
  const targetDispenserId =
    params.dispenserId ||
    (typeof window !== "undefined" && window.location.hash.includes("/dispenser/")
      ? window.location.hash.split("/dispenser/")[1]?.split("?")[0]
      : null);

  const dispenserSettings = settings?.dispenserSettings || {};
  const hospitalTitle = resolveOrganizationName(settings || dispenserSettings);
  const welcomeMessage =
    currentDispenser?.name || dispenserSettings.welcomeMessage || "SELF SERVICE TICKET DISPENSER";
  const organizationTagline = (settings?.hospitalTagline || "").trim();
  const maxWaitCap = (() => {
    const n = Number(settings?.maxWaitTime);
    return Number.isFinite(n) ? Math.max(5, Math.min(120, n)) : 30;
  })();
  const clampWaitMinutes = (value) => {
    const n = Number(value);
    const base = Number.isFinite(n) && n > 0 ? n : 10;
    return Math.min(base, maxWaitCap);
  };
  const welcomeSubtitle = currentDispenser?.location
    ? `Location: ${currentDispenser.location}`
    : (organizationTagline || dispenserSettings.welcomeSubtitle || "Please select your department to get a queue token");

  const safeStr = (val, fallback = "") => {
    if (val === null || val === undefined) return fallback;
    if (typeof val === "string") return val;
    if (typeof val === "number") return String(val);
    if (typeof val === "object") {
      return val.name || val.title || val.label || val.ticketNumber || val.code || fallback;
    }
    return String(val);
  };

  // Real-time Clock Timer
  useEffect(() => {
    clockIntervalRef.current = setInterval(() => {
      setCurrentTime(new Date());
    }, 1000);
    return () => {
      if (clockIntervalRef.current) clearInterval(clockIntervalRef.current);
    };
  }, []);

  // Fullscreen Toggle Handler & Event Synchronization (including Esc key)
  const toggleFullscreen = useCallback(async () => {
    if (typeof document === "undefined") return;
    try {
      const fsElement =
        document.fullscreenElement ||
        document.webkitFullscreenElement ||
        document.mozFullScreenElement ||
        document.msFullscreenElement;

      if (!fsElement) {
        const root = document.documentElement;
        if (root.requestFullscreen) {
          await root.requestFullscreen();
        } else if (root.webkitRequestFullscreen) {
          await root.webkitRequestFullscreen();
        } else if (root.mozRequestFullScreen) {
          await root.mozRequestFullScreen();
        } else if (root.msRequestFullscreen) {
          await root.msRequestFullscreen();
        }
      } else {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else if (document.webkitExitFullscreen) {
          await document.webkitExitFullscreen();
        } else if (document.mozCancelFullScreen) {
          await document.mozCancelFullScreen();
        } else if (document.msExitFullscreen) {
          await document.msExitFullscreen();
        }
      }
    } catch (err) {
      console.warn("Fullscreen toggle notice:", err?.message || err);
    }
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;

    const handleFullscreenChange = () => {
      const activeFs = Boolean(
        document.fullscreenElement ||
        document.webkitFullscreenElement ||
        document.mozFullScreenElement ||
        document.msFullscreenElement
      );
      setIsFullscreen(activeFs);
    };

    document.addEventListener("fullscreenchange", handleFullscreenChange);
    document.addEventListener("webkitfullscreenchange", handleFullscreenChange);
    document.addEventListener("mozfullscreenchange", handleFullscreenChange);
    document.addEventListener("MSFullscreenChange", handleFullscreenChange);

    handleFullscreenChange();

    return () => {
      document.removeEventListener("fullscreenchange", handleFullscreenChange);
      document.removeEventListener("webkitfullscreenchange", handleFullscreenChange);
      document.removeEventListener("mozfullscreenchange", handleFullscreenChange);
      document.removeEventListener("MSFullscreenChange", handleFullscreenChange);
    };
  }, []);

  // Access Validation & Init
  useEffect(() => {
    const kioskPath = targetDispenserId ? `/dispenser/${targetDispenserId}` : '/dispenser';
    const goToDispenserLogin = async () => {
      // Prefer the stable bound login link for this exact kiosk when available
      let loginPath = '/login/dispenser';
      if (targetDispenserId) {
        try {
          const res = await dispenserService.getDispenser(targetDispenserId);
          const disp = res?.dispenser || res;
          if (disp?.deviceLoginToken) {
            loginPath = `/login/dispenser?t=${encodeURIComponent(disp.deviceLoginToken)}`;
          } else if (disp?.loginUrl && String(disp.loginUrl).includes('/login/dispenser')) {
            try {
              const u = new URL(disp.loginUrl);
              loginPath = `${u.hash.replace(/^#/, '') || u.pathname}${u.search || ''}` || loginPath;
            } catch (_) {
              const idx = String(disp.loginUrl).indexOf('/#/');
              if (idx >= 0) loginPath = String(disp.loginUrl).slice(idx + 2);
            }
          }
        } catch (_) {
          // Deleted/disabled kiosk: still send to login (resolve will show unavailable)
        }
      }
      navigate(loginPath, { replace: true, state: { from: kioskPath } });
    };

    if (!authService.isAuthenticated()) {
      goToDispenserLogin();
      return;
    }
    const accessValidation = authService.validateComponentAccess("dispenser");
    if (!accessValidation.valid) {
      navigate(accessValidation.redirect);
      return;
    }

    // Verify kiosk identity binding:
    // If route specifies a target dispenser (e.g. /#/dispenser/DISP-06),
    // ensure authenticated user belongs to THIS dispenser (admins use Admin login only).
    const currentUser = authService.getCurrentUser();
    if (targetDispenserId && currentUser) {
      const role = String(currentUser.role || '').toLowerCase();
      if (role === 'admin') {
        console.warn(`🛑 Admin session blocked from dispenser kiosk "${targetDispenserId}".`);
        authService.clearSession?.();
        goToDispenserLogin();
        return;
      }
      if (role === 'dispenser') {
        const userDispId = currentUser.dispenser?.dispenser_id ||
                           currentUser.dispenser?.dispenserId ||
                           currentUser.dispenserId ||
                           currentUser.dispenser_id;
        const userUuid = currentUser.dispenser?.id || currentUser.dispenser?._id;
        const isMatchingDispenser = (
          (userDispId && String(userDispId).toLowerCase() === String(targetDispenserId).toLowerCase()) ||
          (userUuid && String(userUuid).toLowerCase() === String(targetDispenserId).toLowerCase())
        );
        if (!isMatchingDispenser) {
          console.warn(`🛑 Dispenser kiosk mismatch: Route is for "${targetDispenserId}", but tab is signed in as "${userDispId}". Clearing mismatched session.`);
          authService.clearSession?.();
          goToDispenserLogin();
          return;
        }
      }
    }

    const disableContextMenu = (e) => e.preventDefault();
    document.addEventListener("contextmenu", disableContextMenu);

    loadDispenserData(true);
    startAutoReload();

    return () => {
      document.removeEventListener("contextmenu", disableContextMenu);
      stopAutoReload();
      if (autoDismissTimerRef.current) clearTimeout(autoDismissTimerRef.current);
      if (inFlightAbortControllerRef.current) inFlightAbortControllerRef.current.abort();
      printQueueRef.current.clear();
      pendingDeptTapRef.current = null;
    };
  }, [navigate, targetDispenserId]);

  const dispRoomId =
    currentDispenser?.id ||
    targetDispenserId ||
    currentDispenser?.dispenserId ||
    "DISP-01";

  const restoreDispenserState = useCallback(async () => {
    setConnectionStatus("online");
    offlineSinceRef.current = null;
    await loadDispenserData(false);
    const held = pendingDeptTapRef.current;
    if (held && !isIssuingRef.current) {
      pendingDeptTapRef.current = null;
      console.log("🔁 [Dispenser] Completing held department tap after reconnect:", held.name);
      if (typeof generateNewTicketRef.current === "function") {
        generateNewTicketRef.current(held);
      }
    }
  }, []);

  const isElectronKiosk = typeof window !== 'undefined' && Boolean(window.electronAPI && typeof window.electronAPI.printLocalReceipt === 'function');
  const isBridgeKiosk = !isElectronKiosk && isBrowserBridgeAvailable();
  const printerName = currentDispenser?.settings?.printerName || currentDispenser?.printerName;
  const isPrintingCapable = isElectronKiosk || isBridgeKiosk;
  const clientType = isElectronKiosk ? 'electron' : (isBridgeKiosk ? 'hardware_bridge' : 'web_kiosk');

  const dispenserJoinPayload = useMemo(() => ({
    dispenserId: dispRoomId,
    token: authService.getToken(),
    deviceToken: currentDispenser?.deviceToken || currentDispenser?.deviceLoginToken,
    isPrintingCapable,
    clientType,
    printerName
  }), [dispRoomId, currentDispenser?.deviceToken, currentDispenser?.deviceLoginToken, isPrintingCapable, clientType, printerName]);

  useDeviceConnectionKeepalive({
    bindingKey: `dispenser:${dispRoomId}`,
    joinEvent: "join-dispenser",
    joinPayload: dispenserJoinPayload,
    heartbeatEvent: "dispenser-heartbeat",
    heartbeatPayload: dispenserJoinPayload,
    enableWakeLock: true,
    onRestored: restoreDispenserState,
  });

  // Map socket lifecycle → kiosk connection UX (never hard-block on brief reconnect)
  useEffect(() => {
    const mapStatus = () => {
      if (ioSocket?.connected || isConnected) {
        setConnectionStatus("online");
        offlineSinceRef.current = null;
        return;
      }
      const networkOnline = typeof navigator === "undefined" || navigator.onLine;
      if (!networkOnline) {
        setConnectionStatus("offline");
        if (!offlineSinceRef.current) offlineSinceRef.current = Date.now();
        return;
      }
      // Visible transport loss while network reports online → reconnecting, not dead
      setConnectionStatus("reconnecting");
      if (!offlineSinceRef.current) offlineSinceRef.current = Date.now();
      // After prolonged failure with no recovery, surface offline (app/server down)
      if (offlineSinceRef.current && Date.now() - offlineSinceRef.current > 90000) {
        setConnectionStatus("offline");
      }
    };

    mapStatus();

    const onConnStatus = (event) => {
      const status = event?.detail?.status;
      const networkOnline = event?.detail?.networkOnline !== false &&
        (typeof navigator === "undefined" || navigator.onLine);
      if (status === "connected") {
        setConnectionStatus("online");
        offlineSinceRef.current = null;
        restoreDispenserState();
      } else if (status === "reconnecting") {
        setConnectionStatus(networkOnline ? "reconnecting" : "offline");
      } else if (status === "disconnected" || status === "failed") {
        setConnectionStatus(networkOnline ? "reconnecting" : "offline");
        ensureConnected({ reason: "dispenser-status", maxAttempts: 5 }).catch(() => {});
      }
    };

    const onOffline = () => {
      setConnectionStatus("offline");
      offlineSinceRef.current = Date.now();
    };
    const onOnline = () => {
      setConnectionStatus("reconnecting");
      ensureConnected({ reason: "dispenser-online", maxAttempts: 5 }).catch(() => {});
    };

    window.addEventListener("qms:connection-status", onConnStatus);
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("qms:connection-status", onConnStatus);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
    };
  }, [ioSocket, isConnected, ensureConnected, restoreDispenserState]);

  // Socket.IO queue/event listeners (raw io client)
  useEffect(() => {
    if (!ioSocket) return undefined;

    const handleRecovered = () => {
      setPrintingStates({});
      printQueueRef.current.clear();
      loadDispenserData(false);
    };

    const handleStatusUpdated = (data) => {
      if (
        !targetDispenserId ||
        data.dispenserId === targetDispenserId ||
        data.dispenserId === currentDispenser?.dispenserId ||
        data.dispenserId === currentDispenser?.id
      ) {
        setDispenserDisabled(!data.enabled);
        setDisabledMessage(
          !data.enabled
            ? "Ticket Dispenser has been disabled by administrator."
            : ""
        );
      }
    };

    const handleDispenserUpdated = (data) => {
      if (data && data.type === "delete") {
        const deletedId = data.dispenserId;
        if (
          deletedId &&
          (deletedId === targetDispenserId ||
            deletedId === currentDispenser?.dispenserId ||
            deletedId === currentDispenser?.id)
        ) {
          setDispenserDisabled(true);
          setDisabledMessage(`Ticket Dispenser "${deletedId}" has been removed by administrator.`);
          setDepartmentsList([]);
          return;
        }
      }
      loadDispenserData(false);
    };

    const handleQueueChange = () => {
      // Never trigger 6 parallel HTTP requests mid-print; debounce & defer while issuing a ticket
      if (isIssuingRef.current) {
        deferredQueueReloadRef.current = true;
        return;
      }
      if (queueReloadTimerRef.current) {
        clearTimeout(queueReloadTimerRef.current);
      }
      queueReloadTimerRef.current = setTimeout(() => {
        queueReloadTimerRef.current = null;
        if (!isIssuingRef.current) {
          loadDispenserData(false);
        } else {
          deferredQueueReloadRef.current = true;
        }
      }, 450);
    };

    const handleResetAllTickets = () => {
      console.log("🔄 All tickets reset event received on dispenser, resetting state");
      setRetainedTicket(null);
      setPrintingStates({});
      setKioskStatus(null);
      pendingDeptTapRef.current = null;
      loadDispenserData(false);
    };

    const handleCheckDispenserPrinter = async (data) => {
      if (!data || !data.requestId) return;
      const { requestId, printMode, targetPrinterName } = data;
      const pMode = printMode || currentDispenser?.settings?.printMode;
      const pName = targetPrinterName || currentDispenser?.settings?.printerName;

      let responsePayload = {
        requestId,
        verified: true,
        printMode: pMode,
        targetPrinter: pName || 'Default',
        status: 'ready',
        message: 'Printer check passed'
      };

      try {
        if (pMode === PRINT_MODES.ELECTRON_LOCAL) {
          if (typeof window === 'undefined' || !window.electronAPI || typeof window.electronAPI.getLocalPrinters !== 'function') {
            responsePayload = {
              requestId,
              verified: false,
              printMode: pMode,
              targetPrinter: pName,
              status: 'offline',
              code: 'NO_ELECTRON_ACCESS',
              message: 'Dispenser is open in a standard browser without Electron printer access.',
              setupProblem: 'Kiosk PC must run inside the HitzQMS application (Hospital-QMS.exe) to use local thermal printers.'
            };
          } else {
            const epRes = await window.electronAPI.getLocalPrinters();
            const printers = (epRes && epRes.printers) || (Array.isArray(epRes) ? epRes : []);
            if (!printers.length) {
              responsePayload = {
                requestId,
                verified: false,
                printMode: pMode,
                targetPrinter: pName,
                status: 'offline',
                code: 'NO_LOCAL_PRINTERS',
                message: 'No printers detected on this kiosk PC.',
                setupProblem: 'No printers are installed in Windows on this kiosk device.'
              };
            } else if (pName) {
              const matched = printers.find(p => String(p.name).toLowerCase() === String(pName).toLowerCase());
              if (!matched) {
                responsePayload = {
                  requestId,
                  verified: false,
                  printMode: pMode,
                  targetPrinter: pName,
                  status: 'missing',
                  code: 'PRINTER_NOT_FOUND',
                  message: `Configured printer "${pName}" not found on this kiosk. Found: ${printers.map(p => p.name).join(', ')}`,
                  setupProblem: `Printer "${pName}" is not installed in Windows on this kiosk PC. Available: ${printers.map(p => p.name).join(', ')}`,
                  printers: printers.map(p => p.name)
                };
              } else if (matched.isOffline || matched.isNotReady || matched.readinessCode) {
                responsePayload = {
                  requestId,
                  verified: false,
                  printMode: pMode,
                  targetPrinter: pName,
                  status: matched.isOffline ? 'offline' : 'error',
                  code: matched.readinessCode || (matched.isOffline ? 'PRINTER_OFFLINE' : 'PRINTER_NOT_READY'),
                  message: `Printer "${pName}" is not ready on this kiosk PC (${matched.readinessLabel || matched.status}).`,
                  setupProblem: matched.isOffline
                    ? `Check USB/network cable and power switch for "${pName}". Windows reports it is offline.`
                    : `Clear printer errors and stuck spooler jobs for "${pName}" before printing.`,
                  details: matched
                };
              } else {
                responsePayload = {
                  requestId,
                  verified: true,
                  printMode: pMode,
                  targetPrinter: pName,
                  status: 'ready',
                  message: `Local Electron printer "${pName}" is connected and ready.`,
                  details: matched,
                  printers: printers.map(p => p.name)
                };
              }
            } else {
              responsePayload = {
                requestId,
                verified: true,
                printMode: pMode,
                targetPrinter: 'Auto-select',
                status: 'ready',
                message: `Local Electron printing available (${printers.length} printers detected).`,
                printers: printers.map(p => p.name)
              };
            }
          }
        } else if (pMode === PRINT_MODES.BROWSER_BRIDGE) {
          const bridgeResult = await checkBridgeConnection({ targetPrinterName: pName });
          responsePayload = {
            requestId,
            verified: bridgeResult.ok,
            printMode: pMode,
            targetPrinter: pName,
            status: bridgeResult.ok ? 'ready' : (bridgeResult.status || 'offline'),
            code: bridgeResult.code,
            message: bridgeResult.ok ? 'QZ Tray bridge is connected and ready.' : bridgeResult.error,
            setupProblem: bridgeResult.ok ? null : bridgeResult.error,
            printers: bridgeResult.printers || []
          };
        }
      } catch (err) {
        responsePayload = {
          requestId,
          verified: false,
          printMode: pMode,
          status: 'error',
          message: err.message || 'Diagnostic query failed on dispenser device'
        };
      }

      if (ioSocket) {
        ioSocket.emit('dispenser-printer-result', responsePayload);
      }
    };

    const handlePrintDispenserTestReceipt = async (data) => {
      if (!data || !data.requestId) return;
      const { requestId, printSettings, testTicketData, html } = data;

      // Duplicate request-ID suppression before hardware submission
      const now = Date.now();
      if (processedTestPrintIdsRef.current) {
        for (const [id, ts] of processedTestPrintIdsRef.current.entries()) {
          if (now - ts > 60000) processedTestPrintIdsRef.current.delete(id);
        }

        if (processedTestPrintIdsRef.current.has(requestId)) {
          console.warn(`🛑 [Dispenser] Duplicate test print request detected (${requestId}). Suppressing duplicate hardware submission.`);
          return;
        }
        processedTestPrintIdsRef.current.set(requestId, now);
      }

      const pMode = printSettings?.printMode || currentDispenser?.settings?.printMode;
      const pName = printSettings?.printerName || currentDispenser?.settings?.printerName;

      let resultPayload = {
        requestId,
        success: false,
        printerName: pName,
        error: null
      };

      try {
        if (pMode === PRINT_MODES.ELECTRON_LOCAL) {
          if (typeof window === 'undefined' || !window.electronAPI || typeof window.electronAPI.printLocalReceipt !== 'function') {
            resultPayload.error = "Kiosk PC is open in a standard browser without Electron thermal printer access.";
          } else {
            const localRes = await window.electronAPI.printLocalReceipt(
              {
                ...(testTicketData || {}),
                isTestPrint: true,
                isReprint: false
              },
              { printerName: pName }
            );
            if (localRes && localRes.submitted) {
              resultPayload.success = true;
              resultPayload.printerName = localRes.printerName || pName;
              resultPayload.message = `Hardware test receipt printed locally on kiosk "${resultPayload.printerName}" via Electron.`;
            } else {
              resultPayload.error = localRes?.error || "Local thermal printer rejected test job";
            }
          }
        } else if (pMode === PRINT_MODES.BROWSER_BRIDGE) {
          if (!isBrowserBridgeAvailable()) {
            resultPayload.error = "QZ Tray bridge is not loaded or active on this kiosk PC.";
          } else {
            const bridgeRes = await printViaBrowserBridge(
              { receiptHtml: html, printerName: pName },
              { printerName: pName, html }
            );
            if (bridgeRes && bridgeRes.success) {
              resultPayload.success = true;
              resultPayload.printerName = bridgeRes.printerName || pName;
              resultPayload.message = `Hardware test receipt printed on kiosk "${resultPayload.printerName}" via QZ Tray bridge.`;
            } else {
              resultPayload.error = bridgeRes?.error || "QZ Tray bridge failed to dispatch test job";
            }
          }
        } else {
          resultPayload.error = `Dispenser is not configured for local or bridge printing (mode: ${pMode || 'unknown'}).`;
        }
      } catch (err) {
        resultPayload.error = err.message || "Failed to execute hardware test print on dispenser device";
      }

      if (ioSocket) {
        ioSocket.emit('dispenser-test-print-result', resultPayload);
      }
    };

    const handleJoinDenied = (data) => {
      console.warn("🛑 [Dispenser] Join denied by server:", data);
      if (data?.code === "DISPENSER_DISABLED") {
        setDispenserDisabled(true);
        setDisabledMessage(data.message || "Ticket Dispenser has been disabled by administrator.");
      } else if (data?.code === "DISPENSER_NOT_FOUND") {
        setDispenserDisabled(true);
        setDisabledMessage(data.message || `Ticket Dispenser "${data.dispenserId || dispRoomId}" not found or has been removed.`);
        setDepartmentsList([]);
      } else if (data?.code === "UNAUTHORIZED_DISPENSER") {
        setConnectionStatus("offline");
        setKioskStatus({
          type: "error",
          message: data.message || "Kiosk device unauthorized for this dispenser."
        });
      }
    };

    const unsubs = [
      on("system-recovered", handleRecovered),
      on("system-auto-recovered", handleRecovered),
      on("dispenser-status-updated", handleStatusUpdated),
      on("dispenser-updated", handleDispenserUpdated),
      on("ticket-generated", handleQueueChange),
      on("queue-count-updated", handleQueueChange),
      on("token-called", handleQueueChange),
      on("token-completed", handleQueueChange),
      on("all-tickets-reset", handleResetAllTickets),
      on("tickets-cleared", handleResetAllTickets),
      on("ticket-numbers-reset", handleResetAllTickets),
      on("check-dispenser-printer", handleCheckDispenserPrinter),
      on("print-dispenser-test-receipt", handlePrintDispenserTestReceipt),
      on("dispenser-join-denied", handleJoinDenied),
    ];

    return () => {
      if (queueReloadTimerRef.current) {
        clearTimeout(queueReloadTimerRef.current);
        queueReloadTimerRef.current = null;
      }
      unsubs.forEach((fn) => {
        if (typeof fn === "function") fn();
      });
    };
  }, [ioSocket, on, off, targetDispenserId, currentDispenser?.id, currentDispenser?.dispenserId]);

  // Silent Auto-Reload
  const startAutoReload = () => {
    if (autoReloadIntervalRef.current) clearInterval(autoReloadIntervalRef.current);
    autoReloadIntervalRef.current = setInterval(() => {
      const now = Date.now();
      const timeSinceLastReload = now - lastReloadTimeRef.current;
      if (timeSinceLastReload >= 45000 && !isIssuingRef.current && !isSubmitting) {
        lastReloadTimeRef.current = now;
        loadDispenserData(false);
      }
    }, 5000);
  };

  const stopAutoReload = () => {
    if (autoReloadIntervalRef.current) {
      clearInterval(autoReloadIntervalRef.current);
      autoReloadIntervalRef.current = null;
    }
  };

  // Live Data Loader
  const loadDispenserData = async (isInitial = false) => {
    try {
      if (isInitial) setInitialLoading(true);

      const [allDepartments, queueStatsRes, dispenserRes] = await Promise.all([
        ticketService.getDepartments().catch((err) => {
          console.error("Error loading departments:", err);
          return [];
        }),
        ticketService.getQueueStats().catch((err) => {
          console.warn("Queue stats fetch notice:", err.message);
          return [];
        }),
        targetDispenserId
          ? dispenserService.getDispenser(targetDispenserId).catch((err) => {
              console.error("Error loading dispenser config:", err);
              return null;
            })
          : Promise.resolve(null),
      ]);

      const activeDepartments = (allDepartments || []).filter((dept) => dept.active !== false);

      // Create a lookup map of queue statistics
      const statsMap = new Map();
      if (Array.isArray(queueStatsRes)) {
        queueStatsRes.forEach((stat) => {
          const deptId = stat.departmentId || stat.id || stat._id;
          if (deptId) {
            statsMap.set(String(deptId), stat);
          }
        });
      }

      // Merge queue stats with departments
      const enrichedDepartments = activeDepartments.map((dept) => {
        const deptId = String(dept._id || dept.id);
        const stats = statsMap.get(deptId);
        return {
          ...dept,
          waitingCount: stats ? stats.waitingCount : dept.waitingCount || 0,
          estimatedWaitTime: stats ? stats.estimatedWaitTime : dept.estimatedWaitTime || 10,
        };
      });

      if (dispenserRes && dispenserRes.success && dispenserRes.dispenser) {
        const disp = dispenserRes.dispenser;
        if (String(disp.deviceMode || disp.device_mode || 'ticket').toLowerCase() === 'feedback') {
          navigate(`/feedback-kiosk/${disp.dispenserId || targetDispenserId || ''}`, { replace: true });
          return;
        }
        setCurrentDispenser(disp);

        if (disp.isDeleted) {
          setDispenserDisabled(true);
          setDisabledMessage(`Ticket Dispenser "${targetDispenserId}" has been deleted.`);
          setDepartmentsList([]);
          return;
        }

        setDispenserDisabled(!disp.enabled);
        setDisabledMessage(
          !disp.enabled
            ? "This Ticket Dispenser is currently disabled by administrator."
            : ""
        );

        // Filter assigned departments in exact configured button order
        if (Array.isArray(disp.departments) && disp.departments.length > 0) {
          const assignedDeptIds = disp.departments
            .map((d) => (typeof d === "object" && d !== null ? String(d._id || d.id) : String(d)))
            .filter(Boolean);

          const orderedDepts = assignedDeptIds
            .map((deptId) => enrichedDepartments.find((d) => String(d._id || d.id) === String(deptId)))
            .filter(Boolean);

          setDepartmentsList(orderedDepts);
        } else {
          setDepartmentsList(enrichedDepartments);
        }
      } else if (targetDispenserId) {
        // Unknown or deleted dispenser requested in route
        setCurrentDispenser(null);
        setDispenserDisabled(true);
        setDisabledMessage(`Ticket Dispenser "${targetDispenserId}" is not registered or has been removed.`);
        setDepartmentsList([]);
      } else {
        // General unmanaged kiosk
        setCurrentDispenser(null);
        setDispenserDisabled(false);
        setDisabledMessage("");
        setDepartmentsList(enrichedDepartments);
      }
    } catch (error) {
      console.error("Error loading dispenser data:", error);
    } finally {
      if (isInitial) setInitialLoading(false);
    }
  };

  // Pre-flight check: display setup problems BEFORE printing; never silently switch routes
  useEffect(() => {
    if (!currentDispenser) return;
    const printCfg = resolveDispenserPrintSettings(currentDispenser?.settings || {}, {
      preferElectronLocal: isElectronKiosk
    });
    const printEnabled = currentDispenser?.settings?.printEnabled !== false;
    if (!printEnabled) {
      setPrinterSetupWarning(null);
      return;
    }

    if (printCfg.printMode === PRINT_MODES.ELECTRON_LOCAL) {
      if (typeof window === "undefined" || !window.electronAPI || typeof window.electronAPI.getLocalPrinters !== "function") {
        setPrinterSetupWarning(
          "PRINTER SETUP NOTICE: This kiosk is configured for Electron Local printing, but is running in a standard web browser without Electron printer access. Please launch inside the HitzQMS Electron app, or switch Print Mode to Server Printer in Admin Settings."
        );
      } else {
        window.electronAPI.getLocalPrinters().then((epRes) => {
          const printers = (epRes && epRes.printers) || (Array.isArray(epRes) ? epRes : []);
          if (printCfg.printerName) {
            const match = printers.find((p) => String(p.name).toLowerCase() === String(printCfg.printerName).toLowerCase());
            if (!match) {
              setPrinterSetupWarning(`PRINTER SETUP WARNING: Configured printer "${printCfg.printerName}" was not found in Windows on this kiosk device.`);
            } else if (match.isOffline || match.isNotReady || match.readinessCode) {
              setPrinterSetupWarning(
                `PRINTER SETUP NOTICE: Configured printer "${printCfg.printerName}" is not ready (${match.readinessLabel || match.status}). Clear errors/stuck jobs before issuing tickets.`
              );
            } else {
              setPrinterSetupWarning(null);
            }
          } else if (!printCfg.printerName) {
            setPrinterSetupWarning(
              'PRINTER SETUP NOTICE: No printer name saved on this dispenser. Save an explicit printer in Admin → Dispensers to avoid ambiguous routing.'
            );
          } else {
            setPrinterSetupWarning(null);
          }
        }).catch(() => setPrinterSetupWarning(null));
      }
    } else if (printCfg.printMode === PRINT_MODES.BROWSER_BRIDGE) {
      if (!isBrowserBridgeAvailable()) {
        setPrinterSetupWarning(
          "PRINTER SETUP NOTICE: This kiosk is configured for Browser Bridge (QZ Tray), but QZ Tray is not detected on this PC. Please start QZ Tray or switch to Server Printer."
        );
      } else {
        setPrinterSetupWarning(null);
      }
    } else {
      setPrinterSetupWarning(null);
    }
  }, [currentDispenser]);

  // Universal Service Department Icon and Gradient Mapping (offline-safe Lucide icons)
  const getDepartmentVisuals = (dept, index) => {
    const defaultIcons = [
      Bell,
      UserCheck,
      ClipboardList,
      IdCard,
      Briefcase,
      Headphones,
    ];
    const defaultGrads = [
      "icon-grad-blue",
      "icon-grad-emerald",
      "icon-grad-purple",
      "icon-grad-cyan",
      "icon-grad-indigo",
      "icon-grad-teal",
    ];

    return {
      IconComponent: defaultIcons[index % defaultIcons.length],
      grad: defaultGrads[index % defaultGrads.length],
    };
  };

  // Ticket Generation Handler (Non-Blocking UI + Safe Print Pipeline + Idempotent Submission)
  const generateNewTicket = async (department) => {
    // Genuine network/app failure — do not silently drop; ask to wait
    if (connectionStatus === "offline" && typeof navigator !== "undefined" && !navigator.onLine) {
      setKioskStatus({
        type: "error",
        message: "NETWORK UNAVAILABLE — Waiting for connection. Your tap was not sent.",
        canRetry: false
      });
      return;
    }

    // Recovery in progress: hold a single department tap (no duplicate submits)
    if (
      connectionStatus === "reconnecting" ||
      connectionStatus === "offline" ||
      (!isConnected && !(ioSocket && ioSocket.connected))
    ) {
      if (pendingDeptTapRef.current) {
        setKioskStatus({
          type: "error",
          message: "RECONNECTING — Your previous selection is held. Please wait; do not tap again.",
          canRetry: false
        });
        ensureConnected({ reason: "dispenser-tap-held", maxAttempts: 5 }).catch(() => {});
        return;
      }
      pendingDeptTapRef.current = department;
      setKioskStatus({
        type: "error",
        message: `RECONNECTING — Holding ${department.name}. Ticket will issue automatically when connected.`,
        canRetry: false
      });
      ensureConnected({ reason: "dispenser-tap", maxAttempts: 5 })
        .then((ok) => {
          if (ok && pendingDeptTapRef.current && !isIssuingRef.current) {
            const held = pendingDeptTapRef.current;
            pendingDeptTapRef.current = null;
            generateNewTicketRef.current?.(held);
          }
        })
        .catch(() => {});
      return;
    }

    if (dispenserDisabled) {
      setKioskStatus({
        type: "error",
        message: disabledMessage || "TICKET DISPENSER DISABLED BY ADMINISTRATOR — Please visit reception.",
        canRetry: false
      });
      return;
    }

    if (isIssuingRef.current || isSubmitting) {
      console.log("⚠️ Ticket issuance already in progress. Duplicate request blocked.");
      return;
    }

    const departmentId = department._id || department.id;

    if (printingStates[departmentId] || printQueueRef.current.has(departmentId)) {
      console.log(`⚠️ Already generating ticket for: ${department.name}`);
      return;
    }

    const now = Date.now();
    const lastPrintTime = printQueueRef.current.get(departmentId) || 0;
    if (now - lastPrintTime < 1000) {
      console.log(`⏳ Debounced tap for: ${department.name}`);
      return;
    }

    let safetyTimer = null;
    let didTimeOut = false;
    let requestId = null;

    try {
      isIssuingRef.current = true;
      setIsSubmitting(true);
      setActiveDeptId(departmentId);
      setPrintingStates((prev) => ({ ...prev, [departmentId]: true }));
      printQueueRef.current.set(departmentId, now);

      if (autoDismissTimerRef.current) {
        clearTimeout(autoDismissTimerRef.current);
        autoDismissTimerRef.current = null;
      }

      // Small non-blocking indicator: "Printing…"
      setKioskStatus({
        type: "printing",
        message: "Printing…",
        ticketNumber: null
      });

      // Retrieve existing in-flight requestId or generate a new one for this department
      requestId = pendingRequestIdByDeptRef.current.get(departmentId);
      if (!requestId) {
        requestId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
          ? crypto.randomUUID()
          : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
              const r = (Math.random() * 16) | 0;
              const v = c === 'x' ? r : (r & 0x3) | 0x8;
              return v.toString(16);
            });
        pendingRequestIdByDeptRef.current.set(departmentId, requestId);
      }

      // Create explicit AbortController for in-flight cancellation
      const abortController = new AbortController();
      inFlightAbortControllerRef.current = abortController;

      // Bounded safety timeout (12 seconds) in case of unexpected network stall
      safetyTimer = setTimeout(() => {
        didTimeOut = true;
        console.warn(`⚠️ 12-second timeout reached for department: ${department.name}. Stopping client wait.`);
        if (inFlightAbortControllerRef.current) {
          inFlightAbortControllerRef.current.abort();
        }
      }, 12000);

      const res = await ticketService.generateTicket({
        departmentId: departmentId,
        departmentName: department.name,
        priority: "normal",
        dispenserId: currentDispenser?.dispenserId || targetDispenserId || null,
        requestId: requestId
      }, { signal: abortController.signal });

      if (didTimeOut) {
        console.warn("⚠️ Response arrived after client timeout had already triggered.");
        return;
      }

      if (safetyTimer) {
        clearTimeout(safetyTimer);
        safetyTimer = null;
      }

      const ticket = res.ticket || res;
      if (!ticket || !ticket.ticketNumber) {
        throw new Error(ticket?.error || res?.message || "Central server failed to generate ticket");
      }

      pendingRequestIdByDeptRef.current.delete(departmentId);

      const generatedTicketNumber = ticket.ticketNumber;

      const ticketInfo = {
        ticketId: ticket.id || ticket._id,
        ticketNumber: generatedTicketNumber,
        printToken: res.printToken || null,
        trackingUrl: res.trackingUrl || ticket.trackingUrl || null,
        departmentName: department.name,
        departmentPrefix: department.prefix || "A",
        waitingCount: department.waitingCount !== undefined ? department.waitingCount : (ticket.positionInQueue || 0),
        waitTime: clampWaitMinutes(ticket.estimatedWaitTime || department.estimatedWaitTime || 10),
        date: new Date().toLocaleDateString("en-PK", {
          day: "2-digit",
          month: "short",
          year: "numeric",
        }),
        time: new Date().toLocaleTimeString("en-PK", {
          hour: "2-digit",
          minute: "2-digit",
          hour12: true,
        }),
      };

      // Retain ticket for safe reprint
      setRetainedTicket(ticketInfo);

      // Trigger silent thermal print job with bounded client safety timeout (never hang on "Printing…")
      const printEnabled = currentDispenser?.settings?.printEnabled !== false;
      if (printEnabled) {
        const printResult = await Promise.race([
          submitPrintJob(ticketInfo, false),
          new Promise((resolve) =>
            setTimeout(() => resolve({
              success: false,
              submitted: false,
              isUncertain: true,
              code: 'PRINT_TIMEOUT',
              error: 'Receipt printing timed out waiting for printer spooler.'
            }), 18000)
          )
        ]);
        if (printResult.success) {
          // Non-blocking indicator: "Please collect your ticket."
          setKioskStatus({
            type: "collect",
            message: "Please collect your ticket.",
            ticketNumber: ticketInfo.ticketNumber
          });
          autoDismissTimerRef.current = setTimeout(() => {
            setKioskStatus(null);
          }, 3500);
        } else {
          // Confirmed submission failure or uncertain output
          let displayMsg = '';
          if (printResult.isUncertain) {
            displayMsg = `Ticket #${ticketInfo.ticketNumber} issued. Print status uncertain — check printer tray. Tap Retry Print if receipt did not output.`;
          } else if (printResult.code === 'NO_ELIGIBLE_PRINTER') {
            displayMsg = `Ticket #${ticketInfo.ticketNumber} issued. Receipt printer unavailable (No physical receipt printer connected). Please remember your number.`;
          } else if (printResult.code === 'PRINTER_OFFLINE') {
            displayMsg = `Ticket #${ticketInfo.ticketNumber} issued. Receipt printer is offline or disconnected. Please check power and cables.`;
          } else if (printResult.code === 'PRINTER_ERROR' || printResult.code === 'PRINTER_NOT_READY') {
            displayMsg = `Ticket #${ticketInfo.ticketNumber} issued. Receipt printer reports an error/not-ready state. Clear the printer and stuck jobs, then tap Retry Print.`;
          } else if (printResult.code === 'PRINTER_MISSING') {
            displayMsg = `Ticket #${ticketInfo.ticketNumber} issued. Configured printer is missing or disconnected. Please check physical connection.`;
          } else if (printResult.code === 'ADMIN_SELECTION_REQUIRED' || printResult.code === 'ADMIN_CONFIRMATION_REQUIRED') {
            displayMsg = `Ticket #${ticketInfo.ticketNumber} issued. Administrator must save an explicit printer on this dispenser before printing.`;
          } else if (printResult.code === 'REJECTED_VIRTUAL') {
            displayMsg = `Ticket #${ticketInfo.ticketNumber} issued. Configured printer requires interactive file prompt and cannot print silently.`;
          } else if (printResult.code === 'BROWSER_BRIDGE_UNAVAILABLE' || printResult.code === 'QZ_NOT_RUNNING') {
            displayMsg = `Ticket #${ticketInfo.ticketNumber} issued. Print bridge (QZ Tray) is unavailable on this kiosk. Start QZ Tray, then tap Retry Print.`;
          } else {
            displayMsg = `Ticket #${ticketInfo.ticketNumber} issued, but printer unavailable (${printResult.error || printResult.code || "Spooler rejected"}).`;
          }

          setKioskStatus({
            type: printResult.isUncertain ? "uncertain" : "error",
            ticketNumber: ticketInfo.ticketNumber,
            message: displayMsg,
            canRetry: true,
            isUncertain: Boolean(printResult.isUncertain)
          });
        }
      } else {
        setKioskStatus({
          type: "collect",
          message: "Please collect your ticket.",
          ticketNumber: ticketInfo.ticketNumber
        });
        autoDismissTimerRef.current = setTimeout(() => {
          setKioskStatus(null);
        }, 3500);
      }
    } catch (err) {
      if (err.name === 'AbortError' || didTimeOut) {
        console.warn("Client timeout reached. Attempting recovery via requestId...");
        try {
          const recovered = await ticketService.recoverTicket(requestId);
          if (recovered && recovered.ticket) {
            console.log("✅ Recovered committed ticket after client timeout:", recovered.ticket.ticketNumber);
            pendingRequestIdByDeptRef.current.delete(departmentId);
            const recTicket = recovered.ticket;
            const recoveredInfo = {
              ticketId: recTicket.id || recTicket._id,
              ticketNumber: recTicket.ticketNumber || recTicket.ticket_number,
              printToken: recovered.printToken,
              trackingUrl: recovered.trackingUrl || recTicket.trackingUrl || null,
              departmentName: department.name,
              departmentPrefix: department.prefix || "A",
              waitingCount: department.waitingCount !== undefined ? department.waitingCount : (recTicket.positionInQueue || 0),
              waitTime: clampWaitMinutes(recTicket.estimatedWaitTime || department.estimatedWaitTime || 10),
              date: new Date().toLocaleDateString("en-PK", { day: "2-digit", month: "short", year: "numeric" }),
              time: new Date().toLocaleTimeString("en-PK", { hour: "2-digit", minute: "2-digit", hour12: true }),
            };
            setRetainedTicket(recoveredInfo);
            // Ticket is preserved; print was not confirmed. Attempt print once with a fresh request id.
            // Only mark uncertain if the print path itself reports an unknown mid-flight outcome.
            const printEnabled = currentDispenser?.settings?.printEnabled !== false;
            if (printEnabled) {
              const printResult = await submitPrintJob(recoveredInfo, false);
              if (printResult.success) {
                setKioskStatus({
                  type: "collect",
                  message: "Please collect your ticket.",
                  ticketNumber: recoveredInfo.ticketNumber
                });
                autoDismissTimerRef.current = setTimeout(() => setKioskStatus(null), 3500);
              } else {
                setKioskStatus({
                  type: printResult.isUncertain ? "uncertain" : "error",
                  ticketNumber: recoveredInfo.ticketNumber,
                  message: printResult.isUncertain
                    ? `Ticket #${recoveredInfo.ticketNumber} issued. Print status uncertain — check printer tray. Tap Retry Print if receipt did not output.`
                    : `Ticket #${recoveredInfo.ticketNumber} issued, but print failed (${printResult.error || printResult.code || "printer unavailable"}). Tap Retry Print.`,
                  canRetry: true,
                  isUncertain: Boolean(printResult.isUncertain)
                });
              }
            } else {
              setKioskStatus({
                type: "collect",
                message: "Please collect your ticket.",
                ticketNumber: recoveredInfo.ticketNumber
              });
            }
            return;
          }
        } catch (recErr) {
          console.warn("Recovery failed:", recErr.message);
        }
        setKioskStatus({
          type: "error",
          message: "Ticket request timed out. Please tap your department again.",
          canRetry: false
        });
        autoDismissTimerRef.current = setTimeout(() => {
          setKioskStatus(null);
        }, 5000);
      } else if (err.code === "RECONNECTING" || err.reconnecting) {
        // Do not drop or auto-replay the write; hold selection for a single resume
        pendingDeptTapRef.current = department;
        setConnectionStatus("reconnecting");
        setKioskStatus({
          type: "error",
          message: `RECONNECTING — Holding ${department.name}. Ticket will issue automatically when connected.`,
          canRetry: false
        });
        ensureConnected({ reason: "ticket-api-reconnecting", maxAttempts: 5 })
          .then((ok) => {
            if (ok && pendingDeptTapRef.current && !isIssuingRef.current) {
              const held = pendingDeptTapRef.current;
              pendingDeptTapRef.current = null;
              generateNewTicketRef.current?.(held);
            }
          })
          .catch(() => {});
      } else if (err.code === "ACTION_NOT_REPLAYED") {
        setKioskStatus({
          type: "error",
          message: "Session renewed. Tap the department once more — the previous request was not sent again.",
          canRetry: false
        });
        autoDismissTimerRef.current = setTimeout(() => {
          setKioskStatus(null);
        }, 5000);
      } else {
        console.error("❌ Ticket generation error:", err);
        setKioskStatus({
          type: "error",
          message: err.message || "Failed to generate ticket. Please try again.",
          canRetry: false
        });
        autoDismissTimerRef.current = setTimeout(() => {
          setKioskStatus(null);
        }, 5000);
      }
    } finally {
      if (safetyTimer) clearTimeout(safetyTimer);
      inFlightAbortControllerRef.current = null;
      isIssuingRef.current = false;
      setIsSubmitting(false);
      setActiveDeptId(null);
      setPrintingStates((prev) => {
        const next = { ...prev };
        delete next[departmentId];
        return next;
      });
      printQueueRef.current.delete(departmentId);
      if (deferredQueueReloadRef.current) {
        deferredQueueReloadRef.current = false;
        if (queueReloadTimerRef.current) clearTimeout(queueReloadTimerRef.current);
        queueReloadTimerRef.current = setTimeout(() => {
          queueReloadTimerRef.current = null;
          loadDispenserData(false);
        }, 300);
      }
    }
  };
  generateNewTicketRef.current = generateNewTicket;

  // Reserve print job in durable ledger (shared by electron_local + browser_bridge)
  const reservePrintJob = async (payload, printMode, printerName) => {
    try {
      const reservationRes = await apiService.post('/print-jobs/reserve', {
        ticketId: payload.ticketId,
        ticketNumber: payload.ticketNumber,
        printRequestId: payload.printRequestId,
        isReprint: payload.isReprint,
        printMode,
        printerName: printerName || null,
        dispenserId: currentDispenser?.dispenserId || targetDispenserId || null,
        uniqueDocId: payload.uniqueDocId
      });
      return { ok: true, reservationRes };
    } catch (reserveErr) {
      console.error('🛑 [PRINT RESERVATION FAILED]:', reserveErr.message);
      const errData = reserveErr?.response?.data || reserveErr?.data;
      if (errData?.status === 'uncertain' || errData?.code === 'UNCERTAIN_JOB_REQUIRES_RECONCILIATION') {
        setKioskStatus({
          type: "error",
          message: "Print status is uncertain from previous attempt. Please check printer tray.",
          ticketNumber: payload.ticketNumber,
          isUncertain: true
        });
        setRetryModalOpen(true);
        return {
          ok: false,
          result: {
            success: false,
            submitted: false,
            isUncertain: true,
            code: 'UNCERTAIN_JOB_REQUIRES_RECONCILIATION',
            error: 'Print status is uncertain. Operator must check tray and reconcile before retrying.',
            printMode
          }
        };
      }
      return {
        ok: false,
        result: {
          success: false,
          submitted: false,
          isUncertain: false,
          code: errData?.code || 'PERSISTENCE_FAILED',
          error: errData?.error || 'Failed to record print reservation. Submission blocked to prevent duplicates.',
          printMode
        }
      };
    }
  };

  const completePrintJob = async (trackedJobId, fields) => {
    if (!trackedJobId) return;
    try {
      await apiService.post(`/print-jobs/${trackedJobId}/complete`, fields);
    } catch (ledgerErr) {
      console.warn('⚠️ Could not complete print job record:', ledgerErr.message);
    }
  };

  // Short-TTL preflight cache so rapid consecutive tickets avoid a second full enumeration
  // when Electron already refreshed printers within LOCAL_PRINTERS_CACHE_TTL.
  const electronPreflightRef = useRef({ at: 0, configuredName: '', result: null });

  // Preflight: validate local printer readiness BEFORE device submission (never silently switch)
  const preflightElectronPrinter = async (configuredName, { forceRefresh = false } = {}) => {
    if (typeof window === "undefined" || !window.electronAPI || typeof window.electronAPI.getLocalPrinters !== "function") {
      return {
        ok: false,
        code: "PRINT_MODE_ELECTRON_LOCAL",
        error: "Kiosk is configured for Electron local printing, but this browser has no Electron printer access. Refusing server fallback."
      };
    }
    const cacheKey = String(configuredName || '');
    const cached = electronPreflightRef.current;
    if (
      !forceRefresh &&
      cached.result &&
      cached.result.ok &&
      cached.configuredName === cacheKey &&
      Date.now() - cached.at < 5000
    ) {
      return { ...cached.result, fromCache: true, preflightMs: 0 };
    }
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    try {
      const epRes = await window.electronAPI.getLocalPrinters(
        forceRefresh ? { forceRefresh: true } : undefined
      );
      const printers = (epRes && epRes.printers) || (Array.isArray(epRes) ? epRes : []);
      const eligible = printers.filter((p) => !p.isVirtualOrPrompt);
      const preflightMs = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0;
      if (configuredName) {
        const match = printers.find((p) => String(p.name).toLowerCase() === String(configuredName).toLowerCase());
        if (!match) {
          electronPreflightRef.current = { at: 0, configuredName: '', result: null };
          return {
            ok: false,
            code: "PRINTER_MISSING",
            error: `Configured printer "${configuredName}" is not installed on this kiosk.`,
            preflightMs
          };
        }
        if (match.isVirtualOrPrompt) {
          return {
            ok: false,
            code: "REJECTED_VIRTUAL",
            error: `Configured printer "${configuredName}" is virtual and cannot print silently.`,
            preflightMs
          };
        }
        if (match.isOffline || match.isNotReady || match.readinessCode) {
          electronPreflightRef.current = { at: 0, configuredName: '', result: null };
          return {
            ok: false,
            code: match.readinessCode || (match.isOffline ? "PRINTER_OFFLINE" : "PRINTER_NOT_READY"),
            error: `Configured printer "${configuredName}" is not ready (${match.readinessLabel || match.status}). Clear errors/stuck jobs before printing.`,
            preflightMs
          };
        }
        const okResult = { ok: true, printerName: match.name, preflightMs, fromCache: Boolean(epRes?.fromCache) };
        electronPreflightRef.current = { at: Date.now(), configuredName: cacheKey, result: okResult };
        return okResult;
      }
      if (eligible.length === 0) {
        electronPreflightRef.current = { at: 0, configuredName: '', result: null };
        return {
          ok: false,
          code: "NO_ELIGIBLE_PRINTER",
          error: "No physical receipt printer found on this kiosk.",
          preflightMs
        };
      }
      if (eligible.length > 1) {
        return {
          ok: false,
          code: "ADMIN_SELECTION_REQUIRED",
          error: "Multiple printers detected — administrator must save an explicit printer name on this dispenser.",
          preflightMs
        };
      }
      const single = eligible[0];
      if (single.isOffline || single.isNotReady || single.readinessCode) {
        electronPreflightRef.current = { at: 0, configuredName: '', result: null };
        return {
          ok: false,
          code: single.readinessCode || (single.isOffline ? "PRINTER_OFFLINE" : "PRINTER_NOT_READY"),
          error: `Detected printer "${single.name}" is not ready (${single.readinessLabel || single.status}).`,
          preflightMs
        };
      }
      const okResult = { ok: true, printerName: single.name, preflightMs, fromCache: Boolean(epRes?.fromCache) };
      electronPreflightRef.current = { at: Date.now(), configuredName: cacheKey, result: okResult };
      return okResult;
    } catch (err) {
      electronPreflightRef.current = { at: 0, configuredName: '', result: null };
      return {
        ok: false,
        code: "PRINTER_DISCOVERY_FAILED",
        error: err.message || "Could not query local printers"
      };
    }
  };

  // Submit silent print job — exactly one explicit path; never silent cross-device fallback
  const submitPrintJob = async (ticketInfo, isReprint = false, retryOptions = {}) => {
    const printCfg = resolveDispenserPrintSettings(currentDispenser?.settings || {}, {
      preferElectronLocal: isElectronKiosk
    });
    const printRequestId = makePrintRequestId();
    const stageT0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const nowMs = () => ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - stageT0;

    try {
      const payload = {
        ticketId: ticketInfo.ticketId,
        printToken: ticketInfo.printToken,
        trackingUrl: ticketInfo.trackingUrl || undefined,
        printRequestId,
        ticketNumber: ticketInfo.ticketNumber,
        departmentName: ticketInfo.departmentName,
        hospitalName: hospitalTitle,
        hospitalTagline: organizationTagline || undefined,
        hospitalContact: settings?.hospitalContact || settings?.phone || undefined,
        hospitalLogo: settings?.hospitalLogo || settings?.hospital_logo || undefined,
        address: settings?.address || undefined,
        city: settings?.city || undefined,
        date: ticketInfo.date,
        time: ticketInfo.time,
        waitingCount: ticketInfo.waitingCount,
        waitTime: ticketInfo.waitTime,
        departmentCode: ticketInfo.departmentPrefix || "GEN",
        applicantName: ticketInfo.applicantName || ticketInfo.patientName || undefined,
        customization: printCfg.receiptCustomization || currentDispenser?.settings?.receiptCustomization || settings?.dispenser_settings?.receiptCustomization || settings?.dispenserSettings?.receiptCustomization || undefined,
        printerName: printCfg.printerName || undefined,
        paperWidth: printCfg.paperWidth,
        receiptTemplate: printCfg.receiptTemplate,
        isReprint: Boolean(isReprint),
        operatorDecision: retryOptions.operatorDecision || (isReprint ? 'operator_confirmed_no_receipt' : undefined),
        operatorActor: retryOptions.operatorActor || undefined
      };

      // Path A: Electron local printer on THIS kiosk device
      if (printCfg.printMode === PRINT_MODES.ELECTRON_LOCAL) {
        if (
          typeof window !== "undefined" &&
          window.electronAPI &&
          typeof window.electronAPI.printLocalReceipt === "function"
        ) {
          // 0. Validate readiness BEFORE reservation/submission — never silently switch printers
          const tPre0 = nowMs();
          const preflight = await preflightElectronPrinter(printCfg.printerName || '');
          const preflightMs = nowMs() - tPre0;
          if (!preflight.ok) {
            return {
              success: false,
              submitted: false,
              isUncertain: false,
              code: preflight.code,
              error: preflight.error,
              printMode: PRINT_MODES.ELECTRON_LOCAL,
              printRequestId,
              timings: { preflightMs: Number(preflightMs.toFixed(1)), totalMs: Number(nowMs().toFixed(1)) }
            };
          }

          // 1. Persist and reserve printRequestId BEFORE invoking Electron printing
          const tReserve0 = nowMs();
          const reserved = await reservePrintJob(payload, PRINT_MODES.ELECTRON_LOCAL, preflight.printerName || printCfg.printerName);
          const reserveMs = nowMs() - tReserve0;
          if (!reserved.ok) return reserved.result;
          const reservationRes = reserved.reservationRes;

          // Check if request is an existing duplicate
          if (reservationRes?.duplicate) {
            if (reservationRes.status === 'uncertain' || reservationRes.code === 'UNCERTAIN_JOB_REQUIRES_RECONCILIATION') {
              setKioskStatus({
                type: "error",
                message: "Print status is uncertain from previous attempt. Please check printer tray.",
                ticketNumber: payload.ticketNumber,
                isUncertain: true
              });
              setRetryModalOpen(true);
              return {
                success: false,
                submitted: false,
                isUncertain: true,
                code: 'UNCERTAIN_JOB_REQUIRES_RECONCILIATION',
                error: 'Print status is uncertain. Operator must check tray and reconcile before retrying.',
                printMode: PRINT_MODES.ELECTRON_LOCAL,
                printRequestId
              };
            }
            if (reservationRes.status === 'submitted') {
              return {
                success: true,
                submitted: true,
                printMode: PRINT_MODES.ELECTRON_LOCAL,
                printerName: reservationRes.job?.printerName || printCfg.printerName || null,
                physicalOutputConfirmed: false,
                duplicate: true,
                printRequestId
              };
            }
          }

          const trackedJobId = reservationRes?.job?.jobId;

          // 2. Submit once — reuse printer cache populated by preflight (avoid second getPrintersAsync)
          const tPrint0 = nowMs();
          const localRes = await window.electronAPI.printLocalReceipt(payload, {
            printerName: preflight.printerName || printCfg.printerName || undefined,
            preferPrinterCache: true
          });
          const electronMs = nowMs() - tPrint0;

          // 3. Record the final result (submitted only when Electron reports submission evidence)
          await completePrintJob(trackedJobId, {
            printToken: payload.printToken,
            status: localRes && localRes.submitted ? 'submitted' : (localRes?.isUncertain ? 'uncertain' : 'failed'),
            printerName: localRes?.printerName || preflight.printerName || printCfg.printerName || null,
            uniqueDocId: localRes?.uniqueDocId || payload.uniqueDocId,
            statusNote: localRes?.statusNote || (localRes && localRes.submitted ? 'Submitted to local Electron printer' : 'Local Electron print failed'),
            error: localRes?.error || null,
            code: localRes?.code || null
          });

          const clientTimings = {
            printRequestId,
            preflightMs: Number(preflightMs.toFixed(1)),
            reserveMs: Number(reserveMs.toFixed(1)),
            electronMs: Number(electronMs.toFixed(1)),
            electronStages: localRes?.timings || null,
            totalMs: Number(nowMs().toFixed(1)),
            note: 'totalMs ends at Electron spool callback; physical paper start is separate'
          };
          if (typeof console !== 'undefined' && console.info) {
            console.info('[QMS PRINT TIMING]', clientTimings);
          }

          if (localRes && localRes.submitted) {
            return {
              success: true,
              submitted: true,
              printMode: PRINT_MODES.ELECTRON_LOCAL,
              printerName: localRes.printerName || preflight.printerName || printCfg.printerName || null,
              physicalOutputConfirmed: false,
              printRequestId,
              timings: clientTimings,
              copies: localRes.copies
            };
          }
          return {
            success: false,
            submitted: false,
            isUncertain: Boolean(localRes?.isUncertain),
            code: localRes?.code || "LOCAL_PRINT_FAILED",
            error: localRes?.error || "Local printer rejected job",
            printMode: PRINT_MODES.ELECTRON_LOCAL,
            printRequestId,
            timings: clientTimings
          };
        }
        // Fail closed — never redirect to server printer
        return {
          success: false,
          submitted: false,
          isUncertain: false,
          code: "PRINT_MODE_ELECTRON_LOCAL",
          error:
            "Kiosk is configured for Electron local printing, but this browser has no Electron printer access. Refusing server fallback.",
          printMode: PRINT_MODES.ELECTRON_LOCAL
        };
      }

      // Path B: Browser bridge (QZ Tray) on THIS kiosk — never server fallback
      if (printCfg.printMode === PRINT_MODES.BROWSER_BRIDGE) {
        if (!isBrowserBridgeAvailable()) {
          return {
            success: false,
            submitted: false,
            isUncertain: false,
            code: "BROWSER_BRIDGE_UNAVAILABLE",
            error:
              "Browser bridge mode requires QZ Tray on this device. Refusing server fallback. See docs/PRINTING_SETUP.md.",
            printMode: PRINT_MODES.BROWSER_BRIDGE
          };
        }
        if (!printCfg.printerName) {
          return {
            success: false,
            submitted: false,
            isUncertain: false,
            code: "ADMIN_SELECTION_REQUIRED",
            error: "Browser bridge mode requires an explicit printer name saved on this dispenser.",
            printMode: PRINT_MODES.BROWSER_BRIDGE
          };
        }

        const bridgeCheck = await checkBridgeConnection({ targetPrinterName: printCfg.printerName });
        if (!bridgeCheck.ok) {
          return {
            success: false,
            submitted: false,
            isUncertain: false,
            code: bridgeCheck.code || "BROWSER_BRIDGE_UNAVAILABLE",
            error: bridgeCheck.error || "QZ Tray bridge is not ready.",
            printMode: PRINT_MODES.BROWSER_BRIDGE
          };
        }

        const reserved = await reservePrintJob(payload, PRINT_MODES.BROWSER_BRIDGE, printCfg.printerName);
        if (!reserved.ok) return reserved.result;
        const reservationRes = reserved.reservationRes;

        if (reservationRes?.duplicate) {
          if (reservationRes.status === 'uncertain' || reservationRes.code === 'UNCERTAIN_JOB_REQUIRES_RECONCILIATION') {
            setRetryModalOpen(true);
            return {
              success: false,
              submitted: false,
              isUncertain: true,
              code: 'UNCERTAIN_JOB_REQUIRES_RECONCILIATION',
              error: 'Print status is uncertain. Operator must check tray and reconcile before retrying.',
              printMode: PRINT_MODES.BROWSER_BRIDGE
            };
          }
          if (reservationRes.status === 'submitted') {
            return {
              success: true,
              submitted: true,
              printMode: PRINT_MODES.BROWSER_BRIDGE,
              printerName: reservationRes.job?.printerName || printCfg.printerName || null,
              physicalOutputConfirmed: false,
              duplicate: true
            };
          }
        }

        const trackedJobId = reservationRes?.job?.jobId;

        let receiptHtml = null;
        try {
          const htmlRes = await apiService.post("/print-receipt-html", {
            ticketId: payload.ticketId,
            printToken: payload.printToken,
            paperWidth: payload.paperWidth,
            receiptTemplate: payload.receiptTemplate,
            isReprint: payload.isReprint,
            applicantName: payload.applicantName,
            customization: payload.customization
          });
          receiptHtml = htmlRes?.html || null;
        } catch (htmlErr) {
          await completePrintJob(trackedJobId, {
            status: 'failed',
            printerName: printCfg.printerName,
            error: htmlErr.message || 'Could not load receipt HTML for browser bridge',
            code: 'BRIDGE_HTML_REQUIRED'
          });
          return {
            success: false,
            submitted: false,
            isUncertain: false,
            code: "BRIDGE_HTML_REQUIRED",
            error: htmlErr.message || "Could not load receipt HTML for browser bridge",
            printMode: PRINT_MODES.BROWSER_BRIDGE
          };
        }

        const bridgeRes = await printViaBrowserBridge(payload, {
          printerName: printCfg.printerName,
          html: receiptHtml
        });

        await completePrintJob(trackedJobId, {
          status: bridgeRes.submitted ? 'submitted' : (bridgeRes.isUncertain ? 'uncertain' : 'failed'),
          printerName: bridgeRes.printerName || printCfg.printerName || null,
          statusNote: bridgeRes.statusNote || (bridgeRes.submitted ? 'Submitted via QZ Tray bridge' : 'Browser bridge print failed'),
          error: bridgeRes.error || null,
          code: bridgeRes.code || null
        });

        if (bridgeRes.submitted) {
          return {
            success: true,
            submitted: true,
            printMode: PRINT_MODES.BROWSER_BRIDGE,
            printerName: bridgeRes.printerName || printCfg.printerName || null,
            physicalOutputConfirmed: false
          };
        }
        return {
          success: false,
          submitted: false,
          isUncertain: Boolean(bridgeRes.isUncertain),
          code: bridgeRes.code || "BROWSER_BRIDGE_FAILED",
          error: bridgeRes.error || "Browser print bridge rejected job",
          printMode: PRINT_MODES.BROWSER_BRIDGE
        };
      }

      // Path C: Explicit server_printer only
      if (printCfg.printMode !== PRINT_MODES.SERVER_PRINTER) {
        return {
          success: false,
          submitted: false,
          code: "UNKNOWN_PRINT_MODE",
          error: `Unknown print mode "${printCfg.printMode}". Configure electron_local, browser_bridge, or server_printer.`
        };
      }

      const tServer0 = nowMs();
      const printRes = await apiService.post("/print-ticket", payload);
      const serverMs = nowMs() - tServer0;
      const serverTimings = {
        printRequestId,
        serverMs: Number(serverMs.toFixed(1)),
        serverStages: printRes?.timings || null,
        totalMs: Number(nowMs().toFixed(1)),
        note: 'totalMs ends at server spool callback; physical paper start is separate'
      };
      if (typeof console !== 'undefined' && console.info) {
        console.info('[QMS PRINT TIMING]', serverTimings);
      }
      if (printRes && printRes.submitted === true && printRes.success === true) {
        return {
          success: true,
          submitted: true,
          duplicate: Boolean(printRes.duplicate),
          jobId: printRes.jobId || null,
          printerName: printRes.printerName || null,
          printMode: PRINT_MODES.SERVER_PRINTER,
          physicalOutputConfirmed: false,
          printRequestId,
          timings: serverTimings,
          copies: printRes.copies
        };
      }
      const rejectCode = printRes?.code || "PRINT_FAILED";
      return {
        success: false,
        submitted: false,
        isUncertain: false,
        code: rejectCode,
        jobId: printRes?.jobId || null,
        error: printRes?.error || rejectCode || "Printer spooler rejected job",
        printMode: PRINT_MODES.SERVER_PRINTER,
        printRequestId,
        timings: serverTimings
      };
    } catch (err) {
      console.warn("Print request notice:", err.message, err.code || "");
      // Uncertain only for mid-flight abort/timeout after a submit attempt — not setup/network refusals
      const msg = String(err.message || '').toLowerCase();
      const isUncertain = err.name === 'AbortError' ||
        err.isUncertain === true ||
        /spool(?:er|ing)? timed out|print(?:ing)? timed out|timed out after \d|disconnect(?:ed)? after submit/i.test(msg);
      const code = err.code || (isUncertain ? "PRINT_UNCERTAIN" : "PRINT_REQUEST_FAILED");
      const detail = err.message || "Could not reach receipt printer";
      return {
        success: false,
        submitted: false,
        isUncertain,
        code,
        printMode: printCfg.printMode,
        error: code && !String(detail).includes(String(code)) ? `${detail} [${code}]` : detail
      };
    }
  };

  // Prompt explicit operator confirmation dialog before retrying or reconciling
  const handleRetryPrint = () => {
    if (!retainedTicket || isReprinting) return;
    setRetryModalOpen(true);
  };

  // Safe reprint or reconciliation with explicit operator choice and authenticated actor
  const handleExecuteReprintWithDecision = async (decision) => {
    if (!retainedTicket || isReprinting) return;
    setRetryModalOpen(false);

    const currentUser = authService.getCurrentUser();
    const operatorActor = currentUser ? {
      id: currentUser.id || currentUser._id,
      username: currentUser.username || currentUser.name || 'operator',
      role: currentUser.role || 'dispenser'
    } : {
      id: currentDispenser?.id || targetDispenserId || 'kiosk_session',
      username: currentDispenser?.name || 'kiosk_operator',
      role: 'dispenser'
    };

    if (decision === 'operator_confirmed_receipt_printed') {
      // Operator confirmed ticket is already in tray: reconcile without sending duplicate print command
      try {
        await apiService.post('/print-ticket/reconcile', {
          ticketId: retainedTicket.ticketId,
          ticketNumber: retainedTicket.ticketNumber,
          operatorDecision: decision,
          operatorActor,
          operatorNotes: 'Verified present in tray by operator'
        });
      } catch (e) {
        console.warn('Reconcile notice:', e.message);
      }
      setKioskStatus({
        type: "collect",
        message: `Ticket #${retainedTicket.ticketNumber} verified in tray. Duplicate printing avoided.`,
        ticketNumber: retainedTicket.ticketNumber
      });
      if (autoDismissTimerRef.current) clearTimeout(autoDismissTimerRef.current);
      autoDismissTimerRef.current = setTimeout(() => {
        setKioskStatus(null);
      }, 3500);
      return;
    }

    // Decision: 'operator_confirmed_no_receipt' -> Proceed with controlled reprint
    try {
      setIsReprinting(true);
      setKioskStatus({
        type: "printing",
        message: "Reprinting…",
        ticketNumber: retainedTicket.ticketNumber
      });

      const res = await submitPrintJob(retainedTicket, true, {
        operatorDecision: 'operator_confirmed_no_receipt',
        operatorActor
      });

      if (res.success) {
        setKioskStatus({
          type: "collect",
          message: "Please collect your ticket.",
          ticketNumber: retainedTicket.ticketNumber
        });
        if (autoDismissTimerRef.current) clearTimeout(autoDismissTimerRef.current);
        autoDismissTimerRef.current = setTimeout(() => {
          setKioskStatus(null);
        }, 3500);
      } else {
        let retryMsg = '';
        if (res.isUncertain) {
          retryMsg = `Ticket #${retainedTicket.ticketNumber} print status uncertain — check printer tray. Tap Retry Print if receipt did not output.`;
        } else if (res.code === 'NO_ELIGIBLE_PRINTER') {
          retryMsg = `Retry failed: No physical receipt printer connected. Ticket #${retainedTicket.ticketNumber} remains valid in queue.`;
        } else if (res.code === 'PRINTER_OFFLINE') {
          retryMsg = `Retry failed: Receipt printer is offline or disconnected. Check power and cables.`;
        } else if (res.code === 'PRINTER_ERROR' || res.code === 'PRINTER_NOT_READY') {
          retryMsg = `Retry failed: Printer reports error/not-ready. Clear the device and stuck spooler jobs, then retry.`;
        } else if (res.code === 'PRINTER_MISSING') {
          retryMsg = `Retry failed: Configured printer is missing or disconnected.`;
        } else if (res.code === 'ADMIN_SELECTION_REQUIRED' || res.code === 'ADMIN_CONFIRMATION_REQUIRED') {
          retryMsg = `Retry failed: Administrator must save an explicit printer on this dispenser.`;
        } else if (res.code === 'REJECTED_VIRTUAL') {
          retryMsg = `Retry failed: Selected printer is virtual and cannot print silently.`;
        } else if (res.code === 'BROWSER_BRIDGE_UNAVAILABLE' || res.code === 'QZ_NOT_RUNNING') {
          retryMsg = `Retry failed: QZ Tray print bridge is unavailable. Start QZ Tray on this kiosk.`;
        } else {
          retryMsg = `Retry failed (${res.error || "Printer unreachable"}).`;
        }

        setKioskStatus({
          type: res.isUncertain ? "uncertain" : "error",
          ticketNumber: retainedTicket.ticketNumber,
          message: retryMsg,
          canRetry: true,
          isUncertain: Boolean(res.isUncertain)
        });
      }
    } finally {
      setIsReprinting(false);
    }
  };

  const handleDismissStatus = () => {
    if (autoDismissTimerRef.current) {
      clearTimeout(autoDismissTimerRef.current);
      autoDismissTimerRef.current = null;
    }
    setKioskStatus(null);
  };

  // Adaptive Grid Column Calculator
  const getGridClass = (count) => {
    if (count <= 3) return "grid-cols-1-3";
    if (count <= 6) return "grid-cols-4-6";
    if (count <= 9) return "grid-cols-7-9";
    if (count <= 12) return "grid-cols-10-12";
    return "grid-cols-fallback";
  };

  // Initial Fullscreen Loading View
  if (initialLoading && !departmentsList.length) {
    return (
      <div className="dispenser-initial-loading-view">
        <div className="dispenser-initial-spinner"></div>
        <div className="dispenser-initial-text">Initializing Ticket Dispenser...</div>
      </div>
    );
  }

  // Dispenser Feedback Operating Mode (accessible directly from every dispenser)
  if (feedbackModeActive) {
    return (
      <FeedbackDispenser
        mode="kiosk"
        dispenserIdOverride={currentDispenser?.dispenserId || targetDispenserId || null}
        onReturnToTickets={() => setFeedbackModeActive(false)}
      />
    );
  }

  const deptCount = departmentsList.length;
  const gridClass = getGridClass(deptCount);

  return (
    <div className={`ticket-dispenser-kiosk-root ${isRtl ? "dispenser-rtl" : ""}`} dir={dir}>
      {/* 1. Compact Enterprise Header */}
      <header className="dispenser-kiosk-header">
        <div className="dispenser-header-branding">
          <OrganizationBrand
            className="qms-org-brand--dispenser"
            nameAs="h1"
            nameClassName="dispenser-hospital-title"
            subtitle={safeStr(organizationTagline || welcomeMessage, t("dispenser.title"))}
            subtitleClassName="dispenser-kiosk-tagline"
            settings={settings}
          />
        </div>

        <div className="dispenser-header-controls">
          {/* Bilingual EN / اردو Switcher */}
          <button
            type="button"
            id="btn-dispenser-language-toggle"
            className="dispenser-fullscreen-btn"
            style={{ width: "auto", padding: "0 14px", gap: "6px", fontWeight: 700, fontSize: "0.9rem" }}
            onClick={() => setKioskLangOverride(normalizeUiLanguage(kioskLang) === "ur" ? "en" : "ur")}
            title={t("app.language")}
            aria-label={t("app.language")}
          >
            <Globe size={16} aria-hidden="true" />
            <span>{kioskLang === "ur" ? "English" : "اردو"}</span>
          </button>

          {/* Direct Feedback Mode Access (supported on every dispenser) */}
          <button
            type="button"
            id="btn-dispenser-feedback-mode"
            className="dispenser-feedback-mode-btn"
            onClick={() => setFeedbackModeActive(true)}
            disabled={dispenserDisabled || isSubmitting}
            title="Switch to Feedback Mode"
            aria-label="Give Feedback"
          >
            <MessageSquareHeart size={18} aria-hidden="true" />
            <span>Give Feedback</span>
            <span className="dispenser-feedback-ur" lang="ur">رائے دیں</span>
          </button>

          {/* Fullscreen Toggle Button */}
          <button
            type="button"
            className="dispenser-fullscreen-btn"
            onClick={toggleFullscreen}
            title={isFullscreen ? "Exit Full Screen" : "Full Screen"}
            aria-label={isFullscreen ? "Exit Full Screen" : "Full Screen"}
            aria-pressed={isFullscreen}
          >
            {isFullscreen ? (
              <Minimize2 size={18} aria-hidden="true" />
            ) : (
              <Maximize2 size={18} aria-hidden="true" />
            )}
            <span className="dispenser-sr-only">
              {isFullscreen ? "Exit Full Screen" : "Full Screen"}
            </span>
          </button>

          {/* Digital Clock */}
          <div className="dispenser-clock-box">
            <span className="dispenser-clock-time">
              {currentTime.toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
                hour12: true,
              })}
            </span>
            <span className="dispenser-clock-date">
              {currentTime.toLocaleDateString("en-GB", {
                weekday: "short",
                day: "2-digit",
                month: "short",
                year: "numeric",
              })}
            </span>
          </div>
        </div>
      </header>

      {/* 2. Reconnecting / Offline / Disabled Warning Banners */}
      {connectionStatus === "reconnecting" && (
        <div className="dispenser-warning-banner offline-banner" role="status" aria-live="polite">
          <RefreshCw size={18} className="spin" aria-hidden="true" />
          <span>{t("dispenser.offlineBanner")}</span>
        </div>
      )}

      {connectionStatus === "offline" && (
        <div className="dispenser-warning-banner offline-banner" role="status" aria-live="polite">
          <AlertTriangle size={18} aria-hidden="true" />
          <span>{t("dispenser.offlineBanner")}</span>
        </div>
      )}

      {dispenserDisabled && connectionStatus === "online" && (
        <div className="dispenser-warning-banner disabled-banner">
          <Ban size={18} aria-hidden="true" />
          <span>{disabledMessage || "TICKET DISPENSER DISABLED BY ADMINISTRATOR — Please visit reception."}</span>
        </div>
      )}

      {printerSetupWarning && connectionStatus === "online" && !dispenserDisabled && (
        <div className="dispenser-warning-banner printer-setup-banner" role="status" style={{ backgroundColor: "#fef3c7", color: "#92400e", borderColor: "#f59e0b" }}>
          <Printer size={18} aria-hidden="true" />
          <span>{printerSetupWarning}</span>
        </div>
      )}

      {/* 3. Directional Hero & Non-Blocking Instruction / Status Bar */}
      <section className="dispenser-hero-bar">
        <div className="dispenser-hero-text-group">
          <h2 className="dispenser-hero-title">
            {isRtl ? (
              <span>{t("dispenser.welcome")}</span>
            ) : (
              <>
                <span className="title-accent">PLEASE SELECT</span> YOUR DEPARTMENT
              </>
            )}
          </h2>
          <span className="dispenser-hero-subtitle">
            {isRtl ? t("dispenser.instruction") : safeStr(welcomeSubtitle, t("dispenser.instruction"))}
          </span>
        </div>

        {/* Dynamic Non-Blocking Status Pill or Default Touch Instruction */}
        {!kioskStatus && (
          <div className="dispenser-instructions-pill">
            <Hand size={18} aria-hidden="true" />
            <span>{t("dispenser.instruction")}</span>
          </div>
        )}

        {kioskStatus && kioskStatus.type === "printing" && (
          <div className="dispenser-nonblocking-status status-printing" role="status">
            <span className="kiosk-spinner"></span>
            <span className="status-text">{isRtl ? t("dispenser.printing") : (kioskStatus.message || t("dispenser.printing"))}</span>
          </div>
        )}

        {kioskStatus && kioskStatus.type === "collect" && (
          <div className="dispenser-nonblocking-status status-collect" role="status">
            <CheckCircle2 size={18} aria-hidden="true" />
            <span className="status-text">{t("dispenser.collectReceipt")}</span>
            {kioskStatus.ticketNumber && (
              <span className="status-ticket-badge">#{kioskStatus.ticketNumber}</span>
            )}
          </div>
        )}

        {kioskStatus && (kioskStatus.type === "error" || kioskStatus.type === "uncertain") && (
          <div className={`dispenser-nonblocking-status ${kioskStatus.type === "uncertain" ? "status-uncertain" : "status-error"}`} role="alert">
            <div className="status-error-info">
              <AlertTriangle size={18} aria-hidden="true" />
              <span className="status-error-msg">{kioskStatus.message}</span>
            </div>
            <div className="status-actions">
              {kioskStatus.canRetry && (
                <button
                  type="button"
                  className="btn-status-retry"
                  onClick={handleRetryPrint}
                  disabled={isReprinting}
                >
                  {isReprinting ? <Loader2 size={16} className="spin" aria-hidden="true" /> : <RotateCw size={16} aria-hidden="true" />}
                  <span>{isReprinting ? t("dispenser.printing") : `${t("dispenser.reprint")} (#${kioskStatus.ticketNumber})`}</span>
                </button>
              )}
              <button
                type="button"
                className="btn-status-dismiss"
                onClick={handleDismissStatus}
              >
                {t("common.close")}
              </button>
            </div>
          </div>
        )}
      </section>

      {/* 4. Adaptive Touch-Friendly Department Grid */}
      <main className="dispenser-content-viewport">
        <div className={`dispenser-adaptive-grid ${gridClass}`}>
          {departmentsList && departmentsList.length > 0 ? (
            departmentsList.map((dept, idx) => {
              const deptId = dept._id || dept.id;
              const { IconComponent, grad } = getDepartmentVisuals(dept, idx);
              const isProcessing = Boolean(printingStates[deptId]);
              const isOtherLocked = Boolean(isSubmitting && activeDeptId !== deptId);
              const seriesLabel = `${dept.prefix || "A"}-Series`;
              const waitingPatients = dept.waitingCount !== undefined ? dept.waitingCount : 0;
              const estWait = clampWaitMinutes(dept.estimatedWaitTime || 10);

              return (
                <div
                  key={deptId}
                  className={`dept-touch-card ${
                    dispenserDisabled || isOtherLocked ? "card-disabled" : ""
                  } ${isProcessing ? "card-generating" : ""}`}
                  onClick={() => !isSubmitting && generateNewTicket(dept)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if ((e.key === "Enter" || e.key === " ") && !isSubmitting) {
                      e.preventDefault();
                      generateNewTicket(dept);
                    }
                  }}
                >
                  {/* Card Top Row */}
                  <div className="card-top-row">
                    <div className={`dept-icon-badge ${grad}`}>
                      <IconComponent size={24} aria-hidden="true" />
                    </div>
                    <span className="dept-prefix-badge">{seriesLabel}</span>
                  </div>

                  {/* Card Middle: Department Name */}
                  <div className="card-mid-section">
                    <h3 className="dept-card-name">{safeStr(resolveLocalizedName(dept))}</h3>
                    <span className="dept-card-sub">
                      {dept.code ? dept.code : t("dispenser.department")} • ~{estWait}m
                    </span>
                  </div>

                  {/* Card Bottom: Queue Status & Touch Indicator */}
                  <div className="card-bottom-row">
                    <span className="dept-waiting-badge">
                      <Users size={15} aria-hidden="true" />
                      <span>{t("dispenser.waitingCount", { count: waitingPatients })}</span>
                    </span>

                    <span className="dept-action-prompt">
                      <span>{isRtl ? t("dispenser.newTicket") : "GET TICKET"}</span>
                      {isRtl ? <ArrowLeft size={16} aria-hidden="true" /> : <ArrowRight size={16} aria-hidden="true" />}
                    </span>
                  </div>

                  {/* Localized Generating Overlay */}
                  {isProcessing && (
                    <div className="card-generating-overlay">
                      <Loader2 size={24} className="spin" aria-hidden="true" />
                      <span>{t("dispenser.printing")}</span>
                    </div>
                  )}
                </div>
              );
            })
          ) : (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                height: "100%",
                color: "#64748b",
                gap: "12px",
              }}
            >
              <Building2 size={48} aria-hidden="true" />
              <p style={{ fontSize: "1.1rem", fontWeight: "600" }}>
                {t("dispenser.noDepartments")}
              </p>
            </div>
          )}
        </div>
      </main>

      {/* 5. Clean Kiosk Footer */}
      <footer className="dispenser-kiosk-footer">
        <div className="footer-support-text">
          <Info size={16} aria-hidden="true" />
          <span>{t("dispenser.scanQrHint")}</span>
        </div>
        <div className="footer-copyright">
          <span>{safeStr(hospitalTitle, t("app.title"))}</span>
        </div>
      </footer>

      {/* 6. Explicit Operator Retry Confirmation Dialog */}
      {retryModalOpen && (
        <div className="dispenser-modal-overlay" role="dialog" aria-modal="true" aria-labelledby="retry-modal-title">
          <div className="dispenser-modal-card">
            <div className="dispenser-modal-header">
              <div className="dispenser-modal-icon">
                <Printer size={22} aria-hidden="true" />
              </div>
              <h3 id="retry-modal-title" className="dispenser-modal-title">
                Reprint Verification — Ticket #{retainedTicket?.ticketNumber || kioskStatus?.ticketNumber}
              </h3>
            </div>
            <div className="dispenser-modal-body">
              <p>
                A print command was already submitted for this ticket, but physical receipt output cannot be confirmed without hardware sensors.
              </p>
              <p>
                <strong>Please check the printer tray:</strong> Retrying without checking can create duplicate tickets.
              </p>
            </div>
            <div className="dispenser-modal-actions">
              <button
                type="button"
                className="btn-modal-reprint"
                onClick={() => handleExecuteReprintWithDecision('operator_confirmed_no_receipt')}
                disabled={isReprinting}
              >
                <CheckCircle2 size={16} aria-hidden="true" />
                <span>I Checked the Tray — No Ticket Printed (Reprint)</span>
              </button>
              <button
                type="button"
                className="btn-modal-resolve"
                onClick={() => handleExecuteReprintWithDecision('operator_confirmed_receipt_printed')}
                disabled={isReprinting}
              >
                <Receipt size={16} aria-hidden="true" />
                <span>Ticket Was Already Printed in Tray (Resolve)</span>
              </button>
              <button
                type="button"
                className="btn-modal-cancel"
                onClick={() => setRetryModalOpen(false)}
                disabled={isReprinting}
              >
                <X size={16} aria-hidden="true" />
                <span>{t("common.cancel")}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default TicketDispenserKiosk;
