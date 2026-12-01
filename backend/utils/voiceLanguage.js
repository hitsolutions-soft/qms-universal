/**
 * Waiting-hall announcement language helpers.
 * Canonical codes: 'ur' | 'en' | 'both'
 *
 * English: ticket spelled char-by-char (no spoken "letter"/"digit" words);
 * counters spoken as natural numbers. Recall starts with "Once again,".
 * Urdu: proper Urdu digit/letter words (صفر not زیرو); recall starts with "ایک بار پھر،".
 */

const ENGLISH_DIGIT_WORDS = {
  '0': 'zero',
  '1': 'one',
  '2': 'two',
  '3': 'three',
  '4': 'four',
  '5': 'five',
  '6': 'six',
  '7': 'seven',
  '8': 'eight',
  '9': 'nine',
};

/** Clear spoken letter forms without saying the word "letter". */
const ENGLISH_LETTER_WORDS = {
  A: 'A',
  B: 'B',
  C: 'Cee',
  D: 'D',
  E: 'E',
  F: 'F',
  G: 'G',
  H: 'H',
  I: 'I',
  J: 'J',
  K: 'K',
  L: 'L',
  M: 'M',
  N: 'N',
  O: 'Oh',
  P: 'P',
  Q: 'Q',
  R: 'R',
  S: 'S',
  T: 'T',
  U: 'U',
  V: 'V',
  W: 'W',
  X: 'X',
  Y: 'Y',
  Z: 'Z',
};

const URDU_LETTER_WORDS = {
  A: 'اے',
  B: 'بی',
  C: 'سی',
  D: 'ڈی',
  E: 'ای',
  F: 'ایف',
  G: 'جی',
  H: 'ایچ',
  I: 'آئی',
  J: 'جے',
  K: 'کے',
  L: 'ایل',
  M: 'ایم',
  N: 'این',
  O: 'او',
  P: 'پی',
  Q: 'کیو',
  R: 'آر',
  S: 'ایس',
  T: 'ٹی',
  U: 'یو',
  V: 'وی',
  W: 'ڈبلیو',
  X: 'ایکس',
  Y: 'وائے',
  Z: 'زیڈ',
};

/** Proper Urdu digit words (صفر — not Hindi/English زیرو). */
const URDU_DIGIT_WORDS = {
  '0': 'صفر',
  '1': 'ایک',
  '2': 'دو',
  '3': 'تین',
  '4': 'چار',
  '5': 'پانچ',
  '6': 'چھ',
  '7': 'سات',
  '8': 'آٹھ',
  '9': 'نو',
};

const URDU_ONES = [
  '',
  'ایک',
  'دو',
  'تین',
  'چار',
  'پانچ',
  'چھ',
  'سات',
  'آٹھ',
  'نو',
];
const URDU_TEENS = [
  'دس',
  'گیارہ',
  'بارہ',
  'تیرہ',
  'چودہ',
  'پندرہ',
  'سولہ',
  'سترہ',
  'اٹھارہ',
  'انیس',
];
const URDU_TENS = [
  '',
  '',
  'بیس',
  'تیس',
  'چالیس',
  'پچاس',
  'ساٹھ',
  'ستر',
  'اسی',
  'نوے',
];

function normalizeVoiceLanguage(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const v = String(raw).trim().toLowerCase();
  if (v === 'en' || v === 'english' || v === 'eng') return 'en';
  if (v === 'ur' || v === 'urdu' || v === 'urd') return 'ur';
  if (
    v === 'both' ||
    v === 'bilingual' ||
    v === 'en+ur' ||
    v === 'ur+en' ||
    v === 'english+urdu' ||
    v === 'urdu+english'
  ) {
    return 'both';
  }
  return null;
}

/**
 * Spell ticket characters for English TTS.
 * Never speaks the instructional words "letter" or "digit".
 * Leading zeros preserved as "zero".
 */
function spellEnglishTicket(value) {
  if (value === undefined || value === null) return '';
  const raw = String(value).trim().toUpperCase();
  const parts = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch >= 'A' && ch <= 'Z') {
      parts.push(ENGLISH_LETTER_WORDS[ch] || ch);
    } else if (ENGLISH_DIGIT_WORDS[ch]) {
      parts.push(ENGLISH_DIGIT_WORDS[ch]);
    } else if (ch === '-' || ch === ' ' || ch === '_') {
      // skip separators
    }
  }
  return parts.join(' ');
}

/** @deprecated alias — ticket spelling only (no letter/digit instructional words). */
function spellEnglishChars(value) {
  return spellEnglishTicket(value);
}

/**
 * Natural English cardinal for counter numbers (not digit-by-digit).
 */
function naturalEnglishNumber(value) {
  const n = parseInt(String(value).trim(), 10);
  if (!Number.isFinite(n) || n < 0) return String(value);
  if (n === 0) return 'zero';
  if (n > 999) {
    // Fall back to digit words for unusually large counters
    return String(n)
      .split('')
      .map((d) => ENGLISH_DIGIT_WORDS[d] || d)
      .join(' ');
  }

  const ones = [
    '',
    'one',
    'two',
    'three',
    'four',
    'five',
    'six',
    'seven',
    'eight',
    'nine',
    'ten',
    'eleven',
    'twelve',
    'thirteen',
    'fourteen',
    'fifteen',
    'sixteen',
    'seventeen',
    'eighteen',
    'nineteen',
  ];
  const tens = [
    '',
    '',
    'twenty',
    'thirty',
    'forty',
    'fifty',
    'sixty',
    'seventy',
    'eighty',
    'ninety',
  ];

  if (n < 20) return ones[n];
  if (n < 100) {
    const t = Math.floor(n / 10);
    const o = n % 10;
    return o ? `${tens[t]}-${ones[o]}` : tens[t];
  }
  const h = Math.floor(n / 100);
  const rest = n % 100;
  if (rest === 0) return `${ones[h]} hundred`;
  return `${ones[h]} hundred ${naturalEnglishNumber(rest)}`;
}

/**
 * English waiting-hall wording.
 * Example: "Ticket number E zero zero one, please proceed to counter two."
 * Recall: "Once again, ticket number …"
 */
function getEnglishAnnouncementMessage(ticketNumber, counterNumber, isRecall = false) {
  const ticketSpoken = spellEnglishTicket(ticketNumber);
  const counterSpoken = naturalEnglishNumber(counterNumber);
  const body = `Ticket number ${ticketSpoken}, please proceed to counter ${counterSpoken}.`;
  if (isRecall) {
    return `Once again, ${body.charAt(0).toLowerCase()}${body.slice(1)}`;
  }
  return body;
}

/**
 * Spell ticket for Urdu text: letters then digit words, commas after letter group.
 * Example ticket E001 → "ای، صفر صفر ایک"
 */
function spellUrduTicket(value) {
  if (value === undefined || value === null) return '';
  const raw = String(value).trim().toUpperCase().replace(/[\s\-_]/g, '');
  const match = raw.match(/^([A-Z]*)(\d*)$/);
  if (!match) {
    // Fallback: char by char
    const parts = [];
    for (const ch of raw) {
      if (ch >= 'A' && ch <= 'Z') parts.push(URDU_LETTER_WORDS[ch] || ch);
      else if (URDU_DIGIT_WORDS[ch]) parts.push(URDU_DIGIT_WORDS[ch]);
    }
    return parts.join(' ');
  }
  const letters = (match[1] || '').split('').map((ch) => URDU_LETTER_WORDS[ch] || ch);
  const digits = (match[2] || '').split('').map((ch) => URDU_DIGIT_WORDS[ch] || ch);
  if (letters.length && digits.length) {
    return `${letters.join(' ')}، ${digits.join(' ')}`;
  }
  if (letters.length) return letters.join(' ');
  return digits.join(' ');
}

/**
 * Natural Urdu cardinal for counter numbers (1–999).
 */
function naturalUrduNumber(value) {
  const n = parseInt(String(value).trim(), 10);
  if (!Number.isFinite(n) || n < 0) return String(value);
  if (n === 0) return 'صفر';
  if (n < 10) return URDU_ONES[n];
  if (n < 20) return URDU_TEENS[n - 10];
  if (n < 100) {
    const t = Math.floor(n / 10);
    const o = n % 10;
    // Common forms: اکیس، بائیس… for 21–29 use compound; keep readable tens+ones
    if (t === 2 && o > 0) {
      const twenties = [
        '',
        'اکیس',
        'بائیس',
        'تئیس',
        'چوبیس',
        'پچیس',
        'چھبیس',
        'ستائیس',
        'اٹھائیس',
        'انتیس',
      ];
      return twenties[o];
    }
    return o ? `${URDU_TENS[t]} ${URDU_ONES[o]}` : URDU_TENS[t];
  }
  if (n < 1000) {
    const h = Math.floor(n / 100);
    const rest = n % 100;
    const hundredWord = h === 1 ? 'سو' : `${URDU_ONES[h]} سو`;
    if (rest === 0) return hundredWord;
    return `${hundredWord} ${naturalUrduNumber(rest)}`;
  }
  // Very large: digit-by-digit with Urdu digit words
  return String(n)
    .split('')
    .map((d) => URDU_DIGIT_WORDS[d] || d)
    .join(' ');
}

/**
 * Urdu waiting-hall wording (text). Audio uses approved segment MP3s separately.
 * Example: "ٹکٹ نمبر ای، صفر صفر ایک، براہِ کرم کاؤنٹر نمبر دو پر تشریف لائیں۔"
 */
function getUrduAnnouncementMessage(ticketNumber, counterNumber, isRecall = false) {
  const ticketSpoken = spellUrduTicket(ticketNumber);
  const counterSpoken = naturalUrduNumber(counterNumber);
  const body =
    `ٹکٹ نمبر ${ticketSpoken}، براہِ کرم کاؤنٹر نمبر ${counterSpoken} پر تشریف لائیں۔`;
  if (isRecall) {
    return `ایک بار پھر، ${body}`;
  }
  return body;
}

function createLanguageResolver(getSettingsFn, options = {}) {
  const ttlMs = options.ttlMs !== undefined ? options.ttlMs : 5000;
  const fallback = normalizeVoiceLanguage(options.fallback) || 'ur';
  let cached = null;
  let cachedAt = 0;

  async function resolveFromSettings() {
    const now = Date.now();
    if (cached && now - cachedAt < ttlMs) {
      return cached;
    }
    try {
      const settings = typeof getSettingsFn === 'function' ? await getSettingsFn() : null;
      const voiceSettings = settings?.voiceSettings || settings?.voice_settings || {};
      const fromVoice = normalizeVoiceLanguage(voiceSettings.language);
      const fromRoot = normalizeVoiceLanguage(settings?.language);
      cached = fromVoice || fromRoot || fallback;
      cachedAt = now;
      return cached;
    } catch (err) {
      console.warn('⚠️ voiceLanguage: settings lookup failed, using fallback:', err.message);
      return fallback;
    }
  }

  function invalidate() {
    cached = null;
    cachedAt = 0;
  }

  async function resolveEffectiveLanguage(explicit) {
    const fromExplicit = normalizeVoiceLanguage(explicit);
    if (fromExplicit) return fromExplicit;
    return resolveFromSettings();
  }

  return {
    resolveFromSettings,
    resolveEffectiveLanguage,
    invalidate,
    normalizeVoiceLanguage,
  };
}

module.exports = {
  normalizeVoiceLanguage,
  spellEnglishChars,
  spellEnglishTicket,
  naturalEnglishNumber,
  spellUrduTicket,
  naturalUrduNumber,
  getEnglishAnnouncementMessage,
  getUrduAnnouncementMessage,
  createLanguageResolver,
  ENGLISH_DIGIT_WORDS,
  ENGLISH_LETTER_WORDS,
  URDU_DIGIT_WORDS,
  URDU_LETTER_WORDS,
};
