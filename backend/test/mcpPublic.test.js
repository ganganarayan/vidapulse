'use strict';

/**
 * Tests for the public MCP endpoint: OAuth sign-in (mcp/oauth.js) and the tools
 * that go through the app's own API (mcp/moreTools.js). The db is a stub that
 * plays the mcp_connections table.
 */

process.env.APP_URL      = process.env.APP_URL      || 'https://app.example.test';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://stub:stub@127.0.0.1:1/stub';
process.env.LOG_LEVEL    = 'error';

const { test, before, after, beforeEach } = require('node:test');
const assert  = require('node:assert/strict');
const crypto  = require('crypto');
const express = require('express');
const { createOAuth }           = require('../src/mcp/oauth');
const { createPublicMcpRouter } = require('../src/mcp');

const APP   = 'https://app.example.test';
const BACK  = 'https://claude.ai/api/mcp/auth_callback';
const VIDEO = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

let rows = [];
let plan = 'starter';
let calls = [];
const live = (t) => t && t > Date.now();

const db = {
  async query(sql, p) {
    if (sql.includes('DELETE FROM mcp_connections')) return { rows: [] };
    if (sql.includes('INSERT INTO mcp_connections')) {
      rows.push({ id: `c${rows.length}`, user_id: p[0], client_hash: p[2], redirect_uri: p[3], code_hash: p[4], code_challenge: p[5], code_until: Date.now() + 1000 });
      return { rows: [] };
    }
    if (sql.includes('SET code_hash = NULL')) {
      const r = rows.find((x) => x.code_hash === p[0] && live(x.code_until));
      if (r) r.code_hash = null;
      return { rows: r ? [r] : [] };
    }
    if (sql.includes('prev_refresh_hash = refresh_hash')) {
      const r = rows.find((x) => x.client_hash === p[5] && (x.refresh_hash === p[0] || x.prev === p[0]));
      if (r) Object.assign(r, { prev: r.refresh_hash, access_hash: p[1], refresh_hash: p[3] });
      return { rows: r ? [r] : [] };
    }
    if (sql.includes('SET    access_hash')) {
      const r = rows.find((x) => x.id === p[0]);
      Object.assign(r, { access_hash: p[1], refresh_hash: p[3] });
      return { rows: [r] };
    }
    if (sql.includes('last_used_at = NOW()')) return { rows: rows.filter((x) => x.access_hash === p[0]) };
    if (sql.includes('FROM   users u')) return { rows: [{ id: p[0], is_active: true, plan_expires_at: null, plan }] };
    if (sql.includes('FROM   videos v')) return { rows: p[0] === VIDEO ? [{ id: VIDEO, title: 'VSL' }] : [] };
    throw new Error('unexpected query: ' + sql.slice(0, 60));
  },
};

const oauth = createOAuth({ db, getJwtSecret: () => 'test-secret', appUrl: APP, logger: quiet });
let reply = { status: 200, body: {} };
let server, base;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(oauth.router);
  app.use('/mcp', createPublicMcpRouter({
    db, oauth, logger: quiet, appUrl: APP,
    callApi: async (user, method, path, body) => { calls.push({ user: user.id, method, path, body }); return reply; },
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => { rows = []; calls = []; plan = 'starter'; reply = { status: 200, body: {} }; });

const verifier  = 'v'.repeat(43);
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

async function register(uris = [BACK]) {
  const res = await fetch(`${base}/oauth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude <b>', redirect_uris: uris }),
  });
  return { status: res.status, json: await res.json() };
}
const authorize = (q) => fetch(`${base}/oauth/authorize?${new URLSearchParams({
  response_type: 'code', redirect_uri: BACK, state: 's1', code_challenge: challenge, code_challenge_method: 'S256', ...q,
})}`, { redirect: 'manual' });
async function token(body) {
  const res = await fetch(`${base}/oauth/token`, { method: 'POST', body: new URLSearchParams(body) });
  return { status: res.status, json: await res.json() };
}
/** The whole flow up to a one-time code. */
async function getCode(userId = 'u1') {
  const client_id = (await register()).json.client_id;
  const to = new URL((await authorize({ client_id })).headers.get('location'));
  assert.equal(to.origin + to.pathname, `${APP}/connect-app`);
  const request = oauth.readRequest(to.searchParams.get('req'));
  const back = new URL(await oauth.approve(userId, request));
  assert.equal(back.origin + back.pathname, BACK);
  assert.equal(back.searchParams.get('state'), 's1');
  return { client_id, code: back.searchParams.get('code') };
}
async function connect() {
  const { client_id, code } = await getCode();
  const r = await token({ grant_type: 'authorization_code', code, client_id, redirect_uri: BACK, code_verifier: verifier });
  assert.equal(r.status, 200);
  return { client_id, ...r.json };
}
async function rpc(access, method, params) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(access ? { authorization: `Bearer ${access}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: res.status, auth: res.headers.get('www-authenticate'), json: await res.json() };
}
async function call(access, name, args = {}) {
  const r = (await rpc(access, 'tools/call', { name, arguments: args })).json.result;
  let data = r.content[0].text;
  try { data = JSON.parse(data); } catch { /* the SDK's own validation text */ }
  return { isError: !!r.isError, data };
}

// ── sign-in ────────────────────────────────────────────────────────────────

test('without a token: 401 that points at the sign-in description', async () => {
  const r = await rpc(null, 'tools/list');
  assert.equal(r.status, 401);
  assert.match(r.auth, /resource_metadata="https:\/\/app\.example\.test\/\.well-known\/oauth-protected-resource\/mcp"/);
  const meta = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(meta.resource, `${APP}/mcp`);
  const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.token_endpoint, `${APP}/oauth/token`);
});

test('registration takes https and localhost addresses only, and cleans the name', async () => {
  for (const uri of ['http://evil.test/x', 'javascript:alert(1)', 'https://a.test/#x', 'nonsense']) {
    assert.equal((await register([uri])).status, 400, uri);
  }
  const r = await register(['http://localhost:4000/callback']);
  assert.equal(r.status, 201);
  assert.equal(r.json.client_name, 'Claude b');
});

test('authorize never redirects to an address that was not registered', async () => {
  const { client_id } = (await register()).json;
  const r = await authorize({ client_id, redirect_uri: 'https://evil.test/cb' });
  assert.equal(r.status, 400);
  assert.equal((await authorize({ client_id: 'made-up' })).status, 400);
});

test('a program on the same machine may change its port, a website may not', async () => {
  const local = (await register(['http://localhost:4000/callback'])).json.client_id;
  assert.equal((await authorize({ client_id: local, redirect_uri: 'http://localhost:5555/callback' })).status, 302);
  assert.equal((await authorize({ client_id: local, redirect_uri: 'http://localhost:5555/other' })).status, 400);
});

test('authorize requires PKCE and this resource', async () => {
  const { client_id } = (await register()).json;
  const noPkce = await authorize({ client_id, code_challenge_method: 'plain' });
  assert.match(noPkce.headers.get('location'), /^https:\/\/claude\.ai\/.*error=invalid_request/);
  const wrong = await authorize({ client_id, resource: 'https://other.test/mcp' });
  assert.match(wrong.headers.get('location'), /error=invalid_target/);
});

test('a client id or a request is not accepted in place of the other', async () => {
  const { client_id } = (await register()).json;
  assert.equal(oauth.readRequest(client_id), null);
  const req = new URL((await authorize({ client_id })).headers.get('location')).searchParams.get('req');
  assert.equal((await authorize({ client_id: req })).status, 400);
});

test('the code works once, and only with the right verifier, client and address', async () => {
  const good = async () => ({ grant_type: 'authorization_code', redirect_uri: BACK, code_verifier: verifier, ...(await getCode()) });
  assert.equal((await token({ ...(await good()), code_verifier: 'x'.repeat(43) })).json.error, 'invalid_grant');
  assert.equal((await token({ ...(await good()), client_id: 'other' })).json.error, 'invalid_grant');
  assert.equal((await token({ ...(await good()), redirect_uri: 'https://evil.test/' })).json.error, 'invalid_grant');
  const body = await good();
  assert.equal((await token(body)).status, 200);
  assert.equal((await token(body)).json.error, 'invalid_grant');
});

test('refresh gives new tokens, and the old access token stops', async () => {
  const c = await connect();
  const r = await token({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.client_id });
  assert.equal(r.status, 200);
  assert.equal((await rpc(c.access_token, 'tools/list')).status, 401);
  assert.equal((await rpc(r.json.access_token, 'tools/list')).status, 200);
  assert.equal((await token({ grant_type: 'refresh_token', refresh_token: 'nope', client_id: c.client_id })).json.error, 'invalid_grant');
});

test('no code or token is stored in readable form', async () => {
  const c = await connect();
  const stored = JSON.stringify(rows);
  assert.ok(!stored.includes(c.access_token) && !stored.includes(c.refresh_token));
});

// ── tools ──────────────────────────────────────────────────────────────────

test('calls run as the user who pressed Allow', async () => {
  const { access_token } = await connect();
  reply.body = { video: { id: VIDEO, title: 'New' } };
  await call(access_token, 'rename_video', { video_id: VIDEO, title: 'New', confirm: true });
  assert.deepEqual(calls, [{ user: 'u1', method: 'PATCH', path: `/videos/${VIDEO}`, body: { title: 'New' } }]);
});

test('a video of someone else is not found, and nothing is called', async () => {
  const { access_token } = await connect();
  for (const [name, args] of [['get_player_settings', {}], ['get_daily_stats', { metric: 'plays' }], ['archive_video', { archive: true, confirm: true }]]) {
    const r = await call(access_token, name, { video_id: OTHER, ...args });
    assert.equal(r.data.error, 'not_found', name);
  }
  assert.equal(calls.length, 0);
});

test('every change is only a preview without confirm', async () => {
  plan = 'pro';
  const { access_token } = await connect();
  const changes = [
    ['rename_video', { video_id: VIDEO, title: 'N' }],
    ['archive_video', { video_id: VIDEO, archive: true }],
    ['update_player_settings', { video_id: VIDEO, settings: { loop: true } }],
    ['create_cta_link', { cta_name: 'Buy', destination_url: 'https://a.test' }],
  ];
  for (const [name, args] of changes) assert.equal((await call(access_token, name, args)).data.preview, true, name);
  assert.ok(calls.every((c) => c.method === 'GET'));
});

test('plan limits hold where the dashboard page used to do the check', async () => {
  plan = 'free';
  const { access_token } = await connect();
  const need = async (name, args) => (await call(access_token, name, { video_id: VIDEO, ...args })).data.required_plan;
  assert.equal(await need('get_breakdown', { by: 'country' }), 'starter');
  assert.equal(await need('get_breakdown', { by: 'utm_campaign' }), 'pro');
  assert.equal(await need('get_daily_stats', { metric: 'avg_watch' }), 'starter');
  assert.equal(await need('get_insights', {}), 'pro');
  assert.equal(calls.length, 0);
  reply.body = { total: 1, data: [{ label: 'a.test', count: 1, pct: 100 }] };
  assert.equal((await call(access_token, 'get_breakdown', { video_id: VIDEO, by: 'domain' })).isError, false);
});

test('an error of the app reaches the assistant', async () => {
  const { access_token } = await connect();
  reply = { status: 403, body: { error: 'archive_limit' } };
  const r = await call(access_token, 'archive_video', { video_id: VIDEO, archive: true, confirm: true });
  assert.equal(r.isError, true);
  assert.equal(r.data.error, 'archive_limit');
});
