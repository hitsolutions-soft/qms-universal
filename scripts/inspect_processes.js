const { execSync } = require('child_process');

try {
  const out = execSync('wmic process where "name=\'node.exe\' or name=\'electron.exe\'" get ProcessId,CommandLine /format:list', { encoding: 'utf8' });
  console.log(out);
} catch (e) {
  console.error(e);
}
