'use strict';

/**
 * MCP tools that go through the app's own /api routes as the user, so numbers,
 * validation and limits are exactly the dashboard's. Each video tool checks
 * ownership first: some routes let admins open any video, these tools do not.
 *
 * A few routes leave the plan check to the dashboard page. Here it is done
 * before the call (planLimit), because there is no page in between.
 */

const { z } = require('zod');

const BREAKDOWN_FEATURE = {
  domain: 'domain_tracking',
  country: 'geography', region: 'geography', city: 'geography',
  device: 'device_breakdown', browser: 'device_breakdown',
  referrer: 'traffic_sources', campaign_ad: 'traffic_sources',
  utm_source: 'traffic_sources', utm_medium: 'traffic_sources', utm_campaign: 'traffic_sources',
  utm_term: 'traffic_sources', utm_content: 'traffic_sources',
};
const DAILY_FEATURE = {
  plays: 'total_plays', viewers: 'unique_visitors', play_rate: 'play_rate',
  avg_watch: 'avg_time_watched', completions: 'avg_time_watched', watch_seconds: 'avg_time_watched',
};

const day     = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();
const confirm = z.boolean().optional().describe('Leave out for a preview. true only after the user has approved the preview');
const webUrl  = z.string().max(2000).regex(/^https?:\/\//, 'must start with http:// or https://');

function register({ server, withUser, deps, READ, videoId, ok, fail, planLimit, getOwnedVideo }) {
  const { db } = deps;
  const CHANGE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

  /** Run a route; shape(body) on success, a compact error otherwise. */
  async function viaApi(user, method, path, shape, body) {
    const r = await deps.callApi(user, method, path, body);
    if (r.status < 400) return ok(shape(r.body));
    const { error, message, fields, feature, required_plan, current_plan } = r.body || {};
    return fail({ error: error || `http_${r.status}`, message, fields, feature, required_plan, current_plan });
  }

  const tool = (name, title, description, inputSchema, annotations, fn) =>
    server.registerTool(name, { title, description, inputSchema, annotations }, withUser(name, fn));

  /** A tool about one of the caller's own videos. feature(args) = plan feature it needs, if any. */
  const videoTool = (name, title, description, extra, annotations, feature, fn) =>
    tool(name, title, description, { video_id: videoId, ...extra }, annotations, async (user, args) => {
      const lock = feature && planLimit(user, feature(args));
      if (lock) return fail(lock);
      const video = await getOwnedVideo(db, user.id, args.video_id);
      if (!video) return fail({ error: 'not_found' });
      return fn(user, args, video);
    });

  const preview = (will) => ok({ preview: true, will, next: 'Nothing has changed yet. Call again with confirm=true once the user approves.' });

  // ── reading ──────────────────────────────────────────────────────────────

  tool('get_overview', 'Get overview',
    'The last 30 days across all of the caller\'s videos: plays, unique viewers, play rate, change against the 30 days before (trends, in %), and the top 5 videos (all time). Starter and above also get watch time and top countries.',
    {}, READ,
    (user) => viaApi(user, 'GET', '/user/overview', (o) => {
      const out = {
        total_videos: o.total_videos, plays: o.total_plays, unique_viewers: o.unique_viewers, play_rate_pct: o.play_rate_pct,
        trends: { plays: o.trends.total_plays, unique_viewers: o.trends.unique_viewers, play_rate_pct: o.trends.play_rate_pct },
        top_videos: o.top_videos.map((v) => ({ id: v.id, title: v.title, plays: Number(v.total_plays) || 0, unique_viewers: Number(v.unique_viewers) || 0 })),
      };
      const lock = planLimit(user, 'avg_time_watched');
      if (lock) return { ...out, locked: { watch_time: lock.required_plan, top_countries: lock.required_plan } };
      return {
        ...out,
        avg_watch_seconds: o.avg_watch_seconds, avg_watch_pct: o.avg_watch_pct, total_watch_seconds: o.total_watch_seconds,
        trends: { ...out.trends, avg_watch_seconds: o.trends.avg_watch_seconds, avg_watch_pct: o.trends.avg_watch_pct },
        top_countries: o.top_countries,
      };
    }));

  videoTool('get_daily_stats', 'Get daily stats',
    'One metric of one video, day by day (UTC days). plays, viewers and play_rate are on every plan; avg_watch (average % watched), completions and watch_seconds need Starter. total is the sum, or the average for play_rate and avg_watch.',
    {
      metric: z.enum(Object.keys(DAILY_FEATURE)),
      from  : day.describe('First day, YYYY-MM-DD. Default: the day the video was added'),
      to    : day.describe('Last day, YYYY-MM-DD. Default: today'),
    }, READ, (a) => DAILY_FEATURE[a.metric],
    (user, a) => {
      const q = new URLSearchParams({ metric: a.metric });
      if (a.from) q.set('from', a.from);
      if (a.to)   q.set('to', a.to);
      return viaApi(user, 'GET', `/videos/${a.video_id}/analytics/daily?${q}`, (b) => ({
        metric: a.metric, total: b.total,
        days  : b.data.map((d) => ({ date: String(d.date).slice(0, 10), value: d.value })),
      }));
    });

  videoTool('get_breakdown', 'Get audience or traffic breakdown',
    'Where one video\'s audience comes from, top 25. by=domain (pages it is embedded on) is on every plan; country, region, city, device and browser need Starter; referrer, campaign_ad (campaign, ad set, ad) and the utm_ fields need Growth. Domain, referrer and campaign rows count page visits, the others count plays.',
    { by: z.enum(Object.keys(BREAKDOWN_FEATURE)) }, READ, (a) => BREAKDOWN_FEATURE[a.by],
    (user, a) => viaApi(user, 'GET', `/videos/${a.video_id}/analytics/breakdown?by=${a.by}`,
      (b) => ({ by: a.by, total: b.total, rows: b.data })));

  videoTool('get_insights', 'Get insights',
    'What VidaPulse\'s rules found in one video\'s numbers, most important first, each with a suggested action. Growth plan.',
    {}, READ, () => 'insights',
    (user, a) => viaApi(user, 'GET', `/videos/${a.video_id}/insights`, (b) => ({
      status  : b.insight_status,
      insights: b.insights.map((i) => ({
        type: i.insight_type, severity: i.severity, at_second: i.timestamp_seconds,
        headline: i.headline, body: i.body, action: i.action_prompt, generated_at: i.generated_at,
      })),
    })));

  videoTool('get_watch_funnel', 'Get watch funnel',
    'Four steps for one video: landed on the page, started, reached 50%, completed. Growth plan.',
    {}, READ, () => 'events',
    (user, a) => viaApi(user, 'GET', `/user/funnel?video_id=${a.video_id}`, (b) => ({ steps: b.steps })));

  videoTool('list_viewer_sessions', 'List viewer sessions',
    'The most recent visits to one video, newest first, at most 60: when, device, country, city, how far they got, whether they finished. Viewers are anonymous. Growth plan.',
    { limit: z.number().int().min(1).max(60).default(20) }, READ, () => 'viewer_level',
    (user, a) => viaApi(user, 'GET', `/videos/${a.video_id}/viewer-engagement`, (b) => ({
      sessions: b.sessions.slice(0, a.limit).map((s) => ({
        date: s.date, device: s.device, browser: s.browser, country: s.country, city: s.city,
        plays: s.play_count, max_watch_pct: s.max_watch_pct, reached_end: s.reached_end,
      })),
    })));

  tool('list_cta_links', 'List CTA links',
    'The caller\'s CTA tracking links with their clicks. tracking_url is the address to put behind the button. Growth plan.',
    {}, READ, async (user) => {
      const lock = planLimit(user, 'conversion_tracking');
      if (lock) return fail(lock);
      return viaApi(user, 'GET', '/cta-links', (b) => ({
        limit: b.limit,
        links: b.cta_links.map((l) => ({ ...l, tracking_url: trackingUrl(l.id) })),
      }));
    });
  const trackingUrl = (id) => `${deps.appUrl}/api/analytics/cta/link/${id}`;

  videoTool('get_player_settings', 'Get player settings',
    'How the player of one video behaves (autoplay, controls, resume, loop, colour) and its timed CTA buttons.',
    {}, READ, null,
    (user, a) => viaApi(user, 'GET', `/videos/${a.video_id}/player-settings`, (b) => b));

  // ── changing ─────────────────────────────────────────────────────────────

  videoTool('rename_video', 'Rename video',
    'Changes the title of one video in VidaPulse. Without confirm=true it only shows what would change.',
    { title: z.string().trim().min(1).max(500), confirm }, { ...CHANGE, idempotentHint: true }, null,
    (user, a, video) => (a.confirm !== true
      ? preview(`Rename "${video.title}" to "${a.title}"`)
      : viaApi(user, 'PATCH', `/videos/${a.video_id}`, (b) => ({ video: { id: b.video.id, title: b.video.title } }), { title: a.title })));

  videoTool('archive_video', 'Archive or restore video',
    'Moves one video to the archive (archive=true) or back (archive=false). Archiving frees a place in the plan\'s video limit and keeps the numbers. Without confirm=true it only shows what would change.',
    { archive: z.boolean(), confirm }, { ...CHANGE, idempotentHint: true }, null,
    (user, a, video) => (a.confirm !== true
      ? preview(`${a.archive ? 'Archive' : 'Restore'} "${video.title}"`)
      : viaApi(user, 'PATCH', `/videos/${a.video_id}/archive`, () => ({ id: a.video_id, archived: a.archive }), { archive: a.archive })));

  videoTool('update_player_settings', 'Update player settings',
    'Changes the player of one video wherever it is embedded, at once. Send only what should change. cta_overlays replaces the whole list of timed buttons (at most 3), so read get_player_settings first and send the ones to keep too; the buttons show only when cta_enabled is true. Without confirm=true it only shows what would change.',
    {
      settings: z.object({
        autoplay: z.boolean(), autoplay_muted: z.boolean(), start_muted: z.boolean(),
        show_seek_bar: z.boolean(), show_time: z.boolean(), show_play_pause_btn: z.boolean(),
        show_playback_speed: z.boolean(), show_fullscreen_btn: z.boolean(), show_volume_control: z.boolean(),
        show_rewind_forward: z.boolean(), resume_playback: z.boolean(), loop: z.boolean(),
        accent_color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
        cta_enabled: z.boolean(),
        cta_overlays: z.array(z.object({
          id: z.string().min(1).max(40).describe('Keep the id of an existing button; any new short text for a new one'),
          label: z.string().min(1).max(80),
          url: webUrl,
          start_second: z.number().min(0).max(86400),
          dim_after_seconds: z.number().min(0).max(600).optional(),
          x: z.number().min(0).max(100).optional().describe('Button centre, % from the left'),
          y: z.number().min(0).max(100).optional().describe('Button centre, % from the top'),
          w: z.number().min(5).max(95).optional().describe('Button width, % of the player'),
        })).max(3),
      }).partial().strict(),
      confirm,
    }, { ...CHANGE, idempotentHint: true }, null,
    async (user, a, video) => {
      if (Object.keys(a.settings).length === 0) return fail({ error: 'nothing_to_update' });
      const path = `/videos/${a.video_id}/player-settings`;
      if (a.confirm === true) return viaApi(user, 'PATCH', path, (b) => b, a.settings);
      const now = await deps.callApi(user, 'GET', path);
      return preview({
        video: video.title,
        changes: Object.fromEntries(Object.entries(a.settings).map(([k, v]) => [k, { from: now.body?.settings?.[k], to: v }])),
      });
    });

  tool('create_cta_link', 'Create CTA link',
    'Creates a tracking link that counts clicks and sends people on to destination_url. The destination cannot be changed later. At most 20 per account. Growth plan. Without confirm=true it only shows what would be created.',
    {
      cta_name       : z.string().trim().min(1).max(200).describe('Button name, such as "Book a call"'),
      page_name      : z.string().trim().max(200).optional().describe('Page the button is on'),
      destination_url: webUrl,
      confirm,
    }, CHANGE,
    async (user, { confirm: yes, ...link }) => {
      const lock = planLimit(user, 'conversion_tracking');
      if (lock) return fail(lock);
      if (yes !== true) return preview({ create_cta_link: link });
      return viaApi(user, 'POST', '/cta-links', (b) => ({ link: { ...b.cta_link, tracking_url: trackingUrl(b.cta_link.id) } }), link);
    });
}

module.exports = { register };
