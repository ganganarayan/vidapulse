'use strict';

/**
 * /api/mcp: the signed-in side of connecting an AI assistant (see mcp/oauth.js).
 *
 *   POST   /api/mcp/request          what is asking to connect
 *   POST   /api/mcp/decide           Allow or Cancel; returns where to go next
 *   GET    /api/mcp/connections      the user's connected assistants
 *   DELETE /api/mcp/connections/:id  disconnect one
 */

const express         = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const { getOAuth }    = require('../mcp/oauth');
const { pool }        = require('../config/database');
const logger          = require('../config/logger');

const router = express.Router();
router.use(requireAuth);

const expired = (res) => res.status(400).json({
  error  : 'request_expired',
  message: 'This connection request has expired. Start again from your assistant.',
});

router.post('/request', (req, res) => {
  const r = getOAuth().readRequest(req.body?.req);
  if (!r) return expired(res);
  return res.json({ client_name: r.name, returns_to: new URL(r.redirect_uri).host, email: req.user.email });
});

router.post('/decide', async (req, res, next) => {
  try {
    const oauth = getOAuth();
    const r = oauth.readRequest(req.body?.req);
    if (!r) return expired(res);
    if (req.body.allow !== true) return res.json({ redirect_to: oauth.deny(r) });
    if (req.user.impersonated) {
      return res.status(403).json({ error: 'impersonating', message: 'Leave the subscriber account first. Only its owner can connect an assistant.' });
    }
    const redirect_to = await oauth.approve(req.user.id, r);
    logger.info(`[mcp-oauth] user ${req.user.id} allowed ${r.name}`);
    return res.json({ redirect_to });
  } catch (err) { next(err); }
});

router.get('/connections', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, client_name, created_at, last_used_at
       FROM   mcp_connections
       WHERE  user_id = $1 AND access_hash IS NOT NULL AND refresh_expires_at > NOW()
       ORDER  BY created_at DESC`,
      [req.user.id]
    );
    return res.json({ url: getOAuth().resource, connections: rows });
  } catch (err) { next(err); }
});

router.delete('/connections/:id', async (req, res, next) => {
  try {
    const { rowCount } = await pool.query(
      `DELETE FROM mcp_connections WHERE id::text = $1 AND user_id = $2`,
      [req.params.id, req.user.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'not_found', message: 'That connection is already gone.' });
    return res.json({ ok: true });
  } catch (err) { next(err); }
});

module.exports = router;
