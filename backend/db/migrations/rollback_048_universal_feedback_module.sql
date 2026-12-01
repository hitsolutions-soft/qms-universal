-- ============================================================================
-- Rollback Script: rollback_048_universal_feedback_module.sql
-- Non-destructive to legacy tickets, departments, dispensers, or v1 feedback.
-- ============================================================================

DROP TABLE IF EXISTS head_office_feedback_sync_state CASCADE;
DROP TABLE IF EXISTS feedback_answers CASCADE;
DROP TABLE IF EXISTS feedback_submissions CASCADE;

DROP TRIGGER IF EXISTS trg_prevent_published_question_mutation ON feedback_questions;
DROP FUNCTION IF EXISTS fn_prevent_published_question_mutation();
DROP TABLE IF EXISTS feedback_questions CASCADE;

ALTER TABLE feedback_questionnaires DROP CONSTRAINT IF EXISTS fk_fb_q_active_version;

DROP TRIGGER IF EXISTS trg_prevent_published_version_mutation ON feedback_questionnaire_versions;
DROP FUNCTION IF EXISTS fn_prevent_published_questionnaire_mutation();
DROP TABLE IF EXISTS feedback_questionnaire_versions CASCADE;
DROP TABLE IF EXISTS feedback_questionnaires CASCADE;

DROP TABLE IF EXISTS services CASCADE;

ALTER TABLE dispensers DROP CONSTRAINT IF EXISTS dispensers_device_mode_check;
ALTER TABLE dispensers DROP COLUMN IF EXISTS device_mode;
ALTER TABLE dispensers DROP COLUMN IF EXISTS feedback_settings;
ALTER TABLE system_settings DROP COLUMN IF EXISTS feedback_settings;

DELETE FROM schema_migrations WHERE filename IN ('048_universal_feedback_module.sql', '049_feedback_seed_and_legacy_backfill.sql');
