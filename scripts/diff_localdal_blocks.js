const fs = require('fs');
const path = require('path');

const fileA = path.resolve('c:/Users/bader/Desktop/QMS Updated/backend/config/localDAL.js');
const fileB = path.resolve('c:/Users/bader/Desktop/QMS Updated/scratch/extracted_updates/HITZQMS_DISPENSER_CARD_HEIGHT_v1.0.17/payload/backend/config/localDAL.js');

const linesA = fs.readFileSync(fileA, 'utf8').split('\n');
const linesB = fs.readFileSync(fileB, 'utf8').split('\n');

// Let's find functions or blocks where diffs occur
let inDiff = false;
let startA = 0, startB = 0;
let diffs = [];

let i = 0, j = 0;
while (i < linesA.length && j < linesB.length) {
  if (linesA[i] === linesB[j]) {
    i++;
    j++;
  } else {
    const sA = i;
    const sB = j;
    // scan ahead
    let matchFound = false;
    for (let di = 0; di < 100 && i + di < linesA.length; di++) {
      for (let dj = 0; dj < 100 && j + dj < linesB.length; dj++) {
        if (linesA[i + di] === linesB[j + dj] && linesA[i + di + 1] === linesB[j + dj + 1]) {
          diffs.push({
            linesA: linesA.slice(sA, i + di),
            linesB: linesB.slice(sB, j + dj),
            rangeA: [sA + 1, i + di],
            rangeB: [sB + 1, j + dj]
          });
          i = i + di;
          j = j + dj;
          matchFound = true;
          break;
        }
      }
      if (matchFound) break;
    }
    if (!matchFound) {
      diffs.push({
        linesA: linesA.slice(sA),
        linesB: linesB.slice(sB),
        rangeA: [sA + 1, linesA.length],
        rangeB: [sB + 1, linesB.length]
      });
      break;
    }
  }
}

console.log(`Found ${diffs.length} diff block(s):`);
diffs.forEach((d, idx) => {
  console.log(`\n=== Block ${idx + 1}: Lines A[${d.rangeA.join('-')}], Lines B[${d.rangeB.join('-')}] ===`);
  console.log('--- Workspace localDAL.js:');
  console.log(d.linesA.join('\n'));
  console.log('+++ v1.0.17 localDAL.js:');
  console.log(d.linesB.join('\n'));
});
