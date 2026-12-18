import {qmsResolveAdvertisementUrl,qmsWatchAdvertisement,qmsStopAdvertisement,qmsAdvertisementProgress,qmsArmAdvertisementStall,qmsAdvertisementError,qmsRestartAdvertisement} from '../utils/advertisementRecovery';
import {getBaseUrl} from '../utils/getBaseUrl';
import React, { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'react';
import {
  Volume2,
  VolumeX,
  Maximize2,
  Minimize2,
  Tv,
  Users,
  Building2,
  AlertTriangle
} from 'lucide-react';
import { silenceAdvertisementVideo } from '../utils/silenceAdvertisementVideo';
import { useTranslation } from '../utils/i18n';
import '../styles/UniversalDisplay.css';

const UniversalDisplayLayout = ({
  colorTheme,
  displayConfig,
  counters,
  activeCalledTicket,
  nextInQueueTickets,
  socket,
  voiceStatus,
  handleEnableAudio,
  isFullscreen,
  toggleFullscreen,
  currentTime,
  hospitalLogoImage,
  organizationName,
  logoError,
  setLogoError,
  isAnnouncing,
  soundNotifications
}) => {
  const videoRef = useRef(null);
  const brandingRef = useRef(null);
  const titleRef = useRef(null);
  const [videoError, setVideoError] = useState(false);
  const [currentPage, setCurrentPage] = useState(0);
  const [highlightedTicket, setHighlightedTicket] = useState(null);
  const [socketLive, setSocketLive] = useState(() => Boolean(socket?.connected));
  const highlightTimeoutRef = useRef(null);
  const pageTimerRef = useRef(null);

  // Settings — organization identity from real configuration only (no demo titles)
  const settings = displayConfig?.settings || {};
  const { t, dir } = useTranslation(settings.language || null);
  // Prefer explicit displayTitle; otherwise keep Branch org name passed from WaitingArea
  const hospitalName =
    settings.displayTitle
    || organizationName
    || displayConfig?.name
    || t('app.title');
  const subtitle = settings.subtitle || t('app.title').toUpperCase();

  // Keep the full organization title on one line by shrinking font size to fit (never truncate/wrap).
  const fitHospitalTitleToWidth = useCallback(() => {
    const titleEl = titleRef.current;
    if (!titleEl) return;
    titleEl.style.whiteSpace = 'nowrap';
    titleEl.style.fontWeight = '800';
    titleEl.style.overflow = 'hidden';
    titleEl.style.textOverflow = 'clip';
    const styles = window.getComputedStyle(titleEl);
    const maxPx = parseFloat(styles.getPropertyValue('--uw-title-max')) || 28;
    const minPx = parseFloat(styles.getPropertyValue('--uw-title-min')) || 14;
    let lo = minPx;
    let hi = maxPx;
    titleEl.style.fontSize = `${hi}px`;
    if (titleEl.scrollWidth <= titleEl.clientWidth + 1) return;
    while (hi - lo > 0.25) {
      const mid = (lo + hi) / 2;
      titleEl.style.fontSize = `${mid}px`;
      if (titleEl.scrollWidth <= titleEl.clientWidth + 1) lo = mid;
      else hi = mid;
    }
    titleEl.style.fontSize = `${lo}px`;
  }, []);

  useLayoutEffect(() => {
    fitHospitalTitleToWidth();
    const brandEl = brandingRef.current;
    let ro;
    if (typeof ResizeObserver !== 'undefined' && brandEl) {
      ro = new ResizeObserver(() => fitHospitalTitleToWidth());
      ro.observe(brandEl);
    }
    window.addEventListener('resize', fitHospitalTitleToWidth);
    return () => {
      window.removeEventListener('resize', fitHospitalTitleToWidth);
      if (ro) ro.disconnect();
    };
  }, [fitHospitalTitleToWidth, hospitalName, hospitalLogoImage, logoError]);

  // Live queue connection indicator (Socket.IO)
  useEffect(() => {
    if (!socket) {
      setSocketLive(false);
      return undefined;
    }
    const sync = () => setSocketLive(Boolean(socket.connected));
    sync();
    socket.on('connect', sync);
    socket.on('disconnect', sync);
    return () => {
      socket.off('connect', sync);
      socket.off('disconnect', sync);
    };
  }, [socket]);

  // Resolve video URL (mediaVersion/mediaId bust stale LAN caches after replacement)
  const videoSourceUrl = useMemo(() => {
    const version = settings.mediaVersion || settings.mediaId || '';
    const withVersion = (url) => {
      if (!url) return '';
      if (!version) return url;
      try {
        const u = new URL(url, 'http://local.invalid');
        if (!u.searchParams.get('v')) u.searchParams.set('v', String(version));
        return u.pathname + u.search;
      } catch (_) {
        return url.includes('?') ? `${url}&v=${encodeURIComponent(version)}` : `${url}?v=${encodeURIComponent(version)}`;
      }
    };
    if (settings.videoUrl) {
      return qmsResolveAdvertisementUrl(withVersion(settings.videoUrl), getBaseUrl());
    }
    if (settings.mediaId) {
      return qmsResolveAdvertisementUrl(withVersion(`/api/media/${settings.mediaId}/stream`), getBaseUrl());
    }
    return '';
  }, [settings.videoUrl, settings.mediaId, settings.mediaVersion]);

  useEffect(()=>{setVideoError(false);},[videoSourceUrl]);
  // Automatically recover from a prior video stream failure when live socket connectivity returns
  const prevSocketLiveRef = useRef(socketLive);
  useEffect(() => {
    if (!prevSocketLiveRef.current && socketLive && videoError === true && videoSourceUrl) {
      setVideoError(false);
    }
    prevSocketLiveRef.current = socketLive;
  }, [socketLive, videoError, videoSourceUrl]);
  useEffect(()=>{const v=videoRef.current;if(v)qmsWatchAdvertisement(v,setVideoError);return()=>qmsStopAdvertisement(v,true);},[videoSourceUrl,videoError===true]);
  useLayoutEffect(() => {
    silenceAdvertisementVideo(videoRef.current);
  }, [videoSourceUrl, isAnnouncing]);

  // Collect all currently serving tickets across all active departments (live data only)
  const servingTickets = useMemo(() => {
    if (!Array.isArray(counters)) return [];

    const activeList = [];
    const seenTicketKeys = new Set();

    for (const counter of counters) {
      if (counter.status === 'busy' && counter.currentTicket) {
        const t = counter.currentTicket;
        const tStatus = t.status || 'called';
        if (['completed', 'hold', 'held', 'cancelled', 'transferred', 'skipped'].includes(tStatus)) {
          continue;
        }
        const tNum = t.ticketNumber || t.ticket_number || t.number;
        const cNum = counter.counterNumber || counter.counter_number || 1;
        const counterIdentifier = counter._id || counter.id || counter.counterCode || cNum;
        const ticketIdentifier = t.ticketId || t._id || t.id || tNum;
        const key = `${ticketIdentifier}_${counterIdentifier}`;
        const deptName = t.department?.name || counter.department?.name || (typeof t.department === 'string' ? t.department : null) || 'General';

        if (tNum && !seenTicketKeys.has(key)) {
          seenTicketKeys.add(key);
          activeList.push({
            ticketId: ticketIdentifier,
            ticketNumber: tNum,
            counterId: counter._id || counter.id,
            counterNumber: cNum,
            departmentId: counter.departmentId || counter.department_id || counter.department?.id || counter.department?._id || t.departmentId,
            departmentName: deptName,
            calledAt: t.calledAt || counter.lastActivity || new Date(),
            isRecall: Boolean(t.isRecall)
          });
        }
      }
    }

    if (activeList.length === 0 && activeCalledTicket && activeCalledTicket.ticketNumber) {
      activeList.push({
        ticketId: activeCalledTicket.ticketId || activeCalledTicket.ticketNumber,
        ticketNumber: activeCalledTicket.ticketNumber,
        counterId: activeCalledTicket.counterId,
        counterNumber: activeCalledTicket.counterNumber || 1,
        departmentId: activeCalledTicket.departmentId,
        departmentName: activeCalledTicket.departmentName || 'General',
        calledAt: activeCalledTicket.calledAt || new Date(),
        isRecall: Boolean(activeCalledTicket.isRecall)
      });
    }

    return activeList.sort((a, b) => new Date(b.calledAt) - new Date(a.calledAt));
  }, [counters, activeCalledTicket]);

  const PAGE_SIZE = 3;
  const totalPages = Math.max(1, Math.ceil(servingTickets.length / PAGE_SIZE));

  useEffect(() => {
    if (pageTimerRef.current) {
      clearInterval(pageTimerRef.current);
      pageTimerRef.current = null;
    }

    if (totalPages > 1) {
      pageTimerRef.current = setInterval(() => {
        setCurrentPage(prev => (prev + 1) % totalPages);
      }, 7000);
    } else {
      setCurrentPage(0);
    }

    return () => {
      if (pageTimerRef.current) {
        clearInterval(pageTimerRef.current);
        pageTimerRef.current = null;
      }
    };
  }, [totalPages]);

  useEffect(() => {
    if (!activeCalledTicket || !activeCalledTicket.ticketNumber) return;

    const tNum = String(activeCalledTicket.ticketNumber);
    setHighlightedTicket(tNum);

    const idx = servingTickets.findIndex(item => String(item.ticketNumber) === tNum);
    if (idx !== -1) {
      const targetPage = Math.floor(idx / PAGE_SIZE);
      setCurrentPage(targetPage);
    }

    if (highlightTimeoutRef.current) {
      clearTimeout(highlightTimeoutRef.current);
    }
    highlightTimeoutRef.current = setTimeout(() => {
      setHighlightedTicket(null);
    }, 6000);

    return () => {
      if (highlightTimeoutRef.current) {
        clearTimeout(highlightTimeoutRef.current);
      }
    };
  }, [activeCalledTicket, servingTickets]);

  const pageTickets = useMemo(() => {
    const start = currentPage * PAGE_SIZE;
    return servingTickets.slice(start, start + PAGE_SIZE);
  }, [servingTickets, currentPage]);

  const upcomingTickets = Array.isArray(nextInQueueTickets) ? nextInQueueTickets : [];

  const clockLabel = currentTime.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });

  return (
    <div className="universal-display-root" dir={dir} data-qms-appearance={colorTheme || undefined}>
      {/* LEFT ~75%: advertisement video */}
      <div className="universal-video-section">
        <div className="universal-video-top-bar">
          <div className="universal-video-branding" ref={brandingRef}>
            {hospitalLogoImage && !logoError ? (
              <img
                src={hospitalLogoImage}
                alt=""
                aria-hidden="true"
                className="universal-video-logo"
                onError={() => setLogoError(true)}
                onLoad={fitHospitalTitleToWidth}
              />
            ) : (
              <Building2 className="universal-video-logo-fallback" size={64} color="#38bdf8" aria-hidden="true" />
            )}
            <h1
              ref={titleRef}
              className="universal-video-hospital-name"
              title={hospitalName}
            >
              {hospitalName}
            </h1>
          </div>

          <div className="universal-video-controls">
            <button
              type="button"
              className="universal-fullscreen-toggle"
              onClick={toggleFullscreen}
              title="Toggle Fullscreen (F)"
              aria-label="Toggle Fullscreen"
            >
              {isFullscreen ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </button>
          </div>
        </div>

        {videoSourceUrl && videoError !== true ? (
          <video
            ref={videoRef}
            key={videoSourceUrl}
            className="universal-video-element"
            src={videoSourceUrl}
            autoPlay
            loop
            preload="auto"
            onEnded={e=>qmsRestartAdvertisement(e.currentTarget,setVideoError)}
            onTimeUpdate={e=>qmsAdvertisementProgress(e.currentTarget,setVideoError)}
            onWaiting={e=>qmsArmAdvertisementStall(e.currentTarget,setVideoError)}
            onStalled={e=>qmsArmAdvertisementStall(e.currentTarget,setVideoError)}
            playsInline
            muted
            data-ad-silent="true"
            onLoadedMetadata={(e) => {
              silenceAdvertisementVideo(e.target);
              try { e.target.loop = true; } catch (_) {}
            }}
            onCanPlay={(e) => {
              silenceAdvertisementVideo(e.target);
              if (e.target.paused && !e.target.ended) {
                const p = e.target.play();
                if (p && typeof p.catch === 'function') p.catch(() => {});
              }
            }}
            onPlay={(e) => {
              silenceAdvertisementVideo(e.target);
              try { e.target.loop = true; } catch (_) {}
            }}
            onPlaying={(e) => silenceAdvertisementVideo(e.target)}
            onVolumeChange={(e) => silenceAdvertisementVideo(e.target)}
            onError={(e) => {
              qmsAdvertisementError(e.currentTarget,setVideoError);
            }}
          />
        ) : (
          <div className="universal-video-placeholder">
            <div className="universal-placeholder-icon-wrap">
              <Tv size={44} />
            </div>
            <h2 className="universal-placeholder-title">{hospitalName}</h2>
            <p className="universal-placeholder-subtitle">{subtitle}</p>
            <div className="universal-placeholder-pill">Information &amp; Digital Signage Screen</div>
          </div>
        )}

        {videoError && (
          <div className="universal-video-error-banner">
            <AlertTriangle size={18} />
            <span>Advertisement video stream unavailable. Live queue updates continue uninterrupted.</span>
          </div>
        )}
      </div>

      {/* RIGHT ~25%: live queue panel */}
      <div className="universal-queue-section">
        <div className="universal-queue-header">
          <div className="universal-queue-header-row">
            <div
              className={`universal-live-badge ${socketLive ? 'is-connected' : 'is-offline'}`}
              title={socketLive ? 'Live queue connected' : 'Live queue reconnecting'}
              role="status"
            >
              <span className="universal-live-dot"></span>
              <span>{socketLive ? t('app.live') : t('app.offline')}</span>
            </div>
            <span className="universal-header-clock" aria-live="polite">{clockLabel}</span>
          </div>
          <div className="universal-panel-title-wrap">
            <h3 className="universal-panel-title">{t('display.nowServing')}</h3>
            {totalPages > 1 && (
              <span className="universal-pagination-indicator">
                {currentPage + 1}/{totalPages}
              </span>
            )}
          </div>
        </div>

        {voiceStatus?.autoplayBlocked && soundNotifications && (
          <div
            className="universal-audio-banner"
            onClick={handleEnableAudio}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                handleEnableAudio && handleEnableAudio();
              }
            }}
            role="button"
            tabIndex={0}
            title={t('display.enableAudio')}
            aria-label={t('display.enableAudio')}
          >
            <VolumeX size={15} />
            <span>{t('display.enableAudio')}</span>
          </div>
        )}

        <div className="universal-queue-list">
          {pageTickets.length > 0 ? (
            pageTickets.map((item) => {
              const isHighlighted = highlightedTicket === String(item.ticketNumber);
              return (
                <div
                  key={`${item.ticketId || item.ticketNumber}_${item.counterId || item.counterNumber}`}
                  className={`universal-ticket-card ${isHighlighted ? 'is-new-call' : ''}`}
                >
                  <div className="universal-card-dept-row">
                    <span className="universal-card-dept-name" title={item.departmentName}>
                      {item.departmentName}
                    </span>
                    <span className="universal-card-counter-badge">
                      {t('display.counter')} {item.counterNumber}
                    </span>
                  </div>

                  <div className="universal-card-ticket-number">
                    {item.ticketNumber}
                  </div>

                  {isHighlighted && (
                    <div className="universal-card-footer-alert">
                      <Volume2 size={12} />
                      <span>{t('display.proceedTo')} {t('display.counter')} {item.counterNumber}</span>
                    </div>
                  )}
                </div>
              );
            })
          ) : (
            <div className="universal-empty-queue-card">
              <div className="universal-empty-icon-wrap">
                <Users size={22} />
              </div>
              <p className="universal-empty-title">{t('display.noActiveCalls')}</p>
              <p className="universal-empty-desc">
                {t('display.pleaseWait')}
              </p>
            </div>
          )}
        </div>

        <div className="universal-side-sections">
          <section className="universal-side-block" aria-label={t('display.nextInQueue')}>
            <div className="universal-bottom-label">
              <span>{t('display.nextInQueue')}</span>
              <span>{upcomingTickets.length} {t('display.totalWaiting')}</span>
            </div>
            <div className="universal-upcoming-pills-row">
              {upcomingTickets.length > 0 ? (
                upcomingTickets.slice(0, 6).map((ticket, idx) => (
                  <span key={ticket._id || ticket.id || idx} className="universal-upcoming-pill">
                    {ticket.ticketNumber || ticket.number}
                  </span>
                ))
              ) : (
                <span className="universal-empty-inline">{t('display.noWaiting')}</span>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};

export default UniversalDisplayLayout;
