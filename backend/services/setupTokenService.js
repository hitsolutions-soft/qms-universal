const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { getQmsDataDir } = require('../config/qmsRuntimePaths');

function getIcaclsExe() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const candidate = path.join(sysRoot, 'System32', 'icacls.exe');
  return fs.existsSync(candidate) ? candidate : 'icacls.exe';
}

function getProgramDataDir() {
  return getQmsDataDir();
}

function getSharedTokenPath() {
  // Isolated tests may point at a scratch file via QMS_SETUP_TOKEN_PATH.
  // Production/Electron leave this unset and always use ProgramData.
  const override = (process.env.QMS_SETUP_TOKEN_PATH || '').trim();
  if (override) return path.resolve(override);
  return path.join(getQmsDataDir(), 'setup-token.txt');
}

function getDesignatedOperator() {
  const qmsDir = getQmsDataDir();
  const operatorFile = path.join(qmsDir, 'setup-operator.txt');
  if (fs.existsSync(operatorFile)) {
    try {
      const op = fs.readFileSync(operatorFile, 'utf8').trim();
      if (op) return op;
    } catch (_) {}
  }
  const rtPath = path.join(qmsDir, 'qms-runtime.json');
  if (fs.existsSync(rtPath)) {
    try {
      const rtObj = JSON.parse(fs.readFileSync(rtPath, 'utf8'));
      if (rtObj && rtObj.setupOperator) return rtObj.setupOperator.trim();
    } catch (_) {}
  }
  const currentUser = process.env.USERNAME || '';
  if (currentUser && currentUser !== 'SYSTEM') {
    return currentUser;
  }
  return '';
}

function applyRestrictedAcl(filePath, operator) {
  if (process.platform !== 'win32' || !fs.existsSync(filePath)) return;
  try {
    const rawOp = (operator || getDesignatedOperator() || '').trim();
    // Validate operator name: only allow standard Windows account names
    const sanitizedOp = /^[a-zA-Z0-9_.\\ -]{1,100}$/.test(rawOp) ? rawOp : '';
    const args = [filePath, '/inheritance:r', '/grant:r', 'SYSTEM:(F)', 'Administrators:(F)'];
    if (sanitizedOp && sanitizedOp.toUpperCase() !== 'SYSTEM') {
      args.push(`${sanitizedOp}:(R)`);
    }
    const exe = getIcaclsExe();
    execFileSync(exe, args, { windowsHide: true, stdio: 'ignore', timeout: 5000 });
  } catch (err) {
    console.warn(`⚠️ [SETUP_TOKEN] Could not apply restricted ACLs on ${filePath}: ${err.message}`);
  }
}

/**
 * Ensures the one-time setup token is initialized.
 * - If setup is already complete (isSetupComplete || hasAdmin): purges token file.
 * - If unconfigured:
 *     - If token file exists with valid content: reuses it, re-verifies ACL.
 *     - If token file does not exist: atomically creates new high-entropy token, applies restricted ACL.
 * Guaranteed to complete before returning.
 */
async function ensureSetupTokenInitialized(isSetupComplete = false) {
  const tokenPath = getSharedTokenPath();
  const tokenDir = path.dirname(tokenPath);

  if (isSetupComplete) {
    purgeSetupToken();
    return { ready: false, isSetupComplete: true };
  }

  if (!fs.existsSync(tokenDir)) {
    try {
      fs.mkdirSync(tokenDir, { recursive: true });
    } catch (_) {}
  }

  const operator = getDesignatedOperator();

  // If token file already exists, securely reuse it
  if (fs.existsSync(tokenPath)) {
    try {
      const existing = fs.readFileSync(tokenPath, 'utf8').trim();
      if (existing && existing.length >= 32) {
        applyRestrictedAcl(tokenPath, operator);
        return { ready: true, created: false, tokenPath };
      }
    } catch (readErr) {
      if (readErr.code === 'EACCES' || readErr.code === 'EPERM') {
        applyRestrictedAcl(tokenPath, operator);
        return { ready: true, created: false, tokenPath };
      }
    }
  }

  // Token does not exist or is empty: atomically create one with exclusive creation flag
  if (fs.existsSync(tokenPath)) {
    try { fs.unlinkSync(tokenPath); } catch (_) {}
  }

  const newToken = crypto.randomBytes(24).toString('hex');
  try {
    fs.writeFileSync(tokenPath, newToken, { encoding: 'utf8', flag: 'wx' });
  } catch (writeErr) {
    if (writeErr.code === 'EEXIST') {
      // Race condition: concurrent process created it, reuse existing
    } else {
      console.error(`❌ [SETUP_TOKEN] Failed to write setup token: ${writeErr.message}`);
      throw writeErr;
    }
  }

  applyRestrictedAcl(tokenPath, operator);
  return { ready: true, created: true, tokenPath };
}

/**
 * Reads expected setup token strictly from shared ProgramData location.
 * Returns null if missing or cannot be read. Never logs the token value.
 */
function readExpectedSetupToken() {
  const tokenPath = getSharedTokenPath();
  if (fs.existsSync(tokenPath)) {
    try {
      const content = fs.readFileSync(tokenPath, 'utf8').trim();
      if (content && content.length >= 32) {
        return content;
      }
    } catch (_) {}
  }
  return null;
}

/**
 * Purges the setup token file permanently upon completed setup.
 */
function purgeSetupToken() {
  const tokenPath = getSharedTokenPath();
  if (fs.existsSync(tokenPath)) {
    try {
      fs.unlinkSync(tokenPath);
    } catch (err) {
      try {
        if (process.platform === 'win32') {
          const user = process.env.USERNAME || 'SYSTEM';
          const exe = getIcaclsExe();
          execFileSync(exe, [tokenPath, '/grant', `${user}:(F)`], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
        }
        fs.unlinkSync(tokenPath);
      } catch (_) {}
    }
  }
}

module.exports = {
  getProgramDataDir,
  getSharedTokenPath,
  getDesignatedOperator,
  applyRestrictedAcl,
  ensureSetupTokenInitialized,
  readExpectedSetupToken,
  purgeSetupToken
};
