'use strict';

/**
 * Thermal receipt printing through raw ESC/POS.
 *
 * Regression: tickets were sent to the Xprinter XP-80 as PDF/Chromium pages. Its driver offers
 * "80(72)mm x 3276mm" roll forms, so the printer fed metres of blank paper. Thermal printers now
 * get the ticket as an ESC/POS raster image followed by a cut, independent of driver paper size.
 *
 * Never prints: the spooler submission is replaced by a capture in every test that renders a
 * ticket, and the one real winspool call targets a printer name that does not exist.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { EventEmitter } = require('events');

const esc = require('../backend/utils/thermalEscPos');

let passed = 0;
const pending = [];
function test(name, fn) {
  pending.push(Promise.resolve().then(fn).then(() => {
    passed++;
    console.log(`  ✓ ${name}`);
  }, (err) => {
    process.exitCode = 1;
    console.error(`  ✗ ${name}\n    ${err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n    ') : err}`);
  }));
  return pending[pending.length - 1];
}

const OUT_DIR = process.env.QMS_ESCPOS_TEST_OUT || path.join(os.tmpdir(), 'qms-escpos-test');
fs.mkdirSync(OUT_DIR, { recursive: true });

function crc32(buf) {
  let c; const table = [];
  for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  let crc = 0xffffffff;
  for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** Writes greyscale PNGs (used to make test images and to look at what the printer would print). */
function encodeGreyPng(width, height, pixel) {
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw[y * (width + 1) + 1 + x] = pixel(x, y);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))
  ]);
}
function rasterToPng(img) {
  const width = img.bytesPerRow * 8;
  return encodeGreyPng(width, img.rows, (x, y) => (img.bits[y * img.bytesPerRow + (x >> 3)] & (0x80 >> (x & 7)) ? 0 : 255));
}
function inkRatio(img) {
  let ink = 0;
  for (const b of img.bits) for (let i = 0; i < 8; i++) if (b & (1 << i)) ink++;
  return ink / (img.bits.length * 8);
}

console.log('Thermal ESC/POS printing tests');

test('Xprinter XP-80 and other receipt printers are recognised; PDF, office and label printers are not', () => {
  assert.strictEqual(esc.isThermalReceiptPrinter({ name: 'Xprinter XP-80', driverName: 'Xprinter XP-80' }), true);
  assert.strictEqual(esc.isThermalReceiptPrinter({ name: 'Counter 1', driverName: 'EPSON TM-T82III Receipt' }), true);
  assert.strictEqual(esc.isThermalReceiptPrinter({ name: 'POS-80C' }), true);
  assert.strictEqual(esc.isThermalReceiptPrinter({ name: 'Microsoft Print to PDF', driverName: 'Microsoft Print To PDF' }), false);
  assert.strictEqual(esc.isThermalReceiptPrinter({ name: 'HP LaserJet M404', driverName: 'HP Universal Printing PCL 6' }), false);
  assert.strictEqual(esc.isThermalReceiptPrinter({ name: 'ZDesigner ZD220-203dpi ZPL' }), false);
});

test('QMS_RECEIPT_PRINT_MODE can force either path', () => {
  const env = { QMS_ESCPOS_ALLOW_NON_WINDOWS: '1' };
  const xp = { name: 'Xprinter XP-80' };
  const office = { name: 'HP LaserJet' };
  assert.strictEqual(esc.shouldUseEscPos(xp, env), true);
  assert.strictEqual(esc.shouldUseEscPos(office, env), false);
  assert.strictEqual(esc.shouldUseEscPos(xp, { ...env, QMS_RECEIPT_PRINT_MODE: 'driver' }), false);
  assert.strictEqual(esc.shouldUseEscPos(office, { ...env, QMS_RECEIPT_PRINT_MODE: 'escpos' }), true);
});

test('PNG decoding handles the filters Chromium uses', () => {
  const png = encodeGreyPng(37, 23, (x, y) => (x * 7 + y * 3) & 255);
  const img = esc.decodePng(png);
  assert.strictEqual(img.width, 37);
  assert.strictEqual(img.height, 23);
  assert.strictEqual(img.data[(5 * 37 + 9) * 4], (9 * 7 + 5 * 3) & 255);
  assert.strictEqual(img.data[(5 * 37 + 9) * 4 + 3], 255);
});

test('A blank render is refused: no blank paper is ever fed', () => {
  const white = { width: 302, height: 400, data: Buffer.alloc(302 * 400 * 4, 255), channelOrder: 'rgba' };
  assert.throws(() => esc.rasterizeToMono(white, 576), (e) => e.code === 'BLANK_RECEIPT_RENDER');
});

test('Blank space above and below the ticket is trimmed and the height is capped', () => {
  const w = 302; const h = 9000;
  const data = Buffer.alloc(w * h * 4, 255);
  const paint = (y0, y1) => { for (let y = y0; y < y1; y++) for (let x = 20; x < 280; x++) data.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 3); };
  paint(300, 340);
  const small = esc.rasterizeToMono({ width: w, height: 1000, data: data.subarray(0, w * 1000 * 4), channelOrder: 'rgba' }, 576);
  // 40 px of ink at 576/302 scale is ~76 dots, plus the 8-dot top margin; the blank 300 px above
  // and 660 px below are not printed.
  assert.ok(small.heightDots >= 76 && small.heightDots <= 90, `height ${small.heightDots}`);
  assert.strictEqual(small.bytesPerRow, 72);
  paint(340, 8990);
  const tall = esc.rasterizeToMono({ width: w, height: h, data, channelOrder: 'rgba' }, 576);
  assert.strictEqual(tall.heightDots, esc.MAX_RECEIPT_DOTS);
  assert.strictEqual(tall.truncated, true);
});

test('The ESC/POS job is init + raster + feed + cut per copy, with no form feed', () => {
  const mono = { widthDots: 576, heightDots: 300, bytesPerRow: 72, bits: Buffer.alloc(72 * 300, 0x55) };
  const job = esc.buildEscPosJob(mono, { copies: 2 });
  assert.deepStrictEqual([...job.subarray(0, 2)], [0x1b, 0x40]);
  assert.deepStrictEqual([...job.subarray(job.length - 4)], [0x1d, 0x56, 0x42, 0x00]);
  const images = esc.decodeEscPosRaster(job);
  assert.strictEqual(images.length, 2);
  for (const img of images) {
    assert.strictEqual(img.rows, 300);
    assert.ok(img.bits.equals(mono.bits));
  }
  // Raster bands are at most 128 rows: 300 rows -> 3 bands per copy.
  let bands = 0;
  for (let i = 0; i + 2 < job.length; i++) if (job[i] === 0x1d && job[i + 1] === 0x76 && job[i + 2] === 0x30) { bands++; i += 8 + 72 * (job[i + 6] | (job[i + 7] << 8)) - 1; }
  assert.strictEqual(bands, 6);
});

test('Spooler submission uses the RAW datatype, passes the bytes through a temp file and removes it', async () => {
  let seen = null;
  const fakeSpawn = (exe, args, opts) => {
    const script = Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
    seen = { exe, script, env: opts.env, bytes: fs.readFileSync(opts.env.QMS_RAW_FILE) };
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter(); proc.stderr = new EventEmitter(); proc.kill = () => {};
    setImmediate(() => { proc.stdout.emit('data', 'QMS_RAW_JOB=42\r\n'); proc.emit('close', 0); });
    return proc;
  };
  const bytes = Buffer.from([0x1b, 0x40, 1, 2, 3]);
  const res = await esc.submitRawToWindowsPrinter('Xprinter XP-80', bytes, { docName: 'T-001', spawnImpl: fakeSpawn });
  assert.strictEqual(res.jobId, 42);
  assert.ok(/powershell\.exe$/i.test(seen.exe));
  assert.ok(seen.script.includes('pDataType = "RAW"'));
  assert.strictEqual(seen.env.QMS_RAW_PRINTER, 'Xprinter XP-80');
  assert.ok(seen.bytes.equals(bytes));
  assert.strictEqual(fs.existsSync(seen.env.QMS_RAW_FILE), false, 'temp file must be removed');
});

if (process.platform === 'win32') {
  test('A real winspool call to a printer that does not exist fails cleanly (nothing is printed)', async () => {
    await assert.rejects(
      esc.submitRawToWindowsPrinter('QMS Test Printer That Does Not Exist 7f3a', Buffer.from([0x1b, 0x40]), { timeoutMs: 60000 }),
      (e) => e.code === 'SPOOLER_SUBMIT_FAILED' && /OpenPrinter failed/.test(e.message)
    );
  });
}

test('A real ticket rendered by the server print path becomes a 72 mm ESC/POS image with a cut per copy', async () => {
  let puppeteer;
  try { puppeteer = require('../backend/node_modules/puppeteer'); } catch (_) { puppeteer = null; }
  if (!puppeteer) { console.log('    (puppeteer not installed; skipped)'); return; }
  const { PrintingSystem } = require('../backend/services/printingService');
  const svc = new PrintingSystem({ puppeteer });
  const captured = [];
  const realSubmit = esc.submitRawToWindowsPrinter;
  esc.submitRawToWindowsPrinter = async (name, bytes, opts) => { captured.push({ name, bytes, opts }); return { jobId: 1, bytes: bytes.length }; };
  svc.submitViaSumatra = async () => { throw new Error('Sumatra must not be used for a thermal printer'); };
  svc.querySpoolerJobsAsync = async () => ({ verified: false, correlated: false, reason: 'test' });
  const prevMode = process.env.QMS_RECEIPT_PRINT_MODE;
  delete process.env.QMS_RECEIPT_PRINT_MODE;
  try {
    for (const paperWidth of ['80mm', '58mm']) {
      const result = await svc.executePrintJob({
        ticketNumber: 'D005',
        departmentName: 'Outpatient Department',
        departmentCode: 'D',
        date: '18/12/2026',
        time: '10:42 PM',
        hospitalName: 'HitzQMS Test Hospital',
        city: 'Lahore',
        waitingCount: 4,
        targetPrinter: { name: 'Xprinter XP-80 (QMS test, not a real queue)', driverName: 'Xprinter XP-80' },
        paperWidth,
        receiptTemplate: 'standard',
        isTestPrint: false,
        printRequestId: `test-${paperWidth}`
      });
      assert.strictEqual(result.success, true, JSON.stringify(result));
      assert.strictEqual(result.method, 'ESC/POS-RAW');
      const job = captured[captured.length - 1].bytes;
      const images = esc.decodeEscPosRaster(job);
      assert.strictEqual(images.length, 2, 'two copies, each followed by a cut');
      const img = images[0];
      assert.strictEqual(img.bytesPerRow, paperWidth === '58mm' ? 48 : 72);
      const heightMm = img.rows / 8; // 203 dpi = 8 dots per mm
      assert.ok(heightMm > 25 && heightMm < 250, `ticket height ${heightMm} mm`);
      const ink = inkRatio(img);
      assert.ok(ink > 0.01 && ink < 0.6, `ink coverage ${(ink * 100).toFixed(1)}%`);
      let cuts = 0; for (let i = 0; i + 1 < job.length; i++) if (job[i] === 0x1d && job[i + 1] === 0x56) cuts++;
      assert.ok(cuts >= 2);
      const file = path.join(OUT_DIR, `ticket-${paperWidth}.png`);
      fs.writeFileSync(file, rasterToPng(img));
      console.log(`    ${paperWidth}: ${img.rows} dots = ${heightMm.toFixed(0)} mm, ink ${(ink * 100).toFixed(1)}%, ${job.length} bytes -> ${file}`);
    }
  } finally {
    esc.submitRawToWindowsPrinter = realSubmit;
    if (prevMode !== undefined) process.env.QMS_RECEIPT_PRINT_MODE = prevMode;
    try { const b = svc.browser || svc._browser; if (b && b.close) await b.close(); } catch (_) {}
    if (typeof svc.shutdown === 'function') { try { await svc.shutdown(); } catch (_) {} }
  }
});

test('The kiosk app routes thermal printers to ESC/POS through an offscreen capture', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.ok(main.includes("require('./backend/utils/thermalEscPos')"));
  assert.ok(/offscreen:\s*true/.test(main), 'receipt capture must use offscreen rendering (hidden windows cannot be captured)');
  assert.ok(main.includes('thermalEscPos.shouldUseEscPos('));
  assert.ok(main.includes('thermalEscPos.submitRawToWindowsPrinter('));
});

Promise.all(pending).then(() => {
  console.log(`\nThermal ESC/POS printing tests: ${passed} passed, ${process.exitCode ? 'FAILURES DETECTED' : '0 failed'}`);
  setTimeout(() => process.exit(process.exitCode || 0), 200);
});
