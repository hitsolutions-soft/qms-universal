const fs = require('fs');
const path = require('path');

function getDirSize(dir) {
  let size = 0;
  let files = 0;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        const sub = getDirSize(full);
        size += sub.size;
        files += sub.files;
      } else if (e.isFile()) {
        files++;
        size += fs.statSync(full).size;
      }
    }
  } catch (_) {}
  return { size, files };
}

const scratchDir = path.resolve('c:/Users/bader/Desktop/QMS Updated/scratch');
const entries = fs.readdirSync(scratchDir, { withFileTypes: true });

const results = [];
for (const e of entries) {
  if (e.isDirectory()) {
    const full = path.join(scratchDir, e.name);
    const { size, files } = getDirSize(full);
    results.push({ name: e.name, size, mb: (size / (1024 * 1024)).toFixed(2), files });
  }
}

results.sort((a, b) => b.size - a.size);
console.log('Top 20 largest scratch directories:');
results.slice(0, 20).forEach(r => console.log(`  ${r.name}: ${r.mb} MB (${r.files} files)`));
