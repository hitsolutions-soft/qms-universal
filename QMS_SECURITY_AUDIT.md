# QMS UNIVERSAL — SECURITY & VULNERABILITY AUDIT

**Document ID**: AUDIT-SEC-2026-V1  
**Methodology**: Semgrep Static Analysis, OWASP Top 10, ASVS Level 2, Electron Security Guidelines  
**Classification**: Enterprise Application Security Review  
**Status**: Authoritative

---

## 1. Executive Security Summary

An exhaustive security audit was conducted combining automated Semgrep AST analysis (507 rules, 2,755 scanned targets) and manual security reviews across the Electron main process, Node.js backend services, database access layers, and authentication routines.

### Key Risk Posture
- **Strengths**: Solid IPC sender authorization in Electron (`isAuthorizedIpcSender` verifying frame origin and top-level hierarchy); Windows DPAPI encryption utilized for installation credentials in `branchVault.js`; PII redaction layer in `branchEventMapper.js`.
- **Primary Vulnerabilities**: Hardcoded fallback JWT secrets across multiple routes; unparameterized PowerShell command execution via `child_process.exec`; `sandbox: false` override in secondary window open handlers; unencrypted LAN HTTP communication between client kiosks and the main server.

---

## 2. Categorized Vulnerability Findings

### FINDING SEC-01: Hardcoded Default Secret Fallback for JWT Authentication
- **Severity**: **Critical**
- **OWASP Category**: A02:2021 — Cryptographic Failures / A07:2021 — Identification and Authentication Failures
- **Evidence**:
  - `backend/routes/auth.js`: Line 33: `const getJwtSecret = () => process.env.JWT_SECRET || 'your-jwt-secret-key-here';`
  - `backend/routes/auth.js`: Line 34: `const getJwtRefreshSecret = () => process.env.JWT_REFRESH_SECRET || 'your-refresh-secret-key-here';`
  - `backend/middleware/auth.js`: Line 5: `const getJwtSecret = () => process.env.JWT_SECRET || 'your-jwt-secret-key-here';`
  - `backend/routes/tickets.js`: Line 67: `callerUser = jwt.verify(token, process.env.JWT_SECRET || 'your-jwt-secret-key-here');`
- **Business Impact**: If the application boots without an explicit `JWT_SECRET` in `.env` or during initial setup before configuration is written, any attacker on the local hospital LAN can forge an administrative JWT token using the known static string, gaining complete unauthorized access to counter controls, patient queues, and administrative reset functions.
- **Recommended Correction**:
  - Remove all string fallbacks.
  - Enforce boot-time validation: If `JWT_SECRET` is missing or matches the default placeholder, the server must generate a cryptographically random 256-bit secret (`crypto.randomBytes(32).toString('hex')`), persist it to the secure Windows ProgramData config file, or fail closed immediately.
- **Dependencies**: `backend/server.js`, `backend/routes/auth.js`, `backend/middleware/auth.js`.
- **Testing Requirements**: Test server startup with empty `.env`; verify server generates a high-entropy secret and rejects forged tokens signed with `'your-jwt-secret-key-here'`.

### FINDING SEC-02: Command Injection Risk via PowerShell Interpolation in `child_process.exec`
- **Severity**: **High**
- **OWASP Category**: A03:2021 — Injection
- **Evidence**:
  - `backend/services/branchVault.js`: Line 93:
    `execSync(\`powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "\${psScript}"\`)`
  - `backend/services/setupTokenService.js`: Line 51:
    `execSync(\`icacls.exe "\${filePath}" /inheritance:r /grant:r "SYSTEM:(F)" "Administrators:(F)"\${operatorGrant}\`)`
  - `backend/services/urduAudioGenerator.js`: Line 948:
    `exec(\`powershell -Command "\${powershellCommand}"\`, (error) => ...)`
  - `backend/scripts/generate-urdu-audio.js`: Line 60:
    `exec(\`powershell -Command "\${powershellCommand}"\`, (error) => ...)`
- **Business Impact**: While inputs currently originate from internal service configurations, passing concatenated strings into a system shell (`powershell.exe -Command "..."` or `icacls`) allows argument injection or command execution if any string variable contains unescaped double quotes, semicolons, or backticks.
- **Recommended Correction**: Replace all string-concatenated `exec` and `execSync` calls with `execFile` or `spawn` using explicit argument arrays (`[ '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script ]`), preventing shell parameter expansion.
- **Dependencies**: `branchVault.js`, `setupTokenService.js`, `urduAudioGenerator.js`.
- **Testing Requirements**: Unit test passing strings with quotes, semicolons, and spaces to ensure clean execution without shell escaping errors.

### FINDING SEC-03: `sandbox: false` Specified in `mainWindow.webContents.setWindowOpenHandler`
- **Severity**: **Medium**
- **OWASP Category**: Electron Desktop Security Best Practices
- **Evidence**:
  - `main.js`: Lines 2555-2563:
    ```javascript
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // <-- Disabled sandbox
      webSecurity: true,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required'
    }
    ```
- **Business Impact**: Disabling the Chromium OS-level sandbox on child popup windows grants the renderer process broader operating system access if a remote code execution vulnerability is discovered in Chromium.
- **Recommended Correction**: Set `sandbox: true` across all BrowserWindows and popup window handlers. Ensure that any capabilities required by popups are provided exclusively via the verified `preload.js` context bridge.
- **Dependencies**: `main.js`.
- **Testing Requirements**: Verify that all kiosk, counter, and display popups function normally with `sandbox: true`.

### FINDING SEC-04: Arbitrary Directory Access in `open-backup-folder` IPC Channel
- **Severity**: **Medium**
- **OWASP Category**: A01:2021 — Broken Access Control / Path Traversal
- **Evidence**:
  - `main.js`: Lines 1209-1224:
    ```javascript
    ipcMain.handle('open-backup-folder', async (event, folderPath) => {
      if (!isAuthorizedIpcSender(event, 'open-backup-folder')) {
        return { success: false, error: 'Unauthorized IPC sender' };
      }
      try {
        const targetPath = folderPath || path.join(app.getPath('documents'), 'HospitalQMS_Backups');
        ...
        await shell.openPath(targetPath);
    ```
- **Business Impact**: Although IPC sender origin is verified, `folderPath` is accepted directly from the renderer without path sanitization. If a renderer script invokes `window.electronAPI.openBackupFolder("C:\\Windows\\System32")` or a network UNC path, Windows Explorer opens arbitrary host filesystem directories.
- **Recommended Correction**: Validate `targetPath` against a strict whitelist of permitted application directories (e.g., `app.getPath('documents')/HospitalQMS_Backups` and configured backup destinations). Reject any path traversing outside these boundaries.
- **Dependencies**: `main.js`.
- **Testing Requirements**: IPC unit test verifying rejection of paths outside designated backup folders.

### FINDING SEC-05: Unencrypted Plaintext HTTP/WS for Hospital Local Area Network (LAN) Communication
- **Severity**: **Medium**
- **OWASP Category**: A02:2021 — Cryptographic Failures
- **Evidence**:
  - `backend/server.js`: Lines 1-30 bind standard `http.createServer(app)`.
  - Client workstations, mobile kiosks, and counter PCs communicate with the Main Server via `http://<server-ip>:<port>` and unencrypted WebSocket `ws://`.
- **Business Impact**: Network eavesdroppers on hospital Wi-Fi or wired switches can inspect patient ticket numbers, counter updates, and session tokens transmitted between workstations.
- **Recommended Correction**: Introduce local TLS termination (HTTPS / WSS) using a locally generated branch certificate authority or self-signed certificate distributed to client nodes, or enforce isolation via a dedicated hospital VLAN.
- **Dependencies**: `backend/server.js`, `frontend/src/utils/getBaseUrl.js`.
- **Testing Requirements**: Verify client discovery and API communication over TLS.

---

## 3. Semgrep Baseline Vulnerability Matrix

| Finding Rule | Count | Risk Level | Status |
|---|---|---|---|
| `javascript.lang.security.detect-child-process` | 14 | High | Confirmed (PowerShell exec calls in backend services) |
| `javascript.lang.security.audit.path-traversal` | 8 | Medium | Mitigated by fixed base directories, needs explicit boundary check |
| `generic.secrets.security.detected-bcrypt-hash` | 12 | Low | Informational (Test documentation and mock fixtures) |
| `problem-based-packs.insecure-transport.http-request` | 18 | Medium | Confirmed (Local network HTTP calls in test suites and LAN API) |
| `javascript.lang.security.audit.detect-non-literal-regexp` | 4 | Low | ReDoS review recommended for dynamic string search regexes |
