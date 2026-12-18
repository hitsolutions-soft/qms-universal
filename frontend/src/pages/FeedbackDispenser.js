import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import {
  MessageSquareHeart,
  Ticket,
  Globe,
  CheckCircle2,
  ArrowLeft,
  ArrowRight,
  Maximize2,
  Minimize2,
  AlertCircle,
  Loader2,
  Send,
  Building2,
  WifiOff,
  Sparkles,
  FileText,
  ChevronRight,
  ChevronLeft,
  Search
} from 'lucide-react';
import { feedbackService } from '../services/feedbackService';
import FeedbackFormRenderer, { pickLocale, isRtl } from '../components/feedback/FeedbackFormRenderer';
import '../styles/FeedbackDispenser.css';

function createUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

const OFFLINE_QUEUE_KEY = 'qms_feedback_offline_queue_v1';

function readOfflineQueue() {
  try {
    const raw = localStorage.getItem(OFFLINE_QUEUE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function writeOfflineQueue(items) {
  try {
    localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(items.slice(-25)));
  } catch (_) {}
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INTERNAL_DEPT_PATTERNS = [
  /^ZZ_/i,
  /^(?:TEST|FIXTURE|CONCURRENCY|STRESS|SYNTHETIC|SMOKE|TMP|TEMP|SEED_TEST|DEBUG|INTERNAL)_/i,
  /_CONCURRENCY_/i,
  /_SEQ_RESET_/i,
  /_FIXTURE_/i,
  /^[A-Z0-9]+(?:_[A-Z0-9]+)*_\d{10,}(?:_[0-9a-f]{4,})?$/i
];

function isInternalDepartmentLabel(value) {
  if (typeof value !== 'string') return true;
  const trimmed = value.trim();
  if (!trimmed || UUID_RE.test(trimmed)) return true;
  return INTERNAL_DEPT_PATTERNS.some((re) => re.test(trimmed));
}

function getDepartmentDisplayName(dept, language = 'en') {
  if (!dept || typeof dept !== 'object') return '';
  const localized = pickLocale(dept.labels, language);
  const candidates = [localized, dept.displayName, dept.name];
  for (const c of candidates) {
    if (typeof c === 'string') {
      const clean = c.replace(/\s+/g, ' ').trim();
      if (clean && !isInternalDepartmentLabel(clean)) return clean;
    }
  }
  return '';
}

const UI_STRINGS = {
  en: {
    welcomeBadge: 'Customer Experience Survey',
    welcomeTitle: 'We Value Your Feedback',
    welcomeSubtitle: 'Take a quick moment to share your experience and help us serve you better.',
    startFeedback: 'Start Feedback',
    linkTicket: 'Link an Existing Ticket # (Optional)',
    ticketPlaceholder: 'e.g. A042',
    verifyTicket: 'Continue with Ticket',
    selectDepartment: 'Which department did you visit?',
    allDepartmentsHint: 'Tap a department below to begin your survey',
    deptStepBadge: 'Step 1 of 2',
    departmentsCount: 'departments',
    deptSearchPlaceholder: 'Search departments...',
    deptServicesLabel: 'services',
    deptServiceSingle: 'service',
    deptNoMatch: 'No departments match your search.',
    deptEmptyTitle: 'No departments are currently listed',
    deptEmptyHint: 'You can still share general feedback about your visit today.',
    continueGeneralFeedback: 'Continue with General Feedback',
    selectFormLabel: 'Select Questionnaire',
    back: 'Back',
    submit: 'Submit Feedback',
    submitting: 'Submitting...',
    thankYouTitle: 'Thank You!',
    thankYouDefault: 'Your feedback has been recorded. We truly appreciate your time.',
    offlineSavedNote: 'Saved offline on this device — will sync automatically when reconnected.',
    returningIn: 'Returning to welcome screen in',
    seconds: 's',
    doneNow: 'Start New Response',
    returnToTickets: 'Back to Tickets',
    skipTicket: 'Continue Anonymously',
    ticketLinkedBadge: 'Linked Ticket',
    progressLabel: 'Progress',
    requiredHint: 'Please complete all required questions highlighted below.',
    offlineBanner: 'Offline mode — submissions will be queued safely on this device.'
  },
  ur: {
    welcomeBadge: 'صارف کے تجربے کا سروے',
    welcomeTitle: 'آپ کی رائے ہمارے لیے اہم ہے',
    welcomeSubtitle: 'ہماری خدمات کو مزید بہتر بنانے کے لیے چند لمحے نکال کر اپنا تجربہ بیان کریں۔',
    startFeedback: 'رائے دینا شروع کریں',
    linkTicket: 'موجودہ ٹکٹ نمبر منسلک کریں (اختیاری)',
    ticketPlaceholder: 'مثلاً A042',
    verifyTicket: 'ٹکٹ کے ساتھ جاری رکھیں',
    selectDepartment: 'آپ نے کس شعبے میں خدمت حاصل کی؟',
    allDepartmentsHint: 'سروے شروع کرنے کے لیے نیچے سے شعبہ منتخب کریں',
    deptStepBadge: 'مرحلہ 1 از 2',
    departmentsCount: 'شعبے',
    deptSearchPlaceholder: 'شعبہ تلاش کریں...',
    deptServicesLabel: 'خدمات',
    deptServiceSingle: 'خدمت',
    deptNoMatch: 'آپ کی تلاش کے مطابق کوئی شعبہ نہیں ملا۔',
    deptEmptyTitle: 'فی الحال کوئی شعبہ دستیاب نہیں ہے',
    deptEmptyHint: 'آپ اپنے آج کے تجربے کے بارے میں عمومی رائے دے سکتے ہیں۔',
    continueGeneralFeedback: 'عمومی رائے کے ساتھ جاری رکھیں',
    selectFormLabel: 'سوالنامہ منتخب کریں',
    back: 'واپس',
    submit: 'رائے جمع کروائیں',
    submitting: 'جمع ہو رہا ہے...',
    thankYouTitle: 'شکریہ!',
    thankYouDefault: 'آپ کی رائے کامیابی سے محفوظ کر لی گئی ہے۔ آپ کے وقت کا بے حد شکریہ۔',
    offlineSavedNote: 'آف لائن محفوظ کر لیا گیا ہے — کنکشن بحال ہونے پر خودکار طور پر سنک ہو جائے گا۔',
    returningIn: 'مرکزی اسکرین پر واپسی',
    seconds: 'سیکنڈ',
    doneNow: 'نئی رائے دیں',
    returnToTickets: 'ٹکٹ حاصل کریں',
    skipTicket: 'بغیر ٹکٹ جاری رکھیں',
    ticketLinkedBadge: 'منسلک ٹکٹ',
    progressLabel: 'پیش رفت',
    requiredHint: 'براہ کرم نیچے نشان زدہ تمام لازمی سوالات مکمل کریں۔',
    offlineBanner: 'آف لائن موڈ — آپ کی رائے محفوظ طریقے سے اس ڈیوائس پر قطار میں شامل کی جائے گی۔'
  }
};

/**
 * FeedbackDispenser — Dedicated Feedback-Only Customer Survey Experience.
 *
 * Supports two independent deployment modes with ZERO ticket generation,
 * ZERO printer settings, and ZERO queue controls:
 *  - mode="kiosk"   (Deployment A): Authenticated Touchscreen Feedback Kiosk (/feedback-kiosk/:dispenserId?)
 *  - mode="station" (Deployment C): Existing Screen / Tablet Feedback-Only URL (/feedback-station/:questionnaireId?)
 */
const FeedbackDispenser = ({ mode = 'kiosk', dispenserIdOverride = null, onReturnToTickets = null }) => {
  const { dispenserId: routeDispenserId, questionnaireId: routeQuestionnaireId } = useParams();
  const dispenserId = dispenserIdOverride || routeDispenserId || null;
  const [searchParams] = useSearchParams();
  const isStationMode = mode === 'station';

  const urlQuestionnaireId = routeQuestionnaireId || searchParams.get('questionnaireId') || null;
  const urlQuestionnaireCode = searchParams.get('q') || null;
  const urlDepartmentId = searchParams.get('departmentId') || null;
  const urlServiceId = searchParams.get('serviceId') || null;
  const urlLang = searchParams.get('lang') || null;

  const [loading, setLoading] = useState(true);
  const [config, setConfig] = useState(null);
  const [loadError, setLoadError] = useState(null);

  // Step state: 'welcome' | 'ticket' | 'department' | 'form' | 'thanks'
  const [step, setStep] = useState('welcome');
  const [language, setLanguage] = useState(() => (urlLang === 'ur' ? 'ur' : 'en'));
  const [ticketInput, setTicketInput] = useState('');
  const [ticketError, setTicketError] = useState(null);
  const [verifyingTicket, setVerifyingTicket] = useState(false);

  const [linkedTicket, setLinkedTicket] = useState(null);
  const [selectedDepartmentId, setSelectedDepartmentId] = useState(urlDepartmentId || null);
  const [selectedServiceId, setSelectedServiceId] = useState(urlServiceId || null);
  const [deptSearch, setDeptSearch] = useState('');
  const [selectedQuestionnaireId, setSelectedQuestionnaireId] = useState(urlQuestionnaireId || null);
  const [activeQuestionnaire, setActiveQuestionnaire] = useState(null);

  const [answers, setAnswers] = useState({});
  const [formErrors, setFormErrors] = useState({});
  const [submitError, setSubmitError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [savedOfflineNotice, setSavedOfflineNotice] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState(() => createUuid());
  const [countdown, setCountdown] = useState(6);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isOnline, setIsOnline] = useState(() => (typeof navigator !== 'undefined' ? navigator.onLine : true));
  const [queuedCount, setQueuedCount] = useState(() => readOfflineQueue().length);

  const inactivityTimerRef = useRef(null);
  const thanksTimerRef = useRef(null);

  const activeVersion = activeQuestionnaire?.activeVersion || null;
  const rules = useMemo(() => activeVersion?.submissionRules || {}, [activeVersion]);
  const dispFbSettings = useMemo(() => config?.dispenser?.feedbackSettings || {}, [config]);

  const autoResetSeconds = Number(
    dispFbSettings.autoResetSeconds ||
    rules.dispenserAutoResetSeconds ||
    config?.feedbackSettings?.defaultDispenserAutoResetSeconds ||
    6
  );
  const inactivityTimeoutSeconds = Number(
    dispFbSettings.inactivityTimeoutSeconds ||
    rules.dispenserInactivityTimeoutSeconds ||
    config?.feedbackSettings?.defaultDispenserInactivityTimeoutSeconds ||
    45
  );

  const allowTicketLinking = !isStationMode && dispFbSettings.allowTicketLink !== false;

  const t = UI_STRINGS[language] || UI_STRINGS.en;
  const rtl = isRtl(language);

  // Visitor-safe department catalog (never renders internal IDs, UUIDs, or concurrency keys)
  const visibleDepartments = useMemo(() => {
    const raw = Array.isArray(config?.departments) ? config.departments : [];
    const seen = new Set();
    const cleaned = [];
    for (const dept of raw) {
      if (!dept || !dept.id || seen.has(dept.id)) continue;
      const label = getDepartmentDisplayName(dept, language);
      if (!label) continue;
      seen.add(dept.id);
      cleaned.push({ ...dept, resolvedLabel: label });
    }
    return cleaned;
  }, [config, language]);

  const filteredDepartments = useMemo(() => {
    const q = deptSearch.trim().toLowerCase();
    if (!q) return visibleDepartments;
    return visibleDepartments.filter((dept) => {
      const labelMatch = dept.resolvedLabel.toLowerCase().includes(q);
      const enMatch = String(dept.name || '').toLowerCase().includes(q);
      const codeMatch = dept.code ? String(dept.code).toLowerCase().includes(q) : false;
      return labelMatch || enMatch || codeMatch;
    });
  }, [visibleDepartments, deptSearch]);

  const selectedDepartmentObj = useMemo(
    () => visibleDepartments.find((d) => d.id === selectedDepartmentId) || null,
    [visibleDepartments, selectedDepartmentId]
  );

  const flushOfflineQueue = useCallback(async () => {
    const queue = readOfflineQueue();
    if (queue.length === 0) return;
    const remaining = [];
    for (const item of queue) {
      try {
        if (item.mode === 'station') {
          await feedbackService.submitStationFeedback(item.payload);
        } else {
          await feedbackService.submitFeedback(item.payload);
        }
      } catch (err) {
        // Keep only transient network failures; drop 4xx validation rejects so queue never stalls
        const msg = String(err?.message || '');
        if (/network|fetch|timeout|failed to fetch|offline/i.test(msg)) {
          remaining.push(item);
        }
      }
    }
    writeOfflineQueue(remaining);
    setQueuedCount(remaining.length);
  }, []);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      flushOfflineQueue();
    };
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    if (navigator.onLine) flushOfflineQueue();
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [flushOfflineQueue]);

  const loadConfig = useCallback(async (opts = {}) => {
    const deptOverride = opts.departmentId !== undefined ? opts.departmentId : urlDepartmentId;
    const serviceOverride = opts.serviceId !== undefined ? opts.serviceId : urlServiceId;
    const qOverride = opts.questionnaireId !== undefined ? opts.questionnaireId : (selectedQuestionnaireId || urlQuestionnaireId);

    try {
      const params = {
        ...(deptOverride ? { departmentId: deptOverride } : {}),
        ...(serviceOverride ? { serviceId: serviceOverride } : {}),
        ...(qOverride ? { questionnaireId: qOverride } : {}),
        ...(!qOverride && urlQuestionnaireCode ? { q: urlQuestionnaireCode } : {})
      };

      const res = isStationMode
        ? await feedbackService.getStationConfig(params)
        : await feedbackService.getKioskConfig({
            ...(dispenserId ? { dispenserId } : {}),
            ...params
          });

      setConfig(res);
      setActiveQuestionnaire(res.questionnaire || null);
      if (!opts.preserveLanguage) {
        const defaultLang =
          urlLang ||
          res.dispenser?.feedbackSettings?.defaultLanguage ||
          res.feedbackSettings?.defaultLanguage ||
          'en';
        setLanguage(defaultLang);
      }
      setLoadError(null);
      return res;
    } catch (err) {
      setLoadError(err.message || 'Unable to load feedback survey configuration.');
      return null;
    } finally {
      setLoading(false);
    }
  }, [isStationMode, dispenserId, urlDepartmentId, urlServiceId, urlQuestionnaireId, urlQuestionnaireCode, urlLang, selectedQuestionnaireId]);

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  const resetToWelcome = useCallback(() => {
    if (thanksTimerRef.current) {
      clearInterval(thanksTimerRef.current);
      thanksTimerRef.current = null;
    }
    setStep('welcome');
    setTicketInput('');
    setTicketError(null);
    setLinkedTicket(null);
    setSelectedDepartmentId(urlDepartmentId || null);
    setSelectedServiceId(urlServiceId || null);
    setDeptSearch('');
    setAnswers({});
    setFormErrors({});
    setSubmitError(null);
    setSavedOfflineNotice(false);
    setIdempotencyKey(createUuid());
    const defaultLang =
      urlLang ||
      config?.dispenser?.feedbackSettings?.defaultLanguage ||
      config?.feedbackSettings?.defaultLanguage ||
      'en';
    setLanguage(defaultLang);
    setActiveQuestionnaire(config?.questionnaire || null);
  }, [config, urlDepartmentId, urlServiceId, urlLang]);

  // Automatic return to welcome screen (or ticket dispenser) after thank-you countdown
  useEffect(() => {
    if (step !== 'thanks') return undefined;
    setCountdown(autoResetSeconds);
    thanksTimerRef.current = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(thanksTimerRef.current);
          thanksTimerRef.current = null;
          if (typeof onReturnToTickets === 'function') {
            onReturnToTickets();
          } else {
            resetToWelcome();
          }
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => {
      if (thanksTimerRef.current) {
        clearInterval(thanksTimerRef.current);
        thanksTimerRef.current = null;
      }
    };
  }, [step, autoResetSeconds, resetToWelcome, onReturnToTickets]);

  // Inactivity timeout: automatically reset abandoned forms to Welcome screen (or ticket dispenser)
  const bumpInactivityTimer = useCallback(() => {
    if (inactivityTimerRef.current) clearTimeout(inactivityTimerRef.current);
    if (step === 'welcome' || step === 'thanks') return;
    inactivityTimerRef.current = setTimeout(() => {
      if (typeof onReturnToTickets === 'function') {
        onReturnToTickets();
      } else {
        resetToWelcome();
      }
    }, inactivityTimeoutSeconds * 1000);
  }, [step, inactivityTimeoutSeconds, resetToWelcome, onReturnToTickets]);

  useEffect(() => {
    bumpInactivityTimer();
    const events = ['pointerdown', 'keydown', 'touchstart'];
    events.forEach((ev) => window.addEventListener(ev, bumpInactivityTimer, { passive: true }));
    return () => {
      if (inactivityTimerRef.current) clearTimeout(inactivityTimerRef.current);
      events.forEach((ev) => window.removeEventListener(ev, bumpInactivityTimer));
    };
  }, [bumpInactivityTimer]);

  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
        setIsFullscreen(true);
      } else {
        await document.exitFullscreen();
        setIsFullscreen(false);
      }
    } catch (_) {}
  };

  const handleSelectQuestionnaire = async (qId) => {
    setSelectedQuestionnaireId(qId);
    const updated = await loadConfig({ questionnaireId: qId, preserveLanguage: true });
    if (updated?.questionnaire) {
      setActiveQuestionnaire(updated.questionnaire);
    }
  };

  const handleStartAnonymous = async () => {
    setLinkedTicket(null);
    setTicketError(null);
    setDeptSearch('');
    if (!urlDepartmentId && rules.showDepartmentPickerWhenAnonymous !== false && visibleDepartments.length > 1) {
      setStep('department');
    } else {
      const resolvedDeptId = urlDepartmentId || (visibleDepartments.length === 1 ? visibleDepartments[0].id : null);
      setSelectedDepartmentId(resolvedDeptId);
      setStep('form');
    }
  };

  const handleVerifyTicket = async (e) => {
    e.preventDefault();
    const raw = ticketInput.trim();
    if (!raw) return;
    setVerifyingTicket(true);
    setTicketError(null);
    try {
      // Support both typed ticket numbers (e.g. A001) and scanned QR tracking URLs or raw opaque tokens
      let qrToken = null;
      const urlTokenMatch = raw.match(/[?&]t=([A-Za-z0-9_-]{12,64})/);
      if (urlTokenMatch) {
        qrToken = decodeURIComponent(urlTokenMatch[1]);
      } else if (/^[A-Za-z0-9_-]{20,64}$/.test(raw) && !/^[A-Z]{1,4}-?\d{1,5}$/i.test(raw)) {
        qrToken = raw;
      }

      const res = await feedbackService.verifyKioskTicket({
        ...(qrToken ? { qrToken } : { ticketNumber: raw }),
        dispenserId: config?.dispenser?.id || undefined
      });
      if (res.alreadySubmitted && !res.allowMultiplePerTicket) {
        setTicketError(language === 'ur'
          ? 'اس ٹکٹ پر رائے پہلے ہی جمع کروائی جا چکی ہے۔'
          : 'Feedback has already been submitted for this ticket.');
        return;
      }
      setLinkedTicket(res.ticket);
      setSelectedDepartmentId(res.ticket.departmentId);
      if (res.questionnaire) setActiveQuestionnaire(res.questionnaire);
      setStep('form');
    } catch (err) {
      setTicketError(err.message || (language === 'ur' ? 'ٹکٹ کی تصدیق نہیں ہو سکی۔' : 'Ticket could not be verified.'));
    } finally {
      setVerifyingTicket(false);
    }
  };

  const handleSelectDepartment = async (deptId, svcId = null) => {
    setSelectedDepartmentId(deptId);
    setSelectedServiceId(svcId);
    const updated = await loadConfig({
      departmentId: deptId,
      serviceId: svcId,
      questionnaireId: selectedQuestionnaireId || undefined,
      preserveLanguage: true
    });
    if (updated?.questionnaire) setActiveQuestionnaire(updated.questionnaire);
    setStep('form');
  };

  const enabledQuestions = useMemo(
    () => (activeVersion?.questions || []).filter((q) => q.isEnabled !== false),
    [activeVersion]
  );

  const answeredCount = useMemo(() => {
    let count = 0;
    for (const q of enabledQuestions) {
      const val = answers[q.questionKey];
      const hasValue = val !== undefined && val !== null && val !== '' && (!Array.isArray(val) || val.length > 0);
      if (hasValue) count += 1;
    }
    return count;
  }, [enabledQuestions, answers]);

  const progressPct = enabledQuestions.length > 0
    ? Math.round((answeredCount / enabledQuestions.length) * 100)
    : 0;

  const validateClientForm = () => {
    const errs = {};
    for (const q of enabledQuestions) {
      const key = q.questionKey;
      const val = answers[key];
      const missing = val === undefined || val === null || val === '' || (Array.isArray(val) && val.length === 0);
      if (q.isRequired && missing) {
        errs[key] = language === 'ur' ? 'یہ سوال لازمی ہے۔' : 'This question is required.';
      }
    }
    setFormErrors(errs);
    return Object.keys(errs).length === 0;
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setSubmitError(null);
    if (!validateClientForm()) {
      setSubmitError(t.requiredHint);
      return;
    }

    const payload = {
      questionnaireId: activeQuestionnaire?.id,
      questionnaireVersionId: activeVersion?.id,
      ticketId: isStationMode ? null : (linkedTicket?.id || null),
      ticketNumber: isStationMode ? null : (linkedTicket?.ticketNumber || null),
      departmentId: selectedDepartmentId || null,
      serviceId: selectedServiceId || null,
      dispenserId: isStationMode ? null : (config?.dispenser?.id || null),
      language,
      idempotencyKey,
      answers
    };

    setSubmitting(true);
    try {
      if (isStationMode) {
        await feedbackService.submitStationFeedback(payload);
      } else {
        await feedbackService.submitFeedback(payload);
      }
      setSavedOfflineNotice(false);
      setStep('thanks');
    } catch (err) {
      const msg = String(err?.message || '');
      const isNetworkFailure = !navigator.onLine || /network|failed to fetch|load failed|timeout/i.test(msg);
      if (isNetworkFailure) {
        const nextQueue = [...readOfflineQueue(), { mode, payload, savedAt: new Date().toISOString() }];
        writeOfflineQueue(nextQueue);
        setQueuedCount(nextQueue.length);
        setSavedOfflineNotice(true);
        setStep('thanks');
      } else {
        setSubmitError(err.message || 'Unable to submit feedback. Please tap Submit to retry.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const supportedLanguages = activeQuestionnaire?.supportedLanguages || config?.feedbackSettings?.supportedLanguages || ['en', 'ur'];
  const orgName = config?.organization?.name || 'Customer Experience';
  const orgLogo = config?.organization?.logo || '';
  const availableQuestionnaires = config?.availableQuestionnaires || [];
  const showFormSwitcher = !dispFbSettings.questionnaireId && !urlQuestionnaireId && availableQuestionnaires.length > 1;

  if (loading) {
    return (
      <div className={`fb-kiosk-shell fb-kiosk-center ${rtl ? 'fb-kiosk-rtl' : ''}`} dir={rtl ? 'rtl' : 'ltr'}>
        <div className="fb-loader-card">
          <Loader2 size={44} className="fb-spin" color="#0f766e" />
          <p>{rtl ? 'رائے فارم لوڈ ہو رہا ہے...' : 'Preparing Feedback Survey...'}</p>
        </div>
      </div>
    );
  }

  if (loadError || !activeVersion) {
    return (
      <div className={`fb-kiosk-shell fb-kiosk-center ${rtl ? 'fb-kiosk-rtl' : ''}`} dir={rtl ? 'rtl' : 'ltr'}>
        <div className="fb-loader-card">
          <AlertCircle size={48} color="#dc2626" />
          <h2>{loadError || (rtl ? 'ابھی تک کوئی فعال سوالنامہ شائع نہیں کیا گیا۔' : 'No active feedback questionnaire is published yet.')}</h2>
          <p className="fb-welcome-sub" style={{ marginBottom: 18 }}>
            {rtl
              ? 'براہ کرم سیٹنگز → فیڈ بیک میں ایک فعال سوالنامہ شائع کریں۔'
              : 'Please publish an active feedback questionnaire in Settings → Feedback.'}
          </p>
          <div style={{ display: 'flex', gap: 12, justifyContent: 'center', flexWrap: 'wrap' }}>
            {typeof onReturnToTickets === 'function' && (
              <button type="button" className="fb-kiosk-secondary-btn" onClick={onReturnToTickets}>
                <Ticket size={18} />
                <span>{t.returnToTickets}</span>
              </button>
            )}
            <button type="button" className="fb-kiosk-primary-btn" onClick={() => loadConfig()}>
              {rtl ? 'دوبارہ کوشش کریں' : 'Retry'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={`fb-kiosk-shell ${rtl ? 'fb-kiosk-rtl' : ''}`} dir={rtl ? 'rtl' : 'ltr'}>
      <header className="fb-kiosk-topbar">
        <div className="fb-kiosk-brand">
          {orgLogo ? (
            <img src={orgLogo} alt="" className="fb-kiosk-logo" />
          ) : (
            <div className="fb-kiosk-logo-fallback">
              <MessageSquareHeart size={22} />
            </div>
          )}
          <div>
            <h1>{orgName}</h1>
            <span className="fb-kiosk-location">
              {config?.dispenser?.location || (isStationMode ? t.welcomeBadge : (config?.dispenser?.name || t.welcomeBadge))}
            </span>
          </div>
        </div>

        <div className="fb-kiosk-controls">
          {typeof onReturnToTickets === 'function' && (
            <button
              type="button"
              id="btn-fb-return-to-tickets"
              className="fb-return-tickets-btn"
              onClick={onReturnToTickets}
            >
              <Ticket size={16} aria-hidden="true" />
              <span>{t.returnToTickets}</span>
            </button>
          )}

          {(!isOnline || queuedCount > 0) && (
            <div className="fb-offline-chip" role="status">
              <WifiOff size={15} />
              <span>
                {!isOnline
                  ? (rtl ? 'آف لائن' : 'Offline')
                  : (rtl ? `${queuedCount} مطابقت پذیری کے منتظر` : `${queuedCount} pending sync`)}
              </span>
            </div>
          )}

          <div className="fb-lang-switcher" role="group" aria-label="Language">
            <Globe size={16} />
            {supportedLanguages.map((lang) => (
              <button
                key={lang}
                type="button"
                className={`fb-lang-pill ${language === lang ? 'active' : ''}`}
                onClick={() => setLanguage(lang)}
                aria-pressed={language === lang}
              >
                {lang === 'en' ? 'English' : (lang === 'ur' ? 'اردو' : lang.toUpperCase())}
              </button>
            ))}
          </div>

          <button type="button" className="fb-icon-btn" onClick={toggleFullscreen} title="Toggle Fullscreen" aria-label="Toggle Fullscreen">
            {isFullscreen ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
          </button>
        </div>
      </header>

      {!isOnline && (
        <div className="fb-offline-strip" role="status">
          <WifiOff size={16} /> <span>{t.offlineBanner}</span>
        </div>
      )}

      <main className="fb-kiosk-main">
        {step === 'welcome' && (
          <div className="fb-welcome-card">
            <div className="fb-welcome-pill">
              <Sparkles size={14} /> <span>{t.welcomeBadge}</span>
            </div>
            <div className="fb-welcome-icon">
              <MessageSquareHeart size={56} />
            </div>
            <h2>{pickLocale(activeVersion.welcomeText, language) || pickLocale(activeVersion.title, language) || t.welcomeTitle}</h2>
            <p className="fb-welcome-sub">
              {pickLocale(activeQuestionnaire?.description, language) || t.welcomeSubtitle}
            </p>

            {showFormSwitcher && (
              <div className="fb-form-picker-box">
                <div className="fb-form-picker-label">
                  <FileText size={14} /> <span>{t.selectFormLabel}</span>
                </div>
                <div className="fb-form-picker-pills">
                  {availableQuestionnaires.map((q) => {
                    const selected = activeQuestionnaire?.id === q.id;
                    return (
                      <button
                        key={q.id}
                        type="button"
                        className={`fb-form-choice-pill ${selected ? 'selected' : ''}`}
                        onClick={() => handleSelectQuestionnaire(q.id)}
                      >
                        {pickLocale(q.title, language) || q.code}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="fb-welcome-actions">
              {rules.allowAnonymous !== false && !rules.requireTicketLink && (
                <button type="button" className="fb-kiosk-primary-btn fb-kiosk-btn-xl" onClick={handleStartAnonymous}>
                  <span>{t.startFeedback}</span>
                  {rtl ? <ChevronLeft size={22} /> : <ChevronRight size={22} />}
                </button>
              )}

              {allowTicketLinking && (
                <button type="button" className="fb-kiosk-secondary-btn fb-kiosk-btn-lg" onClick={() => setStep('ticket')}>
                  <Ticket size={20} />
                  <span>{t.linkTicket}</span>
                </button>
              )}
            </div>
          </div>
        )}

        {step === 'ticket' && allowTicketLinking && (
          <div className="fb-step-card">
            <div className="fb-step-top-row">
              <button type="button" className="fb-back-btn" onClick={() => setStep('welcome')}>
                {rtl ? <ArrowRight size={18} /> : <ArrowLeft size={18} />} {t.back}
              </button>
            </div>
            <h2>{t.linkTicket}</h2>
            <form onSubmit={handleVerifyTicket} className="fb-ticket-form">
              <input
                type="text"
                className="fb-ticket-input"
                value={ticketInput}
                onChange={(e) => setTicketInput(e.target.value)}
                placeholder={t.ticketPlaceholder}
                autoFocus
              />
              {ticketError && <div className="fb-alert-error"><AlertCircle size={18} /> {ticketError}</div>}
              <div className="fb-ticket-actions">
                <button type="submit" className="fb-kiosk-primary-btn" disabled={verifyingTicket || !ticketInput.trim()}>
                  {verifyingTicket ? <Loader2 size={20} className="fb-spin" /> : null}
                  <span>{t.verifyTicket}</span>
                </button>
                {rules.allowAnonymous !== false && !rules.requireTicketLink && (
                  <button type="button" className="fb-kiosk-secondary-btn" onClick={handleStartAnonymous}>
                    {t.skipTicket}
                  </button>
                )}
              </div>
            </form>
          </div>
        )}

        {step === 'department' && (
          <section className="fb-step-card fb-dept-card" aria-labelledby="fb-dept-heading">
            <div className="fb-dept-header-bar">
              <button type="button" className="fb-back-btn fb-back-btn--flush" onClick={() => setStep('welcome')}>
                {rtl ? <ArrowRight size={18} /> : <ArrowLeft size={18} />}
                <span>{t.back}</span>
              </button>
              <div className="fb-dept-step-badges">
                <span className="fb-step-badge">{t.deptStepBadge}</span>
                {visibleDepartments.length > 0 && (
                  <span className="fb-dept-count-badge">
                    {visibleDepartments.length} {t.departmentsCount}
                  </span>
                )}
              </div>
            </div>

            <div className="fb-dept-heading-block">
              <h2 id="fb-dept-heading">{t.selectDepartment}</h2>
              <p className="fb-step-hint">{t.allDepartmentsHint}</p>
            </div>

            {visibleDepartments.length > 8 && (
              <div className="fb-dept-search-wrap">
                <Search size={18} className="fb-dept-search-icon" aria-hidden="true" />
                <input
                  type="search"
                  className="fb-dept-search-input"
                  value={deptSearch}
                  onChange={(e) => setDeptSearch(e.target.value)}
                  placeholder={t.deptSearchPlaceholder}
                  aria-label={t.deptSearchPlaceholder}
                />
              </div>
            )}

            {visibleDepartments.length === 0 ? (
              <div className="fb-dept-empty">
                <div className="fb-dept-empty-icon">
                  <Building2 size={32} />
                </div>
                <h3>{t.deptEmptyTitle}</h3>
                <p>{t.deptEmptyHint}</p>
                <button
                  type="button"
                  className="fb-kiosk-primary-btn"
                  onClick={() => handleSelectDepartment(null, null)}
                >
                  <span>{t.continueGeneralFeedback}</span>
                  {rtl ? <ChevronLeft size={20} /> : <ChevronRight size={20} />}
                </button>
              </div>
            ) : filteredDepartments.length === 0 ? (
              <div className="fb-dept-empty fb-dept-empty--compact">
                <p>{t.deptNoMatch}</p>
              </div>
            ) : (
              <div
                className={`fb-dept-grid ${
                  filteredDepartments.length === 2
                    ? 'fb-dept-grid--two'
                    : (filteredDepartments.length <= 4 ? 'fb-dept-grid--four' : '')
                }`}
                role="list"
              >
                {filteredDepartments.map((dept) => {
                  const deptServices = (config?.services || []).filter((s) => s.departmentId === dept.id);
                  const showServices = Boolean(rules.showServicePickerWhenAnonymous && deptServices.length > 0);
                  const serviceCount = deptServices.length || Number(dept.serviceCount || 0);
                  const accentStyle = dept.accentColor
                    ? { '--dept-accent': dept.accentColor }
                    : undefined;

                  return (
                    <div
                      key={dept.id}
                      className={`fb-dept-tile-wrap ${showServices ? 'has-subservices' : ''}`}
                      role="listitem"
                      style={accentStyle}
                    >
                      <button
                        type="button"
                        className="fb-dept-tile"
                        onClick={() => handleSelectDepartment(dept.id, null)}
                      >
                        <span className="fb-dept-icon-circle" aria-hidden="true">
                          <Building2 size={24} />
                        </span>
                        <span className="fb-dept-text-col">
                          <span className="fb-dept-name">{dept.resolvedLabel}</span>
                          {(dept.code || serviceCount > 0) && (
                            <span className="fb-dept-meta">
                              {dept.code && <span className="fb-dept-code-tag">{dept.code}</span>}
                              {serviceCount > 0 && (
                                <span className="fb-dept-svc-count">
                                  {serviceCount} {serviceCount === 1 ? t.deptServiceSingle : t.deptServicesLabel}
                                </span>
                              )}
                            </span>
                          )}
                        </span>
                        <span className="fb-dept-chevron" aria-hidden="true">
                          {rtl ? <ChevronLeft size={20} /> : <ChevronRight size={20} />}
                        </span>
                      </button>

                      {showServices && (
                        <div className="fb-subservice-tray">
                          <div className="fb-subservice-chips">
                            {deptServices.map((svc) => (
                              <button
                                key={svc.id}
                                type="button"
                                className="fb-subservice-chip"
                                onClick={() => handleSelectDepartment(dept.id, svc.id)}
                              >
                                {pickLocale(svc.labels, language) || svc.name}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {visibleDepartments.length > 0 && rules.allowAnonymous !== false && (
              <div className="fb-dept-footer-action">
                <button
                  type="button"
                  className="fb-dept-skip-btn"
                  onClick={() => handleSelectDepartment(null, null)}
                >
                  <span>{t.continueGeneralFeedback}</span>
                  {rtl ? <ChevronLeft size={16} /> : <ChevronRight size={16} />}
                </button>
              </div>
            )}
          </section>
        )}

        {step === 'form' && (
          <form className="fb-form-shell" onSubmit={handleSubmit} noValidate>
            <div className="fb-form-header-card">
              <div className="fb-form-header-top">
                <button type="button" className="fb-back-btn fb-back-btn--flush" onClick={resetToWelcome}>
                  {rtl ? <ArrowRight size={16} /> : <ArrowLeft size={16} />} {t.back}
                </button>
                <div className="fb-progress-meta">
                  <span>{t.progressLabel}: <strong>{answeredCount}/{enabledQuestions.length}</strong></span>
                </div>
              </div>

              <div className="fb-form-title-block">
                <h2>{pickLocale(activeVersion.title, language) || pickLocale(activeQuestionnaire?.title, language)}</h2>
                <div className="fb-form-badges">
                  {linkedTicket && (
                    <span className="fb-ticket-pill">
                      <Ticket size={14} /> {t.ticketLinkedBadge}: {linkedTicket.ticketNumber}
                    </span>
                  )}
                  {selectedDepartmentObj && (
                    <span className="fb-dept-pill">
                      <Building2 size={14} /> {selectedDepartmentObj.resolvedLabel}
                    </span>
                  )}
                </div>
              </div>

              <div className="fb-progress-track" aria-hidden="true">
                <div className="fb-progress-fill" style={{ width: `${progressPct}%` }} />
              </div>
            </div>

            <FeedbackFormRenderer
              questions={enabledQuestions}
              answers={answers}
              onChange={(next) => {
                setAnswers(next);
                if (Object.keys(formErrors).length > 0) setFormErrors({});
                if (submitError) setSubmitError(null);
              }}
              language={language}
              errors={formErrors}
              touchMode
              disabled={submitting}
            />

            {submitError && (
              <div className="fb-alert-error" role="alert">
                <AlertCircle size={18} /> <span>{submitError}</span>
              </div>
            )}

            <div className="fb-form-footer">
              <button
                type="submit"
                className="fb-kiosk-primary-btn fb-kiosk-btn-xl"
                disabled={submitting}
              >
                {submitting ? <Loader2 size={22} className="fb-spin" /> : <Send size={20} />}
                <span>{submitting ? t.submitting : t.submit}</span>
              </button>
            </div>
          </form>
        )}

        {step === 'thanks' && (
          <div className="fb-thanks-card" role="status" aria-live="polite">
            <div className="fb-thanks-check-ring">
              <CheckCircle2 size={64} />
            </div>
            <h2>{t.thankYouTitle}</h2>
            <p className="fb-thanks-msg">
              {pickLocale(activeVersion.thankYouText, language) || t.thankYouDefault}
            </p>
            {savedOfflineNotice && (
              <div className="fb-offline-saved-pill">
                <WifiOff size={15} /> <span>{t.offlineSavedNote}</span>
              </div>
            )}
            <div className="fb-countdown-badge">
              {t.returningIn} <strong>{countdown}</strong> {t.seconds}
            </div>
            <div>
              <button type="button" className="fb-kiosk-secondary-btn" onClick={resetToWelcome}>
                {t.doneNow}
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
};

export default FeedbackDispenser;
