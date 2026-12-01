const fs = require('fs');
const path = require('path');

const fileA = path.resolve('c:/Users/bader/Desktop/QMS Updated/main.js');
const fileB = path.resolve('c:/Users/bader/Desktop/QMS Updated/scratch/extracted_updates/HITZQMS_DISPENSER_CARD_HEIGHT_v1.0.17/payload/main.js');

const linesA = fs.readFileSync(fileA, 'utf8').split('\n');
const linesB = fs.readFileSync(fileB, 'utf8').split('\n');

console.log(`linesA: ${linesA.length}, linesB: ${linesB.length}`);

// Find differences
for (let i = 0; i < Math.max(linesA.length, linesB.length); i++) {
  if (linesA[i] !== linesB[i]) {
    console.log(`Diff at line ${i + 1}:`);
    console.log('--- Workspace main.js:');
    console.log(linesA.slice(Math.max(0, i - 2), Math.min(linesA.length, i + 35)).join('\n'));
    console.log('+++ v1.0.17 main.js:');
    console.log(linesB.slice(Math.max(0, i - 2), Math.min(linesB.length, i + 35)).join('\n'));
    break;
  }
}
