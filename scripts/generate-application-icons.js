/**
 * Hospital QMS Application Icon Generator
 *
 * Generates genuine multi-resolution Windows .ico and PNG icons from the master asset:
 * - build/icon-master.png (original 1024x1024 master asset)
 * - build/icon.ico (Windows multi-res ICO: 16, 24, 32, 48, 64, 128, 256)
 * - build/icon.png (512x512 PNG)
 * - frontend/public/favicon.ico (Browser favicon ICO: 16, 24, 32, 48, 64)
 * - frontend/public/logo192.png (192x192 Web Manifest / Apple Touch icon)
 * - frontend/public/logo512.png (512x512 Web Manifest icon)
 * - frontend/build/ copies for static serving
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const USER_UPLOAD_SOURCE = 'C:\\Users\\bader\\.gemini\\antigravity-ide\\brain\\893da723-f049-4462-9d87-d9557ced8672\\.user_uploaded\\media_1790886801330.png';
const BUILD_DIR = path.join(PROJECT_ROOT, 'build');
const FRONTEND_PUBLIC_DIR = path.join(PROJECT_ROOT, 'frontend', 'public');
const FRONTEND_BUILD_DIR = path.join(PROJECT_ROOT, 'frontend', 'build');
const SCRATCH_ICONS_DIR = path.join(PROJECT_ROOT, 'scratch', 'generated_icon_sizes');

// 1. Determine master source
let masterSource = null;
if (fs.existsSync(USER_UPLOAD_SOURCE)) {
  masterSource = USER_UPLOAD_SOURCE;
} else if (fs.existsSync(path.join(BUILD_DIR, 'icon-master.png'))) {
  masterSource = path.join(BUILD_DIR, 'icon-master.png');
} else {
  throw new Error('Master icon source image not found!');
}

console.log(`[IconGen] Using master source: ${masterSource}`);

// Ensure directories exist
[BUILD_DIR, FRONTEND_PUBLIC_DIR, SCRATCH_ICONS_DIR].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// 2. Preserve original master asset in build/icon-master.png
const masterDest = path.join(BUILD_DIR, 'icon-master.png');
if (masterSource !== masterDest) {
  fs.copyFileSync(masterSource, masterDest);
  console.log(`[IconGen] Master asset preserved at: ${masterDest} (${fs.statSync(masterDest).size} bytes)`);
}

// 3. Resample PNGs for all resolutions via PowerShell System.Drawing (HighQualityBicubic)
const requiredSizes = [16, 24, 32, 48, 64, 128, 192, 256, 512];
console.log(`[IconGen] Generating high-quality PNGs for sizes: ${requiredSizes.join(', ')}...`);

const psScript = `
param([string]$SourceFile, [string]$OutDir)
Add-Type -AssemblyName System.Drawing
$source = [System.Drawing.Image]::FromFile($SourceFile)
$sizes = @(16, 24, 32, 48, 64, 128, 192, 256, 512)

foreach ($s in $sizes) {
    $bmp = New-Object System.Drawing.Bitmap($s, $s, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)
    
    $rect = New-Object System.Drawing.Rectangle(0, 0, $s, $s)
    $g.DrawImage($source, $rect, 0, 0, $source.Width, $source.Height, [System.Drawing.GraphicsUnit]::Pixel)
    
    $outPath = Join-Path $OutDir ("icon_" + $s + "x" + $s + ".png")
    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose()
    $bmp.Dispose()
}
$source.Dispose()
`;

const psScriptFile = path.join(PROJECT_ROOT, 'scratch', 'resample_helper.ps1');
fs.writeFileSync(psScriptFile, psScript, 'utf8');

execFileSync('powershell.exe', [
  '-ExecutionPolicy', 'Bypass',
  '-NoProfile',
  '-File', psScriptFile,
  '-SourceFile', masterDest,
  '-OutDir', SCRATCH_ICONS_DIR
], { stdio: 'inherit' });

// Helper to build genuine standard ICO binary
function buildIcoBinary(entries) {
  // entries: array of { width, height, buffer }
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = icon
  header.writeUInt16LE(count, 4);

  let offset = 6 + count * 16;
  const dirEntries = [];
  for (const item of entries) {
    const dir = Buffer.alloc(16);
    dir.writeUInt8(item.width >= 256 ? 0 : item.width, 0);
    dir.writeUInt8(item.height >= 256 ? 0 : item.height, 1);
    dir.writeUInt8(0, 2); // color count
    dir.writeUInt8(0, 3); // reserved
    dir.writeUInt16LE(1, 4); // planes
    dir.writeUInt16LE(32, 6); // bpp
    dir.writeUInt32LE(item.buffer.length, 8); // size
    dir.writeUInt32LE(offset, 12); // offset
    dirEntries.push(dir);
    offset += item.buffer.length;
  }

  return Buffer.concat([header, ...dirEntries, ...entries.map(e => e.buffer)]);
}

// 4. Generate Windows multi-resolution build/icon.ico (16, 24, 32, 48, 64, 128, 256)
const windowsIcoSizes = [16, 24, 32, 48, 64, 128, 256];
const windowsIcoEntries = windowsIcoSizes.map(s => ({
  width: s,
  height: s,
  buffer: fs.readFileSync(path.join(SCRATCH_ICONS_DIR, `icon_${s}x${s}.png`))
}));

const winIcoBuf = buildIcoBinary(windowsIcoEntries);
const winIcoPath = path.join(BUILD_DIR, 'icon.ico');
fs.writeFileSync(winIcoPath, winIcoBuf);
console.log(`[IconGen] Generated Windows multi-res ICO: ${winIcoPath} (${winIcoBuf.length} bytes, ${windowsIcoSizes.length} sizes)`);

// 5. Generate build/icon.png (512x512)
const icon512Buf = fs.readFileSync(path.join(SCRATCH_ICONS_DIR, 'icon_512x512.png'));
const buildIconPngPath = path.join(BUILD_DIR, 'icon.png');
fs.writeFileSync(buildIconPngPath, icon512Buf);
console.log(`[IconGen] Generated Electron icon PNG: ${buildIconPngPath} (${icon512Buf.length} bytes)`);

// 6. Generate browser favicon.ico (16, 24, 32, 48, 64)
const faviconSizes = [16, 24, 32, 48, 64];
const faviconEntries = faviconSizes.map(s => ({
  width: s,
  height: s,
  buffer: fs.readFileSync(path.join(SCRATCH_ICONS_DIR, `icon_${s}x${s}.png`))
}));

const faviconBuf = buildIcoBinary(faviconEntries);
const publicFaviconPath = path.join(FRONTEND_PUBLIC_DIR, 'favicon.ico');
fs.writeFileSync(publicFaviconPath, faviconBuf);
console.log(`[IconGen] Generated browser favicon: ${publicFaviconPath} (${faviconBuf.length} bytes, ${faviconSizes.length} sizes)`);

// 7. Generate frontend/public web manifest PNGs
const icon192Buf = fs.readFileSync(path.join(SCRATCH_ICONS_DIR, 'icon_192x192.png'));
const publicLogo192Path = path.join(FRONTEND_PUBLIC_DIR, 'logo192.png');
const publicLogo512Path = path.join(FRONTEND_PUBLIC_DIR, 'logo512.png');

fs.writeFileSync(publicLogo192Path, icon192Buf);
fs.writeFileSync(publicLogo512Path, icon512Buf);
console.log(`[IconGen] Generated web manifest logo192.png: ${publicLogo192Path} (${icon192Buf.length} bytes)`);
console.log(`[IconGen] Generated web manifest logo512.png: ${publicLogo512Path} (${icon512Buf.length} bytes)`);

// 8. If frontend/build exists, update active served assets
if (fs.existsSync(FRONTEND_BUILD_DIR)) {
  fs.writeFileSync(path.join(FRONTEND_BUILD_DIR, 'favicon.ico'), faviconBuf);
  fs.writeFileSync(path.join(FRONTEND_BUILD_DIR, 'logo192.png'), icon192Buf);
  fs.writeFileSync(path.join(FRONTEND_BUILD_DIR, 'logo512.png'), icon512Buf);
  console.log(`[IconGen] Updated frontend/build served assets (favicon.ico, logo192.png, logo512.png)`);
}

console.log('[IconGen] All icon assets prepared successfully!');
