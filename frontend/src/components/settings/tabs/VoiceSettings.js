import React, { useState } from 'react';
import { 
  Volume2, 
  Mic, 
  Radio, 
  Play, 
  VolumeX, 
  Sparkles, 
  Languages, 
  Sliders, 
  Zap,
  CheckCircle2
} from 'lucide-react';
import universalVoiceService from '../../../services/voiceService';

const VoiceSettings = ({ settings, onInputChange, setHasUnsavedChanges, setMessage }) => {
  const [isPlayingTest, setIsPlayingTest] = useState(false);

  const voiceSettings = settings?.voiceSettings || {
    volume: 1.0,
    rate: 0.85,
    pitch: 1.1,
    language: settings?.language === 'ur' ? 'urdu' : 'english',
    autoPlay: true,
    chimeType: 'bell'
  };

  const handleVoiceChange = (field, value) => {
    onInputChange(`voiceSettings.${field}`, value);
    // Also update voiceService in-memory settings
    if (universalVoiceService && universalVoiceService.updateSettings) {
      universalVoiceService.updateSettings({
        [field === 'volume' ? 'voiceVolume' : field === 'rate' ? 'voiceRate' : field === 'pitch' ? 'voicePitch' : field]: value
      });
    }
  };

  const testVoiceCall = async () => {
    try {
      setIsPlayingTest(true);
      setMessage('Testing voice announcement...');

      // Route test through the same engine used for live queue announcements
      if (universalVoiceService && typeof universalVoiceService.updateSettings === 'function') {
        universalVoiceService.updateSettings({
          voiceVolume: voiceSettings.volume ?? 1.0,
          voiceRate: voiceSettings.rate ?? 0.85,
          voicePitch: voiceSettings.pitch ?? 1.1,
          language: voiceSettings.language || 'english',
          soundNotifications: true,
          autoPlay: true
        });
      }

      if (universalVoiceService && typeof universalVoiceService.processAnnouncement === 'function') {
        if (typeof universalVoiceService.unlockAudioPipeline === 'function') {
          await universalVoiceService.unlockAudioPipeline().catch(() => {});
        }
        const result = await universalVoiceService.processAnnouncement({
          ticketNumber: 'A101',
          counterNumber: 1,
          isRecall: false,
          language: voiceSettings.language || 'english',
          timestamp: Date.now(),
          contract: 'announcement',
          announcementId: `settings-voice-test-${Date.now()}`
        });
        if (result && result.queued === false && result.reason && result.reason !== 'duplicate_announcement') {
          setMessage(`Voice test could not play (${result.reason}). Check volume, voice pack, and browser audio permissions.`);
        } else {
          setMessage(`Voice test triggered (${voiceSettings.language || 'english'} mode) through the live announcement pipeline.`);
        }
        setTimeout(() => setMessage(''), 4000);
        setIsPlayingTest(false);
        return;
      }

      // Fallback: browser speech synthesis when voice service is unavailable
      const sampleTextUrdu = "ٹکٹ نمبر A101، کاؤنٹر نمبر 1 پر تشریف لائیں";
      const sampleTextEnglish = "Ticket Number A-101, please proceed to Counter 1";
      const lang = voiceSettings.language || 'english';

      if (window.speechSynthesis) {
        window.speechSynthesis.cancel();
        const speakSingle = (text, bcp47) => new Promise((resolve) => {
          const utterance = new SpeechSynthesisUtterance(text);
          utterance.volume = voiceSettings.volume ?? 1.0;
          utterance.rate = voiceSettings.rate ?? 0.85;
          utterance.pitch = voiceSettings.pitch ?? 1.1;
          utterance.lang = bcp47;
          utterance.onend = resolve;
          utterance.onerror = resolve;
          window.speechSynthesis.speak(utterance);
        });
        if (lang === 'both') {
          await speakSingle(sampleTextEnglish, 'en-US');
          await speakSingle(sampleTextUrdu, 'ur-PK');
        } else if (lang === 'urdu') {
          await speakSingle(sampleTextUrdu, 'ur-PK');
        } else {
          await speakSingle(sampleTextEnglish, 'en-US');
        }
        setIsPlayingTest(false);
        setMessage('Voice test completed (browser speech fallback)!');
        setTimeout(() => setMessage(''), 3000);
      } else {
        setIsPlayingTest(false);
        setMessage('No voice announcement engine available in this environment');
        setTimeout(() => setMessage(''), 3000);
      }
    } catch (err) {
      console.error('Error during voice test:', err);
      setIsPlayingTest(false);
      setMessage('Error during voice test: ' + err.message);
      setTimeout(() => setMessage(''), 3000);
    }
  };

  return (
    <div className="settings-tab-content-root">
      {/* 1. Voice Engine & Synthesis Controls */}
      <div className="settings-section-card">
        <div className="settings-section-header">
          <div className="section-title-wrap">
            <h2>
              <Volume2 size={20} color="#0284c7" />
              Voice Announcements & Audio System
            </h2>
            <p>Configure automated speech synthesizer, Urdu/English multilingual tokens, and volume levels</p>
          </div>
        </div>

        <div className="settings-grid-2col">
          {/* Announcement Language */}
          <div className="setting-item-card">
            <div className="setting-card-icon accent-indigo">
              <Languages size={18} />
            </div>
            <div className="setting-card-body">
              <label htmlFor="voice-lang-select" className="setting-field-label">
                Announcement Voice Language
              </label>
              <select
                id="voice-lang-select"
                className="form-input-select"
                value={voiceSettings.language || 'english'}
                onChange={(e) => handleVoiceChange('language', e.target.value)}
              >
                <option value="english">English (Ticket Number A-101, Counter 1)</option>
                <option value="urdu">Urdu (ٹکٹ نمبر A101، کاؤنٹر 1)</option>
                <option value="both">Bilingual (English + Urdu Sequential)</option>
              </select>
              <div className="setting-field-desc">
                Primary pronunciation format used for waiting hall speakers when tickets are called.
              </div>
            </div>
          </div>

          {/* Voice Volume Level */}
          <div className="setting-item-card">
            <div className="setting-card-icon accent-emerald">
              <Volume2 size={18} />
            </div>
            <div className="setting-card-body">
              <div className="slider-group-wrap">
                <div className="slider-val-header">
                  <label htmlFor="voice-volume-slider" className="setting-field-label">
                    Announcement Volume
                  </label>
                  <span className="slider-current-badge">
                    {Math.round((voiceSettings.volume ?? 1.0) * 100)}%
                  </span>
                </div>
                <input
                  id="voice-volume-slider"
                  type="range"
                  className="custom-range-slider"
                  min="0"
                  max="1"
                  step="0.05"
                  value={voiceSettings.volume ?? 1.0}
                  onChange={(e) => handleVoiceChange('volume', parseFloat(e.target.value))}
                />
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.7rem', color: '#94a3b8' }}>
                  <span>0% (Muted)</span>
                  <span>50%</span>
                  <span>100% (Maximum)</span>
                </div>
              </div>
              <div className="setting-field-desc">
                Master audio gain for token call chimes and synthesized announcements.
              </div>
            </div>
          </div>

          {/* Speech Rate (Speed) */}
          <div className="setting-item-card">
            <div className="setting-card-icon accent-amber">
              <Sliders size={18} />
            </div>
            <div className="setting-card-body">
              <div className="slider-group-wrap">
                <div className="slider-val-header">
                  <label htmlFor="voice-rate-slider" className="setting-field-label">
                    Speech Rate (Pace)
                  </label>
                  <span className="slider-current-badge">
                    {(voiceSettings.rate ?? 0.85).toFixed(2)}x
                  </span>
                </div>
                <input
                  id="voice-rate-slider"
                  type="range"
                  className="custom-range-slider"
                  min="0.5"
                  max="1.5"
                  step="0.05"
                  value={voiceSettings.rate ?? 0.85}
                  onChange={(e) => handleVoiceChange('rate', parseFloat(e.target.value))}
                />
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.7rem', color: '#94a3b8' }}>
                  <span>0.5x (Slow)</span>
                  <span>0.85x (Recommended)</span>
                  <span>1.5x (Fast)</span>
                </div>
              </div>
              <div className="setting-field-desc">
                Speed of voice pronunciation. Slightly slower speeds (0.85x) improve applicant clarity in waiting halls.
              </div>
            </div>
          </div>

          {/* Speech Pitch */}
          <div className="setting-item-card">
            <div className="setting-card-icon accent-purple">
              <Mic size={18} />
            </div>
            <div className="setting-card-body">
              <div className="slider-group-wrap">
                <div className="slider-val-header">
                  <label htmlFor="voice-pitch-slider" className="setting-field-label">
                    Voice Pitch / Tone
                  </label>
                  <span className="slider-current-badge">
                    {(voiceSettings.pitch ?? 1.1).toFixed(2)}
                  </span>
                </div>
                <input
                  id="voice-pitch-slider"
                  type="range"
                  className="custom-range-slider"
                  min="0.6"
                  max="1.6"
                  step="0.05"
                  value={voiceSettings.pitch ?? 1.1}
                  onChange={(e) => handleVoiceChange('pitch', parseFloat(e.target.value))}
                />
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.7rem', color: '#94a3b8' }}>
                  <span>0.6 (Deep)</span>
                  <span>1.1 (Natural)</span>
                  <span>1.6 (High)</span>
                </div>
              </div>
              <div className="setting-field-desc">
                Frequency modulation for voice output clarity through public address speakers.
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 2. Interactive Voice Diagnostic Test Bench */}
      <div className="settings-section-card">
        <div className="settings-section-header">
          <div className="section-title-wrap">
            <h2>
              <Play size={20} color="#0284c7" />
              Live Audio Benchmark & Test Announcement
            </h2>
            <p>Instantly test and verify current speech synthesis settings on your audio output device</p>
          </div>
        </div>

        <div className="setting-item-card full-width" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            <div className="setting-card-icon accent-emerald" style={{ width: 44, height: 44 }}>
              <Mic size={22} />
            </div>
            <div>
              <div style={{ fontSize: '0.92rem', fontWeight: 700, color: '#0f172a' }}>
                Test Applicant Call Announcement
              </div>
              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted, #64748b)', marginTop: 2 }}>
                Plays sample announcement: <em>&ldquo;Ticket Number A-101, please proceed to Counter 1&rdquo;</em> / <span lang="ur">&ldquo;ٹکٹ نمبر A101، کاؤنٹر نمبر 1 پر تشریف لائیں&rdquo;</span>
              </div>
            </div>
          </div>

          <button
            type="button"
            className="btn-primary-action"
            onClick={testVoiceCall}
            disabled={isPlayingTest}
          >
            {isPlayingTest ? (
              <>
                <div className="settings-skeleton-spinner" style={{ width: 14, height: 14, borderWidth: 2 }} />
                Playing Announcement...
              </>
            ) : (
              <>
                <Play size={15} />
                Play Test Voice
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};

export default VoiceSettings;
