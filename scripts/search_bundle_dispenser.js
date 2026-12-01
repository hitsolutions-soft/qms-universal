const fs = require('fs');
const path = require('path');

const bundlePath = path.resolve('c:/Users/bader/Desktop/QMS Updated/scratch/extracted_updates/HITZQMS_DISPENSER_CARD_HEIGHT_v1.0.17/payload/frontend/build/static/js/main.0d7d8346.js');
const content = fs.readFileSync(bundlePath, 'utf8');

const target = '-Series';
const idx = content.indexOf(target);
console.log(`Index of '${target}':`, idx);

if (idx !== -1) {
  console.log('Context around -Series:');
  console.log(content.substring(Math.max(0, idx - 300), Math.min(content.length, idx + 600)));
}
