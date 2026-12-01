const express = require('express');
const router = express.Router();
const dal = require('../config/dal');

// GET /api/activities - Get all activities
router.get('/', async (req, res) => {
  try {
    const { limit = 50 } = req.query;
    const activities = await dal.getActivities(limit);
    res.json(activities);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;