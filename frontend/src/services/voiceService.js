import React from 'react';
import { getBaseUrl } from '../utils/getBaseUrl';

// ✅ ENHANCED: UNIVERSAL VOICE SERVICE - CENTRALIZED MULTI-PC SYSTEM
class UniversalVoiceService {
  constructor() {
    this.speechEngine = null;
    this.voiceReady = false;
    this.selectedVoice = null;
    this.isSpeaking = false;
    this.socket = null;
    this.backendBaseUrl = null; // ✅ MULTI-PC FIX: Store backend URL from socket
    this.fallbackMode = false;
    this.audioContext = null;
    this.audioElements = new Map();
    this.currentAudio = null;
    this.audioCache = new Map();
    this.isMP3Supported = true;
    this.voiceQueue = [];
    this.isProcessingQueue = false;
    this.queueLoopGeneration = 0;
    this.centralizedMode = true; // ✅ MULTI-PC SUPPORT
    /** Gap between successive local announcements (ms). Kept tiny — overlap prevented by serial queue. */
    this.interAnnouncementGapMs = 80;
    /** Structured latency samples (no PII) — capped */
    this.latencyDiagnostics = [];
    this.maxLatencyDiagnostics = 100;
    
    this.recentAnnouncements = new Map();
    // Track announcement IDs already accepted for playback (dedupe reconnects without calling them "stale")
    this.seenAnnouncementMap = new Map();
    this.maxQueueSize = 40;
    
    // ✅ QMS-009: Autoplay & Audio Pipeline State Tracking
    this.autoplayState = 'unknown'; // 'unknown' | 'ready' | 'blocked' | 'muted' | 'disabled'
    this.autoplayBlocked = false;
    this.audioPipelineUnlocked = false;
    this.lastAudioError = null;
    this.lastPlaybackDiagnostic = null;
    this.englishVoiceState = 'unknown'; // 'unknown' | 'available' | 'unavailable'
    this.englishVoiceDiagnostic = null;
    this.queueOverloadDiagnostic = null;
    this.stateListeners = new Set();
    this.announcementListeners = new Set();
    
    // ✅ CENTRALIZED SYSTEM SETTINGS
    this.settings = {
      autoPlay: true,
      soundNotifications: true,
      voiceVolume: 1.0,
      voiceRate: 0.85,
      voicePitch: 1.2,
      language: 'urdu',
      centralizedSystem: true
    };
    
    this.init();
  }

  // ✅ Announcement lifecycle listeners (used for audio ducking / video sound muting)
  addAnnouncementListener(listener) {
    if (!this.announcementListeners) this.announcementListeners = new Set();
    this.announcementListeners.add(listener);
    return () => this.announcementListeners.delete(listener);
  }

  notifyAnnouncementStart(announcement) {
    if (this.announcementListeners) {
      for (const listener of this.announcementListeners) {
        try {
          if (typeof listener.onStart === 'function') listener.onStart(announcement);
        } catch (_) {}
      }
    }
    this.notifyListeners();
  }

  notifyAnnouncementEnd(announcement, result) {
    if (this.announcementListeners) {
      for (const listener of this.announcementListeners) {
        try {
          if (typeof listener.onEnd === 'function') listener.onEnd(announcement, result);
        } catch (_) {}
      }
    }
    this.notifyListeners();
  }

  // ✅ QMS-009: Subscriber pattern for instant UI state reflection
  subscribe(callback) {
    if (typeof callback === 'function') {
      this.stateListeners.add(callback);
      return () => this.stateListeners.delete(callback);
    }
    return () => {};
  }

  notifyListeners() {
    const status = this.getVoiceStatus();
    for (const listener of this.stateListeners) {
      try {
        listener(status);
      } catch (e) {
        // Ignore subscriber error
      }
    }
  }

  // ✅ QMS-009: Honest audio readiness feedback (never claims physical speaker audibility)
  getAudioReadinessText() {
    if (!this.settings.autoPlay || !this.settings.soundNotifications) {
      return 'Announcements disabled in display settings';
    }
    if (this.settings.voiceVolume === 0) {
      return 'Audio muted (volume set to 0%)';
    }
    if (this.autoplayBlocked) {
      return "Audio blocked by browser policy — Click 'Enable sound'";
    }
    if (this.queueOverloadDiagnostic) {
      return this.queueOverloadDiagnostic.message;
    }
    if (
      this.lastPlaybackDiagnostic &&
      this.lastPlaybackDiagnostic.success === false &&
      this.lastPlaybackDiagnostic.method === 'segment_sequence'
    ) {
      return `Urdu announcement incomplete — missing/failed clip: ${
        this.lastPlaybackDiagnostic.failedSegment || this.lastAudioError || 'unknown'
      }`;
    }
    const lang = this.normalizeAnnouncementLanguage(this.settings.language);
    if ((lang === 'en' || lang === 'both') && this.englishVoiceState === 'unavailable') {
      return (this.englishVoiceDiagnostic && this.englishVoiceDiagnostic.message) ||
        'No approved English voice on this display — English announcements will not play';
    }
    if (this.autoplayState === 'ready' || this.audioPipelineUnlocked) {
      return 'Audio pipeline active (browser audio unlocked)';
    }
    return 'Audio pipeline ready (browser audio unlocked)';
  }

  refreshEnglishVoiceStatus() {
    if (typeof window === 'undefined' || !this.speechEngine) {
      this.englishVoiceState = 'unknown';
      return this.englishVoiceState;
    }
    const voices = this.speechEngine.getVoices() || [];
    const englishVoice = this.findBestEnglishVoice(voices);
    this.selectedEnglishVoice = englishVoice;
    if (englishVoice) {
      this.englishVoiceState = 'available';
      this.englishVoiceDiagnostic = null;
    } else {
      this.englishVoiceState = 'unavailable';
      this.englishVoiceDiagnostic = {
        code: 'english_voice_unavailable',
        message:
          'No approved English speech voice is installed on this display device. English announcements will not play. Urdu audio will not be substituted for English.',
        checkedAt: new Date().toISOString()
      };
    }
    this.notifyListeners();
    return this.englishVoiceState;
  }

  setEnglishVoiceUnavailableDiagnostic(ticketNumber) {
    this.englishVoiceState = 'unavailable';
    this.englishVoiceDiagnostic = {
      code: 'english_voice_unavailable',
      message:
        'No approved English speech voice is installed on this display device. English announcements will not play. Urdu audio will not be substituted for English.',
      ticketNumber: ticketNumber || null,
      checkedAt: new Date().toISOString()
    };
    this.lastPlaybackDiagnostic = {
      method: 'speech_unavailable',
      error: 'no_verified_english_voice',
      ticketNumber,
      language: 'en',
      timestamp: new Date()
    };
    this.notifyListeners();
  }

  // ✅ QMS-009: Probe browser autoplay capability without disrupting active queue
  async checkAutoplayCapability() {
    if (typeof window === 'undefined') return { state: 'ready', blocked: false };

    // 1. If AudioContext exists and is running, audio is ready
    if (this.audioContext && this.audioContext.state === 'running') {
      this.autoplayState = 'ready';
      this.autoplayBlocked = false;
      this.audioPipelineUnlocked = true;
      this.notifyListeners();
      return { state: 'ready', blocked: false };
    }

    // 2. Try resuming AudioContext if suspended (succeeds in Electron / Kiosk with no-user-gesture-required)
    if (this.audioContext && this.audioContext.state === 'suspended') {
      try {
        await this.audioContext.resume();
        if (this.audioContext.state === 'running') {
          this.autoplayState = 'ready';
          this.autoplayBlocked = false;
          this.audioPipelineUnlocked = true;
          this.notifyListeners();
          return { state: 'ready', blocked: false };
        }
      } catch (_) {}
    }

    // 3. Test silent micro-probe with HTMLAudioElement
    try {
      const probeAudio = new Audio('data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA');
      probeAudio.volume = 0;
      const playPromise = probeAudio.play();
      if (playPromise !== undefined) {
        await playPromise;
        probeAudio.pause();
        this.autoplayState = 'ready';
        this.autoplayBlocked = false;
        this.audioPipelineUnlocked = true;
        this.notifyListeners();
        return { state: 'ready', blocked: false };
      }
    } catch (err) {
      if (err && (err.name === 'NotAllowedError' || String(err).includes('interact') || String(err).includes('NotAllowedError'))) {
        this.autoplayState = 'blocked';
        this.autoplayBlocked = true;
        this.audioPipelineUnlocked = false;
        this.lastAudioError = 'NotAllowedError: Autoplay requires user interaction';
        this.notifyListeners();
        return { state: 'blocked', blocked: true, reason: 'browser_not_allowed' };
      }
    }

    // If AudioContext remains suspended
    if (this.audioContext && this.audioContext.state === 'suspended') {
      this.autoplayState = 'blocked';
      this.autoplayBlocked = true;
      this.audioPipelineUnlocked = false;
      this.notifyListeners();
      return { state: 'blocked', blocked: true, reason: 'audio_context_suspended' };
    }

    return { state: this.autoplayState, blocked: this.autoplayBlocked };
  }

  // ✅ QMS-009: Unlocks both AudioContext and HTMLAudioElement during user gesture
  async unlockAudioPipeline() {
    console.log('🔊 User interaction gesture: Unlocking audio pipeline...');
    let resumedContext = false;
    let unlockedElement = false;

    // 1. Resume AudioContext
    try {
      if (!this.audioContext) {
        this.initFallbackMode();
      }
      if (this.audioContext && this.audioContext.state === 'suspended') {
        await this.audioContext.resume();
      }
      resumedContext = this.audioContext && this.audioContext.state === 'running';
    } catch (e) {
      console.warn('⚠️ AudioContext unlock warning:', e.message);
    }

    // 2. Unlock HTMLAudioElement playback via user gesture
    try {
      const silentAudio = new Audio('data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA');
      silentAudio.volume = 0.05;
      const playPromise = silentAudio.play();
      if (playPromise !== undefined) {
        await playPromise;
        silentAudio.pause();
        unlockedElement = true;
      }
    } catch (e) {
      console.warn('⚠️ HTMLAudioElement unlock warning:', e.message);
    }

    this.autoplayBlocked = false;
    this.autoplayState = 'ready';
    this.audioPipelineUnlocked = true;
    this.lastAudioError = null;

    console.log(`✅ Audio pipeline unlocked: AudioContext=${resumedContext ? 'RUNNING' : this.audioContext?.state}, HTMLAudioElement=${unlockedElement ? 'UNLOCKED' : 'UNKNOWN'}`);
    this.notifyListeners();

    // Warm frequently used Urdu segment atoms + common composed announcements
    this.preloadCommonUrduAssets().catch(() => {});

    // Resume any announcements that arrived while autoplay was blocked.
    if (this.voiceQueue.length > 0 && !this.isProcessingQueue) {
      this.scheduleVoiceQueueProcessing();
    }

    return {
      success: true,
      audioContextState: this.audioContext ? this.audioContext.state : 'unsupported',
      audioPipelineUnlocked: true
    };
  }

  /**
   * Preload phrase/letter/digit segments and common ticket announcements.
   * Safe no-op if backend unreachable — never blocks unlock.
   */
  async preloadCommonUrduAssets() {
    try {
      const base = this.getBackendBaseUrl();
      if (!base) return { successful: 0, total: 0 };
      const segmentFiles = [
        'phrase_ticket_number.mp3',
        'phrase_to_counter.mp3',
        'phrase_tashreef.mp3',
        'phrase_once_again.mp3',
        'pause_short.mp3',
        'letter_A.mp3',
        'letter_E.mp3',
        'digit_0.mp3',
        'digit_1.mp3',
        'digit_2.mp3',
      ];
      const composedFiles = [
        'A001-counter1.mp3',
        'A002-counter1.mp3',
        'E001-counter1.mp3',
        'E002-counter1.mp3',
        'A001-counter1-recall.mp3',
        'E001-counter1-recall.mp3',
      ];
      const urls = [
        ...segmentFiles.map((f) => `${base}/audio/ur/segments/${f}`),
        ...composedFiles.map((f) => `${base}/audio/ur/${f}`),
      ];
      return await this.preloadAudio(urls);
    } catch (e) {
      console.warn('⚠️ Common Urdu asset preload skipped:', e.message);
      return { successful: 0, total: 0 };
    }
  }

  // Alias for unlockAudioPipeline
  enableAnnouncements() {
    return this.unlockAudioPipeline();
  }

  setSocket(socket) {
    this.socket = socket;
    
    // ✅ MULTI-PC FIX: Extract backend URL from socket connection
    if (socket && socket.io && socket.io.uri) {
      // Socket.io URI format: http://host:port
      this.backendBaseUrl = socket.io.uri;
      console.log('🔊 CENTRALIZED: Socket set for voice service');
      console.log('🔊 CENTRALIZED: Backend URL extracted from socket:', this.backendBaseUrl);
    } else if (socket && socket.connected) {
      // Fallback: Try to get from socket manager
      try {
        const manager = socket.io || socket._io;
        if (manager && manager.uri) {
          this.backendBaseUrl = manager.uri;
          console.log('🔊 CENTRALIZED: Backend URL from socket manager:', this.backendBaseUrl);
        }
      } catch (e) {
        console.warn('⚠️ Could not extract backend URL from socket, using fallback');
      }
    }
    
    // Fallback to environment variable if socket URL not available
    if (!this.backendBaseUrl) {
      this.backendBaseUrl = this.getBackendBaseUrlFromEnv();
      console.log('🔊 CENTRALIZED: Using environment variable for backend URL:', this.backendBaseUrl);
    }
  }

  init() {
    // Check browser support
    if (!('speechSynthesis' in window)) {
      console.warn('❌ Speech synthesis not supported, using MP3 mode only');
      this.fallbackMode = true;
    }

    // Check MP3 support
    const audio = new Audio();
    this.isMP3Supported = !!audio.canPlayType && (
      audio.canPlayType('audio/mp3') !== '' ||
      audio.canPlayType('audio/mpeg') !== ''
    );

    console.log(`🔊 CENTRALIZED MP3 Support: ${this.isMP3Supported ? '✅' : '❌'}`);
    console.log(`🔊 CENTRALIZED System: ${this.centralizedMode ? 'ACTIVE' : 'INACTIVE'}`);

    this.speechEngine = window.speechSynthesis;
    this.loadVoices();
    
    // Additional fallback initialization
    this.initFallbackMode();

    // ✅ AUTO-RECONNECT FOR CENTRALIZED SYSTEM
    this.setupAutoReconnect();
  }

  setupAutoReconnect() {
    // Auto-reload voices every 30 seconds
    setInterval(() => {
      this.loadVoices();
    }, 30000);

    // Clean up audio cache every hour
    setInterval(() => {
      this.cleanupAudioCache();
    }, 3600000);
  }

  initFallbackMode() {
    // Create audio context for fallback sounds
    try {
      this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
      console.log('✅ Audio context created for fallback sounds');
    } catch (error) {
      console.warn('❌ Audio context not supported:', error);
    }
  }

  loadVoices() {
    if (!this.speechEngine) return;

    const loadAvailableVoices = () => {
      const voices = this.speechEngine.getVoices();
      console.log(`🔊 Available voices: ${voices.length}`);

      const urduVoice = this.findBestUrduVoice(voices);
      const englishVoice = this.findBestEnglishVoice(voices);
      this.selectedUrduVoice = urduVoice;
      this.selectedEnglishVoice = englishVoice;
      // Keep selectedVoice as Urdu for backward compatibility with diagnostics
      this.selectedVoice = urduVoice || englishVoice || null;
      this.voiceReady = Boolean(urduVoice || englishVoice);

      if (urduVoice) {
        console.log('✅ CENTRALIZED Urdu voice loaded:', urduVoice.name);
      } else {
        console.log('ℹ️ No genuine Urdu speech synthesis voice available on this host');
      }
      if (englishVoice) {
        console.log('✅ CENTRALIZED English voice loaded:', englishVoice.name);
      } else {
        console.log('ℹ️ No approved English speech synthesis voice available on this host');
      }
      this.refreshEnglishVoiceStatus();
    };

    if (this.speechEngine.getVoices().length > 0) {
      loadAvailableVoices();
    } else {
      this.speechEngine.addEventListener('voiceschanged', loadAvailableVoices);
    }
  }

  normalizeAnnouncementLanguage(raw) {
    const parse = (value) => {
      if (value === undefined || value === null || value === '') return null;
      const v = String(value).trim().toLowerCase();
      if (v === 'en' || v === 'english' || v === 'eng') return 'en';
      if (v === 'ur' || v === 'urdu' || v === 'urd') return 'ur';
      if (v === 'both' || v === 'bilingual') return 'both';
      return null;
    };
    return parse(raw) || parse(this.settings?.language) || 'ur';
  }

  findBestUrduVoice(voices) {
    if (!voices || voices.length === 0) return null;

    const scoredVoices = voices.map(voice => {
      let score = 0;
      const voiceLang = (voice.lang || '').toLowerCase();
      const voiceName = (voice.name || '').toLowerCase();

      // STRICT: Must be an actual Urdu voice. Never consider English/other default voices as Urdu.
      const isUrdu = voiceLang.includes('ur') || voiceName.includes('urdu') || voiceName.includes('pakistan');
      if (!isUrdu) {
        return { voice, score: 0 };
      }

      if (voiceLang.includes('ur-pk')) score += 1000;
      if (voiceLang.includes('ur_in')) score += 800;
      if (voiceLang.includes('ur')) score += 600;
      if (voiceName.includes('female')) score += 500;
      if (voiceName.includes('pakistan')) score += 600;
      if (voiceName.includes('urdu')) score += 400;
      if (voice.localService) score += 200;

      return { voice, score };
    });

    scoredVoices.sort((a, b) => b.score - a.score);
    return scoredVoices.length > 0 && scoredVoices[0].score > 0 ? scoredVoices[0].voice : null;
  }

  findBestEnglishVoice(voices) {
    if (!voices || voices.length === 0) return null;

    const scoredVoices = voices.map(voice => {
      let score = 0;
      const voiceLang = (voice.lang || '').toLowerCase();
      const voiceName = (voice.name || '').toLowerCase();

      // STRICT: English voices only. Never treat Urdu / other locales as English.
      const isEnglish =
        voiceLang.startsWith('en') ||
        voiceName.includes('english') ||
        voiceName.includes('zira') ||
        voiceName.includes('david') ||
        voiceName.includes('mark') ||
        voiceName.includes('hazel');
      const isUrdu =
        voiceLang.includes('ur') || voiceName.includes('urdu') || voiceName.includes('pakistan');
      if (!isEnglish || isUrdu) {
        return { voice, score: 0 };
      }

      if (voiceLang.includes('en-us')) score += 1000;
      if (voiceLang.includes('en-gb')) score += 900;
      if (voiceLang.startsWith('en')) score += 700;
      if (voiceName.includes('zira')) score += 500;
      if (voiceName.includes('female')) score += 300;
      if (voice.localService) score += 200;

      return { voice, score };
    });

    scoredVoices.sort((a, b) => b.score - a.score);
    return scoredVoices.length > 0 && scoredVoices[0].score > 0 ? scoredVoices[0].voice : null;
  }

  hasVerifiedUrduVoice() {
    if (!this.speechEngine || typeof window === 'undefined') return false;
    const voices = this.speechEngine.getVoices() || [];
    return Boolean(this.findBestUrduVoice(voices));
  }

  hasVerifiedEnglishVoice() {
    if (!this.speechEngine || typeof window === 'undefined') return false;
    const voices = this.speechEngine.getVoices() || [];
    return Boolean(this.findBestEnglishVoice(voices) || this.selectedEnglishVoice);
  }

  // ✅ ENHANCED: CENTRALIZED VOICE QUEUE MANAGEMENT WITH DEDUPLICATION
  processAnnouncement(announcementData) {
    return this.addToVoiceQueue(announcementData);
  }


  insertKeepingBilingualPair(item) {
    // Keep English+Urdu halves of the same ticket adjacent even if socket delivery interleaves
    if (item.pairId != null && item.pairIndex != null) {
      if (item.pairIndex > 0) {
        const mateIdx = this.voiceQueue.findIndex(
          (q) => q.pairId === item.pairId && Number(q.pairIndex) === Number(item.pairIndex) - 1
        );
        if (mateIdx >= 0) {
          this.voiceQueue.splice(mateIdx + 1, 0, item);
          return;
        }
      }
      // If a later half arrived first, place earlier half just before it
      if (item.pairIndex === 0) {
        const laterIdx = this.voiceQueue.findIndex(
          (q) => q.pairId === item.pairId && Number(q.pairIndex) > 0
        );
        if (laterIdx >= 0) {
          this.voiceQueue.splice(laterIdx, 0, item);
          return;
        }
      }
    }
    this.voiceQueue.push(item);
  }

  async addToVoiceQueue(announcementData) {
    if (!this.settings.soundNotifications) {
      console.log('🔇 Sound notifications disabled, skipping announcement');
      return { queued: false, reason: 'sound_disabled' };
    }

    if (!announcementData || !announcementData.ticketNumber) {
      return { queued: false, reason: 'invalid_data' };
    }

    const isAnnouncementContract = announcementData.contract === 'announcement' ||
                                  announcementData.entityType === 'announcement';
    const announcementId = announcementData.announcementId ||
                           (isAnnouncementContract ? (announcementData.requestId || announcementData.id) : null);
    const now = Date.now();

    // Expire accepted-ID entries older than 10 minutes
    const TTL_MS = 10 * 60 * 1000;
    for (const [id, ts] of this.seenAnnouncementMap.entries()) {
      if (now - ts > TTL_MS) {
        this.seenAnnouncementMap.delete(id);
      }
    }

    // Already accepted for playback (queued or completed) — reconnect retransmit, NOT "stale"
    if (announcementId && this.seenAnnouncementMap.has(String(announcementId))) {
      console.log(`🔇 Already-accepted announcement suppressed (not stale): ${announcementId}`);
      return { queued: false, reason: 'already_accepted_for_playback' };
    }

    // Stale reconnect packets only: aged inbound packets that were never accepted
    if (announcementData.timestamp) {
      const packetAge = now - new Date(announcementData.timestamp).getTime();
      if (packetAge > 30000) {
        console.log(`🔇 Stale reconnect packet dropped (age: ${Math.round(packetAge / 1000)}s) for Ticket ${announcementData.ticketNumber}`);
        return { queued: false, reason: 'stale_reconnect_packet' };
      }
    }

    if (!announcementId) {
      // Fallback debounce only when NO announcementId is present
      const isRecall = Boolean(announcementData.isRecall);
      const dedupWindow = isRecall ? 800 : 1500;
      const dedupKey = `${isRecall ? 'recall' : 'call'}_${announcementData.ticketNumber}_${announcementData.counterNumber || ''}`;
      const lastTime = this.recentAnnouncements.get(dedupKey);
      if (lastTime && (now - lastTime < dedupWindow)) {
        console.log(`🔇 Rapid duplicate ${isRecall ? 'recall' : 'call'} announcement without ID suppressed: ${dedupKey}`);
        return { queued: false, reason: 'duplicate_announcement' };
      }
      this.recentAnnouncements.set(dedupKey, now);
      if (this.recentAnnouncements.size > 100) {
        for (const [k, t] of this.recentAnnouncements.entries()) {
          if (now - t > 30000) this.recentAnnouncements.delete(k);
        }
      }
    }

    // Explicit overload — never silently drop already-accepted live calls
    if (this.voiceQueue.length >= this.maxQueueSize) {
      this.queueOverloadDiagnostic = {
        code: 'queue_overload',
        message: `Announcement queue full (${this.voiceQueue.length}/${this.maxQueueSize}). New call refused; accepted live announcements were kept.`,
        ticketNumber: announcementData.ticketNumber,
        at: new Date().toISOString()
      };
      this.lastPlaybackDiagnostic = {
        method: 'queue_overload',
        error: 'queue_overload',
        ticketNumber: announcementData.ticketNumber,
        timestamp: new Date()
      };
      this.notifyListeners();
      console.warn(`⚠️ [QUEUE_OVERLOAD] Refusing Ticket ${announcementData.ticketNumber}; accepted queue preserved`);
      return { queued: false, reason: 'queue_overload', queueLength: this.voiceQueue.length };
    }

    // Immutable operation snapshot — never re-read React/queue state during playback
    const queueItem = {
      ...announcementData,
      id: announcementData.id || (Date.now() + Math.random()),
      announcementId: announcementId || announcementData.announcementId || null,
      ticketNumber: String(announcementData.ticketNumber).trim().toUpperCase(),
      ticketPrefix: announcementData.ticketPrefix ||
        (String(announcementData.ticketNumber).toUpperCase().match(/^([A-Z]+)/) || [])[1] || null,
      counterNumber: announcementData.counterNumber,
      isRecall: Boolean(announcementData.isRecall),
      eventType: announcementData.eventType || (announcementData.isRecall ? 'recall' : 'call'),
      audioUrl: announcementData.audioUrl,
      audioSegments: Array.isArray(announcementData.audioSegments)
        ? announcementData.audioSegments.map((s) => ({ ...s }))
        : null,
      playbackMode: announcementData.playbackMode || null,
      segmentOrder: announcementData.segmentOrder || null,
      departmentId: announcementData.departmentId || null,
      departmentName: announcementData.departmentName || null,
      counterId: announcementData.counterId || null,
      language: announcementData.language || null,
      packetTimestamp: announcementData.timestamp || null,
      serverEmittedAt: announcementData.serverEmittedAt || null,
      acceptedAt: now,
      eventReceivedAt: now,
      playbackAccepted: true,
      timestamp: new Date(),
      status: 'pending',
      snapshotFrozenAt: now
    };

    // Mark accepted BEFORE playback so reconnect duplicates are "already_accepted", not stale
    if (announcementId) {
      this.seenAnnouncementMap.set(String(announcementId), now);
      if (this.seenAnnouncementMap.size > 300) {
        const oldestKey = this.seenAnnouncementMap.keys().next().value;
        this.seenAnnouncementMap.delete(oldestKey);
      }
    }

    this.insertKeepingBilingualPair(queueItem);
    this.queueOverloadDiagnostic = null;

    // Warm audio cache while queued — prefer segment playlist (Call/Recall shared atoms)
    if (queueItem.type === 'mp3_announcement') {
      const preloadUrls = [];
      if (Array.isArray(queueItem.audioSegments)) {
        for (const seg of queueItem.audioSegments) {
          if (seg?.url) preloadUrls.push(this.convertToAbsoluteAudioUrl(seg.url));
        }
      }
      if (queueItem.audioUrl) {
        preloadUrls.push(this.convertToAbsoluteAudioUrl(queueItem.audioUrl));
      }
      if (preloadUrls.length) {
        this.preloadAudio(preloadUrls).catch(() => {});
      }
    }

    console.log(`📝 CENTRALIZED: Added to voice queue: ${announcementData.ticketNumber} for Counter ${announcementData.counterNumber} (Dept: ${announcementData.departmentName || announcementData.departmentId || 'General'}) (Queue: ${this.voiceQueue.length})`);

    // Always schedule a drain kick — processVoiceQueue no-ops while already running;
    // finally re-drains items accepted during the exit race window.
    this.scheduleVoiceQueueProcessing();
    return { queued: true, queuePosition: this.voiceQueue.length };
  }

  scheduleVoiceQueueProcessing() {
    Promise.resolve()
      .then(() => this.processVoiceQueue())
      .catch((err) => {
        console.error('❌ Voice queue processing error:', err);
        this.isProcessingQueue = false;
        if (this.voiceQueue.length > 0) {
          Promise.resolve()
            .then(() => this.processVoiceQueue())
            .catch(() => {
              this.isProcessingQueue = false;
            });
        }
      });
  }

  recordLatencyDiagnostic(entry) {
    try {
      this.latencyDiagnostics.push({
        ...entry,
        recordedAt: new Date().toISOString(),
      });
      if (this.latencyDiagnostics.length > this.maxLatencyDiagnostics) {
        this.latencyDiagnostics.splice(
          0,
          this.latencyDiagnostics.length - this.maxLatencyDiagnostics
        );
      }
    } catch (_) {}
  }

  getLatencyDiagnostics(limit = 50) {
    const n = Math.max(1, Math.min(200, Number(limit) || 50));
    return this.latencyDiagnostics.slice(-n);
  }

  // ✅ Support pruning pending voice queue when display departments or counters change
  filterQueue(allowedDepts, allowedCounters) {
    const hasDeptFilter = Array.isArray(allowedDepts) && allowedDepts.length > 0;
    const hasCounterFilter = Array.isArray(allowedCounters) && allowedCounters.length > 0;

    if (!hasDeptFilter && !hasCounterFilter) {
      return; // General display: keep all
    }

    const deptIdStrings = hasDeptFilter
      ? allowedDepts.map(d => typeof d === 'object' ? String(d._id || d.id) : String(d))
      : null;
    const counterIdStrings = hasCounterFilter
      ? allowedCounters.map(c => typeof c === 'object' ? String(c._id || c.id || c.counterNumber) : String(c))
      : null;

    const beforeCount = this.voiceQueue.length;
    if (beforeCount === 0) return;

    // Preserve item 0 if currently playing to prevent audio corruption
    const isActivelyPlaying = (this.isSpeaking || Boolean(this.currentAudio)) && this.voiceQueue.length > 0;
    const currentlyPlaying = isActivelyPlaying ? [this.voiceQueue[0]] : [];
    const pendingItems = isActivelyPlaying ? this.voiceQueue.slice(1) : [...this.voiceQueue];

    const filteredPending = pendingItems.filter(item => {
      // Check department match
      if (hasDeptFilter) {
        const itemDeptId = item.departmentId || item.department_id;
        if (!itemDeptId || !deptIdStrings.includes(String(itemDeptId))) {
          return false;
        }
      }
      // Check counter match
      if (hasCounterFilter) {
        const itemCounterId = item.counterId || item.counter_id;
        const itemCounterNum = item.counterNumber !== undefined ? String(item.counterNumber) : null;
        const counterMatch = (itemCounterId && counterIdStrings.includes(String(itemCounterId))) ||
                             (itemCounterNum && counterIdStrings.includes(itemCounterNum));
        if (!counterMatch) {
          return false;
        }
      }
      return true;
    });

    this.voiceQueue = [...currentlyPlaying, ...filteredPending];
    if (this.voiceQueue.length !== beforeCount) {
      console.log(`🧹 Pruned voice queue from ${beforeCount} to ${this.voiceQueue.length} (depts: ${deptIdStrings}, counters: ${counterIdStrings})`);
    }
  }

  // Backwards-compatible alias
  filterQueueByDepartments(allowedDepts) {
    this.filterQueue(allowedDepts, null);
  }

  async processVoiceQueue() {
    if (this.isProcessingQueue || this.voiceQueue.length === 0) return;

    this.isProcessingQueue = true;
    const currentLoopId = ++this.queueLoopGeneration;

    try {
      while (this.voiceQueue.length > 0) {
        if (this.queueLoopGeneration !== currentLoopId) {
          console.log('🛑 Voice queue processing loop cancelled by newer generation');
          break;
        }

        const announcement = this.voiceQueue[0];
        
        try {
          console.log(`🔊 CENTRALIZED: Processing voice announcement: ${announcement.ticketNumber}`);
          
          // Update status
          announcement.status = 'playing';
          const playbackStartedAt = Date.now();
          const eventReceivedAt = announcement.eventReceivedAt || announcement.acceptedAt || playbackStartedAt;
          const queueWaitMs = Math.max(0, playbackStartedAt - eventReceivedAt);

          // Process based on type + language (never play Urdu MP3 when English is selected)
          let result;
          const language = this.normalizeAnnouncementLanguage(
            announcement.language || this.settings.language
          ) || 'ur';
          announcement.language = language;
          this.notifyAnnouncementStart(announcement);
          try {
            if (language === 'en') {
              // English: approved en TTS only — never silently play Urdu recordings
              result = await this.playTTSAnnouncement(announcement);
            } else if (language === 'both') {
              // Bilingual single-packet path: English first, then Urdu (Urdu is intentional, not a substitute)
              const enResult = await this.playTTSAnnouncement({ ...announcement, language: 'en' });
              if (!enResult?.success && enResult?.error === 'no_verified_english_voice') {
                this.setEnglishVoiceUnavailableDiagnostic(announcement.ticketNumber);
              }
              const urResult =
                announcement.type === 'mp3_announcement' && announcement.audioUrl
                  ? await this.playMP3Announcement({ ...announcement, language: 'ur' })
                  : await this.playTTSAnnouncement({ ...announcement, language: 'ur' });
              result = {
                success: Boolean(urResult?.success || enResult?.success),
                method: `both:${enResult?.method || 'fail'}+${urResult?.method || 'fail'}`,
                englishUnavailable: enResult?.error === 'no_verified_english_voice',
                enResult,
                urResult
              };
            } else if (announcement.type === 'mp3_announcement' && announcement.audioUrl) {
              result = await this.playMP3Announcement(announcement);
            } else {
              result = await this.playTTSAnnouncement(announcement);
            }
          } finally {
            announcement.status = result && result.success ? 'completed' : 'failed';
            this.notifyAnnouncementEnd(announcement, result);
          }

          const completedAt = Date.now();
          const audioStartAt = result?.audioStartAt || null;
          const audioStarted = Boolean(audioStartAt);
          this.recordLatencyDiagnostic({
            announcementId: announcement.announcementId || null,
            ticketNumber: announcement.ticketNumber,
            ticketPrefix: announcement.ticketPrefix || null,
            eventType: announcement.eventType || (announcement.isRecall ? 'recall' : 'call'),
            eventReceivedAt,
            queueWaitMs,
            audioStartAt,
            audioStarted,
            eventToAudioStartMs: audioStarted ? Math.max(0, audioStartAt - eventReceivedAt) : null,
            playbackDurationMs: audioStarted ? Math.max(0, completedAt - audioStartAt) : null,
            success: Boolean(result && result.success),
            method: result?.method || null,
            error: result?.error || null,
            cacheHit: Boolean(result?.cacheHit),
          });

          if (this.queueLoopGeneration !== currentLoopId) {
            console.log('🛑 Announcement completion skipped because loop was cancelled');
            break;
          }

          // Always ack server (success or fail) so backend diagnostics / optional pacing stay healthy
          if (this.socket) {
            this.socket.emit('voice-announcement-completed', {
              announcementId: announcement.announcementId || null,
              requestId: announcement.requestId || announcement.announcementId || null,
              ticketNumber: announcement.ticketNumber,
              ticketPrefix: announcement.ticketPrefix || null,
              counterNumber: announcement.counterNumber,
              isRecall: Boolean(announcement.isRecall),
              eventType: announcement.eventType || (announcement.isRecall ? 'recall' : 'call'),
              selectedAudioAsset: announcement.fileInfo?.filename || announcement.audioUrl || null,
              success: Boolean(result && result.success),
              method: result?.method || null,
              error: result?.error || null,
              startedAt: playbackStartedAt,
              audioStartAt,
              audioStarted,
              queueWaitMs,
              eventToAudioStartMs: audioStarted ? Math.max(0, audioStartAt - eventReceivedAt) : null,
              completedAt,
            });
          }

          if (result && result.success) {
            console.log(`✅ CENTRALIZED: Voice announcement completed: ${announcement.ticketNumber} (event→start ${Math.max(0, audioStartAt - eventReceivedAt)}ms, queueWait ${queueWaitMs}ms)`);
          } else {
            console.error(`❌ CENTRALIZED: Voice announcement failed: ${announcement.ticketNumber}`, result?.error || '');
            // Failed item must not block subsequent announcements
          }

        } catch (error) {
          console.error(`❌ Error processing voice announcement ${announcement.ticketNumber}:`, error);
        }

        // Only shift if the queue has not been cleared and we are still on the current loop
        if (this.queueLoopGeneration === currentLoopId && this.voiceQueue.length > 0) {
          this.voiceQueue.shift();
        }

        // Minimal gap between announcements (was 500ms artificial delay)
        if (this.queueLoopGeneration === currentLoopId && this.voiceQueue.length > 0) {
          await new Promise(resolve => setTimeout(resolve, this.interAnnouncementGapMs));
        }
      }
    } catch (error) {
      console.error('❌ Error in voice queue processing:', error);
    } finally {
      if (this.queueLoopGeneration === currentLoopId) {
        this.isProcessingQueue = false;
        // Items accepted while exiting must not sit stranded until the next call.
        if (this.voiceQueue.length > 0) {
          this.scheduleVoiceQueueProcessing();
        }
      }
    }
  }

  // ✅ MULTI-PC FIX: Get backend URL from canonical configured resolver (fallback only)
  getBackendBaseUrlFromEnv() {
    return getBaseUrl();
  }

  // ✅ MULTI-PC FIX: Get backend base URL (prefer socket URL, fallback to canonical configured resolver)
  getBackendBaseUrl() {
    // ✅ PRIORITY 1: Use stored backend URL from socket (always correct for current connection)
    if (this.backendBaseUrl) {
      return this.backendBaseUrl;
    }
    
    // ✅ PRIORITY 2: Try to get from socket if available
    if (this.socket) {
      try {
        if (this.socket.io && this.socket.io.uri) {
          this.backendBaseUrl = this.socket.io.uri;
          return this.backendBaseUrl;
        }
        const manager = this.socket.io || this.socket._io;
        if (manager && manager.uri) {
          this.backendBaseUrl = manager.uri;
          return this.backendBaseUrl;
        }
      } catch (e) {
        console.warn('⚠️ Could not get backend URL from socket');
      }
    }
    
    // ✅ PRIORITY 3: Use established configured backend resolver (getBaseUrl: window.__QMS_CONFIG__, env, etc.)
    return getBaseUrl();
  }

  // ✅ FIXED: Convert relative audio URL to absolute
  convertToAbsoluteAudioUrl(audioUrl) {
    if (!audioUrl) return audioUrl;
    
    // If already absolute, return as-is
    if (audioUrl.startsWith('http://') || audioUrl.startsWith('https://')) {
      return audioUrl;
    }
    
    // Convert relative to absolute
    const backendUrl = this.getBackendBaseUrl();
    // Ensure audioUrl starts with /
    const path = audioUrl.startsWith('/') ? audioUrl : `/${audioUrl}`;
    return `${backendUrl}${path}`;
  }

  // ✅ ENHANCED: PLAY CENTRALIZED MP3 ANNOUNCEMENT (Urdu approved assets only)
  async playMP3Announcement(announcementData) {
    const { audioUrl: rawAudioUrl, ticketNumber } = announcementData;
    const language = this.normalizeAnnouncementLanguage(
      announcementData.language || this.settings.language
    );

    // Hard guard: never play Urdu recordings when English is the selected language
    if (language === 'en') {
      console.warn('🔇 Refusing Urdu MP3 playback because announcement language is English');
      return this.playTTSAnnouncement({ ...announcementData, language: 'en' });
    }

    const segments = Array.isArray(announcementData.audioSegments)
      ? announcementData.audioSegments.filter((s) => s && (s.url || s.file))
      : [];
    const useSequential =
      announcementData.playbackMode === 'sequential_segments' ||
      (segments.length > 0 && announcementData.playbackMode !== 'single_file');

    if (useSequential && segments.length > 0) {
      console.log(
        `🔊 CENTRALIZED SEGMENT SEQUENCE: ${ticketNumber} (${segments.length} clips, isRecall=${Boolean(announcementData.isRecall)})`
      );
      try {
        const seqResult = await this.playAudioSegmentSequence(segments, announcementData);
        if (seqResult && seqResult.success) {
          this.autoplayBlocked = false;
          this.autoplayState = 'ready';
          this.audioPipelineUnlocked = true;
          this.lastAudioError = null;
          this.lastPlaybackDiagnostic = {
            method: 'segment_sequence',
            success: true,
            ticketNumber,
            segmentCount: segments.length,
            audioStartAt: seqResult.audioStartAt || null,
            timestamp: new Date()
          };
          this.notifyListeners();
          return seqResult;
        }
        // Incomplete/wrong ticket must never be treated as success
        this.lastAudioError =
          seqResult?.error ||
          `Urdu announcement incomplete for ${ticketNumber} (failed clip: ${seqResult?.failedSegment || 'unknown'})`;
        this.lastPlaybackDiagnostic = {
          method: 'segment_sequence',
          success: false,
          ticketNumber,
          error: this.lastAudioError,
          failedSegment: seqResult?.failedSegment || null,
          completedSegments: seqResult?.completedSegments || 0,
          timestamp: new Date()
        };
        this.notifyListeners();
        return {
          success: false,
          method: 'segment_sequence',
          error: seqResult?.error || 'segment_sequence_failed',
          failedSegment: seqResult?.failedSegment || null,
          completedSegments: seqResult?.completedSegments || 0,
        };
      } catch (error) {
        console.error(`❌ CENTRALIZED SEGMENT SEQUENCE failed: ${ticketNumber}`, error);
        this.lastAudioError = error?.message || String(error);
        this.notifyListeners();
        return {
          success: false,
          method: 'segment_sequence',
          error: error?.message || 'segment_sequence_exception',
        };
      }
    }

    // Fallback: single composed MP3 file
    const audioUrl = this.convertToAbsoluteAudioUrl(rawAudioUrl);
    
    console.log(`🔊 CENTRALIZED MP3: Playing ${audioUrl} (original: ${rawAudioUrl})`);
    
    return new Promise((resolve) => {
      try {
        this.playAudioFile(audioUrl)
          .then((playMeta) => {
            if (!playMeta?.audioStarted || !playMeta.audioStartAt) {
              this.lastPlaybackDiagnostic = {
                method: 'audio_not_started',
                success: false,
                ticketNumber,
                cacheHit: Boolean(playMeta?.cacheHit),
                audioStartAt: null,
                timestamp: new Date()
              };
              this.notifyListeners();
              return resolve({
                success: false,
                method: 'audio_not_started',
                cacheHit: Boolean(playMeta?.cacheHit),
                audioStartAt: null,
                audioStarted: false,
              });
            }
            console.log(`✅ CENTRALIZED MP3 completed: ${ticketNumber}`);
            this.autoplayBlocked = false;
            this.autoplayState = 'ready';
            this.audioPipelineUnlocked = true;
            this.lastPlaybackDiagnostic = {
              method: 'mp3',
              success: true,
              ticketNumber,
              cacheHit: Boolean(playMeta?.cacheHit),
              audioStartAt: playMeta.audioStartAt,
              timestamp: new Date()
            };
            this.notifyListeners();
            resolve({
              success: true,
              method: 'mp3',
              cacheHit: Boolean(playMeta?.cacheHit),
              audioStartAt: playMeta.audioStartAt,
              audioStarted: true,
            });
          })
          .catch((error) => {
            console.error(`❌ CENTRALIZED MP3 failed: ${ticketNumber}`, error);
            // If autoplay policy blocked playback, do not fall back to TTS or queue click listeners
            if (error && (error.name === 'NotAllowedError' || String(error).includes('user didn\'t interact') || String(error).includes('NotAllowedError'))) {
              this.autoplayBlocked = true;
              this.autoplayState = 'blocked';
              this.lastAudioError = 'NotAllowedError: Autoplay blocked by browser policy';
              this.lastPlaybackDiagnostic = {
                method: 'autoplay_blocked',
                error: 'NotAllowedError',
                ticketNumber,
                timestamp: new Date()
              };
              this.notifyListeners();
              return resolve({ success: false, method: 'autoplay_blocked', error: 'NotAllowedError' });
            }
            // Distinctly report missing or unsupported speech assets (HTTP 404 / media element error 4)
            if (error && (error.status === 404 || error.code === 4 || String(error).includes('404') || String(error).includes('SRC_NOT_SUPPORTED'))) {
              console.warn(`❌ Speech asset missing for ${ticketNumber}:`, error);
              if (this.hasVerifiedUrduVoice()) {
                return this.playTTSAnnouncement(announcementData)
                  .then(fallbackResult => resolve(fallbackResult))
                  .catch(() => resolve({ success: false, method: 'speech_asset_missing', error: 'tts_fallback_failed' }));
              }
              return resolve({
                success: false,
                method: 'speech_asset_missing',
                error: 'audio_file_not_found_and_no_urdu_voice'
              });
            }
            // Distinctly report network / connectivity failures
            if (error && (error.status === 'NETWORK_ERROR' || error.code === 2 || String(error).includes('NetworkError') || String(error).includes('Failed to fetch'))) {
              return resolve({ success: false, method: 'connectivity_failure', error: 'network_connection_failed' });
            }
            // Other failures: only attempt TTS if genuine Urdu voice is available
            if (this.hasVerifiedUrduVoice()) {
              this.playTTSAnnouncement(announcementData)
                .then(fallbackResult => resolve(fallbackResult))
                .catch(() => resolve({ success: false, method: 'speech_unavailable', error: 'mp3_fallback_failed' }));
            } else {
              resolve({ success: false, method: 'speech_unavailable', error: 'mp3_failed_and_no_urdu_voice' });
            }
          });

      } catch (error) {
        console.error(`❌ CENTRALIZED MP3 setup failed: ${ticketNumber}`, error);
        if (this.hasVerifiedUrduVoice()) {
          this.playTTSAnnouncement(announcementData)
            .then(fallbackResult => resolve(fallbackResult))
            .catch(() => resolve({ success: false, method: 'speech_unavailable', error: 'mp3_setup_failed' }));
        } else {
          resolve({ success: false, method: 'speech_unavailable', error: 'mp3_setup_failed' });
        }
      }
    });
  }

  /**
   * Play Urdu announcement as ordered clips. Waits for each clip's `ended`
   * before starting the next — prefix completion must NOT finish the announcement.
   */
  async playAudioSegmentSequence(segments, announcementData = {}) {
    const ticketNumber = announcementData.ticketNumber || null;
    let audioStartAt = null;
    let completedSegments = 0;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const rawUrl = seg.url || (seg.file ? `/audio/ur/segments/${seg.file}` : null);
      if (!rawUrl) {
        return {
          success: false,
          method: 'segment_sequence',
          error: 'segment_url_missing',
          failedSegment: seg.file || `index_${i}`,
          completedSegments,
        };
      }
      const absoluteUrl = this.convertToAbsoluteAudioUrl(rawUrl);
      try {
        const playMeta = await this.playAudioFile(absoluteUrl);
        if (!playMeta?.audioStarted || !playMeta.audioStartAt) {
          return {
            success: false,
            method: 'segment_sequence',
            error: 'audio_not_started',
            failedSegment: seg.file || absoluteUrl,
            completedSegments,
            audioStartAt,
          };
        }
        if (!audioStartAt) audioStartAt = playMeta.audioStartAt;
        completedSegments += 1;
      } catch (error) {
        const label = seg.file || absoluteUrl;
        console.error(
          `❌ Segment ${i + 1}/${segments.length} failed for ${ticketNumber}: ${label}`,
          error
        );
        // Do not leave the queue stuck; fail this announcement and let the FIFO advance
        return {
          success: false,
          method: 'segment_sequence',
          error:
            error?.status === 404 || error?.code === 4
              ? `missing_audio_segment:${label}`
              : error?.message || `segment_playback_failed:${label}`,
          failedSegment: label,
          completedSegments,
          audioStartAt,
        };
      }
    }

    if (completedSegments !== segments.length) {
      return {
        success: false,
        method: 'segment_sequence',
        error: 'incomplete_segment_sequence',
        completedSegments,
        expectedSegments: segments.length,
      };
    }

    console.log(
      `✅ CENTRALIZED SEGMENT SEQUENCE completed: ${ticketNumber} (${completedSegments} clips)`
    );
    return {
      success: true,
      method: 'segment_sequence',
      audioStartAt,
      audioStarted: Boolean(audioStartAt),
      segmentCount: completedSegments,
    };
  }

  // ✅ ENHANCED: PLAY AUDIO FILE WITH CACHE REUSE (no re-fetch of warm assets)
  playAudioFile(audioUrl) {
    return new Promise((resolve, reject) => {
      const absoluteAudioUrl = this.convertToAbsoluteAudioUrl(audioUrl);
      console.log(`🔊 Playing audio file: ${absoluteAudioUrl}`);

      // Stop any currently playing audio (do not clear cache src of shared elements)
      if (this.currentAudio) {
        try {
          this.currentAudio.pause();
          this.currentAudio.onended = null;
          this.currentAudio.onerror = null;
          // Only blank src when this element is NOT the reusable cache entry
          const cached = this.audioCache.get(absoluteAudioUrl);
          if (cached !== this.currentAudio) {
            this.currentAudio.src = '';
          }
        } catch (e) {}
        this.currentAudio = null;
      }

      let audio;
      let cacheHit = false;
      if (this.audioCache.has(absoluteAudioUrl)) {
        audio = this.audioCache.get(absoluteAudioUrl);
        cacheHit = true;
        try {
          audio.pause();
          audio.currentTime = 0;
        } catch (_) {}
      } else {
        audio = new Audio(absoluteAudioUrl);
        audio.preload = 'auto';
        this.audioCache.set(absoluteAudioUrl, audio);
      }

      this.setupAudioElement(audio, resolve, reject, { cacheHit });
    });
  }

  setupAudioElement(audio, resolve, reject, meta = {}) {
    this.currentAudio = audio;
    this.currentAudioResolve = resolve;
    this.currentAudioReject = reject;
    const cacheHit = Boolean(meta.cacheHit);
    let audioStartAt = null;

    audio.volume = this.settings.voiceVolume;
    audio.preload = 'auto';

    audio.onended = () => {
      this.currentAudio = null;
      this.currentAudioResolve = null;
      this.currentAudioReject = null;
      resolve({
        cacheHit,
        audioStartAt: audioStartAt || null,
        audioStarted: audioStartAt != null,
      });
    };

    audio.onerror = (error) => {
      this.currentAudio = null;
      this.currentAudioResolve = null;
      this.currentAudioReject = null;
      // Evict bad cache entry so a later retry can re-fetch
      try {
        const src = audio.currentSrc || audio.src;
        if (src && this.audioCache.get(src) === audio) {
          this.audioCache.delete(src);
        }
      } catch (_) {}
      const mediaErr = audio.error;
      console.error('❌ CENTRALIZED audio playback error:', mediaErr ? ("code " + mediaErr.code + ": " + mediaErr.message) : error);
      const customErr = {
        code: mediaErr ? mediaErr.code : 'unknown',
        status: (mediaErr && mediaErr.code === 4) ? 404 : (mediaErr && mediaErr.code === 2 ? 'NETWORK_ERROR' : 'AUDIO_ERROR'),
        message: mediaErr ? mediaErr.message : 'Audio playback error'
      };
      reject(customErr);
    };

    audio.oncanplaythrough = () => {
      console.log('🔊 CENTRALIZED audio loaded and ready to play');
    };

    audio.onloadstart = () => {
      if (!cacheHit) {
        console.log('🔊 CENTRALIZED audio loading started');
      }
    };

    audio.onplaying = () => {
      if (audioStartAt == null) audioStartAt = Date.now();
    };

    const playPromise = audio.play();

    if (playPromise !== undefined) {
      playPromise
        .then(() => {
          console.log(`🔊 CENTRALIZED audio playback started successfully (cacheHit=${cacheHit})`);
        })
        .catch(error => {
          console.error('❌ CENTRALIZED audio play failed:', error);
          this.currentAudio = null;
          reject(error);
        });
    }
  }

  // Language-aware TTS: verified Urdu voice for Urdu, verified English voice for English.
  // Never substitute the wrong language voice.
  async playTTSAnnouncement(announcementData) {
    const { ticketNumber, counterNumber, isRecall, message } = announcementData;
    const language = this.normalizeAnnouncementLanguage(
      announcementData.language || this.settings.language
    ) || 'ur';

    console.log(`🔊 CENTRALIZED TTS [${language}]: ${ticketNumber} for Counter ${counterNumber}`);

    return new Promise((resolve) => {
      const voices = this.speechEngine ? this.speechEngine.getVoices() : [];
      let voice = null;
      let spokenMessage = message;
      let methodTag = 'tts';

      if (language === 'en') {
        voice = this.selectedEnglishVoice || this.findBestEnglishVoice(voices);
        if (!voice) {
          console.warn('❌ CENTRALIZED TTS: No verified English voice available. Releasing queue without spoken delivery or Urdu substitution.');
          this.setEnglishVoiceUnavailableDiagnostic(ticketNumber);
          return resolve({ success: false, method: 'speech_unavailable', error: 'no_verified_english_voice' });
        }
        spokenMessage = message || this.getEnglishAnnouncementMessage(ticketNumber, counterNumber, isRecall);
        methodTag = 'tts_en';
      } else {
        voice = this.selectedUrduVoice || this.selectedVoice || this.findBestUrduVoice(voices);
        const isVerifiedUrdu = voice && (
          (voice.lang && voice.lang.toLowerCase().includes('ur')) ||
          (voice.name && voice.name.toLowerCase().includes('urdu'))
        );
        if (!isVerifiedUrdu) {
          console.warn('❌ CENTRALIZED TTS: No verified Urdu voice available on this host. Releasing queue without spoken delivery.');
          this.lastPlaybackDiagnostic = {
            method: 'speech_unavailable',
            error: 'no_verified_urdu_voice',
            ticketNumber,
            language,
            timestamp: new Date()
          };
          this.notifyListeners();
          return resolve({ success: false, method: 'speech_unavailable', error: 'no_verified_urdu_voice' });
        }
        spokenMessage = message || this.getUrduAnnouncementMessage(ticketNumber, counterNumber, isRecall);
        methodTag = 'tts_ur';
      }

      if (!this.speechEngine || this.isSpeaking) {
        console.warn('❌ CENTRALIZED voice engine busy or unavailable');
        return resolve({ success: false, method: 'speech_unavailable', error: 'speech_engine_busy' });
      }

      try {
        this.isSpeaking = true;

        const utterance = new SpeechSynthesisUtterance(spokenMessage);
        utterance.voice = voice;
        utterance.lang = voice.lang || (language === 'en' ? 'en-US' : 'ur-PK');
        utterance.rate = this.settings.voiceRate;
        utterance.pitch = this.settings.voicePitch;
        utterance.volume = this.settings.voiceVolume;

        utterance.onend = () => {
          this.isSpeaking = false;
          console.log(`✅ CENTRALIZED TTS ${language} announcement completed`);
          this.lastPlaybackDiagnostic = {
            method: methodTag,
            success: true,
            ticketNumber,
            language,
            voiceName: voice.name,
            message: spokenMessage,
            timestamp: new Date()
          };
          this.notifyListeners();
          setTimeout(() => {
            resolve({ success: true, method: methodTag, message: spokenMessage, voiceName: voice.name });
          }, 300);
        };

        utterance.onerror = (event) => {
          this.isSpeaking = false;
          console.error('❌ CENTRALIZED TTS announcement error:', event);
          resolve({ success: false, method: 'speech_unavailable', error: 'tts_utterance_error' });
        };

        if (this.speechEngine.speaking) {
          this.speechEngine.cancel();
          setTimeout(() => {
            this.speechEngine.speak(utterance);
          }, 200);
        } else {
          this.speechEngine.speak(utterance);
        }

      } catch (error) {
        this.isSpeaking = false;
        console.error('❌ Error in CENTRALIZED TTS announcement:', error);
        this.playFallbackSound().then(() => {
          resolve({ success: false, method: 'fallback_sound_non_spoken', error: error.message });
        });
      }
    });
  }

  convertToUrduPronunciation(text) {
    // Ticket spelling only; counters use naturalUrduCounter below.
    if (text === undefined || text === null) return '';
    const raw = String(text).trim().toUpperCase().replace(/[\s\-_]/g, '');
    const letters = {
      A: 'اے', B: 'بی', C: 'سی', D: 'ڈی', E: 'ای', F: 'ایف', G: 'جی', H: 'ایچ',
      I: 'آئی', J: 'جے', K: 'کے', L: 'ایل', M: 'ایم', N: 'این', O: 'او', P: 'پی',
      Q: 'کیو', R: 'آر', S: 'ایس', T: 'ٹی', U: 'یو', V: 'وی', W: 'ڈبلیو', X: 'ایکس',
      Y: 'وائے', Z: 'زیڈ'
    };
    const digits = {
      '0': 'صفر', '1': 'ایک', '2': 'دو', '3': 'تین', '4': 'چار',
      '5': 'پانچ', '6': 'چھ', '7': 'سات', '8': 'آٹھ', '9': 'نو'
    };
    const match = raw.match(/^([A-Z]*)(\d*)$/);
    if (!match) return '';
    const L = (match[1] || '').split('').map((c) => letters[c] || c);
    const D = (match[2] || '').split('').map((c) => digits[c] || c);
    if (L.length && D.length) return `${L.join(' ')}، ${D.join(' ')}`;
    if (L.length) return L.join(' ');
    return D.join(' ');
  }

  naturalUrduCounter(value) {
    const n = parseInt(String(value).trim(), 10);
    if (!Number.isFinite(n) || n < 0) return String(value);
    const ones = ['', 'ایک', 'دو', 'تین', 'چار', 'پانچ', 'چھ', 'سات', 'آٹھ', 'نو'];
    const teens = ['دس', 'گیارہ', 'بارہ', 'تیرہ', 'چودہ', 'پندرہ', 'سولہ', 'سترہ', 'اٹھارہ', 'انیس'];
    const tens = ['', '', 'بیس', 'تیس', 'چالیس', 'پچاس', 'ساٹھ', 'ستر', 'اسی', 'نوے'];
    if (n === 0) return 'صفر';
    if (n < 10) return ones[n];
    if (n < 20) return teens[n - 10];
    if (n < 100) {
      const t = Math.floor(n / 10);
      const o = n % 10;
      if (t === 2 && o > 0) {
        return ['', 'اکیس', 'بائیس', 'تئیس', 'چوبیس', 'پچیس', 'چھبیس', 'ستائیس', 'اٹھائیس', 'انتیس'][o];
      }
      return o ? `${tens[t]} ${ones[o]}` : tens[t];
    }
    return String(n).split('').map((d) => ({
      '0': 'صفر', '1': 'ایک', '2': 'دو', '3': 'تین', '4': 'چار',
      '5': 'پانچ', '6': 'چھ', '7': 'سات', '8': 'آٹھ', '9': 'نو'
    })[d] || d).join(' ');
  }

  getUrduAnnouncementMessage(ticketNumber, counterNumber, isRecall = false) {
    const ticketSpoken = this.convertToUrduPronunciation(ticketNumber);
    const counterSpoken = this.naturalUrduCounter(counterNumber);
    const body = `ٹکٹ نمبر ${ticketSpoken}، براہِ کرم کاؤنٹر نمبر ${counterSpoken} پر تشریف لائیں۔`;
    if (isRecall) return `ایک بار پھر، ${body}`;
    return body;
  }

  convertToEnglishPronunciation(text) {
    // Ticket spelling: never speak instructional words "letter" or "digit".
    if (text === undefined || text === null) return '';
    const raw = String(text).trim().toUpperCase();
    const digitWords = {
      '0': 'zero', '1': 'one', '2': 'two', '3': 'three', '4': 'four',
      '5': 'five', '6': 'six', '7': 'seven', '8': 'eight', '9': 'nine'
    };
    const letterWords = { C: 'Cee', O: 'Oh' };
    const parts = [];
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch >= 'A' && ch <= 'Z') parts.push(letterWords[ch] || ch);
      else if (digitWords[ch]) parts.push(digitWords[ch]);
    }
    return parts.join(' ');
  }

  naturalEnglishCounter(value) {
    const n = parseInt(String(value).trim(), 10);
    if (!Number.isFinite(n) || n < 0) return String(value);
    const ones = [
      '', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
      'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen',
      'seventeen', 'eighteen', 'nineteen'
    ];
    const tens = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
    if (n === 0) return 'zero';
    if (n < 20) return ones[n];
    if (n < 100) {
      const t = Math.floor(n / 10);
      const o = n % 10;
      return o ? `${tens[t]}-${ones[o]}` : tens[t];
    }
    if (n < 1000) {
      const h = Math.floor(n / 100);
      const rest = n % 100;
      if (rest === 0) return `${ones[h]} hundred`;
      return `${ones[h]} hundred ${this.naturalEnglishCounter(rest)}`;
    }
    return String(n);
  }

  getEnglishAnnouncementMessage(ticketNumber, counterNumber, isRecall = false) {
    const ticketSpoken = this.convertToEnglishPronunciation(ticketNumber);
    const counterSpoken = this.naturalEnglishCounter(counterNumber);
    const body = `Ticket number ${ticketSpoken}, please proceed to counter ${counterSpoken}.`;
    if (isRecall) {
      return `Once again, ${body.charAt(0).toLowerCase()}${body.slice(1)}`;
    }
    return body;
  }

  // ✅ FIXED: CENTRALIZED FALLBACK SOUND SYSTEM
  playFallbackSound() {
    return new Promise((resolve) => {
      try {
        // Create beep sound using Web Audio API
        if (this.audioContext) {
          const oscillator = this.audioContext.createOscillator();
          const gainNode = this.audioContext.createGain();
          
          oscillator.connect(gainNode);
          gainNode.connect(this.audioContext.destination);
          
          oscillator.frequency.value = 800;
          oscillator.type = 'sine';
          
          gainNode.gain.setValueAtTime(0, this.audioContext.currentTime);
          gainNode.gain.linearRampToValueAtTime(0.1, this.audioContext.currentTime + 0.1);
          gainNode.gain.linearRampToValueAtTime(0, this.audioContext.currentTime + 0.5);
          
          oscillator.start(this.audioContext.currentTime);
          oscillator.stop(this.audioContext.currentTime + 0.5);
          
          setTimeout(() => {
            resolve();
          }, 800);
        } else {
          // Fallback to timeout if audio context fails
          setTimeout(() => {
            resolve();
          }, 1000);
        }
      } catch (error) {
        console.error('❌ CENTRALIZED fallback sound error:', error);
        setTimeout(() => {
          resolve();
        }, 1000);
      }
    });
  }

  // ✅ ENHANCED CENTRALIZED VOICE STATUS WITH QUEUE INFO & QMS-009 READINESS
  getVoiceStatus() {
    return {
      voiceReady: this.voiceReady,
      isSpeaking: this.isSpeaking,
      isProcessingQueue: this.isProcessingQueue,
      isAnnouncing: Boolean(this.isSpeaking || this.currentAudio || (this.isProcessingQueue && this.voiceQueue.length > 0)),
      fallbackMode: this.fallbackMode,
      mp3Supported: this.isMP3Supported,
      currentAudio: !!this.currentAudio,
      audioCacheSize: this.audioCache.size,
      voiceQueueLength: this.voiceQueue.length,
      voicesAvailable: this.speechEngine ? this.speechEngine.getVoices().length : 0,
      selectedVoice: this.selectedVoice ? this.selectedVoice.name : 'None',
      settings: this.settings,
      system: 'centralized_universal_mp3_tts_fallback',
      autoplayState: this.autoplayState,
      autoplayBlocked: this.autoplayBlocked,
      audioPipelineUnlocked: this.audioPipelineUnlocked,
      audioContextState: this.audioContext ? this.audioContext.state : 'unsupported',
      lastAudioError: this.lastAudioError,
      lastPlaybackDiagnostic: this.lastPlaybackDiagnostic,
      englishVoiceState: this.englishVoiceState,
      englishVoiceDiagnostic: this.englishVoiceDiagnostic,
      englishVoiceAvailable: this.englishVoiceState === 'available',
      queueOverloadDiagnostic: this.queueOverloadDiagnostic,
      selectedEnglishVoice: this.selectedEnglishVoice ? this.selectedEnglishVoice.name : null,
      audioReadinessText: this.getAudioReadinessText(),
      recentLatency: this.latencyDiagnostics.slice(-5),
      interAnnouncementGapMs: this.interAnnouncementGapMs,
      isMuted: this.settings.voiceVolume === 0,
      isAppDisabled: !this.settings.autoPlay || !this.settings.soundNotifications,
      features: [
        'multi_pc_support',
        'voice_queue_management',
        'mp3_playback',
        'tts_fallback',
        'audio_caching',
        'auto_reconnect',
        'centralized_broadcast',
        'autoplay_detection',
        'user_activation_unlock'
      ]
    };
  }

  // Test centralized voice system
  async testVoiceSystem() {
    console.log('🔊 Testing CENTRALIZED voice system...');
    const status = this.getVoiceStatus();
    console.log('CENTRALIZED Voice Status:', status);
    
    const testAnnouncement = {
      type: 'test_announcement',
      ticketNumber: 'TEST001',
      counterNumber: 1,
      isRecall: false,
      message: 'مرکزی نظام کامیاب ہے۔ آواز کا نظام کام کر رہا ہے۔',
      requestId: 'test-' + Date.now(),
      timestamp: new Date()
    };
    
    return this.addToVoiceQueue(testAnnouncement);
  }

  // Clear centralized audio cache
  cleanupAudioCache() {
    const previousSize = this.audioCache.size;
    this.audioCache.clear();
    console.log(`🧹 Cleared CENTRALIZED audio cache (${previousSize} entries)`);
    return previousSize;
  }

  // Clear voice queue
  clearVoiceQueue() {
    const previousSize = this.voiceQueue.length;
    this.voiceQueue = [];
    this.queueLoopGeneration++;
    if (this.recentAnnouncements) {
      this.recentAnnouncements.clear();
    }
    // Note: preserve seenAnnouncementMap so that clearing the queue does NOT cause replay of already-processed announcements!
    this.isProcessingQueue = false;
    console.log(`🧹 Cleared CENTRALIZED voice queue (${previousSize} entries)`);
    return previousSize;
  }

  // Preload centralized audio files
  async preloadAudio(audioUrls) {
    const loadPromises = audioUrls.map(url => {
      return new Promise((resolve) => {
        if (this.audioCache.has(url)) {
          resolve(true);
          return;
        }

        const audio = new Audio();
        audio.src = url;
        audio.preload = 'auto';
        
        audio.oncanplaythrough = () => {
          this.audioCache.set(url, audio);
          resolve(true);
        };
        
        audio.onerror = () => {
          console.warn(`❌ Failed to preload CENTRALIZED audio: ${url}`);
          resolve(false);
        };
      });
    });

    const results = await Promise.all(loadPromises);
    const successful = results.filter(Boolean).length;
    console.log(`✅ Preloaded ${successful}/${audioUrls.length} CENTRALIZED audio files`);
    
    return { successful, total: audioUrls.length };
  }

  // Update settings
  updateSettings(newSettings) {
    this.settings = { ...this.settings, ...newSettings };
    console.log('⚙️ CENTRALIZED voice settings updated:', this.settings);
    const lang = this.normalizeAnnouncementLanguage(this.settings.language);
    if (lang === 'en' || lang === 'both') {
      this.refreshEnglishVoiceStatus();
    }
  }

  // ✅ CENTRALIZED: Process announcement from server (MAIN METHOD)
  async processCentralizedAnnouncement(announcementData) {
    console.log('🔊 CENTRALIZED: Processing announcement from server:', announcementData);
    
    if (!this.settings.autoPlay) {
      console.log('🔇 CENTRALIZED: Auto-play disabled, skipping announcement');
      return { success: false, reason: 'auto_play_disabled' };
    }

    try {
      const queueRes = await this.addToVoiceQueue(announcementData);
      if (queueRes && queueRes.queued === false) {
        return { success: true, queued: false, reason: queueRes.reason };
      }
      return { success: true, queued: true, queuePosition: this.voiceQueue.length };
    } catch (error) {
      console.error('❌ CENTRALIZED: Failed to process announcement:', error);
      return { success: false, error: error.message };
    }
  }

  // ✅ CENTRALIZED: Direct announce ticket
  async announceTicket(ticketNumber, counterNumber, isRecall = false) {
    const announcementData = {
      type: 'direct_announcement',
      ticketNumber,
      counterNumber,
      isRecall,
      message: this.getUrduAnnouncementMessage(ticketNumber, counterNumber, isRecall),
      timestamp: new Date(),
      requestId: 'direct-' + Date.now()
    };
    
    return this.processCentralizedAnnouncement(announcementData);
  }

  // ✅ CENTRALIZED: Stop all audio
  stopAllAudio() {
    this.queueLoopGeneration++;
    // Stop current audio
    if (this.currentAudio) {
      this.currentAudio.pause();
      try { this.currentAudio.src = ''; } catch (e) {}
      this.currentAudio = null;
    }

    if (this.currentAudioResolve) {
      const r = this.currentAudioResolve;
      this.currentAudioResolve = null;
      this.currentAudioReject = null;
      r({ success: false, method: 'audio_stopped', cancelled: true });
    }
    
    // Stop speech synthesis
    if (this.speechEngine) {
      this.speechEngine.cancel();
    }
    
    // Clear queue
    this.clearVoiceQueue();
    
    this.isSpeaking = false;
    this.isProcessingQueue = false;
    this.notifyAnnouncementEnd(null, { success: false, cancelled: true });
    this.notifyListeners();
    console.log('🛑 CENTRALIZED: All audio stopped and listeners notified');
  }

  stopAll() {
    return this.stopAllAudio();
  }

  clearQueue() {
    return this.clearVoiceQueue();
  }



  // ✅ CENTRALIZED: Get queue information
  getQueueInfo() {
    return {
      queueLength: this.voiceQueue.length,
      isProcessing: this.isProcessingQueue,
      currentPlaying: !!this.currentAudio || this.isSpeaking,
      queue: this.voiceQueue.map(item => ({
        ticketNumber: item.ticketNumber,
        counterNumber: item.counterNumber,
        isRecall: item.isRecall,
        status: item.status,
        timestamp: item.timestamp
      }))
    };
  }

  // ✅ CENTRALIZED: Emergency stop
  emergencyStop() {
    this.stopAllAudio();
    this.isProcessingQueue = false;
    console.log('🛑 CENTRALIZED: Emergency stop executed');
  }

  // ✅ CENTRALIZED: Resume service
  resumeService() {
    if (this.voiceQueue.length > 0 && !this.isProcessingQueue) {
      this.processVoiceQueue();
    }
    console.log('🟢 CENTRALIZED: Service resumed');
  }
}

// Create global centralized instance
const universalVoiceService = new UniversalVoiceService();

// Make it available globally for debugging
if (typeof window !== 'undefined') {
  window.centralizedVoiceService = universalVoiceService;
}

// React Hook for using the voice service
export const useVoiceService = () => {
  const [voiceStatus, setVoiceStatus] = React.useState(universalVoiceService.getVoiceStatus());
  const [queueInfo, setQueueInfo] = React.useState(universalVoiceService.getQueueInfo());

  React.useEffect(() => {
    // 1. Subscribe to immediate state updates (e.g. autoplay blocked/unlocked)
    const unsubscribe = universalVoiceService.subscribe((newStatus) => {
      setVoiceStatus(newStatus);
      setQueueInfo(universalVoiceService.getQueueInfo());
    });

    // 2. Poll every second for timer/queue changes
    const interval = setInterval(() => {
      setVoiceStatus(universalVoiceService.getVoiceStatus());
      setQueueInfo(universalVoiceService.getQueueInfo());
    }, 1000);

    return () => {
      unsubscribe();
      clearInterval(interval);
    };
  }, []);

  const announceTicket = React.useCallback((ticketNumber, counterNumber, isRecall) => 
    universalVoiceService.announceTicket(ticketNumber, counterNumber, isRecall), []);

  const processAnnouncement = React.useCallback((announcementData) =>
    universalVoiceService.processCentralizedAnnouncement(announcementData), []);

  const stopAll = React.useCallback(() => universalVoiceService.stopAllAudio(), []);

  const testSystem = React.useCallback(() => universalVoiceService.testVoiceSystem(), []);

  const updateSettings = React.useCallback((newSettings) => universalVoiceService.updateSettings(newSettings), []);

  const getStatus = React.useCallback(() => universalVoiceService.getVoiceStatus(), []);

  const getQueue = React.useCallback(() => universalVoiceService.getQueueInfo(), []);

  const clearQueue = React.useCallback(() => universalVoiceService.clearVoiceQueue(), []);

  const emergencyStop = React.useCallback(() => universalVoiceService.emergencyStop(), []);

  const resumeService = React.useCallback(() => universalVoiceService.resumeService(), []);

  const filterQueue = React.useCallback((allowedDepts, allowedCounters) =>
    universalVoiceService.filterQueue(allowedDepts, allowedCounters), []);

  const filterQueueByDepartments = React.useCallback((allowedDepts) =>
    universalVoiceService.filterQueueByDepartments(allowedDepts), []);

  const unlockAudioPipeline = React.useCallback(() =>
    universalVoiceService.unlockAudioPipeline(), []);

  const enableAnnouncements = React.useCallback(() =>
    universalVoiceService.enableAnnouncements(), []);

  const checkAutoplayCapability = React.useCallback(() =>
    universalVoiceService.checkAutoplayCapability(), []);

  const addAnnouncementListener = React.useCallback((listener) =>
    universalVoiceService.addAnnouncementListener(listener), []);

  return {
    voiceService: universalVoiceService,
    voiceStatus,
    queueInfo,
    
    // Convenience methods
    announceTicket,
    processAnnouncement,
    stopAll,
    testSystem,
    updateSettings,
    getStatus,
    getQueue,
    clearQueue,
    emergencyStop,
    resumeService,
    filterQueue,
    filterQueueByDepartments,
    unlockAudioPipeline,
    enableAnnouncements,
    checkAutoplayCapability,
    addAnnouncementListener
  };
};

if (typeof window !== 'undefined') {
  window._universalVoiceService = universalVoiceService;
}

export { universalVoiceService };
export default universalVoiceService;