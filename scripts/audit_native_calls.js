const fs = require('fs');

const content = fs.readFileSync('installer/postgresql/install-pg.ps1', 'utf8');
const lines = content.split(/\r?\n/);

const patterns = [
  /psql/i,
  /pg_ctl/i,
  /pg_isready/i,
  /icacls/i,
  /\bsc(?:\.exe)?\b/i,
  /2>&1/
];

const results = [];
lines.forEach((line, idx) => {
  const lineNum = idx + 1;
  for (const pat of patterns) {
    if (pat.test(line)) {
      results.push({ lineNum, line });
      break;
    }
  }
});

console.log(`Found ${results.length} lines matching native call patterns:`);
results.forEach(r => {
  console.log(`Line ${r.lineNum}: ${r.line.trim()}`);
});
