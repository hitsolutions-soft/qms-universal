const fs = require('fs');
const path = require('path');

const fileA = path.resolve('c:/Users/bader/Desktop/QMS Updated/backend/routes/counters.js');
const fileB = path.resolve('c:/Users/bader/Desktop/QMS Updated/scratch/extracted_updates/HITZQMS_DISPENSER_CARD_HEIGHT_v1.0.17/payload/backend/routes/counters.js');

const linesA = fs.readFileSync(fileA, 'utf8').split('\n');
const linesB = fs.readFileSync(fileB, 'utf8').split('\n');

const xferA = linesA.findIndex(l => l.includes("router.post('/:id/transfer'"));
const xferB = linesB.findIndex(l => l.includes("router.post('/:id/transfer'"));

console.log('Transfer route start in A:', xferA + 1);
console.log('Transfer route start in B:', xferB + 1);

console.log('\n--- Transfer in Workspace (linesA):');
console.log(linesA.slice(xferA, xferA + 60).join('\n'));

console.log('\n+++ Transfer in v1.0.17 (linesB):');
console.log(linesB.slice(xferB, xferB + 60).join('\n'));
