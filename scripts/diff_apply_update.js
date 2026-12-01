const fs = require('fs');
const path = require('path');

const fileA = path.resolve('c:/Users/bader/Desktop/QMS Updated/installer/update_package/apply_update.ps1');
const fileB = path.resolve('c:/Users/bader/Desktop/QMS Updated/scratch/extracted_updates/HITZQMS_DISPENSER_CARD_HEIGHT_v1.0.17/apply_update.ps1');

const linesA = fs.readFileSync(fileA, 'utf8').split('\n');
const linesB = fs.readFileSync(fileB, 'utf8').split('\n');

console.log(`linesA: ${linesA.length}, linesB: ${linesB.length}`);

// Compare the versions or changes
let diffCount = 0;
for (let i = 0; i < Math.max(linesA.length, linesB.length); i++) {
  if (linesA[i] !== linesB[i]) {
    diffCount++;
    if (diffCount <= 5) {
      console.log(`\nDiff #${diffCount} at line ${i + 1}:`);
      console.log('--- fileA: ' + linesA[i]);
      console.log('+++ fileB: ' + linesB[i]);
    }
  }
}
console.log(`\nTotal differing lines: ${diffCount}`);
