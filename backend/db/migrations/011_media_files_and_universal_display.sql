-- ============================================================================
-- Local Migration: 011_media_files_and_universal_display.sql
-- Description: Media storage metadata table & Universal Display layout support
-- ============================================================================

CREATE TABLE IF NOT EXISTS media_files (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    filename TEXT NOT NULL UNIQUE,
    original_filename TEXT NOT NULL,
    storage_path TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    file_size BIGINT NOT NULL,
    duration NUMERIC(10, 2) NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('uploading', 'ready', 'failed', 'rejected')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    is_deleted BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_media_files_status ON media_files(status) WHERE is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_media_files_created_at ON media_files(created_at DESC);

-- Expand displays.type check constraint to safely permit 'universal' alongside existing types
DO $$
BEGIN
    ALTER TABLE displays DROP CONSTRAINT IF EXISTS displays_type_check;
    ALTER TABLE displays ADD CONSTRAINT displays_type_check CHECK (type IN ('waiting', 'counter', 'department', 'central', 'universal'));
EXCEPTION
    WHEN OTHERS THEN
        NULL;
END $$;
