-- ============================================================================
-- Local Migration: 053_head_office_department_snapshots.sql
-- Description: Tracks idempotent historical department reconciliation snapshots
--              per (branch_id, installation_id, department_id) so existing local
--              departments whose prior outbox entries were skipped or purged can
--              be synchronized exactly once to Head Office without duplicate
--              records or fabricated event identities.
-- ============================================================================

CREATE TABLE IF NOT EXISTS head_office_department_snapshots (
    branch_id UUID NOT NULL,
    installation_id UUID NOT NULL,
    department_id UUID NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
    outbox_id BIGINT REFERENCES sync_outbox(id) ON DELETE SET NULL,
    operation_id UUID,
    snapshot_state VARCHAR(20) NOT NULL DEFAULT 'enqueued'
        CHECK (snapshot_state IN ('requeued', 'enqueued', 'pending')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (branch_id, installation_id, department_id)
);

CREATE INDEX IF NOT EXISTS idx_ho_dept_snapshots_branch_inst
    ON head_office_department_snapshots (branch_id, installation_id);
