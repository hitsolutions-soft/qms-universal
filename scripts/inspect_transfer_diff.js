const fs = require('fs');
const path = require('path');

const fileA = path.resolve('c:/Users/bader/Desktop/QMS Updated/backend/config/localDAL.js');
const fileB = path.resolve('c:/Users/bader/Desktop/QMS Updated/scratch/extracted_updates/HITZQMS_DISPENSER_CARD_HEIGHT_v1.0.17/payload/backend/config/localDAL.js');

const linesA = fs.readFileSync(fileA, 'utf8').split('\n');
const linesB = fs.readFileSync(fileB, 'utf8').split('\n');

console.log('--- Workspace lines 2025 to 2150 ---');
for (let i = 2025; i < 2150 && i < linesA.length; i++) {
  console.log(`${i+1}: ${linesA[i]}`);
}

console.log('\n+++ v1.0.17 lines 2025 to 2150 ---');
for (let i = 2025; i < 2150 && i < linesB.length; i++) {
  console.log(`${i+1}: ${linesB[i]}`);
}
