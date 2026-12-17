const express = require('express');
const router = express.Router();
const os = require('os');
const fs = require('fs');
const path = require('path');
const dal = require('../config/dal');

const { authenticateToken, requireAdmin } = require('../middleware/auth');
const { adminOperationLimiter } = require('../middleware/routeRateLimits');
const { getNetworkInterfacesInfo, getServerIP } = require('../utils/networkInfo');

// DELETE /api/system/delete-all-data - Delete all system data (except settings)
router.delete('/delete-all-data', authenticateToken, requireAdmin, async (req, res) => {
  try {
    await dal.deleteAllData();

    await dal.createActivity({
      action: 'ALL_DATA_DELETED',
      details: 'All system data was deleted by administrator',
      user: req.user || 'admin'
    });

    const io = req.app.get('io');
    if (io) io.emit('all-data-deleted');

    res.json({
      message: 'All data deleted successfully',
      deleted: {
        tickets: 'all',
        activities: 'all',
        counters: 'reset',
        departments: 'reset',
        displays: 'reset'
      }
    });
  } catch (error) {
    console.error('Error deleting all data:', error);
    res.status(500).json({ error: error.message });
  }
});

// POST /api/system/reset - Reset system
router.post('/reset', authenticateToken, requireAdmin, async (req, res) => {
  try {
    await dal.resetSystem();

    await dal.createActivity({
      action: 'SYSTEM_RESET',
      details: 'System was reset to initial state',
      user: req.user || 'admin'
    });

    const io = req.app.get('io');
    if (io) io.emit('system-reset');

    res.json({ message: 'System reset successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/system/presence - Authenticated active device socket presence snapshot
router.get('/presence', authenticateToken, requireAdmin, (req, res) => {
  try {
    const getSnapshot = req.app.get('getPresenceSnapshot');
    if (typeof getSnapshot === 'function') {
      return res.json({
        success: true,
        presence: getSnapshot()
      });
    }
    return res.json({
      success: true,
      presence: {
        displays: [],
        dispensers: [],
        counters: [],
        timestamp: new Date().toISOString()
      }
    });
  } catch (error) {
    console.error('Error fetching presence snapshot:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/system/db-status - Database status report (Authoritative Local PostgreSQL)
router.get('/db-status', async (req, res) => {
  try {
    const dbManager = require('../config/database');
    const isConnected = dbManager.isConnected();
    const report = dbManager.getHealthReport();

    res.json({
      success: true,
      databaseStatus: isConnected ? 'Connected' : 'Disconnected',
      databaseName: report.dbName || 'hospital_qms (Local PostgreSQL)',
      serverStatus: isConnected ? 'Running' : 'Connecting',
      connectionHealth: isConnected ? 'Healthy' : 'Disconnected',
      isRemote: false,
      storageMode: 'Local PostgreSQL Database (Authoritative)',
      host: report.dbHost || `${dbManager.host}:${dbManager.port}`,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/system/status - General system status
router.get('/status', async (req, res) => {
  try {
    const [
      totalTickets,
      waitingTickets,
      counters
    ] = await Promise.all([
      dal.countTickets(),
      dal.countTickets({ status: 'waiting' }),
      dal.getCounters()
    ]);

    const activeCounters = counters.filter(c => c.status === 'active' && c.enabled !== false).length;
    const totalCounters = counters.length;

    res.json({
      totalTickets,
      waitingTickets,
      activeCounters,
      totalCounters,
      systemStatus: 'running',
      lastUpdate: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/system/network-info
router.get('/network-info', async (req, res) => {
  try {
    const netInfo = getNetworkInterfacesInfo();
    const primaryIp = getServerIP(req);
    const port = process.env.PORT || 5000;
    const hostname = netInfo.hostname || os.hostname() || 'SERVER-PC';
    const baseUrl = `http://${primaryIp}:${port}`;
    const ipv4List = (netInfo.interfaces || []).map(iface => ({
      name: iface.name,
      address: iface.address,
      netmask: iface.netmask,
      isVirtualOrVpn: iface.isVirtualOrVpn,
      score: iface.score
    }));

    const screens = [
      {
        id: 'waiting',
        name: 'Waiting Area Display',
        description: 'Main waiting hall TV screen for applicant ticket calling & audio announcements',
        route: '/#/waiting',
        url: `${baseUrl}/#/waiting`,
        directUrl: `${baseUrl}/waiting`,
        icon: 'tv',
        recommendedDevice: 'Android TV / Smart TV / Large Monitor Browser'
      },
      {
        id: 'department',
        name: 'Department Display',
        description: 'Department-specific queue display for specialized waiting areas',
        route: '/#/department/MAIN',
        url: `${baseUrl}/#/department/MAIN`,
        directUrl: `${baseUrl}/department/MAIN`,
        icon: 'building',
        recommendedDevice: 'Department TV / Tablet / Monitor Browser'
      },
      {
        id: 'reception',
        name: 'Reception Display',
        description: 'Overview display for reception counter & general inquiries',
        route: '/#/reception',
        url: `${baseUrl}/#/reception`,
        directUrl: `${baseUrl}/reception`,
        icon: 'concierge-bell',
        recommendedDevice: 'Reception PC / Display Screen'
      },
      {
        id: 'dispenser',
        name: 'Ticket Dispenser',
        description: 'Applicant self-service kiosk for selecting services and printing tickets',
        route: '/#/dispenser',
        url: `${baseUrl}/#/dispenser`,
        directUrl: `${baseUrl}/dispenser`,
        icon: 'ticket-alt',
        recommendedDevice: 'Touchscreen Kiosk / Tablet / PC'
      },
      {
        id: 'counter',
        name: 'Counter / Operator Screen',
        description: 'Operator station screen for calling, recalling, skipping & completing tickets',
        route: '/#/counter/select',
        url: `${baseUrl}/#/counter/select`,
        directUrl: `${baseUrl}/counter/select`,
        icon: 'desktop',
        recommendedDevice: 'Counter PC / Tablet'
      },
      {
        id: 'queueControl',
        name: 'Queue Control Console',
        description: 'Central supervisor control console for real-time queue overview & management',
        route: '/#/queue-control',
        url: `${baseUrl}/#/queue-control`,
        directUrl: `${baseUrl}/queue-control`,
        icon: 'sliders-h',
        recommendedDevice: 'Admin / Supervisor PC'
      }
    ];

    const localBaseUrl = `http://localhost:${port}`;
    const hasLan = Boolean(primaryIp) && primaryIp !== '127.0.0.1' && primaryIp !== 'localhost' && !String(primaryIp).startsWith('169.254.');

    res.json({
      success: true,
      serverIP: primaryIp,
      primaryIp: primaryIp,
      port: Number(port),
      hostname: hostname,
      baseUrl: baseUrl,
      lanBaseUrl: hasLan ? baseUrl : null,
      localBaseUrl: localBaseUrl,
      hasLan: hasLan,
      interfaces: netInfo.interfaces,
      allInterfaces: ipv4List,
      screens: screens,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Error fetching network info:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/system/offline-mode - Verify and connect to authoritative Local PostgreSQL (Admin only)
router.post('/offline-mode', authenticateToken, requireAdmin, adminOperationLimiter, async (req, res) => {
  try {
    console.log('🔄 Request received to initialize / launch Local PostgreSQL mode');
    const localPgPool = require('../config/localPgPool');
    const Migrator = require('../db/migrator');

    let isConnected = localPgPool.isConnected();
    const dbPort = localPgPool.port;
    if (!isConnected) {
      console.log(`🔄 Attempting initialization of Local PostgreSQL pool on port ${dbPort}...`);
      isConnected = await localPgPool.initialize();
    }

    if (!isConnected) {
      return res.status(503).json({
        success: false,
        error: `Local PostgreSQL is not reachable on port ${dbPort}: ${localPgPool._lastError || 'Service not running'}. Please ensure local database is started.`
      });
    }

    // Run schema migrations on the authoritative database and surface any errors
    const migrator = new Migrator(localPgPool.getPool());
    const migrationResult = await migrator.migrate();
    if (migrationResult && Array.isArray(migrationResult.errors) && migrationResult.errors.length > 0) {
      return res.status(500).json({
        success: false,
        code: 'MIGRATION_FAILED',
        error: `Database migration failed (${migrationResult.errors.length} error(s)): ${migrationResult.errors[0]?.error || 'unknown error'}`
      });
    }

    // Initialize default seed data if needed
    try {
      const serverModule = require('../server');
      if (typeof serverModule.initializeData === 'function') {
        await serverModule.initializeData();
      }
    } catch (e) {
      console.warn('⚠️ Note during data initialization in offline-mode:', e.message);
    }

    const io = req.app.get('io');
    if (io) {
      io.emit('database-status', { status: 'Connected', mode: 'local_postgresql' });
    }

    res.json({
      success: true,
      message: 'Local PostgreSQL authoritative engine is ready and active',
      mode: 'local_postgresql',
      redirect: '/'
    });
  } catch (error) {
    console.error('Error verifying local PostgreSQL:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/system/update-credentials - Retired Mode C pathway (Admin only)
router.post('/update-credentials', authenticateToken, requireAdmin, async (req, res) => {
  return res.status(410).json({
    success: false,
    code: 'QMS_MODE_C_RETIRED',
    error: 'Legacy Supabase service-role credential configuration (/api/system/update-credentials) has been eliminated. Use authenticated DPAPI enrollment via POST /api/sync/configure.'
  });
});

// Aliases for cloud sync configuration
router.post('/cloud-sync/configure', authenticateToken, requireAdmin, (req, res, next) => {
  const syncRouter = require('./sync');
  req.url = '/configure';
  syncRouter(req, res, next);
});

router.get('/cloud-sync/config', authenticateToken, requireAdmin, (req, res, next) => {
  const syncRouter = require('./sync');
  req.url = '/config';
  syncRouter(req, res, next);
});

module.exports = router;