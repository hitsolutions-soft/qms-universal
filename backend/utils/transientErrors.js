/**
 * Database and network failures that must not be reported as a revoked login.
 * Authorization failures (bad signature, expiry, disabled account) are not transient.
 */
function isTransientInfraError(error) {
  if (!error) return false;
  if (error.status === 503 || error.code === 'SERVICE_UNAVAILABLE') return true;

  const code = String(error.code || '');
  const transientCodes = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'EPIPE',
    'ENOTFOUND',
    'EAI_AGAIN',
    '57P01',
    '57P02',
    '57P03',
    '08000',
    '08001',
    '08003',
    '08004',
    '08006',
    '53300'
  ]);
  if (transientCodes.has(code)) return true;

  const message = String(error.message || '').toLowerCase();
  return (
    message.includes('connection terminated') ||
    message.includes('connection refused') ||
    message.includes('econnrefused') ||
    message.includes('timeout exceeded when trying to connect') ||
    message.includes('the database system is') ||
    message.includes('cannot connect') ||
    message.includes('server closed the connection') ||
    message.includes('database unavailable')
  );
}

module.exports = { isTransientInfraError };
