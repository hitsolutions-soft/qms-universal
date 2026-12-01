const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

function findPs1Files(dir) {
  let results = [];
  const list = fs.readdirSync(dir);
  for (const item of list) {
    const fullPath = path.join(dir, item);
    const stat = fs.statSync(fullPath);
    if (stat.isDirectory()) {
      if (item !== 'node_modules' && item !== '.git') {
        results = results.concat(findPs1Files(fullPath));
      }
    } else if (item.endsWith('.ps1')) {
      results.push(fullPath);
    }
  }
  return results;
}

const files = findPs1Files(path.resolve('.'));
console.log(`Checking ${files.length} PowerShell script files for syntax and parse errors...`);

let failed = 0;
for (const file of files) {
  try {
    const psCmd = `
      $tokens = $null; $errors = $null;
      [System.Management.Automation.Language.Parser]::ParseFile('${file.replace(/'/g, "''")}', [ref]$tokens, [ref]$errors) | Out-Null;
      if ($errors.Count -gt 0) {
        $errors | ForEach-Object { Write-Error ('Line ' + $_.Extent.StartLineNumber + ': ' + $_.Message) }
        exit 1
      }
      exit 0
    `;
    execSync(`powershell.exe -NoProfile -NonInteractive -Command "${psCmd.replace(/\r?\n/g, ' ')}"`, { stdio: 'pipe' });
    console.log(`  [PASS] ${path.relative('.', file)}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${path.relative('.', file)}`);
    if (err.stderr) console.error(err.stderr.toString());
  }
}

if (failed > 0) {
  console.error(`\nFAILED: ${failed} files contain PowerShell syntax errors.`);
  process.exit(1);
} else {
  console.log(`\nSUCCESS: All ${files.length} PowerShell files passed syntax and parser checks cleanly!`);
  process.exit(0);
}
