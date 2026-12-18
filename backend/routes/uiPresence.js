'use strict';

/**
 * POST /api/ui-presence
 *
 * Pulse from an open QMS window (server Electron window or LAN client) so Head Office
 * can show Dispenser UI activity separately from server connectivity.
 *
 * Body: { clientId, surface, closing? }. Accepts application/json (fetch pulses) and
 * text/plain (navigator.sendBeacon on window close, which cannot send JSON
 * cross-origin). Carries no credentials or PII; the in-memory registry is bounded.
 */

const express = require('express');
const uiPresenceTracker = require('../services/uiPresenceTracker');

const router = express.Router();

router.post('/', express.text({ type: 'text/plain', limit: '2kb' }), (req, res) => {
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (_) {
      return res.status(400).json({ success: false, error: 'Invalid presence payload' });
    }
  }
  if (!body || typeof body !== 'object') {
    return res.status(400).json({ success: false, error: 'Invalid presence payload' });
  }
  const accepted = uiPresenceTracker.recordPresence({
    clientId: body.clientId,
    surface: body.surface,
    closing: body.closing === true
  });
  if (!accepted) {
    return res.status(400).json({ success: false, error: 'Invalid clientId' });
  }
  return res.json({ success: true, pulseMs: uiPresenceTracker.UI_PRESENCE_PULSE_MS });
});

module.exports = router;
