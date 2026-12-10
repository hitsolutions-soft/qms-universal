'use strict';

/**
 * Security regression tests for CodeQL Alerts #283 and #284:
 * GET /api/voice/status/:ticket/:counter & CentralizedVoiceAnnouncementSystem.getAudioStatus()
 *
 * Verifies:
 *  - Actual exported production route handler (`createVoiceStatusHandler`) wired into `backend/server.js`.
 *  - Legitimate QMS ticket and counter formats continue to work (existing & missing files).
 *  - Path traversal (../, ..\, encoded %2f/%5c, double-encoded %252e%252e%252f) is rejected.
 *  - Malformed, control-char, null-byte, oversized, and invalid counter values are rejected.
 *  - Both internal and external audio-file symlinks are rejected immediately after lstatSync()
 *    with zero subsequent realpathSync/statSync/openSync/readFileSync calls on symlink targets.
 *  - Regular files return metadata directly from lstatSync() without secondary statSync() TOCTOU.
 *  - Filesystem calls never access paths outside the canonical audio directory.
 *  - API and service responses never expose absolute server filesystem paths (Windows or POSIX).
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('../backend/node_modules/express');

const {
  CentralizedVoiceAnnouncementSystem,
  validateVoiceStatusParams,
  inspectContainedAudioFile,
  isPathStrictlyWithinDir,
  createVoiceStatusHandler,
} = require('../backend/services/voiceAnnouncementSystem');

const ROOT = path.resolve(__dirname, '..');
const SERVER_JS_PATH = path.join(ROOT, 'backend', 'server.js');
const VOICE_SERVICE_PATH = path.join(ROOT, 'backend', 'services', 'voiceAnnouncementSystem.js');

// Matches Windows drive paths with single backslash or forward slash (e.g. C:\Windows\System32,
// C:/ProgramData/HospitalQMS) as well as common POSIX absolute paths.
const ABSOLUTE_FS_PATH_RE = /(?:^|[^A-Za-z0-9_])[A-Za-z]:[\\/]|\/(?:Users|home|var|tmp|etc|opt|srv)\//;

let passed = 0;
let failed = 0;

async function run(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL: ${name}`);
    console.error(`        ${err && err.stack ? err.stack : err}`);
  }
}

function httpGetRaw(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: rawPath,
        method: 'GET',
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(body); } catch (_) {}
          resolve({ status: res.statusCode, body, json });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function collectStrings(value, out = []) {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === 'object' && !(value instanceof Date)) {
    for (const v of Object.values(value)) collectStrings(v, out);
  }
  return out;
}

function assertNoFilesystemPathExposure(obj, audioDir, outsideDir) {
  const serialized = JSON.stringify(obj);
  assert.strictEqual(
    Object.prototype.hasOwnProperty.call(obj, 'path'),
    false,
    `Response must never contain a "path" property: ${serialized}`
  );

  const valuesToCheck = [...collectStrings(obj), serialized];
  for (const text of valuesToCheck) {
    assert.strictEqual(
      text.includes(audioDir),
      false,
      `Response must not leak audioDir: ${serialized}`
    );
    if (outsideDir) {
      assert.strictEqual(
        text.includes(outsideDir),
        false,
        `Response must not leak outsideDir: ${serialized}`
      );
    }
    assert.strictEqual(
      ABSOLUTE_FS_PATH_RE.test(text),
      false,
      `Response must not contain absolute filesystem paths: ${text}`
    );
  }
}

async function main() {
  console.log('\n=== CodeQL #283 / #284 Voice Endpoint Path Security Regression Suite ===\n');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qms-voice-sec-'));
  const audioDir = path.join(tmpRoot, 'audio-ur');
  const siblingEvilDir = path.join(tmpRoot, 'audio-ur-evil');
  const outsideFile = path.join(tmpRoot, 'secret-counter1.mp3');
  const siblingEvilFile = path.join(siblingEvilDir, 'evil-counter1.mp3');

  fs.mkdirSync(audioDir, { recursive: true });
  fs.mkdirSync(siblingEvilDir, { recursive: true });

  // Seed legitimate audio files (one > 1000 bytes for isValid=true, one small for isValid=false)
  const validPayload = Buffer.alloc(2048, 0x41);
  const smallPayload = Buffer.alloc(256, 0x42);
  const validTickets = [
    { ticket: 'A001', counter: 1, buf: validPayload, isValid: true },
    { ticket: 'A1001', counter: 10, buf: validPayload, isValid: true },
    { ticket: 'OPD001', counter: 2, buf: validPayload, isValid: true },
    { ticket: 'R1129', counter: 3, buf: validPayload, isValid: true },
    { ticket: 'OPD-001', counter: 4, buf: validPayload, isValid: true },
    { ticket: 'O-TRC-101', counter: 12, buf: validPayload, isValid: true },
    { ticket: 'VIP_01', counter: 5, buf: smallPayload, isValid: false },
    { ticket: '001', counter: 1, buf: validPayload, isValid: true },
  ];

  for (const item of validTickets) {
    fs.writeFileSync(
      path.join(audioDir, `${item.ticket}-counter${item.counter}.mp3`),
      item.buf
    );
  }
  // Seed outside target files that traversal attacks attempt to probe
  fs.writeFileSync(outsideFile, Buffer.alloc(4096, 0x58));
  fs.writeFileSync(siblingEvilFile, Buffer.alloc(4096, 0x59));

  const voiceSystem = new CentralizedVoiceAnnouncementSystem({
    audioGenerator: { audioDir },
    audioBaseUrl: '/audio/ur',
  });

  // Mount the actual exported production route handler (`createVoiceStatusHandler`) on an
  // isolated Express instance (same handler factory registered in backend/server.js).
  const app = express();
  app.get('/api/voice/status/:ticket/:counter', createVoiceStatusHandler(voiceSystem));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    await run('1. Static invariants: server.js mounts createVoiceStatusHandler directly, preserves endpoint accessibility, and uses no suppressions', () => {
      const serverSrc = fs.readFileSync(SERVER_JS_PATH, 'utf8');
      const voiceSrc = fs.readFileSync(VOICE_SERVICE_PATH, 'utf8');

      // Production server.js must register the exported handler directly without added auth middleware
      assert.ok(
        /app\.get\(\s*["']\/api\/voice\/status\/:ticket\/:counter["']\s*,\s*createVoiceStatusHandler\(\s*centralizedVoiceSystem\s*\)\s*\)/.test(serverSrc),
        'server.js must mount createVoiceStatusHandler(centralizedVoiceSystem) on GET /api/voice/status/:ticket/:counter'
      );
      assert.strictEqual(
        /getAudioStatus\(\s*ticket\s*,\s*parseInt\(\s*counter\s*\)\s*\)/.test(serverSrc),
        false,
        'server.js must not pass raw ticket and parseInt(counter) directly into getAudioStatus'
      );
      // No CodeQL/LGTM suppressions
      assert.strictEqual(/codeql|lgtm/i.test(voiceSrc), false, 'Must not add CodeQL/LGTM suppressions');

      // Self-test path-leak detector: must catch single-backslash Windows, forward-slash Windows,
      // POSIX absolute paths, and any `path` property.
      assert.throws(() => assertNoFilesystemPathExposure({ error: 'C:\\Windows\\System32' }, audioDir, tmpRoot));
      assert.throws(() => assertNoFilesystemPathExposure({ error: 'C:/ProgramData/HospitalQMS' }, audioDir, tmpRoot));
      assert.throws(() => assertNoFilesystemPathExposure({ error: '/var/log/app.log' }, audioDir, tmpRoot));
      assert.throws(() => assertNoFilesystemPathExposure({ path: 'A001-counter1.mp3' }, audioDir, tmpRoot));
    });

    await run('2. Valid existing QMS ticket and counter formats return expected metadata without exposing filesystem paths or invoking statSync', async () => {
      const origStat = fs.statSync;
      const statCalls = [];
      fs.statSync = function (...args) {
        statCalls.push(String(args[0]));
        return origStat.apply(fs, args);
      };

      try {
        for (const item of validTickets) {
          // Direct service call
          const direct = voiceSystem.getAudioStatus(item.ticket, item.counter);
          assert.strictEqual(direct.exists, true, `Expected exists=true for ${item.ticket}/${item.counter}`);
          assert.strictEqual(direct.filename, `${item.ticket}-counter${item.counter}.mp3`);
          assert.strictEqual(direct.url, `/audio/ur/${item.ticket}-counter${item.counter}.mp3`);
          assert.strictEqual(direct.size, item.buf.length);
          assert.strictEqual(direct.isValid, item.isValid);
          assert.ok(direct.created instanceof Date || direct.created !== null);
          assert.ok(direct.modified instanceof Date || direct.modified !== null);
          assertNoFilesystemPathExposure(direct, audioDir, tmpRoot);

          // HTTP call through exported production handler
          const res = await httpGetRaw(port, `/api/voice/status/${encodeURIComponent(item.ticket)}/${item.counter}`);
          assert.strictEqual(res.status, 200, `Expected HTTP 200 for ${item.ticket}/${item.counter}, got ${res.status}`);
          assert.strictEqual(res.json.success, true);
          assert.strictEqual(res.json.exists, true);
          assert.strictEqual(res.json.filename, `${item.ticket}-counter${item.counter}.mp3`);
          assert.strictEqual(res.json.url, `/audio/ur/${item.ticket}-counter${item.counter}.mp3`);
          assert.strictEqual(res.json.size, item.buf.length);
          assert.strictEqual(res.json.isValid, item.isValid);
          assertNoFilesystemPathExposure(res.json, audioDir, tmpRoot);
        }

        // Leading-zero counter string (e.g. "01") normalizes to integer 1
        const zeroPadded = await httpGetRaw(port, '/api/voice/status/A001/01');
        assert.strictEqual(zeroPadded.status, 200);
        assert.strictEqual(zeroPadded.json.exists, true);
        assert.strictEqual(zeroPadded.json.filename, 'A001-counter1.mp3');
        assertNoFilesystemPathExposure(zeroPadded.json, audioDir, tmpRoot);

        // Regular files must return metadata directly from lstatSync() with zero statSync() calls
        assert.deepStrictEqual(
          statCalls,
          [],
          `Regular audio inspection must use lstatSync() directly without secondary statSync(): ${JSON.stringify(statCalls)}`
        );
      } finally {
        fs.statSync = origStat;
      }
    });

    await run('3. Valid missing audio file returns HTTP 200 with exists=false, zero size, and no filesystem path', async () => {
      const res = await httpGetRaw(port, '/api/voice/status/Z999/7');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.json.success, true);
      assert.strictEqual(res.json.exists, false);
      assert.strictEqual(res.json.filename, 'Z999-counter7.mp3');
      assert.strictEqual(res.json.url, '/audio/ur/Z999-counter7.mp3');
      assert.strictEqual(res.json.size, 0);
      assert.strictEqual(res.json.isValid, false);
      assert.strictEqual(res.json.created, null);
      assert.strictEqual(res.json.modified, null);
      assertNoFilesystemPathExposure(res.json, audioDir, tmpRoot);
    });

    await run('4. Rejects ../, ..\\, encoded slash/backslash, double-encoded traversal, and sibling-prefix bypasses without touching outside filesystem', async () => {
      const outsideFsTouches = [];
      const origLstat = fs.lstatSync;
      const origStat = fs.statSync;
      const origExists = fs.existsSync;
      const origRealpath = fs.realpathSync;

      const canonicalAudio = fs.realpathSync(audioDir);
      const recordIfOutside = (op, p) => {
        const target = path.resolve(String(p));
        if (
          target !== canonicalAudio &&
          !isPathStrictlyWithinDir(target, canonicalAudio)
        ) {
          outsideFsTouches.push({ op, target });
        }
      };

      fs.lstatSync = function patchedLstat(p, ...args) {
        recordIfOutside('lstatSync', p);
        return origLstat.call(fs, p, ...args);
      };
      fs.statSync = function patchedStat(p, ...args) {
        recordIfOutside('statSync', p);
        return origStat.call(fs, p, ...args);
      };
      fs.existsSync = function patchedExists(p, ...args) {
        recordIfOutside('existsSync', p);
        return origExists.call(fs, p, ...args);
      };
      fs.realpathSync = function patchedRealpath(p, ...args) {
        recordIfOutside('realpathSync', p);
        return origRealpath.call(fs, p, ...args);
      };

      try {
        const servicePayloads = [
          ['../secret', 1],
          ['..\\secret', 1],
          ['../../etc/passwd', 1],
          ['..\\..\\Windows\\win.ini', 1],
          ['../audio-ur-evil/evil', 1],
          ['..\\audio-ur-evil\\evil', 1],
          ['..%2fsecret', 1],
          ['..%2Fsecret', 1],
          ['..%5csecret', 1],
          ['..%5Csecret', 1],
          ['%2e%2e%2fsecret', 1],
          ['%2e%2e%5csecret', 1],
          ['%252e%252e%252fsecret', 1],
          ['%252e%252e%255csecret', 1],
          ['A001/../../secret', 1],
          ['A001\\..\\..\\secret', 1],
          ['.', 1],
          ['..', 1],
          ['...', 1],
        ];

        for (const [ticket, counter] of servicePayloads) {
          const result = voiceSystem.getAudioStatus(ticket, counter);
          assert.strictEqual(result.exists, false, `Service must reject "${ticket}"`);
          assert.strictEqual(result.invalidInput, true, `Service must flag invalidInput for "${ticket}"`);
          assertNoFilesystemPathExposure(result, audioDir, tmpRoot);
        }

        const rawHttpPaths = [
          '/api/voice/status/..%2Fsecret/1',
          '/api/voice/status/..%2fsecret/1',
          '/api/voice/status/..%5Csecret/1',
          '/api/voice/status/..%5csecret/1',
          '/api/voice/status/%2e%2e%2fsecret/1',
          '/api/voice/status/%2e%2e%5csecret/1',
          '/api/voice/status/%252e%252e%252fsecret/1',
          '/api/voice/status/%252e%252e%255csecret/1',
          '/api/voice/status/..%2Faudio-ur-evil%2Fevil/1',
          '/api/voice/status/..%5Caudio-ur-evil%5Cevil/1',
          '/api/voice/status/A001/1%2F..%2F2',
          '/api/voice/status/A001/1%5C..%5C2',
          '/api/voice/status/A001/%252e%252e',
        ];

        for (const rawPath of rawHttpPaths) {
          const res = await httpGetRaw(port, rawPath);
          assert.strictEqual(res.status, 400, `Expected HTTP 400 for "${rawPath}", got ${res.status} (${res.body})`);
          assert.strictEqual(res.json.success, false);
          assert.strictEqual(res.json.exists, false);
          assertNoFilesystemPathExposure(res.json, audioDir, tmpRoot);
        }

        assert.deepStrictEqual(
          outsideFsTouches,
          [],
          `Filesystem operations must never touch paths outside audioDir: ${JSON.stringify(outsideFsTouches)}`
        );
      } finally {
        fs.lstatSync = origLstat;
        fs.statSync = origStat;
        fs.existsSync = origExists;
        fs.realpathSync = origRealpath;
      }
    });

    await run('5. Rejects malformed, control-character, NUL-byte, oversized, and invalid ticket/counter values', async () => {
      const invalidCases = [
        // Invalid tickets
        ['', 1],
        ['   ', 1],
        [' A001', 1],
        ['A001 ', 1],
        ['-A001', 1],
        ['_A001', 1],
        ['A001.mp3', 1],
        ['A001\x00', 1],
        ['A001\r\nX', 1],
        ['A001\n', 1],
        ['A001\t', 1],
        ['C:A001', 1],
        ['A001:stream', 1],
        ['A'.repeat(33), 1],
        ['A'.repeat(512), 1],
        [null, 1],
        [undefined, 1],
        [123, 1],
        [{}, 1],
        // Invalid counters
        ['A001', 0],
        ['A001', -1],
        ['A001', 1.5],
        ['A001', NaN],
        ['A001', Infinity],
        ['A001', 10000],
        ['A001', ''],
        ['A001', '0'],
        ['A001', '-1'],
        ['A001', '1abc'],
        ['A001', '1../evil'],
        ['A001', '1e2'],
        ['A001', ' 1 '],
        ['A001', '10000'],
        ['A001', '9'.repeat(20)],
        ['A001', null],
        ['A001', undefined],
      ];

      for (const [ticket, counter] of invalidCases) {
        const v = validateVoiceStatusParams(ticket, counter);
        assert.strictEqual(v.ok, false, `Expected validateVoiceStatusParams to reject (${JSON.stringify(ticket)}, ${JSON.stringify(counter)})`);
        const status = voiceSystem.getAudioStatus(ticket, counter);
        assert.strictEqual(status.exists, false);
        assert.strictEqual(status.invalidInput, true);
        assertNoFilesystemPathExposure(status, audioDir, tmpRoot);
      }

      // HTTP checks for oversized / control-char / invalid counter
      for (const rawPath of [
        `/api/voice/status/${'A'.repeat(33)}/1`,
        '/api/voice/status/A001%00/1',
        '/api/voice/status/A001%0D%0A/1',
        '/api/voice/status/A001/0',
        '/api/voice/status/A001/-5',
        '/api/voice/status/A001/abc',
        '/api/voice/status/A001/1abc',
        '/api/voice/status/A001/10000',
      ]) {
        const res = await httpGetRaw(port, rawPath);
        assert.strictEqual(res.status, 400, `Expected HTTP 400 for "${rawPath}", got ${res.status}`);
        assert.strictEqual(res.json.success, false);
        assertNoFilesystemPathExposure(res.json, audioDir, tmpRoot);
      }
    });

    await run('6. Symlink rejection without TOCTOU: rejects both external and internal audio-file symlinks immediately after lstatSync with zero target fs ops', () => {
      const internalTarget = path.join(audioDir, 'A001-counter1.mp3');
      const symlinkCases = [
        { label: 'external', ticket: 'SYMEXT', filename: 'SYMEXT-counter1.mp3', target: outsideFile },
        { label: 'internal', ticket: 'SYMINT', filename: 'SYMINT-counter1.mp3', target: internalTarget },
      ];

      const origLstat = fs.lstatSync;
      const origRealpath = fs.realpathSync;
      const origStat = fs.statSync;
      const origOpen = fs.openSync;
      const origReadFile = fs.readFileSync;
      const canonicalAudio = origRealpath.call(fs, audioDir);

      // 6a. Real OS symlinks when OS/privilege level allows creating them
      for (const sc of symlinkCases) {
        const symlinkPath = path.join(audioDir, sc.filename);
        let created = false;
        try {
          fs.symlinkSync(sc.target, symlinkPath, 'file');
          created = true;
        } catch (err) {
          if (!err || (err.code !== 'EPERM' && err.code !== 'EACCES')) {
            throw err;
          }
        }

        if (created) {
          const forbiddenOps = [];
          fs.realpathSync = function (p, ...args) {
            const resolved = path.resolve(String(p));
            if (resolved.toLowerCase() !== canonicalAudio.toLowerCase()) {
              forbiddenOps.push({ op: 'realpathSync', p: resolved });
            }
            return origRealpath.call(fs, p, ...args);
          };
          fs.statSync = function (p, ...args) {
            forbiddenOps.push({ op: 'statSync', p: String(p) });
            return origStat.call(fs, p, ...args);
          };
          fs.openSync = function (p, ...args) {
            forbiddenOps.push({ op: 'openSync', p: String(p) });
            return origOpen.call(fs, p, ...args);
          };
          fs.readFileSync = function (p, ...args) {
            forbiddenOps.push({ op: 'readFileSync', p: String(p) });
            return origReadFile.call(fs, p, ...args);
          };

          try {
            const inspected = inspectContainedAudioFile(audioDir, sc.filename);
            assert.strictEqual(inspected.ok, false, `Real ${sc.label} symlink must be rejected`);
            assert.strictEqual(inspected.reason, 'symlink_not_allowed');
            assert.strictEqual(inspected.exists, false);

            const status = voiceSystem.getAudioStatus(sc.ticket, 1);
            assert.strictEqual(status.exists, false);
            assert.strictEqual(status.size, 0);
            assert.strictEqual(status.isValid, false);
            assertNoFilesystemPathExposure(status, audioDir, tmpRoot);

            assert.deepStrictEqual(
              forbiddenOps,
              [],
              `Real ${sc.label} symlink triggered follow-up fs ops: ${JSON.stringify(forbiddenOps)}`
            );
          } finally {
            fs.realpathSync = origRealpath;
            fs.statSync = origStat;
            fs.openSync = origOpen;
            fs.readFileSync = origReadFile;
            fs.unlinkSync(symlinkPath);
          }
        }
      }

      // 6b. Deterministic simulation for BOTH external and internal symlinks (always runs on every OS)
      for (const sc of symlinkCases) {
        const targetCandidate = path.resolve(canonicalAudio, sc.filename);
        const forbiddenOps = [];

        fs.lstatSync = function (p, ...args) {
          if (path.resolve(String(p)).toLowerCase() === targetCandidate.toLowerCase()) {
            return { isSymbolicLink: () => true, isFile: () => false };
          }
          return origLstat.call(fs, p, ...args);
        };
        fs.realpathSync = function (p, ...args) {
          const resolved = path.resolve(String(p));
          if (resolved.toLowerCase() !== canonicalAudio.toLowerCase()) {
            forbiddenOps.push({ op: 'realpathSync', p: resolved });
          }
          return origRealpath.call(fs, p, ...args);
        };
        fs.statSync = function (p, ...args) {
          forbiddenOps.push({ op: 'statSync', p: String(p) });
          return origStat.call(fs, p, ...args);
        };
        fs.openSync = function (p, ...args) {
          forbiddenOps.push({ op: 'openSync', p: String(p) });
          return origOpen.call(fs, p, ...args);
        };
        fs.readFileSync = function (p, ...args) {
          forbiddenOps.push({ op: 'readFileSync', p: String(p) });
          return origReadFile.call(fs, p, ...args);
        };

        try {
          const inspected = inspectContainedAudioFile(audioDir, sc.filename);
          assert.strictEqual(inspected.ok, false, `Simulated ${sc.label} symlink must be rejected`);
          assert.strictEqual(inspected.reason, 'symlink_not_allowed');
          assert.strictEqual(inspected.exists, false);

          const status = voiceSystem.getAudioStatus(sc.ticket, 1);
          assert.strictEqual(status.exists, false);
          assert.strictEqual(status.size, 0);
          assert.strictEqual(status.isValid, false);
          assertNoFilesystemPathExposure(status, audioDir, tmpRoot);

          assert.deepStrictEqual(
            forbiddenOps,
            [],
            `Simulated ${sc.label} symlink must never trigger realpathSync/statSync/openSync/readFileSync on target: ${JSON.stringify(forbiddenOps)}`
          );
        } finally {
          fs.lstatSync = origLstat;
          fs.realpathSync = origRealpath;
          fs.statSync = origStat;
          fs.openSync = origOpen;
          fs.readFileSync = origReadFile;
        }
      }
    });

    await run('7. Sibling-prefix directory names (audio-ur vs audio-ur-evil) are never confused as contained', () => {
      assert.strictEqual(isPathStrictlyWithinDir(siblingEvilFile, audioDir), false);
      assert.strictEqual(isPathStrictlyWithinDir(audioDir, audioDir), false);
      assert.strictEqual(
        isPathStrictlyWithinDir(path.join(audioDir, 'A001-counter1.mp3'), audioDir),
        true
      );
      const rejected = inspectContainedAudioFile(audioDir, '../audio-ur-evil/evil-counter1.mp3');
      assert.strictEqual(rejected.ok, false);
      assert.strictEqual(rejected.exists, false);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===\n`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
