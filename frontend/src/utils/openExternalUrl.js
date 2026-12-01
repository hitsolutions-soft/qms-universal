/**
 * Open a LAN/display/kiosk URL from Electron or a normal browser.
 * In Electron:
 * - Internal kiosk screens (dispenser, display, waiting) open in a dedicated Electron window with full preload printing support.
 * - External URLs open in the system browser via openInBrowser.
 * In normal browsers:
 * - Uses window.open.
 */
export function openExternalUrl(url, windowName = '_blank', features = 'noopener,noreferrer') {
  if (!url || typeof url !== 'string') return false;
  try {
    const isInternalApp =
      url.startsWith('/#/') ||
      url.startsWith('#/') ||
      url.includes('/#/dispenser') ||
      url.includes('/#/login/dispenser') ||
      url.includes('/#/waiting') ||
      url.includes('/#/display') ||
      url.includes('/#/counter');

    if (typeof window !== 'undefined' && window.electronAPI) {
      if (isInternalApp && typeof window.electronAPI.openKioskWindow === 'function') {
        window.electronAPI.openKioskWindow(url, {
          title: windowName && windowName !== '_blank' ? windowName.replace(/_/g, ' ') : 'HitzQMS — Kiosk'
        });
        return true;
      }
      if (typeof window.electronAPI.openInBrowser === 'function') {
        window.electronAPI.openInBrowser(url);
        return true;
      }
    }
    window.open(url, windowName, features);
    return true;
  } catch (_) {
    return false;
  }
}
