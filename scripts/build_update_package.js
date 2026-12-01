const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const WORKSPACE_ROOT = path.resolve(__dirname, '..');
const PACKAGE_DIR = path.join(WORKSPACE_ROOT, 'HITZQMS_UPDATE_PACKAGE');
const PAYLOAD_DIR = path.join(PACKAGE_DIR, 'payload');
const TEMPLATES_DIR = path.join(WORKSPACE_ROOT, 'installer', 'update_package');

console.log('📦 Assembling HitzQMS Update Package...');
console.log('Workspace Root:  ', WORKSPACE_ROOT);
console.log('Package Directory:', PACKAGE_DIR);

// Clean up existing directory
if (fs.existsSync(PACKAGE_DIR)) {
  fs.rmSync(PACKAGE_DIR, { recursive: true, force: true });
}

fs.mkdirSync(PACKAGE_DIR, { recursive: true });
fs.mkdirSync(PAYLOAD_DIR, { recursive: true });

function getSha256(filePath) {
  const fileBuffer = fs.readFileSync(filePath);
  const hashSum = crypto.createHash('sha256');
  hashSum.update(fileBuffer);
  return hashSum.digest('hex');
}

function copyFileWithDir(src, dest) {
  const destDir = path.dirname(dest);
  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }
  fs.copyFileSync(src, dest);
}

function copyDirectoryRecursive(srcDir, destDir) {
  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirectoryRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

// 1. Copy Patched Backend Files into payload
console.log('Copying patched backend files...');
copyFileWithDir(
  path.join(WORKSPACE_ROOT, 'backend', 'server.js'),
  path.join(PAYLOAD_DIR, 'backend', 'server.js')
);
copyFileWithDir(
  path.join(WORKSPACE_ROOT, 'backend', 'services', 'printingService.js'),
  path.join(PAYLOAD_DIR, 'backend', 'services', 'printingService.js')
);
copyFileWithDir(
  path.join(WORKSPACE_ROOT, 'backend', 'utils', 'receiptTemplates.js'),
  path.join(PAYLOAD_DIR, 'backend', 'utils', 'receiptTemplates.js')
);
copyFileWithDir(
  path.join(WORKSPACE_ROOT, 'backend', 'routes', 'counters.js'),
  path.join(PAYLOAD_DIR, 'backend', 'routes', 'counters.js')
);

// 2. Copy Electron Entry, Preload, and Package Metadata into payload
console.log('Copying main.js, preload.js, and package.json...');
copyFileWithDir(
  path.join(WORKSPACE_ROOT, 'main.js'),
  path.join(PAYLOAD_DIR, 'main.js')
);
copyFileWithDir(
  path.join(WORKSPACE_ROOT, 'preload.js'),
  path.join(PAYLOAD_DIR, 'preload.js')
);
copyFileWithDir(
  path.join(WORKSPACE_ROOT, 'package.json'),
  path.join(PAYLOAD_DIR, 'package.json')
);

// 3. Copy Compiled Production Frontend into payload
console.log('Copying compiled frontend production build...');
const frontendBuildSrc = path.join(WORKSPACE_ROOT, 'frontend', 'build');
if (!fs.existsSync(frontendBuildSrc) || !fs.existsSync(path.join(frontendBuildSrc, 'index.html'))) {
  throw new Error('frontend/build is missing or incomplete! Run npm run build first.');
}
copyDirectoryRecursive(
  frontendBuildSrc,
  path.join(PAYLOAD_DIR, 'frontend', 'build')
);

// 4. Generate File Manifest
console.log('Scanning payload and calculating SHA-256 checksums...');
const manifestFiles = [];

function scanPayload(dir, basePayloadDir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      scanPayload(fullPath, basePayloadDir);
    } else {
      const relPath = path.relative(basePayloadDir, fullPath).replace(/\\/g, '/');
      const stats = fs.statSync(fullPath);
      const sha256 = getSha256(fullPath).toUpperCase();
      // Server-only for backend payloads; Server and Kiosk for frontend and electron entrypoints
      const isBackend = relPath.startsWith('backend/');
      const roles = isBackend ? ['server'] : ['server', 'kiosk'];
      manifestFiles.push({
        payloadRelativePath: relPath,
        targetAppRelativePath: relPath, // relative to resources/app/
        sizeBytes: stats.size,
        sha256: sha256,
        roles: roles
      });
    }
  }
}

scanPayload(PAYLOAD_DIR, PAYLOAD_DIR);

const approvedBaselines = {
  'package.json': [
    '6DA5FA835D9358857B870CCF00EDC9F0BA486ACEBA4D91BDED5DDCE0F4A47642',
    'A58D36D4F7931E36440DD026DBD7D336386B5D2673BFAE3EDB3EDA26658476D8',
    'C58DBBBA433DAF1C4DD57645CEC2315D35A3239C3C06FFA0B6F31EEC3C5747B4'
  ],
  'main.js': [
    '1B4EC40EFEE336E6B098FFBFD2416E7D46416A3987F03CA79BEE237B4C4F9018',
    '79242F2AA8BD78CFA63232ECE7B2E8DFE4022305211C074245485B1F1FB9D652',
    '9E2A8AA54C68269FDC372EC0961338410C4E5AD1F08F19497C602238DB560162',
    'B7FD3E1F4D7B11BF5E5CEA7197A5BBB3497F63B5FCF9FCCBE66E9F9F67336BE8',
    '0DA5E75AADBE211C83606C452CBA847B6BAE9CDB6A2A6B1BC2A9E18485321C4C',
    'C52E97C7FE9698E7D5C9D35C2B408D6228EF7C6AB36D6EC764CA1980C8FB5C47'
  ],
  'preload.js': [
    '5883491080078C41082380981E678B1863987CC3522222E0618C8CDDB05D3560',
    '830AFA50077BEBD29D2E2D682D2D8DFB0600B066C2BC30F0E50C142B629BDAC7'
  ],
  'backend/server.js': [
    '5D2B2A95C2CAD932B076738C6F6B9DECC71A295D4AF231BA54AF162B80DD3878',
    '93C8CDCE8264743F282B39B34DBF69AB5A4B67EBBC625D8ECB7408951354275B',
    '070BC08421449002D1F446FB90B363DC97491E95B60A143C778CD3301E963D9C',
    'FD1CFCEEA6C986715FEE7D8554C8FA5122F3E10A07B31DBE4561B85387928D41',
    '12EF9465C47869CAD79C1D2E226A496587E2B198E986178592DC1C06CE28DCF7',
    'D083754D70C294DD992014F911CFDA643A8328DE0D5B7B2CD945B6741B9067FC',
    'D50E5330BA21EB8A313E3DEC5F20F556B8B7046103141194413B358BC09169F7',
    '485471394F1811CC0E4E0433D64A3FA86F1639CED3CB2B6D48424DEE9371567B',
    'E074252D9F0D07D8248D305EE301DF53AEB0B8CF03AEC25FD1FABDD89242F7A4',
    'FD21F3832E940197CB378D915E7D37C438454F40EEB44C07CF70E67637D7DFEA',
    '840670D85EDAEE8980D32BB66E0363F508878B63885C4048C36C48CF9C05D7CD'
  ],
  'backend/services/printingService.js': [
    'B7CBC7B10C1AA82B66D3D61B2AA0B517574841F8DE8721CE7105B2144DF61B5C',
    '865E4EC971FDB55C0933123387CA66BFD9757979E8328A117442DA402020B68F',
    '74678F6D6DD6DC004395A79A2D1DE26426B37361FA092696ACBF332B718CF61E',
    '7F36AAD99B368F48E29D329B76D456332C71435ADC3F6E848E5DA169351F0DFC',
    '6819DD6BA1010A6646733256F69504AAEA08DF3ECFF521FE4540ED6B262F7B68'
  ],
  'backend/utils/receiptTemplates.js': [
    'B2C542D0682D71EED3F98BA64717EBF0C6404F75CDD6F7F0712088A47E3FAA54',
    'DB47AEEE3A46F4B2C1256583F0596BE1050381DEB8AF614386F34DBF2F0FFF9F',
    '10F31490F908430D2F6E3C49F9A6ED2EAE3348B36D040F11210E6B4D9FDE2DDA'
  ],
  'backend/routes/counters.js': [
    'D15BDA474346C46DF1969386EF27548D83E8B82AF5408B558F50DFCD8AFC2EC2',
    'B4C7301DFC78D60AFF6328FD6FA1932E1393AF6F6BE33D7CA4A1B540F0FB1C06',
    '53D8C6765E4CB97D0787E987147D7A5F50F0B6747899200547534C98FBC95715',
    '5C8EAC7394F0B8327D829B5FF19F8B94C3D746FDA7D9179F88A47D0EFCFE7B28',
    '628ACAEBAC8724B4F341B6EA7F519087C72021BFBDABACEB88C7A42BFC0333D7'
  ]
};

const manifest = {
  packageName: 'HitzQMS-Update-v1.0.11',
  description: 'Customizable ticket receipts, permanent connection recovery, recall deduplication, safe logo handling, and display identity update',
  sourceVersionMin: '1.0.0',
  sourceVersionMax: '1.0.10',
  supportedSourceVersions: ['1.0.0', '1.0.1', '1.0.8', '1.0.9', '1.0.10'],
  targetVersion: '1.0.11',
  generatedAt: new Date().toISOString(),
  targetPaths: {
    defaultInstallPath: 'C:\\Program Files\\Hospital-QMS',
    defaultAppRoot: 'C:\\Program Files\\Hospital-QMS\\resources\\app',
    defaultDataPath: 'C:\\ProgramData\\HospitalQMS'
  },
  approvedBaselines: approvedBaselines,
  summary: {
    totalFiles: manifestFiles.length,
    features: [
      'Customizable thermal ticket receipts (58mm/80mm, safe logo validation, applicant name, fonts, header/footer, live preview, test print)',
      'Permanent connection recovery (Socket.IO v4 manager events, JWT re-auth race fix, presence registration, keepalive on connect)',
      'Display identity enforcement (no WAIT-01 fallback, explicit unlinked error prompt, department routing preserved)',
      'Recall announcements deduplication (fresh event IDs per recall, strict announcementId deduplication)',
      'Role-based deployment (Server vs Kiosk separated payloads and lifecycle management)'
    ]
  },
  files: manifestFiles
};

fs.writeFileSync(
  path.join(PACKAGE_DIR, 'manifest.json'),
  JSON.stringify(manifest, null, 2),
  'utf8'
);
console.log(`Manifest created with ${manifestFiles.length} payload files.`);

// 5. Copy launcher and script templates into package root
console.log('Copying update scripts and launchers...');
const scriptsToCopy = [
  'APPLY_HITZQMS_UPDATE.bat',
  'APPLY_SERVER_UPDATE.bat',
  'APPLY_KIOSK_UPDATE.bat',
  'ROLLBACK_HITZQMS_UPDATE.bat',
  'apply_update.ps1',
  'rollback_update.ps1',
  'README_UPDATE_INSTRUCTIONS.txt'
];

for (const scriptFile of scriptsToCopy) {
  const src = path.join(TEMPLATES_DIR, scriptFile);
  const dest = path.join(PACKAGE_DIR, scriptFile);
  if (!fs.existsSync(src)) {
    throw new Error(`Required update package script missing: ${src}`);
  }
  fs.copyFileSync(src, dest);
  console.log(`  ✓ ${scriptFile}`);
}

// 6. Create ZIP Archive
console.log('Creating HITZQMS_UPDATE_PACKAGE.zip...');
const zipFilePath = path.join(WORKSPACE_ROOT, 'HITZQMS_UPDATE_PACKAGE.zip');
if (fs.existsSync(zipFilePath)) {
  fs.unlinkSync(zipFilePath);
}

try {
  execSync(
    `powershell -NoProfile -Command "Compress-Archive -Path '${PACKAGE_DIR}\\*' -DestinationPath '${zipFilePath}' -CompressionLevel Optimal -Force"`,
    { stdio: 'inherit' }
  );
  const zipStats = fs.statSync(zipFilePath);
  console.log(`✅ HITZQMS_UPDATE_PACKAGE.zip created successfully (${(zipStats.size / 1024 / 1024).toFixed(2)} MB).`);
} catch (zipErr) {
  console.error('Error creating ZIP archive via PowerShell:', zipErr.message);
  process.exit(1);
}

console.log('Update package assembly completed successfully!');
