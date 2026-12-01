const fs = require('fs');
const path = require('path');

const fileA = path.resolve('c:/Users/bader/Desktop/QMS Updated/backend/routes/counters.js');
const fileB = path.resolve('c:/Users/bader/Desktop/QMS Updated/scratch/extracted_updates/HITZQMS_DISPENSER_CARD_HEIGHT_v1.0.17/payload/backend/routes/counters.js');

const linesA = fs.readFileSync(fileA, 'utf8').split('\n');
const linesB = fs.readFileSync(fileB, 'utf8').split('\n');

console.log(`linesA: ${linesA.length}, linesB: ${linesB.length}`);

// Compare transfer and complete handlers
function findFunction(lines, fnName) {
  const indices = [];
  lines.forEach((l, idx) => {
    if (l.includes(fnName)) indices.push(idx);
  });
  return indices;
}

console.log('Transfer route in A:', findFunction(linesA, '/:id/transfer'));
console.log('Transfer route in B:', findFunction(linesB, '/:id/transfer'));

console.log('Complete route in A:', findFunction(linesA, '/:id/complete'));
console.log('Complete route in B:', findFunction(linesB, '/:id/complete'));

// Let's print complete route in A and B
const compA = findFunction(linesA, '/:id/complete')[0];
const compB = findFunction(linesB, '/:id/complete')[0];

console.log('\n--- Complete in Workspace (linesA):');
console.log(linesA.slice(compA, compA + 50).join('\n'));

console.log('\n+++ Complete in v1.0.17 (linesB):');
console.log(linesB.slice(compB, compB + 50).join('\n'));
