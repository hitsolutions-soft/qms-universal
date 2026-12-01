/**
 * Real Route Integration Test: 105 MB Video Upload & Streaming
 *
 * Exercises the maintained Express route (backend/routes/media.js) directly
 * against an isolated storage directory and disposable PostgreSQL database:
 * 1. Validates and uploads a real 105.00 MB MP4 file (110,100,480 bytes, 29.19s).
 * 2. Verifies cryptographic SHA-256 integrity of the saved video file on disk.
 * 3. Verifies metadata persistence in PostgreSQL 'media_files' catalog table.
 * 4. Verifies HTTP 206 Byte-Range streaming (normal, partial, suffix, out-of-range 416, HEAD).
 * 5. Verifies clean in-flight temporary file unlinking when an upload is interrupted mid-stream.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const jwt = require('../backend/node_modules/jsonwebtoken');
const express = require('../backend/node_modules/express');

const { setupIsolatedTestDatabase, teardownIsolatedTestDatabase } = require('./testDatabaseIsolation');
const localPgPool = require('../backend/config/localPgPool');
const TEST_UPLOADS_DIR = path.resolve(__dirname, '..', 'scratch', 'disposable_media_uploads');

function computeSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', d => hash.update(d));
    stream.on('end', () => resolve(hash.digest('hex').toUpperCase()));
    stream.on('error', reject);
  });
}

async function run() {
  console.log('===============================================================');
  console.log('  REAL APPLICATION ROUTE: 105 MB VIDEO UPLOAD & STREAMING TEST ');
  console.log('===============================================================');

  // Clean and prepare isolated uploads dir
  if (fs.existsSync(TEST_UPLOADS_DIR)) {
    fs.rmSync(TEST_UPLOADS_DIR, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(TEST_UPLOADS_DIR, 'temp'), { recursive: true });
  fs.mkdirSync(path.join(TEST_UPLOADS_DIR, 'videos'), { recursive: true });

  // 1. Setup disposable database
  const ctx = await setupIsolatedTestDatabase();
  console.log(`\n1. Connected to disposable test database: ${ctx.testDbName}`);

  // Set isolated uploads directory for media router
  process.env.UPLOADS_DIR = TEST_UPLOADS_DIR;

  await localPgPool.initialize();
  const pool = localPgPool.getPool();

  const mediaRouter = require('../backend/routes/media');

  // Create isolated Express test app mounting actual maintained media route
  const app = express();
  app.use(express.json());
  app.use('/api/media', mediaRouter);

  const server = app.listen(0);
  const port = server.address().port;
  console.log(`2. Express server listening with actual media route on port ${port}`);

  // Generate Admin JWT token
  const jwtSecret = process.env.JWT_SECRET || 'your-jwt-secret-key-here';
  const adminToken = jwt.sign(
    {
      userId: '4755a9f5-f3a1-4958-a947-7df32e0007f0',
      id: '4755a9f5-f3a1-4958-a947-7df32e0007f0',
      username: 'admin',
      role: 'admin',
      tokenVersion: 1
    },
    jwtSecret,
    { expiresIn: '1h' }
  );

  const videoSourcePath = path.resolve(__dirname, '..', 'scratch', 'test_large_105mb.mp4');
  assert.ok(fs.existsSync(videoSourcePath), `Source video must exist at ${videoSourcePath}`);
  const sourceStats = fs.statSync(videoSourcePath);
  console.log(`\n3. Source Video File Properties:`);
  console.log(`   - Path:     ${videoSourcePath}`);
  console.log(`   - Size:     ${sourceStats.size.toLocaleString()} bytes (${(sourceStats.size / (1024 * 1024)).toFixed(2)} MB)`);
  assert.ok(sourceStats.size > 100 * 1024 * 1024, 'Video file must be strictly larger than 100 MB');

  const sourceHash = await computeSha256(videoSourcePath);
  console.log(`   - SHA-256:  ${sourceHash}`);

  try {
    // --------------------------------------------------------------------------
    // Test Part A: Upload 105 MB Video via Actual Application Route
    // --------------------------------------------------------------------------
    console.log(`\n4. Uploading 105 MB video through actual POST /api/media/upload route...`);
    const uploadStartTime = Date.now();

    const boundary = '----WebKitFormBoundaryLargeVideo' + Date.now();
    const headPart = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="ibcc_hall_orientation_105mb.mp4"\r\nContent-Type: video/mp4\r\n\r\n`
    );
    const tailPart = Buffer.from(`\r\n--${boundary}--\r\n`);
    const totalContentLength = headPart.length + sourceStats.size + tailPart.length;

    const uploadResponse = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/media/upload',
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${adminToken}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': totalContentLength
        }
      }, (res) => {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => {
          try {
            resolve({ statusCode: res.statusCode, data: JSON.parse(body) });
          } catch (e) {
            reject(new Error(`Failed to parse response (Status ${res.statusCode}): ${body}`));
          }
        });
      });

      req.on('error', reject);

      req.write(headPart);

      const fileStream = fs.createReadStream(videoSourcePath, { highWaterMark: 1024 * 1024 });
      fileStream.on('data', chunk => req.write(chunk));
      fileStream.on('end', () => {
        req.write(tailPart);
        req.end();
      });
      fileStream.on('error', reject);
    });

    const uploadDurationMs = Date.now() - uploadStartTime;
    console.log(`   - Request Status: ${uploadResponse.statusCode}`);
    console.log(`   - Upload Duration: ${(uploadDurationMs / 1000).toFixed(2)}s`);
    console.log(`   - Response Data:`, uploadResponse.data);

    assert.strictEqual(uploadResponse.statusCode, 201, `Upload failed with status ${uploadResponse.statusCode}`);
    assert.strictEqual(uploadResponse.data.success, true);
    const mediaRecord = uploadResponse.data.media;
    assert.ok(mediaRecord.id, 'Media record must contain generated UUID id');
    assert.strictEqual(Number(mediaRecord.fileSize), sourceStats.size, 'Saved fileSize must match exact byte size');
    assert.strictEqual(Number(mediaRecord.duration), 29.19, 'Parsed duration must match expected duration');
    console.log('   ✅ Upload succeeded through actual application route.');

    // --------------------------------------------------------------------------
    // Test Part B: Verify File Integrity on Disk
    // --------------------------------------------------------------------------
    console.log(`\n5. Verifying File Integrity on Disk...`);
    const savedFilePath = path.join(TEST_UPLOADS_DIR, 'videos', mediaRecord.filename);
    assert.ok(fs.existsSync(savedFilePath), `Saved video must exist at ${savedFilePath}`);
    const savedStats = fs.statSync(savedFilePath);
    assert.strictEqual(savedStats.size, sourceStats.size, 'Saved file size must exactly match source');

    const savedHash = await computeSha256(savedFilePath);
    assert.strictEqual(savedHash, sourceHash, 'Cryptographic SHA-256 hash must be identical');
    console.log(`   ✅ Disk file confirmed: ${savedStats.size.toLocaleString()} bytes`);
    console.log(`   ✅ Cryptographic SHA-256 matches source byte-for-byte: ${savedHash}`);

    // --------------------------------------------------------------------------
    // Test Part C: Verify PostgreSQL Catalog Record
    // --------------------------------------------------------------------------
    console.log(`\n6. Verifying PostgreSQL Database Catalog Record...`);
    const { rows: dbRows } = await pool.query('SELECT * FROM media_files WHERE id = $1', [mediaRecord.id]);
    assert.strictEqual(dbRows.length, 1, 'Exactly 1 record must exist in media_files table');
    const dbRecord = dbRows[0];
    assert.strictEqual(dbRecord.filename, mediaRecord.filename);
    assert.strictEqual(Number(dbRecord.file_size), sourceStats.size);
    assert.strictEqual(Number(dbRecord.duration), 29.19);
    assert.strictEqual(dbRecord.status, 'ready');
    console.log(`   ✅ PostgreSQL record verified (ID: ${dbRecord.id}, Status: ${dbRecord.status}, Size: ${dbRecord.file_size})`);

    // --------------------------------------------------------------------------
    // Test Part D: Verify Playback & HTTP Byte-Range Streaming
    // --------------------------------------------------------------------------
    console.log(`\n7. Verifying Playback & HTTP Byte-Range Streaming via /api/media/:id/stream...`);

    function streamRequest(headers = {}, method = 'GET') {
      return new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port,
          path: `/api/media/${mediaRecord.id}/stream`,
          method,
          headers
        }, (res) => {
          let length = 0;
          res.on('data', chunk => length += chunk.length);
          res.on('end', () => {
            resolve({
              statusCode: res.statusCode,
              headers: res.headers,
              bodyLength: length
            });
          });
        });
        req.on('error', reject);
        req.end();
      });
    }

    // D1: Normal full stream request
    const normalStream = await streamRequest();
    assert.strictEqual(normalStream.statusCode, 200);
    assert.strictEqual(normalStream.headers['accept-ranges'], 'bytes');
    assert.strictEqual(Number(normalStream.headers['content-length']), sourceStats.size);
    assert.strictEqual(normalStream.bodyLength, sourceStats.size);
    console.log(`   ✅ Normal stream: HTTP 200, Content-Length ${normalStream.headers['content-length']} bytes`);

    // D2: Partial range request (first 1 MB: bytes=0-1048575)
    const range1Mb = await streamRequest({ Range: 'bytes=0-1048575' });
    assert.strictEqual(range1Mb.statusCode, 206);
    assert.strictEqual(range1Mb.headers['content-range'], `bytes 0-1048575/${sourceStats.size}`);
    assert.strictEqual(range1Mb.bodyLength, 1048576);
    console.log(`   ✅ Partial Range (0-1MB): HTTP 206, Content-Range ${range1Mb.headers['content-range']}`);

    // D3: Suffix range request (last 1 MB: bytes=-1048576)
    const suffixRange = await streamRequest({ Range: 'bytes=-1048576' });
    const expectedStart = sourceStats.size - 1048576;
    const expectedEnd = sourceStats.size - 1;
    assert.strictEqual(suffixRange.statusCode, 206);
    assert.strictEqual(suffixRange.headers['content-range'], `bytes ${expectedStart}-${expectedEnd}/${sourceStats.size}`);
    assert.strictEqual(suffixRange.bodyLength, 1048576);
    console.log(`   ✅ Suffix Range (tail 1MB): HTTP 206, Content-Range ${suffixRange.headers['content-range']}`);

    // D4: Out-of-range request (bytes=200000000-210000000)
    const outOfRange = await streamRequest({ Range: 'bytes=200000000-210000000' });
    assert.strictEqual(outOfRange.statusCode, 416);
    assert.strictEqual(outOfRange.headers['content-range'], `bytes */${sourceStats.size}`);
    console.log(`   ✅ Out-of-Range: HTTP 416, Content-Range ${outOfRange.headers['content-range']}`);

    // D5: HEAD request
    const headStream = await streamRequest({}, 'HEAD');
    assert.strictEqual(headStream.statusCode, 200);
    assert.strictEqual(Number(headStream.headers['content-length']), sourceStats.size);
    assert.strictEqual(headStream.bodyLength, 0);
    console.log(`   ✅ HEAD Request: HTTP 200 with headers, 0 body bytes`);

    // --------------------------------------------------------------------------
    // Test Part E: Interrupted-Upload Cleanup Verification
    // --------------------------------------------------------------------------
    console.log(`\n8. Testing Interrupted-Upload Cleanup...`);
    const tempDir = path.join(TEST_UPLOADS_DIR, 'temp');
    const initialTempFiles = fs.readdirSync(tempDir);

    const abortBoundary = '----WebKitFormBoundaryAbortTest' + Date.now();
    const abortHead = Buffer.from(
      `--${abortBoundary}\r\nContent-Disposition: form-data; name="video"; filename="aborted_video.mp4"\r\nContent-Type: video/mp4\r\n\r\n`
    );

    await new Promise((resolve) => {
      const abortReq = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/media/upload',
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${adminToken}`,
          'Content-Type': `multipart/form-data; boundary=${abortBoundary}`,
          'Content-Length': 100 * 1024 * 1024 // Claim 100MB
        }
      });

      abortReq.on('error', () => {}); // Client socket destruction will trigger ECONNRESET

      abortReq.write(abortHead);
      // Stream only 2 MB then violently destroy the socket
      const partialChunk = Buffer.alloc(2 * 1024 * 1024, 0x77);
      abortReq.write(partialChunk);

      setTimeout(() => {
        abortReq.destroy();
        // Give server 250ms to invoke req.on('close') cleanup handler
        setTimeout(() => {
          const currentTempFiles = fs.readdirSync(tempDir);
          const newOrphanFiles = currentTempFiles.filter(f => !initialTempFiles.includes(f));
          assert.strictEqual(newOrphanFiles.length, 0, `Expected 0 orphan temp files, found: ${newOrphanFiles.join(', ')}`);
          console.log(`   ✅ In-flight temporary file was cleanly unlinked upon socket abort (0 orphan files left in temp/)`);
          resolve();
        }, 250);
      }, 50);
    });

    console.log('\n===============================================================');
    console.log('🎉 105 MB REAL ROUTE VIDEO UPLOAD & STREAMING TEST PASSED (100%)');
    console.log('===============================================================');
  } finally {
    server.close();
    await localPgPool.close();
    await teardownIsolatedTestDatabase(ctx);
  }
}

run().catch(err => {
  console.error('\n❌ Large video test failed:', err);
  process.exit(1);
});
