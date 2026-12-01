/**
 * Client-side print mode resolution for ticket dispensers.
 * Never silently redirects a local/bridge job to the server printer.
 */

export const PRINT_MODES = Object.freeze({
  ELECTRON_LOCAL: 'electron_local',
  BROWSER_BRIDGE: 'browser_bridge',
  SERVER_PRINTER: 'server_printer'
});

export const RECEIPT_TEMPLATES = Object.freeze({
  COMPACT: 'compact',
  STANDARD: 'standard',
  LARGE_NUMBER: 'large_number'
});

export function normalizePrintMode(raw, legacyUseLocalPrinter = false) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (
    value === PRINT_MODES.ELECTRON_LOCAL ||
    value === PRINT_MODES.BROWSER_BRIDGE ||
    value === PRINT_MODES.SERVER_PRINTER
  ) {
    return value;
  }
  if (legacyUseLocalPrinter === true || legacyUseLocalPrinter === 'true') {
    return PRINT_MODES.ELECTRON_LOCAL;
  }
  return PRINT_MODES.SERVER_PRINTER;
}

export function normalizeReceiptTemplate(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === RECEIPT_TEMPLATES.COMPACT || value === RECEIPT_TEMPLATES.LARGE_NUMBER) {
    return value;
  }
  return RECEIPT_TEMPLATES.STANDARD;
}

export function normalizePaperWidth(raw) {
  return raw === '58mm' ? '58mm' : '80mm';
}

export function resolveDispenserPrintSettings(settings = {}, options = {}) {
  const s = settings && typeof settings === 'object' ? settings : {};
  let printMode = normalizePrintMode(s.printMode, s.useLocalPrinter);
  // Opt-in: Electron dispenser workstations print locally when no explicit printMode is set.
  // Main Server admin screens must pass preferElectronLocal:false (default) so server_printer remains valid.
  if (
    options.preferElectronLocal === true
    && !s.printMode
    && s.useLocalPrinter !== true
    && s.useLocalPrinter !== false
    && printMode === PRINT_MODES.SERVER_PRINTER
  ) {
    printMode = PRINT_MODES.ELECTRON_LOCAL;
  }
  return {
    printMode,
    useLocalPrinter: printMode === PRINT_MODES.ELECTRON_LOCAL,
    printerName: typeof s.printerName === 'string' ? s.printerName.trim() : '',
    paperWidth: normalizePaperWidth(s.paperWidth),
    receiptTemplate: normalizeReceiptTemplate(s.receiptTemplate || s.ticketLayout),
    printEnabled: s.printEnabled !== false,
    autoPrint: s.autoPrint !== false,
    printerConfirmed: Boolean(s.printerConfirmed)
  };
}

export function makePrintRequestId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `print-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
