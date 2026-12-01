-- ============================================================================
-- Head Office Portal (Supabase) Migration: Universal Feedback Management Module
-- Target: Central Head Office Supabase PostgreSQL Database
-- Companion to Branch Local Migrations 048 & 049
-- ============================================================================

-- 1. Questionnaires (Head Office global templates + Branch replicated forms)
CREATE TABLE IF NOT EXISTS public.feedback_questionnaires (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    scope TEXT NOT NULL CHECK (scope IN ('global', 'branch')),
    branch_id UUID REFERENCES public.branches(id) ON DELETE CASCADE,
    code TEXT NOT NULL,
    parent_template_id UUID REFERENCES public.feedback_questionnaires(id) ON DELETE SET NULL,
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
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT ho_fb_q_scope_branch_check CHECK (
        (scope = 'global' AND branch_id IS NULL) OR
        (scope = 'branch' AND branch_id IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_ho_fb_q_scope_updated ON public.feedback_questionnaires (scope, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_ho_fb_q_branch ON public.feedback_questionnaires (branch_id) WHERE branch_id IS NOT NULL;

-- 2. Immutable Questionnaire Versions
CREATE TABLE IF NOT EXISTS public.feedback_questionnaire_versions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    questionnaire_id UUID NOT NULL REFERENCES public.feedback_questionnaires(id) ON DELETE RESTRICT,
    version_number INT NOT NULL CHECK (version_number >= 1),
    status TEXT NOT NULL CHECK (status IN ('draft', 'published', 'archived')),
    title JSONB NOT NULL DEFAULT '{}'::jsonb,
    welcome_text JSONB NOT NULL DEFAULT '{}'::jsonb,
    thank_you_text JSONB NOT NULL DEFAULT '{}'::jsonb,
    submission_rules JSONB NOT NULL DEFAULT '{}'::jsonb,
    schema_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    schema_checksum VARCHAR(64),
    published_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (questionnaire_id, version_number)
);

-- 3. Questions per Version
CREATE TABLE IF NOT EXISTS public.feedback_questions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    version_id UUID NOT NULL REFERENCES public.feedback_questionnaire_versions(id) ON DELETE CASCADE,
    question_key VARCHAR(80) NOT NULL,
    question_type TEXT NOT NULL CHECK (question_type IN (
        'rating', 'emoji', 'multiple_choice', 'checkbox', 'yes_no', 'numeric_scale', 'free_text'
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
    UNIQUE (version_id, question_key)
);

-- 4. Consolidated Multi-Branch Feedback Submissions (Dispenser Push + Cloud QR)
CREATE TABLE IF NOT EXISTS public.feedback_submissions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    questionnaire_id UUID NOT NULL REFERENCES public.feedback_questionnaires(id) ON DELETE RESTRICT,
    questionnaire_version_id UUID NOT NULL REFERENCES public.feedback_questionnaire_versions(id) ON DELETE RESTRICT,
    ticket_id UUID,
    ticket_number_snapshot VARCHAR(30),
    department_id UUID,
    department_name_snapshot TEXT,
    service_id UUID,
    service_name_snapshot TEXT,
    dispenser_id UUID,
    channel TEXT NOT NULL CHECK (channel IN ('qr', 'dispenser')),
    origin_source TEXT NOT NULL CHECK (origin_source IN ('branch_dispenser', 'cloud_qr', 'legacy_v1')),
    is_anonymous BOOLEAN NOT NULL DEFAULT TRUE,
    language VARCHAR(10) NOT NULL DEFAULT 'en',
    overall_score NUMERIC(5,2),
    rating_equivalent NUMERIC(3,2),
    is_complaint BOOLEAN NOT NULL DEFAULT FALSE,
    complaint_reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
    complaint_status TEXT NOT NULL DEFAULT 'none' CHECK (complaint_status IN ('none', 'open', 'reviewed', 'resolved')),
    resolution_notes TEXT,
    resolved_at TIMESTAMPTZ,
    idempotency_key UUID NOT NULL UNIQUE,
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ho_fb_sub_branch_date ON public.feedback_submissions (branch_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_ho_fb_sub_pull_qr ON public.feedback_submissions (branch_id, created_at ASC) WHERE origin_source = 'cloud_qr';
CREATE INDEX IF NOT EXISTS idx_ho_fb_sub_ticket_q ON public.feedback_submissions (branch_id, ticket_id, questionnaire_id) WHERE ticket_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ho_fb_sub_complaints ON public.feedback_submissions (branch_id, complaint_status, submitted_at DESC) WHERE is_complaint = TRUE;

-- 5. Consolidated Feedback Answers
CREATE TABLE IF NOT EXISTS public.feedback_answers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    submission_id UUID NOT NULL REFERENCES public.feedback_submissions(id) ON DELETE CASCADE,
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    question_id UUID,
    question_key VARCHAR(80) NOT NULL,
    question_type TEXT NOT NULL,
    question_label_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    numeric_value NUMERIC(10,2),
    normalized_score NUMERIC(5,2),
    boolean_value BOOLEAN,
    option_values JSONB,
    text_value TEXT,
    is_complaint_flag BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ho_fb_ans_sub ON public.feedback_answers (submission_id);
CREATE INDEX IF NOT EXISTS idx_ho_fb_ans_branch_qkey ON public.feedback_answers (branch_id, question_key, created_at DESC);

-- 6. Daily Consolidated Rollup Table (Fast Cross-Branch Dashboards)
CREATE TABLE IF NOT EXISTS public.feedback_daily_summaries (
    branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
    summary_date DATE NOT NULL,
    department_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
    service_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
    questionnaire_id UUID NOT NULL,
    channel TEXT NOT NULL,
    total_responses INT NOT NULL DEFAULT 0,
    score_sum NUMERIC(12,2) NOT NULL DEFAULT 0,
    scored_responses INT NOT NULL DEFAULT 0,
    total_complaints INT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (branch_id, summary_date, department_id, service_id, questionnaire_id, channel)
);

-- 7. Strict Row-Level Security (RLS)
-- Public anon users have ZERO direct table read/write access; all QR traffic goes via Edge Functions.
ALTER TABLE public.feedback_questionnaires ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feedback_questionnaire_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feedback_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feedback_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feedback_answers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feedback_daily_summaries ENABLE ROW LEVEL SECURITY;

-- Example Head Office authenticated policies (adapt to portal's existing user_branch_roles helper):
-- Super Admins: full access to global templates and read across all branches.
-- Branch Portal Users: read global templates + own branch submissions/summaries only.
CREATE POLICY ho_fb_sub_authenticated_read ON public.feedback_submissions
    FOR SELECT TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.portal_users pu
            WHERE pu.id = auth.uid()
              AND (pu.role = 'super_admin' OR pu.branch_id = feedback_submissions.branch_id)
        )
    );

CREATE POLICY ho_fb_ans_authenticated_read ON public.feedback_answers
    FOR SELECT TO authenticated
    USING (
        EXISTS (
            SELECT 1 FROM public.portal_users pu
            WHERE pu.id = auth.uid()
              AND (pu.role = 'super_admin' OR pu.branch_id = feedback_answers.branch_id)
        )
    );
