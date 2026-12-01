const http = require('http');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../backend/.env') });
const supabaseManager = require('../backend/config/supabase');
const dal = require('../backend/config/supabaseDAL');
const jwt = require('../backend/node_modules/jsonwebtoken');
const io = require('../frontend/node_modules/socket.io-client');

const PORT = process.env.PORT || 5000;
const BASE_URL = `http://127.0.0.1:${PORT}`;

const secret = process.env.JWT_SECRET || 'your-secret-key';
const adminToken = jwt.sign(
  { userId: '4c1d69aa-bee6-4d41-81fe-568b46ea26e3', username: 'hits', role: 'admin', component: 'admin' },
  secret,
  { expiresIn: '1h' }
);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function request(method, pathName, body = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathName, BASE_URL);
    const headers = {
      'Authorization': `Bearer ${adminToken}`,
      'Content-Type': 'application/json'
    };
    const req = http.request(url, { method, headers }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          resolve({ status: res.statusCode, body: parsed });
        } catch (e) {
          resolve({ status: res.statusCode, body: data });
        }
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function run() {
  console.log('🧪 Starting Isolated Presence & Backend Correctness Verification Suite...');
  let isolatedDisplay = null;
  let isolatedDispenser = null;
  let socketA = null;
  let socketB = null;

  try {
    await supabaseManager.initialize();

    // -------------------------------------------------------------
    // Setup Isolated Test Records (with distinct ISO-TEST identifiers)
    // -------------------------------------------------------------
    console.log('\n📦 Setting up isolated test records...');
    const initialIsoDate = '2026-01-01T00:00:00.000Z';

    const { data: dispData, error: dispErr } = await dal.client
      .from('displays')
      .insert({
        display_id: 'ISO-TEST-DISP-01',
        name: 'Isolated Automated Test Display',
        type: 'waiting',
        enabled: true,
        status: 'offline',
        last_ping: initialIsoDate,
        last_updated: initialIsoDate,
        is_deleted: false
      })
      .select()
      .single();

    if (dispErr) throw new Error('Failed to create isolated display: ' + dispErr.message);
    isolatedDisplay = dispData;
    console.log(`✅ Created isolated display: ${isolatedDisplay.id} (${isolatedDisplay.display_id})`);

    const { data: kioskData, error: kioskErr } = await dal.client
      .from('dispensers')
      .insert({
        dispenser_id: 'ISO-TEST-KIOSK-01',
        name: 'Isolated Automated Test Dispenser',
        enabled: true,
        status: 'offline',
        last_ping: initialIsoDate,
        is_deleted: false
      })
      .select()
      .single();

    if (kioskErr) throw new Error('Failed to create isolated dispenser: ' + kioskErr.message);
    isolatedDispenser = kioskData;
    console.log(`✅ Created isolated dispenser: ${isolatedDispenser.id} (${isolatedDispenser.dispenser_id})`);

    // -------------------------------------------------------------
    // Condition 1: Connection tests leave database status and timestamps unchanged
    // -------------------------------------------------------------
    console.log('\n--- Condition 1: Connection tests leave status and timestamps unchanged ---');
    const dispTestRes = await request('GET', `/api/displays/${isolatedDisplay.id}/test-connection`);
    console.log('Display test response:', dispTestRes.status, dispTestRes.body?.message);
    if (dispTestRes.status !== 200 || !dispTestRes.body?.success) {
      throw new Error('Display test-connection failed');
    }

    const { data: dispAfterTest } = await dal.client
      .from('displays')
      .select('status, last_ping, last_updated')
      .eq('id', isolatedDisplay.id)
      .single();

    console.log(`Pre-test:  status=${isolatedDisplay.status}, last_ping=${isolatedDisplay.last_ping}`);
    console.log(`Post-test: status=${dispAfterTest.status}, last_ping=${dispAfterTest.last_ping}`);
    if (dispAfterTest.status !== 'offline') {
      throw new Error(`Display status was mutated! Expected 'offline', got '${dispAfterTest.status}'`);
    }
    if (dispAfterTest.last_ping !== isolatedDisplay.last_ping) {
      throw new Error(`Display last_ping was mutated! Expected '${isolatedDisplay.last_ping}', got '${dispAfterTest.last_ping}'`);
    }
    console.log('✅ PASS: Display test-connection is strictly read-only and preserved status & last_ping.');

    const kioskTestRes = await request('GET', `/api/dispensers/${isolatedDispenser.id}/test-connection`);
    console.log('Dispenser test response:', kioskTestRes.status, kioskTestRes.body?.message);
    if (kioskTestRes.status !== 200 || !kioskTestRes.body?.success) {
      throw new Error('Dispenser test-connection failed');
    }

    const { data: kioskAfterTest } = await dal.client
      .from('dispensers')
      .select('status, last_ping')
      .eq('id', isolatedDispenser.id)
      .single();

    console.log(`Pre-test:  status=${isolatedDispenser.status}, last_ping=${isolatedDispenser.last_ping}`);
    console.log(`Post-test: status=${kioskAfterTest.status}, last_ping=${kioskAfterTest.last_ping}`);
    if (kioskAfterTest.status !== 'offline') {
      throw new Error(`Dispenser status was mutated! Expected 'offline', got '${kioskAfterTest.status}'`);
    }
    if (kioskAfterTest.last_ping !== isolatedDispenser.last_ping) {
      throw new Error(`Dispenser last_ping was mutated! Expected '${isolatedDispenser.last_ping}', got '${kioskAfterTest.last_ping}'`);
    }
    console.log('✅ PASS: Dispenser test-connection is strictly read-only and preserved status & last_ping.');

    // -------------------------------------------------------------
    // Condition 2: Configuration edits do not refresh last_ping
    // -------------------------------------------------------------
    console.log('\n--- Condition 2: Configuration edits do not refresh last_ping ---');
    const dispEditRes = await request('PUT', `/api/displays/${isolatedDisplay.id}`, {
      name: 'Isolated Renamed Display',
      location: 'Temporary Isolation Suite 4B'
    });
    if (dispEditRes.status !== 200) {
      throw new Error('Display config edit failed: ' + JSON.stringify(dispEditRes.body));
    }

    const { data: dispAfterEdit } = await dal.client
      .from('displays')
      .select('name, location, last_ping')
      .eq('id', isolatedDisplay.id)
      .single();

    console.log(`Post-edit: name=${dispAfterEdit.name}, last_ping=${dispAfterEdit.last_ping}`);
    if (dispAfterEdit.name !== 'Isolated Renamed Display') {
      throw new Error('Display name update was not applied!');
    }
    if (dispAfterEdit.last_ping !== isolatedDisplay.last_ping) {
      throw new Error(`Configuration edit mutated last_ping! Expected '${isolatedDisplay.last_ping}', got '${dispAfterEdit.last_ping}'`);
    }
    console.log('✅ PASS: Display configuration edit updated configuration without touching last_ping.');

    // -------------------------------------------------------------
    // Condition 3: Genuine device activity still updates it
    // -------------------------------------------------------------
    console.log('\n--- Condition 3: Genuine device activity updates last_ping ---');
    socketA = io(BASE_URL, { transports: ['websocket'], forceNew: true });
    await new Promise((res, rej) => {
      socketA.on('connect', res);
      socketA.on('connect_error', rej);
    });
    console.log(`🔌 Socket A connected: ${socketA.id}`);

    // Emit legitimate device join
    socketA.emit('join-display', isolatedDisplay.display_id);
    await sleep(1200);

    const { data: dispAfterJoin } = await dal.client
      .from('displays')
      .select('status, last_ping')
      .eq('id', isolatedDisplay.id)
      .single();

    console.log(`Post-join: status=${dispAfterJoin.status}, last_ping=${dispAfterJoin.last_ping}`);
    if (dispAfterJoin.status !== 'online') {
      throw new Error(`Expected status 'online' after join, got '${dispAfterJoin.status}'`);
    }
    if (dispAfterJoin.last_ping === initialIsoDate) {
      throw new Error('Genuine device join failed to refresh last_ping!');
    }
    console.log('✅ PASS: Genuine device socket join updated status to online and refreshed last_ping.');

    // -------------------------------------------------------------
    // Condition 4: Already-connected devices appear in snapshot
    // -------------------------------------------------------------
    console.log('\n--- Condition 4: Already-connected devices appear on snapshot query ---');
    const presenceRes = await request('GET', '/api/system/presence');
    if (presenceRes.status !== 200 || !presenceRes.body?.success) {
      throw new Error('GET /api/system/presence failed: ' + JSON.stringify(presenceRes.body));
    }

    const { displays = [] } = presenceRes.body.presence;
    console.log('Presence snapshot displays:', displays);
    if (!displays.includes(isolatedDisplay.display_id)) {
      throw new Error(`Isolated display ${isolatedDisplay.display_id} not found in presence snapshot!`);
    }
    console.log('✅ PASS: Authenticated presence snapshot correctly included active device socket.');

    // -------------------------------------------------------------
    // Condition 5: Disconnecting one of multiple sessions does not falsely mark device offline
    // -------------------------------------------------------------
    console.log('\n--- Condition 5: Multi-session handling (disconnecting 1 of 2 sockets) ---');
    socketB = io(BASE_URL, { transports: ['websocket'], forceNew: true });
    await new Promise((res, rej) => {
      socketB.on('connect', res);
      socketB.on('connect_error', rej);
    });
    console.log(`🔌 Socket B connected: ${socketB.id}`);

    socketB.emit('join-display', isolatedDisplay.display_id);
    await sleep(500);

    let offlineBroadcasted = false;
    socketB.on('display-status-updated', (evt) => {
      if (evt.displayId === isolatedDisplay.display_id && evt.status === 'offline') {
        offlineBroadcasted = true;
      }
    });

    // Disconnect Socket A only
    console.log('Disconnecting Socket A (session 1 of 2)...');
    socketA.disconnect();
    await sleep(1500);

    // Verify snapshot still has the display because Socket B is active
    const presenceResAfterA = await request('GET', '/api/system/presence');
    const stillPresent = presenceResAfterA.body?.presence?.displays?.includes(isolatedDisplay.display_id);
    console.log('Is device still present in snapshot after Socket A disconnect?', stillPresent);
    if (!stillPresent) {
      throw new Error('Device was prematurely removed from presence while Socket B was still active!');
    }
    if (offlineBroadcasted) {
      throw new Error('Device was falsely marked offline when only 1 of 2 active sessions closed!');
    }
    console.log('✅ PASS: Disconnecting one of multiple sessions did not falsely mark device offline.');

  } finally {
    if (socketA && socketA.connected) socketA.disconnect();
    if (socketB && socketB.connected) socketB.disconnect();

    // Clean up isolated test records
    console.log('\n🧹 Cleaning up isolated test records...');
    if (isolatedDisplay) {
      await dal.client.from('displays').delete().eq('id', isolatedDisplay.id);
      console.log('Deleted isolated test display.');
    }
    if (isolatedDispenser) {
      await dal.client.from('dispensers').delete().eq('id', isolatedDispenser.id);
      console.log('Deleted isolated test dispenser.');
    }
  }

  console.log('\n🎉 ALL 5 ISOLATED VERIFICATION CONDITIONS PASSED WITH ZERO PRODUCTION MUTATION!');
}

run().catch(err => {
  console.error('\n❌ VERIFICATION SUITE FAILED:', err);
  process.exit(1);
});
