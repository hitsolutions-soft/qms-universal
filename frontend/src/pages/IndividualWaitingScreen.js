import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from 'react';
import { useParams } from 'react-router-dom';
import { Maximize2, Minimize2 } from 'lucide-react';
import { useSocket } from '../context/SocketContext';
import { useSettings } from '../context/SettingsContext';
import { counterService } from '../services/counterService';
import { patientThemeBindings, resolvePatientCounterAppearance } from '../utils/patientCounterTheme';
import {
  pickOrganizationLogoRaw,
  resolveOrganizationLogo,
  resolveOrganizationName
} from '../utils/organizationBranding';
import '../styles/IndividualWaitingScreen.css';

function readOrganizationLocation(settings) {
  const candidates = [
    settings?.location,
    settings?.hospitalLocation,
    settings?.branchLocation,
    settings?.city,
    settings?.address
  ];
  for (const candidate of candidates) {
    const text = candidate != null ? String(candidate).trim() : '';
    if (text) return text;
  }
  return '';
}

function fitPaneValue(el) {
  if (!el || typeof window === 'undefined') return;
  const pane = el.closest('.counter-patient-pane');
  if (!pane || pane.clientWidth < 40 || pane.clientHeight < 40) return;
  const signature = `${pane.clientWidth}x${pane.clientHeight}|${el.textContent || ''}`;
  if (el.getAttribute('data-fit-sig') === signature) return;
  el.style.fontSize = '';
  const caption = pane.querySelector('.counter-patient-pane-caption');
  if (caption) {
    const captionSig = `${pane.clientWidth}|${caption.textContent || ''}`;
    if (caption.getAttribute('data-fit-sig') !== captionSig) {
      caption.style.fontSize = '';
      let captionSize = parseFloat(window.getComputedStyle(caption).fontSize) || 24;
      let captionGuard = 0;
      while (
        captionGuard < 16 &&
        captionSize > 14 &&
        caption.scrollWidth > pane.clientWidth - 28
      ) {
        captionSize = Math.floor(captionSize * 0.9);
        caption.style.fontSize = `${captionSize}px`;
        captionGuard += 1;
      }
      caption.setAttribute('data-fit-sig', captionSig);
    }
  }
  const limitW = Math.max(32, pane.clientWidth - 36);
  const limitH = Math.max(32, pane.clientHeight - (caption ? caption.offsetHeight : 0) - 40);
  let size = parseFloat(window.getComputedStyle(el).fontSize) || 64;
  let guard = 0;
  const overflowsPane = () => {
    const box = el.getBoundingClientRect();
    return box.width > limitW || box.height > limitH;
  };
  while (guard < 24 && size > 22 && overflowsPane()) {
    size = Math.floor(size * 0.9);
    el.style.fontSize = `${size}px`;
    guard += 1;
  }
  el.setAttribute('data-fit-sig', signature);
}

function fitHeader(header) {
  if (!header || typeof window === 'undefined') return;
  const name = header.querySelector('.counter-patient-org-name');
  const location = header.querySelector('.counter-patient-org-location');
  const signature = `${window.innerWidth}x${window.innerHeight}|${name ? name.textContent : ''}|${location ? location.textContent : ''}`;
  if (header.getAttribute('data-fit-sig') === signature) return;
  if (name) name.style.fontSize = '';
  if (location) location.style.fontSize = '';
  const limit = Math.max(70, Math.floor(window.innerHeight * 0.20));
  const contentOverflows = () => (
    header.scrollHeight > limit + 1 ||
    header.scrollWidth > header.clientWidth + 1 ||
    (name && (name.scrollWidth > name.clientWidth + 4 || name.scrollHeight > name.clientHeight + 4)) ||
    (location && (location.scrollWidth > location.clientWidth + 4 || location.scrollHeight > location.clientHeight + 4))
  );
  let guard = 0;
  while (guard < 18 && contentOverflows()) {
    const locationSize = location ? parseFloat(window.getComputedStyle(location).fontSize) : 0;
    if (location && locationSize > 12) {
      location.style.fontSize = `${Math.max(12, Math.floor(locationSize * 0.88))}px`;
    } else if (name) {
      const nameSize = parseFloat(window.getComputedStyle(name).fontSize) || 16;
      if (nameSize <= 15) break;
      name.style.fontSize = `${Math.floor(nameSize * 0.9)}px`;
    } else {
      break;
    }
    guard += 1;
  }
  header.setAttribute('data-fit-sig', signature);
}

const ACTIVE_TICKET_STATUSES = new Set(['called', 'serving']);
const ATTENTION_MS = 5000;

/**
 * Patient-facing counter monitor.
 * Route: /#/waiting/counter/:counterId  (counterId = immutable DB UUID)
 * Layout: compact full-width header (configured logo, name, optional location)
 * and two equal panels — COUNTER / number, and NOW SERVING / called ticket.
 * Ticket text keeps its prefix and leading zeros. Idle ticket is —.
 * Never plays audio/chimes. Separate from the operator console.
 */
const IndividualWaitingScreen = () => {
  const { counterId } = useParams();
  const socketContext = useSocket();
  const socket = socketContext?.socket || socketContext;
  const { settings } = useSettings();
  const rootRef = useRef(null);
  const organizationName = resolveOrganizationName(settings);
  const organizationLocation = readOrganizationLocation(settings);
  const organizationLogo = resolveOrganizationLogo(pickOrganizationLogoRaw(settings));

  const [counterData, setCounterData] = useState(null);
  const [ticketNumber, setTicketNumber] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [errorState, setErrorState] = useState(null);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [attentionActive, setAttentionActive] = useState(false);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fitNotice, setFitNotice] = useState(null);
  const [logoFailed, setLogoFailed] = useState(false);
  const [liveOrgTheme, setLiveOrgTheme] = useState(null);

  const counterDataRef = useRef(null);
  const headerRef = useRef(null);
  const labelRef = useRef(null);
  const ticketRef = useRef(null);
  const lastAttentionKeyRef = useRef(null);
  const attentionTimerRef = useRef(null);
  const fitNoticeTimerRef = useRef(null);

  counterDataRef.current = counterData;

  const extractActiveTicketNumber = useCallback((ticket) => {
    if (!ticket) return null;
    const status = String(ticket.status || '').toLowerCase();
    if (status && !ACTIVE_TICKET_STATUSES.has(status)) return null;
    return ticket.ticketNumber || ticket.ticket_number || null;
  }, []);

  const clearAttentionTimer = useCallback(() => {
    if (attentionTimerRef.current) {
      clearTimeout(attentionTimerRef.current);
      attentionTimerRef.current = null;
    }
  }, []);

  const triggerAttention = useCallback((attentionKey) => {
    if (!attentionKey) return;
    if (attentionKey === lastAttentionKeyRef.current) return;
    lastAttentionKeyRef.current = attentionKey;
    clearAttentionTimer();
    setAttentionActive(true);
    attentionTimerRef.current = setTimeout(() => {
      setAttentionActive(false);
      attentionTimerRef.current = null;
    }, ATTENTION_MS);
  }, [clearAttentionTimer]);

  const buildAttentionKey = useCallback((ticket, meta = {}) => {
    if (!ticket && !meta.attentionEventId) return null;
    if (meta.attentionEventId) return String(meta.attentionEventId);
    const id = ticket?.id || ticket?._id || ticket?.ticketNumber || ticket?.ticket_number || 'unknown';
    const callCount = ticket?.call_count ?? ticket?.callCount ?? 1;
    const calledAt = ticket?.calledAt || ticket?.called_at || ticket?.updatedAt || ticket?.updated_at || '';
    const isRecall = Boolean(
      meta.isRecall ||
      ticket?.isRecall ||
      (typeof callCount === 'number' && callCount > 1)
    );
    return `${id}|${isRecall ? 'recall' : 'call'}|${callCount}|${calledAt}`;
  }, []);

  const applyAuthoritativeState = useCallback((counter, { allowAttention = false, attentionMeta = null, fromHttp = false } = {}) => {
    if (!fromHttp) {
      if(counter && counterDataRef.current && String(counter.id||counter._id)!==String(counterDataRef.current.id||counterDataRef.current._id)) return;
      counterDataRef.qmsRevision=(counterDataRef.qmsRevision||0)+1;
    }
    counterDataRef.current=counter;
    if (!counter) {
      setCounterData(null);
      setTicketNumber(null);
      setAttentionActive(false);
      clearAttentionTimer();
      return;
    }
    setCounterData(counter);
    const ticket = counter.currentTicket || counter.current_ticket;
    const num = extractActiveTicketNumber(ticket);
    setTicketNumber(num);
    if (!num) {
      setAttentionActive(false);
      clearAttentionTimer();
      // Allow a future re-call of a new ticket to animate even if numbers collide
      if (!allowAttention) {
        // keep lastAttentionKey so reconnect of same call does not re-pulse
      }
      return;
    }
    if (allowAttention && attentionMeta) {
      triggerAttention(buildAttentionKey(ticket, attentionMeta));
    }
  }, [extractActiveTicketNumber, triggerAttention, buildAttentionKey, clearAttentionTimer]);

  const loadAuthoritativeState = useCallback(async ({ silent = false } = {}) => {
    if (!counterId) {
      setErrorState('Missing counter id');
      setIsLoading(false);
      return;
    }
    if(counterDataRef.loadingId===counterId)return;
    counterDataRef.loadingId=counterId;
    const revision=counterDataRef.qmsRevision||0;
    try {
      if (!silent) {
        setIsLoading(true);
        setErrorState(null);
      }
      const details = await counterService.getCounterDetails(counterId);
      const counter = details?.counter || details;
      if (!counter || !(counter.id || counter._id)) {
        throw new Error('Counter not found');
      }
      if(revision!==(counterDataRef.qmsRevision||0)||counterDataRef.loadingId!==counterId)return;
      // Silent/reconnect/poll loads must never replay attention animation
      applyAuthoritativeState(counter, { allowAttention: false, fromHttp:true });
      setErrorState(null);
    } catch (error) {
      console.error('Counter screen load failed:', error);
      if (!silent && revision===(counterDataRef.qmsRevision||0)) {
        setErrorState(error.message || 'Counter not found');
        setCounterData(null);
        setTicketNumber(null);
      }
    } finally {
      if(counterDataRef.loadingId===counterId)counterDataRef.loadingId=null;
      if (!silent) setIsLoading(false);
    }
  }, [counterId, applyAuthoritativeState]);

  const matchesThisCounter = useCallback((payloadCounterId, payloadCounterNumber) => {
    const target = String(counterId);
    if (payloadCounterId != null && String(payloadCounterId) === target) return true;
    if (payloadCounterId != null) return false;
    const known = counterDataRef.current;
    if (!known) return false;
    if (String(known.id || known._id) !== target) return false;
    if (payloadCounterNumber == null) return false;
    return String(known.counterNumber ?? known.counter_number) === String(payloadCounterNumber);
  }, [counterId]);

  const handleLiveCallOrRecall = useCallback((data, isRecallHint) => {
    const c = data?.counter || {};
    if (!matchesThisCounter(c._id || c.id || data?.counterId, c.counterNumber ?? data?.counterNumber)) {
      return;
    }
    counterDataRef.qmsRevision=(counterDataRef.qmsRevision||0)+1;
    if (c.id || c._id) setCounterData((prev) => ({ ...(prev || {}), ...c }));
    const ticket = data?.ticket || null;
    const num = extractActiveTicketNumber(ticket) || ticket?.ticketNumber || ticket?.ticket_number;
    if (num) {
      setTicketNumber(num);
      const isRecall = Boolean(
        isRecallHint ||
        data?.isRecall ||
        ticket?.isRecall ||
        ((ticket?.call_count || ticket?.callCount || 0) > 1)
      );
      triggerAttention(buildAttentionKey(ticket, {
        isRecall,
        attentionEventId: data?.attentionEventId
      }));
    } else {
      loadAuthoritativeState({ silent: true });
    }
  }, [matchesThisCounter, extractActiveTicketNumber, triggerAttention, buildAttentionKey, loadAuthoritativeState]);

  useEffect(() => {
    setLogoFailed(false);
  }, [organizationLogo]);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.style.overflow = 'hidden';
      document.body.style.overflow = 'hidden';
    }
    loadAuthoritativeState({ silent: false });

    const safetyPoll = setInterval(() => {
      loadAuthoritativeState({ silent: true });
    }, 30000);

    return () => {
      clearInterval(safetyPoll);
      clearAttentionTimer();
      if (fitNoticeTimerRef.current) clearTimeout(fitNoticeTimerRef.current);
      if (typeof document !== 'undefined') {
        document.documentElement.style.overflow = '';
        document.body.style.overflow = '';
      }
    };
  }, [loadAuthoritativeState, clearAttentionTimer]);

  // Optional verification hooks (enabled only when page sets window.__QMS_COUNTER_SCREEN_TEST__)
  useEffect(() => {
    if (typeof window === 'undefined' || !window.__QMS_COUNTER_SCREEN_TEST__) return undefined;
    window.__qmsCounterScreenTest = {
      getLastAttentionKey: () => lastAttentionKeyRef.current,
      triggerAttention: (key) => triggerAttention(key),
      isAttentionActive: () => Boolean(attentionTimerRef.current)
    };
    return () => {
      try { delete window.__qmsCounterScreenTest; } catch (_) {}
    };
  }, [triggerAttention]);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return undefined;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const apply = () => setPrefersReducedMotion(Boolean(mq.matches));
    apply();
    if (mq.addEventListener) mq.addEventListener('change', apply);
    else if (mq.addListener) mq.addListener(apply);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener('change', apply);
      else if (mq.removeListener) mq.removeListener(apply);
    };
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    onFs();
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const showFitNotice = useCallback((message) => {
    setFitNotice(message);
    if (fitNoticeTimerRef.current) clearTimeout(fitNoticeTimerRef.current);
    fitNoticeTimerRef.current = setTimeout(() => {
      setFitNotice(null);
      fitNoticeTimerRef.current = null;
    }, 3200);
  }, []);

  const toggleFitToScreen = useCallback(async () => {
    if (typeof document === 'undefined') return;
    try {
      if (!document.fullscreenElement) {
        const el = rootRef.current || document.documentElement;
        if (el.requestFullscreen) {
          await el.requestFullscreen();
        } else if (el.webkitRequestFullscreen) {
          await el.webkitRequestFullscreen();
        } else {
          showFitNotice('Fullscreen is not supported on this display');
        }
      } else if (document.exitFullscreen) {
        await document.exitFullscreen();
      } else if (document.webkitExitFullscreen) {
        await document.webkitExitFullscreen();
      }
    } catch (err) {
      showFitNotice(err?.message || 'Fullscreen request was blocked');
    }
  }, [showFitNotice]);

  useEffect(() => {
    if (!socket || !counterId) return;

    socket.emit('join-counter', counterId);

    const refreshFromAuthoritative = () => {
      loadAuthoritativeState({ silent: true });
    };

    const handleTicketCalled = (data) => handleLiveCallOrRecall(data, false);
    const handleTicketRecalled = (data) => handleLiveCallOrRecall(data, true);

    const handleTicketCleared = (data) => {
      const c = data?.counter || {};
      if (!matchesThisCounter(c._id || c.id || data?.counterId, c.counterNumber ?? data?.counterNumber)) {
        return;
      }
      refreshFromAuthoritative();
    };

    const handleCounterUpdated = (updatedCounter) => {
      if (!updatedCounter) return;
      if (!matchesThisCounter(updatedCounter._id || updatedCounter.id, updatedCounter.counterNumber)) {
        return;
      }
      // Counter metadata updates / reconnect sync — no attention replay
      applyAuthoritativeState(updatedCounter, { allowAttention: false });
    };

    const handleScopedTicketCalled = (data) => handleLiveCallOrRecall(data, false);
    const handleScopedTicketRecalled = (data) => handleLiveCallOrRecall(data, true);

    const handleScopedTicketCleared = () => {
      refreshFromAuthoritative();
    };

    const handleImmediateUpdate = (data) => {
      if (data?.counter) applyAuthoritativeState(data.counter, { allowAttention: false });
      else refreshFromAuthoritative();
    };

    const handleReconnect = () => {
      setIsReconnecting(false);
      socket.emit('join-counter', counterId);
      loadAuthoritativeState({ silent: true });
    };

    const handleDisconnect = () => {
      setIsReconnecting(true);
    };

    const handleConnect = () => {
      setIsReconnecting(false);
      handleReconnect();
    };

    socket.on('counter-updated', handleCounterUpdated);
    socket.on('token-called', handleTicketCalled);
    socket.on('ticket-called', handleTicketCalled);
    socket.on('token-recalled', handleTicketRecalled);
    socket.on('ticket-recalled', handleTicketRecalled);
    socket.on('token-completed', handleTicketCleared);
    socket.on('ticket-completed', handleTicketCleared);
    socket.on('ticket-skipped', handleTicketCleared);
    socket.on('ticket-cancelled', handleTicketCleared);
    socket.on('ticket-held', handleTicketCleared);
    socket.on('ticket-transferred', handleTicketCleared);
    socket.on('ticket-status-updated', handleTicketCleared);
    socket.on('counter-status-updated', handleCounterUpdated);
    socket.on('counter-ticket-called', handleScopedTicketCalled);
    socket.on('counter-ticket-completed', handleScopedTicketCleared);
    socket.on('counter-ticket-recalled', handleScopedTicketRecalled);
    const handleAllTicketsReset = () => {
      setTicketNumber(null);
      setAttentionActive(false);
      clearAttentionTimer();
      refreshFromAuthoritative();
    };

    socket.on('counter-immediate-update', handleImmediateUpdate);
    socket.on('reload-counter-data', refreshFromAuthoritative);
    socket.on('queue-updated', refreshFromAuthoritative);
    socket.on('all-tickets-reset', handleAllTicketsReset);
    socket.on('tickets-cleared', handleAllTicketsReset);
    socket.on('clear-announcements', handleAllTicketsReset);

    const handleSettingsUpdated = (next) => {
      const theme = next?.patientCounterScreen || next?.patient_counter_screen;
      if (theme && typeof theme === 'object') setLiveOrgTheme(theme);
    };
    const handlePatientTheme = (payload) => {
      if (payload?.theme) setLiveOrgTheme(payload.theme);
      if (payload?.overridesCleared) {
        setCounterData((prev) => (prev ? { ...prev, colorTheme: null } : prev));
      }
    };
    socket.on('settings-updated', handleSettingsUpdated);
    socket.on('patient-counter-theme', handlePatientTheme);
    socket.on('disconnect', handleDisconnect);
    socket.on('connect', handleConnect);
    socket.on('reconnect', handleReconnect);

    if (socket.connected === false) {
      setIsReconnecting(true);
    }

    return () => {
      socket.off('counter-updated', handleCounterUpdated);
      socket.off('token-called', handleTicketCalled);
      socket.off('ticket-called', handleTicketCalled);
      socket.off('token-recalled', handleTicketRecalled);
      socket.off('ticket-recalled', handleTicketRecalled);
      socket.off('token-completed', handleTicketCleared);
      socket.off('ticket-completed', handleTicketCleared);
      socket.off('ticket-skipped', handleTicketCleared);
      socket.off('ticket-cancelled', handleTicketCleared);
      socket.off('ticket-held', handleTicketCleared);
      socket.off('ticket-transferred', handleTicketCleared);
      socket.off('ticket-status-updated', handleTicketCleared);
      socket.off('counter-status-updated', handleCounterUpdated);
      socket.off('counter-ticket-called', handleScopedTicketCalled);
      socket.off('counter-ticket-completed', handleScopedTicketCleared);
      socket.off('counter-ticket-recalled', handleScopedTicketRecalled);
      socket.off('counter-immediate-update', handleImmediateUpdate);
      socket.off('reload-counter-data', refreshFromAuthoritative);
      socket.off('queue-updated', refreshFromAuthoritative);
      socket.off('all-tickets-reset', handleAllTicketsReset);
      socket.off('tickets-cleared', handleAllTicketsReset);
      socket.off('clear-announcements', handleAllTicketsReset);
      socket.off('settings-updated', handleSettingsUpdated);
      socket.off('patient-counter-theme', handlePatientTheme);
      socket.off('disconnect', handleDisconnect);
      socket.off('connect', handleConnect);
      socket.off('reconnect', handleReconnect);
    };
  }, [
    socket,
    counterId,
    loadAuthoritativeState,
    matchesThisCounter,
    applyAuthoritativeState,
    handleLiveCallOrRecall
  ]);

  const counterNumberText = (() => {
    const num = counterData?.counterNumber ?? counterData?.counter_number;
    if (num == null) return '';
    return String(num).trim();
  })();
  const counterNumberDisplay = counterNumberText || '—';
  const counterName = counterData?.name != null ? String(counterData.name).trim() : '';
  const counterAriaLabel = counterName && !/^counter\s*\d+$/i.test(counterName)
    ? `Counter ${counterNumberDisplay}, ${counterName}`
    : `Counter ${counterNumberDisplay}`;

  const displayedTicket = (() => {
    if (ticketNumber == null) return '—';
    const text = String(ticketNumber).trim();
    return text || '—';
  })();

  const appearance = useMemo(
    () => resolvePatientCounterAppearance(
      liveOrgTheme || settings?.patient_counter_screen || settings?.patientCounterScreen,
      counterData?.colorTheme
        || counterData?.waitingScreenSettings?.colorTheme
        || counterData?.waiting_screen_settings?.colorTheme
    ),
    [liveOrgTheme, settings, counterData]
  );
  const themeProps = patientThemeBindings(appearance);
  const showLogo = Boolean(organizationLogo) && !logoFailed;

  const ticketClassName = [
    'counter-patient-ticket',
    attentionActive ? (prefersReducedMotion ? 'is-attention-static' : 'is-attention') : ''
  ].filter(Boolean).join(' ');

  useLayoutEffect(() => {
    let running = false;
    let pending = false;
    const fit = () => {
      if (running) {
        pending = true;
        return;
      }
      running = true;
      try {
        fitHeader(headerRef.current);
        fitPaneValue(labelRef.current);
        fitPaneValue(ticketRef.current);
      } finally {
        running = false;
        if (pending) {
          pending = false;
          fit();
        }
      }
    };
    fit();
    let observer;
    if (typeof ResizeObserver !== 'undefined' && rootRef.current) {
      observer = new ResizeObserver(() => fit());
      observer.observe(rootRef.current);
    }
    window.addEventListener('resize', fit);
    return () => {
      if (observer) observer.disconnect();
      window.removeEventListener('resize', fit);
    };
  }, [
    organizationName,
    organizationLocation,
    counterNumberDisplay,
    displayedTicket,
    isLoading,
    errorState,
    appearance.signature,
    showLogo
  ]);

  if (isLoading) {
    return (
      <div className="counter-patient-screen" data-no-audio="true" {...themeProps} ref={rootRef}>
        <div className="counter-patient-loading">Loading…</div>
      </div>
    );
  }

  if (errorState || !counterData) {
    return (
      <div className="counter-patient-screen" data-no-audio="true" {...themeProps} ref={rootRef}>
        <div className="counter-patient-error">
          <div className="counter-patient-error-title">Counter unavailable</div>
          <div className="counter-patient-error-detail">{errorState || 'Not found'}</div>
          <button type="button" className="counter-patient-retry" onClick={() => loadAuthoritativeState({ silent: false })}>
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="counter-patient-screen"
      data-no-audio="true"
      data-counter-id={counterData.id || counterData._id || counterId}
      {...themeProps}
      data-attention={attentionActive ? 'true' : 'false'}
      ref={rootRef}
    >
      {isReconnecting && (
        <div className="counter-patient-reconnect" role="status" aria-live="polite">
          Reconnecting
        </div>
      )}

      <button
        type="button"
        className="counter-patient-fit-btn"
        onClick={toggleFitToScreen}
        aria-pressed={isFullscreen}
        aria-label={isFullscreen ? 'Exit Fit to Screen' : 'Fit to Screen'}
        title={isFullscreen ? 'Exit Fit to Screen' : 'Fit to Screen'}
      >
        {isFullscreen ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
        <span>{isFullscreen ? 'Exit Fullscreen' : 'Fit to Screen'}</span>
      </button>

      {fitNotice && (
        <div className="counter-patient-fit-notice" role="status" aria-live="polite">
          {fitNotice}
        </div>
      )}

      <header className="counter-patient-org" aria-label="Organization" ref={headerRef}>
        {showLogo ? (
          <img
            className="counter-patient-org-logo"
            src={organizationLogo}
            alt=""
            draggable="false"
            onError={() => setLogoFailed(true)}
          />
        ) : null}
        <div className="counter-patient-org-copy">
          <div className="counter-patient-org-name">{organizationName}</div>
          {organizationLocation ? (
            <div className="counter-patient-org-location">{organizationLocation}</div>
          ) : null}
        </div>
      </header>

      <div className="counter-patient-stage" role="presentation">
        <section className="counter-patient-pane counter-patient-pane--counter" aria-label={counterAriaLabel}>
          <div className="counter-patient-pane-caption">COUNTER</div>
          <div className="counter-patient-label" ref={labelRef}>{counterNumberDisplay}</div>
        </section>

        <section className="counter-patient-pane counter-patient-pane--ticket" aria-label="Now serving">
          <div className="counter-patient-pane-caption">NOW SERVING</div>
          <div className={ticketClassName} aria-live="polite" ref={ticketRef}>
            {displayedTicket}
          </div>
        </section>
      </div>
    </div>
  );
};

export default IndividualWaitingScreen;
