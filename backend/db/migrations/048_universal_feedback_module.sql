-- ============================================================================
-- Local Migration: 048_universal_feedback_module.sql
-- Description: QMS Universal — Feedback Management Module
--   1. Optional department-linked services catalog (`services`)
--   2. Dispenser device_mode ('ticket' | 'feedback' | 'hybrid') & feedback_settings
--   3. System settings feedback_settings JSONB (public HTTPS QR URL, org profile, languages)
--   4. Multi-level Questionnaires (`feedback_questionnaires`: global + branch)
--   5. Immutable Questionnaire Versions (`feedback_questionnaire_versions`) with DB guard trigger
--   6. Normalized Questions (`feedback_questions`) supporting all 7 question types
--   7. Unified Feedback Submissions (`feedback_submissions`) & Answers (`feedback_answers`)
--   8. Head Office pull-sync state (`head_office_feedback_sync_state`)
--   9. Preserves legacy `feedback` table (migration 043) intact for zero regression.
-- ============================================================================

-- 1. Optional Services Catalog (linked to departments for hospitals & multi-service orgs)
CREATE TABLE IF NOT EXISTS services (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hospital_id UUID REFERENCES hospitals(id) ON DELETE CASCADE,
    department_id UUID NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    code TEXT NOT NULL,
    labels JSONB NOT NULL DEFAULT '{}'::jsonb,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
    display_order INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_services_dept_code_active
    ON services (department_id, LOWER(code))
    WHERE is_deleted = FALSE;

CREATE INDEX IF NOT EXISTS idx_services_department_id
    ON services (department_id)
    WHERE is_deleted = FALSE;

DROP TRIGGER IF EXISTS trg_services_updated_at ON services;
CREATE TRIGGER trg_services_updated_at
    BEFORE UPDATE ON services
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_updated_at();

-- 2. Extend dispensers for dedicated touchscreen feedback kiosks (backward-compatible default 'ticket')
ALTER TABLE dispensers
    ADD COLUMN IF NOT EXISTS device_mode TEXT NOT NULL DEFAULT 'ticket',
    ADD COLUMN IF NOT EXISTS feedback_settings JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'dispensers_device_mode_check'
    ) THEN
        ALTER TABLE dispensers
            ADD CONSTRAINT dispensers_device_mode_check
            CHECK (device_mode IN ('ticket', 'feedback', 'hybrid'));
    END IF;
END $$;

-- 3. Extend system_settings with universal feedback configuration
ALTER TABLE system_settings
    ADD COLUMN IF NOT EXISTS feedback_settings JSONB NOT NULL DEFAULT '{
        "enabled": true,
        "publicBaseUrl": "",
        "qrMode": "unified_track_feedback",
        "organizationProfile": "universal",
        "defaultLanguage": "en",
        "supportedLanguages": ["en", "ur"],
        "qrFallbackToAnonymous": true,
        "defaultDispenserAutoResetSeconds": 6,
        "defaultDispenserInactivityTimeoutSeconds": 45
    }'::jsonb;

-- 4. Questionnaires (Head Office global templates & Branch-owned questionnaires/forks)
CREATE TABLE IF NOT EXISTS feedback_questionnaires (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    scope TEXT NOT NULL CHECK (scope IN ('global', 'branch')),
    owner_branch_id UUID,
    code TEXT NOT NULL,
    parent_template_id UUID REFERENCES feedback_questionnaires(id) ON DELETE SET NULL,
    parent_version_id UUID,
    allow_branch_customization BOOLEAN NOT NULL DEFAULT TRUE,
    is_mandatory BOOLEAN NOT NULL DEFAULT FALSE,
    is_default BOOLEAN NOT NULL DEFAULT FALSE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
    organization_profile TEXT NOT NULL DEFAULT 'universal',
    default_language VARCHAR(10) NOT NULL DEFAULT 'en',
    supported_languages TEXT[] NOT NULL DEFAULT ARRAY['en', 'ur']::TEXT[],
    title JSONB NOT NULL DEFAULT '{}'::jsonb,
    description JSONB NOT NULL DEFAULT '{}'::jsonb,
    channels TEXT[] NOT NULL DEFAULT ARRAY['qr', 'dispenser']::TEXT[],
    target_department_ids UUID[] NOT NULL DEFAULT '{}'::UUID[],
    target_service_ids UUID[] NOT NULL DEFAULT '{}'::UUID[],
    active_version_id UUID,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    source_updated_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT feedback_questionnaires_scope_owner_check CHECK (
        (scope = 'global' AND owner_branch_id IS NULL) OR
        (scope = 'branch')
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_fb_q_scope_code_active
    ON feedback_questionnaires (scope, LOWER(code))
    WHERE is_deleted = FALSE;

CREATE INDEX IF NOT EXISTS idx_fb_q_active_lookup
    ON feedback_questionnaires (is_active, is_deleted, scope, is_default);

DROP TRIGGER IF EXISTS trg_fb_questionnaires_updated_at ON feedback_questionnaires;
CREATE TRIGGER trg_fb_questionnaires_updated_at
    BEFORE UPDATE ON feedback_questionnaires
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_updated_at();

-- 5. Immutable Questionnaire Versions
CREATE TABLE IF NOT EXISTS feedback_questionnaire_versions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    questionnaire_id UUID NOT NULL REFERENCES feedback_questionnaires(id) ON DELETE RESTRICT,
    version_number INT NOT NULL CHECK (version_number >= 1),
    status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'archived')),
    title JSONB NOT NULL DEFAULT '{}'::jsonb,
    welcome_text JSONB NOT NULL DEFAULT '{}'::jsonb,
    thank_you_text JSONB NOT NULL DEFAULT '{}'::jsonb,
    submission_rules JSONB NOT NULL DEFAULT '{
        "allowAnonymous": true,
        "requireTicketLink": false,
        "allowMultiplePerTicket": false,
        "ticketLinkWindowHours": 24,
        "requireCompletedTicket": false,
        "complaintScoreThreshold": 40,
        "dispenserAutoResetSeconds": 6,
        "dispenserInactivityTimeoutSeconds": 45,
        "showDepartmentPickerWhenAnonymous": true,
        "showServicePickerWhenAnonymous": false,
        "stepByStep": false
    }'::jsonb,
    schema_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    schema_checksum VARCHAR(64),
    published_at TIMESTAMPTZ,
    published_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (questionnaire_id, version_number)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_fb_qv_single_draft
    ON feedback_questionnaire_versions (questionnaire_id)
    WHERE status = 'draft';

CREATE UNIQUE INDEX IF NOT EXISTS idx_fb_qv_single_published
    ON feedback_questionnaire_versions (questionnaire_id)
    WHERE status = 'published';

CREATE INDEX IF NOT EXISTS idx_fb_qv_questionnaire_status
    ON feedback_questionnaire_versions (questionnaire_id, status, version_number DESC);

DROP TRIGGER IF EXISTS trg_fb_qv_updated_at ON feedback_questionnaire_versions;
CREATE TRIGGER trg_fb_qv_updated_at
    BEFORE UPDATE ON feedback_questionnaire_versions
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_updated_at();

-- Add deferred FK from feedback_questionnaires.active_version_id -> feedback_questionnaire_versions.id
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'fk_fb_q_active_version'
    ) THEN
        ALTER TABLE feedback_questionnaires
            ADD CONSTRAINT fk_fb_q_active_version
            FOREIGN KEY (active_version_id)
            REFERENCES feedback_questionnaire_versions(id)
            ON DELETE SET NULL;
    END IF;
END $$;

-- Enforce immutability of published & archived questionnaire versions at DB level
CREATE OR REPLACE FUNCTION fn_prevent_published_questionnaire_mutation()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.status IN ('published', 'archived') THEN
        -- Allow strictly transitioning published -> archived when a newer version is published
        IF TG_OP = 'UPDATE'
           AND OLD.status = 'published'
           AND NEW.status = 'archived'
           AND NEW.questionnaire_id = OLD.questionnaire_id
           AND NEW.version_number = OLD.version_number
           AND NEW.schema_snapshot = OLD.schema_snapshot
           AND NEW.submission_rules = OLD.submission_rules
           AND NEW.title = OLD.title
           AND NEW.welcome_text = OLD.welcome_text
           AND NEW.thank_you_text = OLD.thank_you_text
           AND NEW.schema_checksum IS NOT DISTINCT FROM OLD.schema_checksum THEN
            RETURN NEW;
        END IF;

        RAISE EXCEPTION 'QUESTIONNAIRE_VERSION_IMMUTABLE: Published or archived questionnaire versions cannot be modified or deleted. Create a new draft version instead.'
            USING ERRCODE = '22000';
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_published_version_mutation ON feedback_questionnaire_versions;
CREATE TRIGGER trg_prevent_published_version_mutation
    BEFORE UPDATE OR DELETE ON feedback_questionnaire_versions
    FOR EACH ROW
    EXECUTE FUNCTION fn_prevent_published_questionnaire_mutation();

-- 6. Normalized Questions per Version (all 7 confirmed question types)
CREATE TABLE IF NOT EXISTS feedback_questions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    version_id UUID NOT NULL REFERENCES feedback_questionnaire_versions(id) ON DELETE CASCADE,
    question_key VARCHAR(80) NOT NULL,
    question_type TEXT NOT NULL CHECK (question_type IN (
        'rating',
        'emoji',
        'multiple_choice',
        'checkbox',
        'yes_no',
        'numeric_scale',
        'free_text'
    )),
    display_order INT NOT NULL DEFAULT 0,
    is_required BOOLEAN NOT NULL DEFAULT FALSE,
    is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    is_locked BOOLEAN NOT NULL DEFAULT FALSE,
    is_primary_score BOOLEAN NOT NULL DEFAULT FALSE,
    is_complaint_trigger BOOLEAN NOT NULL DEFAULT FALSE,
    label JSONB NOT NULL DEFAULT '{}'::jsonb,
    help_text JSONB NOT NULL DEFAULT '{}'::jsonb,
    config JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (version_id, question_key)
);

CREATE INDEX IF NOT EXISTS idx_fb_questions_version_order
    ON feedback_questions (version_id, display_order ASC);

DROP TRIGGER IF EXISTS trg_fb_questions_updated_at ON feedback_questions;
CREATE TRIGGER trg_fb_questions_updated_at
    BEFORE UPDATE ON feedback_questions
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_updated_at();

-- Prevent modifying/deleting questions belonging to published/archived versions
CREATE OR REPLACE FUNCTION fn_prevent_published_question_mutation()
RETURNS TRIGGER AS $$
DECLARE
    v_version_status TEXT;
    v_vid UUID;
BEGIN
    v_vid := CASE WHEN TG_OP = 'DELETE' THEN OLD.version_id ELSE NEW.version_id END;
    SELECT status INTO v_version_status
    FROM feedback_questionnaire_versions
    WHERE id = v_vid;

    IF v_version_status IN ('published', 'archived') THEN
        -- Allow initial cloud-pull insert of a published version's questions only when suppress_outbox = 'on'
        IF TG_OP = 'INSERT' AND current_setting('hospital_qms.allow_published_seed', true) = 'on' THEN
            RETURN NEW;
        END IF;
        RAISE EXCEPTION 'QUESTIONNAIRE_VERSION_IMMUTABLE: Cannot modify questions on a published or archived version.'
            USING ERRCODE = '22000';
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_published_question_mutation ON feedback_questions;
CREATE TRIGGER trg_prevent_published_question_mutation
    BEFORE INSERT OR UPDATE OR DELETE ON feedback_questions
    FOR EACH ROW
    EXECUTE FUNCTION fn_prevent_published_question_mutation();

-- 7. Unified Feedback Submissions (Dispenser + Pulled Cloud QR + Legacy Backfill)
CREATE TABLE IF NOT EXISTS feedback_submissions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    branch_uuid UUID NOT NULL,
    questionnaire_id UUID NOT NULL REFERENCES feedback_questionnaires(id) ON DELETE RESTRICT,
    questionnaire_version_id UUID NOT NULL REFERENCES feedback_questionnaire_versions(id) ON DELETE RESTRICT,
    ticket_id UUID REFERENCES tickets(id) ON DELETE SET NULL,
    ticket_number_snapshot VARCHAR(30),
    department_id UUID REFERENCES departments(id) ON DELETE SET NULL,
    department_name_snapshot TEXT,
    service_id UUID REFERENCES services(id) ON DELETE SET NULL,
    service_name_snapshot TEXT,
    dispenser_id UUID REFERENCES dispensers(id) ON DELETE SET NULL,
    channel TEXT NOT NULL CHECK (channel IN ('qr', 'dispenser')),
    origin_source TEXT NOT NULL DEFAULT 'branch_dispenser' CHECK (origin_source IN ('branch_dispenser', 'cloud_qr', 'legacy_v1')),
    is_anonymous BOOLEAN NOT NULL DEFAULT TRUE,
    language VARCHAR(10) NOT NULL DEFAULT 'en',
    overall_score NUMERIC(5,2),
    rating_equivalent NUMERIC(3,2),
    is_complaint BOOLEAN NOT NULL DEFAULT FALSE,
    complaint_reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
    complaint_status TEXT NOT NULL DEFAULT 'none' CHECK (complaint_status IN ('none', 'open', 'reviewed', 'resolved')),
    resolution_notes TEXT,
    resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMPTZ,
    idempotency_key UUID NOT NULL UNIQUE,
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_fb_sub_submitted_at
    ON feedback_submissions (submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_fb_sub_dept_date
    ON feedback_submissions (department_id, submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_fb_sub_service_date
    ON feedback_submissions (service_id, submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_fb_sub_questionnaire_date
    ON feedback_submissions (questionnaire_id, submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_fb_sub_channel_date
    ON feedback_submissions (channel, submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_fb_sub_ticket_q
    ON feedback_submissions (ticket_id, questionnaire_id)
    WHERE ticket_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fb_sub_complaints
    ON feedback_submissions (complaint_status, submitted_at DESC)
    WHERE is_complaint = TRUE;

DROP TRIGGER IF EXISTS trg_fb_submissions_updated_at ON feedback_submissions;
CREATE TRIGGER trg_fb_submissions_updated_at
    BEFORE UPDATE ON feedback_submissions
    FOR EACH ROW
    EXECUTE FUNCTION trigger_set_updated_at();

-- 8. Unified Feedback Answers (immutable question label snapshots for historical preservation)
CREATE TABLE IF NOT EXISTS feedback_answers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    submission_id UUID NOT NULL REFERENCES feedback_submissions(id) ON DELETE CASCADE,
    question_id UUID REFERENCES feedback_questions(id) ON DELETE RESTRICT,
    question_key VARCHAR(80) NOT NULL,
    question_type TEXT NOT NULL CHECK (question_type IN (
        'rating',
        'emoji',
        'multiple_choice',
        'checkbox',
        'yes_no',
        'numeric_scale',
        'free_text'
    )),
    question_label_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    numeric_value NUMERIC(10,2),
    normalized_score NUMERIC(5,2),
    boolean_value BOOLEAN,
    option_values JSONB,
    text_value TEXT,
    is_complaint_flag BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_fb_answers_submission
    ON feedback_answers (submission_id);

CREATE INDEX IF NOT EXISTS idx_fb_answers_qkey_date
    ON feedback_answers (question_key, created_at DESC);

-- 9. Head Office Cloud-to-Branch Pull Sync State
CREATE TABLE IF NOT EXISTS head_office_feedback_sync_state (
    id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    last_templates_sync_at TIMESTAMPTZ,
    last_templates_cursor TEXT,
    last_qr_feedback_sync_at TIMESTAMPTZ,
    last_qr_feedback_cursor TEXT,
    last_error TEXT,
    total_templates_synced BIGINT NOT NULL DEFAULT 0,
    total_qr_submissions_pulled BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO head_office_feedback_sync_state (id) VALUES (1) ON CONFLICT DO NOTHING;
