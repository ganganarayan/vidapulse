'use strict';

/**
 * Contact Webhook Sender — V2
 *
 * Fires a POST request with JSON body to the admin-configured webhook URL.
 *
 * Request format:
 *   POST <webhook_url>[?api_token=…]
 *   Content-Type: application/json
 *   Body (HYBRID — standard fields flat, custom fields "contact."-prefixed): {
 *     contact_name,           ← standard, flat (required by Divine Leads)
 *     contact_email,          ← standard, flat (required)
 *     contact_phone,          ← standard, flat (optional)
 *     "contact.contact_plan", ← custom, prefixed
 *     "contact.event_type",   ← custom, prefixed
 *   }
 *
 * ── Failure behaviour ─────────────────────────────────────────────────────
 *   1. On any HTTP error or timeout:
 *      a. Log entry marked 'failed'
 *      b. webhook_settings.contact_webhook_paused → TRUE (with reason + timestamp)
 *      c. Notification webhook fired immediately (fire-and-forget, no retry)
 *
 *   2. While paused, new events are NOT dropped — they are INSERT-ed into
 *      contact_webhook_log with status = 'queued' so nothing is lost.
 *
 *   3. Admin resolves via /api/admin/contact-webhook/resend-queued:
 *      a. Clears the pause flag
 *      b. Re-fires every queued entry in chronological order
 *      c. If any entry fails again → re-pauses, stops, fires notification again
 *
 * ── Notification webhook ──────────────────────────────────────────────────
 *   Fires to webhook_settings.notification_webhook_url (different automation).
 *   Sends: event_type='webhook_failure_alert', error_message, failed_event_type,
 *          queued_count, api_token (if set).
 *   No retry on the notification webhook — it's best-effort.
 *
 * ── Exports ──────────────────────────────────────────────────────────────
 *   fireContactWebhook(userId, eventKey)  — called by auth routes + behavioral events
 *   resendQueuedWebhooks()               — called by admin "resend" action
 *   getContactWebhookStatus()            — returns { paused, paused_at, paused_reason, queued_count }
 */

const { pool } = require('../config/database');
const logger   = require('../config/logger');
const { live } = require('./keySwitch');
const { buildEnvelope, buildSampleEnvelope } = require('../events/envelope');

const HTTP_TIMEOUT_MS = 10_000;

// ─────────────────────────────────────────────────────────────────────────
// PUBLIC API
// ─────────────────────────────────────────────────────────────────────────

/**
 * Fire a contact webhook for a user event.
 * Always resolves (never rejects). Non-blocking — caller should not await.
 *
 * @param {string} userId    - User UUID
 * @param {string} eventKey  - Event key (becomes contact.event_type in payload)
 * @param {Object} [extraFields={}] - Additional dot-key custom fields to include.
 *   e.g. { pass_reset_link: 'https://...' } → "contact.pass_reset_link" in body
 */
async function fireContactWebhook(userId, eventKey, extraFields = {}) {
  try {
    const settings = await _loadSettings();
    if (!settings || !settings.is_active || !settings.webhook_url) return;

    // Fire immediately for every event — no global pause/queue governor.
    // A failure does NOT block other events; the entry is just logged as
    // 'failed' (pending retry) by _fireAndLog.

    // ── Load user, build params, fire ─────────────────────────────────
    const user = await _loadUser(userId);
    if (!user) {
      logger.warn(`[contactWebhook] User ${userId} not found — skipping ${eventKey}`);
      return;
    }

    await _fireAndLog(userId, eventKey, user, settings, extraFields);

  } catch (err) {
    logger.error(`[contactWebhook] Unexpected error for ${eventKey} user=${userId}: ${err.message}`);
  }
}

/**
 * Unpauses the webhook and re-fires every queued entry in order.
 * Returns { sent, failed, total, nowPaused }.
 * Never rejects.
 */
async function resendQueuedWebhooks() {
  try {
    // Unpause
    await pool.query(
      `UPDATE webhook_settings
       SET contact_webhook_paused        = FALSE,
           contact_webhook_paused_at     = NULL,
           contact_webhook_paused_reason = NULL`
    );

    const settings = await _loadSettings();
    if (!settings?.webhook_url) {
      return { sent: 0, failed: 0, total: 0, nowPaused: false };
    }

    // Load all queued entries ordered oldest-first
    const { rows: queued } = await pool.query(
      `SELECT * FROM contact_webhook_log WHERE status = 'queued' ORDER BY sent_at ASC`
    );

    let sent = 0, failed = 0;

    for (const entry of queued) {
      // Re-check pause state — a failure mid-loop re-pauses immediately
      const { rows: [fresh] } = await pool.query(
        `SELECT contact_webhook_paused FROM webhook_settings LIMIT 1`
      );
      if (fresh?.contact_webhook_paused) {
        logger.warn('[contactWebhook] Re-paused during resend — stopping');
        break;
      }

      const user = entry.user_id ? await _loadUser(entry.user_id) : null;
      const logParams = user
        ? _buildLogParams(user, entry.event_key, settings)
        : (typeof entry.params_sent === 'object' ? entry.params_sent : {});

      const bodyParams = _buildBody(logParams);
      const finalUrl   = _buildUrl(entry.url_sent_to || settings.webhook_url, settings.api_token);
      const { ok, statusCode, responseBody, errorMessage } = await _doPost(finalUrl, bodyParams);

      await pool.query(
        `UPDATE contact_webhook_log
         SET status          = $1,
             response_status = $2,
             response_body   = $3,
             error_message   = $4,
             response_at     = NOW()
         WHERE id = $5`,
        [ok ? 'sent' : 'failed', statusCode, _truncate(responseBody, 1000), errorMessage, entry.id]
      );

      if (ok) {
        sent++;
        logger.info(`[contactWebhook] Resent log_id=${entry.id} event=${entry.event_key}`);
      } else {
        failed++;
        logger.warn(`[contactWebhook] Resend failed log_id=${entry.id}: ${errorMessage}`);
        await _pauseWebhook(`Re-fire failed: ${errorMessage || `HTTP ${statusCode}`}`);
        await _fireNotificationWebhook(settings, entry.event_key, errorMessage, user?.email || logParams.contact_email || null);
        break;
      }
    }

    const { rows: [finalSettings] } = await pool.query(
      `SELECT contact_webhook_paused FROM webhook_settings LIMIT 1`
    );

    return { sent, failed, total: queued.length, nowPaused: !!finalSettings?.contact_webhook_paused };

  } catch (err) {
    logger.error(`[contactWebhook] resendQueuedWebhooks error: ${err.message}`);
    return { sent: 0, failed: 0, total: 0, nowPaused: false, error: err.message };
  }
}

/**
 * Just unpause without resending queued entries.
 */
async function unpauseWebhook() {
  await pool.query(
    `UPDATE webhook_settings
     SET contact_webhook_paused        = FALSE,
         contact_webhook_paused_at     = NULL,
         contact_webhook_paused_reason = NULL`
  );
}

/**
 * Returns current pause state, queued count, and failed count.
 * @returns {{ paused: boolean, paused_at: string|null, paused_reason: string|null, queued_count: number, failed_count: number }}
 */
async function getContactWebhookStatus() {
  const [settingsRes, queuedRes, failedRes] = await Promise.all([
    pool.query(`SELECT contact_webhook_paused, contact_webhook_paused_at, contact_webhook_paused_reason FROM webhook_settings LIMIT 1`),
    pool.query(`SELECT COUNT(*)::int AS cnt FROM contact_webhook_log WHERE status = 'queued'`),
    pool.query(`SELECT COUNT(*)::int AS cnt FROM contact_webhook_log WHERE status = 'failed' AND event_key NOT IN ('webhook_failure_alert','create_user_received')`),
  ]);
  const s = settingsRes.rows[0] ?? {};
  return {
    paused       : s.contact_webhook_paused        ?? false,
    paused_at    : s.contact_webhook_paused_at     ?? null,
    paused_reason: s.contact_webhook_paused_reason ?? null,
    queued_count : queuedRes.rows[0]?.cnt          ?? 0,
    failed_count : failedRes.rows[0]?.cnt          ?? 0,
  };
}

/**
 * Re-fires every entry currently marked 'failed', in chronological order.
 * Unlike resendQueuedWebhooks, this does NOT auto-pause on failure —
 * it's a manual recovery action and tries all entries regardless.
 * Returns { sent, failed, total }.
 * Never rejects.
 */
async function resendFailedWebhooks() {
  try {
    const settings = await _loadSettings();
    if (!settings?.webhook_url) {
      return { sent: 0, failed: 0, total: 0 };
    }

    const { rows: entries } = await pool.query(
      `SELECT * FROM contact_webhook_log
        WHERE status = 'failed' AND event_key NOT IN ('webhook_failure_alert','create_user_received')
        ORDER BY sent_at ASC`
    );

    let sent = 0, failed = 0;

    for (const entry of entries) {
      const user = entry.user_id ? await _loadUser(entry.user_id) : null;
      const logParams = user
        ? _buildLogParams(user, entry.event_key, settings)
        : (typeof entry.params_sent === 'object' ? entry.params_sent : {});

      const bodyParams = _buildBody(logParams);
      const finalUrl   = _buildUrl(entry.url_sent_to || settings.webhook_url, settings.api_token);
      const { ok, statusCode, responseBody, errorMessage } = await _doPost(finalUrl, bodyParams);

      await pool.query(
        `UPDATE contact_webhook_log
         SET status          = $1,
             response_status = $2,
             response_body   = $3,
             error_message   = $4,
             response_at     = NOW()
         WHERE id = $5`,
        [ok ? 'sent' : 'failed', statusCode, _truncate(responseBody, 1000), errorMessage, entry.id]
      );

      if (ok) {
        sent++;
        logger.info(`[contactWebhook] Resent failed log_id=${entry.id} event=${entry.event_key}`);
      } else {
        failed++;
        logger.warn(`[contactWebhook] Resend-failed FAILED log_id=${entry.id}: ${errorMessage}`);
        // No auto-pause — manual action, continue through remaining entries
      }
    }

    return { sent, failed, total: entries.length };

  } catch (err) {
    logger.error(`[contactWebhook] resendFailedWebhooks error: ${err.message}`);
    return { sent: 0, failed: 0, total: 0, error: err.message };
  }
}

// ─────────────────────────────────────────────────────────────────────────
// CORE FIRE LOGIC
// ─────────────────────────────────────────────────────────────────────────

async function _fireAndLog(userId, eventKey, user, settings, extraFields = {}) {
  const logParams  = _buildLogParams(user, eventKey, settings, extraFields);
  const bodyParams = _buildBody(logParams);
  const finalUrl   = _buildUrl(settings.webhook_url, settings.api_token);
  const t0 = Date.now();

  const { ok, statusCode, responseBody, errorMessage } = await _doPost(finalUrl, bodyParams);
  const ms = Date.now() - t0;

  await _insertLog({
    eventKey, userId,
    urlSentTo     : settings.webhook_url,
    paramsSent    : logParams,
    status        : ok ? 'sent' : 'failed',
    responseStatus: statusCode,
    responseBody  : responseBody ? _truncate(responseBody, 1000) : null,
    errorMessage,
  });

  if (ok) {
    logger.info(`[contactWebhook] ✓ ${eventKey} → ${statusCode} (${ms}ms) user=${userId}`);
  } else {
    // Do NOT pause the pipeline. The entry is already logged as 'failed'
    // (pending retry); subsequent webhooks keep firing. Still alert admin.
    logger.warn(`[contactWebhook] ✗ ${eventKey} → ${errorMessage} user=${userId} (left failed/pending)`);
    await _fireNotificationWebhook(settings, eventKey, errorMessage || `HTTP ${statusCode}`, user?.email || logParams.contact_email || null);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// NOTIFICATION WEBHOOK
// ─────────────────────────────────────────────────────────────────────────

async function _fireNotificationWebhook(settings, failedEventKey, errorMessage, affectedEmail = null) {
  if (!settings.notification_webhook_url) return;

  try {
    const { rows: [countRow] } = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM contact_webhook_log WHERE status = 'queued'`
    );
    const queuedCount = countRow?.cnt ?? 0;

    const body = {
      // Contact identity first so the CRM matches/updates the affected contact.
      contact_email                : affectedEmail || undefined,
      'contact.event_type'         : 'webhook_failure_alert',
      'contact.failed_event_type'  : failedEventKey || '',
      'contact.error_message'      : _truncate(errorMessage, 200) || 'Unknown error',
      'contact.queued_count'       : queuedCount,
    };

    const finalUrl = _buildUrl(settings.notification_webhook_url, settings.api_token);
    const { ok, statusCode, responseBody, errorMessage: errMsg } = await _doPost(finalUrl, body);
    // Log every notification fire to the unified Contact Webhook Log.
    await _insertLog({
      eventKey      : 'webhook_failure_alert',
      userId        : null,
      urlSentTo     : settings.notification_webhook_url,
      paramsSent    : body,
      status        : ok ? 'sent' : 'failed',
      responseStatus: statusCode,
      responseBody  : responseBody ? _truncate(responseBody, 1000) : null,
      errorMessage  : ok ? null : errMsg,
    }).catch(e => logger.warn(`[contactWebhook] notification log insert failed: ${e.message}`));
    if (ok) {
      logger.info(`[contactWebhook] Notification webhook fired → ${statusCode}`);
    } else {
      logger.warn(`[contactWebhook] Notification webhook failed → ${statusCode}`);
    }
  } catch (err) {
    logger.error(`[contactWebhook] Notification webhook error: ${err.message}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// HTTP
// ─────────────────────────────────────────────────────────────────────────

/**
 * POST bodyParams as JSON to finalUrl.
 * finalUrl should already include ?api_token=… if required.
 */
async function _doPost(finalUrl, bodyParams) {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);

  try {
    const response = await fetch(finalUrl, {
      method : 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent'  : 'VidaPulse-ContactWebhook/1.0',
        'Accept'      : 'application/json',
      },
      body  : JSON.stringify(bodyParams),
      signal: controller.signal,
    });
    const responseBody = await response.text().catch(() => '');
    const ok           = response.ok;
    const errorMessage = ok ? null : `HTTP ${response.status}: ${_truncate(responseBody, 300)}`;
    return { ok, statusCode: response.status, responseBody, errorMessage };
  } catch (fetchErr) {
    const isTimeout = controller.signal.aborted;
    // Build a descriptive error message distinguishing timeout from connection errors
    const errorMessage = isTimeout
      ? `Timeout — no response within ${HTTP_TIMEOUT_MS / 1000}s`
      : `Network error — ${fetchErr.cause?.message || fetchErr.message}`;
    return { ok: false, statusCode: 0, responseBody: null, errorMessage };
  } finally {
    clearTimeout(tid);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// DB HELPERS
// ─────────────────────────────────────────────────────────────────────────

async function _loadSettings() {
  const { rows: [s] } = await pool.query(
    `SELECT webhook_url, api_token, notification_webhook_url,
            is_active, contact_webhook_paused
     FROM webhook_settings LIMIT 1`
  );
  return s ? { ...s, api_token: live(s.api_token) } : null;
}

async function _loadUser(userId) {
  const { rows: [u] } = await pool.query(
    `SELECT u.id, u.name, u.email, u.phone, p.name AS plan
     FROM   users u JOIN plans p ON p.id = u.plan_id
     WHERE  u.id = $1`,
    [userId]
  );
  return u ?? null;
}

async function _pauseWebhook(reason) {
  await pool.query(
    `UPDATE webhook_settings
     SET contact_webhook_paused        = TRUE,
         contact_webhook_paused_at     = NOW(),
         contact_webhook_paused_reason = $1`,
    [_truncate(reason, 500)]
  );
  logger.warn(`[contactWebhook] Webhook PAUSED — reason: ${reason}`);
}

async function _insertLog({ eventKey, userId, urlSentTo, paramsSent, status,
                            responseStatus = null, responseBody = null, errorMessage = null }) {
  await pool.query(
    `INSERT INTO contact_webhook_log
       (event_key, user_id, url_sent_to, params_sent,
        status, response_status, response_body, error_message,
        sent_at, response_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), $9)`,
    [
      eventKey,
      userId ?? null,
      urlSentTo,
      JSON.stringify(paramsSent),
      status,
      responseStatus,
      responseBody,
      errorMessage,
      status === 'queued' ? null : new Date(),
    ]
  );
}

// ─────────────────────────────────────────────────────────────────────────
// PARAM BUILDERS
// ─────────────────────────────────────────────────────────────────────────

function _buildLogParams(user, eventKey, settings, extraFields = {}) {
  const planName = user.plan === 'admin_lifetime' ? 'pro' : (user.plan || 'free');
  return {
    contact_name : user.name  || '',
    contact_email: user.email || '',
    ...(user.phone ? { contact_phone: user.phone } : {}),
    // Stable VidaPulse user UUID → sent as "contact.contact_id" so the CRM can
    // match/update a contact by id (survives email changes).
    ...(user.id ? { contact_id: user.id } : {}),
    contact_plan : planName,
    event_type   : eventKey,
    ...extraFields,
    ...(settings?.api_token ? { api_token: '[redacted]' } : {}),
  };
}

/**
 * Build the endpoint URL, appending api_token as a query param only if set.
 * All other payload fields go in the POST JSON body — not the URL.
 */
function _buildUrl(baseUrl, apiToken) {
  if (!apiToken) return baseUrl;
  const sep = baseUrl.includes('?') ? '&' : '?';
  return `${baseUrl}${sep}api_token=${encodeURIComponent(apiToken)}`;
}

/**
 * Build the POST JSON body for Divine Leads (and compatible CRMs).
 *
 * Standard contact fields go at the top level (contact_name, contact_email,
 * contact_phone). Custom fields use dot-key notation so the CRM maps them
 * correctly: the JSON key is literally "contact.event_type" (a string with
 * a dot), not a nested object.
 *
 * Result shape:
 *   {
 *     "contact_name":         "...",
 *     "contact_email":        "...",
 *     "contact_phone":        "...",   (omitted when absent)
 *     "contact.contact_plan": "free",
 *     "contact.event_type":   "user_signed_up"
 *   }
 */
function _buildBody(logParams) {
  const { contact_name, contact_email, contact_phone, api_token: _drop, ...customFields } = logParams;

  // Hybrid format (verified against the live CRM): standard contact fields are
  // sent FLAT; every custom field carries the "contact." prefix (the CRM only
  // maps custom fields when they're prefixed).
  const body = {};
  if (contact_name)  body.contact_name  = contact_name;
  if (contact_email) body.contact_email = contact_email;
  if (contact_phone) body.contact_phone = contact_phone;
  for (const [k, v] of Object.entries(customFields)) {
    if (v !== undefined && v !== null && v !== '') body[`contact.${k}`] = v;
  }
  return body;
}

// ─────────────────────────────────────────────────────────────────────────
// UTILITIES
// ─────────────────────────────────────────────────────────────────────────

function _truncate(str, len) {
  if (!str) return null;
  const s = String(str);
  return s.length > len ? s.slice(0, len) + '…' : s;
}

/**
 * Re-fires a single log entry by ID using the current webhook settings.
 * Does NOT auto-pause on failure — this is a manual per-entry action.
 * Returns { ok, statusCode, errorMessage }.
 * Never rejects.
 */
async function retryWebhookEntry(logId) {
  try {
    const { rows: [entry] } = await pool.query(
      `SELECT * FROM contact_webhook_log WHERE id = $1`, [logId]
    );
    if (!entry) return { ok: false, statusCode: 0, errorMessage: 'Entry not found' };

    // Only genuine contact-webhook fires are retryable here. Inbound receipts
    // (*_received) and failure alerts are log-only.
    const ek = entry.event_key || '';
    if (ek.endsWith('_received') || ek === 'webhook_failure_alert') {
      return { ok: false, statusCode: 0, errorMessage: 'This entry is log-only and cannot be retried.' };
    }

    const settings = await _loadSettings();
    if (!settings?.webhook_url) {
      return { ok: false, statusCode: 0, errorMessage: 'No webhook URL configured' };
    }

    // Reload fresh user data when possible; fall back to stored params_sent
    const user = entry.user_id ? await _loadUser(entry.user_id) : null;
    const logParams = user
      ? _buildLogParams(user, entry.event_key, settings)
      : (typeof entry.params_sent === 'object' ? entry.params_sent : {});

    const bodyParams = _buildBody(logParams);
    const finalUrl   = _buildUrl(entry.url_sent_to || settings.webhook_url, settings.api_token);
    const { ok, statusCode, responseBody, errorMessage } = await _doPost(finalUrl, bodyParams);

    await pool.query(
      `UPDATE contact_webhook_log
       SET status          = $1,
           response_status = $2,
           response_body   = $3,
           error_message   = $4,
           response_at     = NOW()
       WHERE id = $5`,
      [ok ? 'sent' : 'failed', statusCode, _truncate(responseBody, 1000), errorMessage, logId]
    );

    if (ok) {
      logger.info(`[contactWebhook] Manual retry log_id=${logId} → ${statusCode}`);
    } else {
      logger.warn(`[contactWebhook] Manual retry failed log_id=${logId}: ${errorMessage}`);
    }

    return { ok, statusCode, errorMessage };
  } catch (err) {
    logger.error(`[contactWebhook] retryWebhookEntry error: ${err.message}`);
    return { ok: false, statusCode: 0, errorMessage: err.message };
  }
}

/**
 * Marks a queued entry as 'discarded' so it is never resent.
 * Only operates on status='queued' — other statuses are a no-op.
 * After discarding, auto-unpauses the webhook if the queue is now empty.
 * Returns { ok: boolean, autoUnpaused: boolean }.
 * Never rejects.
 */
async function discardWebhookEntry(logId) {
  try {
    const { rowCount } = await pool.query(
      `UPDATE contact_webhook_log
       SET status = 'discarded', response_at = NOW()
       WHERE id = $1 AND status = 'queued'`,
      [logId]
    );

    if (rowCount === 0) {
      // Entry not found or not in queued status — treat as already handled (idempotent)
      return { ok: true, alreadyHandled: true, autoUnpaused: false };
    }

    logger.info(`[contactWebhook] Discarded queued log_id=${logId}`);

    // Auto-unpause if the queue is now empty
    const { rows: [r] } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM contact_webhook_log WHERE status = 'queued'`
    );
    let autoUnpaused = false;
    if (parseInt(r.n, 10) === 0) {
      await unpauseWebhook();
      autoUnpaused = true;
      logger.info('[contactWebhook] Auto-unpaused: all queued entries discarded');
    }

    return { ok: true, autoUnpaused };
  } catch (err) {
    logger.error(`[contactWebhook] discardWebhookEntry error: ${err.message}`);
    return { ok: false, autoUnpaused: false };
  }
}

// ─────────────────────────────────────────────────────────────────────────
// STAGE WEBHOOKS (per-event onboarding milestones)
// ─────────────────────────────────────────────────────────────────────────

// Each onboarding stage event maps to its own webhook URL column in
// webhook_settings. A blank column = that event is not sent.
const STAGE_WEBHOOK_URL_COLUMN = {
  user_signed_up    : 'signup_webhook_url',
  user_logged_in    : 'login_webhook_url',
  first_video_added : 'video_added_webhook_url',
  embed_generated   : 'embed_generated_webhook_url',
  tracking_activated: 'tracking_activated_webhook_url',
};

/**
 * Fire a per-event onboarding "stage" webhook to its own configured URL.
 *
 * Simple payload (matches the proven Divine Leads field mapping):
 *   { contact_email, "contact.event_type", "contact.timestamp" }
 *
 * Always resolves (never rejects). Non-blocking — caller should not await.
 * Logs to contact_webhook_log so every fire is visible in Admin → Webhook Log.
 *
 * Called from behavioralEventService AFTER the one-time dedup passes, so each
 * milestone reaches the CRM exactly once per user.
 *
 * @param {string} userId   - User UUID
 * @param {string} eventKey - Stage event key (user_logged_in, embed_generated, …)
 */
async function fireStageWebhook(userId, eventKey) {
  try {
    const column = STAGE_WEBHOOK_URL_COLUMN[eventKey];
    if (!column) return; // not a stage event

    const { rows: [settings] } = await pool.query(
      `SELECT is_active, api_token,
              signup_webhook_url, login_webhook_url, video_added_webhook_url,
              embed_generated_webhook_url, tracking_activated_webhook_url
       FROM   webhook_settings LIMIT 1`
    );
    // Respect the master on/off switch, same as the main contact webhook.
    if (!settings || !settings.is_active) return;

    const url = settings[column];
    if (!url) return; // no dedicated URL configured for this event — skip

    const user = await _loadUser(userId);
    if (!user) {
      logger.warn(`[stageWebhook] User ${userId} not found — skipping ${eventKey}`);
      return;
    }

    const body = {
      contact_email       : user.email || '',
      'contact.event_type': eventKey,
      'contact.timestamp' : new Date().toISOString(),
    };

    const finalUrl = _buildUrl(url, live(settings.api_token));
    const t0 = Date.now();
    const { ok, statusCode, responseBody, errorMessage } = await _doPost(finalUrl, body);
    const ms = Date.now() - t0;

    await _insertLog({
      eventKey,
      userId,
      urlSentTo     : url,
      paramsSent    : body,
      status        : ok ? 'sent' : 'failed',
      responseStatus: statusCode,
      responseBody  : responseBody ? _truncate(responseBody, 1000) : null,
      errorMessage,
    }).catch(e => logger.warn(`[stageWebhook] log insert failed: ${e.message}`));

    if (ok) {
      logger.info(`[stageWebhook] ✓ ${eventKey} → ${statusCode} (${ms}ms) user=${userId}`);
    } else {
      logger.warn(`[stageWebhook] ✗ ${eventKey} → ${errorMessage} user=${userId}`);
    }
  } catch (err) {
    logger.error(`[stageWebhook] Unexpected error for ${eventKey} user=${userId}: ${err.message}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// UNIFIED EVENT DELIVERY  (event_webhooks registry — Assess360-aligned)
// ─────────────────────────────────────────────────────────────────────────

/**
 * Deliver an event to EVERY active endpoint registered for it in the
 * event_webhooks table. Replaces the old CRM/stage Sets + fixed URL columns —
 * routing now lives in the DB. The canonical envelope (lib/events/envelope) is
 * the single payload source of truth.
 *
 * Behaviour preserved vs. the old path:
 *   - Respects the master webhook_settings.is_active toggle.
 *   - Appends the global api_token as a query param (no signature header — same
 *     as before; event_webhooks.secret is reserved for future HMAC).
 *   - Logs every attempt to contact_webhook_log (same table the Webhook Log UI
 *     reads), so retry / expand / filters keep working unchanged.
 *   - Fires the failure-notification webhook on any failed delivery.
 *
 * Always resolves (never rejects). Non-blocking — caller should not await.
 *
 * @param {string} userId
 * @param {string} eventKey  - registry event key (= event_name in event_webhooks)
 * @param {Object} [extraFields={}] - extra dotted custom fields for the envelope
 */
async function deliverEventWebhooks(userId, eventKey, extraFields = {}) {
  try {
    const settings = await _loadSettings();
    if (!settings || !settings.is_active) return; // master switch off

    const { rows: hooks } = await pool.query(
      `SELECT id, url FROM event_webhooks WHERE event_name = $1 AND status = 'active'`,
      [eventKey]
    );
    if (!hooks.length) return; // no endpoint configured for this event

    const user = await _loadUser(userId);
    if (!user) {
      logger.warn(`[eventWebhook] User ${userId} not found — skipping ${eventKey}`);
      return;
    }

    for (const hook of hooks) {
      const envelope = buildEnvelope(eventKey, { user, extraFields });
      const finalUrl = _buildUrl(hook.url, settings.api_token);
      const t0 = Date.now();
      const { ok, statusCode, responseBody, errorMessage } = await _doPost(finalUrl, envelope);
      const ms = Date.now() - t0;

      await _insertLog({
        eventKey,
        userId,
        urlSentTo     : hook.url,
        paramsSent    : envelope,
        status        : ok ? 'sent' : 'failed',
        responseStatus: statusCode,
        responseBody  : responseBody ? _truncate(responseBody, 1000) : null,
        errorMessage,
      }).catch(e => logger.warn(`[eventWebhook] log insert failed: ${e.message}`));

      if (ok) {
        logger.info(`[eventWebhook] ✓ ${eventKey} → ${statusCode} (${ms}ms) url=${hook.url}`);
      } else {
        logger.warn(`[eventWebhook] ✗ ${eventKey} → ${errorMessage} url=${hook.url}`);
        await _fireNotificationWebhook(settings, eventKey, errorMessage || `HTTP ${statusCode}`, user.email || null);
      }
    }
  } catch (err) {
    logger.error(`[eventWebhook] Unexpected error for ${eventKey} user=${userId}: ${err.message}`);
  }
}

/**
 * Fire a one-off SAMPLE payload to a single event_webhooks endpoint (the admin
 * "Test" button). Builds the canonical sample envelope, POSTs it, and records a
 * contact_webhook_log row so the test shows up in the Webhook Log like any
 * other delivery. Never throws.
 *
 * @param {number|string} id - event_webhooks row id
 * @returns {{ok:boolean, statusCode:number|null, errorMessage:string|null}}
 */
async function testEventWebhook(id) {
  try {
    const { rows: [hook] } = await pool.query(
      `SELECT id, event_name, url FROM event_webhooks WHERE id = $1`, [id]
    );
    if (!hook) return { ok: false, statusCode: 0, errorMessage: 'Webhook not found' };

    const settings = await _loadSettings();
    const envelope = buildSampleEnvelope(hook.event_name);
    const finalUrl = _buildUrl(hook.url, settings?.api_token);
    const { ok, statusCode, responseBody, errorMessage } = await _doPost(finalUrl, envelope);

    await _insertLog({
      eventKey      : hook.event_name,
      userId        : null,
      urlSentTo     : hook.url,
      paramsSent    : envelope,
      status        : ok ? 'sent' : 'failed',
      responseStatus: statusCode,
      responseBody  : responseBody ? _truncate(responseBody, 1000) : null,
      errorMessage,
    }).catch(e => logger.warn(`[eventWebhook] test log insert failed: ${e.message}`));

    logger.info(`[eventWebhook] TEST ${hook.event_name} → ${statusCode} url=${hook.url}`);
    return { ok, statusCode, errorMessage };
  } catch (err) {
    logger.error(`[eventWebhook] testEventWebhook error: ${err.message}`);
    return { ok: false, statusCode: 0, errorMessage: err.message };
  }
}

module.exports = {
  fireContactWebhook,
  fireStageWebhook,
  deliverEventWebhooks,
  testEventWebhook,
  resendQueuedWebhooks,
  resendFailedWebhooks,
  retryWebhookEntry,
  discardWebhookEntry,
  unpauseWebhook,
  getContactWebhookStatus,
};
