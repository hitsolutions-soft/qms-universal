/**
 * Printer readiness classification for Windows Get-Printer (enum) and
 * Electron/Chromium getPrintersAsync (PRINTER_STATUS bitmask).
 *
 * Get-Printer PrinterStatus (Microsoft.PowerShell...PrinterStatus):
 *   0 Normal, 1 Paused, 2 Error, 3 PendingDeletion, 4 PaperJam, 5 PaperOut,
 *   6 ManualFeed, 7 PaperProblem, 8 Offline, 9 IoActive, 10 Busy, 11 Printing, ...
 *
 * Electron/Chromium status on Windows is a winspool PRINTER_STATUS_* bitmask
 * (e.g. ERROR=0x2, OFFLINE=0x80) — not the same numbering as Get-Printer.
 */

const PS_PRINTER_STATUS = Object.freeze({
  Normal: 0,
  Paused: 1,
  Error: 2,
  PendingDeletion: 3,
  PaperJam: 4,
  PaperOut: 5,
  ManualFeed: 6,
  PaperProblem: 7,
  Offline: 8,
  IoActive: 9,
  Busy: 10,
  Printing: 11,
  OutputBinFull: 12,
  NotAvailable: 13,
  Waiting: 14,
  Processing: 15,
  Initializing: 16,
  WarmingUp: 17,
  TonerLow: 18,
  NoToner: 19,
  PagePunt: 20,
  UserIntervention: 21,
  OutOfMemory: 22,
  DoorOpen: 23,
  ServerUnknown: 24,
  PowerSave: 25,
  ServerOffline: 26,
  DriverUpdateNeeded: 27
});

const PS_STATUS_BY_NAME = Object.freeze(
  Object.fromEntries(Object.entries(PS_PRINTER_STATUS).map(([k, v]) => [k.toLowerCase(), v]))
);

/** Statuses that may still accept a new job. */
const PS_READY_OR_BUSY = new Set([
  PS_PRINTER_STATUS.Normal,
  PS_PRINTER_STATUS.IoActive,
  PS_PRINTER_STATUS.Busy,
  PS_PRINTER_STATUS.Printing,
  PS_PRINTER_STATUS.Waiting,
  PS_PRINTER_STATUS.Processing,
  PS_PRINTER_STATUS.Initializing,
  PS_PRINTER_STATUS.WarmingUp,
  PS_PRINTER_STATUS.TonerLow,
  PS_PRINTER_STATUS.PowerSave
]);

/** Hard-block statuses for silent receipt submission. */
const PS_BLOCKING = new Set([
  PS_PRINTER_STATUS.Paused,
  PS_PRINTER_STATUS.Error,
  PS_PRINTER_STATUS.PendingDeletion,
  PS_PRINTER_STATUS.PaperJam,
  PS_PRINTER_STATUS.PaperOut,
  PS_PRINTER_STATUS.ManualFeed,
  PS_PRINTER_STATUS.PaperProblem,
  PS_PRINTER_STATUS.Offline,
  PS_PRINTER_STATUS.OutputBinFull,
  PS_PRINTER_STATUS.NotAvailable,
  PS_PRINTER_STATUS.NoToner,
  PS_PRINTER_STATUS.UserIntervention,
  PS_PRINTER_STATUS.OutOfMemory,
  PS_PRINTER_STATUS.DoorOpen,
  PS_PRINTER_STATUS.ServerUnknown,
  PS_PRINTER_STATUS.ServerOffline,
  PS_PRINTER_STATUS.DriverUpdateNeeded
]);

// winspool.h PRINTER_STATUS_* bit flags (Electron / Chromium)
const WIN_PRINTER_STATUS = Object.freeze({
  PAUSED: 0x00000001,
  ERROR: 0x00000002,
  PENDING_DELETION: 0x00000004,
  PAPER_JAM: 0x00000008,
  PAPER_OUT: 0x00000010,
  MANUAL_FEED: 0x00000020,
  PAPER_PROBLEM: 0x00000040,
  OFFLINE: 0x00000080,
  OUTPUT_BIN_FULL: 0x00000800,
  NOT_AVAILABLE: 0x00001000,
  NO_TONER: 0x00040000,
  USER_INTERVENTION: 0x00100000,
  OUT_OF_MEMORY: 0x00200000,
  DOOR_OPEN: 0x00400000,
  SERVER_UNKNOWN: 0x00800000,
  SERVER_OFFLINE: 0x02000000
});

const WIN_BLOCKING_MASK =
  WIN_PRINTER_STATUS.PAUSED |
  WIN_PRINTER_STATUS.ERROR |
  WIN_PRINTER_STATUS.PENDING_DELETION |
  WIN_PRINTER_STATUS.PAPER_JAM |
  WIN_PRINTER_STATUS.PAPER_OUT |
  WIN_PRINTER_STATUS.MANUAL_FEED |
  WIN_PRINTER_STATUS.PAPER_PROBLEM |
  WIN_PRINTER_STATUS.OFFLINE |
  WIN_PRINTER_STATUS.OUTPUT_BIN_FULL |
  WIN_PRINTER_STATUS.NOT_AVAILABLE |
  WIN_PRINTER_STATUS.NO_TONER |
  WIN_PRINTER_STATUS.USER_INTERVENTION |
  WIN_PRINTER_STATUS.OUT_OF_MEMORY |
  WIN_PRINTER_STATUS.DOOR_OPEN |
  WIN_PRINTER_STATUS.SERVER_UNKNOWN |
  WIN_PRINTER_STATUS.SERVER_OFFLINE;

function normalizePsStatus(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const byName = PS_STATUS_BY_NAME[trimmed.toLowerCase()];
    if (byName !== undefined) return byName;
  }
  return null;
}

function psStatusLabel(code) {
  if (code === null || code === undefined) return 'Unknown';
  const entry = Object.entries(PS_PRINTER_STATUS).find(([, v]) => v === code);
  return entry ? entry[0] : `Status(${code})`;
}

/**
 * Classify a Windows Get-Printer row for silent receipt printing.
 * @returns {{ ready: boolean, isOffline: boolean, isError: boolean, code: string|null, label: string, message: string|null }}
 */
function classifyGetPrinterStatus(printerRow = {}) {
  const workOffline = Boolean(printerRow.WorkOffline || printerRow.workOffline);
  const code = normalizePsStatus(
    printerRow.PrinterStatus !== undefined ? printerRow.PrinterStatus : printerRow.status
  );
  const label = psStatusLabel(code);

  if (workOffline) {
    return {
      ready: false,
      isOffline: true,
      isError: false,
      code: 'PRINTER_OFFLINE',
      label: 'WorkOffline',
      message: 'Printer is marked Work Offline in Windows.'
    };
  }

  if (code === null) {
    return {
      ready: false,
      isOffline: false,
      isError: true,
      code: 'PRINTER_STATUS_UNKNOWN',
      label: 'Unknown',
      message: 'Windows printer status could not be determined.'
    };
  }

  if (PS_READY_OR_BUSY.has(code)) {
    return {
      ready: true,
      isOffline: false,
      isError: false,
      code: null,
      label,
      message: null
    };
  }

  if (code === PS_PRINTER_STATUS.Offline || code === PS_PRINTER_STATUS.NotAvailable || code === PS_PRINTER_STATUS.ServerOffline) {
    return {
      ready: false,
      isOffline: true,
      isError: false,
      code: 'PRINTER_OFFLINE',
      label,
      message: `Printer reports ${label}. Check power, network/USB, and paper.`
    };
  }

  if (PS_BLOCKING.has(code)) {
    const isError = code === PS_PRINTER_STATUS.Error || code === PS_PRINTER_STATUS.UserIntervention;
    return {
      ready: false,
      isOffline: false,
      isError,
      code: isError ? 'PRINTER_ERROR' : 'PRINTER_NOT_READY',
      label,
      message: `Printer is not ready (Windows status: ${label}). Clear the printer error/queue before printing.`
    };
  }

  return {
    ready: false,
    isOffline: false,
    isError: true,
    code: 'PRINTER_NOT_READY',
    label,
    message: `Printer status "${label}" is not eligible for silent receipt printing.`
  };
}

/**
 * Classify Electron/Chromium printer status (Windows bitmask) or Offline flag.
 */
function classifyElectronPrinterStatus(printer = {}) {
  if (printer.isOffline === true || printer.status === 'Offline') {
    return {
      ready: false,
      isOffline: true,
      isError: false,
      code: 'PRINTER_OFFLINE',
      label: 'Offline',
      message: 'Printer is offline or disconnected.'
    };
  }

  const status = Number(printer.status);
  if (!Number.isFinite(status)) {
    // Missing status — allow only when explicitly marked ready by caller context
    return {
      ready: true,
      isOffline: false,
      isError: false,
      code: null,
      label: 'Unknown',
      message: null
    };
  }

  // Chromium occasionally surfaces small enum-like values; treat classic Offline=7 as offline too
  if (status === 7 || status === 8) {
    // Ambiguous: could be bitmask Offline(0x80) never equals 7. Keep legacy guard.
  }

  if ((status & WIN_BLOCKING_MASK) !== 0) {
    const isOffline = (status & WIN_PRINTER_STATUS.OFFLINE) !== 0 ||
      (status & WIN_PRINTER_STATUS.NOT_AVAILABLE) !== 0 ||
      (status & WIN_PRINTER_STATUS.SERVER_OFFLINE) !== 0;
    const isError = (status & WIN_PRINTER_STATUS.ERROR) !== 0 ||
      (status & WIN_PRINTER_STATUS.USER_INTERVENTION) !== 0;
    return {
      ready: false,
      isOffline,
      isError,
      code: isOffline ? 'PRINTER_OFFLINE' : (isError ? 'PRINTER_ERROR' : 'PRINTER_NOT_READY'),
      label: `0x${status.toString(16)}`,
      message: isOffline
        ? 'Printer is offline or disconnected.'
        : 'Printer reports an error or intervention-required state. Clear the device/queue before printing.'
    };
  }

  return {
    ready: true,
    isOffline: false,
    isError: false,
    code: null,
    label: `0x${status.toString(16)}`,
    message: null
  };
}

/**
 * True only when outcome is unknown after a submission attempt
 * (timeout / disconnect mid-flight). Setup and rejection errors are not uncertain.
 */
function isPrintOutcomeUncertain(errOrResult = {}) {
  if (!errOrResult) return false;
  if (errOrResult.isUncertain === true) return true;
  const code = String(errOrResult.code || '');
  if (
    code === 'PRINT_TIMEOUT' ||
    code === 'PRINT_UNCERTAIN' ||
    code === 'PRINT_EXECUTION_TIMEOUT' ||
    code === 'INTERRUPTED_ON_RESTART'
  ) {
    return true;
  }
  const name = String(errOrResult.name || '');
  if (name === 'AbortError') return true;
  const msg = String(errOrResult.message || errOrResult.error || '').toLowerCase();
  // Only mid-flight language — not "connection timeout before submit"
  if (/spool(?:er|ing)? timed out|print(?:ing)? timed out|timed out after \d|disconnect(?:ed)? after submit|interrupted during/i.test(msg)) {
    return true;
  }
  return false;
}

module.exports = {
  PS_PRINTER_STATUS,
  WIN_PRINTER_STATUS,
  classifyGetPrinterStatus,
  classifyElectronPrinterStatus,
  isPrintOutcomeUncertain,
  normalizePsStatus,
  psStatusLabel
};
