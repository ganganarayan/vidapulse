'use strict';

/**
 * alertService: turns the switches on the Alerts page into notifications.
 *
 *   as it happens  begins_to_watch, completes_video, watches_90_pct, cta_click,
 *                  new_domain_embed (called from routes/analytics.js)
 *   every hour     traffic_spike, viral_moment, sudden_dropoff, weekly_digest
 *                  (runScheduledRules, called from scheduledJobs)
 *
 * An alert is a row in in_app_notifications: the bell shows it, and the open
 * app also shows it as a browser notification. dispatched_at is set on insert
 * so an alert never enters the insight email queue (webhookSender).
 *
 * Nothing here throws into the caller: a viewer's request must not fail
 * because an alert did.
 */

const { pool } = require('../config/database');
const env      = require('../config/env');
const logger   = require('../config/logger');

const PLANS = ['pro', 'admin_lifetime']; // planGate: alerts = Growth

/**
 * Raise one alert, if its owner is active, on a plan with alerts, and has the
 * switch on. All of that is checked in the statement itself.
 *
 * While the previous alert with this key is unread, the new one adds to its
 * count and `many` replaces the text ({n} = the count). With a cooldown, a
 * repeat inside that time is dropped instead.
 *
 * @param {object}  a
 * @param {string}  a.userId
 * @param {string}  a.rule       alert_prefs key
 * @param {string} [a.videoId]
 * @param {string}  a.key        what counts as "the same alert"
 * @param {string}  a.one        text for the first one
 * @param {string} [a.many]      text once there are several, with {n}
 * @param {string} [a.cooldown]  SQL interval, e.g. '24 hours'
 */
async function raise({ userId, rule, videoId = null, key, one, many = one, cooldown = null }) {
  try {
    await pool.query(
      `INSERT INTO in_app_notifications AS n
         (user_id, video_id, insight_type, template_key, headline, dashboard_url,
          dispatched_at, alert_key)
       SELECT u.id, $2::uuid, 'alert_' || $3::text, 'multiple_insights', $5::text, $7::text, NOW(), $4::text
       FROM   users u
       JOIN   plans p             ON p.id = u.plan_id
       JOIN   user_preferences up ON up.user_id = u.id
       WHERE  u.id = $1
         AND  u.is_active = TRUE
         AND  p.name::text = ANY($8::text[])
         AND  up.alert_prefs ->> $3::text = 'true'
       ON CONFLICT (user_id, alert_key) WHERE alert_key IS NOT NULL DO UPDATE SET
         event_count = CASE WHEN n.is_read THEN 1 ELSE n.event_count + 1 END,
         headline    = CASE WHEN n.is_read THEN EXCLUDED.headline
                            ELSE replace($6::text, '{n}', (n.event_count + 1)::text) END,
         is_read     = FALSE,
         read_at     = NULL,
         created_at  = NOW()
       WHERE $9::text IS NULL OR n.created_at < NOW() - $9::text::interval`,
      [userId, videoId, rule, `${rule}:${key}`, one, many,
       videoId ? `${env.APP_URL}/dashboard/videos/${videoId}` : `${env.APP_URL}/dashboard`,
       PLANS, cooldown]
    );
  } catch (err) {
    logger.warn(`[alerts] ${rule} failed for user ${userId}: ${err.message}`);
  }
}

// ── As it happens ─────────────────────────────────────────────────────────

const q = (title) => `"${title || 'Your video'}"`;

function viewerStarted(userId, videoId, title) {
  return raise({
    userId, videoId, rule: 'begins_to_watch', key: videoId,
    one : `A viewer started watching ${q(title)}`,
    many: `{n} viewers started watching ${q(title)}`,
  });
}

function viewerCompleted(userId, videoId, title) {
  return raise({
    userId, videoId, rule: 'completes_video', key: videoId,
    one : `A viewer reached the end of ${q(title)}`,
    many: `{n} viewers reached the end of ${q(title)}`,
  });
}

function viewerPassed90(userId, videoId, title) {
  return raise({
    userId, videoId, rule: 'watches_90_pct', key: videoId,
    one : `A viewer got past 90% of ${q(title)}`,
    many: `{n} viewers got past 90% of ${q(title)}`,
  });
}

/** key = the tracking link or overlay clicked; name = its label, may be empty. */
function ctaClicked(userId, videoId, key, name) {
  const what = name ? `"${name}"` : 'your CTA';
  return raise({
    userId, videoId, rule: 'cta_click', key,
    one : `A viewer clicked ${what}`,
    many: `${what}: {n} clicks`,
  });
}

/** Called for every new session; only the first one ever on a domain counts. */
async function sessionStarted(userId, videoId, title, sessionId, domain) {
  if (!domain || domain === _appHost()) return; // our own preview is not an embed
  try {
    const { rows } = await pool.query(
      `SELECT 1 FROM user_preferences up
       WHERE  up.user_id = $1 AND up.alert_prefs ->> 'new_domain_embed' = 'true'
         AND  NOT EXISTS (SELECT 1 FROM analytics_sessions s
                          WHERE s.video_id = $2 AND s.domain = $3 AND s.id <> $4)`,
      [userId, videoId, domain, sessionId]
    );
    if (!rows.length) return;
  } catch (err) {
    logger.warn(`[alerts] new_domain_embed check failed: ${err.message}`);
    return;
  }
  await raise({
    userId, videoId, rule: 'new_domain_embed', key: `${videoId}:${domain}`,
    one: `${q(title)} is now showing on a new domain: ${domain}`,
    cooldown: '100 years', // two first visits at once are still one alert
  });
}

function _appHost() {
  try { return new URL(env.APP_URL).hostname; } catch { return ''; }
}

// ── Every hour ────────────────────────────────────────────────────────────

// Owners a rule applies to; raise() checks again, this only keeps the scan small.
const OWNERS = `
  SELECT u.id FROM users u
  JOIN   plans p             ON p.id = u.plan_id
  JOIN   user_preferences up ON up.user_id = u.id
  WHERE  u.is_active = TRUE
    AND  p.name::text = ANY($1::text[])
    AND  up.alert_prefs ->> $2::text = 'true'`;

/** Plays in the last 24 hours at least 3x the daily average of the 7 days before. */
async function _trafficSpike() {
  const { rows } = await pool.query(
    `SELECT v.id, v.user_id, v.title,
            COUNT(*) FILTER (WHERE s.started_at >= NOW() - INTERVAL '24 hours')::int AS plays,
            COUNT(*) FILTER (WHERE s.started_at <  NOW() - INTERVAL '24 hours')::int AS before
     FROM   videos v
     JOIN   analytics_sessions s ON s.video_id = v.id AND s.play_count > 0
                                AND s.started_at >= NOW() - INTERVAL '8 days'
     WHERE  v.is_active = TRUE AND v.user_id IN (${OWNERS})
     GROUP  BY v.id`,
    [PLANS, 'traffic_spike']
  );
  for (const r of rows) {
    // Under a play a day there is no "usual" to compare with.
    if (r.plays < 10 || r.before < 7 || r.plays < 3 * (r.before / 7)) continue;
    await raise({
      userId: r.user_id, videoId: r.id, rule: 'traffic_spike', key: r.id, cooldown: '24 hours',
      one: `Traffic spike: ${q(r.title)} got ${r.plays} plays in 24 hours, usually about ${Math.round(r.before / 7)} a day`,
    });
  }
}

/** Crossed 1,000 plays in 24 hours (the 24 hours before that were under 1,000). */
async function _viralMoment() {
  const { rows } = await pool.query(
    `SELECT v.id, v.user_id, v.title,
            COUNT(*) FILTER (WHERE s.started_at >= NOW() - INTERVAL '24 hours')::int AS plays,
            COUNT(*) FILTER (WHERE s.started_at <  NOW() - INTERVAL '24 hours')::int AS before
     FROM   videos v
     JOIN   analytics_sessions s ON s.video_id = v.id AND s.play_count > 0
                                AND s.started_at >= NOW() - INTERVAL '48 hours'
     WHERE  v.is_active = TRUE AND v.user_id IN (${OWNERS})
     GROUP  BY v.id`,
    [PLANS, 'viral_moment']
  );
  for (const r of rows) {
    if (r.plays < 1000 || r.before >= 1000) continue;
    await raise({
      userId: r.user_id, videoId: r.id, rule: 'viral_moment', key: r.id, cooldown: '48 hours',
      one: `Viral moment: ${q(r.title)} passed 1,000 plays in under 24 hours`,
    });
  }
}

/**
 * Play rate under 30% on each of the last 3 full days (IST), counting only
 * days with 5 or more visits. Videos never played are left out: Drive, Loom
 * and the like report no plays at all.
 */
async function _lowPlayRate() {
  const { rows } = await pool.query(
    `SELECT v.id, v.user_id, v.title
     FROM   videos v
     JOIN   LATERAL (
              SELECT (s.started_at AT TIME ZONE 'Asia/Kolkata')::date AS day
              FROM   analytics_sessions s
              WHERE  s.video_id = v.id AND s.started_at >= NOW() - INTERVAL '5 days'
              GROUP  BY 1
              HAVING COUNT(*) >= 5
                 AND COUNT(*) FILTER (WHERE s.play_count > 0) < 0.3 * COUNT(*)
            ) d ON d.day BETWEEN (NOW() AT TIME ZONE 'Asia/Kolkata')::date - 3
                             AND (NOW() AT TIME ZONE 'Asia/Kolkata')::date - 1
     WHERE  v.is_active = TRUE AND v.total_plays > 0 AND v.user_id IN (${OWNERS})
     GROUP  BY v.id
     HAVING COUNT(*) = 3`,
    [PLANS, 'sudden_dropoff']
  );
  for (const r of rows) {
    await raise({
      userId: r.user_id, videoId: r.id, rule: 'sudden_dropoff', key: r.id, cooldown: '7 days',
      one: `Fewer than 30% of visitors played ${q(r.title)}, 3 days in a row`,
    });
  }
}

/** Monday from 08:00 IST: last week's (Monday to Sunday) plays and top videos. */
async function _weeklyDigest(now) {
  const ist = new Date(now.getTime() + 330 * 60_000);
  if (ist.getUTCDay() !== 1 || ist.getUTCHours() < 8) return;

  const { rows } = await pool.query(
    `SELECT o.id AS user_id,
            COALESCE(SUM(t.plays), 0)::int AS plays,
            (ARRAY_AGG(t.title || ' (' || t.plays || ')' ORDER BY t.plays DESC)
               FILTER (WHERE t.plays IS NOT NULL))[1:3] AS top
     FROM   (${OWNERS}) o
     LEFT   JOIN LATERAL (
              SELECT v.title, COUNT(*)::int AS plays
              FROM   videos v
              JOIN   analytics_sessions s ON s.video_id = v.id AND s.play_count > 0
              WHERE  v.user_id = o.id AND v.is_active = TRUE
                AND  (s.started_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $3::date - 7 AND $3::date - 1
              GROUP  BY v.id
            ) t ON TRUE
     GROUP  BY o.id`,
    [PLANS, 'weekly_digest', ist.toISOString().slice(0, 10)]
  );
  for (const r of rows) {
    await raise({
      userId: r.user_id, rule: 'weekly_digest', key: 'digest', cooldown: '2 days',
      one: r.plays
        ? `Last week: ${r.plays} play${r.plays === 1 ? '' : 's'}. Top: ${r.top.join(', ')}`
        : 'Last week: no plays on your videos',
    });
  }
}

/** Each rule on its own, so one failing does not stop the others. */
async function runScheduledRules(now = new Date()) {
  for (const rule of [_trafficSpike, _viralMoment, _lowPlayRate, _weeklyDigest]) {
    try { await rule(now); }
    catch (err) { logger.error(`[alerts] ${rule.name} failed: ${err.message}`); }
  }
}

module.exports = {
  viewerStarted, viewerCompleted, viewerPassed90, ctaClicked, sessionStarted, runScheduledRules,
};
