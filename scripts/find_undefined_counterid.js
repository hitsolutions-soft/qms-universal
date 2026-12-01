const fs = require('fs');
const path = require('path');
const parser = require('../frontend/node_modules/@babel/parser');
const traverse = require('../frontend/node_modules/@babel/traverse').default;

function checkFile(filePath) {
  const code = fs.readFileSync(filePath, 'utf8');
  try {
    const ast = parser.parse(code, {
      sourceType: 'module',
      plugins: ['jsx', 'classProperties', 'optionalChaining', 'nullishCoalescingOperator']
    });

    traverse(ast, {
      Identifier(p) {
        if (p.node.name === 'counterId') {
          // Check if counterId is a variable reference (not a property key, not a declaration)
          if (p.isReferencedIdentifier()) {
            const binding = p.scope.getBinding('counterId');
            if (!binding) {
              console.log(`FOUND UNDEFINED counterId in ${filePath} at line ${p.node.loc.start.line}:${p.node.loc.start.column}`);
            }
          }
        }
      }
    });
  } catch (err) {
    // console.log(`Parse error in ${filePath}: ${err.message}`);
  }
}

function scanDir(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') {
      scanDir(full);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      checkFile(full);
    }
  }
}

console.log('Scanning backend...');
scanDir(path.resolve(__dirname, '..', 'backend'));
console.log('Scan complete.');
