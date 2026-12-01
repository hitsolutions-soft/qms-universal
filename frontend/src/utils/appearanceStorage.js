/**
 * Account-scoped appearance preference cache helpers.
 * Keys always include userId (and counterId for counter scope) so two
 * operators never overwrite each other in localStorage.
 * Cleared on logout so the next user does not inherit a prior theme.
 */

export const APPEARANCE_MODES = ['light', 'dark', 'system'];
export const ADMIN_APPEARANCE_MODES = ['light', 'dark', 'navy', 'teal', 'system'];
export const DISPLAY_APPEARANCE_MODES = ['light', 'dark', 'navy', 'teal'];

export function normalizeAppearance(value) {
  const v = typeof value === 'string' ? value.toLowerCase().trim() : '';
  return APPEARANCE_MODES.includes(v) ? v : 'light';
}

/** Admin portal themes. System remains valid so an existing preference still resolves. */
export function normalizeAdminAppearance(value) {
  const v = typeof value === 'string' ? value.toLowerCase().trim() : '';
  return ADMIN_APPEARANCE_MODES.includes(v) ? v : 'light';
}

/**
 * Patient-counter and waiting-display themes.
 * Legacy display values default/blue map to navy. Unknown values return null
 * so the screen keeps its built-in colors until an administrator chooses one.
 */
export function normalizeDisplayAppearance(value) {
  const v = typeof value === 'string' ? value.toLowerCase().trim() : '';
  if (DISPLAY_APPEARANCE_MODES.includes(v)) return v;
  if (v === 'default' || v === 'blue') return 'navy';
  return null;
}

export function resolveAppearance(mode, systemDark = null) {
  const raw = typeof mode === 'string' ? mode.toLowerCase().trim() : '';
  if (raw === 'navy' || raw === 'teal') return raw;
  const m = normalizeAppearance(mode);
  if (m !== 'system') return m;
  const dark =
    systemDark != null
      ? Boolean(systemDark)
      : (typeof window !== 'undefined' &&
          window.matchMedia &&
          window.matchMedia('(prefers-color-scheme: dark)').matches);
  return dark ? 'dark' : 'light';
}

function adminKey(userId) {
  return `qms_ui_pref_admin_${userId}`;
}

function counterKey(userId, counterId) {
  return `qms_ui_pref_counter_${userId}_${counterId}`;
}

export function readCachedAdminAppearance(userId) {
  if (!userId) return null;
  try {
    return normalizeAdminAppearance(localStorage.getItem(adminKey(userId)) || 'light');
  } catch (_) {
    return 'light';
  }
}

export function writeCachedAdminAppearance(userId, appearance) {
  if (!userId) return;
  try {
    localStorage.setItem(adminKey(userId), normalizeAdminAppearance(appearance));
  } catch (_) {}
}

export function readCachedCounterAppearance(userId, counterId) {
  if (!userId || !counterId) return null;
  try {
    const v = localStorage.getItem(counterKey(userId, counterId));
    return v ? normalizeAppearance(v) : 'light';
  } catch (_) {
    return 'light';
  }
}

export function writeCachedCounterAppearance(userId, counterId, appearance) {
  if (!userId || !counterId) return;
  try {
    localStorage.setItem(counterKey(userId, counterId), normalizeAppearance(appearance));
  } catch (_) {}
}

/** Remove all account-specific appearance caches (call on logout). */
export function clearAllAppearanceCaches() {
  try {
    const toRemove = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (
        key &&
        (key.startsWith('qms_ui_pref_admin_') ||
          key.startsWith('qms_ui_pref_counter_') ||
          key === 'theme' ||
          key === 'qms_appearance' ||
          key === 'qms_theme_mode')
      ) {
        toRemove.push(key);
      }
    }
    toRemove.forEach((k) => localStorage.removeItem(k));
  } catch (_) {}
}

export function getSessionUserId() {
  try {
    const raw =
      sessionStorage.getItem('user') ||
      localStorage.getItem('user');
    if (!raw) return null;
    const u = JSON.parse(raw);
    return u?.id || u?._id || null;
  } catch (_) {
    return null;
  }
}
