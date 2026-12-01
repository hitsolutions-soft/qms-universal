/**
 * Browser print bridge for non-Electron kiosks (QZ Tray).
 *
 * Requires QZ Tray installed on the kiosk PC with a trusted certificate.
 * See docs/PRINTING_SETUP.md for installation, certificates, and costs.
 *
 * This module NEVER falls back to the server printer.
 */

function getQz() {
  if (typeof window === 'undefined') return null;
  return window.qz || null;
}

export function isBrowserBridgeAvailable() {
  const qz = getQz();
  return Boolean(qz && typeof qz.websocket === 'object');
}

/**
 * Submit HTML receipt via QZ Tray to a named Windows/macOS printer.
 * Fails closed when QZ is missing, disconnected, or printer unavailable.
 */
export async function printViaBrowserBridge(payload, options = {}) {
  const qz = getQz();
  if (!qz) {
    return {
      success: false,
      submitted: false,
      code: 'BROWSER_BRIDGE_UNAVAILABLE',
      error:
        'QZ Tray is not loaded. Install QZ Tray on this kiosk and include qz-tray.js. See docs/PRINTING_SETUP.md.'
    };
  }

  const printerName =
    (typeof options.printerName === 'string' && options.printerName.trim()) ||
    (typeof payload?.printerName === 'string' && payload.printerName.trim()) ||
    '';

  if (!printerName) {
    return {
      success: false,
      submitted: false,
      code: 'ADMIN_SELECTION_REQUIRED',
      error: 'Browser bridge mode requires an explicit printer name saved on this dispenser.'
    };
  }

  try {
    if (!qz.websocket.isActive()) {
      await qz.websocket.connect();
    }

    const config = qz.configs.create(printerName, {
      rasterize: true,
      scaleContent: true,
      margins: 0
    });

    // Prefer pre-rendered HTML from payload; otherwise refuse (server must supply preview HTML)
    let html = null;
    if (typeof options.html === 'string' && options.html.includes('<')) {
      html = options.html;
    } else if (typeof payload?.receiptHtml === 'string' && payload.receiptHtml.includes('<')) {
      html = payload.receiptHtml;
    }

    if (!html) {
      return {
        success: false,
        submitted: false,
        code: 'BRIDGE_HTML_REQUIRED',
        error: 'Browser bridge requires receipt HTML. Fetch /api/print-preview or supply receiptHtml.'
      };
    }

    const data = [
      {
        type: 'html',
        format: 'plain',
        data: html
      }
    ];

    await qz.print(config, data);

    return {
      success: true,
      submitted: true,
      printerName,
      status: 'submitted',
      physicalOutputConfirmed: false,
      statusNote:
        'Submitted via QZ Tray. Spooler/bridge acceptance is not confirmed physical paper output.',
      method: 'qz_tray'
    };
  } catch (err) {
    const msg = err?.message || String(err);
    // Uncertain only when a submit may have already reached the device mid-flight
    const uncertain = /print(?:ing)? timed out|timed out after|disconnect(?:ed)? during print|websocket (?:closed|dropped) after/i.test(msg);
    return {
      success: false,
      submitted: false,
      isUncertain: uncertain,
      code: uncertain ? 'PRINT_UNCERTAIN' : 'BROWSER_BRIDGE_FAILED',
      error: msg
    };
  }
}

/**
 * Enumerate available printers discovered by QZ Tray on this kiosk PC.
 */
export async function getBridgePrinters() {
  const qz = getQz();
  if (!qz) {
    throw new Error('QZ Tray library is not loaded on this kiosk.');
  }
  if (!qz.websocket.isActive()) {
    await qz.websocket.connect();
  }
  const printers = await qz.printers.find();
  return Array.isArray(printers) ? printers : [];
}

/**
 * Perform end-to-end diagnostic check on local QZ Tray bridge:
 * 1. Library loaded
 * 2. WebSocket connected
 * 3. Security authorization
 * 4. Printer enumeration & target printer match
 */
export async function checkBridgeConnection(options = {}) {
  const qz = getQz();
  if (!qz) {
    return {
      ok: false,
      status: 'missing_library',
      code: 'BROWSER_BRIDGE_UNAVAILABLE',
      error:
        'QZ Tray library (qz-tray.js) is not loaded on this browser. Ensure QZ Tray is installed and included.'
    };
  }

  try {
    if (!qz.websocket.isActive()) {
      await qz.websocket.connect();
    }
  } catch (connErr) {
    return {
      ok: false,
      status: 'service_offline',
      code: 'QZ_NOT_RUNNING',
      error:
        `QZ Tray is not running or unreachable on this kiosk PC (${connErr.message || connErr}). Start QZ Tray.`
    };
  }

  try {
    const printers = await qz.printers.find();
    const printerList = Array.isArray(printers) ? printers : [];
    const targetPrinter = options.targetPrinterName || options.printerName;

    if (targetPrinter) {
      const found = printerList.some(
        (p) => String(p).trim().toLowerCase() === String(targetPrinter).trim().toLowerCase()
      );
      if (!found) {
        return {
          ok: false,
          status: 'printer_missing',
          code: 'PRINTER_NOT_FOUND',
          error: `Configured printer "${targetPrinter}" was not found by QZ Tray on this kiosk PC.`,
          printers: printerList
        };
      }
    }

    return {
      ok: true,
      status: 'ready',
      code: 'BRIDGE_READY',
      printers: printerList,
      printerName: targetPrinter || null,
      message: 'QZ Tray bridge is connected and responsive.'
    };
  } catch (discErr) {
    const msg = discErr.message || String(discErr);
    const isAuth = /cert|sign|authoriz|reject|security/i.test(msg);
    return {
      ok: false,
      status: isAuth ? 'unauthorized' : 'discovery_failed',
      code: isAuth ? 'QZ_AUTH_FAILED' : 'PRINTER_DISCOVERY_FAILED',
      error: isAuth
        ? `QZ Tray authorization rejected: ${msg}. Check digital certificate.`
        : `Failed to discover printers via QZ Tray: ${msg}`
    };
  }
}
