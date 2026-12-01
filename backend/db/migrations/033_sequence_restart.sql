-- Additive only: ticket history and existing issuance functions are unchanged.
CREATE TABLE IF NOT EXISTS qms_sequence_reset_requests (
 id UUID PRIMARY KEY,
 admin_id UUID NOT NULL,
 selection UUID[] NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 result JSONB NOT NULL
);
CREATE TABLE IF NOT EXISTS qms_sequence_reset_state (
 department_id UUID PRIMARY KEY REFERENCES departments(id),
 reset_at TIMESTAMPTZ NOT NULL,
 request_id UUID NOT NULL REFERENCES qms_sequence_reset_requests(id)
);
