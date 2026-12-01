-- ============================================================================
-- Local Migration: 049_feedback_seed_and_legacy_backfill.sql
-- Description:
--   1. Seeds a default universal bilingual (EN/UR) questionnaire if none exists.
--   2. Idempotently backfills any legacy Phase 06 `feedback` rows into
--      `feedback_submissions` + `feedback_answers` under an archived legacy v1
--      questionnaire so historical data appears seamlessly in the new dashboard.
-- ============================================================================

DO $$
DECLARE
    v_branch_uuid UUID;
    v_default_q_id UUID;
    v_default_v_id UUID;
    v_legacy_q_id UUID;
    v_legacy_v_id UUID;
    v_legacy_rating_qid UUID;
    v_legacy_cat_qid UUID;
    v_legacy_comment_qid UUID;
    v_has_any_active BOOLEAN;
    v_has_legacy_rows BOOLEAN := FALSE;
    v_rec RECORD;
    v_sub_id UUID;
    v_norm_score NUMERIC(5,2);
    v_is_complaint BOOLEAN;
BEGIN
    -- Resolve local branch identity if established; fallback deterministic sentinel only for pre-setup seed
    SELECT branch_uuid INTO v_branch_uuid FROM system_settings WHERE branch_uuid IS NOT NULL LIMIT 1;
    IF v_branch_uuid IS NULL THEN
        SELECT branch_uuid INTO v_branch_uuid FROM head_office_config WHERE branch_uuid IS NOT NULL LIMIT 1;
    END IF;
    IF v_branch_uuid IS NULL THEN
        v_branch_uuid := '00000000-0000-0000-0000-000000000000'::uuid;
    END IF;

    -- ------------------------------------------------------------------------
    -- 1. Seed Default Universal Bilingual Starter Questionnaire (if none exists)
    -- ------------------------------------------------------------------------
    SELECT EXISTS (
        SELECT 1 FROM feedback_questionnaires WHERE is_deleted = FALSE
    ) INTO v_has_any_active;

    IF NOT v_has_any_active THEN
        INSERT INTO feedback_questionnaires (
            scope,
            owner_branch_id,
            code,
            allow_branch_customization,
            is_mandatory,
            is_default,
            is_active,
            organization_profile,
            default_language,
            supported_languages,
            title,
            description,
            channels
        ) VALUES (
            'branch',
            NULLIF(v_branch_uuid, '00000000-0000-0000-0000-000000000000'::uuid),
            'default-service-feedback',
            TRUE,
            FALSE,
            TRUE,
            TRUE,
            'universal',
            'en',
            ARRAY['en', 'ur']::TEXT[],
            '{"en": "Service Experience Feedback", "ur": "سروس کے تجربے کے بارے میں رائے"}'::jsonb,
            '{"en": "Help us improve our service quality by sharing your quick feedback.", "ur": "اپنی قیمتی رائے دے کر ہماری خدمات کو بہتر بنانے میں مدد کریں۔"}'::jsonb,
            ARRAY['qr', 'dispenser']::TEXT[]
        )
        RETURNING id INTO v_default_q_id;

        INSERT INTO feedback_questionnaire_versions (
            questionnaire_id,
            version_number,
            status,
            title,
            welcome_text,
            thank_you_text,
            submission_rules,
            schema_snapshot
        ) VALUES (
            v_default_q_id,
            1,
            'draft',
            '{"en": "Service Experience Feedback", "ur": "سروس کے تجربے کے بارے میں رائے"}'::jsonb,
            '{"en": "How was your experience today?", "ur": "آج آپ کا تجربہ کیسا رہا؟"}'::jsonb,
            '{"en": "Thank you for your valuable feedback!", "ur": "آپ کی قیمتی رائے کا شکریہ!"}'::jsonb,
            '{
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
            '{}'::jsonb
        )
        RETURNING id INTO v_default_v_id;

        INSERT INTO feedback_questions (
            version_id, question_key, question_type, display_order,
            is_required, is_enabled, is_locked, is_primary_score, is_complaint_trigger,
            label, help_text, config
        ) VALUES
        (
            v_default_v_id, 'overall_experience', 'emoji', 1,
            TRUE, TRUE, FALSE, TRUE, TRUE,
            '{"en": "How satisfied are you with our overall service?", "ur": "آپ ہماری مجموعی سروس سے کتنے مطمئن ہیں؟"}'::jsonb,
            '{"en": "Tap an expression to rate your experience", "ur": "اپنے تجربے کی درجہ بندی کے لیے انتخاب کریں"}'::jsonb,
            '{"scale": 5, "complaintThreshold": 2}'::jsonb
        ),
        (
            v_default_v_id, 'staff_courtesy', 'rating', 2,
            TRUE, TRUE, FALSE, FALSE, TRUE,
            '{"en": "Staff courtesy and helpfulness", "ur": "عملے کا رویہ اور تعاون"}'::jsonb,
            '{"en": "Rate from 1 to 5 stars", "ur": "1 سے 5 ستاروں تک درجہ دیں"}'::jsonb,
            '{"maxStars": 5, "complaintThreshold": 2}'::jsonb
        ),
        (
            v_default_v_id, 'waiting_time_fair', 'yes_no', 3,
            FALSE, TRUE, FALSE, FALSE, FALSE,
            '{"en": "Was your waiting time reasonable?", "ur": "کیا انتظار کا وقت مناسب تھا؟"}'::jsonb,
            '{}'::jsonb,
            '{"positiveValue": true, "yesLabel": {"en": "Yes", "ur": "جی ہاں"}, "noLabel": {"en": "No", "ur": "نہیں"}}'::jsonb
        ),
        (
            v_default_v_id, 'improvement_areas', 'checkbox', 4,
            FALSE, TRUE, FALSE, FALSE, FALSE,
            '{"en": "Which areas could we improve?", "ur": "کن شعبوں میں بہتری کی گنجائش ہے؟"}'::jsonb,
            '{"en": "Select all that apply", "ur": "متعلقہ نکات منتخب کریں"}'::jsonb,
            '{
                "options": [
                    {"key": "waiting_time", "labels": {"en": "Waiting Time", "ur": "انتظار کا وقت"}, "isComplaintTrigger": true},
                    {"key": "staff_behavior", "labels": {"en": "Staff Behavior", "ur": "عملے کا رویہ"}, "isComplaintTrigger": true},
                    {"key": "service_quality", "labels": {"en": "Service Quality", "ur": "خدمات کا معیار"}},
                    {"key": "facilities", "labels": {"en": "Cleanliness & Facilities", "ur": "صفائی اور سہولیات"}},
                    {"key": "information_clarity", "labels": {"en": "Guidance & Signage", "ur": "رہنمائی اور معلومات"}}
                ]
            }'::jsonb
        ),
        (
            v_default_v_id, 'comments', 'free_text', 5,
            FALSE, TRUE, FALSE, FALSE, FALSE,
            '{"en": "Additional comments or suggestions (optional)", "ur": "مزید تبصرے یا تجاویز (اختیاری)"}'::jsonb,
            '{"en": "Please do not include personal phone numbers or ID numbers", "ur": "براہ کرم اپنا فون نمبر یا شناختی کارڈ نمبر نہ لکھیں"}'::jsonb,
            '{"maxLength": 500, "isComplaintField": true}'::jsonb
        );

        -- Freeze snapshot and publish v1
        UPDATE feedback_questionnaire_versions
        SET status = 'published',
            published_at = NOW(),
            schema_snapshot = jsonb_build_object(
                'versionNumber', 1,
                'questions', (
                    SELECT COALESCE(jsonb_agg(
                        jsonb_build_object(
                            'id', q.id,
                            'questionKey', q.question_key,
                            'questionType', q.question_type,
                            'displayOrder', q.display_order,
                            'isRequired', q.is_required,
                            'isEnabled', q.is_enabled,
                            'isLocked', q.is_locked,
                            'isPrimaryScore', q.is_primary_score,
                            'isComplaintTrigger', q.is_complaint_trigger,
                            'label', q.label,
                            'helpText', q.help_text,
                            'config', q.config
                        ) ORDER BY q.display_order ASC
                    ), '[]'::jsonb)
                    FROM feedback_questions q
                    WHERE q.version_id = v_default_v_id
                )
            )
        WHERE id = v_default_v_id;

        UPDATE feedback_questionnaires
        SET active_version_id = v_default_v_id
        WHERE id = v_default_q_id;
    END IF;

    -- ------------------------------------------------------------------------
    -- 2. Backfill Legacy Phase 06 `feedback` Table Rows (if table & rows exist)
    -- ------------------------------------------------------------------------
    IF EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'feedback'
    ) THEN
        EXECUTE 'SELECT EXISTS (SELECT 1 FROM feedback LIMIT 1)' INTO v_has_legacy_rows;
    END IF;

    IF v_has_legacy_rows THEN
        SELECT id INTO v_legacy_q_id
        FROM feedback_questionnaires
        WHERE scope = 'branch' AND LOWER(code) = 'legacy-quick-feedback-v1'
        LIMIT 1;

        IF v_legacy_q_id IS NULL THEN
            INSERT INTO feedback_questionnaires (
                scope, owner_branch_id, code, allow_branch_customization, is_mandatory,
                is_default, is_active, is_deleted, organization_profile, default_language,
                supported_languages, title, description, channels
            ) VALUES (
                'branch',
                NULLIF(v_branch_uuid, '00000000-0000-0000-0000-000000000000'::uuid),
                'legacy-quick-feedback-v1',
                FALSE, FALSE, FALSE, FALSE, FALSE, 'universal', 'en',
                ARRAY['en', 'ur']::TEXT[],
                '{"en": "Legacy Quick Feedback (v1)", "ur": "سابقہ فوری رائے (ورژن 1)"}'::jsonb,
                '{"en": "Archived historical records migrated from v1 feedback table.", "ur": "ورژن 1 سے منتقل شدہ تاریخی ریکارڈز۔"}'::jsonb,
                ARRAY['qr', 'dispenser']::TEXT[]
            )
            RETURNING id INTO v_legacy_q_id;

            INSERT INTO feedback_questionnaire_versions (
                questionnaire_id, version_number, status, title, welcome_text, thank_you_text, schema_snapshot
            ) VALUES (
                v_legacy_q_id, 1, 'draft',
                '{"en": "Legacy Quick Feedback (v1)", "ur": "سابقہ فوری رائے (ورژن 1)"}'::jsonb,
                '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
            )
            RETURNING id INTO v_legacy_v_id;

            INSERT INTO feedback_questions (
                version_id, question_key, question_type, display_order,
                is_required, is_enabled, is_primary_score, is_complaint_trigger, label, config
            ) VALUES (
                v_legacy_v_id, 'legacy_rating', 'rating', 1, TRUE, TRUE, TRUE, TRUE,
                '{"en": "Overall Rating", "ur": "مجموعی درجہ بندی"}'::jsonb,
                '{"maxStars": 5, "complaintThreshold": 2}'::jsonb
            ) RETURNING id INTO v_legacy_rating_qid;

            INSERT INTO feedback_questions (
                version_id, question_key, question_type, display_order,
                is_required, is_enabled, is_primary_score, is_complaint_trigger, label, config
            ) VALUES (
                v_legacy_v_id, 'legacy_categories', 'checkbox', 2, FALSE, TRUE, FALSE, FALSE,
                '{"en": "Feedback Categories", "ur": "رائے کے شعبے"}'::jsonb,
                '{"options":[]}'::jsonb
            ) RETURNING id INTO v_legacy_cat_qid;

            INSERT INTO feedback_questions (
                version_id, question_key, question_type, display_order,
                is_required, is_enabled, is_primary_score, is_complaint_trigger, label, config
            ) VALUES (
                v_legacy_v_id, 'legacy_comments', 'free_text', 3, FALSE, TRUE, FALSE, FALSE,
                '{"en": "Comments", "ur": "تبصرے"}'::jsonb,
                '{"maxLength": 500}'::jsonb
            ) RETURNING id INTO v_legacy_comment_qid;

            UPDATE feedback_questionnaire_versions
            SET status = 'published', published_at = NOW()
            WHERE id = v_legacy_v_id;

            UPDATE feedback_questionnaire_versions
            SET status = 'archived'
            WHERE id = v_legacy_v_id;

            UPDATE feedback_questionnaires
            SET active_version_id = v_legacy_v_id
            WHERE id = v_legacy_q_id;
        ELSE
            SELECT id INTO v_legacy_v_id
            FROM feedback_questionnaire_versions
            WHERE questionnaire_id = v_legacy_q_id
            ORDER BY version_number DESC
            LIMIT 1;
            SELECT id INTO v_legacy_rating_qid FROM feedback_questions WHERE version_id = v_legacy_v_id AND question_key = 'legacy_rating' LIMIT 1;
            SELECT id INTO v_legacy_cat_qid FROM feedback_questions WHERE version_id = v_legacy_v_id AND question_key = 'legacy_categories' LIMIT 1;
            SELECT id INTO v_legacy_comment_qid FROM feedback_questions WHERE version_id = v_legacy_v_id AND question_key = 'legacy_comments' LIMIT 1;
        END IF;

        FOR v_rec IN
            SELECT f.id, f.ticket_id, f.ticket_number, f.department_id, f.rating,
                   f.categories, f.comments, f.channel, f.dispenser_id,
                   f.idempotency_key, f.created_at,
                   d.name AS dept_name
            FROM feedback f
            LEFT JOIN departments d ON d.id = f.department_id
        LOOP
            v_norm_score := ROUND(((GREATEST(1, LEAST(5, v_rec.rating)) - 1.0) / 4.0) * 100.0, 2);
            v_is_complaint := (v_rec.rating <= 2);

            INSERT INTO feedback_submissions (
                branch_uuid,
                questionnaire_id,
                questionnaire_version_id,
                ticket_id,
                ticket_number_snapshot,
                department_id,
                department_name_snapshot,
                dispenser_id,
                channel,
                origin_source,
                is_anonymous,
                language,
                overall_score,
                rating_equivalent,
                is_complaint,
                complaint_reasons,
                complaint_status,
                idempotency_key,
                submitted_at,
                created_at
            ) VALUES (
                v_branch_uuid,
                v_legacy_q_id,
                v_legacy_v_id,
                v_rec.ticket_id,
                v_rec.ticket_number,
                v_rec.department_id,
                v_rec.dept_name,
                v_rec.dispenser_id,
                CASE WHEN LOWER(COALESCE(v_rec.channel, '')) LIKE '%qr%' THEN 'qr' ELSE 'dispenser' END,
                'legacy_v1',
                (v_rec.ticket_id IS NULL),
                'en',
                v_norm_score,
                GREATEST(1, LEAST(5, v_rec.rating))::NUMERIC(3,2),
                v_is_complaint,
                CASE WHEN v_is_complaint THEN '["low_rating"]'::jsonb ELSE '[]'::jsonb END,
                CASE WHEN v_is_complaint THEN 'open' ELSE 'none' END,
                v_rec.idempotency_key,
                v_rec.created_at,
                v_rec.created_at
            )
            ON CONFLICT (idempotency_key) DO NOTHING
            RETURNING id INTO v_sub_id;

            IF v_sub_id IS NOT NULL THEN
                INSERT INTO feedback_answers (
                    submission_id, question_id, question_key, question_type,
                    question_label_snapshot, numeric_value, normalized_score, is_complaint_flag, created_at
                ) VALUES (
                    v_sub_id, v_legacy_rating_qid, 'legacy_rating', 'rating',
                    '{"en": "Overall Rating", "ur": "مجموعی درجہ بندی"}'::jsonb,
                    v_rec.rating, v_norm_score, v_is_complaint, v_rec.created_at
                );

                IF v_rec.categories IS NOT NULL AND jsonb_typeof(v_rec.categories) = 'array' AND jsonb_array_length(v_rec.categories) > 0 THEN
                    INSERT INTO feedback_answers (
                        submission_id, question_id, question_key, question_type,
                        question_label_snapshot, option_values, created_at
                    ) VALUES (
                        v_sub_id, v_legacy_cat_qid, 'legacy_categories', 'checkbox',
                        '{"en": "Feedback Categories", "ur": "رائے کے شعبے"}'::jsonb,
                        v_rec.categories, v_rec.created_at
                    );
                END IF;

                IF v_rec.comments IS NOT NULL AND btrim(v_rec.comments) <> '' THEN
                    INSERT INTO feedback_answers (
                        submission_id, question_id, question_key, question_type,
                        question_label_snapshot, text_value, created_at
                    ) VALUES (
                        v_sub_id, v_legacy_comment_qid, 'legacy_comments', 'free_text',
                        '{"en": "Comments", "ur": "تبصرے"}'::jsonb,
                        v_rec.comments, v_rec.created_at
                    );
                END IF;
            END IF;
        END LOOP;
    END IF;
END $$;
