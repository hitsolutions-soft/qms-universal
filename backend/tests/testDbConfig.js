/**
 * testDbConfig.js
 *
 * Secure helper for resolving local PostgreSQL database credentials dynamically
 * for isolated automated test suites.
 *
 * ZERO HARDCODED CREDENTIALS:
 * Strictly resolves credentials from environment variables or secure local
 * configuration files (e.g. backend/data/pg-credentials.json or ProgramData).
 */

const fs = require('fs');
const path = require('path');

function getTestDbConfig(customDbName = 'hospital_qms_test') {
  let password = process.env.LOCAL_PG_PASSWORD;
  let user = process.env.LOCAL_PG_USER || 'qms_app';
  let host = process.env.LOCAL_PG_HOST || '127.0.0.1';
  let port = parseInt(process.env.LOCAL_PG_PORT || '5433', 10);

  if (!password) {
    const candidatePaths = [
      path.join(__dirname, '..', 'data', 'pg-credentials.json'),
      path.join(process.cwd(), 'backend', 'data', 'pg-credentials.json'),
      path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'credentials.json'),
      path.join(process.env.ALLUSERSPROFILE || 'C:\\ProgramData', 'HospitalQMS', 'qms-runtime.json')
    ];

    for (const p of candidatePaths) {
      if (fs.existsSync(p)) {
        try {
          const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
          if (raw.password) {
            password = raw.password;
            if (raw.user) user = raw.user;
            if (raw.host) host = raw.host;
            if (raw.port) port = parseInt(raw.port, 10);
            break;
          }
        } catch (_) {}
      }
    }
  }

  if (!password) {
    throw new Error(
      'Unable to resolve test database password. Please set LOCAL_PG_PASSWORD environment variable or ensure backend/data/pg-credentials.json exists.'
    );
  }

  return {
    host,
    port,
    database: customDbName,
    user,
    password
  };
}

module.exports = {
  getTestDbConfig
};
