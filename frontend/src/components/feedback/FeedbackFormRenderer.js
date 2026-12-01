import React from 'react';
import { Star, Check } from 'lucide-react';
import './FeedbackFormRenderer.css';

const RTL_LANGS = new Set(['ur', 'ar', 'ps', 'fa', 'sd', 'he']);

const EMOJI_SCALES = {
  5: [
    { value: 1, symbol: '😡', labels: { en: 'Very Poor', ur: 'بہت خراب' } },
    { value: 2, symbol: '😕', labels: { en: 'Poor', ur: 'خراب' } },
    { value: 3, symbol: '😐', labels: { en: 'Average', ur: 'اوسط' } },
    { value: 4, symbol: '🙂', labels: { en: 'Good', ur: 'اچھا' } },
    { value: 5, symbol: '😍', labels: { en: 'Excellent', ur: 'بہترین' } }
  ],
  3: [
    { value: 1, symbol: '😞', labels: { en: 'Unsatisfied', ur: 'غیر مطمئن' } },
    { value: 2, symbol: '😐', labels: { en: 'Neutral', ur: 'معتدل' } },
    { value: 3, symbol: '😊', labels: { en: 'Satisfied', ur: 'مطمئن' } }
  ]
};

export function pickLocale(map, lang = 'en', fallback = 'en') {
  if (!map) return '';
  if (typeof map === 'string') return map;
  const l = String(lang || 'en').toLowerCase();
  return map[l] || map[fallback] || map.en || Object.values(map).find((v) => typeof v === 'string' && v.trim()) || '';
}

export function isRtl(lang = 'en') {
  return RTL_LANGS.has(String(lang || 'en').toLowerCase().split('-')[0]);
}

const FeedbackFormRenderer = ({
  questions = [],
  answers = {},
  onChange,
  language = 'en',
  errors = {},
  touchMode = false,
  disabled = false
}) => {
  const rtl = isRtl(language);
  const enabledQuestions = (questions || []).filter((q) => q.isEnabled !== false);

  const setVal = (key, value) => {
    if (disabled || typeof onChange !== 'function') return;
    onChange({ ...answers, [key]: value });
  };

  const toggleCheckbox = (key, optKey, maxSelect) => {
    if (disabled || typeof onChange !== 'function') return;
    const current = Array.isArray(answers[key]) ? answers[key] : [];
    if (current.includes(optKey)) {
      setVal(key, current.filter((k) => k !== optKey));
    } else {
      if (maxSelect && current.length >= maxSelect) return;
      setVal(key, [...current, optKey]);
    }
  };

  return (
    <div
      className={`fb-renderer ${touchMode ? 'fb-renderer--touch' : ''} ${rtl ? 'fb-renderer--rtl' : ''}`}
      dir={rtl ? 'rtl' : 'ltr'}
    >
      {enabledQuestions.map((q, idx) => {
        const qKey = q.questionKey || q.question_key;
        const qType = q.questionType || q.question_type;
        const cfg = q.config || {};
        const val = answers[qKey];
        const errMsg = errors[qKey];
        const labelText = pickLocale(q.label, language) || qKey;
        const helpText = pickLocale(q.helpText || q.help_text, language);

        return (
          <div key={qKey || idx} className={`fb-question-card ${errMsg ? 'fb-question-card--error' : ''}`}>
            <div className="fb-question-header">
              <span className="fb-question-index">{idx + 1}</span>
              <div className="fb-question-titles">
                <label className="fb-question-label">
                  {labelText}
                  {q.isRequired && <span className="fb-required-star" aria-label="Required"> *</span>}
                </label>
                {helpText && <p className="fb-question-help">{helpText}</p>}
              </div>
            </div>

            <div className="fb-question-input">
              {qType === 'rating' && (
                <div className="fb-star-row" role="radiogroup" aria-label={labelText}>
                  {Array.from({ length: parseInt(cfg.maxStars, 10) === 10 ? 10 : 5 }, (_, i) => i + 1).map((n) => {
                    const active = Number(val) >= n;
                    return (
                      <button
                        key={n}
                        type="button"
                        disabled={disabled}
                        className={`fb-star-btn ${active ? 'active' : ''}`}
                        onClick={() => setVal(qKey, n)}
                        aria-label={`${n} / ${cfg.maxStars || 5}`}
                        aria-checked={Number(val) === n}
                        role="radio"
                      >
                        <Star size={touchMode ? 36 : 26} fill={active ? '#f59e0b' : 'none'} stroke={active ? '#d97706' : '#94a3b8'} />
                        <span className="fb-star-num">{n}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              {qType === 'emoji' && (
                <div className="fb-emoji-row" role="radiogroup" aria-label={labelText}>
                  {(EMOJI_SCALES[parseInt(cfg.scale, 10) === 3 ? 3 : 5]).map((item) => {
                    const selected = Number(val) === item.value;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        disabled={disabled}
                        className={`fb-emoji-btn ${selected ? 'selected' : ''}`}
                        onClick={() => setVal(qKey, item.value)}
                        role="radio"
                        aria-checked={selected}
                      >
                        <span className="fb-emoji-symbol" role="img" aria-hidden="true">{item.symbol}</span>
                        <span className="fb-emoji-label">{pickLocale(item.labels, language)}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              {qType === 'yes_no' && (
                <div className="fb-yesno-row" role="radiogroup" aria-label={labelText}>
                  <button
                    type="button"
                    disabled={disabled}
                    className={`fb-choice-tile fb-yesno-tile ${val === true ? 'selected yes' : ''}`}
                    onClick={() => setVal(qKey, true)}
                    role="radio"
                    aria-checked={val === true}
                  >
                    {pickLocale(cfg.yesLabel || { en: 'Yes', ur: 'جی ہاں' }, language)}
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    className={`fb-choice-tile fb-yesno-tile ${val === false ? 'selected no' : ''}`}
                    onClick={() => setVal(qKey, false)}
                    role="radio"
                    aria-checked={val === false}
                  >
                    {pickLocale(cfg.noLabel || { en: 'No', ur: 'نہیں' }, language)}
                  </button>
                </div>
              )}

              {qType === 'multiple_choice' && (
                <div className="fb-options-grid" role="radiogroup" aria-label={labelText}>
                  {(cfg.options || []).map((opt) => {
                    const selected = val === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        disabled={disabled}
                        className={`fb-choice-tile ${selected ? 'selected' : ''}`}
                        onClick={() => setVal(qKey, opt.key)}
                        role="radio"
                        aria-checked={selected}
                      >
                        <span className="fb-radio-dot">{selected ? <Check size={14} /> : null}</span>
                        <span>{pickLocale(opt.labels || opt.label, language) || opt.key}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              {qType === 'checkbox' && (
                <div className="fb-options-grid" role="group" aria-label={labelText}>
                  {(cfg.options || []).map((opt) => {
                    const selected = Array.isArray(val) && val.includes(opt.key);
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        disabled={disabled}
                        className={`fb-choice-tile ${selected ? 'selected' : ''}`}
                        onClick={() => toggleCheckbox(qKey, opt.key, cfg.maxSelect)}
                        aria-pressed={selected}
                      >
                        <span className="fb-check-box">{selected ? <Check size={14} /> : null}</span>
                        <span>{pickLocale(opt.labels || opt.label, language) || opt.key}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              {qType === 'numeric_scale' && (() => {
                const min = Number.isFinite(Number(cfg.min)) ? Number(cfg.min) : 0;
                const max = Number.isFinite(Number(cfg.max)) ? Number(cfg.max) : 10;
                const nums = [];
                for (let n = min; n <= max; n++) nums.push(n);
                return (
                  <div className="fb-scale-wrap">
                    <div className="fb-scale-row" role="radiogroup" aria-label={labelText}>
                      {nums.map((n) => {
                        const selected = val !== undefined && val !== null && Number(val) === n;
                        return (
                          <button
                            key={n}
                            type="button"
                            disabled={disabled}
                            className={`fb-scale-btn ${selected ? 'selected' : ''}`}
                            onClick={() => setVal(qKey, n)}
                            role="radio"
                            aria-checked={selected}
                          >
                            {n}
                          </button>
                        );
                      })}
                    </div>
                    {(pickLocale(cfg.minLabel, language) || pickLocale(cfg.maxLabel, language)) && (
                      <div className="fb-scale-anchors">
                        <span>{pickLocale(cfg.minLabel, language)}</span>
                        <span>{pickLocale(cfg.maxLabel, language)}</span>
                      </div>
                    )}
                  </div>
                );
              })()}

              {qType === 'free_text' && (
                <div className="fb-text-wrap">
                  <textarea
                    className="fb-textarea"
                    rows={touchMode ? 4 : 3}
                    maxLength={cfg.maxLength || 500}
                    disabled={disabled}
                    value={typeof val === 'string' ? val : ''}
                    placeholder={pickLocale(cfg.placeholder, language) || (rtl ? 'اپنی رائے یہاں لکھیں...' : 'Write your comments here...')}
                    onChange={(e) => setVal(qKey, e.target.value)}
                  />
                  <div className="fb-char-count">
                    {(typeof val === 'string' ? val.length : 0)} / {cfg.maxLength || 500}
                  </div>
                </div>
              )}
            </div>

            {errMsg && <div className="fb-error-text">{errMsg}</div>}
          </div>
        );
      })}
    </div>
  );
};

export default FeedbackFormRenderer;
