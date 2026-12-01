/**
 * ultraFastQueueSystem.js
 * Extracted UltraFastQueueSystem service module.
 * 
 * Manages in-memory counter call queues, deduplication of first calls,
 * recall bypass, per-counter processing locks, and real-time counter updates.
 * 
 * NOTE ON CONCURRENCY BOUNDARY:
 * The locks (processingLocks, globalProcessingLock) and maps (callQueue, callHistory)
 * reside entirely in Node.js process heap memory. They protect against concurrency
 * ONLY within a single server process instance. Multi-process/clustered deployments
 * must rely on database-level concurrency protection.
 */

class UltraFastQueueSystem {
  constructor(options = {}) {
    this.dal = options.dal || null;
    this.io = options.io || null;
    this.voiceSystem = options.voiceSystem || options.centralizedVoiceSystem || null;
    this.callQueue = new Map();
    this.processingLocks = new Map();
    this.globalProcessingLock = false;
    this.callHistory = new Map();
    this.processingDelay =
      options.processingDelay !== undefined ? options.processingDelay : 1000;
    this.maxQueueSize =
      options.maxQueueSize !== undefined ? options.maxQueueSize : 100;
    this.autoReloadDelay =
      options.autoReloadDelay !== undefined ? options.autoReloadDelay : 2000;
  }

  async addToCounterQueue(counterId, callData) {
    try {
      if (!this.callQueue.has(counterId)) {
        this.callQueue.set(counterId, []);
      }

      const queue = this.callQueue.get(counterId);
      const ticketId = (callData.ticket?.id || callData.ticket?._id || '').toString();
      const isRecall = callData.isRecall || false;
      const opId = callData.operationId || 
                   callData.operation_id || 
                   callData.announcementId || 
                   callData.callId || 
                   callData.requestId;

      // ✅ DEDUPLICATION BOUNDARY: Operation/Announcement Identity & Fallback Ticket Window
      // Preserves announcement-identity deduplication:
      // - Same operation/announcement ID retransmitted: suppress duplicate.
      // - Different IDs for legitimate calls (including same ticket called after hold/resume): allow.
      // - Intentional recall: bypasses first-call deduplication.
      // - Fallback: unkeyed legacy first-calls debounced by ticketId.
      if (!isRecall) {
        if (opId) {
          const opKey = `op_${opId}`;
          const recentlyCalledOp = this.callHistory.get(opKey);
          if (recentlyCalledOp && Date.now() - recentlyCalledOp < 120000) {
            console.log(
              `⚠️ Duplicate call operation ${opId} for Ticket ${callData.ticket?.ticketNumber} retransmitted, skipping duplicate`
            );
            return { _id: "duplicate", ticket: callData.ticket, isRecall: false, reason: "duplicate_operation" };
          }
        } else {
          const recentlyCalled = this.callHistory.get(ticketId);
          if (recentlyCalled && Date.now() - recentlyCalled < 120000) {
            console.log(
              `⚠️ Ticket ${callData.ticket?.ticketNumber} was recently called as FIRST CALL (unkeyed), skipping duplicate`
            );
            return { _id: "duplicate", ticket: callData.ticket, isRecall: false };
          }
        }
      }

      if (queue.length >= this.maxQueueSize) {
        console.log(
          `⚠️ Queue for counter ${counterId} is full, clearing old entries`
        );
        this.clearCounterQueue(counterId);
      }

      const callTicketId = callData.ticket?.id || callData.ticket?._id;
      const existingRequest = queue.find((req) => {
        const reqTicketId = req.ticket?.id || req.ticket?._id;
        const reqOpId = req.operationId || req.operation_id || req.announcementId || req.callId || req.requestId;
        if (opId && reqOpId) {
          return reqOpId === opId;
        }
        return reqTicketId === callTicketId && req.isRecall === callData.isRecall;
      });

      if (existingRequest) {
        return { _id: "duplicate", ...existingRequest };
      }

      const request = {
        id: Date.now() + Math.random(),
        ...callData,
        status: "queued",
        timestamp: new Date(),
        counterId: counterId,
      };

      queue.push(request);
      console.log(
        `📥 ULTRA-FAST: Added to counter ${counterId} queue: ${
          callData.ticket?.ticketNumber
        } (${isRecall ? "RECALL" : "CALL"}) - Queue: ${queue.length})`
      );

      this.processCounterQueue(counterId);

      return request;
    } catch (error) {
      console.error("❌ Error adding to queue:", error);
      throw error;
    }
  }

  async processCounterQueue(counterId) {
    if (this.processingLocks.get(counterId) || this.globalProcessingLock) {
      return;
    }

    this.processingLocks.set(counterId, true);

    try {
      const queue = this.callQueue.get(counterId) || [];

      while (queue.length > 0 && !this.globalProcessingLock) {
        const request = queue[0];

        const isValid = await this.validateRequest(request);
        if (!isValid) {
          console.log(
            `⚠️ Invalid request, removing: ${request.ticket?.ticketNumber}`
          );
          queue.shift();
          continue;
        }

        console.log(
          `🔊 ULTRA-FAST PROCESSING: ${
            request.ticket?.ticketNumber
          } for Counter ${counterId} (${request.isRecall ? "RECALL" : "CALL"})`
        );

        await this.processSingleRequest(request);

        queue.shift();

        if (queue.length > 0) {
          console.log("⏳ Waiting 1 second before next call...");
          await new Promise((resolve) =>
            setTimeout(resolve, this.processingDelay)
          );
        }
      }
    } catch (error) {
      console.error(`❌ Error processing counter ${counterId} queue:`, error);
    } finally {
      this.processingLocks.set(counterId, false);
    }
  }

  async validateRequest(request) {
    try {
      const ticketId = request.ticket?.id || request.ticket?._id;
      const counterId = request.counter?.id || request.counter?._id;
      if (!ticketId || !counterId) return false;

      if (!this.dal) return true;

      const ticket = await this.dal.getTicketById(ticketId);
      const counter = await this.dal.getCounterById(counterId);

      if (!ticket || !counter) return false;

      if (request.isRecall) {
        return (
          counter.status !== "offline" &&
          (counter.currentTicket || counter.currentTicketId)
        );
      } else {
        return (
          ticket.status === "waiting" &&
          (counter.status === "active" || counter.status === "available")
        );
      }
    } catch (error) {
      console.error("❌ Error validating request:", error);
      return false;
    }
  }

  async processSingleRequest(request) {
    try {
      const { ticket, counter, isRecall } = request;
      const ticketId = (ticket?.id || ticket?._id || '').toString();
      const opId = request.operationId || 
                   request.operation_id || 
                   request.announcementId || 
                   request.callId || 
                   request.requestId;

      if (!isRecall) {
        if (opId) {
          this.callHistory.set(`op_${opId}`, Date.now());
        }
        if (ticketId) {
          this.callHistory.set(ticketId, Date.now());
        }

        const now = Date.now();
        for (let [id, timestamp] of this.callHistory.entries()) {
          if (now - timestamp > 300000) {
            this.callHistory.delete(id);
          }
        }
      }

      // ✅ USE CENTRALIZED VOICE SYSTEM FOR MP3 ANNOUNCEMENTS
      const voiceMetadata = {
        departmentId: ticket?.department_id || ticket?.departmentId || counter?.department_id || counter?.departmentId || null,
        departmentName: ticket?.department?.name || counter?.department?.name || null,
        counterId: counter?.id || counter?._id || null,
        language: request.language || null,
        announcementId: request.announcementId || opId || null
      };

      const voicePromise =
        this.voiceSystem &&
        typeof this.voiceSystem.playUrduAnnouncement === "function"
          ? this.voiceSystem.playUrduAnnouncement(
              ticket.ticketNumber,
              counter.counterNumber,
              isRecall,
              voiceMetadata
            )
          : Promise.resolve(true);

      const dbPromise = !isRecall
        ? this.updateDatabaseForCall(ticket, counter)
        : this.updateDatabaseForRecall(counter);

      try {
        await Promise.allSettled([voicePromise, dbPromise]);
      } catch (error) {
        console.log("⚠️ One of the promises failed but continuing:", error);
      }

      if (this.io) {
        this.io.emit("call-request-completed", {
          ticketNumber: ticket.ticketNumber,
          counterNumber: counter.counterNumber,
          isRecall: isRecall,
          timestamp: new Date().toISOString(),
        });
      }

      // ✅ CRITICAL FIX: IMMEDIATE COUNTER RELOAD
      await this.triggerImmediateCounterReload(
        counter.id || counter._id,
        ticket.id || ticket._id
      );

      console.log(
        `✅ ULTRA-FAST QUEUE PROCESSING COMPLETED: ${ticket.ticketNumber} (${
          isRecall ? "RECALL" : "CALL"
        })`
      );
    } catch (error) {
      console.error(`❌ Error processing request:`, error);
      throw error;
    }
  }

  // ✅ CRITICAL FIX: IMMEDIATE COUNTER RELOAD FUNCTION
  async triggerImmediateCounterReload(counterId, ticketId) {
    try {
      console.log(
        `🔄 IMMEDIATE RELOAD: Triggering for counter ${counterId} with ticket ${ticketId}`
      );

      if (!this.dal) return;

      // Get fresh data from local PostgreSQL database
      const updatedCounter = await this.dal.getCounterById(counterId);
      const updatedTicket = ticketId ? await this.dal.getTicketById(ticketId) : null;

      if (this.io) {
        // Emit immediate update to specific counter
        this.io.to(`counter-${counterId}`).emit("counter-immediate-update", {
          counter: updatedCounter,
          activeTicket: updatedTicket,
          timestamp: new Date().toISOString(),
        });

        // Also emit global update
        this.io.emit("counter-status-updated", {
          counter: updatedCounter,
          activeTicket: updatedTicket,
        });
      }

      console.log(`✅ IMMEDIATE RELOAD: Sent to counter ${counterId}`);
    } catch (error) {
      console.error("❌ Error in immediate counter reload:", error);
    }
  }

  async updateDatabaseForCall(ticket, counter) {
    if (!this.dal) return;
    try {
      const ticketId = ticket.id || ticket._id;
      const counterId = counter.id || counter._id;
      const now = new Date().toISOString();

      await this.dal.updateTicket(ticketId, {
        status: "called",
        assignedCounterId: counterId,
        calledAt: now,
      });

      await this.dal.updateCounter(counterId, {
        currentTicketId: ticketId,
        status: "busy",
        lastActivity: now,
      });

      const updatedTicket = await this.dal.getTicketById(ticketId);
      const updatedCounter = await this.dal.getCounterById(counterId);

      console.log(
        `✅ ULTRA-FAST: Updated ticket ${ticket.ticketNumber} and counter ${counter.counterNumber}`
      );

      if (this.io) {
        // ✅ CRITICAL FIX: IMMEDIATE REAL-TIME UPDATES
        this.io.emit("ticket-status-updated", {
          ticket: updatedTicket,
          counter: updatedCounter,
          isFirstCall: true,
          immediate: true,
        });

        this.io.to(`counter-${counterId}`).emit("counter-status-updated", {
          counter: updatedCounter,
          activeTicket: updatedTicket,
          immediate: true,
        });

        // ✅ BROADCAST TO ALL WAITING SCREENS
        this.io.emit("active-ticket-updated", {
          ticket: updatedTicket,
          counter: updatedCounter,
          action: "called",
        });
      }

      await this.dal.createActivity({
        action: "TICKET_CALLED",
        ticketId: ticketId,
        counterId: counterId,
        details: `Ticket ${ticket.ticketNumber} called to Counter ${counter.counterNumber} via ultra-fast queue system`,
      });
    } catch (error) {
      console.error("❌ Error updating database for call:", error);
      throw error;
    }
  }

  async updateDatabaseForRecall(counter, options = {}) {
    if (!this.dal) return null;
    try {
      const counterId = counter.id || counter._id || counter.counterId;
      if (!counterId) {
        throw new Error("Counter id required for recall");
      }
      // Authoritative recall — same as HTTP path (fn_recall_ticket)
      const requestId =
        options.requestId ||
        `ultra-recall-${counterId}-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;
      const result = await this.dal.recallTicket(
        counterId,
        options.actorName || "ultra-fast",
        requestId,
        options.cooldownDurationMs != null ? options.cooldownDurationMs : 2000
      );
      if (!result || !result.ticket) {
        console.warn(`⚠️ ULTRA-FAST: No recallable ticket on counter ${counterId}`);
        return null;
      }

      const ticket = result.ticket;
      const updatedCounter = result.counter;
      const ticketNumber = String(ticket.ticketNumber || ticket.ticket_number || "").toUpperCase();
      console.log(
        `✅ ULTRA-FAST: Authoritative recall ${ticketNumber} @ counter ${updatedCounter?.counterNumber}`
      );

      if (this.io) {
        const callCount = ticket.call_count || ticket.callCount || 1;
        const attentionEventId = `${ticket.id}-recall-${callCount}-${Date.now()}`;
        this.io.emit("ticket-recalled", {
          eventId: attentionEventId,
          announcementId: attentionEventId,
          attentionEventId,
          eventType: "RECALL",
          isRecall: true,
          ticketId: ticket.id || ticket._id,
          ticketNumber,
          counterId,
          counter: updatedCounter,
          ticket: { ...ticket, ticketNumber, isRecall: true },
          immediate: true,
          requestId,
        });
        this.io.emit("token-recalled", {
          eventId: attentionEventId,
          announcementId: attentionEventId,
          isRecall: true,
          ticket: { ...ticket, ticketNumber, isRecall: true },
          counter: updatedCounter,
        });
      }
      return result;
    } catch (error) {
      console.error("❌ Error updating database for recall:", error);
      throw error;
    }
  }

  getQueueStatus(counterId = null) {
    try {
      if (counterId) {
        const queue = this.callQueue.get(counterId) || [];
        return {
          counterId,
          queueLength: queue.length,
          processing: this.processingLocks.get(counterId) || false,
          queue: queue.map((req) => ({
            ticketNumber: req.ticket?.ticketNumber,
            isRecall: req.isRecall,
            status: req.status,
            timestamp: req.timestamp,
          })),
        };
      } else {
        const allQueues = {};
        this.callQueue.forEach((queue, cid) => {
          allQueues[cid] = {
            queueLength: queue.length,
            processing: this.processingLocks.get(cid) || false,
          };
        });
        return {
          queues: allQueues,
          callHistorySize: this.callHistory.size,
          globalLock: this.globalProcessingLock,
          totalQueues: this.callQueue.size,
          totalPending: Array.from(this.callQueue.values()).reduce(
            (sum, queue) => sum + queue.length,
            0
          ),
        };
      }
    } catch (error) {
      console.error("❌ Error getting queue status:", error);
      return { error: error.message };
    }
  }

  clearCounterQueue(counterId) {
    try {
      const queue = this.callQueue.get(counterId) || [];
      const cleared = queue.length;
      this.callQueue.set(counterId, []);
      console.log(
        `🧹 Cleared ${cleared} requests from counter ${counterId} queue`
      );
      return cleared;
    } catch (error) {
      console.error("❌ Error clearing counter queue:", error);
      return 0;
    }
  }

  clearCallHistory() {
    try {
      const previousSize = this.callHistory.size;
      this.callHistory.clear();
      console.log(`🧹 Cleared call history (${previousSize} entries)`);
      return previousSize;
    } catch (error) {
      console.error("❌ Error clearing call history:", error);
      return 0;
    }
  }

  getSystemStats() {
    const allQueues = this.getQueueStatus();
    const totalPending = allQueues.totalPending || 0;
    const activeCounters = Object.keys(allQueues.queues || {}).length;

    return {
      system: "ultra_fast_queue_system",
      totalCounters: this.callQueue.size,
      activeCounters,
      totalPending,
      callHistorySize: this.callHistory.size,
      processingLocks: Array.from(this.processingLocks.entries()).filter(
        ([_, processing]) => processing
      ).length,
      globalLock: this.globalProcessingLock,
      processingDelay: this.processingDelay,
      maxQueueSize: this.maxQueueSize,
      autoReloadDelay: this.autoReloadDelay,
      features: [
        "ultra_fast_processing",
        "per_counter_queues",
        "first_call_once",
        "recall_multiple_times",
        "parallel_processing",
        "auto_validation",
        "memory_protection",
        "auto_reload_integration",
        "immediate_counter_updates",
      ],
    };
  }

  emergencyStop() {
    this.globalProcessingLock = true;
    console.log("🛑 EMERGENCY STOP: All queue processing paused");
  }

  resumeProcessing() {
    this.globalProcessingLock = false;
    console.log("🟢 RESUMED: Queue processing resumed");

    this.callQueue.forEach((queue, counterId) => {
      if (queue.length > 0) {
        this.processCounterQueue(counterId);
      }
    });
  }

  cleanupOldQueues() {
    const now = new Date();
    let totalCleaned = 0;

    this.callQueue.forEach((queue, counterId) => {
      const originalLength = queue.length;
      this.callQueue.set(
        counterId,
        queue.filter((req) => now - req.timestamp < 300000)
      );
      totalCleaned += originalLength - this.callQueue.get(counterId).length;
    });

    if (totalCleaned > 0) {
      console.log(
        `🧹 Auto-cleaned ${totalCleaned} old requests from all queues`
      );
    }

    return totalCleaned;
  }
}

module.exports = {
  UltraFastQueueSystem,
};
