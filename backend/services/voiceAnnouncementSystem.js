/**
 * voiceAnnouncementSystem.js
 * Extracted CentralizedVoiceAnnouncementSystem service module.
 * 
 * Manages Urdu audio announcement queue, MP3 playback prioritization,
 * text-to-speech fallback, and client broadcasts via Socket.IO.
 */

const fs = require('fs');
const path = require('path');
const {
  normalizeVoiceLanguage,
  getEnglishAnnouncementMessage,
} = require('../utils/voiceLanguage');

class CentralizedVoiceAnnouncementSystem {
  constructor(options = {}) {
    this.audioGenerator = options.audioGenerator || null;
    this.io = options.io || null;
    this.getUrduAnnouncementMessage =
      options.getUrduAnnouncementMessage ||
      ((ticketNumber, counterNumber, isRecall) => {
        if (
          this.audioGenerator &&
          typeof this.audioGenerator.getUrduAnnouncementMessage === "function"
        ) {
          return this.audioGenerator.getUrduAnnouncementMessage(
            ticketNumber,
            counterNumber,
            isRecall
          );
        }
        return "";
      });
    this.getEnglishAnnouncementMessage =
      options.getEnglishAnnouncementMessage || getEnglishAnnouncementMessage;
    this.resolveLanguage =
      typeof options.resolveLanguage === "function"
        ? options.resolveLanguage
        : async () => "ur";

    this.audioBaseUrl = options.audioBaseUrl || "/audio/ur";
    this.voiceQueue = [];
    this.isProcessingVoice = false;
    this.voiceAnnouncementInProgress = false;
    // voiceDelay is a displayDuration HINT only — server no longer blocks the FIFO
    // on full MP3 playback. Display-side queue serializes overlap prevention.
    this.voiceDelay = options.voiceDelay !== undefined ? options.voiceDelay : 5500;
    // Tiny gap between Socket.IO emits so displays receive ordered events without
    // waiting for previous hall playback to finish (that was the main successive-call lag).
    this.interAnnouncementDelay =
      options.interAnnouncementDelay !== undefined
        ? options.interAnnouncementDelay
        : 80;
    this.completionWaitTimeoutMs =
      options.completionWaitTimeoutMs !== undefined
        ? options.completionWaitTimeoutMs
        : 12000;
    // When true (default), emit then advance server queue immediately.
    // Display FIFO + announcementId dedupe prevent overlap/duplicates.
    this.emitAheadWithoutPlaybackWait =
      options.emitAheadWithoutPlaybackWait !== undefined
        ? Boolean(options.emitAheadWithoutPlaybackWait)
        : true;
    /** @type {Map<string, {resolve: Function, timer: NodeJS.Timeout}>} */
    this._pendingCompletionWaiters = new Map();
    this.announcementDiagnostics = [];
    this.maxDiagnostics = 200;
    this.maxQueueSize =
      options.maxQueueSize !== undefined ? options.maxQueueSize : 50;
    this.stats = {
      totalAnnouncements: 0,
      successfulAnnouncements: 0,
      failedAnnouncements: 0,
      mp3Announcements: 0,
      ttsAnnouncements: 0,
      uncachedSuppressed: 0,
      unavailableSpeech: 0,
      overloadRejected: 0,
    };

    this.lastAnnouncementTime = 0;
    this.autoReloadDelay =
      options.autoReloadDelay !== undefined ? options.autoReloadDelay : 2000;
    // Serialize enqueue so bilingual pairs stay adjacent under concurrent calls
    this._enqueueChain = Promise.resolve();
    // Retryable announcement failures (overload / unavailable) — never re-calls a ticket
    this.retryableByCounter = new Map();
    this.lastSuccessfulLogicalDelivery = new Map();
    /** Map logicalKey → Set of delivered language codes ('en'|'ur') */
    this.deliveredLanguagesByLogical = new Map();

    console.log("🔊 Centralized Voice System Initialized");
  }

  logicalDeliveryKey(ticketNumber, counterNumber, isRecall) {
    return `${String(ticketNumber).toUpperCase()}|${String(counterNumber)}|${Boolean(isRecall)}`;
  }

  recordDiagnostic(entry) {
    try {
      this.announcementDiagnostics.push({
        ...entry,
        recordedAt: new Date().toISOString(),
      });
      if (this.announcementDiagnostics.length > this.maxDiagnostics) {
        this.announcementDiagnostics.splice(
          0,
          this.announcementDiagnostics.length - this.maxDiagnostics
        );
      }
    } catch (_) {}
  }

  getAnnouncementDiagnostics(limit = 50) {
    const n = Math.max(1, Math.min(200, Number(limit) || 50));
    return this.announcementDiagnostics.slice(-n);
  }

  /** Wait until the FIFO voice worker is idle (tests / diagnostics). */
  async waitUntilVoiceIdle(timeoutMs = 8000) {
    const start = Date.now();
    while (
      (this.isProcessingVoice || this.voiceAnnouncementInProgress || this.voiceQueue.length > 0) &&
      Date.now() - start < timeoutMs
    ) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    return !(this.isProcessingVoice || this.voiceQueue.length > 0);
  }

  /**
   * Displays emit this after local MP3/TTS finishes so the server queue can advance safely.
   */
  notifyClientAnnouncementCompleted(payload = {}) {
    const announcementId = payload.announcementId || payload.requestId || null;
    if (!announcementId) return false;
    const waiter = this._pendingCompletionWaiters.get(String(announcementId));
    if (!waiter) return false;
    clearTimeout(waiter.timer);
    this._pendingCompletionWaiters.delete(String(announcementId));
    waiter.resolve({ completed: true, source: "client_ack" });
    return true;
  }

  waitForAnnouncementCompletion(announcementId, timeoutMs) {
    const id = announcementId ? String(announcementId) : null;
    if (!id) {
      return new Promise((resolve) => setTimeout(() => resolve({ completed: false, source: "no_id" }), timeoutMs));
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._pendingCompletionWaiters.delete(id);
        resolve({ completed: false, source: "timeout" });
      }, timeoutMs);
      this._pendingCompletionWaiters.set(id, { resolve, timer });
    });
  }

  estimateMp3DurationMs(filename) {
    try {
      if (!this.audioGenerator || !this.audioGenerator.audioDir || !filename) {
        return Math.max(2000, this.voiceDelay);
      }
      const filePath = path.join(this.audioGenerator.audioDir, filename);
      if (!fs.existsSync(filePath)) return Math.max(2000, this.voiceDelay);
      const size = fs.statSync(filePath).size;
      // Rough CBR estimate for 128kbps-ish segment MP3s — used for displayDuration hint only
      const estimated = Math.round((size * 8) / 128); // bytes → ms at ~128kbps
      return Math.min(20000, Math.max(2000, estimated + 500));
    } catch (_) {
      return Math.max(2000, this.voiceDelay);
    }
  }

  recordSuccessfulDelivery(announcement) {
    const key = this.logicalDeliveryKey(
      announcement.ticketNumber,
      announcement.counterNumber,
      announcement.isRecall
    );
    const lang = normalizeVoiceLanguage(announcement.language) || "ur";
    this.lastSuccessfulLogicalDelivery.set(key, {
      at: Date.now(),
      announcementId: announcement.id || null,
      language: lang,
    });
    if (!this.deliveredLanguagesByLogical.has(key)) {
      this.deliveredLanguagesByLogical.set(key, new Set());
    }
    this.deliveredLanguagesByLogical.get(key).add(lang);

    const counterKey = announcement.counterId != null ? String(announcement.counterId) : null;
    if (counterKey && this.retryableByCounter.has(counterKey)) {
      const pending = this.retryableByCounter.get(counterKey);
      if (pending && pending.logicalKey === key) {
        const intended = normalizeVoiceLanguage(pending.language) || lang;
        const delivered = this.deliveredLanguagesByLogical.get(key) || new Set();
        const complete =
          intended === "both"
            ? delivered.has("en") && delivered.has("ur")
            : delivered.has(intended);
        if (complete) {
          this.retryableByCounter.delete(counterKey);
        }
      }
    }
  }

  rememberRetryableFailure(ticketNumber, counterNumber, isRecall, metadata, reason) {
    const logicalKey = this.logicalDeliveryKey(ticketNumber, counterNumber, isRecall);
    const counterKey =
      metadata.counterId != null ? String(metadata.counterId) : `ticket:${logicalKey}`;
    // Preserve original intended language (both/en/ur); queue items carry half-language
    const intendedLanguage =
      normalizeVoiceLanguage(metadata.intendedLanguage) ||
      normalizeVoiceLanguage(metadata.language) ||
      null;
    const record = {
      failureId: `fail-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`,
      logicalKey,
      ticketNumber,
      counterNumber,
      isRecall: Boolean(isRecall),
      departmentId: metadata.departmentId || null,
      departmentName: metadata.departmentName || null,
      counterId: metadata.counterId || null,
      language: intendedLanguage,
      failedLanguage: normalizeVoiceLanguage(metadata.language) || null,
      reason,
      callValid: true,
      announcementDelivered: false,
      failedAt: Date.now(),
      retryable: true,
    };
    this.retryableByCounter.set(counterKey, record);
    return record;
  }

  async resolveEffectiveLanguage(explicit) {
    const fromExplicit = normalizeVoiceLanguage(explicit);
    if (fromExplicit) return fromExplicit;
    try {
      // Cap settings lookup so announcement emit never waits on slow/unavailable cloud sync.
      const resolved = await Promise.race([
        Promise.resolve().then(() => this.resolveLanguage()),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("voice_language_resolve_timeout")), 400)
        ),
      ]);
      return normalizeVoiceLanguage(resolved) || "ur";
    } catch (_) {
      return "ur";
    }
  }

  emitQueueOverload(ticketNumber, counterNumber, isRecall, metadata, slotsNeeded) {
    this.stats.overloadRejected = (this.stats.overloadRejected || 0) + 1;
    const failure = this.rememberRetryableFailure(
      ticketNumber,
      counterNumber,
      isRecall,
      metadata,
      "queue_overload"
    );
    const payload = {
      type: "voice_queue_overload",
      reason: "queue_overload",
      ticketNumber,
      counterNumber,
      isRecall: Boolean(isRecall),
      counterId: metadata.counterId || null,
      departmentId: metadata.departmentId || null,
      departmentName: metadata.departmentName || null,
      queueLength: this.voiceQueue.length,
      maxQueueSize: this.maxQueueSize,
      slotsNeeded,
      voiceSuccess: false,
      callValid: true,
      announcementDelivered: false,
      retryable: true,
      failureId: failure.failureId,
      message:
        `Queue call is valid, but voice announcement was not delivered (queue full ${this.voiceQueue.length}/${this.maxQueueSize}). ` +
        `Accepted live announcements were kept. Use announcement retry — do not call another ticket.`,
      timestamp: new Date().toISOString(),
    };
    console.warn(`⚠️ [QUEUE_OVERLOAD] ${payload.message}`);
    if (this.io) {
      this.io.emit("voice-queue-overload", payload);
      if (metadata.counterId) {
        this.io.to(`counter-${metadata.counterId}`).emit("counter-voice-warning", payload);
      }
    }
    return payload;
  }

  buildAnnouncementId(isRecall, metadata, suffix) {
    // Prefer caller-supplied event ID (call/recall routes mint a fresh ID per intentional action).
    // Never reuse IDs across distinct Recall presses — routes always generate a new attentionEventId.
    const base = metadata && metadata.announcementId
      ? String(metadata.announcementId)
      : isRecall
        ? `recall-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`
        : `call-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    return suffix ? `${base}-${suffix}` : base;
  }

  /** Kick the FIFO worker; safe no-op if already draining. */
  scheduleVoiceQueueProcessing() {
    Promise.resolve()
      .then(() => this.processVoiceQueue())
      .catch((err) => {
        console.error("❌ Voice queue processing error:", err);
        this.isProcessingVoice = false;
        this.voiceAnnouncementInProgress = false;
        if (this.voiceQueue.length > 0) {
          Promise.resolve()
            .then(() => this.processVoiceQueue())
            .catch(() => {
              this.isProcessingVoice = false;
              this.voiceAnnouncementInProgress = false;
            });
        }
      });
  }

  /**
   * Attempt to accept one or more queue items atomically.
   * Never silently drops already-accepted live calls — refuses the new request instead.
   */
  tryAcceptQueueItems(items) {
    if (!items.length) return { accepted: false, reason: "empty" };
    if (this.voiceQueue.length + items.length > this.maxQueueSize) {
      return { accepted: false, reason: "queue_overload", slotsNeeded: items.length };
    }
    for (const item of items) {
      this.voiceQueue.push(item);
      this.stats.totalAnnouncements++;
      this.lastAnnouncementTime = Date.now();
      console.log(
        `🔊 VOICE QUEUED [${item.language}]: ${item.ticketNumber} for Counter ${item.counterNumber}` +
          (item.pairId ? ` (pair ${item.pairId} #${item.pairIndex + 1}/${item.pairSize})` : "") +
          ` (Queue: ${this.voiceQueue.length})`
      );
    }
    return { accepted: true };
  }

  buildQueueItem(ticketNumber, counterNumber, isRecall, metadata, language, announcementId, pairMeta = null) {
    return {
      ticketNumber,
      counterNumber,
      isRecall: Boolean(isRecall),
      departmentId: metadata.departmentId || null,
      departmentName: metadata.departmentName || null,
      counterId: metadata.counterId || null,
      language,
      timestamp: Date.now(),
      acceptedAt: Date.now(),
      playbackAccepted: true,
      id: announcementId,
      contract: "announcement",
      pairId: pairMeta?.pairId || null,
      pairIndex: pairMeta ? pairMeta.pairIndex : null,
      pairSize: pairMeta ? pairMeta.pairSize : null,
    };
  }

  async _enqueueLocked(ticketNumber, counterNumber, isRecall, metadata) {
    const language = await this.resolveEffectiveLanguage(metadata.language);
    const baseId = this.buildAnnouncementId(isRecall, metadata, null);
    // Stash intended language so failure/retry records keep bilingual context
    metadata.intendedLanguage = language;
    const onlyLanguages = Array.isArray(metadata.onlyLanguages)
      ? metadata.onlyLanguages.map((l) => normalizeVoiceLanguage(l)).filter(Boolean)
      : null;
    let items;

    if (language === "both") {
      // Keep each ticket's English+Urdu halves together as an atomic adjacent pair
      const pairId = `pair-${baseId}`;
      const wantEn = !onlyLanguages || onlyLanguages.includes("en");
      const wantUr = !onlyLanguages || onlyLanguages.includes("ur");
      items = [];
      if (wantEn) {
        items.push(
          this.buildQueueItem(
            ticketNumber,
            counterNumber,
            isRecall,
            metadata,
            "en",
            `${baseId}-en`,
            { pairId, pairIndex: 0, pairSize: wantUr ? 2 : 1 }
          )
        );
      }
      if (wantUr) {
        items.push(
          this.buildQueueItem(
            ticketNumber,
            counterNumber,
            isRecall,
            metadata,
            "ur",
            `${baseId}-ur`,
            { pairId, pairIndex: wantEn ? 1 : 0, pairSize: wantEn ? 2 : 1 }
          )
        );
      }
    } else {
      items = [
        this.buildQueueItem(
          ticketNumber,
          counterNumber,
          isRecall,
          metadata,
          language,
          baseId,
          null
        ),
      ];
    }

    if (!items.length) {
      return {
        success: false,
        queued: false,
        reason: "already_delivered",
        callValid: true,
        announcementDelivered: true,
        retryable: false,
        message: "All language halves already delivered; refusing duplicate playback.",
      };
    }

    const result = this.tryAcceptQueueItems(items);
    if (!result.accepted) {
      const overload = this.emitQueueOverload(
        ticketNumber,
        counterNumber,
        isRecall,
        metadata,
        result.slotsNeeded || items.length
      );
      this.stats.failedAnnouncements++;
      return {
        success: false,
        queued: false,
        reason: "queue_overload",
        callValid: true,
        announcementDelivered: false,
        retryable: true,
        failureId: overload.failureId,
        queueLength: this.voiceQueue.length,
        maxQueueSize: this.maxQueueSize,
      };
    }

    // Start emit pipeline immediately without blocking Call/Recall HTTP on hall playback.
    // Always schedule — processVoiceQueue is a no-op while already draining; finally re-drains
    // any items accepted during the exit race window.
    this.scheduleVoiceQueueProcessing();
    return {
      success: true,
      queued: true,
      reason: "queued_for_emit",
      callValid: true,
      // Queued/accepted for Socket.IO emit — not yet confirmed played on a display.
      announcementDelivered: false,
      announcementAccepted: true,
      announcementEmitted: false,
      retryable: false,
      announcementIds: items.map((i) => i.id),
      languages: items.map((i) => i.language),
      pairId: items[0]?.pairId || null,
    };
  }

  /**
   * Re-queue a previously failed announcement delivery only.
   * Does not call/advance any ticket. Uses fresh announcement IDs.
   * Refuses if that logical call/recall was already delivered successfully afterward.
   */
  async retryFailedAnnouncement(options = {}) {
    const counterKey =
      options.counterId != null
        ? String(options.counterId)
        : options.failureId
          ? [...this.retryableByCounter.entries()].find(([, v]) => v.failureId === options.failureId)?.[0]
          : null;

    let failure = null;
    if (options.failureId) {
      for (const rec of this.retryableByCounter.values()) {
        if (rec.failureId === options.failureId) {
          failure = rec;
          break;
        }
      }
    } else if (counterKey && this.retryableByCounter.has(counterKey)) {
      failure = this.retryableByCounter.get(counterKey);
    } else if (
      options.allowManualReplay === true &&
      options.ticketNumber != null &&
      options.counterNumber != null
    ) {
      // Explicit opt-in only — avoids duplicate playback from casual ticket/counter POSTs
      failure = {
        ticketNumber: options.ticketNumber,
        counterNumber: options.counterNumber,
        isRecall: Boolean(options.isRecall),
        departmentId: options.departmentId || null,
        departmentName: options.departmentName || null,
        counterId: options.counterId || null,
        language: options.language || null,
        logicalKey: this.logicalDeliveryKey(
          options.ticketNumber,
          options.counterNumber,
          options.isRecall
        ),
        reason: options.reason || "manual_retry",
        retryable: true,
      };
    }

    if (!failure) {
      return {
        success: false,
        reason: "no_retryable_failure",
        callValid: true,
        announcementDelivered: false,
        retryable: false,
      };
    }

    const logicalKey = failure.logicalKey;
    const intended = normalizeVoiceLanguage(failure.language) || "ur";
    const delivered = this.deliveredLanguagesByLogical.get(logicalKey) || new Set();
    const needed = [];
    if (intended === "both") {
      if (!delivered.has("en")) needed.push("en");
      if (!delivered.has("ur")) needed.push("ur");
    } else if (!delivered.has(intended)) {
      needed.push(intended);
    }

    if (needed.length === 0) {
      if (options.allowManualReplay === true) {
        if (intended === "both") {
          needed.push("en", "ur");
        } else {
          needed.push(intended);
        }
      } else {
        return {
          success: false,
          reason: "already_delivered",
          callValid: true,
          announcementDelivered: true,
          retryable: false,
          message:
            "Announcement for this ticket/counter was already delivered successfully; refusing duplicate playback.",
        };
      }
    }

    // Fresh IDs — never reuse the failed attempt's announcementId
    const metadata = {
      departmentId: failure.departmentId,
      departmentName: failure.departmentName,
      counterId: failure.counterId,
      language: intended,
      intendedLanguage: intended,
      onlyLanguages: needed,
      announcementId: `retry-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`,
      isAnnouncementRetry: true,
    };

    console.log(
      `🔁 Retrying announcement delivery only for ${failure.ticketNumber} @ counter ${failure.counterNumber}` +
        ` languages=[${needed.join(",")}] (no ticket call; skip already-played halves)`
    );
    return this.playUrduAnnouncement(
      failure.ticketNumber,
      failure.counterNumber,
      failure.isRecall,
      metadata
    );
  }

  // PLAY ANNOUNCEMENT WITH LANGUAGE-AWARE ROUTING (Urdu MP3 / English TTS / bilingual)
  async playUrduAnnouncement(ticketNumber, counterNumber, isRecall = false, metadata = {}) {
    const run = () => this._enqueueLocked(ticketNumber, counterNumber, isRecall, metadata || {});
    const scheduled = this._enqueueChain.then(run, run);
    this._enqueueChain = scheduled.then(
      () => undefined,
      () => undefined
    );
    try {
      return await scheduled;
    } catch (error) {
      console.error("❌ Error queueing voice announcement:", error);
      this.stats.failedAnnouncements++;
      return {
        success: false,
        queued: false,
        reason: "enqueue_error",
        callValid: true,
        announcementDelivered: false,
        retryable: true,
        error: error.message,
      };
    }
  }

  // STRICT ONE ARRIVAL-ORDER FIFO QUEUE
  // Urdu: approved female MP3 (manifest / segment compose). English: verified en TTS wording (never Urdu MP3).
  async processVoiceQueue() {
    if (this.isProcessingVoice || this.voiceQueue.length === 0) return;

    this.isProcessingVoice = true;
    this.voiceAnnouncementInProgress = true;

    try {
      while (this.voiceQueue.length > 0) {
        const announcement = this.voiceQueue.shift();
        let announcementSuccess = false;
        let resolvedDetails = null;
        const language = normalizeVoiceLanguage(announcement.language) || "ur";
        announcement.language = language;

        try {
          if (language === "en") {
            // English path: never substitute Urdu MP3 assets
            console.log(
              `🔊 Broadcasting English TTS wording for ${announcement.ticketNumber} → Counter ${announcement.counterNumber}`
            );
            announcementSuccess = await this.broadcastTTSAnnouncement(announcement);
            if (announcementSuccess) {
              this.stats.ttsAnnouncements++;
              this.stats.successfulAnnouncements++;
              this.recordSuccessfulDelivery(announcement);
              this.triggerAutoReload(announcement.counterId);
            } else {
              this.stats.failedAnnouncements++;
              this.rememberRetryableFailure(
                announcement.ticketNumber,
                announcement.counterNumber,
                announcement.isRecall,
                {
                  ...announcement,
                  intendedLanguage: announcement.pairId ? "both" : announcement.language,
                },
                "tts_broadcast_failed"
              );
            }
          } else {
            // Urdu path: approved MP3 / composed segments only
            announcement.resolveStartedAt = Date.now();
            if (
              this.audioGenerator &&
              typeof this.audioGenerator.resolveAudioFilenameWithDetails === "function"
            ) {
              resolvedDetails = this.audioGenerator.resolveAudioFilenameWithDetails(
                announcement.ticketNumber,
                announcement.counterNumber,
                announcement.isRecall
              );
            } else if (
              this.audioGenerator &&
              typeof this.audioGenerator.resolveAudioFilename === "function"
            ) {
              const filename = this.audioGenerator.resolveAudioFilename(
                announcement.ticketNumber,
                announcement.counterNumber,
                announcement.isRecall
              );
              if (filename) {
                resolvedDetails = { filename, fallbackFromRecall: false };
              }
            }

            if (resolvedDetails && resolvedDetails.filename) {
              console.log(`🔊 Playing authentic female MP3: ${resolvedDetails.filename}`);
              announcement.resolveCompletedAt = Date.now();
              announcement.resolveMs = announcement.resolveStartedAt
                ? announcement.resolveCompletedAt - announcement.resolveStartedAt
                : null;

              // Only rewrite ID when falling back from a missing recall asset to a standard file
              if (
                resolvedDetails.fallbackFromRecall &&
                resolvedDetails.diagnostics &&
                resolvedDetails.diagnostics.strategy === "eligible_standard_recall_fallback"
              ) {
                announcement.id =
                  Date.now() +
                  "-fresh-recall-" +
                  Math.random().toString(36).substr(2, 9);
                console.log(
                  `🔄 Recall fallback: using standard recording with fresh announcement ID: ${announcement.id}`
                );
              }

              // Preserve immutable resolution diagnostics on the queue item snapshot
              announcement.diagnostics = resolvedDetails.diagnostics || null;
              announcement.selectedAudioAsset = resolvedDetails.filename;
              announcement.segmentOrder = resolvedDetails.segmentOrder || null;
              announcement.joinOrder = resolvedDetails.joinOrder || null;
              announcement.audioSegments = resolvedDetails.audioSegments || null;
              announcement.playbackMode =
                resolvedDetails.playbackMode ||
                (resolvedDetails.audioSegments && resolvedDetails.audioSegments.length
                  ? "sequential_segments"
                  : "single_file");
              announcement.technicalProvenance = resolvedDetails.technicalProvenance || null;

              announcementSuccess = await this.broadcastMP3Announcement(
                resolvedDetails.filename,
                announcement
              );
              if (announcementSuccess) {
                this.stats.mp3Announcements++;
                this.stats.successfulAnnouncements++;
                this.recordSuccessfulDelivery(announcement);
                this.triggerAutoReload(announcement.counterId);
              } else {
                this.stats.failedAnnouncements++;
                this.rememberRetryableFailure(
                  announcement.ticketNumber,
                  announcement.counterNumber,
                  announcement.isRecall,
                  { ...announcement, intendedLanguage: announcement.pairId ? "both" : announcement.language },
                  "mp3_broadcast_failed"
                );
              }
            } else {
              console.log(
                `🔇 [UNAVAILABLE_SPEECH] Ticket ${announcement.ticketNumber} at Counter ${announcement.counterNumber}: ` +
                  `No eligible female complete-sentence audio file found. Skipping immediately with failure result.`
              );
              this.stats.failedAnnouncements++;
              this.stats.unavailableSpeech = (this.stats.unavailableSpeech || 0) + 1;
              this.stats.uncachedSuppressed = (this.stats.uncachedSuppressed || 0) + 1;
              const failure = this.rememberRetryableFailure(
                announcement.ticketNumber,
                announcement.counterNumber,
                announcement.isRecall,
                {
                  ...announcement,
                  intendedLanguage: announcement.pairId ? "both" : announcement.language,
                },
                "unavailable_speech"
              );

              const warningPayload = {
                type: "voice_announcement_unavailable",
                ticketNumber: announcement.ticketNumber,
                counterNumber: announcement.counterNumber,
                counterId: announcement.counterId,
                departmentId: announcement.departmentId,
                departmentName: announcement.departmentName,
                isRecall: announcement.isRecall,
                language,
                voiceSuccess: false,
                callValid: true,
                announcementDelivered: false,
                retryable: true,
                failureId: failure.failureId,
                reason: "unavailable_speech",
                message: `Queue call is valid, but voice announcement was not delivered for Ticket ${announcement.ticketNumber}. Use announcement retry — do not call another ticket.`,
                timestamp: new Date().toISOString(),
              };

              if (this.io) {
                this.io.emit("voice-announcement-unavailable", warningPayload);
                if (announcement.counterId) {
                  this.io
                    .to(`counter-${announcement.counterId}`)
                    .emit("counter-voice-warning", warningPayload);
                }
              }

              this.triggerAutoReload(announcement.counterId);
            }
          }
        } catch (error) {
          console.error(
            `❌ Voice announcement processing failed for ${announcement.ticketNumber}:`,
            error
          );
          this.stats.failedAnnouncements++;
        }

        if (this.voiceQueue.length > 0 && announcementSuccess) {
          await new Promise((resolve) =>
            setTimeout(resolve, this.interAnnouncementDelay)
          );
        }
      }
    } catch (error) {
      console.error("❌ Error in voice queue processing:", error);
    } finally {
      this.voiceAnnouncementInProgress = false;
      this.isProcessingVoice = false;
      // Critical: items accepted while we were exiting must not sit stranded until the next call.
      if (this.voiceQueue.length > 0) {
        this.scheduleVoiceQueueProcessing();
      }
    }
  }

  // ✅ FIXED: BROADCAST MP3 ANNOUNCEMENT WITH DEPARTMENT ROUTING METADATA
  async broadcastMP3Announcement(
    audioFilename,
    ticketNumberOrAnnouncement,
    counterNumber,
    isRecall
  ) {
    try {
      const audioUrl = `${this.audioBaseUrl}/${audioFilename}`;
      const isObj = typeof ticketNumberOrAnnouncement === "object" && ticketNumberOrAnnouncement !== null;
      const ticketNumber = isObj ? ticketNumberOrAnnouncement.ticketNumber : ticketNumberOrAnnouncement;
      const cNumber = isObj ? ticketNumberOrAnnouncement.counterNumber : counterNumber;
      const recall = isObj ? ticketNumberOrAnnouncement.isRecall : isRecall;
      const departmentId = isObj ? ticketNumberOrAnnouncement.departmentId : null;
      const departmentName = isObj ? ticketNumberOrAnnouncement.departmentName : null;
      const counterId = isObj ? ticketNumberOrAnnouncement.counterId : null;
      const language = normalizeVoiceLanguage(isObj ? ticketNumberOrAnnouncement.language : null) || 'ur';
      const pairId = isObj ? ticketNumberOrAnnouncement.pairId || null : null;
      const pairIndex = isObj && ticketNumberOrAnnouncement.pairIndex != null
        ? ticketNumberOrAnnouncement.pairIndex
        : null;
      const pairSize = isObj && ticketNumberOrAnnouncement.pairSize != null
        ? ticketNumberOrAnnouncement.pairSize
        : null;
      const prefixMatch = String(ticketNumber || "").toUpperCase().match(/^([A-Z]+)/);
      const ticketPrefix = prefixMatch ? prefixMatch[1] : null;
      const announcementId = (isObj && ticketNumberOrAnnouncement.id)
        ? String(ticketNumberOrAnnouncement.id)
        : (Boolean(recall)
            ? `recall-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`
            : `call-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`);
      const estimatedDurationMs = this.estimateMp3DurationMs(audioFilename);
      const displayDurationHint = Math.max(6000, estimatedDurationMs);
      const queuedAt = isObj && ticketNumberOrAnnouncement.acceptedAt
        ? Number(ticketNumberOrAnnouncement.acceptedAt)
        : null;
      const resolveMs = isObj ? ticketNumberOrAnnouncement.resolveMs : null;
      const serverEmittedAt = Date.now();

      console.log(`🔊 BROADCASTING MP3: ${audioUrl} for Dept: ${departmentName || departmentId || 'All'}`);

      const audioSegments =
        isObj && Array.isArray(ticketNumberOrAnnouncement.audioSegments)
          ? ticketNumberOrAnnouncement.audioSegments
          : null;
      const playbackMode =
        (isObj && ticketNumberOrAnnouncement.playbackMode) ||
        (audioSegments && audioSegments.length ? "sequential_segments" : "single_file");

      const announcementData = {
        type: "mp3_announcement",
        contract: "announcement",
        audioUrl: audioUrl,
        // Prefer sequential segment playlist so Recall prefix cannot end the whole announcement
        audioSegments,
        playbackMode,
        segmentOrder: isObj ? ticketNumberOrAnnouncement.segmentOrder || null : null,
        ticketNumber: ticketNumber,
        ticketPrefix,
        counterNumber: cNumber,
        isRecall: Boolean(recall),
        eventType: Boolean(recall) ? "recall" : "call",
        departmentId: departmentId || null,
        departmentName: departmentName || null,
        counterId: counterId || null,
        language: language,
        pairId,
        pairIndex,
        pairSize,
        timestamp: new Date().toISOString(),
        announcementId,
        source: "centralized_system",
        displayDuration: displayDurationHint,
        audioDuration: estimatedDurationMs,
        serverEmittedAt,
        queuedAt,
        resolveMs,
        fileInfo: {
          filename: audioFilename,
          url: audioUrl,
          exists: true,
        },
        diagnostics: {
          selectedAudioAsset: audioFilename,
          estimatedDurationMs,
          resolveMs,
          serverEmittedAt,
          playbackMode,
          segmentCount: audioSegments ? audioSegments.length : null,
          strategy:
            (isObj && ticketNumberOrAnnouncement.diagnostics && ticketNumberOrAnnouncement.diagnostics.strategy) ||
            null,
        },
        latency: {
          queuedAt,
          resolveMs,
          serverEmittedAt,
          serverQueueWaitMs: queuedAt ? Math.max(0, serverEmittedAt - queuedAt - (resolveMs || 0)) : null,
        },
      };

      // Broadcast authoritative announcement snapshot to ALL clients immediately.
      // Display-side FIFO serializes playback; waiting here for hall audio was the
      // dominant successive-call latency (5.5–12s floor per item).
      if (this.io) {
        this.io.emit("urdu-voice-announcement", announcementData);
      }
      console.log(
        `📢 MP3 BROADCAST: ${ticketNumber} -> Counter ${cNumber} (Dept: ${departmentName || departmentId || 'All'}) id=${announcementId} emitAhead=${this.emitAheadWithoutPlaybackWait}`
      );

      this.recordDiagnostic({
        announcementId,
        eventType: Boolean(recall) ? "recall" : "call",
        ticketNumber,
        ticketPrefix,
        counterNumber: cNumber,
        departmentId: departmentId || null,
        departmentName: departmentName || null,
        counterId: counterId || null,
        selectedAudioAsset: audioFilename,
        queuedAt,
        resolveMs,
        serverEmittedAt,
        emitted: true,
        played: false,
        success: true,
        completionSource: this.emitAheadWithoutPlaybackWait ? "emit_ahead" : "await_ack",
      });

      if (!this.emitAheadWithoutPlaybackWait) {
        const waitMs = Math.min(
          this.completionWaitTimeoutMs,
          Math.max(2000, estimatedDurationMs + 800)
        );
        const completion = await this.waitForAnnouncementCompletion(announcementId, waitMs);
        this.recordDiagnostic({
          announcementId,
          eventType: Boolean(recall) ? "recall" : "call",
          ticketNumber,
          ticketPrefix,
          counterNumber: cNumber,
          selectedAudioAsset: audioFilename,
          playbackEndMs: Date.now(),
          durationMs: Date.now() - serverEmittedAt,
          success: true,
          completionSource: completion.source,
        });
      } else {
        // Track client ack asynchronously for diagnostics only — do not block FIFO
        this.waitForAnnouncementCompletion(
          announcementId,
          Math.min(this.completionWaitTimeoutMs, Math.max(4000, estimatedDurationMs + 2000))
        ).then((completion) => {
          const played = Boolean(completion && completion.completed);
          this.recordDiagnostic({
            announcementId,
            eventType: Boolean(recall) ? "recall" : "call",
            ticketNumber,
            ticketPrefix,
            counterNumber: cNumber,
            selectedAudioAsset: audioFilename,
            clientAckAt: Date.now(),
            clientAckLagMs: Date.now() - serverEmittedAt,
            emitted: true,
            played,
            success: played,
            completionSource: completion ? completion.source : "unknown",
          });
        }).catch(() => {});
      }
      return true;
    } catch (error) {
      console.error("❌ Error broadcasting MP3 announcement:", error);
      this.recordDiagnostic({
        eventType: "call",
        ticketNumber:
          typeof ticketNumberOrAnnouncement === "object"
            ? ticketNumberOrAnnouncement.ticketNumber
            : ticketNumberOrAnnouncement,
        selectedAudioAsset: audioFilename,
        success: false,
        error: error.message,
      });
      return false;
    }
  }

  // ✅ FIXED: BROADCAST TTS ANNOUNCEMENT WITH DEPARTMENT ROUTING METADATA (FALLBACK)
  async broadcastTTSAnnouncement(ticketNumberOrAnnouncement, counterNumber, isRecall) {
    return new Promise((resolve) => {
      try {
        const isObj = typeof ticketNumberOrAnnouncement === "object" && ticketNumberOrAnnouncement !== null;
        const ticketNumber = isObj ? ticketNumberOrAnnouncement.ticketNumber : ticketNumberOrAnnouncement;
        const cNumber = isObj ? ticketNumberOrAnnouncement.counterNumber : counterNumber;
        const recall = isObj ? ticketNumberOrAnnouncement.isRecall : isRecall;
        const departmentId = isObj ? ticketNumberOrAnnouncement.departmentId : null;
        const departmentName = isObj ? ticketNumberOrAnnouncement.departmentName : null;
        const counterId = isObj ? ticketNumberOrAnnouncement.counterId : null;
        const language = normalizeVoiceLanguage(isObj ? ticketNumberOrAnnouncement.language : null) || 'ur';
        const pairId = isObj ? ticketNumberOrAnnouncement.pairId || null : null;
        const pairIndex = isObj && ticketNumberOrAnnouncement.pairIndex != null
          ? ticketNumberOrAnnouncement.pairIndex
          : null;
        const pairSize = isObj && ticketNumberOrAnnouncement.pairSize != null
          ? ticketNumberOrAnnouncement.pairSize
          : null;

        console.log(`🔧 TTS BROADCAST [${language}]: ${ticketNumber} for Dept: ${departmentName || departmentId || 'All'}`);

        const message =
          language === 'en'
            ? this.getEnglishAnnouncementMessage(ticketNumber, cNumber, Boolean(recall))
            : this.getUrduAnnouncementMessage(ticketNumber, cNumber, Boolean(recall));

        const announcementData = {
          type: "tts_announcement",
          contract: "announcement",
          ticketNumber: ticketNumber,
          counterNumber: cNumber,
          isRecall: Boolean(recall),
          departmentId: departmentId || null,
          departmentName: departmentName || null,
          counterId: counterId || null,
          language: language,
          pairId,
          pairIndex,
          pairSize,
          message,
          timestamp: new Date().toISOString(),
          announcementId: (isObj && ticketNumberOrAnnouncement.id) ? String(ticketNumberOrAnnouncement.id) : (Date.now() + '-' + Math.random().toString(36).substr(2, 9)),
          source: "centralized_system",
          displayDuration: 6000,
        };

        // Broadcast to ALL clients immediately — display serializes TTS playback
        if (this.io) {
          this.io.emit("urdu-voice-announcement", announcementData);
        }
        console.log(
          `📢 TTS BROADCAST: ${ticketNumber} -> Counter ${cNumber}`
        );

        if (this.emitAheadWithoutPlaybackWait) {
          resolve(true);
        } else {
          setTimeout(() => {
            resolve(true);
          }, this.voiceDelay);
        }
      } catch (error) {
        console.error("❌ Error broadcasting TTS announcement:", error);
        resolve(false);
      }
    });
  }

  // ✅ AUTO-RELOAD TRIGGER (Targeted - no global storm)
  triggerAutoReload(counterId) {
    if (this.io && counterId) {
      setTimeout(() => {
        if (typeof this.io.to === "function") {
          this.io.to(`counter-${counterId}`).emit("reload-counter-data", { counterId });
        } else if (typeof this.io.emit === "function") {
          this.io.emit("reload-counter-data", { counterId });
        }
      }, this.autoReloadDelay);
    }
  }

  // ✅ FIXED: Check audio file status
  getAudioStatus(ticketNumber, counterNumber) {
    try {
      const audioFilename = `${ticketNumber}-counter${counterNumber}.mp3`;
      const audioDir =
        this.audioGenerator && this.audioGenerator.audioDir
          ? this.audioGenerator.audioDir
          : path.join(__dirname, "../audio/ur");
      const filePath = path.join(audioDir, audioFilename);
      const exists = fs.existsSync(filePath);
      const stats = exists ? fs.statSync(filePath) : null;
      const url = `${this.audioBaseUrl}/${audioFilename}`;

      return {
        exists: exists,
        filename: audioFilename,
        path: filePath,
        url: url,
        size: stats ? stats.size : 0,
        isValid: stats && stats.size > 1000,
        created: stats ? stats.birthtime : null,
        modified: stats ? stats.mtime : null,
      };
    } catch (error) {
      console.error("❌ Error getting audio status:", error);
      return { exists: false, error: error.message };
    }
  }

  // ✅ FIXED: List all available audio files
  listAudioFiles() {
    if (
      this.audioGenerator &&
      typeof this.audioGenerator.listAudioFiles === "function"
    ) {
      return this.audioGenerator.listAudioFiles();
    }
    return [];
  }

  // ✅ FIXED: Scan audio files
  scanAudioFiles() {
    if (
      this.audioGenerator &&
      typeof this.audioGenerator.scanAudioFiles === "function"
    ) {
      return this.audioGenerator.scanAudioFiles();
    }
    return [];
  }

  // Get voice queue status
  getVoiceQueueStatus() {
    return {
      queueLength: this.voiceQueue.length,
      isProcessing: this.isProcessingVoice,
      inProgress: this.voiceAnnouncementInProgress,
      nextAnnouncement: this.voiceQueue.length > 0 ? this.voiceQueue[0] : null,
      queue: this.voiceQueue.map((ann) => ({
        ticketNumber: ann.ticketNumber,
        counterNumber: ann.counterNumber,
        isRecall: ann.isRecall,
        timestamp: ann.timestamp,
      })),
      stats: this.stats,
    };
  }

  // Clear voice queue
  clearVoiceQueue() {
    try {
      const cleared = this.voiceQueue.length;
      this.voiceQueue = [];
      console.log(`🧹 Cleared ${cleared} announcements from voice queue`);
      return cleared;
    } catch (error) {
      console.error("❌ Error clearing voice queue:", error);
      return 0;
    }
  }

  // Get system statistics
  getSystemStats() {
    const queueStatus = this.getVoiceQueueStatus();
    const audioStats =
      this.audioGenerator &&
      typeof this.audioGenerator.getAudioStats === "function"
        ? this.audioGenerator.getAudioStats()
        : { totalFiles: 0, totalSizeMB: "0" };

    return {
      system: "centralized_voice_announcement_system",
      queueStatus: queueStatus,
      audioStats: audioStats,
      performanceStats: this.stats,
      settings: {
        voiceDelay: this.voiceDelay,
        interAnnouncementDelay: this.interAnnouncementDelay,
        completionWaitTimeoutMs: this.completionWaitTimeoutMs,
        emitAheadWithoutPlaybackWait: this.emitAheadWithoutPlaybackWait,
        maxQueueSize: this.maxQueueSize,
        audioBaseUrl: this.audioBaseUrl,
        autoReloadDelay: this.autoReloadDelay,
      },
      recentDiagnostics: this.getAnnouncementDiagnostics(20),
      features: [
        "exact_ticket_segment_composition",
        "cross_ticket_sha_clone_rejection",
        "manifest_based_eligibility",
        "single_fifo_arrival_queue",
        "client_completion_ack_pacing",
        "operator_warning_on_unavailable",
        "centralized_broadcast",
        "auto_reload_trigger",
        "announcement_diagnostics",
      ],
      voicePolicy: {
        voice: "exact_ticket_accuracy_first",
        referenceAsset: "C001-counter1.mp3",
        preferComposableSegments: true,
        rejectCrossTicketShaClones: true,
        manifestBasedEligibility: true,
        recallFallbackToStandard: true,
        maleCandidates: "rejected",
        silentWrongPrefixSubstitution: "forbidden",
      },
      successRate:
        this.stats.totalAnnouncements > 0
          ? (
              (this.stats.successfulAnnouncements /
                this.stats.totalAnnouncements) *
              100
            ).toFixed(2) + "%"
          : "0%",
      mp3UsageRate:
        this.stats.totalAnnouncements > 0
          ? (
              (this.stats.mp3Announcements / this.stats.totalAnnouncements) *
              100
            ).toFixed(2) + "%"
          : "0%",
    };
  }
}

module.exports = {
  CentralizedVoiceAnnouncementSystem,
};
