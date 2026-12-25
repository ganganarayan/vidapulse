'use strict';

/**
 * Is this Razorpay subscription one of VidaPulse's own?
 *
 * The Razorpay account is shared with other apps (Content360, Video Router,
 * Assess360), and Razorpay sends every webhook the events of the whole account.
 * A charge for another app must never extend a VidaPulse plan, and its
 * subscription must never be adopted or cancelled here, even when the payer's
 * email also has a VidaPulse account.
 *
 * Ours when any of these holds:
 *   1. its notes carry user_id (every subscription this app creates has it),
 *   2. it is stored on a VidaPulse user,
 *   3. it bills a Razorpay plan this app created.
 * A failed lookup throws, so Razorpay sends the event again later.
 */
async function isOwnSubscription(subscription, { query, fetchPlan }) {
  const sub = subscription || {};
  if (String(sub.notes?.user_id || '').trim()) return true;

  if (sub.id) {
    const { rows } = await query(
      `SELECT 1 FROM users WHERE razorpay_subscription_id = $1 LIMIT 1`, [sub.id]
    );
    if (rows.length) return true;
  }

  if (!sub.plan_id) return false;
  const { rows } = await query(
    `SELECT 1 FROM razorpay_plans WHERE razorpay_plan_id = $1 LIMIT 1`, [sub.plan_id]
  );
  if (rows.length) return true;
  const plan = await fetchPlan(sub.plan_id);
  return Boolean(plan?.notes?.vidapulse_plan);
}

module.exports = { isOwnSubscription };
