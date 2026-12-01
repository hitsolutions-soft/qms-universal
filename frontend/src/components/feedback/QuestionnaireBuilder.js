import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Plus,
  Copy,
  Save,
  Send,
  Trash2,
  ArrowUp,
  ArrowDown,
  Eye,
  EyeOff,
  Lock,
  Globe,
  Building2,
  CheckCircle2,
  AlertCircle,
  Edit3,
  Search,
  Smartphone,
  Tablet,
  MonitorSmartphone,
  QrCode,
  MessageSquareHeart
} from 'lucide-react';
import { feedbackService } from '../../services/feedbackService';
import FeedbackFormRenderer, { pickLocale, isRtl } from './FeedbackFormRenderer';

const QUESTION_TYPE_META = [
  { value: 'rating', label: 'Star Rating (1-5 / 1-10)' },
  { value: 'emoji', label: 'Emoji Sentiment (3 / 5)' },
  { value: 'multiple_choice', label: 'Multiple Choice (Single)' },
  { value: 'checkbox', label: 'Checkboxes (Multi-Select)' },
  { value: 'yes_no', label: 'Yes / No' },
  { value: 'numeric_scale', label: 'Numeric Scale (NPS / Likert)' },
  { value: 'free_text', label: 'Free Text Comment' }
];

function makeNewQuestion(type = 'rating', index = 1) {
  const key = `q_${type}_${Date.now().toString(36)}_${index}`;
  const base = {
    questionKey: key,
    questionType: type,
    displayOrder: index,
    isRequired: type === 'rating' || type === 'emoji',
    isEnabled: true,
    isLocked: false,
    isPrimaryScore: false,
    isComplaintTrigger: type === 'rating' || type === 'emoji',
    label: { en: '', ur: '' },
    helpText: { en: '', ur: '' },
    config: {}
  };
  if (type === 'rating') base.config = { maxStars: 5, complaintThreshold: 2 };
  if (type === 'emoji') base.config = { scale: 5, complaintThreshold: 2 };
  if (type === 'numeric_scale') base.config = { min: 0, max: 10, minLabel: { en: 'Not likely', ur: 'امکان نہیں' }, maxLabel: { en: 'Very likely', ur: 'بہت زیادہ امکان' } };
  if (type === 'yes_no') base.config = { positiveValue: true, yesLabel: { en: 'Yes', ur: 'جی ہاں' }, noLabel: { en: 'No', ur: 'نہیں' } };
  if (type === 'multiple_choice' || type === 'checkbox') {
    base.config = {
      options: [
        { key: 'option_1', labels: { en: 'Option 1', ur: 'آپشن 1' }, isComplaintTrigger: false },
        { key: 'option_2', labels: { en: 'Option 2', ur: 'آپشن 2' }, isComplaintTrigger: false }
      ]
    };
  }
  if (type === 'free_text') base.config = { maxLength: 500, placeholder: { en: 'Share details...', ur: 'تفصیل لکھیں...' }, isComplaintField: true };
  return base;
}

const QuestionnaireBuilder = ({ departments = [], services = [], onChanged, onOpenDeployments }) => {
  const [list, setList] = useState([]);
  const [feedbackDevices, setFeedbackDevices] = useState([]);
  const [assignedDeviceIds, setAssignedDeviceIds] = useState([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState('all'); // 'all' | 'published' | 'draft' | 'global'
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [draft, setDraft] = useState(null);
  const [previewLang, setPreviewLang] = useState('en');
  const [previewViewport, setPreviewViewport] = useState('kiosk'); // 'kiosk' | 'mobile'
  const [showPreview, setShowPreview] = useState(false);
  const [previewAnswers, setPreviewAnswers] = useState({});
  const [saving, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [savingDevices, setSavingDevices] = useState(false);
  const [banner, setBanner] = useState(null);

  const loadList = useCallback(async () => {
    setLoading(true);
    try {
      const [res, devRes] = await Promise.all([
        feedbackService.listQuestionnaires({ includeInactive: 'true' }),
        feedbackService.listFeedbackDevices().catch(() => ({ devices: [] }))
      ]);
      setList(res.questionnaires || []);
      setFeedbackDevices(devRes.devices || []);
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadList();
  }, [loadList]);

  const filteredList = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return list.filter((item) => {
      if (statusFilter === 'published' && !item.publishedVersionNumber) return false;
      if (statusFilter === 'draft' && item.publishedVersionNumber) return false;
      if (statusFilter === 'global' && item.scope !== 'global') return false;
      if (!q) return true;
      const titleEn = String(item.title?.en || '').toLowerCase();
      const titleUr = String(item.title?.ur || '').toLowerCase();
      const code = String(item.code || '').toLowerCase();
      return titleEn.includes(q) || titleUr.includes(q) || code.includes(q);
    });
  }, [list, searchTerm, statusFilter]);

  const openQuestionnaire = async (id) => {
    setSelectedId(id);
    setBanner(null);
    setPreviewAnswers({});
    try {
      const [res, devRes] = await Promise.all([
        feedbackService.getQuestionnaire(id),
        feedbackService.listFeedbackDevices().catch(() => ({ devices: feedbackDevices }))
      ]);
      const q = res.questionnaire;
      const latestDevices = devRes.devices || [];
      setFeedbackDevices(latestDevices);
      setAssignedDeviceIds(
        latestDevices
          .filter((d) => d.assignedQuestionnaireId === q.id)
          .map((d) => d.id)
      );
      setDetail(q);
      const editableSource = q.draftVersion || q.activeVersion || q.versions?.[0] || null;
      setDraft({
        title: { en: q.title?.en || '', ur: q.title?.ur || '' },
        description: { en: q.description?.en || '', ur: q.description?.ur || '' },
        welcomeText: { en: editableSource?.welcomeText?.en || '', ur: editableSource?.welcomeText?.ur || '' },
        thankYouText: { en: editableSource?.thankYouText?.en || '', ur: editableSource?.thankYouText?.ur || '' },
        supportedLanguages: q.supportedLanguages || ['en', 'ur'],
        defaultLanguage: q.defaultLanguage || 'en',
        channels: q.channels || ['qr', 'dispenser'],
        isDefault: Boolean(q.isDefault),
        isActive: q.isActive !== false,
        targetDepartmentIds: q.targetDepartmentIds || [],
        targetServiceIds: q.targetServiceIds || [],
        submissionRules: editableSource?.submissionRules || {
          allowAnonymous: true,
          requireTicketLink: false,
          allowMultiplePerTicket: false,
          ticketLinkWindowHours: 24,
          requireCompletedTicket: false,
          complaintScoreThreshold: 40,
          dispenserAutoResetSeconds: 6,
          dispenserInactivityTimeoutSeconds: 45,
          showDepartmentPickerWhenAnonymous: true,
          showServicePickerWhenAnonymous: false
        },
        questions: (editableSource?.questions || []).map((item) => ({ ...item }))
      });
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    }
  };

  const handleSaveDeviceAssignments = async () => {
    if (!detail) return;
    setSavingDevices(true);
    setBanner(null);
    try {
      await feedbackService.assignQuestionnaireDevices(detail.id, assignedDeviceIds);
      await loadList();
      if (onChanged) onChanged();
      setBanner({ type: 'success', text: `Updated feedback device assignment (${assignedDeviceIds.length} device(s)).` });
    } catch (err) {
      setBanner({ type: 'error', text: err.message || 'Failed to update device assignment.' });
    } finally {
      setSavingDevices(false);
    }
  };

  const handleCreateNew = async () => {
    setSaving(true);
    setBanner(null);
    try {
      const res = await feedbackService.createQuestionnaire({
        title: { en: 'New Branch Feedback Form', ur: 'نیا برانچ فیڈبیک فارم' },
        description: { en: 'Custom branch questionnaire', ur: 'برانچ کا خصوصی سوالنامہ' },
        welcomeText: { en: 'Please share your feedback', ur: 'براہ کرم اپنی رائے دیں' },
        thankYouText: { en: 'Thank you for your feedback!', ur: 'آپ کی رائے کا شکریہ!' },
        questions: [
          {
            ...makeNewQuestion('emoji', 1),
            questionKey: 'overall_satisfaction',
            isPrimaryScore: true,
            label: { en: 'How satisfied are you overall?', ur: 'آپ مجموعی طور پر کتنے مطمئن ہیں؟' }
          }
        ]
      });
      await loadList();
      if (res.questionnaire?.id) {
        await openQuestionnaire(res.questionnaire.id);
      }
      setBanner({ type: 'success', text: 'Created new branch draft questionnaire.' });
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleForkGlobal = async (templateId) => {
    setSaving(true);
    setBanner(null);
    try {
      const res = await feedbackService.forkGlobalTemplate(templateId, {});
      await loadList();
      if (res.questionnaire?.id) {
        await openQuestionnaire(res.questionnaire.id);
      }
      setBanner({ type: 'success', text: 'Forked global template into an editable branch questionnaire. Original template remains untouched.' });
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handleSaveDraft = async () => {
    if (!detail || !draft) return;
    setSaving(true);
    setBanner(null);
    try {
      const res = await feedbackService.saveDraft(detail.id, draft);
      if (feedbackDevices.length > 0) {
        await feedbackService.assignQuestionnaireDevices(detail.id, assignedDeviceIds).catch(() => {});
      }
      setDetail(res.questionnaire);
      await loadList();
      if (onChanged) onChanged();
      setBanner({ type: 'success', text: 'Draft saved. Preview in Kiosk/Mobile mode and publish when ready.' });
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  const handlePublish = async () => {
    if (!detail || !draft) return;
    setPublishing(true);
    setBanner(null);
    try {
      await feedbackService.saveDraft(detail.id, draft);
      const res = await feedbackService.publishQuestionnaire(detail.id);
      if (feedbackDevices.length > 0) {
        await feedbackService.assignQuestionnaireDevices(detail.id, assignedDeviceIds).catch(() => {});
      }
      setDetail(res.questionnaire);
      await loadList();
      if (onChanged) onChanged();
      setBanner({ type: 'success', text: `Published immutable Version v${res.questionnaire.publishedVersionNumber} live! Historical responses remain preserved.` });
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    } finally {
      setPublishing(false);
    }
  };

  const handleDeleteQuestionnaire = async (id) => {
    if (!window.confirm('Archive/remove this branch questionnaire? Historical submitted responses will be preserved.')) return;
    try {
      await feedbackService.updateQuestionnaireStatus(id, { isDeleted: true });
      if (selectedId === id) {
        setSelectedId(null);
        setDetail(null);
        setDraft(null);
      }
      await loadList();
      if (onChanged) onChanged();
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    }
  };

  const updateQuestion = (idx, patch) => {
    setDraft((prev) => {
      const nextQs = prev.questions.map((q, i) => (i === idx ? { ...q, ...patch } : q));
      return { ...prev, questions: nextQs };
    });
  };

  const moveQuestion = (idx, delta) => {
    setDraft((prev) => {
      const target = idx + delta;
      if (target < 0 || target >= prev.questions.length) return prev;
      const arr = [...prev.questions];
      const [item] = arr.splice(idx, 1);
      arr.splice(target, 0, item);
      return { ...prev, questions: arr.map((q, i) => ({ ...q, displayOrder: i + 1 })) };
    });
  };

  const removeQuestion = (idx) => {
    setDraft((prev) => ({
      ...prev,
      questions: prev.questions.filter((_, i) => i !== idx).map((q, i) => ({ ...q, displayOrder: i + 1 }))
    }));
  };

  const addQuestion = (type) => {
    setDraft((prev) => ({
      ...prev,
      questions: [...prev.questions, makeNewQuestion(type, prev.questions.length + 1)]
    }));
  };

  const isGlobalReadOnly = detail?.scope === 'global';

  return (
    <div className="fb-builder-layout">
      <aside className="fb-builder-sidebar">
        <div className="fb-builder-sidebar-head">
          <h3>Questionnaires ({list.length})</h3>
          <button type="button" className="fb-btn fb-btn-primary fb-btn-sm" onClick={handleCreateNew} disabled={saving}>
            <Plus size={15} /> New Form
          </button>
        </div>

        <div className="fb-sidebar-search">
          <Search size={14} />
          <input
            type="text"
            placeholder="Search forms..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            aria-label="Search questionnaires"
          />
        </div>

        <div className="fb-sidebar-filters" role="group" aria-label="Filter questionnaires">
          {[
            { key: 'all', label: 'All' },
            { key: 'published', label: 'Live' },
            { key: 'draft', label: 'Draft' },
            { key: 'global', label: 'Global' }
          ].map((f) => (
            <button
              key={f.key}
              type="button"
              className={statusFilter === f.key ? 'active' : ''}
              onClick={() => setStatusFilter(f.key)}
            >
              {f.label}
            </button>
          ))}
        </div>

        {loading ? (
          <div className="fb-muted" style={{ padding: '12px 0' }}>Loading questionnaires...</div>
        ) : filteredList.length === 0 ? (
          <div className="fb-empty-inline">No questionnaires match your filter.</div>
        ) : (
          <div className="fb-q-list">
            {filteredList.map((q) => (
              <div
                key={q.id}
                className={`fb-q-list-item ${selectedId === q.id ? 'active' : ''}`}
                onClick={() => openQuestionnaire(q.id)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') openQuestionnaire(q.id); }}
              >
                <div className="fb-q-item-top">
                  <span className={`fb-badge ${q.scope === 'global' ? 'fb-badge-global' : 'fb-badge-branch'}`}>
                    {q.scope === 'global' ? <><Globe size={11} /> Head Office</> : <><Building2 size={11} /> Branch</>}
                  </span>
                  {q.isDefault && <span className="fb-badge fb-badge-default">Default</span>}
                  {q.publishedVersionNumber ? (
                    <span className="fb-badge fb-badge-ver">Live v{q.publishedVersionNumber}</span>
                  ) : (
                    <span className="fb-badge fb-badge-draft">Draft</span>
                  )}
                  {q.isActive === false && <span className="fb-badge fb-badge-inactive">Paused</span>}
                </div>
                <div className="fb-q-item-title">{pickLocale(q.title, 'en') || q.code}</div>
                {q.title?.ur && <div className="fb-q-item-title-ur" dir="rtl">{q.title.ur}</div>}
                <div className="fb-q-item-meta">
                  <span>{q.responseCount || 0} responses</span>
                  <span>{(q.channels || []).join(' + ')}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </aside>

      <section className="fb-builder-editor">
        {banner && (
          <div className={`fb-banner fb-banner-${banner.type}`}>
            {banner.type === 'error' ? <AlertCircle size={16} /> : <CheckCircle2 size={16} />}
            <span>{banner.text}</span>
          </div>
        )}

        {!detail || !draft ? (
          <div className="fb-empty-state">
            <Edit3 size={42} />
            <h3>Select a Questionnaire or Create a New Form</h3>
            <p>Manage branch questionnaires, customize permitted Head Office templates, edit bilingual EN/UR translations, and publish immutable versions.</p>
          </div>
        ) : (
          <>
            <div className="fb-editor-toolbar">
              <div>
                <h3>{pickLocale(detail.title, 'en') || detail.code}</h3>
                <div className="fb-editor-sub">
                  Scope: <strong>{detail.scope === 'global' ? 'Head Office Global Template (Read-Only)' : 'Branch Questionnaire'}</strong>
                  {detail.publishedVersionNumber ? ` · Live: v${detail.publishedVersionNumber}` : ' · Unpublished Draft'}
                  {detail.draftVersionNumber && detail.draftVersionNumber !== detail.publishedVersionNumber ? ` · Pending Draft: v${detail.draftVersionNumber}` : ''}
                </div>
              </div>

              <div className="fb-editor-actions">
                <button type="button" className="fb-btn fb-btn-outline" onClick={() => setShowPreview((p) => !p)}>
                  {showPreview ? <EyeOff size={15} /> : <Eye size={15} />}
                  {showPreview ? 'Back to Editor' : 'Preview Kiosk & Mobile'}
                </button>

                {detail.publishedVersionNumber && onOpenDeployments && (
                  <button type="button" className="fb-btn fb-btn-outline" onClick={onOpenDeployments}>
                    <QrCode size={15} /> QR Poster &amp; Deploy
                  </button>
                )}

                {isGlobalReadOnly ? (
                  detail.allowBranchCustomization && (
                    <button type="button" className="fb-btn fb-btn-primary" onClick={() => handleForkGlobal(detail.id)} disabled={saving}>
                      <Copy size={15} /> Customize for Branch
                    </button>
                  )
                ) : (
                  <>
                    <button type="button" className="fb-btn fb-btn-outline" onClick={handleSaveDraft} disabled={saving}>
                      <Save size={15} /> {saving ? 'Saving...' : 'Save Draft'}
                    </button>
                    <button type="button" className="fb-btn fb-btn-primary" onClick={handlePublish} disabled={publishing}>
                      <Send size={15} /> {publishing ? 'Publishing...' : 'Publish Version'}
                    </button>
                    {!detail.isMandatory && (
                      <button type="button" className="fb-btn fb-btn-danger" onClick={() => handleDeleteQuestionnaire(detail.id)} title="Archive Questionnaire">
                        <Trash2 size={15} />
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>

            {showPreview ? (
              <div className="fb-preview-panel">
                <div className="fb-preview-bar">
                  <div className="fb-preview-viewport-toggle" role="group" aria-label="Preview Device">
                    <button
                      type="button"
                      className={previewViewport === 'kiosk' ? 'active' : ''}
                      onClick={() => setPreviewViewport('kiosk')}
                    >
                      <Tablet size={14} /> Touchscreen Kiosk / Tablet
                    </button>
                    <button
                      type="button"
                      className={previewViewport === 'mobile' ? 'active' : ''}
                      onClick={() => setPreviewViewport('mobile')}
                    >
                      <Smartphone size={14} /> Mobile QR Form
                    </button>
                  </div>

                  <div className="fb-lang-toggle-mini" role="group" aria-label="Preview Language">
                    {(draft.supportedLanguages || ['en', 'ur']).map((l) => (
                      <button key={l} type="button" className={previewLang === l ? 'active' : ''} onClick={() => setPreviewLang(l)}>
                        {l === 'en' ? 'English (LTR)' : (l === 'ur' ? 'اردو (RTL)' : l.toUpperCase())}
                      </button>
                    ))}
                  </div>
                </div>

                <div className={`fb-preview-stage ${previewViewport === 'mobile' ? 'is-mobile' : 'is-kiosk'}`}>
                  <div
                    className={`fb-preview-device-frame ${previewViewport === 'mobile' ? 'mobile' : 'kiosk'}`}
                    dir={isRtl(previewLang) ? 'rtl' : 'ltr'}
                  >
                    <div className="fb-preview-device-header">
                      <div className="fb-preview-brand-chip">
                        <MessageSquareHeart size={16} />
                        <span>{previewViewport === 'mobile' ? 'Smartphone Survey Preview' : 'Touchscreen Feedback Kiosk Preview'}</span>
                      </div>
                      <span className="fb-preview-lang-tag">{previewLang === 'ur' ? 'اردو' : 'EN'}</span>
                    </div>
                    <div className="fb-preview-hero">
                      <h4>{pickLocale(draft.title, previewLang) || 'Feedback Survey'}</h4>
                      <p>{pickLocale(draft.welcomeText, previewLang) || pickLocale(draft.description, previewLang) || 'Share your experience with us.'}</p>
                    </div>
                    <FeedbackFormRenderer
                      questions={draft.questions}
                      answers={previewAnswers}
                      onChange={setPreviewAnswers}
                      language={previewLang}
                      touchMode={previewViewport === 'kiosk'}
                    />
                  </div>
                </div>
              </div>
            ) : (
              <div className="fb-editor-body">
                {/* Form Metadata & Bilingual Titles */}
                <div className="fb-card">
                  <h4>1. Form Identity &amp; Bilingual Text</h4>
                  <div className="fb-grid-2">
                    <label className="fb-field">
                      <span>Title (English)</span>
                      <input
                        disabled={isGlobalReadOnly}
                        value={draft.title.en || ''}
                        onChange={(e) => setDraft({ ...draft, title: { ...draft.title, en: e.target.value } })}
                      />
                    </label>
                    <label className="fb-field">
                      <span>Title (Urdu / اردو)</span>
                      <input
                        dir="rtl"
                        disabled={isGlobalReadOnly}
                        value={draft.title.ur || ''}
                        onChange={(e) => setDraft({ ...draft, title: { ...draft.title, ur: e.target.value } })}
                      />
                    </label>
                    <label className="fb-field">
                      <span>Welcome Message (English)</span>
                      <input
                        disabled={isGlobalReadOnly}
                        value={draft.welcomeText.en || ''}
                        onChange={(e) => setDraft({ ...draft, welcomeText: { ...draft.welcomeText, en: e.target.value } })}
                      />
                    </label>
                    <label className="fb-field">
                      <span>Welcome Message (Urdu / اردو)</span>
                      <input
                        dir="rtl"
                        disabled={isGlobalReadOnly}
                        value={draft.welcomeText.ur || ''}
                        onChange={(e) => setDraft({ ...draft, welcomeText: { ...draft.welcomeText, ur: e.target.value } })}
                      />
                    </label>
                    <label className="fb-field">
                      <span>Thank You Message (English)</span>
                      <input
                        disabled={isGlobalReadOnly}
                        value={draft.thankYouText.en || ''}
                        onChange={(e) => setDraft({ ...draft, thankYouText: { ...draft.thankYouText, en: e.target.value } })}
                      />
                    </label>
                    <label className="fb-field">
                      <span>Thank You Message (Urdu / اردو)</span>
                      <input
                        dir="rtl"
                        disabled={isGlobalReadOnly}
                        value={draft.thankYouText.ur || ''}
                        onChange={(e) => setDraft({ ...draft, thankYouText: { ...draft.thankYouText, ur: e.target.value } })}
                      />
                    </label>
                  </div>

                  <div className="fb-inline-checks">
                    <label>
                      <input
                        type="checkbox"
                        disabled={isGlobalReadOnly}
                        checked={draft.channels.includes('qr')}
                        onChange={(e) => {
                          const set = new Set(draft.channels);
                          if (e.target.checked) set.add('qr'); else set.delete('qr');
                          setDraft({ ...draft, channels: Array.from(set) });
                        }}
                      />
                      Enable for Ticket QR
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        disabled={isGlobalReadOnly}
                        checked={draft.channels.includes('dispenser')}
                        onChange={(e) => {
                          const set = new Set(draft.channels);
                          if (e.target.checked) set.add('dispenser'); else set.delete('dispenser');
                          setDraft({ ...draft, channels: Array.from(set) });
                        }}
                      />
                      Enable for Feedback Dispenser
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        disabled={isGlobalReadOnly}
                        checked={draft.isDefault}
                        onChange={(e) => setDraft({ ...draft, isDefault: e.target.checked })}
                      />
                      Branch Default Form
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        disabled={isGlobalReadOnly}
                        checked={draft.isActive}
                        onChange={(e) => setDraft({ ...draft, isActive: e.target.checked })}
                      />
                      Active
                    </label>
                  </div>
                </div>

                {/* Targeting & Submission Rules */}
                <div className="fb-card">
                  <h4>2. Department / Service Targeting &amp; Submission Rules</h4>
                  <div className="fb-grid-2">
                    <label className="fb-field">
                      <span>Target Departments (leave unselected for all)</span>
                      <select
                        multiple
                        disabled={isGlobalReadOnly}
                        value={draft.targetDepartmentIds}
                        onChange={(e) => setDraft({
                          ...draft,
                          targetDepartmentIds: Array.from(e.target.selectedOptions).map((o) => o.value)
                        })}
                        style={{ minHeight: 84 }}
                      >
                        {departments.map((d) => (
                          <option key={d.id} value={d.id}>{d.name}</option>
                        ))}
                      </select>
                    </label>
                    <label className="fb-field">
                      <span>Target Services (optional)</span>
                      <select
                        multiple
                        disabled={isGlobalReadOnly}
                        value={draft.targetServiceIds}
                        onChange={(e) => setDraft({
                          ...draft,
                          targetServiceIds: Array.from(e.target.selectedOptions).map((o) => o.value)
                        })}
                        style={{ minHeight: 84 }}
                      >
                        {services.map((s) => (
                          <option key={s.id} value={s.id}>{s.departmentName ? `${s.departmentName} — ` : ''}{s.name}</option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {/* Assign to Dedicated Feedback Kiosk Devices */}
                  <div className="fb-device-assign-box">
                    <div className="fb-device-assign-head">
                      <div>
                        <strong><MonitorSmartphone size={14} style={{ verticalAlign: 'middle' }} /> Assigned Feedback Kiosk Devices</strong>
                        <span className="fb-muted" style={{ marginLeft: 8 }}>
                          Assign this questionnaire directly to specific touchscreen feedback kiosks (works for both Branch and Head Office templates).
                        </span>
                      </div>
                      {feedbackDevices.length > 0 && (
                        <button
                          type="button"
                          className="fb-btn fb-btn-outline fb-btn-xs"
                          onClick={handleSaveDeviceAssignments}
                          disabled={savingDevices}
                        >
                          {savingDevices ? 'Assigning...' : 'Apply Device Assignment'}
                        </button>
                      )}
                    </div>
                    {feedbackDevices.length === 0 ? (
                      <div className="fb-muted" style={{ fontSize: '0.82rem' }}>
                        No dedicated feedback kiosks registered yet. Register one under Dispensers → Kiosk Mode: Dedicated Feedback Kiosk, or deploy via QR Poster / Tablet Station.
                      </div>
                    ) : (
                      <div className="fb-device-check-grid">
                        {feedbackDevices.map((dev) => {
                          const checked = assignedDeviceIds.includes(dev.id);
                          return (
                            <label key={dev.id} className={`fb-device-check-pill ${checked ? 'selected' : ''}`}>
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    setAssignedDeviceIds((prev) => [...new Set([...prev, dev.id])]);
                                  } else {
                                    setAssignedDeviceIds((prev) => prev.filter((id) => id !== dev.id));
                                  }
                                }}
                              />
                              <span>
                                <strong>{dev.name}</strong> ({dev.dispenserId})
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div className="fb-rules-grid">
                    <label>
                      <input
                        type="checkbox"
                        disabled={isGlobalReadOnly}
                        checked={draft.submissionRules.allowAnonymous !== false}
                        onChange={(e) => setDraft({ ...draft, submissionRules: { ...draft.submissionRules, allowAnonymous: e.target.checked } })}
                      />
                      Allow Anonymous Feedback
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        disabled={isGlobalReadOnly}
                        checked={Boolean(draft.submissionRules.requireTicketLink)}
                        onChange={(e) => setDraft({ ...draft, submissionRules: { ...draft.submissionRules, requireTicketLink: e.target.checked } })}
                      />
                      Require Ticket Link
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        disabled={isGlobalReadOnly}
                        checked={Boolean(draft.submissionRules.allowMultiplePerTicket)}
                        onChange={(e) => setDraft({ ...draft, submissionRules: { ...draft.submissionRules, allowMultiplePerTicket: e.target.checked } })}
                      />
                      Allow Multiple Submissions per Ticket
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        disabled={isGlobalReadOnly}
                        checked={Boolean(draft.submissionRules.requireCompletedTicket)}
                        onChange={(e) => setDraft({ ...draft, submissionRules: { ...draft.submissionRules, requireCompletedTicket: e.target.checked } })}
                      />
                      Require Completed Ticket
                    </label>
                    <label className="fb-num-rule">
                      <span>Dispenser Auto-Reset (sec)</span>
                      <input
                        type="number"
                        min={3}
                        max={30}
                        disabled={isGlobalReadOnly}
                        value={draft.submissionRules.dispenserAutoResetSeconds ?? 6}
                        onChange={(e) => setDraft({ ...draft, submissionRules: { ...draft.submissionRules, dispenserAutoResetSeconds: Number(e.target.value) } })}
                      />
                    </label>
                    <label className="fb-num-rule">
                      <span>Complaint Score Threshold (0-100)</span>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        disabled={isGlobalReadOnly}
                        value={draft.submissionRules.complaintScoreThreshold ?? 40}
                        onChange={(e) => setDraft({ ...draft, submissionRules: { ...draft.submissionRules, complaintScoreThreshold: Number(e.target.value) } })}
                      />
                    </label>
                  </div>
                </div>

                {/* Questions Editor */}
                <div className="fb-card">
                  <div className="fb-card-head">
                    <h4>3. Questions ({draft.questions.length})</h4>
                    {!isGlobalReadOnly && (
                      <div className="fb-add-q-bar">
                        {QUESTION_TYPE_META.map((tm) => (
                          <button key={tm.value} type="button" className="fb-btn fb-btn-outline fb-btn-xs" onClick={() => addQuestion(tm.value)}>
                            + {tm.value.replace('_', ' ')}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="fb-q-cards">
                    {draft.questions.map((q, idx) => (
                      <div key={q.questionKey || idx} className={`fb-q-edit-card ${q.isEnabled === false ? 'disabled' : ''}`}>
                        <div className="fb-q-edit-head">
                          <span className="fb-q-num">#{idx + 1}</span>
                          <select
                            disabled={isGlobalReadOnly || q.isLocked}
                            value={q.questionType}
                            onChange={(e) => updateQuestion(idx, { questionType: e.target.value })}
                          >
                            {QUESTION_TYPE_META.map((tm) => (
                              <option key={tm.value} value={tm.value}>{tm.label}</option>
                            ))}
                          </select>
                          <input
                            className="fb-q-key-input"
                            disabled={isGlobalReadOnly || q.isLocked}
                            value={q.questionKey}
                            onChange={(e) => updateQuestion(idx, { questionKey: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })}
                            title="Logical Question Key (preserved across versions for trend analytics)"
                          />
                          {q.isLocked && <span className="fb-locked-pill"><Lock size={12} /> Head Office Mandatory</span>}
                          <div className="fb-q-order-btns">
                            {!isGlobalReadOnly && (
                              <>
                                <button type="button" onClick={() => moveQuestion(idx, -1)} disabled={idx === 0} title="Move Up"><ArrowUp size={14} /></button>
                                <button type="button" onClick={() => moveQuestion(idx, 1)} disabled={idx === draft.questions.length - 1} title="Move Down"><ArrowDown size={14} /></button>
                                {!q.isLocked && (
                                  <button type="button" className="danger" onClick={() => removeQuestion(idx)} title="Delete Question"><Trash2 size={14} /></button>
                                )}
                              </>
                            )}
                          </div>
                        </div>

                        <div className="fb-grid-2">
                          <label className="fb-field">
                            <span>Question Text (English)</span>
                            <input
                              disabled={isGlobalReadOnly}
                              value={q.label?.en || ''}
                              onChange={(e) => updateQuestion(idx, { label: { ...(q.label || {}), en: e.target.value } })}
                            />
                          </label>
                          <label className="fb-field">
                            <span>Question Text (Urdu / اردو)</span>
                            <input
                              dir="rtl"
                              disabled={isGlobalReadOnly}
                              value={q.label?.ur || ''}
                              onChange={(e) => updateQuestion(idx, { label: { ...(q.label || {}), ur: e.target.value } })}
                            />
                          </label>
                        </div>

                        <div className="fb-inline-checks">
                          <label>
                            <input
                              type="checkbox"
                              disabled={isGlobalReadOnly || q.isLocked}
                              checked={q.isEnabled !== false}
                              onChange={(e) => updateQuestion(idx, { isEnabled: e.target.checked })}
                            />
                            Enabled
                          </label>
                          <label>
                            <input
                              type="checkbox"
                              disabled={isGlobalReadOnly}
                              checked={Boolean(q.isRequired)}
                              onChange={(e) => updateQuestion(idx, { isRequired: e.target.checked })}
                            />
                            Mandatory
                          </label>
                          <label>
                            <input
                              type="checkbox"
                              disabled={isGlobalReadOnly}
                              checked={Boolean(q.isPrimaryScore)}
                              onChange={(e) => updateQuestion(idx, { isPrimaryScore: e.target.checked })}
                            />
                            Primary Satisfaction Metric
                          </label>
                          <label>
                            <input
                              type="checkbox"
                              disabled={isGlobalReadOnly}
                              checked={Boolean(q.isComplaintTrigger)}
                              onChange={(e) => updateQuestion(idx, { isComplaintTrigger: e.target.checked })}
                            />
                            Flag Low Score as Complaint
                          </label>
                        </div>

                        {(q.questionType === 'multiple_choice' || q.questionType === 'checkbox') && (
                          <div className="fb-options-editor">
                            <strong>Options:</strong>
                            {(q.config?.options || []).map((opt, optIdx) => (
                              <div key={opt.key || optIdx} className="fb-opt-row">
                                <input
                                  disabled={isGlobalReadOnly}
                                  placeholder="English label"
                                  value={opt.labels?.en || ''}
                                  onChange={(e) => {
                                    const nextOpts = (q.config?.options || []).map((o, i) => i === optIdx
                                      ? { ...o, labels: { ...(o.labels || {}), en: e.target.value } }
                                      : o);
                                    updateQuestion(idx, { config: { ...(q.config || {}), options: nextOpts } });
                                  }}
                                />
                                <input
                                  dir="rtl"
                                  disabled={isGlobalReadOnly}
                                  placeholder="اردو لیبل"
                                  value={opt.labels?.ur || ''}
                                  onChange={(e) => {
                                    const nextOpts = (q.config?.options || []).map((o, i) => i === optIdx
                                      ? { ...o, labels: { ...(o.labels || {}), ur: e.target.value } }
                                      : o);
                                    updateQuestion(idx, { config: { ...(q.config || {}), options: nextOpts } });
                                  }}
                                />
                                <label className="fb-opt-check">
                                  <input
                                    type="checkbox"
                                    disabled={isGlobalReadOnly}
                                    checked={Boolean(opt.isComplaintTrigger)}
                                    onChange={(e) => {
                                      const nextOpts = (q.config?.options || []).map((o, i) => i === optIdx
                                        ? { ...o, isComplaintTrigger: e.target.checked }
                                        : o);
                                      updateQuestion(idx, { config: { ...(q.config || {}), options: nextOpts } });
                                    }}
                                  />
                                  Complaint
                                </label>
                                {!isGlobalReadOnly && (
                                  <button
                                    type="button"
                                    className="fb-btn-icon-sm"
                                    onClick={() => {
                                      const nextOpts = (q.config?.options || []).filter((_, i) => i !== optIdx);
                                      updateQuestion(idx, { config: { ...(q.config || {}), options: nextOpts } });
                                    }}
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                )}
                              </div>
                            ))}
                            {!isGlobalReadOnly && (
                              <button
                                type="button"
                                className="fb-btn fb-btn-outline fb-btn-xs"
                                onClick={() => {
                                  const opts = q.config?.options || [];
                                  const nextKey = `opt_${opts.length + 1}_${Date.now().toString(36).slice(-3)}`;
                                  updateQuestion(idx, {
                                    config: {
                                      ...(q.config || {}),
                                      options: [...opts, { key: nextKey, labels: { en: '', ur: '' }, isComplaintTrigger: false }]
                                    }
                                  });
                                }}
                              >
                                + Add Option
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
};

export default QuestionnaireBuilder;
