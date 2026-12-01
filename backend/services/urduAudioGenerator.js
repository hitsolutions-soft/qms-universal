const fs = require("fs");
const path = require("path");
const https = require("https");
const os = require("os");
const { URL } = require("url");
const { execFile } = require("child_process");
const crypto = require("crypto");

/**
 * Simple HTTP client with timeout and streaming support for TTS generation
 */
class SimpleHttpClient {
  async get(url) {
    return new Promise((resolve, reject) => {
      const parsedUrl = new URL(url);
      const options = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: parsedUrl.pathname + parsedUrl.search,
        method: "GET",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        timeout: 5000,
      };

      const req = https.request(options, (res) => {
        let data = "";

        res.on("data", (chunk) => {
          data += chunk;
        });

        res.on("end", () => {
          resolve({
            data: data,
            status: res.statusCode,
            headers: res.headers,
          });
        });
      });

      req.on("error", (error) => {
        reject(error);
      });

      req.on("timeout", () => {
        req.destroy();
        reject(new Error("Request timeout"));
      });

      req.end();
    });
  }

  async getStream(url) {
    return new Promise((resolve, reject) => {
      const parsedUrl = new URL(url);
      const options = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: parsedUrl.pathname + parsedUrl.search,
        method: "GET",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        timeout: 5000,
      };

      const req = https.request(options, (res) => {
        if (res.statusCode === 200) {
          resolve(res);
        } else {
          reject(new Error(`HTTP ${res.statusCode}`));
        }
      });

      req.on("error", (error) => {
        reject(error);
      });

      req.on("timeout", () => {
        req.destroy();
        reject(new Error("Request timeout"));
      });

      req.end();
    });
  }
}

/**
 * UrduAudioGenerator
 * Manages Urdu audio announcement file checks, listings, stats,
 * and multi-engine TTS audio synthesis (System TTS, VBS, Google TTS).
 */
class UrduAudioGenerator {
  constructor(audioDir, ensureDirFn, manifestPath) {
    this.audioDir = audioDir || path.join(__dirname, "..", "audio", "ur");
    this.ensureDirFn = ensureDirFn;
    this.manifestPath = manifestPath || path.join(__dirname, "..", "config", "audioEligibilityManifest.json");
    this.segmentsDir = path.join(this.audioDir, "segments");
    this.httpClient = new SimpleHttpClient();
    /** @type {Map<string, Buffer>} in-memory segment atoms — avoid re-reading disk per ticket */
    this._segmentBufferCache = new Map();
    /** @type {Map<string, string>} segment filename → sha256 */
    this._segmentShaCache = new Map();
    this.ensureAudioDirectory();
    this.loadEligibilityManifest();
    console.log("🔊 Audio Generator Initialized:", this.audioDir);
  }

  /**
   * Read a segment atom once and reuse the buffer for compose + fingerprint.
   */
  getSegmentBuffer(segFile) {
    if (this._segmentBufferCache.has(segFile)) {
      return this._segmentBufferCache.get(segFile);
    }
    const segPath = path.join(this.getSegmentsDir(), segFile);
    if (!fs.existsSync(segPath)) {
      return null;
    }
    const buf = fs.readFileSync(segPath);
    if (buf.length >= 500) {
      this._segmentBufferCache.set(segFile, buf);
    }
    return buf;
  }

  getSegmentSha(segFile) {
    if (this._segmentShaCache.has(segFile)) {
      return this._segmentShaCache.get(segFile);
    }
    const buf = this.getSegmentBuffer(segFile);
    if (!buf) return null;
    const sha = crypto.createHash("sha256").update(buf).digest("hex").toUpperCase();
    this._segmentShaCache.set(segFile, sha);
    return sha;
  }

  ensureAudioDirectory() {
    if (typeof this.ensureDirFn === "function") {
      this.ensureDirFn(this.audioDir);
      try {
        if (!fs.existsSync(this.segmentsDir)) {
          fs.mkdirSync(this.segmentsDir, { recursive: true });
        }
      } catch (e) {}
      return;
    }
    try {
      if (!fs.existsSync(this.audioDir)) {
        fs.mkdirSync(this.audioDir, { recursive: true });
        console.log("✅ Created audio directory:", this.audioDir);
      }
      if (!fs.existsSync(this.segmentsDir)) {
        fs.mkdirSync(this.segmentsDir, { recursive: true });
      }
    } catch (err) {
      console.error("❌ Error creating audio directory:", this.audioDir, err.message);
    }
  }

  loadEligibilityManifest(customPath) {
    const manifestFile = customPath || this.manifestPath || path.join(__dirname, "..", "config", "audioEligibilityManifest.json");
    this.manifest = null;
    this.manifestByFilename = new Map();
    this.eligibleStandardMap = new Map();
    this.eligibleRecallMap = new Map();
    /** @type {Map<string, Set<string>>} sha256 -> ticketNumbers that claim this audio */
    this.shaTicketIndex = new Map();

    try {
      if (fs.existsSync(manifestFile)) {
        const raw = fs.readFileSync(manifestFile, "utf8");
        this.manifest = JSON.parse(raw);
        if (Array.isArray(this.manifest.files)) {
          for (const item of this.manifest.files) {
            this.manifestByFilename.set(item.filename, item);
            if (item.sha256 && item.ticketNumber) {
              const sha = String(item.sha256).toUpperCase();
              if (!this.shaTicketIndex.has(sha)) {
                this.shaTicketIndex.set(sha, new Set());
              }
              this.shaTicketIndex.get(sha).add(String(item.ticketNumber).trim().toUpperCase());
            }
            if (item.eligibleForPlayback && item.ticketNumber && item.counterNumber !== null && item.counterNumber !== undefined) {
              const key = `${item.ticketNumber}_${item.counterNumber}`;
              if (item.isRecall) {
                this.eligibleRecallMap.set(key, item);
              } else {
                this.eligibleStandardMap.set(key, item);
              }
            }
          }
        }
      }
    } catch (err) {
      console.error("❌ Error loading audio eligibility manifest:", err.message);
    }
  }

  /**
   * Reject complete-sentence assets whose bytes are shared by a different ticket.
   * Prevents E001 from playing A001 audio when files were cloned with the same SHA.
   */
  isUniqueTicketAudio(sha256, ticketNumber) {
    if (!sha256 || !ticketNumber) return false;
    const sha = String(sha256).toUpperCase();
    const ticket = String(ticketNumber).trim().toUpperCase();
    const owners = this.shaTicketIndex && this.shaTicketIndex.get(sha);
    if (!owners || owners.size === 0) {
      // Unknown hash — allow only after on-disk integrity; uniqueness unknown but not cloned in manifest
      return true;
    }
    if (owners.size === 1 && owners.has(ticket)) return true;
    if (owners.has(ticket) && owners.size > 1) {
      console.warn(
        `⚠️ Cross-ticket audio clone rejected for ${ticket}: SHA ${sha.slice(0, 12)}… also claimed by ${[...owners].filter((t) => t !== ticket).join(", ")}`
      );
      return false;
    }
    if (!owners.has(ticket)) {
      console.warn(
        `⚠️ Audio SHA ${sha.slice(0, 12)}… does not belong to ticket ${ticket} (owners: ${[...owners].join(", ")})`
      );
      return false;
    }
    return true;
  }

  hasComposableSegments() {
    const segmentsDir = this.getSegmentsDir();
    if (!fs.existsSync(segmentsDir)) return false;
    const required = [
      "phrase_ticket_number.mp3",
      "phrase_to_counter.mp3",
      "phrase_tashreef.mp3",
      "digit_0.mp3",
      "letter_A.mp3",
      "letter_E.mp3",
    ];
    return required.every((name) => {
      try {
        const p = path.join(segmentsDir, name);
        return fs.existsSync(p) && fs.statSync(p).size > 500;
      } catch (_) {
        return false;
      }
    });
  }

  fileSha256(filePath) {
    try {
      const buf = fs.readFileSync(filePath);
      return crypto.createHash("sha256").update(buf).digest("hex").toUpperCase();
    } catch (_) {
      return null;
    }
  }

  buildSegmentFingerprint(segmentList, segmentsDir) {
    const hash = crypto.createHash("sha256");
    for (const segFile of segmentList) {
      hash.update(segFile);
      hash.update("\0");
      // Prefer cached segment buffers / hashes — no repeated filesystem reads
      const cachedSha = this.getSegmentSha(segFile);
      if (cachedSha) {
        hash.update(cachedSha);
        continue;
      }
      const segPath = path.join(segmentsDir, segFile);
      hash.update(fs.readFileSync(segPath));
    }
    return hash.digest("hex").toUpperCase();
  }

  getEligibilityDetails(filename) {
    if (!this.manifestByFilename) {
      this.loadEligibilityManifest();
    }
    return this.manifestByFilename.get(filename) || {
      filename,
      eligibleForPlayback: false,
      technicalProvenance: "unknown_provenance",
      humanVoiceApproval: "unknown",
      notes: "Not present in eligibility manifest"
    };
  }

  getEligiblePairs() {
    if (!this.manifestByFilename) {
      this.loadEligibilityManifest();
    }
    const pairs = [];
    for (const [key, entry] of this.eligibleStandardMap.entries()) {
      pairs.push({
        ticketNumber: entry.ticketNumber,
        counterNumber: entry.counterNumber,
        filename: entry.filename,
        technicalProvenance: entry.technicalProvenance,
        humanVoiceApproval: entry.humanVoiceApproval,
      });
    }
    pairs.sort((a, b) => a.ticketNumber.localeCompare(b.ticketNumber) || a.counterNumber - b.counterNumber);
    return pairs;
  }

  getSegmentsDir() {
    if (this.segmentsDir && fs.existsSync(this.segmentsDir)) {
      return this.segmentsDir;
    }
    const candidates = [
      path.join(this.audioDir, "segments"),
      path.join(__dirname, "..", "audio", "ur", "segments"),
      path.join(process.cwd(), "backend", "audio", "ur", "segments"),
      path.join(process.cwd(), "audio", "ur", "segments")
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) {
        this.segmentsDir = cand;
        return cand;
      }
    }
    return path.join(this.audioDir, "segments");
  }

  // Cryptographically verify file on disk against expected SHA-256 hash from manifest
  verifyFileIntegrity(filePath, expectedSha256) {
    if (!filePath || !fs.existsSync(filePath)) {
      return false;
    }
    try {
      const stats = fs.statSync(filePath);
      if (stats.size < 1000) {
        return false;
      }
      if (!expectedSha256) {
        return false;
      }
      const buf = fs.readFileSync(filePath);
      const actualHash = crypto.createHash("sha256").update(buf).digest("hex").toUpperCase();
      if (actualHash !== String(expectedSha256).toUpperCase()) {
        console.warn(
          `⚠️ Integrity Violation: File '${path.basename(filePath)}' hash mismatch. Expected ${expectedSha256}, got ${actualHash}. Approval not inherited.`
        );
        return false;
      }
      return true;
    } catch (err) {
      console.error(`❌ Error verifying file integrity for ${filePath}:`, err.message);
      return false;
    }
  }

  /**
   * Resolve audio for an exact ticket/counter.
   * Accuracy policy (critical):
   *  1) Prefer local segment composition when atoms exist (exact prefix+digits).
   *  2) Else use complete-sentence asset only if SHA is unique to THIS ticket.
   *  3) Never silently substitute another ticket's audio (e.g. E→A).
   */
  resolveAudioFilenameWithDetails(ticketNumber, counterNumber, isRecall = false) {
    if (!ticketNumber || counterNumber === undefined || counterNumber === null) {
      return null;
    }
    if (!this.manifestByFilename) {
      this.loadEligibilityManifest();
    }

    const cleanTicket = String(ticketNumber).trim().toUpperCase();
    const cleanCounter = parseInt(counterNumber, 10);
    if (!cleanTicket || isNaN(cleanCounter)) {
      return null;
    }

    const key = `${cleanTicket}_${cleanCounter}`;
    const diagnostics = {
      ticketNumber: cleanTicket,
      counterNumber: cleanCounter,
      isRecall: Boolean(isRecall),
      strategy: null,
      rejectedClones: [],
    };

    const tryCompose = () => {
      if (!this.hasComposableSegments()) return null;
      const composed = this.composeFromLocalSegments(cleanTicket, cleanCounter, Boolean(isRecall));
      if (composed && composed.success && composed.filename) {
        diagnostics.strategy = "composed_segments";
        return {
          filename: composed.filename,
          // Exact compose for this ticket — not a cross-asset fallback
          fallbackFromRecall: false,
          technicalProvenance:
            composed.technicalProvenance || "composed_female_segments",
          humanVoiceApproval:
            composed.humanVoiceApproval || "pending_listening_approval",
          isRecall: Boolean(isRecall),
          sha256: null,
          segmentOrder: composed.segmentOrder || null,
          joinOrder: composed.joinOrder || null,
          audioSegments: composed.audioSegments || null,
          playbackMode: composed.playbackMode || "sequential_segments",
          diagnostics,
        };
      }
      diagnostics.composeFailure = composed || { success: false, reason: "compose_failed" };
      return null;
    };

    const tryEligibleEntry = (entry, opts = {}) => {
      if (!entry || !entry.eligibleForPlayback) return null;
      if (!this.isUniqueTicketAudio(entry.sha256, cleanTicket)) {
        diagnostics.rejectedClones.push({
          filename: entry.filename,
          sha256: entry.sha256,
          reason: "cross_ticket_sha_clone",
        });
        return null;
      }
      const filePath = path.join(this.audioDir, entry.filename);
      if (!this.verifyFileIntegrity(filePath, entry.sha256)) return null;
      diagnostics.strategy = opts.fallbackFromRecall
        ? "eligible_standard_recall_fallback"
        : entry.isRecall
          ? "eligible_recall"
          : "eligible_complete_sentence";
      return {
        filename: entry.filename,
        fallbackFromRecall: Boolean(opts.fallbackFromRecall),
        technicalProvenance: entry.technicalProvenance,
        humanVoiceApproval: entry.humanVoiceApproval,
        isRecall: Boolean(entry.isRecall),
        sha256: entry.sha256,
        diagnostics,
      };
    };

    // Accuracy-first: compose exact prefix/digits from new_ur segments when available
    const composedFirst = tryCompose();
    if (composedFirst) return composedFirst;

    if (isRecall) {
      const recallHit = tryEligibleEntry(this.eligibleRecallMap.get(key));
      if (recallHit) return recallHit;
      const stdFallback = tryEligibleEntry(this.eligibleStandardMap.get(key), {
        fallbackFromRecall: true,
      });
      if (stdFallback) return stdFallback;
      console.warn(
        `🔇 [UNAVAILABLE_EXACT_AUDIO] Recall ${cleanTicket}@${cleanCounter}: no unique eligible asset and compose unavailable`,
        diagnostics
      );
      return null;
    }

    const stdHit = tryEligibleEntry(this.eligibleStandardMap.get(key));
    if (stdHit) return stdHit;

    console.warn(
      `🔇 [UNAVAILABLE_EXACT_AUDIO] Call ${cleanTicket}@${cleanCounter}: no unique eligible asset and compose unavailable`,
      diagnostics
    );
    return null;
  }

  // Resolve exact audio filename for ticket & counter, returning null if no authentic eligible file exists
  resolveAudioFilename(ticketNumber, counterNumber, isRecall = false) {
    const details = this.resolveAudioFilenameWithDetails(ticketNumber, counterNumber, isRecall);
    return details ? details.filename : null;
  }

  // Check if authentic MP3 file exists and is valid (>1000 bytes)
  checkAudioExists(ticketNumber, counterNumber, isRecall = false) {
    const resolved = this.resolveAudioFilename(ticketNumber, counterNumber, isRecall);
    return Boolean(resolved);
  }

  // Get audio file URL
  getAudioUrl(ticketNumber, counterNumber, isRecall = false) {
    const filename = this.resolveAudioFilename(ticketNumber, counterNumber, isRecall) ||
                     this.getAudioFilename(ticketNumber, counterNumber, isRecall);
    const url = `/audio/ur/${filename}`;
    console.log(`🔊 Audio URL for ${ticketNumber}-${counterNumber}: ${url}`);
    return url;
  }

  getAudioFilename(ticketNumber, counterNumber, isRecall = false) {
    if (isRecall) {
      return `${ticketNumber}-counter${counterNumber}-recall.mp3`;
    }
    return `${ticketNumber}-counter${counterNumber}.mp3`;
  }

  // Compose complete Urdu announcement locally from verified pre-recorded female segments
  // Approved per user policy for operational coverage of tickets and counters beyond pre-recorded library
  /**
   * Shared Call/Recall sequence builder.
   * Recall = phrase_once_again + complete normal Call sequence.
   * Ticket letters/digits preserve leading zeros. Counter 10 uses digit_10 ("دس") when present.
   */
  buildAnnouncementSegmentPlan(ticketNumber, counterNumber, isRecall = false) {
    const cleanTicket = String(ticketNumber || "").trim().toUpperCase();
    const cleanCounter = String(counterNumber ?? "").trim();
    if (!cleanTicket || !cleanCounter) {
      return { success: false, reason: "invalid_input" };
    }

    const normalizedTicket = cleanTicket.replace(/[\s\-_]/g, "");
    const match = normalizedTicket.match(/^([A-Z]*)(\d+)$/);
    if (!match) {
      return { success: false, reason: "invalid_ticket_format", ticketNumber: cleanTicket };
    }

    const letters = match[1] ? match[1].split("") : [];
    const digits = match[2].split(""); // leading zeros preserved

    const callSegments = [];
    callSegments.push("phrase_ticket_number.mp3");
    for (const char of letters) {
      callSegments.push(`letter_${char}.mp3`);
    }
    for (const d of digits) {
      callSegments.push(`digit_${d}.mp3`);
    }
    callSegments.push("phrase_to_counter.mp3");
    for (const seg of this.resolveCounterNumberSegments(cleanCounter)) {
      callSegments.push(seg);
    }
    callSegments.push("phrase_tashreef.mp3");

    const contentSegments = Boolean(isRecall)
      ? ["phrase_once_again.mp3", ...callSegments]
      : callSegments.slice();

    const segmentsDir = this.getSegmentsDir();
    const pausePath = path.join(segmentsDir, "pause_short.mp3");
    let hasPause = false;
    try {
      hasPause = fs.existsSync(pausePath) && fs.statSync(pausePath).size > 500;
    } catch (_) {
      hasPause = false;
    }

    const segmentList = [];
    for (let i = 0; i < contentSegments.length; i++) {
      segmentList.push(contentSegments[i]);
      if (hasPause && i < contentSegments.length - 1) {
        segmentList.push("pause_short.mp3");
      }
    }

    const missing = [];
    for (const segFile of contentSegments) {
      const buf = this.getSegmentBuffer(segFile);
      if (!buf || buf.length < 500) {
        missing.push(segFile);
      }
    }

    const audioSegments = contentSegments.map((file) => {
      const sha = this.getSegmentSha(file);
      const cacheBust = sha ? sha.slice(0, 12) : String(Date.now());
      return {
        file,
        url: `/audio/ur/segments/${file}?v=${cacheBust}`,
      };
    });

    return {
      success: missing.length === 0,
      reason: missing.length ? "missing_segment" : null,
      missingAssets: missing,
      ticketNumber: cleanTicket,
      ticketPrefix: letters.join("") || null,
      counterNumber: cleanCounter,
      isRecall: Boolean(isRecall),
      callSegments,
      contentSegments,
      segmentList,
      audioSegments,
    };
  }

  /**
   * Counter destination speech atoms. Prefer digit_10.mp3 ("دس") for counter 10.
   */
  resolveCounterNumberSegments(counterNumber) {
    const raw = String(counterNumber ?? "").trim();
    if (!raw) return [];
    const asInt = parseInt(raw, 10);
    if (Number.isFinite(asInt) && asInt === 10) {
      const ten = this.getSegmentBuffer("digit_10.mp3");
      if (ten && ten.length >= 500) {
        return ["digit_10.mp3"];
      }
    }
    return raw.split("").map((d) => `digit_${d}.mp3`);
  }

  composeFromLocalSegments(ticketNumber, counterNumber, isRecall = false, options = {}) {
    if (!ticketNumber || counterNumber === undefined || counterNumber === null) {
      return { success: false, reason: "invalid_input" };
    }

    const force = Boolean(options && options.force);
    const plan = this.buildAnnouncementSegmentPlan(ticketNumber, counterNumber, isRecall);
    if (!plan.success && plan.reason === "invalid_input") {
      return { success: false, reason: "invalid_input" };
    }
    if (!plan.success && plan.reason === "invalid_ticket_format") {
      return { success: false, reason: "invalid_ticket_format" };
    }

    const cleanTicket = plan.ticketNumber;
    const cleanCounter = plan.counterNumber;
    const contentSegments = plan.contentSegments;
    const segmentList = plan.segmentList;

    const segmentsDir = this.getSegmentsDir();
    if (!fs.existsSync(segmentsDir)) {
      return { success: false, reason: "segments_dir_missing" };
    }

    // Output filename
    const filename = isRecall
      ? `${cleanTicket}-counter${cleanCounter}-recall.mp3`
      : `${cleanTicket}-counter${cleanCounter}.mp3`;
    const outputPath = path.join(this.audioDir, filename);

    // Never overwrite the frozen approved C001→counter1 reference recording
    if (
      !isRecall &&
      cleanTicket === "C001" &&
      String(cleanCounter) === "1" &&
      fs.existsSync(outputPath)
    ) {
      try {
        const stats = fs.statSync(outputPath);
        if (stats.size > 1000) {
          return {
            success: true,
            filename,
            cached: true,
            protectedReference: true,
            technicalProvenance: "approved_reference_recording",
            humanVoiceApproval: "approved",
            isRecall: false,
            audioSegments: plan.audioSegments,
            playbackMode: "sequential_segments",
          };
        }
      } catch (_) {}
    }

    // Verify segment atoms exist (prefer in-memory cache — no re-stat per call)
    for (const segFile of segmentList) {
      const buf = this.getSegmentBuffer(segFile);
      if (!buf) {
        console.warn(`⚠️ Missing audio segment: ${segFile}`);
        return { success: false, reason: "missing_segment", missingAsset: segFile };
      }
      if (buf.length < 500) {
        return { success: false, reason: "corrupt_segment", corruptAsset: segFile };
      }
    }

    let segmentFingerprint = null;
    try {
      segmentFingerprint = this.buildSegmentFingerprint(segmentList, segmentsDir);
    } catch (err) {
      return { success: false, reason: "fingerprint_error", error: err.message };
    }

    const metaPath = `${outputPath}.meta.json`;

    // Fast cache hit: valid .meta.json + fingerprint match → skip SHA re-hash of full MP3
    // and skip Buffer.concat/write. Composed files are unique by segment order.
    if (!force && fs.existsSync(outputPath) && fs.existsSync(metaPath)) {
      try {
        const stats = fs.statSync(outputPath);
        if (stats.size > 1000) {
          let metaOk = false;
          try {
            const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
            metaOk =
              meta &&
              String(meta.ticketNumber).toUpperCase() === cleanTicket &&
              String(meta.counterNumber) === cleanCounter &&
              Boolean(meta.isRecall) === Boolean(isRecall) &&
              meta.segmentFingerprint === segmentFingerprint;
          } catch (_) {
            metaOk = false;
          }
          if (metaOk) {
            return {
              success: true,
              filename: filename,
              cached: true,
              resolvePath: "meta_fingerprint_hit",
              technicalProvenance: "composed_female_segments",
              humanVoiceApproval: "pending_listening_approval",
              isRecall: Boolean(isRecall),
              segmentOrder: contentSegments.slice(),
              joinOrder: segmentList.slice(),
              audioSegments: plan.audioSegments,
              playbackMode: "sequential_segments",
              segmentFingerprint,
            };
          }
        }
      } catch (_) {}
    }

    // Fallback: existing file without valid meta — refuse cross-ticket SHA clones
    if (!force && fs.existsSync(outputPath)) {
      try {
        const stats = fs.statSync(outputPath);
        if (stats.size > 1000) {
          const existingSha = this.fileSha256(outputPath);
          if (existingSha && !this.isUniqueTicketAudio(existingSha, cleanTicket)) {
            console.warn(
              `⚠️ Discarding unsafe cached announcement ${filename}: cross-ticket SHA clone`
            );
          }
        }
      } catch (_) {}
    }

    // Concatenate MP3 bitstreams in arrival order for the exact ticket snapshot.
    try {
      const buffers = segmentList.map((segFile) => this.getSegmentBuffer(segFile));
      const concatenated = Buffer.concat(buffers);
      fs.writeFileSync(outputPath, concatenated);
      try {
        fs.writeFileSync(
          metaPath,
          JSON.stringify(
            {
              ticketNumber: cleanTicket,
              counterNumber: cleanCounter,
              isRecall: Boolean(isRecall),
              segmentOrder: contentSegments.slice(),
              joinOrder: segmentList.slice(),
              segmentFingerprint,
              composedAt: new Date().toISOString(),
              sourcePack: "backend/audio/ur/segments",
            },
            null,
            2
          ),
          "utf8"
        );
      } catch (_) {}
      return {
        success: true,
        filename: filename,
        cached: false,
        size: concatenated.length,
        segmentOrder: contentSegments.slice(),
        joinOrder: segmentList.slice(),
        audioSegments: plan.audioSegments,
        playbackMode: "sequential_segments",
        segmentFingerprint,
        technicalProvenance: "composed_female_segments",
        humanVoiceApproval: "pending_listening_approval",
        isRecall: Boolean(isRecall),
      };
    } catch (err) {
      console.error(`❌ Error writing composed audio file ${filename}:`, err.message);
      return { success: false, reason: "write_error", error: err.message };
    }
  }

  // List all available audio files with metadata and manifest eligibility
  listAudioFiles() {
    try {
      if (!fs.existsSync(this.audioDir)) {
        console.log("❌ Audio directory not found:", this.audioDir);
        return [];
      }

      if (!this.manifestByFilename) {
        this.loadEligibilityManifest();
      }

      const files = fs
        .readdirSync(this.audioDir)
        .filter((file) => file.endsWith(".mp3") || file.endsWith(".wav"))
        .map((file) => {
          const filePath = path.join(this.audioDir, file);
          const stats = fs.statSync(filePath);
          const meta = this.getEligibilityDetails(file);
          return {
            filename: file,
            path: filePath,
            url: `/audio/ur/${file}`,
            size: stats.size,
            created: stats.birthtime,
            modified: stats.mtime,
            isValid: stats.size > 1000,
            technicalProvenance: meta.technicalProvenance,
            humanVoiceApproval: meta.humanVoiceApproval,
            eligibleForPlayback: Boolean(meta.eligibleForPlayback),
          };
        });

      console.log(`🔊 Found ${files.length} audio files in audio directory`);
      return files;
    } catch (error) {
      console.error("❌ Error listing audio files:", error);
      return [];
    }
  }

  // Get audio file statistics
  getAudioStats() {
    const files = this.listAudioFiles();
    const totalSize = files.reduce((sum, file) => sum + file.size, 0);
    const validFiles = files.filter((file) => file.isValid);
    const eligibleFiles = files.filter((file) => file.eligibleForPlayback);

    return {
      totalFiles: files.length,
      validFiles: validFiles.length,
      eligibleFiles: eligibleFiles.length,
      ineligibleFiles: files.length - eligibleFiles.length,
      totalSize: totalSize,
      totalSizeMB: (totalSize / (1024 * 1024)).toFixed(2),
      files: files,
    };
  }

  // Scan and verify all audio files
  scanAudioFiles() {
    console.log("🔊 Scanning audio directory for MP3 files...");
    const files = this.listAudioFiles();

    files.forEach((file) => {
      console.log(
        `📄 ${file.filename} - ${file.size} bytes - ${
          file.isValid ? "✅ VALID" : "❌ INVALID"
        }`
      );
    });

    return files;
  }

  // Method 1: Using Google Translate TTS (Free) - WITH TIMEOUT
  async generateWithGoogleTTS(text, filename) {
    return new Promise(async (resolve) => {
      const GOOGLE_TTS_TIMEOUT = 5000; // 5 second timeout
      let timeoutId = null;
      let resolved = false;

      const cleanup = () => {
        if (timeoutId) clearTimeout(timeoutId);
        resolved = true;
      };

      timeoutId = setTimeout(() => {
        if (!resolved) {
          console.error(
            `⏱️ Google TTS timeout (${GOOGLE_TTS_TIMEOUT}ms) for: ${filename}`
          );
          cleanup();
          resolve(null);
        }
      }, GOOGLE_TTS_TIMEOUT);

      try {
        const cleanText = text.replace(/[^\w\s\u0600-\u06FF]/gi, " ");
        const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(
          cleanText
        )}&tl=ur&client=tw-ob`;

        console.log(
          `🔊 FAST: Attempting Google TTS: ${filename} (timeout: ${GOOGLE_TTS_TIMEOUT}ms)`
        );

        const response = await this.httpClient.getStream(url);
        const filePath = path.join(this.audioDir, filename);
        const writer = fs.createWriteStream(filePath);

        response.pipe(writer);

        writer.on("finish", () => {
          if (!resolved) {
            cleanup();
            console.log(`✅ FAST: Google TTS Generated: ${filename}`);
            resolve(filePath);
          }
        });

        writer.on("error", (error) => {
          if (!resolved) {
            cleanup();
            console.error(
              `❌ Google TTS Write Error: ${filename}`,
              error.message
            );
            resolve(null);
          }
        });

        response.on("error", (error) => {
          if (!resolved) {
            cleanup();
            console.error(
              `❌ Google TTS Stream Error: ${filename}`,
              error.message
            );
            resolve(null);
          }
        });
      } catch (error) {
        if (!resolved) {
          cleanup();
          console.error(`❌ Google TTS Failed: ${filename}`, error.message);
          resolve(null);
        }
      }
    });
  }

  // Method 2: Using system TTS (Windows) with parameterized child-process execution
  async generateWithSystemTTS(text, filename) {
    return new Promise((resolve) => {
      if (process.platform !== 'win32') {
        return resolve(null);
      }

      const safeFilename = path.basename(String(filename || '').replace(/[\0\r\n]/g, ''));
      if (!safeFilename || safeFilename === '.' || safeFilename === '..') {
        console.error('❌ System TTS rejected invalid filename');
        return resolve(null);
      }

      const filePath = path.join(this.audioDir, safeFilename);

      // Static PowerShell script that accepts parameters via stdin JSON
      const powershellScript = `
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.speech
$raw = [Console]::In.ReadToEnd() | ConvertFrom-Json
$speak = New-Object System.Speech.Synthesis.SpeechSynthesizer
$speak.SetOutputToWaveFile($raw.filePath)
$speak.Speak($raw.text)
$speak.Dispose()
`.trim();

      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      const pwshCandidate = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const exe = fs.existsSync(pwshCandidate) ? pwshCandidate : 'powershell.exe';

      console.log(`🔊 FAST: Attempting System TTS: ${safeFilename}`);

      const child = execFile(
        exe,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', powershellScript],
        {
          timeout: 10000,
          windowsHide: true,
          maxBuffer: 1024 * 1024,
          encoding: 'utf8'
        },
        (error, stdout, stderr) => {
          if (error) {
            console.error(`❌ System TTS failed for ${safeFilename}:`, error.message);
            if (stderr) console.log(`🔧 PowerShell Error Details:`, stderr);
            resolve(null);
          } else {
            setTimeout(() => {
              if (fs.existsSync(filePath)) {
                const stats = fs.statSync(filePath);
                if (stats.size > 1000) {
                  console.log(`✅ FAST: System TTS Generated: ${safeFilename} (${stats.size} bytes)`);
                  resolve(filePath);
                } else {
                  console.log(`❌ System TTS file too small: ${safeFilename} (${stats.size} bytes)`);
                  resolve(null);
                }
              } else {
                console.log(`❌ System TTS file not created: ${safeFilename}`);
                resolve(null);
              }
            }, 500);
          }
        }
      );

      // Transmit input as UTF-8 encoded JSON over stdin, preventing command interpolation
      try {
        child.stdin.setEncoding('utf8');
        child.stdin.write(JSON.stringify({ filePath, text: String(text || '') }));
        child.stdin.end();
      } catch (pipeErr) {
        console.error(`❌ Failed to write to TTS process stdin:`, pipeErr.message);
        resolve(null);
      }
    });
  }

  // Method 3: Create audio using VBS script with parameterized arguments
  async generateProperMP3(text, filename) {
    return new Promise((resolve) => {
      try {
        if (process.platform !== 'win32') {
          return resolve(null);
        }

        const safeFilename = path.basename(String(filename || '').replace(/[\0\r\n]/g, ''));
        if (!safeFilename || safeFilename === '.' || safeFilename === '..') {
          console.error('❌ VBS TTS rejected invalid filename');
          return resolve(null);
        }

        const filePath = path.join(this.audioDir, safeFilename);

        // Static VBScript that reads arguments safely via WScript.Arguments without script interpolation
        const vbsScript = `
Option Explicit
Dim speech, stream, filePath, speakText
If WScript.Arguments.Count < 2 Then
  WScript.Quit 1
End If
filePath = WScript.Arguments(0)
speakText = WScript.Arguments(1)
Set speech = CreateObject("SAPI.SpVoice")
Set stream = CreateObject("SAPI.SpFileStream")
stream.Open filePath, 3, True
speech.AudioOutputStream = stream
speech.Speak speakText
stream.Close
Set stream = Nothing
Set speech = Nothing
`.trim();

        // Unique temporary script file prevents concurrent collision
        const uniqueSuffix = `${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
        const vbsFile = path.join(os.tmpdir(), `qms_speak_${uniqueSuffix}.vbs`);
        fs.writeFileSync(vbsFile, vbsScript, 'utf8');

        const sysRoot = process.env.SystemRoot || 'C:\\Windows';
        const cscriptCandidate = path.join(sysRoot, 'System32', 'cscript.exe');
        const exe = fs.existsSync(cscriptCandidate) ? cscriptCandidate : 'cscript.exe';

        execFile(
          exe,
          ['//Nologo', vbsFile, filePath, String(text || '')],
          {
            timeout: 10000,
            windowsHide: true,
            maxBuffer: 1024 * 1024
          },
          (error) => {
            try {
              if (fs.existsSync(vbsFile)) fs.unlinkSync(vbsFile);
            } catch (_) {}

            if (error) {
              console.error(`❌ VBS TTS failed for ${safeFilename}:`, error.message);
              resolve(null);
            } else {
              setTimeout(() => {
                if (fs.existsSync(filePath)) {
                  const stats = fs.statSync(filePath);
                  if (stats.size > 1000) {
                    console.log(`✅ FAST: VBS TTS Generated: ${safeFilename} (${stats.size} bytes)`);
                    resolve(filePath);
                  } else {
                    console.log(`❌ VBS TTS file too small: ${safeFilename} (${stats.size} bytes)`);
                    resolve(null);
                  }
                } else {
                  console.log(`❌ VBS TTS file not created: ${safeFilename}`);
                  resolve(null);
                }
              }, 500);
            }
          }
        );
      } catch (error) {
        console.error(`❌ VBS TTS setup failed: ${filename}`, error.message);
        resolve(null);
      }
    });
  }

  // Generate announcement audio: Under female-only policy, uncached combinations
  // cannot be synthesized offline without an authorized female voice model.
  // Segmented speech, male voices, and unapproved engines are excluded.
  async generateAnnouncementAudio(
    ticketNumber,
    counterNumber,
    isRecall = false
  ) {
    const existingFile = this.resolveAudioFilename(ticketNumber, counterNumber, isRecall);
    if (existingFile) {
      return existingFile;
    }

    console.log(
      `🔇 [AUDIO_LIMITATION] Uncached combination ${ticketNumber} at counter ${counterNumber}: ` +
      `No permitted matching generation method has been established for this project. ` +
      `Artificial segmented speech, male voices, and unapproved engines are excluded.`
    );
    return null;
  }

  // Internal generation method (without timeout wrapper)
  async _generateAnnouncementAudioInternal(urduMessage, filename) {
    // Try System TTS first (most reliable)
    let audioPath = await this.generateWithSystemTTS(urduMessage, filename);

    // If System TTS fails, try VBS method
    if (!audioPath) {
      console.log("🔄 System TTS failed, trying VBS TTS...");
      audioPath = await this.generateProperMP3(urduMessage, filename);
    }

    // If VBS TTS fails, try Google TTS
    if (!audioPath) {
      console.log("🔄 VBS TTS failed, trying Google TTS...");
      audioPath = await this.generateWithGoogleTTS(urduMessage, filename);
    }

    return audioPath;
  }

  getUrduAnnouncementMessage(ticketNumber, counterNumber, isRecall = false) {
    const { getUrduAnnouncementMessage } = require("../utils/voiceLanguage");
    return getUrduAnnouncementMessage(ticketNumber, counterNumber, isRecall);
  }
}

module.exports = {
  UrduAudioGenerator,
  SimpleHttpClient,
};
