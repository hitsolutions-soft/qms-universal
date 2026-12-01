const { Client } = require('../backend/node_modules/pg');
const fs = require('fs');

async function run() {
  const creds = JSON.parse(fs.readFileSync('C:/ProgramData/HospitalQMS/credentials.json', 'utf8'));
  const c = new Client(creds);
  await c.connect();

  const disp02Res = await c.query("SELECT id, settings FROM dispensers WHERE dispenser_id = 'DISP-02'");
  if (disp02Res.rows.length > 0) {
    const s02 = disp02Res.rows[0].settings || {};
    s02.printMode = 'electron_local';
    s02.printerName = 'POS-80';
    s02.useLocalPrinter = true;
    s02.printEnabled = true;
    s02.autoPrint = true;
    s02.paperWidth = '80mm';
    s02.printerConfirmed = true;
    await c.query("UPDATE dispensers SET settings = $1, enabled = true, is_deleted = false, status = 'online' WHERE dispenser_id = 'DISP-02'", [s02]);
    console.log('Configured DISP-02 route to POS-80 (electron_local, useLocalPrinter: true)');
  }

  const disp04Res = await c.query("SELECT id, settings FROM dispensers WHERE dispenser_id = 'DISP-04'");
  if (disp04Res.rows.length > 0) {
    const s04 = disp04Res.rows[0].settings || {};
    s04.printMode = 'electron_local';
    s04.printerName = 'POS-80';
    s04.useLocalPrinter = true;
    s04.printEnabled = true;
    s04.autoPrint = true;
    s04.paperWidth = '80mm';
    s04.printerConfirmed = true;
    await c.query("UPDATE dispensers SET settings = $1, enabled = true, is_deleted = false, status = 'online' WHERE dispenser_id = 'DISP-04'", [s04]);
    console.log('Configured DISP-04 route to POS-80 (electron_local, useLocalPrinter: true)');
  }

  const res = await c.query("SELECT dispenser_id, name, settings FROM dispensers WHERE dispenser_id IN ('DISP-02', 'DISP-04')");
  console.log('Updated Dispensers:', res.rows);

  await c.end();
}

run().catch(console.error);
