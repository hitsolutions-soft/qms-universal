const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

function getHash(filePath) {
  if (!fs.existsSync(filePath)) return 'FILE_NOT_FOUND';
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
}

const fA = path.resolve('c:/Users/bader/Desktop/QMS Updated/backend/services/printingService.js');
const fB = path.resolve('c:/Users/bader/Desktop/QMS Updated/scratch/extracted_updates/HITZQMS_DISPENSER_CARD_HEIGHT_v1.0.17/payload/backend/services/printingService.js');

console.log('Workspace printingService.js:');
console.log('  Size: ' + fs.statSync(fA).size);
console.log('  SHA256: ' + getHash(fA));

console.log('v1.0.17 payload printingService.js:');
console.log('  Size: ' + fs.statSync(fB).size);
console.log('  SHA256: ' + getHash(fB));
