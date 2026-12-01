-- ============================================================================
-- Rollback Script: rollback_049_feedback_seed_and_legacy_backfill.sql
-- Removes seeded default questionnaire and legacy backfill rows only.
-- ============================================================================

DELETE FROM feedback_submissions WHERE origin_source = 'legacy_v1';

DELETE FROM feedback_questionnaires
WHERE code IN ('default-service-feedback', 'legacy-quick-feedback-v1')
  AND NOT EXISTS (
    SELECT 1 FROM feedback_submissions s WHERE s.questionnaire_id = feedback_questionnaires.id
  );

DELETE FROM schema_migrations WHERE filename = '049_feedback_seed_and_legacy_backfill.sql';
