'use strict';

/**
 * Auth service — all authentication business logic.
 *
 * v2 changes:
 *   - Password reset links are emailed over SMTP when Settings has a login
 *     (services/mailer.js); otherwise a webhook lets divineleads send them.
 *   - fireOutboundWebhook (v1) removed. Replaced by emitEvent.
 *   - user_signed_up event emitted for new OAuth users.
 *   - password reset fires contact webhook (pass_reset) with contact.pass_reset_link.
 *
 * Account creation paths:
 *   a) Webhook (divineleads) — creates Starter/Pro accounts (paid)
 *   b) Google/Microsoft OAuth — creates Free account if email is new
 *   c) Email/password — set via set_password_url sent by divineleads
 */

const bcrypt = require('bcryptjs'); // pure-JS, hash-compatible with bcrypt ($2a/$2b)
const crypto = require('crypto');
const jwt    = require('jsonwebtoken');

const { pool }      = require('../config/database');
const { emitEvent } = require('./behavioralEventService');
const env    = require('../config/env');
const logger = require('../config/logger');
const { live } = require('./keySwitch');
const mailer = require('./mailer');

const BCRYPT_ROUNDS = 12;

// ─────────────────────────────────────────────────────────────
// JWT helpers
// ─────────────────────────────────────────────────────────────

/**
 * Build a signed JWT. Always queries DB to verify the user is active.
 *
 * The JWT payload contains ONLY sub (user ID).
 * All other user fields (email, role, plan) are loaded fresh from the DB
 * on every request by requireAuth — never trusted from the JWT payload.
 * This prevents stale claims and reduces the data encoded in the token.
 */
async function buildJwt(userId) {
  const result = await pool.query(
    `SELECT id FROM users WHERE id = $1 AND is_active = TRUE`,
    [userId]
  );
  if (!result.rows.length) throw new Error('User not found or inactive');

  return jwt.sign(
    { sub: userId },
    env.JWT_SECRET,
    { expiresIn: env.JWT_EXPIRES_IN }
  );
}

/**
 * Set the JWT as an httpOnly cookie named vp_token.
 */
function setJwtCookie(res, token) {
  const isProd = env.NODE_ENV === 'production';
  res.cookie('vp_token', token, {
    httpOnly: true,
    secure  : isProd,
    sameSite: isProd ? 'strict' : 'lax',
    maxAge  : 7 * 24 * 60 * 60 * 1000, // 7 days
    path    : '/',
  });
}

function clearJwtCookie(res) {
  res.clearCookie('vp_token', { path: '/' });
}

// ─────────────────────────────────────────────────────────────
// Email + password login
// ─────────────────────────────────────────────────────────────

async function loginWithPassword(email, password) {
  const normalizedEmail = email.toLowerCase().trim();

  const result = await pool.query(
    `SELECT id, email, name, password_hash, password_set, role, is_active, last_login_at, deactivated_reason
     FROM users WHERE email = $1`,
    [normalizedEmail]
  );
  const user = result.rows[0];
  const DUMMY_HASH = '$2b$12$EixZaYVK1fsbw1ZfbX3OXePaWxn96p36WQoeG6Lruj3vjPGga31lW';

  // Unknown account — constant-time compare prevents email enumeration.
  if (!user) {
    await bcrypt.compare(password, DUMMY_HASH);
    throw Object.assign(new Error('Invalid email or password'), { code: 'INVALID_CREDENTIALS' });
  }

  // Deactivated account — verify the REAL password first so we only reveal the
  // deactivation (and offer restore) to someone who actually owns the account.
  // A wrong password still returns the generic invalid-credentials error.
  if (!user.is_active) {
    const ok = (user.password_set && user.password_hash)
      ? await bcrypt.compare(password, user.password_hash)
      : (await bcrypt.compare(password, DUMMY_HASH), false);
    if (!ok) {
      throw Object.assign(new Error('Invalid email or password'), { code: 'INVALID_CREDENTIALS' });
    }
    throw Object.assign(new Error('Account deactivated'), {
      code    : 'ACCOUNT_DEACTIVATED',
      reason  : user.deactivated_reason || null,
      userName: user.name || null,
    });
  }

  // ── First login: password_set = FALSE ──────────────────────────────────
  // Account created by webhook — subscriber hasn't set a password yet.
  // Their first login attempt IS their password-set step: validate, hash,
  // persist. From this point on they are a returning user.
  if (!user.password_set || !user.password_hash) {
    if (password.length < 8) {
      throw Object.assign(
        new Error('Password must be at least 8 characters'),
        { code: 'VALIDATION_ERROR' }
      );
    }
    if (!/\d/.test(password)) {
      throw Object.assign(
        new Error('Password must contain at least one number'),
        { code: 'VALIDATION_ERROR' }
      );
    }
    const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    await pool.query(
      `UPDATE users
       SET password_hash = $1, password_set = TRUE,
           last_login_at = NOW(), updated_at  = NOW()
       WHERE id = $2`,
      [hash, user.id]
    );
    logger.info(`[authService] First login — password set for: ${normalizedEmail}`);
    return { ...user, first_login: true };
  }

  // ── Returning user: verify password ───────────────────────────────────
  const match = await bcrypt.compare(password, user.password_hash);
  if (!match) {
    throw Object.assign(
      new Error('Invalid email or password'),
      { code: 'INVALID_CREDENTIALS' }
    );
  }

  // Capture first-login status BEFORE updating last_login_at.
  // NULL means the user has never completed a login before.
  const isFirstLogin = !user.last_login_at;

  await pool.query(
    `UPDATE users SET previous_login_at = last_login_at, last_login_at = NOW() WHERE id = $1`,
    [user.id]
  );

  logger.info(`[authService] Password login: ${normalizedEmail}`);
  return { ...user, first_login: isFirstLogin };
}

// ─────────────────────────────────────────────────────────────
// Self-service account restore
//
// A deactivated user confirms "Restore?" on the login screen. We re-verify the
// password (same enumeration-safe rules as login), reactivate the account,
// fire user_restored, and return the user so the route can log them in.
// ─────────────────────────────────────────────────────────────

async function restoreAccount(email, password) {
  const normalizedEmail = email.toLowerCase().trim();
  const DUMMY_HASH = '$2b$12$EixZaYVK1fsbw1ZfbX3OXePaWxn96p36WQoeG6Lruj3vjPGga31lW';

  const { rows: [user] } = await pool.query(
    `SELECT id, email, name, password_hash, password_set, is_active
     FROM users WHERE email = $1`,
    [normalizedEmail]
  );
  if (!user) {
    await bcrypt.compare(password, DUMMY_HASH);
    throw Object.assign(new Error('Invalid email or password'), { code: 'INVALID_CREDENTIALS' });
  }
  if (user.is_active) {
    throw Object.assign(new Error('Account is already active'), { code: 'ALREADY_ACTIVE' });
  }
  const ok = (user.password_set && user.password_hash)
    ? await bcrypt.compare(password, user.password_hash)
    : (await bcrypt.compare(password, DUMMY_HASH), false);
  if (!ok) {
    throw Object.assign(new Error('Invalid email or password'), { code: 'INVALID_CREDENTIALS' });
  }

  await pool.query(
    `UPDATE users
        SET is_active = TRUE, deactivated_at = NULL, deactivated_reason = NULL,
            last_login_at = NOW(), updated_at = NOW()
      WHERE id = $1`,
    [user.id]
  );
  emitEvent(user.id, 'user_restored', null, { email: user.email, restored_by: 'self' });
  logger.info(`[authService] Account restored (self-service): ${normalizedEmail}`);
  return { id: user.id, name: user.name, email: user.email };
}

// ─────────────────────────────────────────────────────────────
// Token-based restore (OAuth path — identity already verified by Google).
// The OAuth callback mints a short-lived restore token for a deactivated user;
// the login screen exchanges it for an actual restore on "Yes".
// ─────────────────────────────────────────────────────────────

function mintRestoreToken(userId) {
  return jwt.sign({ sub: userId, purpose: 'restore' }, env.JWT_SECRET, { expiresIn: '15m' });
}

async function restoreWithToken(token) {
  let payload;
  try {
    payload = jwt.verify(token, env.JWT_SECRET);
  } catch {
    throw Object.assign(new Error('This restore link has expired. Please sign in again.'), { code: 'INVALID_TOKEN' });
  }
  if (payload.purpose !== 'restore' || !payload.sub) {
    throw Object.assign(new Error('Invalid restore token'), { code: 'INVALID_TOKEN' });
  }

  const { rows: [user] } = await pool.query(
    `SELECT id, name, email, is_active FROM users WHERE id = $1`,
    [payload.sub]
  );
  if (!user) throw Object.assign(new Error('Account not found'), { code: 'INVALID_TOKEN' });

  if (!user.is_active) {
    await pool.query(
      `UPDATE users
          SET is_active = TRUE, deactivated_at = NULL, deactivated_reason = NULL,
              last_login_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [user.id]
    );
    emitEvent(user.id, 'user_restored', null, { email: user.email, restored_by: 'self_oauth' });
    logger.info(`[authService] Account restored (OAuth self-service): ${user.email}`);
  }
  return { id: user.id, name: user.name, email: user.email };
}

// ─────────────────────────────────────────────────────────────
// Set password (welcome email token flow)
// ─────────────────────────────────────────────────────────────

async function setPassword(token, newPassword) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const tokenResult = await client.query(
      `SELECT id, user_id, used_at, expires_at
       FROM auth_tokens
       WHERE token = $1 AND purpose = 'set_password'`,
      [token]
    );
    const tokenRow = tokenResult.rows[0];

    if (!tokenRow) {
      throw Object.assign(new Error('Invalid or expired link'), { code: 'INVALID_TOKEN' });
    }
    if (tokenRow.used_at) {
      throw Object.assign(new Error('This link has already been used'), { code: 'TOKEN_USED' });
    }
    if (new Date(tokenRow.expires_at) < new Date()) {
      throw Object.assign(
        new Error('This link has expired — use Forgot Password to get a new one'),
        { code: 'TOKEN_EXPIRED' }
      );
    }

    const hash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);

    await client.query(
      `UPDATE users
       SET password_hash = $1, password_set = TRUE, updated_at = NOW()
       WHERE id = $2`,
      [hash, tokenRow.user_id]
    );
    await client.query(
      `UPDATE auth_tokens SET used_at = NOW() WHERE id = $1`,
      [tokenRow.id]
    );

    await client.query('COMMIT');
    logger.info(`[authService] Password set for user ${tokenRow.user_id}`);
    return tokenRow.user_id;

  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ─────────────────────────────────────────────────────────────
// Forgot password
// ─────────────────────────────────────────────────────────────

/**
 * Generate a reset token and emit a password_reset_requested event.
 * divineleads receives the event via webhook and sends the reset email.
 * Always returns successfully — never reveals whether the email exists.
 */
async function forgotPassword(email) {
  const normalizedEmail = email.toLowerCase().trim();

  const result = await pool.query(
    `SELECT id, name, email FROM users WHERE email = $1 AND is_active = TRUE`,
    [normalizedEmail]
  );

  if (!result.rows.length) {
    // Silent — don't leak whether an account exists
    logger.debug(`[authService] Forgot password: no account for ${normalizedEmail}`);
    return;
  }

  const user  = result.rows[0];
  const token = crypto.randomBytes(48).toString('hex');

  await pool.query(
    `INSERT INTO auth_tokens (user_id, token, purpose, expires_at)
     VALUES ($1, $2, 'reset_password', NOW() + INTERVAL '1 hour')`,
    [user.id, token]
  );

  // Email it, or hand it to the password-reset webhook (non-blocking, best-effort).
  const resetUrl = `${env.APP_URL}/reset-password?token=${token}`;
  _deliverPasswordReset(user, resetUrl);

  logger.info(`[authService] Password reset requested for ${normalizedEmail}`);
}

// ─────────────────────────────────────────────────────────────
// Reset password
// ─────────────────────────────────────────────────────────────

async function resetPassword(token, newPassword) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const tokenResult = await client.query(
      `SELECT id, user_id, used_at, expires_at
       FROM auth_tokens
       WHERE token = $1 AND purpose = 'reset_password'`,
      [token]
    );
    const tokenRow = tokenResult.rows[0];

    if (!tokenRow) {
      throw Object.assign(new Error('Invalid or expired link'), { code: 'INVALID_TOKEN' });
    }
    if (tokenRow.used_at) {
      throw Object.assign(new Error('This link has already been used'), { code: 'TOKEN_USED' });
    }
    if (new Date(tokenRow.expires_at) < new Date()) {
      throw Object.assign(
        new Error('This link has expired — request a new reset link'),
        { code: 'TOKEN_EXPIRED' }
      );
    }

    const hash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);

    await client.query(
      `UPDATE users
       SET password_hash = $1, password_set = TRUE, updated_at = NOW()
       WHERE id = $2`,
      [hash, tokenRow.user_id]
    );
    await client.query(
      `UPDATE auth_tokens SET used_at = NOW() WHERE id = $1`,
      [tokenRow.id]
    );
    // A reset may follow a stolen account: cut every connected AI assistant.
    await client.query(`DELETE FROM mcp_connections WHERE user_id = $1`, [tokenRow.user_id]);

    await client.query('COMMIT');
    logger.info(`[authService] Password reset for user ${tokenRow.user_id}`);
    return tokenRow.user_id;

  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ─────────────────────────────────────────────────────────────
// OAuth — find or create user
// ─────────────────────────────────────────────────────────────

/**
 * Handle the result of a successful OAuth flow.
 * Lookup order:
 *   1. Match by provider_id  (stable — survives email changes)
 *   2. Match by email        (links OAuth to existing webhook-created account)
 *   3. Not found             → create Free account
 *
 * Emits user_signed_up for new users (non-blocking, after commit).
 */
async function findOrCreateOAuthUser(provider, providerProfile, leadSource = null) {
  const { id: providerId, email: providerEmail, name } = providerProfile;
  const normalizedEmail = providerEmail.toLowerCase().trim();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // ── 1. Match by provider_id ───────────────────────────────
    const oauthResult = await client.query(
      `SELECT u.id, u.email, u.name, u.role, u.is_active, u.last_login_at
       FROM user_oauth_accounts oa
       JOIN users u ON u.id = oa.user_id
       WHERE oa.provider = $1 AND oa.provider_id = $2`,
      [provider, providerId]
    );

    if (oauthResult.rows.length > 0) {
      const user = oauthResult.rows[0];
      if (!user.is_active) {
        throw Object.assign(new Error('Account is deactivated'), {
          code: 'ACCOUNT_DEACTIVATED', userId: user.id, userName: user.name,
        });
      }
      // Capture first-login status BEFORE updating last_login_at
      const isFirstLogin = !user.last_login_at;
      await client.query(
        `UPDATE user_oauth_accounts
         SET provider_email = $1, updated_at = NOW()
         WHERE provider = $2 AND provider_id = $3`,
        [normalizedEmail, provider, providerId]
      );
      await client.query(
        `UPDATE users SET previous_login_at = last_login_at, last_login_at = NOW() WHERE id = $1`,
        [user.id]
      );
      await client.query('COMMIT');
      return { user, isNew: false, isFirstLogin };
    }

    // ── 2. Match by email (link OAuth to existing account) ────
    const emailResult = await client.query(
      `SELECT id, email, name, role, is_active, last_login_at FROM users WHERE email = $1`,
      [normalizedEmail]
    );

    let user;
    let isNew        = false;
    let isFirstLogin = false;

    if (emailResult.rows.length > 0) {
      user = emailResult.rows[0];
      if (!user.is_active) {
        throw Object.assign(new Error('Account is deactivated'), {
          code: 'ACCOUNT_DEACTIVATED', userId: user.id, userName: user.name,
        });
      }
      // Capture first-login status BEFORE the shared last_login_at update below
      isFirstLogin = !user.last_login_at;
      await client.query(
        `INSERT INTO user_oauth_accounts (user_id, provider, provider_id, provider_email)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (provider, provider_id) DO NOTHING`,
        [user.id, provider, providerId, normalizedEmail]
      );
      logger.info(`[authService] Linked ${provider} to existing user: ${normalizedEmail}`);

    } else {
      // ── 3. New user — create Free account ───────────────────
      const freePlan = await client.query(
        `SELECT id FROM plans WHERE name = 'free' AND is_active = TRUE LIMIT 1`
      );
      if (!freePlan.rows.length) throw new Error('Free plan not found in database');

      const ls = leadSource || {};
      const newUser = await client.query(
        `INSERT INTO users (email, name, plan_id, created_via, password_set,
                            signup_utm_source, signup_utm_medium, signup_utm_campaign,
                            signup_utm_term, signup_utm_content)
         VALUES ($1, $2, $3, $4, FALSE, $5, $6, $7, $8, $9)
         RETURNING id, email, role`,
        [
          normalizedEmail,
          name || normalizedEmail.split('@')[0],
          freePlan.rows[0].id,
          `oauth_${provider}`,
          ls.utm_source  ?? null,
          ls.utm_medium  ?? null,
          ls.utm_campaign ?? null,
          ls.utm_term    ?? null,
          ls.utm_content ?? null,
        ]
      );
      user  = newUser.rows[0];
      isNew = true;

      await client.query(
        `INSERT INTO user_preferences (user_id) VALUES ($1)`,
        [user.id]
      );
      await client.query(
        `INSERT INTO onboarding_state (user_id, signed_up_at) VALUES ($1, NOW())
         ON CONFLICT (user_id) DO NOTHING`,
        [user.id]
      );
      await client.query(
        `INSERT INTO user_oauth_accounts (user_id, provider, provider_id, provider_email)
         VALUES ($1, $2, $3, $4)`,
        [user.id, provider, providerId, normalizedEmail]
      );
      // Returning-after-purge: flag the one-time notice if this email was purged.
      await client.query(
        `UPDATE users u
            SET previously_purged_at = pa.purged_at, purge_notice_shown = FALSE
           FROM (SELECT purged_at FROM purged_accounts
                  WHERE LOWER(email) = LOWER($2) ORDER BY purged_at DESC LIMIT 1) pa
          WHERE u.id = $1`,
        [user.id, normalizedEmail]
      );
      logger.info(`[authService] New OAuth user (free plan): ${normalizedEmail} via ${provider}`);
    }

    await client.query(
      `UPDATE users SET previous_login_at = last_login_at, last_login_at = NOW() WHERE id = $1`,
      [user.id]
    );
    await client.query('COMMIT');

    // Emit user_signed_up for brand-new OAuth accounts (non-blocking)
    if (isNew) {
      emitEvent(user.id, 'user_signed_up', null, {
        signup_source: `oauth_${provider}`,
        email        : user.email,
        plan         : 'free',
      });
    }

    return { user, isNew, isFirstLogin };

  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Password reset webhook — dedicated endpoint, simple fire-and-forget.
// Payload shape mirrors Divine Leads contact webhook format so the admin's
// automation can send the reset email without extra mapping.
// ─────────────────────────────────────────────────────────────────────────

/**
 * Email the link ourselves when SMTP is set up in Settings. Otherwise, or when
 * that fails, the webhook lets the CRM send it. Never both, never rejects.
 */
async function _deliverPasswordReset(user, resetUrl) {
  if (mailer.isReady()) {
    try {
      await mailer.sendMail(mailer.passwordResetMail(user, resetUrl));
      logger.info(`[authService] Password reset emailed to ${user.email}`);
      return;
    } catch (err) {
      logger.warn(`[authService] Password reset email failed, using the webhook: ${err.message}`);
    }
  }
  await _firePasswordResetWebhook(user, resetUrl);
}

// Payload uses Divine Leads dot-key format so the automation can send the email.
async function _firePasswordResetWebhook(user, resetUrl) {
  try {
    const { rows: [s] } = await pool.query(
      `SELECT password_reset_webhook_url, api_token FROM webhook_settings LIMIT 1`
    );
    if (!s?.password_reset_webhook_url) return; // not configured — skip silently

    const body = {
      contact_name               : user.name  || '',
      contact_email              : user.email || '',
      'contact.event_type'       : 'pass_reset',
      'contact.pass_reset_link'  : resetUrl,
    };

    let url = s.password_reset_webhook_url;
    const apiToken = live(s.api_token);
    if (apiToken) {
      const sep = url.includes('?') ? '&' : '?';
      url += `${sep}api_token=${encodeURIComponent(apiToken)}`;
    }

    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await fetch(url, {
        method : 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'VidaPulse-PasswordReset/1.0' },
        body   : JSON.stringify(body),
        signal : controller.signal,
      });
      logger.info(`[authService] Password reset webhook → ${res.status} for ${user.email}`);
    } finally {
      clearTimeout(tid);
    }
  } catch (err) {
    // Best-effort — never let a webhook failure block the user
    logger.warn(`[authService] Password reset webhook failed: ${err.message}`);
  }
}

module.exports = {
  loginWithPassword,
  restoreAccount,
  mintRestoreToken,
  restoreWithToken,
  setPassword,
  forgotPassword,
  resetPassword,
  findOrCreateOAuthUser,
  buildJwt,
  setJwtCookie,
  clearJwtCookie,
};
