/**
 * One-shot live thermal test print (server_printer path).
 * Does not advance production ticket sequences.
 */
const { execSync } = require('child_process');
const { PrintingSystem } = require('../backend/services/printingService');
const dal = require('../backend/config/dal');
const db = require('../backend/config/database');

async function main() {
  await db.connect();
  const settings = await dal.getSystemSettings();
  const ps = new PrintingSystem();
  const result = await ps.printTicketDirectly({
    ticketId: `hw-test-${Date.now()}`,
    printRequestId: `hw-print-${Date.now()}`,
    ticketNumber: 'HW01',
    departmentName: 'Hardware Verify',
    departmentCode: 'H',
    hospitalName: settings.hospitalName || settings.hospital_name || 'Nadra',
    hospitalLogo: settings.hospitalLogo || settings.hospital_logo || undefined,
    city: settings.city || '',
    address: settings.address || '',
    date: new Date().toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' }),
    time: new Date().toLocaleTimeString('en-PK', { hour: '2-digit', minute: '2-digit', hour12: true }),
    printerName: 'Xprinter XP-80',
    paperWidth: '80mm',
    receiptTemplate: 'standard',
    isTestPrint: true
  });

  console.log(JSON.stringify({
    success: result.success,
    submitted: result.submitted,
    isUncertain: result.isUncertain,
    code: result.code,
    printerName: result.printerName,
    method: result.method,
    uniqueDocId: result.uniqueDocId,
    spoolerAcceptedClaim: result.spoolerAcceptedClaim,
    statusNote: result.statusNote,
    error: result.error,
    timings: result.timings
  }, null, 2));

  try {
    const p = execSync(
      "powershell -NoProfile -Command \"Get-Printer -Name 'Xprinter XP-80' | Select-Object Name,PrinterStatus,JobCount | ConvertTo-Json -Compress\"",
      { encoding: 'utf8' }
    ).trim();
    console.log('Printer after:', p);
  } catch (e) {
    console.warn('Printer status query failed:', e.message);
  }

  process.exit(result.success && result.submitted ? 0 : 2);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
