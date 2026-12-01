-- Stable local-user to cloud-user identity map.
-- Activities keep the local user id. Cloud sync rewrites only the outbound
-- foreign key. Passwords are never stored here and never copied to the cloud.

CREATE TABLE IF NOT EXISTS user_cloud_identity (
    local_user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    cloud_user_id UUID NOT NULL,
    username TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT user_cloud_identity_username_key UNIQUE (username),
    CONSTRAINT user_cloud_identity_cloud_user_key UNIQUE (cloud_user_id)
);

COMMENT ON TABLE user_cloud_identity IS
    'Explicit map from a local users.id to the cloud users.id that shares the same username. Do not store passwords.';
