// Shared by the universal display. The source remains administrator-selected.
function qmsAdvertisementLive(v) { return !!v && v.isConnected && !v.qmsDisposed; }
function qmsStopAdvertisement(v, releaseSource = false) {
  if (!v) return;
  v.qmsDisposed = true;
  clearTimeout(v.qmsRetryTimer); clearTimeout(v.qmsStallTimer);
  v.qmsRetryTimer = null; v.qmsStallTimer = null;
  if (v.qmsOnlineHandler) window.removeEventListener('online', v.qmsOnlineHandler);
  if (v.qmsResumeHandler) v.removeEventListener('loadedmetadata', v.qmsResumeHandler);
  v.qmsOnlineHandler = null; v.qmsResumeHandler = null;
  v.qmsGeneration = (v.qmsGeneration || 0) + 1;
  if (releaseSource) {
    try {
      v.pause();
      v.removeAttribute('src');
      v.load();
    } catch (_) {}
  }
}
function qmsWatchAdvertisement(v, state) {
  if (!v || !v.isConnected) return;
  v.qmsDisposed = false;
  if (!v.qmsOnlineHandler) {
    v.qmsOnlineHandler = function() {
      if (!qmsAdvertisementLive(v)) return;
      if (v.qmsRetryTimer || (v.error && v.error.code <= 2)) {
        clearTimeout(v.qmsRetryTimer); v.qmsRetryTimer = null;
        qmsReloadAdvertisement(v, state, v.qmsResumePosition || v.currentTime || 0);
      }
    };
    window.addEventListener('online', v.qmsOnlineHandler);
  }
}
function qmsAdvertisementFailure(v, state, code, message) {
  if (!qmsAdvertisementLive(v)) return;
  window.qmsLastMediaError = {code:code, message:message || '', time:v.currentTime || 0};
  qmsStopAdvertisement(v);
  state(true);
}
function qmsScheduleAdvertisementRetry(v, state) {
  if (!qmsAdvertisementLive(v) || v.qmsRetryTimer) return;
  state('network');
  var count = v.qmsRetryCount || 0;
  v.qmsRetryCount = count + 1;
  if (Number.isFinite(v.currentTime) && v.currentTime > 0) v.qmsResumePosition = v.currentTime;
  var delay = Math.min(30000, 2000 * Math.pow(2, Math.min(count, 4)));
  v.qmsRetryTimer = setTimeout(function() {
    v.qmsRetryTimer = null;
    if (qmsAdvertisementLive(v)) qmsReloadAdvertisement(v, state, v.qmsResumePosition || 0);
  }, delay);
}
function qmsArmAdvertisementStall(v, state) {
  if (!qmsAdvertisementLive(v) || v.qmsStallTimer || v.ended) return;
  // Near the true end of long videos, buffering can pause briefly — do not treat as stall.
  if (Number.isFinite(v.duration) && v.duration > 0 && v.currentTime >= Math.max(0, v.duration - 1.5)) return;
  var position = v.currentTime;
  v.qmsStallTimer = setTimeout(function() {
    v.qmsStallTimer = null;
    if (!qmsAdvertisementLive(v) || v.ended) return;
    if (v.error && v.error.code >= 3) return;
    if (Number.isFinite(v.duration) && v.duration > 0 && v.currentTime >= Math.max(0, v.duration - 1.5)) return;
    if (v.currentTime > position + 0.1) return;
    qmsScheduleAdvertisementRetry(v, state);
  }, 20000);
}
function qmsReloadAdvertisement(v, state, resume) {
  if (!qmsAdvertisementLive(v)) return;
  clearTimeout(v.qmsRetryTimer); clearTimeout(v.qmsStallTimer);
  v.qmsRetryTimer = null; v.qmsStallTimer = null;
  if (v.qmsResumeHandler) v.removeEventListener('loadedmetadata', v.qmsResumeHandler);
  var generation = v.qmsGeneration = (v.qmsGeneration || 0) + 1;
  v.qmsResumePosition = resume || 0;
  v.qmsResumeHandler = function() {
    v.removeEventListener('loadedmetadata', v.qmsResumeHandler);
    v.qmsResumeHandler = null;
    if (!qmsAdvertisementLive(v) || generation !== v.qmsGeneration) return;
    if (resume > 0 && Number.isFinite(v.duration) && resume < v.duration - 1) {
      try { v.currentTime = resume; } catch (_) {}
    }
  };
  v.addEventListener('loadedmetadata', v.qmsResumeHandler);
  try {
    v.muted = true; v.defaultMuted = true; v.loop = true;
    v.load();
    var playing = v.play();
    if (playing && typeof playing.catch === 'function') playing.catch(function(error) {
      if (!qmsAdvertisementLive(v) || generation !== v.qmsGeneration) return;
      // An error event or a subsequent load handles aborted play promises.
      if (error.name === 'AbortError') return;
      if (v.error && v.error.code <= 2) qmsScheduleAdvertisementRetry(v, state);
      else qmsAdvertisementFailure(v, state, error.name || 'RESTART', error.message);
    });
    qmsArmAdvertisementStall(v, state);
  } catch (error) { qmsAdvertisementFailure(v, state, 'RESTART', error.message); }
}
function qmsRestartAdvertisement(v, state) {
  if (!qmsAdvertisementLive(v)) return;
  // Prefer seamless HTML loop; only force a soft restart when the element stalled at end.
  try {
    v.loop = true;
    if (Number.isFinite(v.duration) && v.duration > 0) {
      v.currentTime = 0;
      var playing = v.play();
      if (playing && typeof playing.catch === 'function') {
        playing.catch(function() { qmsReloadAdvertisement(v, state, 0); });
      }
      return;
    }
  } catch (_) {}
  qmsReloadAdvertisement(v, state, 0);
}
function qmsAdvertisementProgress(v, state) {
  if (!qmsAdvertisementLive(v)) return;
  // Do not treat near-end playback as a stall — long videos must reach their true end.
  if (Number.isFinite(v.duration) && v.duration > 0 && v.currentTime >= v.duration - 0.35) {
    clearTimeout(v.qmsStallTimer); v.qmsStallTimer = null;
  }
  if (v.currentTime > (v.qmsLastPosition || 0) + 0.05 && !v.error) {
    clearTimeout(v.qmsStallTimer); v.qmsStallTimer = null;
    clearTimeout(v.qmsRetryTimer); v.qmsRetryTimer = null;
    state(false);
    if (v.currentTime >= 2 && (!Number.isFinite(v.duration) || v.currentTime < v.duration - 1)) {
      v.qmsEndRecovery = false; v.qmsRetryCount = 0;
    }
  }
  v.qmsLastPosition = v.currentTime;
}
function qmsAdvertisementError(v, state) {
  if (!qmsAdvertisementLive(v)) return;
  var code = v.error ? v.error.code : 0;
  var message = v.error ? v.error.message : '';
  window.qmsLastMediaError = {code:code, message:message, time:v.currentTime || 0};
  if (code === 1 || code === 2) { qmsScheduleAdvertisementRetry(v, state); return; }
  if (code === 3 && Number.isFinite(v.duration) && v.duration >= 5 &&
      v.currentTime >= v.duration - 1 && !v.qmsEndRecovery) {
    v.qmsEndRecovery = true;
    qmsRestartAdvertisement(v, state);
    return;
  }
  // Transient server restarts / 502-503 JSON responses trigger code 4 (MEDIA_ERR_SRC_NOT_SUPPORTED).
  // Retry with bounded exponential backoff before declaring permanent failure so displays auto-recover.
  if (code === 4 && (v.qmsRetryCount || 0) < 5) {
    qmsScheduleAdvertisementRetry(v, state);
    return;
  }
  qmsAdvertisementFailure(v, state, code, message);
}
function qmsResolveAdvertisementUrl(value, base) {
  if (!value) return '';
  try {
    var origin = /^https?:$/.test(window.location.protocol) && window.location.port !== '3000'
      ? window.location.origin : base;
    var url = new URL(value, origin.replace(/\/$/, '') + '/');
    // QMS-owned files must follow the serving host, including after its LAN IP changes.
    if (/^\/api\/media\/(?:[^/]+\/stream|stream\/[^/]+)$/.test(url.pathname) ||
        /^\/uploads\/videos\//.test(url.pathname)) {
      // Preserve ?v=mediaVersion so replacements are not served from stale browser cache.
      return origin.replace(/\/$/, '') + url.pathname + url.search;
    }
    return url.href;
  } catch (_) { return value; }
}

export {qmsResolveAdvertisementUrl,qmsWatchAdvertisement,qmsStopAdvertisement,qmsAdvertisementProgress,qmsArmAdvertisementStall,qmsAdvertisementError,qmsRestartAdvertisement};
