const fs = require('fs');
const path = require('path');

const fileA = path.resolve('c:/Users/bader/Desktop/QMS Updated/backend/routes/counters.js');
const fileB = path.resolve('c:/Users/bader/Desktop/QMS Updated/scratch/extracted_updates/HITZQMS_DISPENSER_CARD_HEIGHT_v1.0.17/payload/backend/routes/counters.js');

const linesA = fs.readFileSync(fileA, 'utf8').split('\n');
const linesB = fs.readFileSync(fileB, 'utf8').split('\n');

const xferA = linesA.findIndex(l => l.includes("router.post('/:id/transfer'"));
const xferB = linesB.findIndex(l => l.includes("router.post('/:id/transfer'"));

console.log('\n--- Transfer lines 1365-1440 in Workspace (linesA):');
console.log(linesA.slice(xferA + 50, xferA + 120).join('\n'));

console.log('\n+++ Transfer lines 1260-1335 in v1.0.17 (linesB):');
console.log(linesB.slice(xferB + 50, xferB + 120).join('\n'));
