/**
 * Measure Call/Recall → Socket.IO emit → (simulated) display receipt latency
 * and audio asset resolve times. No patient PII. Does not rebuild installer.
 *
 * Usage: node scripts/measure-audio-announcement-latency.js
 */
'use strict';

const path = require('path');
const fs = require('fs');
const { performance } = require('perf_hooks');

const ROOT = path.join(__dirname, '..');
const BACKEND = path.join(ROOT, 'backend');

const { UrduAudioGenerator } = require(path.join(BACKEND, 'services', 'urduAudioGenerator'));
const {
  CentralizedVoiceAnnouncementSystem,
} = require(path.join(BACKEND, 'services', 'voiceAnnouncementSystem'));

function pct(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarize(label, samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    label,
    n: sorted.length,
    min: sorted[0],
    p50: pct(sorted, 50),
    p95: pct(sorted, 95),
    max: sorted[sorted.length - 1],
    mean: Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
  };
}

async function main() {
  const audioDir = path.join(BACKEND, 'audio', 'ur');
  const gen = new UrduAudioGenerator(audioDir);

  const tickets = [
    { ticket: 'A001', counter: 1, recall: false },
    { ticket: 'A002', counter: 1, recall: false },
    { ticket: 'E001', counter: 1, recall: false },
    { ticket: 'E002', counter: 1, recall: false },
    { ticket: 'A001', counter: 1, recall: true },
    { ticket: 'E001', counter: 1, recall: true },
  ];

  // --- Resolve / compose timings (cold then warm) ---
  const coldResolve = [];
  const warmResolve = [];
  const accuracy = [];

  for (const t of tickets) {
    const t0 = performance.now();
    const d1 = gen.resolveAudioFilenameWithDetails(t.ticket, t.counter, t.recall);
    coldResolve.push(performance.now() - t0);
    accuracy.push({
      ticket: t.ticket,
      recall: t.recall,
      filename: d1 && d1.filename,
      prefixOk: d1 && String(d1.filename).toUpperCase().startsWith(t.ticket.toUpperCase()),
      strategy: d1 && d1.diagnostics && d1.diagnostics.strategy,
    });
  }
  for (let i = 0; i < 20; i++) {
    const t = tickets[i % tickets.length];
    const t0 = performance.now();
    gen.resolveAudioFilenameWithDetails(t.ticket, t.counter, t.recall);
    warmResolve.push(performance.now() - t0);
  }

  // --- Emit-ahead vs wait-for-ack successive call lag ---
  const emitsAhead = [];
  const fakeIoAhead = {
    emit: (evt, payload) => {
      if (evt === 'urdu-voice-announcement') {
        emitsAhead.push({ at: performance.now(), payload });
      }
    },
  };
  const systemAhead = new CentralizedVoiceAnnouncementSystem({
    audioGenerator: gen,
    io: fakeIoAhead,
    interAnnouncementDelay: 80,
    emitAheadWithoutPlaybackWait: true,
    voiceDelay: 5500,
  });

  const enqueueStart = performance.now();
  for (const t of tickets) {
    await systemAhead.playUrduAnnouncement(t.ticket, t.counter, t.recall, {
      departmentId: null,
      counterId: 'c1',
      language: 'ur',
    });
  }
  await systemAhead.waitUntilVoiceIdle(5000);
  const emitAheadTotal = performance.now() - enqueueStart;
  const emitGaps = [];
  for (let i = 1; i < emitsAhead.length; i++) {
    emitGaps.push(emitsAhead[i].at - emitsAhead[i - 1].at);
  }
  const firstEmitLag =
    emitsAhead.length && emitsAhead[0].payload
      ? emitsAhead[0].at - enqueueStart
      : null;

  // Legacy-style wait (for before/after comparison)
  const emitsWait = [];
  const fakeIoWait = {
    emit: (evt, payload) => {
      if (evt === 'urdu-voice-announcement') {
        emitsWait.push({ at: performance.now(), payload });
      }
    },
  };
  const systemWait = new CentralizedVoiceAnnouncementSystem({
    audioGenerator: gen,
    io: fakeIoWait,
    interAnnouncementDelay: 400,
    emitAheadWithoutPlaybackWait: false,
    voiceDelay: 5500,
    completionWaitTimeoutMs: 5500,
  });
  // Simulate display never acking → timeout path (worst-case successive lag)
  const waitStart = performance.now();
  for (const t of tickets.slice(0, 3)) {
    await systemWait.playUrduAnnouncement(t.ticket, t.counter, t.recall, {
      departmentId: null,
      counterId: 'c1',
      language: 'ur',
    });
  }
  await systemWait.waitUntilVoiceIdle(30000);
  const waitTotal = performance.now() - waitStart;

  // Payload accuracy on emits
  const payloadAccuracy = emitsAhead.map((e) => ({
    ticketNumber: e.payload.ticketNumber,
    ticketPrefix: e.payload.ticketPrefix,
    audioUrl: e.payload.audioUrl,
    eventType: e.payload.eventType,
    hasLatency: Boolean(e.payload.latency),
    prefixMatchesTicket:
      e.payload.ticketPrefix &&
      String(e.payload.ticketNumber).startsWith(e.payload.ticketPrefix),
    urlMatchesTicket: String(e.payload.audioUrl || '')
      .toUpperCase()
      .includes(String(e.payload.ticketNumber).toUpperCase()),
  }));

  const report = {
    measuredAt: new Date().toISOString(),
    environment: {
      platform: process.platform,
      node: process.version,
      audioDir,
      emitAheadWithoutPlaybackWait: true,
      interAnnouncementDelayMs: 80,
    },
    resolveColdMs: summarize('resolve_cold', coldResolve.map((x) => Math.round(x))),
    resolveWarmMs: summarize('resolve_warm', warmResolve.map((x) => Math.round(x))),
    emitAhead: {
      ticketsEmitted: emitsAhead.length,
      totalDrainMs: Math.round(emitAheadTotal),
      firstEmitLagMs: firstEmitLag != null ? Math.round(firstEmitLag) : null,
      interEmitGapsMs: summarize(
        'inter_emit_gap',
        emitGaps.map((x) => Math.round(x))
      ),
      note: 'Server advances FIFO after emit (~80ms gap). Display owns playback serialization.',
    },
    legacyWaitNoAck: {
      ticketsEmitted: emitsWait.length,
      totalDrainMs: Math.round(waitTotal),
      note: 'emitAhead=false + no client ack → each item waits completionWaitTimeout (~5.5s). Root cause of successive-call delay.',
    },
    accuracy: {
      resolve: accuracy,
      payloads: payloadAccuracy,
      allPrefixesCorrect: payloadAccuracy.every((p) => p.prefixMatchesTicket && p.urlMatchesTicket),
    },
    targets: {
      idleDisplayEventToAudioStartP95Ms: 500,
      measuredHere: 'Server emit lag + resolve; browser audio-start requires display runtime (see performance report).',
    },
  };

  const outPath = path.join(ROOT, 'PESHAWAR_AUDIO_ANNOUNCEMENT_LATENCY_MEASUREMENT.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report, null, 2));
  console.log(`\nWrote ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
