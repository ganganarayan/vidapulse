'use strict';

/**
 * OAuth 2.1 sign-in for the public MCP endpoint (/mcp).
 *
 * Flow: the assistant registers itself, sends the user to /oauth/authorize, the
 * user signs in to VidaPulse as usual and presses Allow on /connect-app, and the
 * assistant swaps the one-time code (PKCE S256) for tokens.
 *
 *   GET  /.well-known/oauth-protected-resource[/mcp]
 *   GET  /.well-known/oauth-authorization-server[/mcp]
 *   POST /oauth/register    a client_id is a signed description of the client,
 *                           so registering stores nothing
 *   GET  /oauth/authorize   checks the request, hands over to the app's page.
 *                           The session cookie is SameSite=strict and does not
 *                           arrive on this cross-site hop, so the page (same
 *                           site) does the signed-in part through /api/mcp.
 *   POST /oauth/token       authorization_code and refresh_token
 *
 * Tokens are random and stored as hashes (mcp_connections), so a connection can
 * be cut from the Integrations page at once.
 */

const express = require('express');
const crypto  = require('crypto');
const jwt     = require('jsonwebtoken');

const CODE_MINUTES    = 5;
const ACCESS_SECONDS  = 60 * 60;
const REFRESH_DAYS    = 60;
const REQUEST_MINUTES = 30;
const LOOPBACK        = new Set(['localhost', '127.0.0.1', '[::1]']);

const sha    = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const random = (prefix) => prefix + crypto.randomBytes(32).toString('base64url');
const str    = (v) => (typeof v === 'string' ? v : '');

function parseUrl(v) { try { return new URL(v); } catch { return null; } }

/** https anywhere, or http on the user's own machine. No fragment, no login in the address. */
function isAllowedRedirect(uri) {
  const u = str(uri).length <= 2000 && parseUrl(uri);
  if (!u || u.hash || u.username || u.password) return false;
  return u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.has(u.hostname));
}

/** Exact match, except that a program on the user's machine may change its port (RFC 8252). */
function redirectMatches(registered, given) {
  if (registered.includes(given)) return true;
  const g = parseUrl(given);
  if (!g || g.protocol !== 'http:' || !LOOPBACK.has(g.hostname)) return false;
  return registered.some((r) => {
    const u = parseUrl(r);
    return u && u.protocol === 'http:' && u.hostname === g.hostname
      && u.pathname === g.pathname && u.search === g.search;
  });
}

function withParams(uri, params) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  return u.toString();
}

/** @param deps {{ db, getJwtSecret:()=>string, appUrl:string, logger }} */
function createOAuth({ db, getJwtSecret, appUrl, logger }) {
  const base     = String(appUrl).replace(/\/+$/, '');
  const resource = `${base}/mcp`;

  // typ keeps these apart from login sessions; none carries the `sub` a login needs.
  const sign   = (typ, data, opts = {}) => jwt.sign({ ...data, typ }, getJwtSecret(), { algorithm: 'HS256', ...opts });
  const unsign = (typ, token) => {
    try {
      const p = jwt.verify(str(token), getJwtSecret(), { algorithms: ['HS256'] });
      return p.typ === typ ? p : null;
    } catch { return null; }
  };

  // ── used by /api/mcp (the signed-in side) ────────────────────────────────

  const readRequest = (token) => unsign('mcp_request', token);

  /** The user pressed Allow: store a one-time code, return where to send the browser. */
  async function approve(userId, request) {
    await db.query(
      `DELETE FROM mcp_connections WHERE user_id = $1 AND access_hash IS NULL AND code_expires_at < NOW()`,
      [userId]
    );
    const code = random('vpc_');
    await db.query(
      `INSERT INTO mcp_connections
         (user_id, client_name, client_hash, redirect_uri, code_hash, code_challenge, code_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW() + make_interval(mins => $7))`,
      [userId, request.name, request.client, request.redirect_uri, sha(code), request.challenge, CODE_MINUTES]
    );
    return withParams(request.redirect_uri, { code, state: request.state, iss: base });
  }

  const deny = (request) =>
    withParams(request.redirect_uri, { error: 'access_denied', state: request.state, iss: base });

  /** @returns {Promise<null|{id, user_id}>} the live connection behind an access token */
  async function findConnection(accessToken) {
    if (!str(accessToken).startsWith('vpa_')) return null;
    const { rows: [c] } = await db.query(
      `UPDATE mcp_connections SET last_used_at = NOW()
       WHERE  access_hash = $1 AND access_expires_at > NOW()
       RETURNING id, user_id`,
      [sha(accessToken)]
    );
    return c || null;
  }

  // ── public endpoints ─────────────────────────────────────────────────────

  const router = express.Router();
  const bad = (res, error, description, status = 400) =>
    res.status(status).json({ error, error_description: description });

  router.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (_req, res) => {
    res.json({
      resource,
      resource_name           : 'VidaPulse',
      authorization_servers   : [base],
      bearer_methods_supported: ['header'],
      scopes_supported        : ['vidapulse'],
    });
  });

  router.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp'], (_req, res) => {
    res.json({
      issuer                                        : base,
      authorization_endpoint                        : `${base}/oauth/authorize`,
      token_endpoint                                : `${base}/oauth/token`,
      registration_endpoint                         : `${base}/oauth/register`,
      response_types_supported                      : ['code'],
      grant_types_supported                         : ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported              : ['S256'],
      token_endpoint_auth_methods_supported         : ['none'],
      scopes_supported                              : ['vidapulse'],
      authorization_response_iss_parameter_supported: true,
    });
  });

  router.post('/oauth/register', (req, res) => {
    const uris = req.body?.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > 5 || !uris.every(isAllowedRedirect)) {
      return bad(res, 'invalid_redirect_uri', 'redirect_uris must hold 1 to 5 https (or localhost) addresses');
    }
    const name = str(req.body.client_name).replace(/[^\p{L}\p{N} ._()-]/gu, '').trim().slice(0, 60) || 'An AI assistant';
    return res.status(201).set('Cache-Control', 'no-store').json({
      client_id                 : sign('mcp_client', { name, redirect_uris: uris }),
      client_name               : name,
      redirect_uris             : uris,
      grant_types               : ['authorization_code', 'refresh_token'],
      response_types            : ['code'],
      token_endpoint_auth_method: 'none',
    });
  });

  router.get('/oauth/authorize', (req, res) => {
    const q      = req.query;
    const client = unsign('mcp_client', q.client_id);
    const uri    = str(q.redirect_uri);
    // Never redirect to an address this client did not register.
    if (!client || !redirectMatches(client.redirect_uris, uri)) {
      return res.status(400).type('text/plain')
        .send('This connection request is not valid. Remove VidaPulse from your assistant and add it again.');
    }
    const refuse = (error, description) =>
      res.redirect(302, withParams(uri, { error, error_description: description, state: str(q.state), iss: base }));

    if (q.response_type !== 'code') return refuse('unsupported_response_type', 'Only code is supported');
    if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(str(q.code_challenge))) {
      return refuse('invalid_request', 'PKCE with S256 is required');
    }
    if (q.resource && str(q.resource).replace(/\/+$/, '') !== resource) {
      return refuse('invalid_target', `The only resource here is ${resource}`);
    }
    const request = sign('mcp_request', {
      name        : client.name,
      client      : sha(q.client_id),
      redirect_uri: uri,
      state       : str(q.state).slice(0, 2000),
      challenge   : q.code_challenge,
    }, { expiresIn: REQUEST_MINUTES * 60 });
    return res.set('Cache-Control', 'no-store').redirect(302, `${base}/connect-app?req=${encodeURIComponent(request)}`);
  });

  router.post('/oauth/token', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const b = req.body || {};
    try {
      const access  = random('vpa_');
      const refresh = random('vpr_');
      let row;

      if (b.grant_type === 'authorization_code') {
        // Taking the code out first makes it single use, whatever happens next.
        const { rows: [c] } = await db.query(
          `UPDATE mcp_connections SET code_hash = NULL
           WHERE  code_hash = $1 AND code_expires_at > NOW()
           RETURNING id, client_hash, redirect_uri, code_challenge`,
          [sha(str(b.code))]
        );
        const challenge = crypto.createHash('sha256').update(str(b.code_verifier)).digest('base64url');
        if (!c || c.client_hash !== sha(str(b.client_id)) || c.redirect_uri !== b.redirect_uri || c.code_challenge !== challenge) {
          return bad(res, 'invalid_grant', 'The code is not valid or has expired');
        }
        ({ rows: [row] } = await db.query(
          `UPDATE mcp_connections
           SET    access_hash = $2, access_expires_at = NOW() + make_interval(secs => $3),
                  refresh_hash = $4, refresh_expires_at = NOW() + make_interval(days => $5)
           WHERE  id = $1
           RETURNING id`,
          [c.id, sha(access), ACCESS_SECONDS, sha(refresh), REFRESH_DAYS]
        ));
      } else if (b.grant_type === 'refresh_token') {
        ({ rows: [row] } = await db.query(
          `UPDATE mcp_connections
           SET    access_hash = $2, access_expires_at = NOW() + make_interval(secs => $3),
                  prev_refresh_hash = refresh_hash, prev_refresh_until = NOW() + INTERVAL '5 minutes',
                  refresh_hash = $4, refresh_expires_at = NOW() + make_interval(days => $5)
           WHERE  client_hash = $6 AND refresh_expires_at > NOW()
             AND  (refresh_hash = $1 OR (prev_refresh_hash = $1 AND prev_refresh_until > NOW()))
           RETURNING id`,
          [sha(str(b.refresh_token)), sha(access), ACCESS_SECONDS, sha(refresh), REFRESH_DAYS, sha(str(b.client_id))]
        ));
      } else {
        return bad(res, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
      }

      if (!row) return bad(res, 'invalid_grant', 'This connection has ended. Connect again.');
      return res.json({
        access_token: access, token_type: 'Bearer', expires_in: ACCESS_SECONDS,
        refresh_token: refresh, scope: 'vidapulse',
      });
    } catch (err) {
      logger.error(`[mcp-oauth] token request failed: ${err.message}`);
      return bad(res, 'server_error', 'Please try again', 500);
    }
  });

  return {
    router, readRequest, approve, deny, findConnection, resource,
    metadataUrl: `${base}/.well-known/oauth-protected-resource/mcp`,
  };
}

let shared = null;
/** The app's own instance (tests build theirs with createOAuth). */
function getOAuth() {
  if (!shared) {
    const env = require('../config/env');
    shared = createOAuth({
      db          : require('../config/database').pool,
      getJwtSecret: () => env.JWT_SECRET,
      appUrl      : env.APP_URL,
      logger      : require('../config/logger'),
    });
  }
  return shared;
}

module.exports = { createOAuth, getOAuth };
