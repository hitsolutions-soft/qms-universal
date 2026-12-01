const fs = require('fs');
const path = require('path');

const fileA = path.resolve('c:/Users/bader/Desktop/QMS Updated/backend/config/localDAL.js');
const fileB = path.resolve('c:/Users/bader/Desktop/QMS Updated/scratch/extracted_updates/HITZQMS_DISPENSER_CARD_HEIGHT_v1.0.17/payload/backend/config/localDAL.js');

const linesA = fs.readFileSync(fileA, 'utf8').split('\n');
const linesB = fs.readFileSync(fileB, 'utf8').split('\n');

console.log(`linesA: ${linesA.length}, linesB: ${linesB.length}`);

// Find where they diverge
let firstDiff = -1;
for (let i = 0; i < Math.max(linesA.length, linesB.length); i++) {
  if (linesA[i] !== linesB[i]) {
    firstDiff = i;
    break;
  }
}

console.log(`First difference at line ${firstDiff + 1}`);
if (firstDiff !== -1) {
  console.log('--- Workspace localDAL.js:');
  console.log(linesA.slice(firstDiff, firstDiff + 30).join('\n'));
  console.log('+++ v1.0.17 localDAL.js:');
  console.log(linesB.slice(firstDiff, firstDiff + 30).join('\n'));
}
