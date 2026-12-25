'use strict';

/**
 * Payments routes — /api/payments/*
 *
 * Razorpay is the sole payment gateway for VidaPulse (Indian and international).
 * International cards are accepted on INR-denominated subscriptions; currency
 * conversion happens on the cardholder's side.
 *
 * POST /api/payments/subscribe
 *   • Requires JWT auth
 *   • Creates Razorpay Customer (once per user) + Subscription
 *   • Returns { paymentUrl } — frontend redirects there
 *
 * GET  /api/payments/billing
 *   • Returns caller's payment history (newest-first, max 100 rows)
 *
 * GET  /api/payments/billing/invoice/:paymentId
 *   • Redirects to the Razorpay invoice/receipt for a specific payment
 *
 * POST /api/payments/razorpay
 *   • Public — called by Razorpay servers
 *   • HMAC-SHA256 signature verified via RAZORPAY_WEBHOOK_SECRET
 *   • Events handled:
 *       payment_link.paid, payment.captured   → one-time plan activation
 *       subscription.charged                  → monthly renewal (+30 days)
 *       subscription.halted                   → payment failure notification
 *       subscription.cancelled, subscription.completed → clear subscription
 *
 * Razorpay Dashboard → Settings → Webhooks:
 *   URL:    https://app.vidapulse.io/api/payments/razorpay
 *   Events: payment_link.paid, payment.captured,
 *           subscription.charged, subscription.halted,
 *           subscription.cancelled, subscription.completed
 *
 * Return URLs (Razorpay redirects here after payment):
 *   https://app.vidapulse.io/payment/starter
 *   https://app.vidapulse.io/payment/pro
 */

const express = require('express');
const crypto  = require('crypto');

const router             = express.Router();
const { pool }           = require('../config/database');
const env                = require('../config/env');
const logger             = require('../config/logger');
const platformSettings   = require('../services/platformSettings');
const { emitEvent }      = require('../services/behavioralEventService');
const { requireAuth, requireAdmin } = require('../middleware/requireAuth');
const razorpay           = require('../services/razorpayService');
const { isOwnSubscription } = require('../services/subscriptionOwner');
const founding           = require('../services/foundingService');
const pricing            = require('../services/pricing');

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payments/subscribe   (authenticated)
// Creates a Razorpay Subscription for the calling user and returns the
// hosted payment URL. Frontend redirects to that URL.
// ─────────────────────────────────────────────────────────────────────────────

router.post('/subscribe', requireAuth, async (req, res, next) => {
  try {
    const { plan } = req.body;
    const cycle    = pricing.normCycle(req.body?.cycle);
    // Currency follows the buyer: INR when the request comes from India, USD
    // otherwise. The IP and country are recorded on the subscription notes.
    const country  = pricing.countryForReq(req);
    const currency = country === 'IN' ? 'INR' : 'USD';
    const ip       = pricing.clientIp(req);

    if (!['starter', 'pro'].includes(plan)) {
      return res.status(400).json({ error: 'plan must be "starter" or "pro"' });
    }

    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
      logger.error('[payments] Razorpay API keys not configured');
      return res.status(503).json({ error: 'Payment service not configured. Please contact support.' });
    }

    const user = req.user;

    // Block downgrade attempts (free→starter is upgrade, starter→starter is noop)
    const PLAN_ORDER = { free: 0, starter: 1, pro: 2, admin_lifetime: 3 };
    if ((PLAN_ORDER[plan] ?? 0) <= (PLAN_ORDER[user.plan] ?? 0)) {
      return res.status(400).json({ error: `You are already on the ${user.plan} plan or higher` });
    }

    const returnUrl = `${env.APP_URL}/payment/${plan}`;

    const { subscriptionId, paymentUrl, amount } = await razorpay.createSubscription(
      { id: user.id, name: user.name, email: user.email, phone: user.phone },
      plan,
      returnUrl,
      // Not written onto the user until it is paid (/verify or the
      // subscription.charged webhook adopts it and cancels the old one), so an
      // abandoned upgrade checkout never displaces the live subscription.
      { persist: false, currency, cycle, meta: { ip, country } },
    );

    logger.info(`[payments] Subscription ${subscriptionId} created for user ${user.id} (${plan} ${amount} ${currency}/${cycle}, ip=${ip} country=${country || '?'})`);

    // keyId is the PUBLIC Razorpay key — safe to expose; the client needs it to
    // open Razorpay Checkout in-page with this subscription_id (same-tab flow).
    return res.json({
      paymentUrl, subscriptionId, keyId: env.RAZORPAY_KEY_ID,
      amount, currency, cycle,
    });

  } catch (err) {
    logger.error(`[payments] /subscribe error: ${err.message}`);
    // Surface Razorpay errors as 502 (upstream failed), others as 500
    const status = err.message.includes('Razorpay API') ? 502 : 500;
    return res.status(status).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payments/verify   (authenticated)
// Called by the client immediately after Razorpay Checkout succeeds. Verifies
// the subscription payment signature and activates the plan RIGHT AWAY, so the
// user gets access without waiting on the webhook (which may be delayed or, on
// staging, not configured). The webhook remains the source of truth for
// renewals and as a backstop; _logPayment de-dupes by razorpay_payment_id.
// ─────────────────────────────────────────────────────────────────────────────

router.post('/verify', requireAuth, async (req, res, next) => {
  try {
    const { razorpay_payment_id, razorpay_subscription_id, razorpay_signature } = req.body || {};
    let plan = req.body?.plan;

    if (!razorpay_payment_id || !razorpay_subscription_id || !razorpay_signature) {
      return res.status(400).json({ error: 'Missing payment verification fields' });
    }
    if (!['starter', 'pro'].includes(plan)) {
      return res.status(400).json({ error: 'Invalid plan' });
    }
    if (!env.RAZORPAY_KEY_SECRET) {
      return res.status(503).json({ error: 'Payment service not configured' });
    }

    // 1. Verify the signature. For subscriptions Razorpay signs
    //    HMAC_SHA256(payment_id + '|' + subscription_id, key_secret).
    const expected = crypto
      .createHmac('sha256', env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_payment_id}|${razorpay_subscription_id}`)
      .digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(String(razorpay_signature));
    const valid = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (!valid) {
      logger.warn(`[payments] /verify signature mismatch — user=${req.user.id} sub=${razorpay_subscription_id}`);
      return res.status(400).json({ error: 'Payment verification failed' });
    }

    // 2. Confirm the subscription belongs to the calling user: its notes carry
    //    the user_id it was created for (older subs: stored on the user row).
    const { rows: uRows } = await pool.query(
      `SELECT u.razorpay_subscription_id, p.name AS current_plan
       FROM users u JOIN plans p ON p.id = u.plan_id
       WHERE u.id = $1`,
      [req.user.id]
    );
    let subEntity = null;
    try { subEntity = await razorpay.fetchSubscription(razorpay_subscription_id); }
    catch (e) { logger.warn(`[payments] /verify fetchSubscription failed: ${e.message}`); }
    const ownedByNotes = String(subEntity?.notes?.user_id || '') === String(req.user.id);
    const ownedByRow   = uRows[0]?.razorpay_subscription_id === razorpay_subscription_id;
    if (!ownedByNotes && !ownedByRow) {
      logger.warn(`[payments] /verify subscription not owned by user=${req.user.id}`);
      return res.status(403).json({ error: 'Subscription does not belong to this account' });
    }
    // The plan is confirmed from the subscription Razorpay holds (its notes
    // carry the VidaPulse plan sent at checkout), not from the browser.
    const notedPlan = String(subEntity?.notes?.plan || '').toLowerCase().trim();
    if (['starter', 'pro'].includes(notedPlan) && notedPlan !== plan) {
      logger.warn(`[payments] /verify plan mismatch: client=${plan} subscription=${notedPlan} user=${req.user.id}; using subscription`);
      plan = notedPlan;
    }

    // 2b. The paid subscription becomes the account's subscription; on an
    //     upgrade the previous one is cancelled so the customer is not billed twice.
    await _reconcileSubscription(req.user.id, razorpay_subscription_id, subEntity?.paid_count ?? 1);

    // 3. Idempotency: if the webhook already upgraded this user, just confirm.
    const PLAN_ORDER = { free: 0, starter: 1, pro: 2, admin_lifetime: 3 };
    if ((PLAN_ORDER[uRows[0].current_plan] ?? 0) >= (PLAN_ORDER[plan] ?? 0)) {
      return res.json({ ok: true, plan, already: true });
    }

    // 4. Best-effort accurate payment record (amount/currency/method), then activate.
    let amountPaise = null, currency = 'USD', paymentMethod = null;
    try {
      const pay = await razorpay.fetchPayment(razorpay_payment_id);
      amountPaise   = parseInt(pay.amount || 0, 10) || null;
      currency      = pay.currency || 'USD';
      paymentMethod = _extractPaymentMethod(pay);
    } catch (e) {
      logger.warn(`[payments] /verify fetchPayment failed: ${e.message}`);
    }

    await _logPayment({
      userId: req.user.id, razorpayPaymentId: razorpay_payment_id, razorpayOrderId: null,
      razorpayLinkId: razorpay_subscription_id, plan, amountPaise, currency,
      status: 'captured',
      notes: { user_id: req.user.id, plan, cycle: subEntity?.notes?.cycle || 'monthly',
               ip: subEntity?.notes?.ip, country: subEntity?.notes?.country },
      eventType: 'subscription.verified', paymentMethod,
    });

    await _upgradePlan(req.user.id, plan, amountPaise, razorpay_payment_id, 'subscription.verified',
      pricing.normCycle(subEntity?.notes?.cycle));

    logger.info(`[payments] ✓ /verify activated ${plan} for user ${req.user.id}`);
    return res.json({ ok: true, plan });

  } catch (err) {
    logger.error(`[payments] /verify error: ${err.message}`);
    next(err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/payments/billing   (authenticated)
// Returns the calling user's payment history for the Billing page.
// Rows are ordered newest-first; each includes a computed period_end_at
// (+30 days from created_at) and razorpay_invoice_id for the download link.
// ─────────────────────────────────────────────────────────────────────────────

router.get('/billing', requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT
         id,
         razorpay_payment_id,
         razorpay_invoice_id,
         plan,
         amount_paise,
         currency,
         status,
         razorpay_event,
         payment_method,
         created_at,
         (created_at + CASE WHEN notes->>'cycle' = 'yearly' THEN INTERVAL '365 days' ELSE INTERVAL '30 days' END) AS period_end_at
       FROM   payments
       WHERE  user_id = $1
       ORDER  BY created_at DESC
       LIMIT  100`,
      [req.user.id]
    );

    return res.json({
      payments: rows.map(r => ({
        id                  : r.id,
        razorpay_payment_id : r.razorpay_payment_id,
        razorpay_invoice_id : r.razorpay_invoice_id,
        plan                : r.plan,
        amount_inr          : r.amount_paise ? (r.amount_paise / 100) : null,
        currency            : r.currency,
        status              : r.status,
        event               : r.razorpay_event,
        payment_method      : r.payment_method ?? null,
        paid_at             : r.created_at,
        period_end_at       : r.period_end_at,
        // invoice_url: constructed on the frontend from razorpay_invoice_id
        // backend redirect available at GET /api/payments/billing/invoice/:paymentId
      })),
    });
  } catch (err) {
    next(err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Self-serve cancel ("Cancel plan" on the Billing page).
//
// GET  /api/payments/subscription  what cancelling would do: { can_cancel, ends_at }
// POST /api/payments/cancel        stop renewal at the end of the paid period
//
// Cancelling asks Razorpay to cancel at the END of the current cycle (no
// further charges), clears the account's subscription and sets
// plan_expires_at to the end of the period already paid for (never earlier
// than it was). Access stays until then; the daily plan_expiry_check job then
// drops the account to Free with all data kept, exactly as for any expired
// plan. The later subscription.cancelled webhook finds no current
// subscription and is a no-op, so the CRM event fires once, here.
// ─────────────────────────────────────────────────────────────────────────────

async function _cancelState(userId) {
  const { rows } = await pool.query(
    `SELECT u.razorpay_subscription_id, u.plan_expires_at, p.name AS plan
     FROM users u JOIN plans p ON p.id = u.plan_id WHERE u.id = $1`,
    [userId]
  );
  const r = rows[0] || {};
  return {
    plan          : r.plan || 'free',
    subscriptionId: r.razorpay_subscription_id || null,
    expiresAt     : r.plan_expires_at ? new Date(r.plan_expires_at) : null,
    canCancel     : ['starter', 'pro'].includes(r.plan) && !!r.razorpay_subscription_id,
  };
}

/** The later of two dates (either may be null). */
function _later(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return a > b ? a : b;
}

router.get('/subscription', requireAuth, async (req, res, next) => {
  try {
    const st = await _cancelState(req.user.id);
    let endsAt = st.expiresAt;
    if (st.canCancel && env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET) {
      try {
        const sub = await razorpay.fetchSubscription(st.subscriptionId);
        if (sub?.current_end) endsAt = _later(endsAt, new Date(sub.current_end * 1000));
      } catch (e) { logger.warn(`[payments] /subscription fetch failed: ${e.message}`); }
    }
    return res.json({
      plan      : st.plan,
      renews    : !!st.subscriptionId,
      can_cancel: st.canCancel,
      ends_at   : endsAt ? endsAt.toISOString() : null,
    });
  } catch (err) { next(err); }
});

router.post('/cancel', requireAuth, async (req, res, next) => {
  try {
    const st = await _cancelState(req.user.id);
    if (!st.canCancel) {
      return res.status(400).json({ error: 'There is no renewing paid plan on this account to cancel.' });
    }
    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
      return res.status(503).json({ error: 'Payment service not configured. Please email support@vidapulse.io to cancel.' });
    }

    let sub = null;
    try {
      sub = await razorpay.cancelSubscriptionAtCycleEnd(st.subscriptionId);
    } catch (e) {
      // Some mandates cannot be scheduled for cycle end: cancel now instead.
      // Access is governed by plan_expires_at, so the customer still keeps the
      // period they paid for.
      logger.warn(`[payments] cycle-end cancel failed for ${st.subscriptionId}: ${e.message}; cancelling now`);
      try {
        await razorpay.cancelSubscription(st.subscriptionId);
        try { sub = await razorpay.fetchSubscription(st.subscriptionId); } catch { /* end date falls back below */ }
      } catch (e2) {
        logger.error(`[payments] cancel failed for ${st.subscriptionId}: ${e2.message}`);
        return res.status(502).json({ error: 'We could not cancel with the payment provider. Please try again or email support@vidapulse.io.' });
      }
    }

    const cycleEnd = sub?.current_end ? new Date(sub.current_end * 1000) : null;
    const endsAt   = _later(st.expiresAt, cycleEnd) || new Date();
    const { rows } = await pool.query(
      `UPDATE users
       SET razorpay_subscription_id = NULL,
           plan_expires_at          = $2,
           updated_at               = NOW()
       WHERE id = $1 AND razorpay_subscription_id = $3
       RETURNING plan_expires_at`,
      [req.user.id, endsAt, st.subscriptionId]
    );
    const finalEnd = rows[0]?.plan_expires_at ? new Date(rows[0].plan_expires_at) : endsAt;

    emitEvent(req.user.id, 'subscription_cancelled', null, {
      razorpay_subscription_id: st.subscriptionId,
      event_type              : 'user.cancelled',
      ends_at                 : finalEnd.toISOString(),
    });
    logger.info(`[payments] user ${req.user.id} cancelled ${st.plan} (${st.subscriptionId}); access until ${finalEnd.toISOString()}`);

    return res.json({ ok: true, plan: st.plan, ends_at: finalEnd.toISOString() });
  } catch (err) { next(err); }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/payments/billing/invoice/:paymentId   (authenticated)
// Fetches the Razorpay invoice URL for a specific payment and redirects to it.
// Security: verifies the payment belongs to the calling user before redirecting.
// ─────────────────────────────────────────────────────────────────────────────

router.get('/billing/invoice/:paymentId', requireAuth, async (req, res, next) => {
  try {
    const { paymentId } = req.params;

    // Verify ownership
    const { rows } = await pool.query(
      `SELECT razorpay_payment_id, razorpay_invoice_id
       FROM   payments
       WHERE  id = $1 AND user_id = $2
       LIMIT  1`,
      [paymentId, req.user.id]
    );

    if (!rows.length) {
      return res.status(404).json({ error: 'Payment not found' });
    }

    const { razorpay_payment_id, razorpay_invoice_id } = rows[0];

    // If we have an invoice ID, fetch the invoice URL via Razorpay API
    if (razorpay_invoice_id && env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET) {
      try {
        const rz      = require('../services/razorpayService');
        // We need to call the Razorpay API directly here
        const https   = require('https');
        const auth    = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64');

        const invoice = await new Promise((resolve, reject) => {
          const options = {
            hostname: 'api.razorpay.com', port: 443,
            path: `/v1/invoices/${razorpay_invoice_id}`,
            method: 'GET',
            headers: { 'Authorization': `Basic ${auth}` },
          };
          const req2 = https.request(options, (r) => {
            let data = '';
            r.on('data', c => { data += c; });
            r.on('end', () => {
              try   { resolve(JSON.parse(data)); }
              catch { reject(new Error('Bad JSON from Razorpay')); }
            });
          });
          req2.on('error', reject);
          req2.setTimeout(10_000, () => { req2.destroy(); reject(new Error('Timeout')); });
          req2.end();
        });

        if (invoice?.short_url) {
          return res.redirect(302, invoice.short_url);
        }
      } catch (err) {
        logger.warn(`[payments] invoice redirect failed for ${razorpay_invoice_id}: ${err.message}`);
      }
    }

    // Fallback: redirect to Razorpay payment receipt page (public URL)
    if (razorpay_payment_id) {
      return res.redirect(302, `https://rzp.io/i/${razorpay_payment_id}`);
    }

    return res.status(404).json({ error: 'Invoice not available for this payment' });
  } catch (err) {
    next(err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/payments/razorpay   (public — called by Razorpay servers)
// ─────────────────────────────────────────────────────────────────────────────

router.post('/razorpay', async (req, res, next) => {
  try {
    // ── 1. Signature verification ──────────────────────────────────────────
    // A disabled or deleted secret closes this door. It never means "accept unsigned".
    if (platformSettings.isOff('RAZORPAY_WEBHOOK_SECRET')) {
      logger.warn('[payments] Razorpay webhook refused: its secret is disabled or deleted');
      return res.status(503).json({ error: 'Webhook secret is not active' });
    }
    if (env.RAZORPAY_WEBHOOK_SECRET) {
      const sig = req.headers['x-razorpay-signature'];
      if (!sig) {
        logger.warn('[payments] Razorpay webhook received without signature header');
        return res.status(400).json({ error: 'Missing x-razorpay-signature' });
      }

      const rawBody = req.rawBody;
      if (!rawBody) {
        logger.error('[payments] req.rawBody not available — check express.json verify function');
        return res.status(500).json({ error: 'Server configuration error' });
      }

      const expected = crypto
        .createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET)
        .update(rawBody)
        .digest('hex');

      let sigMatch = false;
      try {
        sigMatch = crypto.timingSafeEqual(
          Buffer.from(sig,      'hex'),
          Buffer.from(expected, 'hex')
        );
      } catch {
        sigMatch = false;
      }

      if (!sigMatch) {
        logger.warn('[payments] Razorpay webhook signature mismatch — rejected');
        return res.status(400).json({ error: 'Invalid signature' });
      }
    }

    const body      = req.body;
    const eventType = body?.event;

    // ── 2. Route to the right handler ─────────────────────────────────────
    const HANDLED_EVENTS = [
      'payment_link.paid',
      'payment.captured',
      'subscription.charged',
      'subscription.halted',
      'subscription.cancelled',
      'subscription.completed',
    ];

    if (!HANDLED_EVENTS.includes(eventType)) {
      logger.debug(`[payments] Ignoring Razorpay event: ${eventType}`);
      return res.json({ ok: true, ignored: true });
    }

    // Dispatch to the right handler
    if (eventType === 'payment_link.paid' || eventType === 'payment.captured') {
      return await _handleOneTimePayment(body, eventType, res);
    }

    if (eventType === 'subscription.charged') {
      return await _handleSubscriptionCharged(body, res);
    }

    if (eventType === 'subscription.halted') {
      return await _handleSubscriptionHalted(body, res);
    }

    if (eventType === 'subscription.cancelled' || eventType === 'subscription.completed') {
      return await _handleSubscriptionEnded(body, eventType, res);
    }

  } catch (err) {
    logger.error(`[payments] Razorpay webhook error: ${err.message}`);
    next(err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Helper: extract a clean payment_method string from a Razorpay payment entity.
// PayPal comes through as method='wallet' + wallet='paypal'.
// ─────────────────────────────────────────────────────────────────────────────

function _extractPaymentMethod(paymentEntity) {
  const method = (paymentEntity.method || '').toLowerCase();
  if (!method) return 'unknown';
  if (method === 'wallet') {
    const wallet = (paymentEntity.wallet || '').toLowerCase();
    if (wallet === 'paypal') return 'paypal';
    if (wallet) return `wallet_${wallet}`;
    return 'wallet';
  }
  return method; // 'card' | 'upi' | 'netbanking' | 'emi' | 'paylater' etc.
}

// ─────────────────────────────────────────────────────────────────────────────
// Handler: one-time payment (payment_link.paid | payment.captured)
// ─────────────────────────────────────────────────────────────────────────────

async function _handleOneTimePayment(body, eventType, res) {
  const paymentEntity = body?.payload?.payment?.entity      ?? {};
  const linkEntity    = body?.payload?.payment_link?.entity ?? {};
  const notes         = { ...(linkEntity.notes ?? {}), ...(paymentEntity.notes ?? {}) };

  const razorpayPaymentId = paymentEntity.id              || null;
  const razorpayOrderId   = paymentEntity.order_id        || null;
  const razorpayLinkId    = linkEntity.id || paymentEntity.payment_link_id || null;
  const amountPaise       = parseInt(paymentEntity.amount  || 0, 10);
  const currency          = paymentEntity.currency         || 'USD';
  const status            = paymentEntity.status           || 'captured';
  const userId            = notes.user_id ? String(notes.user_id).trim() : null;
  const planKey           = (notes.plan || '').toLowerCase().trim();
  const paymentMethod     = _extractPaymentMethod(paymentEntity);

  logger.info(
    `[payments] ${eventType} — user_id=${userId} plan=${planKey} ` +
    `payment_id=${razorpayPaymentId} amount=${amountPaise}`
  );

  if (!['starter', 'pro'].includes(planKey)) {
    // Don't log to payments table — CHECK constraint requires plan IN ('starter','pro')
    logger.warn(`[payments] ${eventType}: unknown plan "${planKey}" — not logging to payments table`);
    return res.json({ ok: true, warning: 'Unknown plan in notes' });
  }

  // Deduplication
  if (razorpayPaymentId) {
    const { rows } = await pool.query(
      `SELECT id FROM payments WHERE razorpay_payment_id = $1`, [razorpayPaymentId]
    );
    if (rows.length > 0) {
      return res.json({ ok: true, duplicate: true });
    }
  }

  await _logPayment({ userId, razorpayPaymentId, razorpayOrderId, razorpayLinkId,
    plan: planKey, amountPaise, currency, status, notes, eventType, paymentMethod });

  if (!userId) {
    return res.json({ ok: true, warning: 'notes.user_id missing' });
  }

  await _upgradePlan(userId, planKey, amountPaise, razorpayPaymentId, eventType);

  // Legacy founding offer (closed to new buyers): only a subscription created
  // under it (notes.founding = '1') still records its member flag.
  if (planKey === 'pro' && notes.founding === '1') await founding.confirm(userId, { force: true });

  return res.json({ ok: true, upgraded: true, plan: planKey });
}

// ─────────────────────────────────────────────────────────────────────────────
// Handler: subscription.charged — monthly renewal
// ─────────────────────────────────────────────────────────────────────────────

async function _handleSubscriptionCharged(body, res) {
  const paymentEntity      = body?.payload?.payment?.entity      ?? {};
  const subscriptionEntity = body?.payload?.subscription?.entity ?? {};

  const subscriptionId    = subscriptionEntity.id || paymentEntity.subscription_id || null;
  const notes             = subscriptionEntity.notes ?? {};

  // The Razorpay account is shared with other apps: leave their charges alone.
  const own = await isOwnSubscription(
    { ...subscriptionEntity, id: subscriptionId },
    { query: (sql, params) => pool.query(sql, params), fetchPlan: razorpay.fetchPlan }
  );
  if (!own) {
    logger.info(`[payments] subscription.charged: ${subscriptionId} belongs to another app on this Razorpay account, ignored`);
    return res.json({ ok: true, ignored: true });
  }

  const amountPaise       = parseInt(paymentEntity.amount || 0, 10);
  const razorpayPaymentId = paymentEntity.id    || null;
  const razorpayInvoiceId = paymentEntity.invoice_id || null;
  const paymentMethod     = _extractPaymentMethod(paymentEntity);

  // User identification: prefer notes.user_id, fall back to email match
  let userId  = notes.user_id ? String(notes.user_id).trim() : null;
  // Plan: the subscription's CURRENT Razorpay plan wins over notes.plan, so a
  // subscription switched to a lower plan renews as that lower plan.
  let fromPlanId = null;
  try { fromPlanId = await razorpay.planKeyForRazorpayPlan(subscriptionEntity.plan_id); }
  catch (e) { logger.warn(`[payments] plan_id lookup failed: ${e.message}`); }
  const planKey = fromPlanId || (notes.plan || '').toLowerCase().trim() || null;

  if (!userId && paymentEntity.email) {
    const { rows } = await pool.query(
      `SELECT id FROM users WHERE email = $1 AND is_active = TRUE LIMIT 1`,
      [paymentEntity.email.toLowerCase()]
    );
    userId = rows[0]?.id ?? null;
  }

  logger.info(
    `[payments] subscription.charged — subscription=${subscriptionId} ` +
    `user_id=${userId} plan=${planKey} amount=${amountPaise}`
  );

  if (!userId) {
    logger.warn('[payments] subscription.charged: cannot identify user — no notes.user_id or email match');
    return res.json({ ok: true, warning: 'user not identified' });
  }

  // Deduplication by payment ID
  if (razorpayPaymentId) {
    const { rows } = await pool.query(
      `SELECT id FROM payments WHERE razorpay_payment_id = $1`, [razorpayPaymentId]
    );
    if (rows.length > 0) {
      return res.json({ ok: true, duplicate: true });
    }
  }

  // Log the payment (only if plan is resolvable — payments table CHECK requires starter|pro)
  if (planKey && ['starter', 'pro'].includes(planKey)) {
    await _logPayment({
      userId, razorpayPaymentId, razorpayOrderId: null,
      razorpayLinkId: subscriptionId, razorpayInvoiceId,
      plan: planKey, amountPaise,
      currency: paymentEntity.currency || 'USD',
      status: 'captured', notes, eventType: 'subscription.charged', paymentMethod,
    });
  }

  // Which subscription is the account's? A first charge adopts the new one
  // (and cancels the one it replaces); a renewal of a stray old subscription
  // is cancelled and must not change the plan.
  if (subscriptionId) {
    const verdict = await _reconcileSubscription(userId, subscriptionId, subscriptionEntity.paid_count);
    if (verdict === 'stray') {
      return res.json({ ok: true, stray: true, cancelled: subscriptionId });
    }
  }

  // Determine the plan from the subscription if not in notes
  let resolvedPlan = planKey;
  if (!resolvedPlan || !['starter','pro'].includes(resolvedPlan)) {
    // Try to resolve from the users table current plan
    const { rows } = await pool.query(
      `SELECT p.name FROM users u JOIN plans p ON p.id = u.plan_id WHERE u.id = $1`,
      [userId]
    );
    resolvedPlan = rows[0]?.name;
  }

  if (!['starter', 'pro'].includes(resolvedPlan)) {
    logger.warn(`[payments] subscription.charged: unresolvable plan for user ${userId}`);
    return res.json({ ok: true, warning: 'plan could not be resolved' });
  }

  // Extend plan by 30 days from now (or from current expires_at if still in future)
  await pool.query(
    `UPDATE users
     SET plan_expires_at          = GREATEST(COALESCE(plan_expires_at, NOW()), NOW()) + ($2 || ' days')::INTERVAL,
         plan_enrolled_at         = COALESCE(plan_enrolled_at, NOW()),
         updated_at               = NOW()
     WHERE id = $1`,
    [userId, String(_periodDays(notes.cycle))]
  );

  // Also ensure the plan itself is set (in case of re-activation after expiry)
  await _upgradePlanRecord(userId, resolvedPlan);

  // Legacy founding offer: flag only subscriptions created under it.
  if (resolvedPlan === 'pro' && notes.founding === '1') await founding.confirm(userId, { force: true });

  // Mark converted in onboarding
  await pool.query(
    `UPDATE onboarding_state
     SET converted_to_paid_at = COALESCE(converted_to_paid_at, NOW()),
         current_step         = 'converted'
     WHERE user_id = $1`,
    [userId]
  );

  emitEvent(userId, 'plan_upgraded', null, {
    old_plan           : null,
    new_plan           : resolvedPlan,
    razorpay_payment_id: razorpayPaymentId || '',
    amount_inr         : amountPaise ? (amountPaise / 100).toFixed(2) : '',
    via                : 'subscription',
  });

  logger.info(`[payments] ✓ User ${userId} plan renewed → ${resolvedPlan} (+30 days)`);
  return res.json({ ok: true, renewed: true, plan: resolvedPlan });
}

// ─────────────────────────────────────────────────────────────────────────────
// Handler: subscription.halted — payment failure, subscription suspended
// ─────────────────────────────────────────────────────────────────────────────

async function _handleSubscriptionHalted(body, res) {
  const subscriptionEntity = body?.payload?.subscription?.entity ?? {};
  const subscriptionId     = subscriptionEntity.id || null;
  const notes              = subscriptionEntity.notes ?? {};

  let userId = notes.user_id ? String(notes.user_id).trim() : null;

  if (!userId && subscriptionId) {
    const { rows } = await pool.query(
      `SELECT id FROM users WHERE razorpay_subscription_id = $1 AND is_active = TRUE LIMIT 1`,
      [subscriptionId]
    );
    userId = rows[0]?.id ?? null;
  }

  logger.warn(`[payments] subscription.halted — subscription=${subscriptionId} user_id=${userId}`);

  if (userId) {
    // Emit event so DivineLead CRM can send a payment-failed message
    emitEvent(userId, 'subscription_payment_failed', null, {
      razorpay_subscription_id: subscriptionId || '',
    });
  }

  return res.json({ ok: true, halted: true });
}

// ─────────────────────────────────────────────────────────────────────────────
// Handler: subscription.cancelled | subscription.completed
// Plan expires at the current plan_expires_at (we don't force-downgrade here —
// the daily cron job handles downgrade when plan_expires_at passes).
// ─────────────────────────────────────────────────────────────────────────────

async function _handleSubscriptionEnded(body, eventType, res) {
  const subscriptionEntity = body?.payload?.subscription?.entity ?? {};
  const subscriptionId     = subscriptionEntity.id || null;
  const notes              = subscriptionEntity.notes ?? {};

  let userId = notes.user_id ? String(notes.user_id).trim() : null;

  if (!userId && subscriptionId) {
    const { rows } = await pool.query(
      `SELECT id FROM users WHERE razorpay_subscription_id = $1 AND is_active = TRUE LIMIT 1`,
      [subscriptionId]
    );
    userId = rows[0]?.id ?? null;
  }

  logger.info(`[payments] ${eventType} — subscription=${subscriptionId} user_id=${userId}`);

  if (userId) {
    // Clear the subscription ID so it won't be charged again;
    // plan_expires_at stays as-is — user keeps access until it expires.
    // The daily cron job will downgrade them to free when it passes.
    // Only clear it when the ended subscription IS the user's current one, so
    // cancelling an old subscription after an upgrade never wipes the new one.
    const { rowCount: wasCurrent } = await pool.query(
      `UPDATE users
       SET razorpay_subscription_id = NULL,
           updated_at               = NOW()
       WHERE id = $1 AND razorpay_subscription_id = $2`,
      [userId, subscriptionId]
    );

    // Only the CURRENT subscription ending is news to the customer: one that
    // was replaced by an upgrade ends silently. Admin billing tests emit their
    // own lifecycle events, so their gateway echo is skipped too.
    if (wasCurrent > 0 && notes.test !== '1') {
      emitEvent(userId, 'subscription_cancelled', null, {
        razorpay_subscription_id: subscriptionId || '',
        event_type               : eventType,
      });
    }
  }

  return res.json({ ok: true, ended: true });
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Upgrade a user's plan: set plan_id, plan_enrolled_at, plan_expires_at (+30 days).
 * Also marks onboarding as converted.
 */
/** Days of access one paid cycle buys. */
function _periodDays(cycle) { return pricing.normCycle(cycle) === 'yearly' ? 365 : 30; }

async function _upgradePlan(userId, planKey, amountPaise, razorpayPaymentId, eventType, cycle = 'monthly') {
  const { rows: planRows } = await pool.query(
    `SELECT id, name FROM plans WHERE name = $1 AND is_active = TRUE LIMIT 1`,
    [planKey]
  );
  if (!planRows.length) {
    logger.error(`[payments] Plan "${planKey}" not found in DB`);
    return;
  }

  const { rows: userRows } = await pool.query(
    `SELECT u.id, u.email, p.name AS current_plan
     FROM users u JOIN plans p ON p.id = u.plan_id
     WHERE u.id = $1 AND u.is_active = TRUE`,
    [userId]
  );
  if (!userRows.length) {
    logger.warn(`[payments] User ${userId} not found or inactive`);
    return;
  }
  const user = userRows[0];

  await pool.query(
    `UPDATE users
     SET plan_id          = $1,
         plan_enrolled_at = COALESCE(plan_enrolled_at, NOW()),
         plan_expires_at  = NOW() + ($3 || ' days')::INTERVAL,
         updated_at       = NOW()
     WHERE id = $2`,
    [planRows[0].id, userId, String(_periodDays(cycle))]
  );

  await pool.query(
    `UPDATE onboarding_state
     SET converted_to_paid_at = COALESCE(converted_to_paid_at, NOW()),
         current_step         = 'converted'
     WHERE user_id = $1`,
    [userId]
  );

  logger.info(
    `[payments] ✓ User ${userId} (${user.email}) upgraded ` +
    `${user.current_plan} → ${planKey} (payment ${razorpayPaymentId})`
  );

  emitEvent(userId, 'plan_upgraded', null, {
    old_plan           : user.current_plan,
    new_plan           : planKey,
    razorpay_payment_id: razorpayPaymentId || '',
    amount_inr         : amountPaise ? (amountPaise / 100).toFixed(2) : '',
  });
}

/**
 * Make a PAID subscription the account's subscription, retiring the one it
 * replaces, so a customer is never billed for two plans at once.
 *
 *   'current' : it already is the account's subscription (normal renewal)
 *   'adopted' : it is now; the previous one (if any) was cancelled
 *   'stray'   : a renewal of an OLD subscription while the account's own is
 *               still live; the stray one is cancelled, the account untouched
 *
 * A first charge (paid_count <= 1) is a new purchase or upgrade, so it always
 * wins. A later charge on a different subscription only wins when the stored
 * one is dead (e.g. an unpaid checkout left on the row by older code).
 */
async function _reconcileSubscription(userId, subscriptionId, paidCount) {
  const { rows } = await pool.query(
    `SELECT razorpay_subscription_id FROM users WHERE id = $1`, [userId]
  );
  const stored = rows[0]?.razorpay_subscription_id || null;
  if (stored === subscriptionId) return 'current';

  const firstCharge = paidCount == null || Number(paidCount) <= 1;
  if (stored && !firstCharge) {
    let storedStatus = null;
    try { storedStatus = (await razorpay.fetchSubscription(stored))?.status || null; }
    catch (e) { logger.warn(`[payments] reconcile: fetch ${stored} failed: ${e.message}`); }
    if (['active', 'authenticated', 'pending', 'halted'].includes(storedStatus)) {
      logger.warn(`[payments] reconcile: stray renewal on ${subscriptionId} for user ${userId} (current ${stored} is ${storedStatus}); cancelling the stray one`);
      try { await razorpay.cancelSubscription(subscriptionId); }
      catch (e) { logger.error(`[payments] reconcile: cancel stray ${subscriptionId} failed: ${e.message}`); }
      return 'stray';
    }
  }

  await pool.query(
    `UPDATE users SET razorpay_subscription_id = $1, updated_at = NOW() WHERE id = $2`,
    [subscriptionId, userId]
  );
  if (stored) {
    try {
      await razorpay.cancelSubscription(stored);
      logger.info(`[payments] reconcile: user ${userId} now on ${subscriptionId}; cancelled previous ${stored}`);
    } catch (e) {
      // Already cancelled / never paid: nothing is billing on it, safe to ignore.
      logger.warn(`[payments] reconcile: cancel previous ${stored} failed: ${e.message}`);
    }
  }
  return 'adopted';
}

/**
 * Update plan_id only (no enrolled/expires touch).
 * Used when subscription renewal re-activates after expiry.
 */
async function _upgradePlanRecord(userId, planKey) {
  const { rows } = await pool.query(
    `SELECT id FROM plans WHERE name = $1 AND is_active = TRUE LIMIT 1`, [planKey]
  );
  if (!rows.length) return;
  await pool.query(
    `UPDATE users SET plan_id = $1, updated_at = NOW() WHERE id = $2`,
    [rows[0].id, userId]
  );
}

async function _logPayment({
  userId, razorpayPaymentId, razorpayOrderId, razorpayLinkId, razorpayInvoiceId,
  plan, amountPaise, currency, status, notes, eventType, paymentMethod,
}) {
  try {
    await pool.query(
      `INSERT INTO payments
         (user_id, razorpay_payment_id, razorpay_order_id, razorpay_link_id,
          razorpay_invoice_id, plan, amount_paise, currency, status, notes,
          razorpay_event, payment_method)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (razorpay_payment_id) DO NOTHING`,
      [
        userId              || null,
        razorpayPaymentId   || null,
        razorpayOrderId     || null,
        razorpayLinkId      || null,
        razorpayInvoiceId   || null,
        plan,
        amountPaise         || null,
        currency,
        status,
        JSON.stringify(notes ?? {}),
        eventType           || null,
        paymentMethod       || null,
      ]
    );
  } catch (err) {
    logger.error(`[payments] _logPayment failed: ${err.message}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Super-admin billing tests: /api/payments/admin-test/*   (admin only)
//
// Real Razorpay subscriptions at a distinct small INR amount per plan
// (Starter Rs 1.10, Growth Rs 1.20) against a chosen NON-admin test account,
// renewing monthly until cancelled:
//   subscribe (free -> plan, paid now) · upgrade (lower paid -> plan, paid now,
//   old subscription cancelled) · downgrade (higher -> plan, no charge now: the
//   same subscription switches plan and renews at the lower amount)
//   cancel (plan -> free, immediate)
// Activation goes through the same _upgradePlan / _logPayment helpers as a
// real purchase, so the same plan_upgraded event (CRM email) fires and the
// same plan gates open. Downgrade / cancel emit plan_downgraded /
// subscription_cancelled. The admin's own account is never touched.
// ─────────────────────────────────────────────────────────────────────────────

const TEST_RANK = { free: 0, starter: 1, pro: 2 };

async function _loadTestTarget(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return { error: [400, 'Enter the test account email'] };
  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.name, u.phone, u.role, u.is_active,
            u.plan_expires_at, u.razorpay_subscription_id, p.name AS plan
     FROM   users u JOIN plans p ON p.id = u.plan_id
     WHERE  LOWER(u.email) = $1 LIMIT 1`,
    [e]
  );
  const t = rows[0];
  if (!t) return { error: [404, `No account found for ${e}`] };
  if (t.role === 'admin' || t.plan === 'admin_lifetime') {
    return { error: [403, 'Use a non-admin test account: admin accounts always have every feature, so plan changes cannot be seen on them'] };
  }
  if (!t.is_active) return { error: [400, 'That account is deactivated'] };
  return { target: t };
}

function _publicTarget(t) {
  return {
    id: t.id, email: t.email, name: t.name, plan: t.plan,
    plan_expires_at : t.plan_expires_at,
    has_subscription: !!t.razorpay_subscription_id,
  };
}

async function _cancelQuietly(subscriptionId) {
  if (!subscriptionId) return 'none';
  try {
    await razorpay.cancelSubscription(subscriptionId);
    return 'cancelled';
  } catch (e) {
    logger.warn(`[payments] admin-test cancel ${subscriptionId} failed: ${e.message}`);
    return `cancel failed: ${e.message}`;
  }
}

const adminTest = express.Router();
adminTest.use(requireAuth, requireAdmin);

adminTest.get('/user', async (req, res, next) => {
  try {
    const { target, error } = await _loadTestTarget(req.query.email);
    if (error) return res.status(error[0]).json({ error: error[1] });
    return res.json({ user: _publicTarget(target) });
  } catch (err) { next(err); }
});

// Create the test subscription. mode 'subscribe' needs the account on free;
// mode 'upgrade' needs it on a LOWER paid plan. Nothing is written to the user
// until /verify confirms the payment.
adminTest.post('/subscribe', async (req, res) => {
  try {
    const { email, plan, mode } = req.body || {};
    if (!['starter', 'pro'].includes(plan))       return res.status(400).json({ error: 'plan must be starter or pro' });
    if (!['subscribe', 'upgrade'].includes(mode)) return res.status(400).json({ error: 'mode must be subscribe or upgrade' });
    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) return res.status(503).json({ error: 'Razorpay keys are not configured' });

    const { target, error } = await _loadTestTarget(email);
    if (error) return res.status(error[0]).json({ error: error[1] });

    const cur = TEST_RANK[target.plan] ?? 0;
    if (mode === 'subscribe' && cur !== 0) {
      return res.status(400).json({ error: `Subscribe is from Free. ${target.email} is on ${target.plan}: use Upgrade, Downgrade or Cancel` });
    }
    if (mode === 'upgrade' && !(cur >= 1 && cur < TEST_RANK[plan])) {
      return res.status(400).json({ error: `Upgrade needs a lower paid plan. ${target.email} is on ${target.plan}` });
    }

    const { subscriptionId, paymentUrl } = await razorpay.createSubscription(
      { id: target.id, name: target.name, email: target.email, phone: target.phone },
      plan, null, { test: true, persist: false },
    );
    logger.info(`[payments] admin-test ${mode} ${plan} test sub ${subscriptionId} for ${target.email} by admin ${req.user.email}`);
    return res.json({ subscriptionId, paymentUrl, keyId: env.RAZORPAY_KEY_ID, user: _publicTarget(target) });
  } catch (err) {
    logger.error(`[payments] admin-test /subscribe error: ${err.message}`);
    return res.status(err.message.includes('Razorpay API') ? 502 : 500).json({ error: err.message });
  }
});

// Called by the Checkout success handler: verify, activate, retire the old sub.
adminTest.post('/verify', async (req, res) => {
  try {
    const { email, plan, razorpay_payment_id, razorpay_subscription_id, razorpay_signature } = req.body || {};
    if (!razorpay_payment_id || !razorpay_subscription_id || !razorpay_signature) {
      return res.status(400).json({ error: 'Missing payment verification fields' });
    }
    if (!['starter', 'pro'].includes(plan)) return res.status(400).json({ error: 'Invalid plan' });

    const expected = crypto.createHmac('sha256', env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_payment_id}|${razorpay_subscription_id}`).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(String(razorpay_signature));
    if (!(a.length === b.length && crypto.timingSafeEqual(a, b))) {
      return res.status(400).json({ error: 'Payment verification failed (signature mismatch)' });
    }

    const { target, error } = await _loadTestTarget(email);
    if (error) return res.status(error[0]).json({ error: error[1] });

    // The subscription must be a test sub created for THIS account + plan.
    const sub = await razorpay.fetchSubscription(razorpay_subscription_id);
    const n = sub?.notes || {};
    if (n.test !== '1' || String(n.user_id) !== String(target.id) || n.plan !== plan) {
      return res.status(403).json({ error: 'Subscription does not match this test account and plan' });
    }

    const prevSub = target.razorpay_subscription_id;
    await pool.query(
      `UPDATE users SET razorpay_subscription_id = $1, updated_at = NOW() WHERE id = $2`,
      [razorpay_subscription_id, target.id]
    );

    let amountPaise = razorpay.TEST_AMOUNT_PAISE[plan], currency = 'INR', paymentMethod = null;
    try {
      const pay = await razorpay.fetchPayment(razorpay_payment_id);
      amountPaise   = parseInt(pay.amount || 0, 10) || amountPaise;
      currency      = pay.currency || currency;
      paymentMethod = _extractPaymentMethod(pay);
    } catch (e) {
      logger.warn(`[payments] admin-test fetchPayment failed: ${e.message}`);
    }

    // The subscription.charged webhook may have won the race and activated it.
    const { rows: seen } = await pool.query(
      `SELECT 1 FROM payments WHERE razorpay_payment_id = $1`, [razorpay_payment_id]
    );
    if (!seen.length || target.plan !== plan) {
      await _logPayment({
        userId: target.id, razorpayPaymentId: razorpay_payment_id, razorpayOrderId: null,
        razorpayLinkId: razorpay_subscription_id, plan, amountPaise, currency,
        status: 'captured', notes: { user_id: target.id, plan, test: '1' },
        eventType: 'subscription.verified', paymentMethod,
      });
      await _upgradePlan(target.id, plan, amountPaise, razorpay_payment_id, 'subscription.verified');
    }

    // Upgrade: the old subscription must stop billing.
    const oldSub = prevSub && prevSub !== razorpay_subscription_id ? await _cancelQuietly(prevSub) : 'none';

    const { target: after } = await _loadTestTarget(email);
    logger.info(`[payments] admin-test verified ${plan} for ${target.email} (old sub: ${oldSub})`);
    return res.json({ ok: true, plan, old_subscription: oldSub, user: _publicTarget(after || target) });
  } catch (err) {
    logger.error(`[payments] admin-test /verify error: ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
});

// Downgrade to a LOWER paid plan, no charge now. The SAME Razorpay
// subscription is switched to the lower test plan (takes effect at cycle end)
// and keeps renewing at the lower amount until cancelled. Features drop now.
adminTest.post('/downgrade', async (req, res, next) => {
  try {
    const { email, plan } = req.body || {};
    if (!['starter', 'pro'].includes(plan)) return res.status(400).json({ error: 'plan must be starter or pro' });
    const { target, error } = await _loadTestTarget(email);
    if (error) return res.status(error[0]).json({ error: error[1] });
    if (!((TEST_RANK[target.plan] ?? 0) > TEST_RANK[plan])) {
      return res.status(400).json({ error: `Downgrade needs a higher plan. ${target.email} is on ${target.plan}` });
    }
    if (!target.razorpay_subscription_id) {
      return res.status(400).json({ error: `${target.email} has no active subscription to switch. Use Cancel, or Subscribe again` });
    }

    try {
      await razorpay.switchSubscriptionPlan(target.razorpay_subscription_id, `${plan}_test`);
    } catch (e) {
      logger.warn(`[payments] admin-test downgrade switch failed: ${e.message}`);
      return res.status(502).json({
        error: `Razorpay would not switch the subscription (${e.message}). Razorpay only allows plan changes on card-paid subscriptions. Nothing was changed.`,
      });
    }

    const { rows: [planRow] } = await pool.query(`SELECT id FROM plans WHERE name = $1`, [plan]);
    const { rows: [u] } = await pool.query(
      `UPDATE users
       SET plan_id = $1,
           plan_expires_at = COALESCE(plan_expires_at, NOW() + INTERVAL '30 days'),
           updated_at = NOW()
       WHERE id = $2 RETURNING plan_expires_at`,
      [planRow.id, target.id]
    );

    emitEvent(target.id, 'plan_downgraded', null, {
      old_plan       : target.plan,
      new_plan       : plan,
      plan_expires_at: u?.plan_expires_at ? new Date(u.plan_expires_at).toISOString() : '',
      via            : 'admin_test',
    });
    logger.info(`[payments] admin-test downgrade ${target.email} ${target.plan} -> ${plan} (sub switched at cycle end) by ${req.user.email}`);
    const { target: after } = await _loadTestTarget(email);
    return res.json({ ok: true, plan, subscription: 'switched, renews at the lower amount from the next cycle', user: _publicTarget(after) });
  } catch (err) { next(err); }
});

// Cancel the plan's subscription and drop the account to Free immediately.
adminTest.post('/cancel', async (req, res, next) => {
  try {
    const { email, plan } = req.body || {};
    if (!['starter', 'pro'].includes(plan)) return res.status(400).json({ error: 'plan must be starter or pro' });
    const { target, error } = await _loadTestTarget(email);
    if (error) return res.status(error[0]).json({ error: error[1] });
    if (target.plan !== plan) {
      return res.status(400).json({ error: `${target.email} is on ${target.plan}, not ${plan}` });
    }

    const { rows: [free] } = await pool.query(`SELECT id FROM plans WHERE name = 'free' LIMIT 1`);
    const prevSub = target.razorpay_subscription_id;
    await pool.query(
      `UPDATE users
       SET plan_id = $1, plan_expires_at = NULL, plan_enrolled_at = NULL,
           razorpay_subscription_id = NULL, updated_at = NOW()
       WHERE id = $2`,
      [free.id, target.id]
    );
    const subResult = await _cancelQuietly(prevSub);

    emitEvent(target.id, 'subscription_cancelled', null, {
      razorpay_subscription_id: prevSub || '',
      event_type: 'admin_test.cancel',
      old_plan  : plan,
      new_plan  : 'free',
    });
    logger.info(`[payments] admin-test cancel ${target.email} ${plan} -> free (sub: ${subResult}) by ${req.user.email}`);
    const { target: after } = await _loadTestTarget(email);
    return res.json({ ok: true, plan: 'free', subscription: subResult, user: _publicTarget(after) });
  } catch (err) { next(err); }
});

router.use('/admin-test', adminTest);

module.exports = router;
