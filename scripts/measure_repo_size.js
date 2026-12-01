const fs = require('fs');
const path = require('path');

function getDirStats(dirPath, excludeDirs = new Set()) {
  let totalBytes = 0;
  let fileCount = 0;
  let dirCount = 0;

  function traverse(current) {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        dirCount++;
        if (excludeDirs.has(entry.name)) {
          continue;
        }
        traverse(fullPath);
      } else if (entry.isFile()) {
        fileCount++;
        try {
          const stat = fs.statSync(fullPath);
          totalBytes += stat.size;
        } catch (e) {}
      }
    }
  }

  traverse(dirPath);
  return { totalBytes, fileCount, dirCount };
}

const root = path.resolve(__dirname, '..');

const totalAll = getDirStats(root);
const gitStats = getDirStats(path.join(root, '.git'));
const rootNm = getDirStats(path.join(root, 'node_modules'));
const feNm = getDirStats(path.join(root, 'frontend', 'node_modules'));
const distInst = getDirStats(path.join(root, 'dist-installer'));
const protectedUpdates = getDirStats(path.join(root, 'Direst Client .bat Upadates'));
const scratchStats = getDirStats(path.join(root, 'scratch'));

// Measure root-level deploy_* directories
let deployBackupsBytes = 0;
let deployBackupsFiles = 0;
const rootEntries = fs.readdirSync(root, { withFileTypes: true });
for (const entry of rootEntries) {
  if (entry.isDirectory() && entry.name.startsWith('deploy_') && entry.name.includes('_backup_')) {
    const s = getDirStats(path.join(root, entry.name));
    deployBackupsBytes += s.totalBytes;
    deployBackupsFiles += s.fileCount;
  }
}

// Measured Working Tree (Total excluding .git, root node_modules, frontend/node_modules)
const workingTreeExclDepsBytes = totalAll.totalBytes - gitStats.totalBytes - rootNm.totalBytes - feNm.totalBytes;
const workingTreeExclDepsFiles = totalAll.fileCount - gitStats.fileCount - rootNm.fileCount - feNm.fileCount;

const summary = {
  totalRepo: {
    bytes: totalAll.totalBytes,
    mb: (totalAll.totalBytes / (1024 * 1024)).toFixed(2),
    files: totalAll.fileCount
  },
  git: {
    bytes: gitStats.totalBytes,
    mb: (gitStats.totalBytes / (1024 * 1024)).toFixed(2),
    files: gitStats.fileCount
  },
  rootNodeModules: {
    bytes: rootNm.totalBytes,
    mb: (rootNm.totalBytes / (1024 * 1024)).toFixed(2),
    files: rootNm.fileCount
  },
  frontendNodeModules: {
    bytes: feNm.totalBytes,
    mb: (feNm.totalBytes / (1024 * 1024)).toFixed(2),
    files: feNm.fileCount
  },
  distInstaller: {
    bytes: distInst.totalBytes,
    mb: (distInst.totalBytes / (1024 * 1024)).toFixed(2),
    files: distInst.fileCount
  },
  protectedFolder: {
    name: 'Direst Client .bat Upadates',
    bytes: protectedUpdates.totalBytes,
    mb: (protectedUpdates.totalBytes / (1024 * 1024)).toFixed(2),
    files: protectedUpdates.fileCount
  },
  deployBackupsRootDirs: {
    bytes: deployBackupsBytes,
    mb: (deployBackupsBytes / (1024 * 1024)).toFixed(2),
    files: deployBackupsFiles
  },
  scratchDir: {
    bytes: scratchStats.totalBytes,
    mb: (scratchStats.totalBytes / (1024 * 1024)).toFixed(2),
    files: scratchStats.fileCount
  },
  workingTreeExclDeps: {
    scope: 'Total Repo minus (.git + root node_modules + frontend/node_modules)',
    bytes: workingTreeExclDepsBytes,
    mb: (workingTreeExclDepsBytes / (1024 * 1024)).toFixed(2),
    files: workingTreeExclDepsFiles
  }
};

console.log(JSON.stringify(summary, null, 2));
