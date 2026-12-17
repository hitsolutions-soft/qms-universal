import { useContext } from 'react';
import { SettingsContext } from '../context/SettingsContext';

export const SUPPORTED_LANGUAGES = [
  { code: 'en', label: 'English', nativeLabel: 'English', dir: 'ltr' },
  { code: 'ur', label: 'Urdu', nativeLabel: 'اردو', dir: 'rtl' }
];

export function normalizeUiLanguage(lang) {
  const raw = String(lang || '').trim().toLowerCase();
  if (raw === 'ur' || raw === 'urdu' || raw.startsWith('ur-')) {
    return 'ur';
  }
  return 'en';
}

export function isRtlLanguage(lang) {
  return normalizeUiLanguage(lang) === 'ur';
}

export function getDirection(lang) {
  return isRtlLanguage(lang) ? 'rtl' : 'ltr';
}

export const TRANSLATIONS = {
  en: {
    // Brand & General
    'app.title': 'Queue Management System',
    'app.tagline': 'Smart Queue & Visitor Service',
    'app.universalSubtitle': 'Welcome • Please wait for your ticket number to be called',
    'app.loading': 'Loading...',
    'app.online': 'Online',
    'app.offline': 'Offline',
    'app.connected': 'Connected',
    'app.reconnecting': 'Reconnecting...',
    'app.disconnected': 'Disconnected',
    'app.live': 'LIVE',
    'app.language': 'Language',
    'app.switchToUrdu': 'اردو',
    'app.switchToEnglish': 'English',

    // Navigation & Admin Dashboard
    'nav.overview': 'Overview',
    'nav.departments': 'Departments',
    'nav.counters': 'Counters',
    'nav.dispensers': 'Dispensers',
    'nav.displays': 'Displays',
    'nav.users': 'Staff & Users',
    'nav.reports': 'Reports',
    'nav.feedback': 'Feedback',
    'nav.settings': 'Settings',
    'nav.logout': 'Logout',
    'nav.mainMenu': 'Management',
    'nav.system': 'System',
    'nav.theme': 'Appearance',

    // Dashboard KPIs
    'dashboard.title': 'Operations Overview',
    'dashboard.totalTickets': 'Total Tickets Today',
    'dashboard.waiting': 'Waiting',
    'dashboard.serving': 'Now Serving',
    'dashboard.completed': 'Completed',
    'dashboard.activeCounters': 'Active Counters',
    'dashboard.avgWait': 'Avg. Wait Time',
    'dashboard.avgService': 'Avg. Service Time',
    'dashboard.ticketRegister': 'Ticket Register',
    'dashboard.clearPending': 'Clear Pending Queue',
    'dashboard.liveQueue': 'Live Queue Status',
    'dashboard.refresh': 'Refresh',

    // Ticket Dispenser
    'dispenser.title': 'Ticket Dispenser',
    'dispenser.welcome': 'Welcome — Please Select a Service',
    'dispenser.instruction': 'Tap a department below to generate your queue ticket',
    'dispenser.waitingCount': '{{count}} waiting',
    'dispenser.noDepartments': 'No active service departments available',
    'dispenser.ticketIssued': 'Ticket Issued',
    'dispenser.yourTicket': 'Your Ticket Number',
    'dispenser.department': 'Department',
    'dispenser.queuePosition': 'Position in Queue',
    'dispenser.collectReceipt': 'Please collect your printed receipt',
    'dispenser.scanQrHint': 'Scan the QR code on your receipt to track your live queue status',
    'dispenser.printing': 'Printing your ticket...',
    'dispenser.printFailed': 'Ticket created, but receipt could not be printed. Please note your ticket number.',
    'dispenser.reprint': 'Reprint Ticket',
    'dispenser.done': 'Done',
    'dispenser.newTicket': 'Issue Another Ticket',
    'dispenser.offlineBanner': 'Connection interrupted — reconnecting to branch server...',
    'dispenser.generating': 'Generating ticket...',
    'dispenser.rateLimited': 'Please wait a moment before requesting another ticket.',
    'dispenser.errorGeneric': 'Unable to issue ticket right now. Please try again.',

    // Waiting / Reception / Department Displays
    'display.nowServing': 'NOW SERVING',
    'display.ticket': 'TICKET',
    'display.counter': 'COUNTER',
    'display.department': 'DEPARTMENT',
    'display.nextInQueue': 'NEXT IN QUEUE',
    'display.waitingList': 'WAITING QUEUE',
    'display.recentlyCalled': 'RECENTLY CALLED',
    'display.totalWaiting': 'WAITING',
    'display.activeCounters': 'ACTIVE COUNTERS',
    'display.noActiveCalls': 'No ticket currently being served',
    'display.pleaseWait': 'Please wait for your ticket number to be called',
    'display.enableAudio': 'Click anywhere or press Enter to enable voice announcements',
    'display.audioReady': 'Voice Announcements Active',
    'display.connecting': 'Connecting to live queue...',
    'display.offlineNotice': 'Live updates paused — reconnecting...',
    'display.proceedTo': 'Proceed to',
    'display.noWaiting': 'Queue is currently empty',
    'display.tickerFallback': 'Welcome • Please watch the display and listen for your ticket announcement • Keep your ticket ready',

    // Counter Console
    'counter.console': 'Counter Console',
    'counter.callNext': 'Call Next',
    'counter.recall': 'Recall',
    'counter.complete': 'Complete',
    'counter.hold': 'Hold',
    'counter.resume': 'Resume',
    'counter.transfer': 'Transfer',
    'counter.noShow': 'No Show',
    'counter.cancel': 'Cancel',
    'counter.serving': 'Currently Serving',
    'counter.noActiveTicket': 'No ticket currently active',
    'counter.waitingQueue': 'Waiting Queue',
    'counter.heldTickets': 'Held Tickets',
    'counter.statusAvailable': 'Available',
    'counter.statusBusy': 'Busy',
    'counter.statusBreak': 'On Break',
    'counter.statusClosed': 'Closed',
    'counter.startBreak': 'Take Break',
    'counter.endBreak': 'Resume Counter',
    'counter.switchCounter': 'Switch Counter',
    'counter.completedToday': 'Completed Today',

    // Settings
    'settings.title': 'System Settings',
    'settings.subtitle': 'Configure branch preferences, displays, printing, feedback, and Head Office sync',
    'settings.searchPlaceholder': 'Search settings...',
    'settings.saveChanges': 'Save Changes',
    'settings.saving': 'Saving...',
    'settings.saved': 'Settings saved successfully',
    'settings.resetDefaults': 'Reset to Defaults',
    'settings.unsavedChanges': 'You have unsaved changes',
    'settings.noMatches': 'No settings sections match "{{query}}"',

    // Common & Validation
    'common.save': 'Save',
    'common.cancel': 'Cancel',
    'common.close': 'Close',
    'common.delete': 'Delete',
    'common.edit': 'Edit',
    'common.add': 'Add',
    'common.retry': 'Retry',
    'common.confirm': 'Confirm',
    'common.search': 'Search',
    'common.status': 'Status',
    'common.actions': 'Actions',
    'common.yes': 'Yes',
    'common.no': 'No',
    'common.backToLogin': 'Back to Login',
    'auth.accessDenied': 'Access Denied',
    'auth.noPermission': 'You do not have permission to access this screen.',
    'auth.yourRole': 'Your role',
    'validation.required': 'This field is required',
    'validation.invalidUrl': 'Please enter a valid URL starting with https:// or http://'
  },

  ur: {
    // Brand & General
    'app.title': 'قطار مینجمنٹ سسٹم',
    'app.tagline': 'اسمارٹ قطار اور وزیٹر سروس',
    'app.universalSubtitle': 'خوش آمدید • براہِ کرم اپنا ٹکٹ نمبر پکارے جانے کا انتظار کریں',
    'app.loading': 'لوڈ ہو رہا ہے...',
    'app.online': 'آن لائن',
    'app.offline': 'آف لائن',
    'app.connected': 'منسلک',
    'app.reconnecting': 'دوبارہ منسلک ہو رہا ہے...',
    'app.disconnected': 'رابطہ منقطع',
    'app.live': 'براہِ راست',
    'app.language': 'زبان',
    'app.switchToUrdu': 'اردو',
    'app.switchToEnglish': 'English',

    // Navigation & Admin Dashboard
    'nav.overview': 'جائزہ',
    'nav.departments': 'شعبہ جات',
    'nav.counters': 'کاؤنٹرز',
    'nav.dispensers': 'ٹکٹ ڈسپنسرز',
    'nav.displays': 'ڈسپلے اسکرینز',
    'nav.users': 'عملہ اور صارفین',
    'nav.reports': 'رپورٹس',
    'nav.feedback': 'رائے / فیڈبیک',
    'nav.settings': 'ترتیبات',
    'nav.logout': 'لاگ آؤٹ',
    'nav.mainMenu': 'انتظام',
    'nav.system': 'سسٹم',
    'nav.theme': 'تھیم',

    // Dashboard KPIs
    'dashboard.title': 'آپریشنز کا جائزہ',
    'dashboard.totalTickets': 'آج کے کل ٹکٹ',
    'dashboard.waiting': 'انتظار میں',
    'dashboard.serving': 'اب سروس جاری',
    'dashboard.completed': 'مکمل شدہ',
    'dashboard.activeCounters': 'فعال کاؤنٹرز',
    'dashboard.avgWait': 'اوسط انتظار',
    'dashboard.avgService': 'اوسط سروس وقت',
    'dashboard.ticketRegister': 'ٹکٹ رجسٹر',
    'dashboard.clearPending': 'بقایا قطار صاف کریں',
    'dashboard.liveQueue': 'براہِ راست قطار کی صورتحال',
    'dashboard.refresh': 'تازہ کریں',

    // Ticket Dispenser
    'dispenser.title': 'ٹکٹ ڈسپنسر',
    'dispenser.welcome': 'خوش آمدید — براہِ کرم سروس منتخب کریں',
    'dispenser.instruction': 'اپنا قطار ٹکٹ حاصل کرنے کے لیے نیچے متعلقہ شعبہ دبائیں',
    'dispenser.waitingCount': '{{count}} انتظار میں',
    'dispenser.noDepartments': 'اس وقت کوئی فعال شعبہ دستیاب نہیں ہے',
    'dispenser.ticketIssued': 'ٹکٹ جاری کر دیا گیا',
    'dispenser.yourTicket': 'آپ کا ٹکٹ نمبر',
    'dispenser.department': 'شعبہ',
    'dispenser.queuePosition': 'قطار میں نمبر',
    'dispenser.collectReceipt': 'براہِ کرم اپنی پرنٹ شدہ رسید وصول کریں',
    'dispenser.scanQrHint': 'اپنی قطار کی براہِ راست صورتحال جاننے کے لیے رسید پر موجود کیو آر کوڈ اسکین کریں',
    'dispenser.printing': 'ٹکٹ پرنٹ ہو رہا ہے...',
    'dispenser.printFailed': 'ٹکٹ جاری ہو گیا ہے لیکن رسید پرنٹ نہیں ہو سکی۔ براہِ کرم اپنا ٹکٹ نمبر نوٹ کر لیں۔',
    'dispenser.reprint': 'دوبارہ پرنٹ کریں',
    'dispenser.done': 'مکمل',
    'dispenser.newTicket': 'نیا ٹکٹ حاصل کریں',
    'dispenser.offlineBanner': 'رابطہ منقطع ہو گیا — برانچ سرور سے دوبارہ منسلک ہو رہا ہے...',
    'dispenser.generating': 'ٹکٹ تیار ہو رہا ہے...',
    'dispenser.rateLimited': 'براہِ کرم اگلے ٹکٹ کے لیے چند لمحے انتظار کریں۔',
    'dispenser.errorGeneric': 'اس وقت ٹکٹ جاری نہیں ہو سکا۔ براہِ کرم دوبارہ کوشش کریں۔',

    // Waiting / Reception / Department Displays
    'display.nowServing': 'اب سروس جاری ہے',
    'display.ticket': 'ٹکٹ نمبر',
    'display.counter': 'کاؤنٹر',
    'display.department': 'شعبہ',
    'display.nextInQueue': 'اگلی باری',
    'display.waitingList': 'انتظار کی فہرست',
    'display.recentlyCalled': 'حال ہی میں بلائے گئے',
    'display.totalWaiting': 'انتظار میں',
    'display.activeCounters': 'فعال کاؤنٹرز',
    'display.noActiveCalls': 'اس وقت کوئی ٹکٹ زیرِ سروس نہیں ہے',
    'display.pleaseWait': 'براہِ کرم اپنا ٹکٹ نمبر پکارے جانے کا انتظار کریں',
    'display.enableAudio': 'آواز کے اعلانات فعال کرنے کے لیے کہیں بھی کلک کریں یا Enter دبائیں',
    'display.audioReady': 'آواز کے اعلانات فعال ہیں',
    'display.connecting': 'براہِ راست قطار سے منسلک ہو رہا ہے...',
    'display.offlineNotice': 'براہِ راست اپڈیٹس رکی ہوئی ہیں — دوبارہ منسلک ہو رہا ہے...',
    'display.proceedTo': 'تشریف لے جائیں',
    'display.noWaiting': 'اس وقت قطار خالی ہے',
    'display.tickerFallback': 'خوش آمدید • براہِ کرم اسکرین پر نظر رکھیں اور اپنا ٹکٹ نمبر پکارے جانے پر کاؤنٹر پر تشریف لے جائیں',

    // Counter Console
    'counter.console': 'کاؤنٹر کنسول',
    'counter.callNext': 'اگلا بلائیں',
    'counter.recall': 'دوبارہ بلائیں',
    'counter.complete': 'مکمل کریں',
    'counter.hold': 'ہولڈ کریں',
    'counter.resume': 'دوبارہ شروع کریں',
    'counter.transfer': 'منتقل کریں',
    'counter.noShow': 'غیر حاضر',
    'counter.cancel': 'منسوخ کریں',
    'counter.serving': 'زیرِ سروس ٹکٹ',
    'counter.noActiveTicket': 'اس وقت کوئی ٹکٹ فعال نہیں ہے',
    'counter.waitingQueue': 'انتظار کی قطار',
    'counter.heldTickets': 'ہولڈ شدہ ٹکٹ',
    'counter.statusAvailable': 'دستیاب',
    'counter.statusBusy': 'مصروف',
    'counter.statusBreak': 'وقفے پر',
    'counter.statusClosed': 'بند',
    'counter.startBreak': 'وقفہ لیں',
    'counter.endBreak': 'کاؤنٹر بحال کریں',
    'counter.switchCounter': 'کاؤنٹر تبدیل کریں',
    'counter.completedToday': 'آج مکمل شدہ',

    // Settings
    'settings.title': 'سسٹم کی ترتیبات',
    'settings.subtitle': 'برانچ کی ترتیبات، ڈسپلے، پرنٹنگ، فیڈبیک اور ہیڈ آفس سنک منظم کریں',
    'settings.searchPlaceholder': 'ترتیبات تلاش کریں...',
    'settings.saveChanges': 'تبدیلیاں محفوظ کریں',
    'settings.saving': 'محفوظ ہو رہا ہے...',
    'settings.saved': 'ترتیبات کامیابی سے محفوظ ہو گئیں',
    'settings.resetDefaults': 'پہلے سے طے شدہ بحال کریں',
    'settings.unsavedChanges': 'آپ کے پاس غیر محفوظ تبدیلیاں ہیں',
    'settings.noMatches': '"{{query}}" کے لیے کوئی ترتیب نہیں ملی',

    // Common & Validation
    'common.save': 'محفوظ کریں',
    'common.cancel': 'منسوخ کریں',
    'common.close': 'بند کریں',
    'common.delete': 'حذف کریں',
    'common.edit': 'ترمیم',
    'common.add': 'شامل کریں',
    'common.retry': 'دوبارہ کوشش',
    'common.confirm': 'تصدیق کریں',
    'common.search': 'تلاش کریں',
    'common.status': 'حیثیت',
    'common.actions': 'اقدامات',
    'common.yes': 'ہاں',
    'common.no': 'نہیں',
    'common.backToLogin': 'لاگ ان پر واپس جائیں',
    'auth.accessDenied': 'رسائی ممنوع ہے',
    'auth.noPermission': 'آپ کو اس اسکرین تک رسائی کی اجازت نہیں ہے۔',
    'auth.yourRole': 'آپ کا کردار',
    'validation.required': 'یہ خانہ ضروری ہے',
    'validation.invalidUrl': 'براہِ کرم https:// یا http:// سے شروع ہونے والا درست لنک درج کریں'
  }
};

export function t(key, lang = 'en', vars = null) {
  const normalized = normalizeUiLanguage(lang);
  let template =
    (TRANSLATIONS[normalized] && TRANSLATIONS[normalized][key]) ||
    (TRANSLATIONS.en && TRANSLATIONS.en[key]) ||
    key;

  if (vars && typeof vars === 'object') {
    Object.keys(vars).forEach((varKey) => {
      const value = vars[varKey] == null ? '' : String(vars[varKey]);
      template = template.replace(new RegExp(`\\{\\{${varKey}\\}\\}`, 'g'), value);
    });
  }
  return template;
}

export function resolveLocalizedName(item, lang = 'en') {
  if (!item) return '';
  if (typeof item === 'string') return item;
  const normalized = normalizeUiLanguage(lang);
  if (normalized === 'ur') {
    return (
      item.labels?.ur ||
      item.nameUr ||
      item.name_ur ||
      item.titleUr ||
      item.title_ur ||
      item.name ||
      item.title ||
      ''
    );
  }
  return (
    item.labels?.en ||
    item.nameEn ||
    item.name_en ||
    item.name ||
    item.title ||
    ''
  );
}

export function useTranslation(overrideLang = null) {
  const ctx = useContext(SettingsContext);
  const contextLang = ctx?.settings?.language || 'en';
  const lang = normalizeUiLanguage(overrideLang || contextLang);
  const isRtl = lang === 'ur';
  const dir = isRtl ? 'rtl' : 'ltr';

  return {
    lang,
    isRtl,
    dir,
    t: (key, vars = null) => t(key, lang, vars),
    resolveLocalizedName: (item) => resolveLocalizedName(item, lang)
  };
}

const i18n = {
  SUPPORTED_LANGUAGES,
  TRANSLATIONS,
  normalizeUiLanguage,
  isRtlLanguage,
  getDirection,
  t,
  resolveLocalizedName,
  useTranslation
};

export default i18n;
