/**
 * Session lifetime policy.
 *
 * Admin and other non-station accounts keep a fixed 7-day absolute cap taken
 * from the refresh token issued at login. Rotation must not move that cap.
 *
 * Counter, dispenser, and counter-operator sessions are renewable. Each
 * successful rotation, while the account is still authorized, starts a new
 * 7-day refresh window. Continuous authorized operation therefore does not
 * end on the seventh day after the original login. A station that does not
 * renew before the current refresh token expires must log in again.
 *
 * Lost refresh responses are recovered only when the presented token is the
 * immediate predecessor of the single still-active replacement, the request
 * includes the proof from that original attempt, and the replacement has not
 * itself been rotated. The old token alone does not retrieve the replacement.
 * An older token, or any token presented after the replacement was used, is a
 * replay and revokes the family. Explicit logout, password changes, disabled
 * accounts, and administrator revocation are never recovered.
 */

const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const STATION_ROLES = new Set(['counter', 'dispenser', 'operator']);

function isRenewableStationSession(user) {
  const role = String(user?.role || '').toLowerCase();
  if (role === 'admin') return false;
  if (STATION_ROLES.has(role)) return true;
  const counterId = user?.counter_id || user?.counterId || user?.counter?.id || user?.counter?._id;
  const dispenserId = user?.dispenser_id || user?.dispenserId || user?.dispenser?.id || user?.dispenser?._id;
  return Boolean(counterId || dispenserId);
}

/**
 * @returns {number|null} absolute expiry in ms, or null when a capped session is past its limit
 */
function resolveRefreshAbsoluteExpiry(user, decoded, now = Date.now()) {
  if (isRenewableStationSession(user)) {
    return now + WINDOW_MS;
  }
  const cap = Number(decoded?.absoluteExpiry);
  if (!Number.isFinite(cap)) return now + WINDOW_MS;
  if (cap <= now) return null;
  return cap;
}

module.exports = {
  WINDOW_MS,
  isRenewableStationSession,
  resolveRefreshAbsoluteExpiry
};
