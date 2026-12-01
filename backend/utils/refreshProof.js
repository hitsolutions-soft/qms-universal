const crypto = require('crypto');

/**
 * Lost-response recovery proof.
 *
 * The client creates a random proof for one refresh attempt and sends it with
 * that request. The server stores only the SHA-256 hash on the rotated token.
 * The replacement is returned later only when the same proof is presented with
 * the immediate predecessor.
 *
 * Possession of the old refresh token alone is not enough. An attacker who
 * copied that token after rotation, without the attempt proof, cannot collect
 * the replacement and does not revoke the family.
 *
 * Remaining trade-off: someone who observed the refresh request itself, or who
 * can read the browser session storage of the tab that started it, has the
 * proof as well as the token and can still recover the unused replacement.
 * Tokens issued without a session family keep the existing 30-second
 * possession grace; current logins always assign a family.
 */

function hashRefreshProof(proof) {
  if (typeof proof !== 'string') return null;
  const trimmed = proof.trim();
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(trimmed)) return null;
  return crypto.createHash('sha256').update(trimmed).digest('hex');
}

function refreshProofMatches(storedHash, proof) {
  const presented = hashRefreshProof(proof);
  if (!presented || typeof storedHash !== 'string' || storedHash.length !== presented.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(storedHash, 'utf8'), Buffer.from(presented, 'utf8'));
}

module.exports = { hashRefreshProof, refreshProofMatches };
