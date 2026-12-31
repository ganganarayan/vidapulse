'use strict';

/**
 * Plan Gate Middleware — Step 7
 *
 * Two middleware factories that enforce plan-based feature limits.
 * Both require requireAuth to have already run (req.user must be set).
 *
 * ── planGate(featureName) ─────────────────────────────────────────────────
 *   Usage:  router.get('/heatmap', requireAuth, planGate('heatmap'), handler)
 *
 *   Checks whether req.user.plan grants access to featureName.
 *   If access is denied:
 *     - Emits a behavioral event (non-blocking fire-and-forget)
 *     - Returns structured 403 with upgrade_url
 *
 * ── videoLimitGate ────────────────────────────────────────────────────────
 *   Usage:  router.post('/videos', requireAuth, videoLimitGate, handler)
 *
 *   Checks whether the user has reached their plan's video upload limit.
 *   Free: 1 video · Starter: 10 videos · Growth: 20 videos
 *   Emits free_limit_hit if the limit is reached.
 *
 * ── Structured 403 response ───────────────────────────────────────────────
 *   {
 *     error        : 'plan_limit',
 *     feature      : 'heatmap',
 *     required_plan: 'pro',
 *     current_plan : 'free',
 *     upgrade_url  : 'https://app.vidapulse.io/upgrade'
 *   }
 */

const env              = require('../config/env');
const { pool }         = require('../config/database');
const logger           = require('../config/logger');
const { emitEvent }    = require('../services/behavioralEventService');

// ── Plan hierarchy ────────────────────────────────────────────────────────
// Higher rank = more access. admin_lifetime has unlimited access.
const PLAN_RANK = {
  free          : 0,
  starter       : 1,
  pro           : 2,
  admin_lifetime: 99,
};

// ── Feature → minimum required plan ──────────────────────────────────────
// null  = available on all plans (no gate)
// 'starter' = requires starter or above
// 'pro'     = requires pro or above
//
// Matches the feature keys in the plans.features JSONB column (migration 004).
const FEATURE_PLAN_REQUIREMENTS = {
  // ── Free tier features (always accessible) ────────────────────────────
  total_plays         : null,
  play_rate           : null,
  unique_visitors     : null,
  domain_tracking     : null,
  embed_code          : null,

  // ── Starter+ features ─────────────────────────────────────────────────
  geography           : 'starter',
  device_breakdown    : 'starter',
  avg_time_watched    : 'starter',
  heatmap             : 'starter',  // engagement heatmap + drop-off (landing: Starter)

  // ── Growth-only features (internal plan key stays 'pro') ──────────────
  video_tracking      : 'pro',  // server-side pixel forwarding + tracking webhooks
  viewer_level        : 'pro',
  audience_segmentation: 'pro',
  conversion_tracking  : 'pro',
  events               : 'pro',
  reports              : 'pro',
  alerts               : 'pro',
  traffic_sources      : 'pro',
  insights             : 'pro',
};

// ── Video limits per plan ─────────────────────────────────────────────────
// Must match plans.video_limit column values seeded in migration 004.
// null = unlimited
const VIDEO_LIMIT = {
  free          : 1,
  starter       : 10,
  pro           : 20,   // "Growth" tier — landing caps Growth at 20 videos
  admin_lifetime: null,
};

// ─────────────────────────────────────────────────────────────────────────
// planGate(featureName)
//
// Middleware factory. Returns an Express middleware that:
//   1. Passes admin_lifetime through unconditionally
//   2. Resolves the minimum required plan for featureName
//   3. Compares PLAN_RANK to decide access
//   4. On deny: emits behavioral event + returns 403
//
// Unknown feature names (not in FEATURE_PLAN_REQUIREMENTS) are treated as
// free — i.e. no gate. This is intentionally permissive so a typo in a
// feature name never accidentally blocks legitimate users.
// ─────────────────────────────────────────────────────────────────────────

function planGate(featureName) {
  // Validate at definition time (not runtime) so misconfigurations surface
  // during startup / code review, not in production traffic.
  if (!(featureName in FEATURE_PLAN_REQUIREMENTS)) {
    logger.warn(`[planGate] Unknown feature name: "${featureName}" — gate will be a no-op`);
  }

  return function planGateMiddleware(req, res, next) {
    // admin_lifetime — unrestricted access, skip all checks
    if (req.user.plan === 'admin_lifetime') return next();

    const requiredPlan = FEATURE_PLAN_REQUIREMENTS[featureName] ?? null;

    // Feature is available on all plans (or unknown) — pass through
    if (!requiredPlan) return next();

    const userRank     = PLAN_RANK[req.user.plan]  ?? 0;
    const requiredRank = PLAN_RANK[requiredPlan]    ?? 99;

    // Access granted
    if (userRank >= requiredRank) return next();

    // Access denied — emit behavioral event (fire-and-forget, never throws)
    const eventKey = requiredPlan === 'pro' ? 'pro_feature_attempted' : 'free_limit_hit';
    emitEvent(req.user.id, eventKey, null, {
      feature      : featureName,
      required_plan: requiredPlan,
    });

    logger.debug(
      `[planGate] Denied — user ${req.user.id} (${req.user.plan}) tried ${featureName} (requires ${requiredPlan})`
    );

    return res.status(403).json({
      error        : 'plan_limit',
      feature      : featureName,
      required_plan: requiredPlan,
      current_plan : req.user.plan,
      upgrade_url  : `${env.APP_URL}/upgrade`,
    });
  };
}

// ─────────────────────────────────────────────────────────────────────────
// videoLimitGate
//
// Single middleware (not a factory) — attach directly to upload/create routes.
// Counts the user's current active videos and blocks if they've hit the cap.
//
// The count query is intentionally lightweight: COUNT(*) on an indexed
// WHERE clause (user_id + is_active). Runs only on upload/create requests,
// not on read requests.
// ─────────────────────────────────────────────────────────────────────────

/**
 * Pure video-limit check (no event, no response). Shared by videoLimitGate and
 * the internal MCP add_video tool.
 * @returns {Promise<null | {feature, required_plan, current_plan, current_count, video_limit}>}
 *   null when the user may add another video.
 */
async function checkVideoLimit(db, user) {
  if (user.plan === 'admin_lifetime') return null;            // no cap
  const limit = VIDEO_LIMIT[user.plan];
  if (limit === null || limit === undefined) return null;     // unlimited / unknown plan

  const { rows } = await db.query(
    `SELECT COUNT(*) AS video_count
     FROM   videos
     WHERE  user_id     = $1
       AND  is_active   = TRUE
       AND  is_archived = FALSE`,
    [user.id]
  );
  const currentCount = parseInt(rows[0].video_count, 10);
  if (currentCount < limit) return null;

  return {
    feature      : 'video_upload',
    required_plan: user.plan === 'free' ? 'starter' : 'pro',
    current_plan : user.plan,
    current_count: currentCount,
    video_limit  : limit,
  };
}

async function videoLimitGate(req, res, next) {
  let denied;
  try {
    denied = await checkVideoLimit(pool, req.user);
  } catch (err) {
    // Never block an upload due to a gate check failure: log and pass through
    logger.error(`[videoLimitGate] DB error for user ${req.user.id}: ${err.message}`);
    return next();
  }
  if (!denied) return next();

  // At or over the limit: emit event + deny
  emitEvent(req.user.id, 'free_limit_hit', null, {
    feature      : 'video_upload',
    required_plan: denied.required_plan,
    video_count  : denied.current_count,
    video_limit  : denied.video_limit,
  });

  logger.debug(
    `[videoLimitGate] Denied: user ${req.user.id} (${req.user.plan}) at limit (${denied.current_count}/${denied.video_limit})`
  );

  return res.status(403).json({
    error      : 'plan_limit',
    ...denied,
    upgrade_url: `${env.APP_URL}/upgrade`,
  });
}

module.exports = { planGate, videoLimitGate, checkVideoLimit, PLAN_RANK, FEATURE_PLAN_REQUIREMENTS, VIDEO_LIMIT };
