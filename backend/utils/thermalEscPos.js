'use strict';

/**
 * Raw ESC/POS printing for thermal receipt printers.
 *
 * Why: printing a ticket as a PDF/Chromium page lets the Windows printer driver pick the paper
 * length. Thermal drivers such as the Xprinter XP-80 offer "80(72)mm x 3276mm" roll forms, so the
 * printer fed metres of blank paper (the small ticket lands somewhere on a 3.2 m page, or nowhere).
 *
 * Here the rendered ticket is turned into a 1-bit raster image and sent as ESC/POS commands
 * (GS v 0 raster + feed + cut) with the spooler datatype RAW, which bypasses the driver's page
 * setup completely: the printer prints exactly the ticket's height, then cuts. Nothing in this
 * file depends on the driver's paper size.
 */

const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

// Printable width in dots at 203 dpi: 80 mm rolls print 72 mm (576 dots), 58 mm rolls 48 mm (384).
const PRINT_DOTS = { '80mm': 576, '58mm': 384 };
// A ticket can never be taller than this (about 375 mm at 203 dpi): no endless paper feed.
const MAX_RECEIPT_DOTS = 3000;
const BAND_ROWS = 128;

const THERMAL_KEYWORDS = [
  'THERMAL', 'RECEIPT', 'POS', 'TICKET', '80MM', '58MM', 'TM-', 'TSP', 'STAR ', 'BIXOLON', 'SRP-',
  'CITIZEN', 'CTS', 'RONGTA', 'RP-', 'XPRINTER', 'XP-', 'ESC/POS', 'GPRINTER', 'GP-', 'SEWOO',
  'HPRT', 'POSIFLEX', 'SNBC', 'WINPOS', 'CUSTOM VKP', 'EPSON TM'
];

function isThermalReceiptPrinter(printer) {
  if (!printer) return false;
  const text = [printer.name, printer.driverName, printer.description, printer.displayName]
    .filter(Boolean).join(' ').toUpperCase();
  if (/ZEBRA|ZDESIGNER/.test(text)) return false; // label printers speak ZPL, not ESC/POS
  return THERMAL_KEYWORDS.some((kw) => text.includes(kw));
}

/**
 * QMS_RECEIPT_PRINT_MODE: "escpos" forces raw ESC/POS, "driver" forces the old PDF/driver path,
 * anything else (default "auto") uses ESC/POS for printers recognised as thermal receipt printers.
 */
function shouldUseEscPos(printer, env = process.env) {
  if (process.platform !== 'win32' && !env.QMS_ESCPOS_ALLOW_NON_WINDOWS) return false;
  const mode = String(env.QMS_RECEIPT_PRINT_MODE || 'auto').trim().toLowerCase();
  if (mode === 'driver' || mode === 'pdf') return false;
  if (mode === 'escpos' || mode === 'raw') return true;
  return isThermalReceiptPrinter(printer);
}

// ---------------------------------------------------------------- PNG decoding (no dependencies)

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decodes 8-bit, non-interlaced PNG (greyscale, RGB, RGBA, grey+alpha) to RGBA. */
function decodePng(buffer) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!Buffer.isBuffer(buffer) || buffer.length < 33 || !buffer.subarray(0, 8).equals(sig)) {
    throw new Error('Not a PNG image');
  }
  let pos = 8;
  let width = 0; let height = 0; let bitDepth = 0; let colorType = 0; let interlace = 0;
  const idat = [];
  while (pos + 8 <= buffer.length) {
    const len = buffer.readUInt32BE(pos);
    const type = buffer.toString('ascii', pos + 4, pos + 8);
    const data = buffer.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error(`Unsupported PNG (bitDepth=${bitDepth}, interlace=${interlace})`);
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`Unsupported PNG colour type ${colorType}`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? line[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      if (filter === 1) line[x] = (line[x] + a) & 255;
      else if (filter === 2) line[x] = (line[x] + b) & 255;
      else if (filter === 3) line[x] = (line[x] + ((a + b) >> 1)) & 255;
      else if (filter === 4) line[x] = (line[x] + paeth(a, b, c)) & 255;
    }
    for (let x = 0; x < width; x++) {
      const s = x * channels;
      const d = (y * width + x) * 4;
      if (channels === 1 || channels === 2) {
        out[d] = out[d + 1] = out[d + 2] = line[s];
        out[d + 3] = channels === 2 ? line[s + 1] : 255;
      } else {
        out[d] = line[s]; out[d + 1] = line[s + 1]; out[d + 2] = line[s + 2];
        out[d + 3] = channels === 4 ? line[s + 3] : 255;
      }
    }
    prev = line;
  }
  return { width, height, data: out, channelOrder: 'rgba' };
}

// ---------------------------------------------------------------- raster conversion

/**
 * Scales an RGBA/BGRA image to `targetDots` wide, composites it on white, dithers it to 1 bit
 * (Floyd-Steinberg) and trims blank paper above and below the ticket.
 */
function rasterizeToMono(image, targetDots = PRINT_DOTS['80mm'], options = {}) {
  const { width: sw, height: sh, data } = image;
  if (!sw || !sh || !data || data.length < sw * sh * 4) throw new Error('Invalid receipt image');
  const bgra = image.channelOrder === 'bgra';
  const scale = targetDots / sw;
  const dw = targetDots;
  const dh = Math.max(1, Math.round(sh * scale));

  // Luminance on white, box-filtered down/up to the printer's dot grid.
  const lum = new Float32Array(sw * sh);
  for (let i = 0, p = 0; i < sw * sh; i++, p += 4) {
    const r = data[p + (bgra ? 2 : 0)];
    const g = data[p + 1];
    const b = data[p + (bgra ? 0 : 2)];
    const a = data[p + 3] / 255;
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    lum[i] = l * a + 255 * (1 - a);
  }
  const grey = new Float32Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const y0 = y / scale; const y1 = Math.min(sh, (y + 1) / scale);
    for (let x = 0; x < dw; x++) {
      const x0 = x / scale; const x1 = Math.min(sw, (x + 1) / scale);
      let sum = 0; let wsum = 0;
      for (let yy = Math.floor(y0); yy < Math.ceil(y1); yy++) {
        const wy = Math.min(yy + 1, y1) - Math.max(yy, y0);
        if (wy <= 0) continue;
        for (let xx = Math.floor(x0); xx < Math.ceil(x1); xx++) {
          const wx = Math.min(xx + 1, x1) - Math.max(xx, x0);
          if (wx <= 0) continue;
          sum += lum[yy * sw + xx] * wx * wy;
          wsum += wx * wy;
        }
      }
      grey[y * dw + x] = wsum > 0 ? sum / wsum : 255;
    }
  }

  // Floyd-Steinberg to 1 bit (1 = black dot).
  const black = new Uint8Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      const i = y * dw + x;
      const old = grey[i];
      const v = old < 128 ? 0 : 255;
      black[i] = v === 0 ? 1 : 0;
      const err = old - v;
      if (x + 1 < dw) grey[i + 1] += err * 7 / 16;
      if (y + 1 < dh) {
        if (x > 0) grey[i + dw - 1] += err * 3 / 16;
        grey[i + dw] += err * 5 / 16;
        if (x + 1 < dw) grey[i + dw + 1] += err / 16;
      }
    }
  }

  // Trim blank rows: no paper is fed for empty space above or below the ticket.
  const rowHasInk = (y) => { for (let x = 0; x < dw; x++) if (black[y * dw + x]) return true; return false; };
  let top = 0; while (top < dh && !rowHasInk(top)) top++;
  if (top >= dh) {
    const e = new Error('The rendered ticket is blank; nothing was sent to the printer.');
    e.code = 'BLANK_RECEIPT_RENDER';
    throw e;
  }
  let bottom = dh - 1; while (bottom > top && !rowHasInk(bottom)) bottom--;
  const topMargin = Math.min(top, options.topMarginDots ?? 8);
  const startRow = top - topMargin;
  const maxDots = options.maxDots || MAX_RECEIPT_DOTS;
  const rows = Math.min(bottom - startRow + 1, maxDots);

  const bytesPerRow = Math.ceil(dw / 8);
  const bits = Buffer.alloc(bytesPerRow * rows);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < dw; x++) {
      if (black[(startRow + y) * dw + x]) bits[y * bytesPerRow + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return { widthDots: dw, heightDots: rows, bytesPerRow, bits, truncated: bottom - startRow + 1 > maxDots };
}

// ---------------------------------------------------------------- ESC/POS job

/** ESC @, then per copy: GS v 0 raster bands, feed 4 lines, GS V 66 0 (feed to cutter + partial cut). */
function buildEscPosJob(mono, { copies = 1, cut = true, feedLines = 4 } = {}) {
  const parts = [Buffer.from([0x1b, 0x40])];
  const n = Math.max(1, Math.min(5, Number(copies) || 1));
  for (let c = 0; c < n; c++) {
    for (let y = 0; y < mono.heightDots; y += BAND_ROWS) {
      const rows = Math.min(BAND_ROWS, mono.heightDots - y);
      parts.push(Buffer.from([
        0x1d, 0x76, 0x30, 0x00,
        mono.bytesPerRow & 0xff, (mono.bytesPerRow >> 8) & 0xff,
        rows & 0xff, (rows >> 8) & 0xff
      ]));
      parts.push(mono.bits.subarray(y * mono.bytesPerRow, (y + rows) * mono.bytesPerRow));
    }
    parts.push(Buffer.from([0x1b, 0x64, Math.max(0, Math.min(10, feedLines))]));
    if (cut) parts.push(Buffer.from([0x1d, 0x56, 0x42, 0x00]));
  }
  return Buffer.concat(parts);
}

/** Decodes the raster bands of a job built above back into rows of bits (for tests). */
function decodeEscPosRaster(job) {
  const images = [];
  let current = null;
  for (let i = 0; i < job.length;) {
    if (job[i] === 0x1d && job[i + 1] === 0x76 && job[i + 2] === 0x30) {
      const bpr = job[i + 4] | (job[i + 5] << 8);
      const rows = job[i + 6] | (job[i + 7] << 8);
      if (!current) current = { bytesPerRow: bpr, rows: 0, chunks: [] };
      current.chunks.push(job.subarray(i + 8, i + 8 + bpr * rows));
      current.rows += rows;
      i += 8 + bpr * rows;
    } else if (job[i] === 0x1d && job[i + 1] === 0x56) {
      if (current) images.push({ bytesPerRow: current.bytesPerRow, rows: current.rows, bits: Buffer.concat(current.chunks) });
      current = null;
      i += 4;
    } else {
      i += 1;
    }
  }
  if (current) images.push({ bytesPerRow: current.bytesPerRow, rows: current.rows, bits: Buffer.concat(current.chunks) });
  return images;
}

// ---------------------------------------------------------------- Windows spooler (RAW)

const RAW_PRINT_PS = String.raw`
$ErrorActionPreference = 'Stop'
$src = @"
using System;
using System.Runtime.InteropServices;
public static class QmsRawPrinter {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public class DOCINFO { public string pDocName; public string pOutputFile; public string pDataType; }
  [DllImport("winspool.drv", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool OpenPrinter(string name, out IntPtr h, IntPtr pd);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool ClosePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern int StartDocPrinter(IntPtr h, int level, [In] DOCINFO di);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool EndDocPrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool StartPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool EndPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError = true)] static extern bool WritePrinter(IntPtr h, byte[] b, int n, out int w);
  public static int Send(string printer, string docName, byte[] bytes) {
    IntPtr h;
    if (!OpenPrinter(printer, out h, IntPtr.Zero)) throw new Exception("OpenPrinter failed: " + Marshal.GetLastWin32Error());
    try {
      int job = StartDocPrinter(h, 1, new DOCINFO { pDocName = docName, pDataType = "RAW" });
      if (job == 0) throw new Exception("StartDocPrinter(RAW) failed: " + Marshal.GetLastWin32Error());
      try {
        if (!StartPagePrinter(h)) throw new Exception("StartPagePrinter failed: " + Marshal.GetLastWin32Error());
        int written;
        bool ok = WritePrinter(h, bytes, bytes.Length, out written);
        EndPagePrinter(h);
        if (!ok || written != bytes.Length) throw new Exception("WritePrinter wrote " + written + " of " + bytes.Length + " bytes: " + Marshal.GetLastWin32Error());
      } finally { EndDocPrinter(h); }
      return job;
    } finally { ClosePrinter(h); }
  }
}
"@
if (-not ('QmsRawPrinter' -as [type])) { Add-Type -TypeDefinition $src }
$bytes = [System.IO.File]::ReadAllBytes($env:QMS_RAW_FILE)
$job = [QmsRawPrinter]::Send($env:QMS_RAW_PRINTER, $env:QMS_RAW_DOCNAME, $bytes)
Write-Output "QMS_RAW_JOB=$job"
`;

function submitRawToWindowsPrinter(printerName, bytes, { docName = 'HitzQMS Ticket', timeoutMs = 15000, spawnImpl = spawn } = {}) {
  return new Promise((resolve, reject) => {
    if (!printerName || typeof printerName !== 'string') {
      reject(new Error('A printer name is required for raw ESC/POS printing.'));
      return;
    }
    const tmp = path.join(os.tmpdir(), `qms-escpos-${process.pid}-${crypto.randomBytes(6).toString('hex')}.bin`);
    fs.writeFileSync(tmp, bytes);
    const cleanup = () => { try { fs.unlinkSync(tmp); } catch (_) { } };
    const encoded = Buffer.from(RAW_PRINT_PS, 'utf16le').toString('base64');
    const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const proc = spawnImpl(psExe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      windowsHide: true,
      env: { ...process.env, QMS_RAW_FILE: tmp, QMS_RAW_PRINTER: printerName, QMS_RAW_DOCNAME: String(docName).slice(0, 120) }
    });
    let out = ''; let err = '';
    const timer = setTimeout(() => {
      try { proc.kill(); } catch (_) { }
      cleanup();
      const e = new Error(`Raw ESC/POS submission to "${printerName}" timed out after ${timeoutMs}ms`);
      e.code = 'PRINT_TIMEOUT';
      reject(e);
    }, timeoutMs);
    proc.stdout && proc.stdout.on('data', (d) => { out += d; });
    proc.stderr && proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', (e) => { clearTimeout(timer); cleanup(); reject(e); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      cleanup();
      const m = /QMS_RAW_JOB=(\d+)/.exec(out);
      if (code === 0 && m) {
        resolve({ jobId: Number(m[1]), bytes: bytes.length });
      } else {
        const e = new Error(`Raw ESC/POS submission to "${printerName}" failed: ${(err || out).trim().split(/\r?\n/).slice(0, 3).join(' ') || `exit ${code}`}`);
        e.code = 'SPOOLER_SUBMIT_FAILED';
        reject(e);
      }
    });
  });
}

module.exports = {
  PRINT_DOTS,
  MAX_RECEIPT_DOTS,
  isThermalReceiptPrinter,
  shouldUseEscPos,
  decodePng,
  rasterizeToMono,
  buildEscPosJob,
  decodeEscPosRaster,
  submitRawToWindowsPrinter
};
