'use strict';

/**
 * In-memory registry of open QMS UI windows (this server's own Electron window and
 * LAN client windows), used to report Dispenser UI activity to Head Office
 * separately from server connectivity.
 *
 * Each window pulses POST /api/ui-presence every UI_PRESENCE_PULSE_MS and sends a
 * `closing` beacon when it unloads. A window that stops pulsing (crash, power loss,
 * network loss) expires after UI_PRESENCE_TTL_MS. Nothing is persisted: when the
 * backend stops, Head Office stops receiving heartbeats and shows the server offline.
 */

const UI_PRESENCE_PULSE_MS = 15 * 1000;
const UI_PRESENCE_TTL_MS = 45 * 1000;
const MAX_CLIENTS = 256;
const SURFACES = new Set(['dispenser', 'feedback_kiosk', 'counter', 'display', 'admin', 'login', 'other']);
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

const clients = new Map(); // clientId -> { surface, lastSeenAt }

function normalizeSurface(value) {
  const s = String(value || '').trim().toLowerCase();
  return SURFACES.has(s) ? s : 'other';
}

function isValidClientId(value) {
  return typeof value === 'string' && CLIENT_ID_RE.test(value);
}

function prune(now = Date.now()) {
  for (const [id, entry] of clients) {
    if (now - entry.lastSeenAt > UI_PRESENCE_TTL_MS) clients.delete(id);
  }
}

/**
 * Record a pulse (or a close) from one UI window.
 * @returns {boolean} false when the input was rejected
 */
function recordPresence({ clientId, surface, closing } = {}, now = Date.now()) {
  if (!isValidClientId(clientId)) return false;
  if (closing === true) {
    clients.delete(clientId);
    return true;
  }
  if (!clients.has(clientId)) {
    prune(now);
    if (clients.size >= MAX_CLIENTS) {
      // Evict the stalest entry so a flood cannot grow memory without bound.
      let oldestId = null;
      let oldestAt = Infinity;
      for (const [id, entry] of clients) {
        if (entry.lastSeenAt < oldestAt) {
          oldestAt = entry.lastSeenAt;
          oldestId = id;
        }
      }
      if (oldestId) clients.delete(oldestId);
    }
  }
  clients.set(clientId, { surface: normalizeSurface(surface), lastSeenAt: now });
  return true;
}

/**
 * Snapshot reported to Head Office with every heartbeat.
 * Field names match the Portal ingest contract (`ui_activity`).
 */
function getUiActivitySnapshot(now = Date.now()) {
  prune(now);
  let activeDispensers = 0;
  let dispenserLastActive = null;
  for (const entry of clients.values()) {
    if (entry.surface === 'dispenser') {
      activeDispensers++;
      if (dispenserLastActive === null || entry.lastSeenAt > dispenserLastActive) {
        dispenserLastActive = entry.lastSeenAt;
      }
    }
  }
  return {
    dispenser_active: activeDispensers > 0,
    active_dispensers: activeDispensers,
    active_windows: clients.size,
    dispenser_last_active_at: dispenserLastActive ? new Date(dispenserLastActive).toISOString() : null
  };
}

function _resetForTests() {
  clients.clear();
}

module.exports = {
  UI_PRESENCE_PULSE_MS,
  UI_PRESENCE_TTL_MS,
  MAX_CLIENTS,
  recordPresence,
  getUiActivitySnapshot,
  isValidClientId,
  _resetForTests
};
