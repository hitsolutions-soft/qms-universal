/**
 * Single DAL Routing Entry Point
 *
 * Routes all operational queue management operations to the authoritative
 * local PostgreSQL database via `localDAL`.
 */

const localDAL = require('./localDAL');

module.exports = localDAL;
module.exports.normalizeRow = localDAL.normalizeRow;
module.exports.LocalDAL = localDAL.LocalDAL;
