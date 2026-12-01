'use strict';

/**
 * Map a local users.id to the cloud users.id that has the same username.
 * The mapping is stored once and reused. A later cloud id for that username
 * does not replace it. This module never reads or writes a password.
 */

const IDENTITY_MISSING = 'CLOUD_USER_IDENTITY_MISSING';
const IDENTITY_AMBIGUOUS = 'CLOUD_USER_IDENTITY_AMBIGUOUS';
const IDENTITY_CHANGED = 'CLOUD_USER_IDENTITY_CHANGED';

function identityError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

async function resolveCloudUserId(localDAL, supabaseClient, localUserId) {
  if (!localUserId) return null;

  const local = await localDAL.pool.query(
    'SELECT id, username FROM users WHERE id = $1',
    [localUserId]
  );
  const username = local.rows[0] && local.rows[0].username;
  if (!username) {
    throw identityError(
      IDENTITY_MISSING,
      `Activity user ${localUserId} has no local username. The activity was kept and the password was not copied.`
    );
  }

  const stored = await localDAL.pool.query(
    'SELECT cloud_user_id FROM user_cloud_identity WHERE local_user_id = $1',
    [localUserId]
  );

  const lookup = await supabaseClient
    .from('users')
    .select('id, username')
    .eq('username', username);
  if (lookup.error) throw lookup.error;

  const matches = Array.isArray(lookup.data) ? lookup.data : [];
  if (matches.length > 1) {
    throw identityError(
      IDENTITY_AMBIGUOUS,
      `More than one cloud user is named ${username}. The activity was kept and was not discarded.`
    );
  }
  if (matches.length === 0) {
    throw identityError(
      IDENTITY_MISSING,
      `No cloud user is named ${username}. The activity was kept. The password was not copied.`
    );
  }

  const cloudUserId = matches[0].id;
  if (stored.rows[0]) {
    if (stored.rows[0].cloud_user_id !== cloudUserId) {
      throw identityError(
        IDENTITY_CHANGED,
        `Cloud identity for ${username} is already ${stored.rows[0].cloud_user_id}. Refusing to retarget it to ${cloudUserId}. The activity was kept.`
      );
    }
    return stored.rows[0].cloud_user_id;
  }

  await localDAL.pool.query(
    `INSERT INTO user_cloud_identity (local_user_id, cloud_user_id, username)
     VALUES ($1, $2, $3)
     ON CONFLICT (local_user_id) DO NOTHING`,
    [localUserId, cloudUserId, username]
  );
  const confirmed = await localDAL.pool.query(
    'SELECT cloud_user_id FROM user_cloud_identity WHERE local_user_id = $1',
    [localUserId]
  );
  const stableId = confirmed.rows[0] && confirmed.rows[0].cloud_user_id;
  if (!stableId) {
    throw identityError(
      IDENTITY_MISSING,
      `Cloud identity for ${username} could not be stored. The activity was kept.`
    );
  }
  if (stableId !== cloudUserId) {
    throw identityError(
      IDENTITY_CHANGED,
      `Cloud identity for ${username} was recorded as ${stableId}. Refusing to retarget it to ${cloudUserId}. The activity was kept.`
    );
  }
  return stableId;
}

module.exports = {
  resolveCloudUserId,
  IDENTITY_MISSING,
  IDENTITY_AMBIGUOUS,
  IDENTITY_CHANGED,
};
