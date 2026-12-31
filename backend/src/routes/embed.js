'use strict';

/**
 * Embed route — /embed/:videoId
 *
 * Serves a self-contained HTML page that:
 *   1. Plays the video using the appropriate player for the source type
 *   2. Tracks play/pause/seek/end/heartbeat events automatically
 *   3. Reports analytics to /api/analytics/session + /api/analytics/ping
 *
 * The user embeds ONE line on their page:
 *   <iframe src="https://vidapulse.../embed/VIDEO_ID" width="560" height="315"
 *           frameborder="0" allow="autoplay; fullscreen" allowfullscreen></iframe>
 *
 * No JavaScript or extra steps required on the embedding page.
 * Tracking runs entirely inside the iframe.
 */

const express = require('express');
const router  = express.Router();
const { pool }  = require('../config/database');
const logger    = require('../config/logger');
const env       = require('../config/env');
const { parseMetaEvents, STANDARD_EVENTS } = require('../tracking/metaEvents');

// ── Allow this route to be framed by any domain ───────────────────────────
router.use((req, res, next) => {
  // Remove X-Frame-Options so iframe embedding works everywhere
  res.removeHeader('X-Frame-Options');
  // YouTube refuses to play (error 153) when the page around its player sends no
  // referrer, and helmet's default is no-referrer. This sends the origin only,
  // never the address with the video id or the visitor's parameters.
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // frame-ancestors * allows embedding on any domain
  res.setHeader('Content-Security-Policy', "frame-ancestors *; default-src * 'unsafe-inline' 'unsafe-eval' data: blob:");
  next();
});

// ─────────────────────────────────────────────────────────────────────────
// GET /embed/:videoId
// ─────────────────────────────────────────────────────────────────────────

router.get('/:videoId', async (req, res) => {
  // A host page builder's URL-param forwarder can append the token onto our src
  // as ".../embed/<id>&r=<token>" (it does src + "&r=" + value — a leading & and
  // no '?'), so the route param may carry a trailing "&...". Strip it to the clean
  // id for validation + lookup; the player still reads the token from location.href.
  const videoId = String(req.params.videoId).split(/[&?]/)[0];

  // Basic UUID validation
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(videoId)) {
    return res.status(400).send(errorPage('Invalid video ID'));
  }

  try {
    // Join the owner and require the owner be active — a deactivated owner's
    // videos are frozen (won't play) until the account is restored.
    const { rows: [video] } = await pool.query(
      `SELECT v.id, v.title, v.source_type, v.original_url, v.playable_url, v.processing_status,
              COALESCE(p.name::text, 'free') AS owner_plan,
              ts.enabled       AS track_enabled,
              ts.pixel_id      AS track_pixel_id,
              ts.event_mapping AS track_mapping
       FROM   videos v
       JOIN   users  u ON u.id = v.user_id
       LEFT JOIN plans p ON p.id = u.plan_id
       LEFT JOIN video_tracking_settings ts ON ts.video_id = v.id
       WHERE  v.id = $1 AND v.is_active = TRUE AND u.is_active = TRUE`,
      [videoId]
    );

    if (!video) return res.status(404).send(errorPage('Video not found'));

    if (video.processing_status === 'failed') {
      return res.status(200).type('html').send(errorPage('This video is not available.'));
    }
    if (video.processing_status !== 'completed') {
      return res.status(200).type('html').send(loadingPage(video.title));
    }

    // Use APP_URL from env — never reconstruct from req.protocol which can be
    // 'http' behind Railway's reverse proxy, causing Mixed Content blocking.
    const apiBase  = env.APP_URL;
    const videoUrl = video.playable_url || video.original_url;

    // Load player settings (non-fatal — falls back to defaults)
    const DEFAULTS = {
      autoplay: false, autoplay_muted: true, start_muted: true,
      show_seek_bar: true, show_time: false, show_play_pause_btn: true, show_playback_speed: true,
      show_fullscreen_btn: true, show_volume_control: true, show_rewind_forward: true,
      resume_playback: false, loop: false, accent_color: '#F59E0B',
      cta_enabled: false, cta_overlays: [],
    };
    let playerSettings = { ...DEFAULTS };
    try {
      const { rows: [ps] } = await pool.query(
        `SELECT autoplay, autoplay_muted, start_muted, show_seek_bar, show_time,
                show_play_pause_btn, show_playback_speed, show_fullscreen_btn,
                show_volume_control, show_rewind_forward, resume_playback, loop, accent_color,
                cta_enabled, cta_overlays
         FROM   video_player_settings WHERE video_id = $1`,
        [videoId]
      );
      if (ps) playerSettings = { ...DEFAULTS, ...ps };
    } catch (_) { /* use defaults */ }

    // Resolve viewer-tracking config. THIS video's pixel fires ONLY when the
    // owner is Pro+, enabled tracking, and set a pixel id — a different video
    // can carry a different pixel id entirely. map = event → the LIST of Meta
    // event names for that event (the mapping cell is comma-separated).
    const ownerPro     = video.owner_plan === 'pro' || video.owner_plan === 'admin_lifetime';
    const trackEnabled = ownerPro && video.track_enabled === true && !!video.track_pixel_id;
    const trackMap     = {};
    if (trackEnabled && video.track_mapping && typeof video.track_mapping === 'object') {
      for (const [k, v] of Object.entries(video.track_mapping)) {
        const names = parseMetaEvents(v?.meta);
        if (names.length) trackMap[k] = names;
      }
    }
    const tracking = { enabled: trackEnabled, pixelId: trackEnabled ? video.track_pixel_id : null, map: trackMap };

    res.type('html').send(buildEmbedPage(video, videoUrl, apiBase, playerSettings, tracking));

  } catch (err) {
    logger.error(`[embed] ${err.message}`, { videoId });
    return res.status(500).send(errorPage('Server error — please try again.'));
  }
});

// ─────────────────────────────────────────────────────────────────────────
// HTML builders
// ─────────────────────────────────────────────────────────────────────────

function buildEmbedPage(video, videoUrl, apiBase, ps = {}, tracking = {}) {
  const { id, title, source_type } = video;

  // Meta Pixel — the OWNER's pixel only, injected when the owner (Pro+) enabled
  // tracking and set a pixel id. There is NO global VidaPulse pixel here. The
  // standard fbq snippet inits the owner's pixel; trackEvent() (in trackerCore)
  // fires the mapped standard events on watch milestones.
  const trackEnabled = !!(tracking.enabled && tracking.pixelId);
  const trackingMap  = tracking.map || {};
  const metaPixelInit = trackEnabled
    ? `!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');fbq('init',${JSON.stringify(tracking.pixelId)});`
    : '';

  // Individual player settings — every control has its own toggle
  const autoplay          = ps.autoplay              ?? false;
  const startMuted        = ps.start_muted           ?? true;
  const showPlayPause     = ps.show_play_pause_btn   ?? true;
  const showSeekBar       = ps.show_seek_bar         ?? true;
  const showTime          = ps.show_time             ?? false;
  const showSpeed         = ps.show_playback_speed   ?? true;
  const showFullscreen    = ps.show_fullscreen_btn   ?? true;
  const showVolumeControl = ps.show_volume_control   ?? true;
  const showRewindFwd     = ps.show_rewind_forward   ?? true;
  const resumePlay        = ps.resume_playback       ?? false;
  const loopVideo         = ps.loop                 ?? false;

  // ── Timed CTA overlays ───────────────────────────────────────────────
  // Sticky buttons that appear over the video at a start second and never hide
  // (they only dim). Re-sanitised server-side so a bad row can never inject
  // markup or a non-http scheme. Only kept when the feature is enabled.
  const ctaEnabled  = (ps.cta_enabled ?? false) === true;
  const rawOverlays = Array.isArray(ps.cta_overlays) ? ps.cta_overlays : [];
  const ctaOverlays = ctaEnabled ? rawOverlays.slice(0, 3).map((o, i) => {
    const url = String(o?.url ?? '').trim();
    if (!/^https?:\/\//i.test(url)) return null;
    const num = (v, d, lo, hi) => {
      const n = Number(v); if (!Number.isFinite(n)) return d;
      return Math.min(hi, Math.max(lo, n));
    };
    return {
      id           : String(o?.id ?? `cta-${i + 1}`).trim().slice(0, 40) || `cta-${i + 1}`,
      label        : String(o?.label ?? 'Learn more').trim().slice(0, 80) || 'Learn more',
      url          : url.slice(0, 2000),
      start        : num(o?.start_second, 0, 0, 86400),
      dimAfter     : num(o?.dim_after_seconds, 10, 0, 600),
      x            : num(o?.x, 50, 0, 100),
      y            : num(o?.y, 85, 0, 100),
      w            : num(o?.w, 40, 5, 95),
    };
  }).filter(Boolean) : [];

  // Non-scrubbable time display: only when Show Time is on AND the seek bar
  // is off (the seek bar already shows time when present).
  const showTimeOnly = showTime && !showSeekBar;

  // Show the control bar only if at least one individual control is enabled
  const anyControls = showPlayPause || showSeekBar || showTime || showSpeed || showFullscreen || showVolumeControl;

  let playerHtml  = '';
  let extraScript = '';
  let extraStyles = '';

  // ── YouTube ─────────────────────────────────────────────────────────
  // controls:0 removes all native YouTube UI (title bar, control bar,
  // YouTube logo in bar, "Watch on YouTube" text).
  // We render our own identical custom overlay instead.
  // The only remaining YouTube branding is the tiny hover watermark in
  // the bottom-right corner — unavoidable per YouTube's ToS.
  if (source_type === 'youtube') {
    const ytId = extractYouTubeId(videoUrl);
    const hasBar = showSeekBar || showTimeOnly || showSpeed || showFullscreen || showVolumeControl;

    // ── Control HTML (mirrors native video section) ──────────────────
    const volHtml = showVolumeControl
      ? `<button class="vp-btn" id="vp-vol-btn" title="Mute">
           <svg id="vp-vol-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
         </button>
         <input type="range" id="vp-vol" min="0" max="100" value="100">` : '';
    const skHtml = showSeekBar
      ? `<span id="vp-cur">0:00</span>
         <input type="range" id="vp-seek" min="0" max="1000" value="0">
         <span id="vp-rem">-0:00</span>` : '';
    const tmHtml = showTimeOnly
      ? `<span id="vp-time">0:00&nbsp;/&nbsp;0:00</span>` : '';
    const spSel = showSpeed
      ? `<select id="vp-speed">
           <option value="0.25">0.25×</option><option value="0.5">0.5×</option>
           <option value="1" selected>1×</option>
           <option value="1.25">1.25×</option><option value="1.5">1.5×</option>
           <option value="2">2×</option>
         </select>` : '';
    const fsBtn = showFullscreen
      ? `<button class="vp-btn" id="vp-fs" title="Fullscreen">
           <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>
         </button>` : '';
    const leftGroup  = (volHtml || skHtml || tmHtml) ? `<div id="vp-left">${volHtml}${skHtml}${tmHtml}</div>` : '';
    const rightGroup = (spSel || fsBtn)    ? `<div id="vp-right">${spSel}${fsBtn}</div>`   : '';

    const skipBackBtn = showRewindFwd
      ? `<button id="vp-rwd" class="vp-skip-btn" title="Rewind 10s">
           <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 .49-3.99"/></svg><span>10</span>
         </button>` : '';
    const skipFwdBtn = showRewindFwd
      ? `<button id="vp-fwd" class="vp-skip-btn" title="Forward 10s">
           <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-.49-3.99"/></svg><span>10</span>
         </button>` : '';
    const mutePlayHtml = showPlayPause
      ? `<button id="vp-mute-c" title="Unmute">
           <svg id="vp-mute-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
             <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
             <line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>
           </svg>
         </button>
         <button id="vp-play-c" title="Play">
           <svg id="vp-play-icon" width="28" height="28" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>
         </button>` : '';
    const ytCenterHtml = (showPlayPause || showRewindFwd)
      ? `<div id="vp-center">${skipBackBtn}${mutePlayHtml}${skipFwdBtn}</div>` : '';
    const ytResumeHtml = resumePlay
      ? `<div id="vp-resume" style="display:none;bottom:8px">
           <button id="vp-res-start">&#x21BA; Start Over</button>
           <button id="vp-res-cont">&#x25B6; Resume</button>
         </div>` : '';

    playerHtml = `
      <div id="yt-wrap" style="position:relative;width:100%;height:100%">
        <div id="yt-player" style="position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none"></div>
        ${ytCenterHtml}
        ${ytResumeHtml}
        ${hasBar ? `<div id="vp-bar">${leftGroup}${rightGroup}</div>` : ''}
      </div>`;

    // ── Same CSS as native video section ─────────────────────────────
    extraStyles = `
      #vp-resume{
        position:absolute;left:0;right:0;
        display:flex;justify-content:center;align-items:center;gap:10px;
        padding:0 12px;z-index:10;
      }
      #vp-resume button{
        background:rgba(22,22,22,0.88);
        border:1px solid rgba(255,255,255,0.18);
        color:#fff;font-size:12px;font-family:sans-serif;
        padding:7px 20px;border-radius:7px;cursor:pointer;
        backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);
        transition:background .15s,transform .1s;
        white-space:nowrap;touch-action:manipulation;
      }
      #vp-resume button:hover{background:rgba(52,52,52,0.95);}
      #vp-resume button:active{transform:scale(.97);}
      #vp-res-cont{border-color:rgba(245,158,11,0.45);}
      #vp-res-cont:hover{background:rgba(245,158,11,0.18);}
      .vp-skip-btn{
        display:flex;flex-direction:column;align-items:center;justify-content:center;
        gap:3px;width:42px;height:42px;border-radius:50%;
        background:rgba(0,0,0,.42);border:none;color:#fff;cursor:pointer;
        transition:background .15s,transform .15s;touch-action:manipulation;
      }
      .vp-skip-btn:hover{background:rgba(0,0,0,.68);transform:scale(1.1);}
      .vp-skip-btn:active{transform:scale(.9);}
      .vp-skip-btn span{font-size:9px;font-family:sans-serif;font-weight:700;line-height:1;}
      #vp-center{
        position:absolute;inset:0;
        display:flex;align-items:center;justify-content:center;gap:18px;
        opacity:0;transition:opacity .25s;pointer-events:none;
      }
      #player-wrap.vp-paused #vp-center,
      #player-wrap.vp-active #vp-center{opacity:1;pointer-events:auto;}
      #vp-play-c{
        width:70px;height:70px;border-radius:50%;
        background:rgba(245,158,11,.92);border:none;color:#fff;cursor:pointer;
        display:flex;align-items:center;justify-content:center;
        box-shadow:0 4px 24px rgba(0,0,0,.5);
        transition:transform .15s,background .15s;
        padding-left:4px;touch-action:manipulation;
      }
      #vp-play-c.vp-pause-mode{padding-left:0;}
      #vp-play-c:hover{background:rgba(245,158,11,1);transform:scale(1.08);}
      #vp-play-c:active{transform:scale(.96);}
      #vp-mute-c{
        width:46px;height:46px;border-radius:50%;
        background:rgba(0,0,0,.55);border:2px solid rgba(255,255,255,.35);
        color:#fff;cursor:pointer;
        display:flex;align-items:center;justify-content:center;
        transition:background .15s,transform .15s;touch-action:manipulation;
      }
      #vp-mute-c:hover{background:rgba(0,0,0,.75);transform:scale(1.08);}
      #vp-mute-c.vp-unmuted{border-color:rgba(245,158,11,.6);color:#f59e0b;}
      #vp-bar{
        position:absolute;bottom:0;left:0;right:0;
        padding:10px 12px 12px;
        background:linear-gradient(transparent,rgba(0,0,0,.85));
        display:flex;align-items:center;gap:8px;
        opacity:0;transition:opacity .25s;pointer-events:none;
      }
      #player-wrap.vp-paused #vp-bar,
      #player-wrap.vp-active #vp-bar{opacity:1;pointer-events:auto;}
      #vp-left{display:flex;align-items:center;gap:6px;flex:1;min-width:0;}
      #vp-right{display:flex;align-items:center;gap:6px;flex-shrink:0;}
      .vp-btn{background:none;border:none;color:#fff;cursor:pointer;
        padding:4px;display:flex;align-items:center;flex-shrink:0;
        touch-action:manipulation;}
      .vp-btn:hover{color:#f59e0b;}
      #vp-vol{
        width:56px;-webkit-appearance:none;appearance:none;
        height:4px;border-radius:2px;flex-shrink:0;
        background:linear-gradient(to right,#f59e0b var(--vol,100%),rgba(255,255,255,.25) var(--vol,100%));
        cursor:pointer;outline:none;
      }
      #vp-vol::-webkit-slider-thumb{
        -webkit-appearance:none;width:11px;height:11px;
        border-radius:50%;background:#f59e0b;cursor:pointer;
        box-shadow:0 1px 4px rgba(0,0,0,.5);
      }
      #vp-vol::-moz-range-thumb{
        width:11px;height:11px;border-radius:50%;
        background:#f59e0b;cursor:pointer;border:none;
      }
      #vp-cur,#vp-rem,#vp-time{
        color:rgba(255,255,255,.8);font-size:11px;white-space:nowrap;
        flex-shrink:0;font-family:sans-serif;
      }
      #vp-rem{color:rgba(255,255,255,.55);}
      #vp-time{flex:1;font-variant-numeric:tabular-nums;}
      #vp-seek{
        flex:1;-webkit-appearance:none;appearance:none;
        height:4px;border-radius:2px;
        background:linear-gradient(to right,#f59e0b var(--pct,0%),rgba(255,255,255,.25) var(--pct,0%));
        cursor:pointer;outline:none;min-width:40px;
      }
      #vp-seek::-webkit-slider-thumb{
        -webkit-appearance:none;width:13px;height:13px;
        border-radius:50%;background:#f59e0b;cursor:pointer;
        box-shadow:0 1px 4px rgba(0,0,0,.5);
      }
      #vp-seek::-moz-range-thumb{
        width:13px;height:13px;border-radius:50%;
        background:#f59e0b;cursor:pointer;border:none;
      }
      #vp-speed{
        background:rgba(0,0,0,.55);border:1px solid rgba(255,255,255,.2);
        color:#fff;font-size:11px;padding:3px 5px;border-radius:4px;
        cursor:pointer;flex-shrink:0;
      }
    `;

    extraScript = `
      var tag=document.createElement('script');
      tag.src='https://www.youtube.com/iframe_api';
      document.head.appendChild(tag);

      var player, ytDur=0;

      function onYouTubeIframeAPIReady(){
        player=new YT.Player('yt-player',{
          videoId:${JSON.stringify(ytId)},
          width:'100%',height:'100%',
          playerVars:{
            controls:0,         /* hide all native YouTube UI */
            rel:0,              /* no related videos from other channels */
            iv_load_policy:3,   /* no annotations */
            modestbranding:1,   /* legacy — no-op in newer YT but harmless */
            playsinline:1,      /* inline play on iOS */
            disablekb:1,        /* we handle keyboard */
            fs:0,               /* we handle fullscreen */
            mute:${(autoplay || startMuted) ? 1 : 0}, /* start muted per setting */
            origin:window.location.origin
          },
          events:{
            onReady:function(){
              ytDur=player.getDuration()||0;
              if(ytDur>0)dur=ytDur;
              if(${startMuted ? 'true' : 'false'}&&player.mute)player.mute();
              sess();
              /* Fine-grained seek bar update (4×/s) */
              setInterval(function(){
                if(!player||typeof player.getPlayerState!=='function')return;
                if(player.getPlayerState()===YT.PlayerState.PLAYING){
                  var c=player.getCurrentTime()||0;
                  var d=player.getDuration()||ytDur;
                  if(d>0){ytDur=d;dur=d;curPos=c;_ytUpdateSeek(c,d);_checkThresholds(c,d);}
                  _checkCtas(c);
                }
              },250);
              /* 15-second analytics heartbeat */
              setInterval(function(){
                if(!player||typeof player.getPlayerState!=='function')return;
                if(player.getPlayerState()===YT.PlayerState.PLAYING&&on){
                  var c=player.getCurrentTime()||0;
                  var d=player.getDuration()||ytDur;
                  if(d>0){maxP=Math.max(maxP,c/d*100);}
                  pushWatched(t0,c);secs+=Math.max(0,c-t0);t0=c;
                  ping('heartbeat');
                  if(RESUME)savePos(c);
                }
              },15000);
              attachYTControls();
            },
            onStateChange:function(e){
              var S=YT.PlayerState;
              var c=player.getCurrentTime()||0;
              var d=player.getDuration()||ytDur;
              if(d>0){ytDur=d;dur=d;}
              var pw=document.getElementById('player-wrap');
              if(e.data===S.PLAYING){
                if(!on){on=true;t0=c;curPos=c;ping('play');}
                pw&&pw.classList.remove('vp-paused');
                _ytSetUI(true);_ytSyncPlay();
              }
              if(e.data===S.PAUSED){
                if(on){on=false;pushWatched(t0,c);secs+=Math.max(0,c-t0);
                  maxP=d>0?Math.max(maxP,c/d*100):maxP;ping('pause');}
                curPos=c;
                pw&&pw.classList.add('vp-paused');pw&&pw.classList.add('vp-active');
                _ytSyncPlay();
              }
              if(e.data===S.ENDED){
                if(on){on=false;pushWatched(t0,d);secs+=Math.max(0,d-t0);}
                maxP=100;_ended=true;curPos=d;ping('end');
                pw&&pw.classList.add('vp-paused');_ytSyncPlay();
              }
            }
          }
        });
      }

      /* ── UI show/hide ─────────────────────────────────────────── */
      var _ytHideT=null;
      function _ytSetUI(show){
        var pw=document.getElementById('player-wrap');
        clearTimeout(_ytHideT);
        if(show){
          pw&&pw.classList.add('vp-active');
          if(player&&player.getPlayerState()===YT.PlayerState.PLAYING){
            _ytHideT=setTimeout(function(){pw&&pw.classList.remove('vp-active');},3000);
          }
        } else {pw&&pw.classList.remove('vp-active');}
      }

      /* ── Helpers ──────────────────────────────────────────────── */
      function _ytFmt(s){s=Math.floor(s||0);var m=Math.floor(s/60);return m+':'+('0'+(s%60)).slice(-2);}

      function _ytUpdateSeek(c,d){
        var sk=document.getElementById('vp-seek');
        var curTm=document.getElementById('vp-cur');
        var remTm=document.getElementById('vp-rem');
        var tmEl=document.getElementById('vp-time');
        if(d>0&&sk){sk.style.setProperty('--pct',(c/d*100)+'%');sk.value=(c/d)*1000;}
        if(curTm)curTm.textContent=_ytFmt(c);
        if(remTm)remTm.textContent='-'+_ytFmt(d-c);
        if(tmEl)tmEl.innerHTML=_ytFmt(c)+'\\u00A0/\\u00A0'+_ytFmt(d);
      }

      /* ── Icon sync ────────────────────────────────────────────── */
      var _YT_PLAY_SVG ='<svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>';
      var _YT_PAUSE_SVG='<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
      function _ytSyncPlay(){
        var playC=document.getElementById('vp-play-c');if(!playC)return;
        var playing=player&&player.getPlayerState&&player.getPlayerState()===YT.PlayerState.PLAYING;
        if(playing){playC.innerHTML=_YT_PAUSE_SVG;playC.classList.add('vp-pause-mode');playC.title='Pause';}
        else{playC.innerHTML=_YT_PLAY_SVG;playC.classList.remove('vp-pause-mode');playC.title='Play';}
      }

      var _YT_MUTED_SVG  ='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
      var _YT_UNMUTED_SVG='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
      var _YT_VMUTED='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
      var _YT_VLOW ='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
      var _YT_VHIGH='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
      function _ytSyncMute(){
        var muteC=document.getElementById('vp-mute-c');if(!muteC)return;
        var muted=player&&player.isMuted&&player.isMuted();
        if(muted){muteC.innerHTML=_YT_MUTED_SVG;muteC.classList.remove('vp-unmuted');muteC.title='Unmute';}
        else{muteC.innerHTML=_YT_UNMUTED_SVG;muteC.classList.add('vp-unmuted');muteC.title='Mute';}
      }
      function _ytSyncVol(){
        var volBtn=document.getElementById('vp-vol-btn');
        var volSl=document.getElementById('vp-vol');
        if(!player)return;
        var vol=player.getVolume?player.getVolume():100;
        var muted=player.isMuted?player.isMuted():false;
        if(volBtn){
          if(muted||vol===0){volBtn.innerHTML=_YT_VMUTED;volBtn.title='Unmute';}
          else if(vol<50){volBtn.innerHTML=_YT_VLOW;volBtn.title='Mute';}
          else{volBtn.innerHTML=_YT_VHIGH;volBtn.title='Mute';}
        }
        if(volSl){volSl.value=muted?0:vol;volSl.style.setProperty('--vol',(muted?0:vol)+'%');}
      }

      /* ── Main control wiring ──────────────────────────────────── */
      function attachYTControls(){
        var pw    =document.getElementById('player-wrap');
        var playC =document.getElementById('vp-play-c');
        var muteC =document.getElementById('vp-mute-c');
        var sk    =document.getElementById('vp-seek');
        var sp    =document.getElementById('vp-speed');
        var fs    =document.getElementById('vp-fs');
        var volBtn=document.getElementById('vp-vol-btn');
        var volSl =document.getElementById('vp-vol');

        /* Init state */
        _ytSyncPlay();_ytSyncMute();_ytSyncVol();
        pw&&pw.classList.add('vp-paused');

        /* Show controls on hover / touch */
        pw&&pw.addEventListener('mousemove',function(){_ytSetUI(true);});
        pw&&pw.addEventListener('touchstart',function(){_ytSetUI(true);},{passive:true});

        /* Click anywhere on wrap = play/pause (only when Play/Pause enabled) */
        pw&&pw.addEventListener('click',function(e){
          if(e.target.closest('button,input,select,a[data-cta-id]'))return;
          ${showPlayPause ? 'if(player.getPlayerState()===YT.PlayerState.PLAYING){player.pauseVideo();}else{player.playVideo();}' : ''}
          _ytSetUI(true);
        });

        /* Center play/pause button */
        playC&&playC.addEventListener('click',function(e){
          e.stopPropagation();
          if(player.getPlayerState()===YT.PlayerState.PLAYING){player.pauseVideo();}
          else{player.playVideo();}
          _ytSetUI(true);
        });

        /* Center mute button */
        muteC&&muteC.addEventListener('click',function(e){
          e.stopPropagation();
          if(player.isMuted()){player.unMute();}else{player.mute();}
          _ytSyncMute();_ytSyncVol();_ytSetUI(true);
        });

        /* Volume button (bottom bar) */
        volBtn&&volBtn.addEventListener('click',function(e){
          e.stopPropagation();
          if(player.isMuted()){player.unMute();}else{player.mute();}
          _ytSyncVol();_ytSyncMute();_ytSetUI(true);
        });

        /* Volume slider */
        volSl&&volSl.addEventListener('input',function(){
          var val=parseInt(volSl.value,10);
          player.setVolume(val);
          if(val===0){player.mute();}else{player.unMute();}
          volSl.style.setProperty('--vol',val+'%');
          _ytSyncVol();_ytSyncMute();
        });

        /* Seek bar */
        if(sk){
          var _skDrag=false;
          sk.addEventListener('mousedown',function(){_skDrag=true;});
          sk.addEventListener('touchstart',function(){_skDrag=true;},{passive:true});
          sk.addEventListener('input',function(){
            sk.style.setProperty('--pct',(sk.value/10)+'%');
            var d=player.getDuration()||ytDur;
            if(d>0){
              var ct=(sk.value/1000)*d;
              var curTm=document.getElementById('vp-cur');
              var remTm=document.getElementById('vp-rem');
              if(curTm)curTm.textContent=_ytFmt(ct);
              if(remTm)remTm.textContent='-'+_ytFmt(d-ct);
            }
          });
          function _ytCommitSeek(){
            _skDrag=false;
            var d=player.getDuration()||ytDur;
            if(d>0){
              var ct=(sk.value/1000)*d;
              var cur=player.getCurrentTime()||0;   /* pre-seek position */
              player.seekTo(ct,true);
              if(on){pushWatched(t0,cur);secs+=Math.max(0,cur-t0);t0=ct;}
              ping('seek');
            }
          }
          sk.addEventListener('change',_ytCommitSeek);
          sk.addEventListener('mouseup',_ytCommitSeek);
          sk.addEventListener('touchend',_ytCommitSeek,{passive:true});
          sk.addEventListener('touchcancel',function(){_skDrag=false;},{passive:true});
        }

        /* Playback speed — YT IFrame API supports setPlaybackRate() */
        sp&&(sp.onchange=function(){
          try{player.setPlaybackRate(parseFloat(sp.value));}catch(_){}
        });

        /* Skip ±10 s */
        var rwdBtn=document.getElementById('vp-rwd');
        var fwdBtn=document.getElementById('vp-fwd');
        rwdBtn&&rwdBtn.addEventListener('click',function(e){
          e.stopPropagation();
          var c=player.getCurrentTime()||0;var to=Math.max(0,c-10);
          player.seekTo(to,true);
          if(on){pushWatched(t0,c);secs+=Math.max(0,c-t0);t0=to;}
          ping('seek');
          _ytSetUI(true);
        });
        fwdBtn&&fwdBtn.addEventListener('click',function(e){
          e.stopPropagation();
          var c=player.getCurrentTime()||0;
          var d=player.getDuration()||ytDur;
          var to=Math.min(d||Infinity,c+10);
          player.seekTo(to,true);
          if(on){pushWatched(t0,c);secs+=Math.max(0,c-t0);t0=to;}
          ping('seek');
          _ytSetUI(true);
        });

        /* Fullscreen */
        var _YT_FS_IN ='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>';
        var _YT_FS_OUT='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"/></svg>';
        if(fs){
          fs.addEventListener('click',function(e){
            e.stopPropagation();
            var isFs=!!(document.fullscreenElement||document.webkitFullscreenElement);
            if(isFs){
              if(document.exitFullscreen){document.exitFullscreen();}
              else if(document.webkitExitFullscreen){document.webkitExitFullscreen();}
            } else {
              var el=pw||document.getElementById('yt-wrap');
              if(el.requestFullscreen){el.requestFullscreen().catch(function(){});}
              else if(el.webkitRequestFullscreen){el.webkitRequestFullscreen();}
            }
          });
          function _ytSyncFs(){if(fs)fs.innerHTML=(document.fullscreenElement||document.webkitFullscreenElement)?_YT_FS_OUT:_YT_FS_IN;}
          document.addEventListener('fullscreenchange',_ytSyncFs);
          document.addEventListener('webkitfullscreenchange',_ytSyncFs);
        }

        /* Resume playback */
        var _ytRPos=loadPos();var _ytREl=document.getElementById('vp-resume');
        if(RESUME&&_ytRPos>5&&_ytREl){
          var _ytBEl=document.getElementById('vp-bar');
          _ytREl.style.bottom=((_ytBEl?_ytBEl.offsetHeight:0)+8)+'px';
          var _ytRC=document.getElementById('vp-res-cont');
          if(_ytRC)_ytRC.textContent='▶ Resume – '+_ytFmt(_ytRPos);
          _ytREl.style.display='flex';
          function _ytDismissR(){if(_ytREl)_ytREl.style.display='none';}
          var _ytRS=document.getElementById('vp-res-start');
          _ytRS&&_ytRS.addEventListener('click',function(e){
            e.stopPropagation();_ytDismissR();player.seekTo(0,true);player.playVideo();
          });
          _ytRC&&_ytRC.addEventListener('click',function(e){
            e.stopPropagation();_ytDismissR();player.seekTo(_ytRPos,true);player.playVideo();
          });
        }
      }
    `;
  }

  // ── Vimeo ────────────────────────────────────────────────────────────
  else if (source_type === 'vimeo') {
    const vmId = extractVimeoId(videoUrl);
    playerHtml = `<iframe id="vm-player"
      src="https://player.vimeo.com/video/${esc(vmId)}?api=1&controls=${anyControls ? 1 : 0}&muted=${(autoplay || startMuted) ? 1 : 0}"
      style="width:100%;height:100%;border:none"
      allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe>`;
    extraScript = `
      var script=document.createElement('script');
      script.src='https://player.vimeo.com/api/player.js';
      script.onload=function(){
        var p=new Vimeo.Player('vm-player');
        sess();
        p.getDuration().then(function(d){if(d>0)dur=d;}).catch(function(){});
        p.on('play',function(d){
          if(!on){on=true;t0=d.seconds;ping('play');}
        });
        p.on('pause',function(d){
          if(on){on=false;pushWatched(t0,d.seconds);secs+=Math.max(0,d.seconds-t0);
            p.getDuration().then(function(dur){maxP=dur>0?Math.max(maxP,d.seconds/dur*100):maxP;});
            ping('pause');}
        });
        p.on('ended',function(){
          maxP=100;_ended=true;ping('end');
        });
        p.on('timeupdate',function(d){
          _checkThresholds(d.seconds, dur);
          _checkCtas(d.seconds);
          p.getDuration().then(function(dur){
            if(dur>0)maxP=Math.max(maxP,d.seconds/dur*100);
          });
        });
      };
      document.head.appendChild(script);
    `;
  }

  // ── HLS / MP4 / S3 / Azure (direct video) ───────────────────────────
  else if (['hls_stream','mp4_direct','amazon_s3','azure_blob','dropbox'].includes(source_type)) {
    const isHls = source_type === 'hls_stream';
    const hasBar = showSeekBar || showTimeOnly || showSpeed || showFullscreen || showVolumeControl;

    // ── Bottom bar: left group (vol + seek + times) | right group (speed + fullscreen)
    const volHtml = showVolumeControl
      ? `<button class="vp-btn" id="vp-vol-btn" title="Mute">
           <svg id="vp-vol-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
         </button>
         <input type="range" id="vp-vol" min="0" max="100" value="100">` : '';
    const skHtml = showSeekBar
      ? `<span id="vp-cur">0:00</span>
         <input type="range" id="vp-seek" min="0" max="1000" value="0">
         <span id="vp-rem">-0:00</span>` : '';
    // Elapsed / total time — read-only (no scrubbing)
    const tmHtml = showTimeOnly
      ? `<span id="vp-time">0:00&nbsp;/&nbsp;0:00</span>` : '';
    const spSel = showSpeed
      ? `<select id="vp-speed">
           <option value="0.5">0.5×</option><option value="1" selected>1×</option>
           <option value="1.25">1.25×</option><option value="1.5">1.5×</option>
           <option value="2">2×</option>
         </select>` : '';
    const fsBtn = showFullscreen
      ? `<button class="vp-btn" id="vp-fs" title="Fullscreen">
           <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>
         </button>` : '';
    const leftGroup  = (volHtml || skHtml || tmHtml) ? `<div id="vp-left">${volHtml}${skHtml}${tmHtml}</div>`  : '';
    const rightGroup = (spSel || fsBtn)    ? `<div id="vp-right">${spSel}${fsBtn}</div>` : '';

    // ── Skip back / forward buttons (↺10 and 10↻)
    //    Only rendered when show_rewind_forward is on.
    //    Uses rotate-ccw / rotate-cw Feather icons with "10" label below.
    const skipBackBtn = showRewindFwd
      ? `<button id="vp-rwd" class="vp-skip-btn" title="Rewind 10s">
           <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
             <polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 .49-3.99"/>
           </svg><span>10</span>
         </button>` : '';
    const skipFwdBtn = showRewindFwd
      ? `<button id="vp-fwd" class="vp-skip-btn" title="Forward 10s">
           <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
             <polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-.49-3.99"/>
           </svg><span>10</span>
         </button>` : '';

    // ── Center overlay: [↺10]  [🔇 Mute]  [▶ Play/Pause]  [10↻]
    //    Show the overlay div whenever at least one center element is enabled.
    const mutePlayHtml = showPlayPause
      ? `<button id="vp-mute-c" title="Unmute">
             <svg id="vp-mute-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
               <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
               <line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>
             </svg>
           </button>
           <button id="vp-play-c" title="Play">
             <svg id="vp-play-icon" width="28" height="28" viewBox="0 0 24 24" fill="currentColor">
               <polygon points="5 3 19 12 5 21 5 3"/>
             </svg>
           </button>` : '';
    const centerHtml = (showPlayPause || showRewindFwd)
      ? `<div id="vp-center">
           ${skipBackBtn}${mutePlayHtml}${skipFwdBtn}
         </div>` : '';

    /* Resume prompt — only rendered when the "Resume playback" setting is on.
       Shown/hidden at runtime by attachVideoEvents based on whether a saved
       position exists. Always starts hidden (display:none). */
    const resumePromptHtml = resumePlay
      ? `<div id="vp-resume" style="display:none;bottom:8px">
           <button id="vp-res-start">&#x21BA; Start Over</button>
           <button id="vp-res-cont">&#x25B6; Resume</button>
         </div>`
      : '';

    playerHtml = `
      <video id="vp-vid" preload="metadata"
        ${autoplay ? 'autoplay ' : ''}${(autoplay || startMuted) ? 'muted ' : ''}playsinline
        ${loopVideo ? 'loop' : ''}
        style="width:100%;height:100%;display:block;background:#000">
        ${isHls ? '' : `<source src="${esc(videoUrl)}" />`}
      </video>
      ${centerHtml}
      ${resumePromptHtml}
      ${hasBar ? `<div id="vp-bar">${leftGroup}${rightGroup}</div>` : ''}`;

    extraStyles = `
      /* ── Resume prompt ──────────────────────────────── */
      #vp-resume{
        position:absolute;left:0;right:0;
        display:flex;justify-content:center;align-items:center;gap:10px;
        padding:0 12px;z-index:10;
      }
      #vp-resume button{
        background:rgba(22,22,22,0.88);
        border:1px solid rgba(255,255,255,0.18);
        color:#fff;font-size:12px;font-family:sans-serif;
        padding:7px 20px;border-radius:7px;cursor:pointer;
        backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);
        transition:background .15s,transform .1s;
        white-space:nowrap;touch-action:manipulation;
      }
      #vp-resume button:hover{background:rgba(52,52,52,0.95);}
      #vp-resume button:active{transform:scale(.97);}
      /* Resume button gets a subtle amber accent */
      #vp-res-cont{border-color:rgba(245,158,11,0.45);}
      #vp-res-cont:hover{background:rgba(245,158,11,0.18);}

      /* ── Skip back / forward buttons ────────────────── */
      .vp-skip-btn{
        display:flex;flex-direction:column;align-items:center;justify-content:center;
        gap:3px;width:42px;height:42px;border-radius:50%;
        background:rgba(0,0,0,.42);border:none;color:#fff;cursor:pointer;
        transition:background .15s,transform .15s;touch-action:manipulation;
      }
      .vp-skip-btn:hover{background:rgba(0,0,0,.68);transform:scale(1.1);}
      .vp-skip-btn:active{transform:scale(.9);}
      .vp-skip-btn span{font-size:9px;font-family:sans-serif;font-weight:700;line-height:1;}

      /* ── Center overlay ─────────────────────────────── */
      #vp-center{
        position:absolute;inset:0;
        display:flex;align-items:center;justify-content:center;gap:18px;
        opacity:0;transition:opacity .25s;pointer-events:none;
      }
      /* Always visible when paused; visible on interaction when playing */
      #player-wrap.vp-paused #vp-center,
      #player-wrap.vp-active #vp-center{opacity:1;pointer-events:auto;}

      /* Big Play/Pause circle */
      #vp-play-c{
        width:70px;height:70px;border-radius:50%;
        background:rgba(245,158,11,.92);border:none;color:#fff;cursor:pointer;
        display:flex;align-items:center;justify-content:center;
        box-shadow:0 4px 24px rgba(0,0,0,.5);
        transition:transform .15s,background .15s;
        padding-left:4px;touch-action:manipulation;
      }
      #vp-play-c.vp-pause-mode{padding-left:0;}
      #vp-play-c:hover{background:rgba(245,158,11,1);transform:scale(1.08);}
      #vp-play-c:active{transform:scale(.96);}

      /* Unmute circle (center overlay) */
      #vp-mute-c{
        width:46px;height:46px;border-radius:50%;
        background:rgba(0,0,0,.55);border:2px solid rgba(255,255,255,.35);
        color:#fff;cursor:pointer;
        display:flex;align-items:center;justify-content:center;
        transition:background .15s,transform .15s;touch-action:manipulation;
      }
      #vp-mute-c:hover{background:rgba(0,0,0,.75);transform:scale(1.08);}
      #vp-mute-c.vp-unmuted{border-color:rgba(245,158,11,.6);color:#f59e0b;}

      /* ── Bottom bar ──────────────────────────────────── */
      #vp-bar{
        position:absolute;bottom:0;left:0;right:0;
        padding:10px 12px 12px;
        background:linear-gradient(transparent,rgba(0,0,0,.85));
        display:flex;align-items:center;gap:8px;
        opacity:0;transition:opacity .25s;pointer-events:none;
      }
      #player-wrap.vp-paused #vp-bar,
      #player-wrap.vp-active #vp-bar{opacity:1;pointer-events:auto;}

      /* Left group: volume + seek + times; Right group: speed + fullscreen */
      #vp-left{display:flex;align-items:center;gap:6px;flex:1;min-width:0;}
      #vp-right{display:flex;align-items:center;gap:6px;flex-shrink:0;}

      .vp-btn{background:none;border:none;color:#fff;cursor:pointer;
        padding:4px;display:flex;align-items:center;flex-shrink:0;
        touch-action:manipulation;}
      .vp-btn:hover{color:#f59e0b;}

      /* Volume slider */
      #vp-vol{
        width:56px;-webkit-appearance:none;appearance:none;
        height:4px;border-radius:2px;flex-shrink:0;
        background:linear-gradient(to right,#f59e0b var(--vol,100%),rgba(255,255,255,.25) var(--vol,100%));
        cursor:pointer;outline:none;
      }
      #vp-vol::-webkit-slider-thumb{
        -webkit-appearance:none;width:11px;height:11px;
        border-radius:50%;background:#f59e0b;cursor:pointer;
        box-shadow:0 1px 4px rgba(0,0,0,.5);
      }
      #vp-vol::-moz-range-thumb{
        width:11px;height:11px;border-radius:50%;
        background:#f59e0b;cursor:pointer;border:none;
      }

      /* Time labels */
      #vp-cur,#vp-rem,#vp-time{
        color:rgba(255,255,255,.8);font-size:11px;white-space:nowrap;
        flex-shrink:0;font-family:sans-serif;
      }
      #vp-rem{color:rgba(255,255,255,.55);}
      /* Read-only time display fills the bar's flexible space when no seek bar */
      #vp-time{flex:1;font-variant-numeric:tabular-nums;}

      /* Seek bar */
      #vp-seek{
        flex:1;-webkit-appearance:none;appearance:none;
        height:4px;border-radius:2px;
        background:linear-gradient(to right,#f59e0b var(--pct,0%),rgba(255,255,255,.25) var(--pct,0%));
        cursor:pointer;outline:none;min-width:40px;
      }
      #vp-seek::-webkit-slider-thumb{
        -webkit-appearance:none;width:13px;height:13px;
        border-radius:50%;background:#f59e0b;cursor:pointer;
        box-shadow:0 1px 4px rgba(0,0,0,.5);
      }
      #vp-seek::-moz-range-thumb{
        width:13px;height:13px;border-radius:50%;
        background:#f59e0b;cursor:pointer;border:none;
      }

      /* Speed selector */
      #vp-speed{
        background:rgba(0,0,0,.55);border:1px solid rgba(255,255,255,.2);
        color:#fff;font-size:11px;padding:3px 5px;border-radius:4px;
        cursor:pointer;flex-shrink:0;
      }
    `;

    extraScript = `
      var v=document.getElementById('vp-vid');

      ${isHls ? `
      var HLS_URL=${JSON.stringify(videoUrl)};
      function startNativeHls(){
        /* Safari / iOS play HLS natively */
        if(v.canPlayType('application/vnd.apple.mpegurl')){v.src=HLS_URL;}
        attachVideoEvents(v);sess();
      }
      var s=document.createElement('script');
      /* Pinned to a stable hls.js version — NEVER use @latest in production:
         a new upstream release can break playback for every viewer at once. */
      s.src='https://cdn.jsdelivr.net/npm/hls.js@1.5/dist/hls.min.js';
      s.onload=function(){
        if(window.Hls&&Hls.isSupported()){
          var hls=new Hls({enableWorker:true});
          hls.loadSource(HLS_URL);
          hls.attachMedia(v);
          /* Recover from transient network/media errors instead of going black */
          hls.on(Hls.Events.ERROR,function(evt,data){
            if(!data||!data.fatal)return;
            if(data.type===Hls.ErrorTypes.NETWORK_ERROR){hls.startLoad();}
            else if(data.type===Hls.ErrorTypes.MEDIA_ERROR){hls.recoverMediaError();}
            else{try{hls.destroy();}catch(_){}startNativeHls();}
          });
          attachVideoEvents(v);sess();
        } else {
          startNativeHls();
        }
      };
      /* If the CDN script fails to load, still wire up native playback +
         analytics so the play button works on Safari/iOS. */
      s.onerror=function(){startNativeHls();};
      document.head.appendChild(s);
      ` : `attachVideoEvents(v);sess();`}

      function fmt(s){s=Math.floor(s||0);var m=Math.floor(s/60);return m+':'+('0'+(s%60)).slice(-2);}

      function attachVideoEvents(v){
        var pw     = document.getElementById('player-wrap');
        var playC  = document.getElementById('vp-play-c');
        var muteC  = document.getElementById('vp-mute-c');
        var sk     = document.getElementById('vp-seek');
        var curTm  = document.getElementById('vp-cur');
        var remTm  = document.getElementById('vp-rem');
        var tmEl   = document.getElementById('vp-time');
        var sp     = document.getElementById('vp-speed');
        var fs     = document.getElementById('vp-fs');
        var volBtn = document.getElementById('vp-vol-btn');
        var volSl  = document.getElementById('vp-vol');
        var hideT  = null;

        /* ── Read-only elapsed / total time (no seek bar) ── */
        if(tmEl){
          function updateTime(){tmEl.innerHTML=fmt(v.currentTime)+'\\u00A0/\\u00A0'+fmt(v.duration);}
          v.addEventListener('timeupdate',updateTime);
          v.addEventListener('loadedmetadata',updateTime);
          updateTime();
        }

        /* ── UI show/hide ───────────────────────────── */
        function setUI(show){
          clearTimeout(hideT);
          if(show){
            pw&&pw.classList.add('vp-active');
            if(!v.paused)hideT=setTimeout(function(){pw&&pw.classList.remove('vp-active');},3000);
          } else {
            pw&&pw.classList.remove('vp-active');
          }
        }
        function syncPausedClass(){
          if(v.paused){pw&&pw.classList.add('vp-paused');}
          else{pw&&pw.classList.remove('vp-paused');}
        }
        /* Show on mouse move or touch */
        pw&&pw.addEventListener('mousemove',function(){setUI(true);});
        pw&&pw.addEventListener('touchstart',function(){setUI(true);},{passive:true});

        /* ── Resume playback prompt ─────────────────── */
        /* Show two buttons — "Start Over" and "Resume — M:SS" — above the
           control bar whenever the setting is on and a saved position exists.
           Dismisses when either button is clicked, or if play fires first. */
        var resumePos=loadPos();
        var resumeEl=document.getElementById('vp-resume');
        if(RESUME&&resumePos>5&&resumeEl&&v.paused){
          /* Sit 8px above the bar (or 8px from bottom if no bar) */
          var barEl=document.getElementById('vp-bar');
          resumeEl.style.bottom=((barEl?barEl.offsetHeight:0)+8)+'px';

          /* Update Resume button label with the saved timestamp */
          var resCont=document.getElementById('vp-res-cont');
          var resStart=document.getElementById('vp-res-start');
          if(resCont)resCont.textContent='▶ Resume – '+fmt(resumePos);

          /* Reveal the prompt */
          resumeEl.style.display='flex';

          function dismissResume(){if(resumeEl)resumeEl.style.display='none';}

          resStart&&resStart.addEventListener('click',function(e){
            e.stopPropagation();
            dismissResume();
            v.currentTime=0;
            v.play().catch(function(){});
          });
          resCont&&resCont.addEventListener('click',function(e){
            e.stopPropagation();
            dismissResume();
            v.currentTime=resumePos;
            v.play().catch(function(){});
          });
          /* If the viewer presses the main ▶ or taps the video directly,
             dismiss without seeking — video plays from its current position. */
          v.addEventListener('play',function(){dismissResume();},{once:true});
        }

        /* ── Click anywhere on video = play/pause ───── */
        /* Only when the Play/Pause control is enabled — otherwise clicking
           must not toggle playback (it would override autoplay). */
        pw&&pw.addEventListener('click',function(e){
          if(e.target.closest('button,input,select,a[data-cta-id]'))return;
          ${showPlayPause ? 'v.paused?v.play():v.pause();' : ''}
          setUI(true);
        });

        /* ── Center play/pause button ───────────────── */
        var PLAY_SVG ='<svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>';
        var PAUSE_SVG='<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
        function syncPlayIcon(){
          if(!playC)return;
          if(v.paused){playC.innerHTML=PLAY_SVG;playC.classList.remove('vp-pause-mode');playC.title='Play';}
          else{playC.innerHTML=PAUSE_SVG;playC.classList.add('vp-pause-mode');playC.title='Pause';}
        }
        playC&&playC.addEventListener('click',function(e){
          e.stopPropagation();
          v.paused?v.play():v.pause();
          setUI(true);
        });

        /* ── Unmute / mute button ───────────────────── */
        /* Initially muted SVG (X through speaker) */
        var MUTED_SVG  ='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
        var UNMUTED_SVG='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
        function syncMuteIcon(){
          if(!muteC)return;
          if(v.muted){muteC.innerHTML=MUTED_SVG;muteC.classList.remove('vp-unmuted');muteC.title='Unmute';}
          else{muteC.innerHTML=UNMUTED_SVG;muteC.classList.add('vp-unmuted');muteC.title='Mute';}
        }
        muteC&&muteC.addEventListener('click',function(e){
          e.stopPropagation();
          v.muted=!v.muted;
          if(!v.muted&&v.volume===0)v.volume=0.5;
          syncMuteIcon();syncVolIcon();
          setUI(true);
        });

        /* ── Volume control (bottom bar) ──────────────── */
        var VOL_MUTED_SVG='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
        var VOL_LOW_SVG  ='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
        var VOL_HIGH_SVG ='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
        function syncVolIcon(){
          if(!volBtn)return;
          if(v.muted||v.volume===0){volBtn.innerHTML=VOL_MUTED_SVG;volBtn.title='Unmute';}
          else if(v.volume<0.5){volBtn.innerHTML=VOL_LOW_SVG;volBtn.title='Mute';}
          else{volBtn.innerHTML=VOL_HIGH_SVG;volBtn.title='Mute';}
          if(volSl){var pct=v.muted?0:v.volume*100;volSl.value=pct;volSl.style.setProperty('--vol',pct+'%');}
        }
        volBtn&&volBtn.addEventListener('click',function(e){
          e.stopPropagation();
          v.muted=!v.muted;
          if(!v.muted&&v.volume===0)v.volume=0.5;
          syncVolIcon();syncMuteIcon();setUI(true);
        });
        volSl&&volSl.addEventListener('input',function(){
          var val=parseFloat(volSl.value)/100;
          v.volume=val;v.muted=(val===0);
          volSl.style.setProperty('--vol',volSl.value+'%');
          syncVolIcon();syncMuteIcon();
        });

        /* Sync initial state */
        syncPlayIcon();
        syncMuteIcon();
        syncVolIcon();
        syncPausedClass(); /* adds vp-paused if starting stopped */

        /* ── Skip back 10 / forward 10 ──────────────── */
        var rwdBtn=document.getElementById('vp-rwd');
        var fwdBtn=document.getElementById('vp-fwd');
        rwdBtn&&rwdBtn.addEventListener('click',function(e){
          e.stopPropagation();
          v.currentTime=Math.max(0,v.currentTime-10);
          setUI(true);
        });
        fwdBtn&&fwdBtn.addEventListener('click',function(e){
          e.stopPropagation();
          v.currentTime=Math.min(v.duration||Infinity,v.currentTime+10);
          setUI(true);
        });

        /* ── Video state events ─────────────────────── */
        v.addEventListener('play',function(){
          syncPlayIcon();
          syncPausedClass();
          setUI(true); /* brief show, then auto-hides */
        });
        v.addEventListener('pause',function(){
          syncPlayIcon();
          syncPausedClass(); /* keeps center visible */
          clearTimeout(hideT);
          pw&&pw.classList.add('vp-active');
        });
        v.addEventListener('ended',function(){
          syncPlayIcon();
          syncPausedClass();
        });
        v.addEventListener('volumechange',function(){syncMuteIcon();syncVolIcon();});

        /* ── Seek bar ───────────────────────────────── */
        if(sk){
          var dragging=false;
          function updateSeek(){
            if(v.duration){
              var p=(v.currentTime/v.duration)*100;
              sk.style.setProperty('--pct',p+'%');
              sk.value=(v.currentTime/v.duration)*1000;
            }
            if(curTm)curTm.textContent=fmt(v.currentTime);
            if(remTm){var rem=(v.duration||0)-(v.currentTime||0);remTm.textContent='-'+fmt(rem);}
          }
          v.addEventListener('timeupdate',function(){if(!dragging)updateSeek();});
          v.addEventListener('loadedmetadata',updateSeek);
          sk.addEventListener('mousedown',function(){dragging=true;});
          sk.addEventListener('touchstart',function(){dragging=true;},{passive:true});
          sk.addEventListener('input',function(){
            sk.style.setProperty('--pct',(sk.value/10)+'%');
            if(v.duration){
              var ct=(sk.value/1000)*v.duration;
              if(curTm)curTm.textContent=fmt(ct);
              if(remTm)remTm.textContent='-'+fmt(v.duration-ct);
            }
          });
          function commitSeek(){dragging=false;if(v.duration)v.currentTime=(sk.value/1000)*v.duration;}
          sk.addEventListener('change',commitSeek);
          sk.addEventListener('mouseup',commitSeek);
          /* iOS: touchend fires before 'change'; touchcancel (system interrupt — incoming
             call, swipe-back, notification) skips 'change' entirely and leaves
             dragging=true permanently, freezing the seek bar for the rest of the session. */
          sk.addEventListener('touchend',commitSeek,{passive:true});
          sk.addEventListener('touchcancel',function(){dragging=false;},{passive:true});
        }

        /* ── Playback speed ─────────────────────────── */
        sp&&(sp.onchange=function(){v.playbackRate=parseFloat(sp.value);});

        /* ── Fullscreen ─────────────────────────────── */
        var FS_IN ='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>';
        var FS_OUT='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"/></svg>';
        if(fs){
          fs.addEventListener('click',function(e){
            e.stopPropagation();
            /* Standard API first; webkit prefix for older Safari / iOS.
               iOS Safari does not support requestFullscreen() on arbitrary elements,
               but DOES support webkitEnterFullscreen() on the <video> element itself. */
            var isFs=!!(document.fullscreenElement||document.webkitFullscreenElement);
            if(isFs){
              if(document.exitFullscreen){document.exitFullscreen();}
              else if(document.webkitExitFullscreen){document.webkitExitFullscreen();}
            } else {
              var el=pw||v;
              if(el.requestFullscreen){el.requestFullscreen().catch(function(){});}
              else if(v.webkitEnterFullscreen){v.webkitEnterFullscreen();}
            }
          });
          /* Listen on both standard and webkit events so the icon syncs on iOS too */
          function _syncFsIcon(){
            if(fs)fs.innerHTML=(document.fullscreenElement||document.webkitFullscreenElement)?FS_OUT:FS_IN;
          }
          document.addEventListener('fullscreenchange',_syncFsIcon);
          document.addEventListener('webkitfullscreenchange',_syncFsIcon);
        }

        /* ── Analytics ──────────────────────────────── */
        v.addEventListener('loadedmetadata',function(){if(v.duration>0)dur=v.duration;});
        /* Track the latest genuine playback position. Only advance lastPos on a
           normal small forward step (<3s); a large jump is a seek, whose target
           must NOT become lastPos (otherwise the next close would fill the skip). */
        v.addEventListener('timeupdate',function(){
          var c=v.currentTime;
          if(on&&c>lastPos&&c-lastPos<3)lastPos=c;
          if(v.duration>0)_checkThresholds(c,v.duration);
          _checkCtas(c);
        });
        v.addEventListener('play',function(){if(!on){on=true;t0=v.currentTime;lastPos=v.currentTime;curPos=v.currentTime;ping('play');}});
        v.addEventListener('pause',function(){
          if(on){on=false;var e=v.currentTime;curPos=e;pushWatched(t0,e);secs+=Math.max(0,e-t0);
            maxP=v.duration>0?Math.max(maxP,e/v.duration*100):maxP;ping('pause');}
        });
        v.addEventListener('ended',function(){
          if(on){on=false;var e=v.currentTime;curPos=e;pushWatched(t0,e);secs+=Math.max(0,e-t0);}
          maxP=100;curPos=v.duration||curPos;
          /* Mark complete BEFORE pinging so _onUnload (pagehide / beforeunload)
             does not fire a second ping if the user closes the tab right after
             the video finishes. */
          _ended=true;
          ping('end');
        });
        /* Seek: close the watched span at the PRE-seek position (lastPos) so the
           skipped region is never recorded, then reopen at the seek target.
           Also fires a 'seek' event so seeks are visible in analytics_events. */
        v.addEventListener('seeked',function(){
          var d=v.currentTime;
          if(on){pushWatched(t0,lastPos);secs+=Math.max(0,lastPos-t0);}
          t0=d;lastPos=d;curPos=d;
          ping('seek');
        });
        /* Heartbeat every 15 s: flush the current in-progress span so the server
           has reliable data even if the user never pauses or ends. Resets t0 so
           subsequent pings only report new seconds (no double-count). */
        setInterval(function(){
          if(on&&v.duration>0){
            var now=v.currentTime;
            curPos=now;
            maxP=Math.max(maxP,now/v.duration*100);
            dur=v.duration;
            pushWatched(t0,now);secs+=Math.max(0,now-t0);
            t0=now;
            ping('heartbeat');
          }
          if(RESUME&&on){savePos(v.currentTime);}
        },15000);
      }
    `;
  }

  // ── Loom / Zoom / Google Drive / other iframe sources ────────────────
  else {
    const embedUrl = buildIframeSrc(source_type, videoUrl);
    playerHtml = `<iframe
      src="${esc(embedUrl)}"
      style="width:100%;height:100%;border:none"
      allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe>`;
    extraScript = `sess();`; // basic session tracking only
  }

  // ── Shared tracking variables + helpers ─────────────────────────────
  const trackerCore = `
    var API=${JSON.stringify(apiBase+'/api')};
    var VID=${JSON.stringify(id)};
    var RESUME=${JSON.stringify(resumePlay)};

    console.log('[VidaPulse] tracker loaded — API:', API, '| video:', VID);

    /* Persistent viewer cookie
       All localStorage calls are wrapped in try/catch:
       iOS Safari Private Browsing allows getItem() but throws QuotaExceededError
       on setItem() — without the guard the script crashes before sess() runs. */
    var k='_vp_'+VID.slice(0,8),ck=null;
    try{ck=localStorage.getItem(k);}catch(_){}
    if(!ck){
      try{
        ck=([1e7]+-1e3+-4e3+-8e3+-1e11).replace(/[018]/g,function(c){
          return(c^(crypto.getRandomValues(new Uint8Array(1))[0]&(15>>c/4))).toString(16);
        });
      }catch(e){ck=Math.random().toString(36).slice(2)+Date.now().toString(36);}
      try{localStorage.setItem(k,ck);}catch(_){}
    }
    console.log('[VidaPulse] viewer cookie:', ck);

    var sid=null, pq=[], on=false,t0=0,maxP=0,secs=0,ivs=[],dur=0,curPos=0;
    /* furthestSec = furthest whole-second ever reached (the first-watch frontier);
       lastPos = latest genuine playback position (used to close at the PRE-seek
       point so skipped seconds are never recorded). */
    var furthestSec=0, lastPos=0;
    /* Record a watched span [a,b). Seconds past the first-watch frontier are
       tagged pass 1 (first_watches); seconds already reached before (rewatch /
       pause-play looping at one spot) are tagged pass 2 (replays). This de-dups
       the per-second re-counts that used to inflate one moment to 30x+ its real
       viewer count, and — because seek handlers pass the pre-seek end — it never
       fills seek-skipped seconds. */
    function pushWatched(a,b){
      a=Math.max(0,a); b=Math.max(a,b);
      if(b<=a)return;
      if(a<furthestSec){var rb=Math.min(b,furthestSec);if(rb>a)ivs.push([a,rb,2]);}
      if(b>furthestSec){var fa=Math.max(a,furthestSec);if(b>fa)ivs.push([fa,b,1]);furthestSec=b;}
    }

    /* ── Viewer tracking (this video's pixel + /api/track) ───────────────
       Gated by TRACK_ENABLED (server already verified Pro + enabled + pixel).
       PIXEL_MAP[name] is a LIST of Meta events — one VidaPulse event can fan
       out to several ("vsl_view, ViewContent"), each fired back to back as its
       own pixel call. Every call carries an eventID; the server fires the SAME
       name with the SAME id over the Conversions API, so Meta deduplicates the
       browser and server copies instead of double-counting.
       Standard names go through fbq('track'), anything else trackCustom.
       /api/track still receives only the VidaPulse key (the CRM webhook never
       sees Meta names). Thresholds fire at most once per page-load. */
    var TRACK_ENABLED=${trackEnabled ? 'true' : 'false'};
    var PIXEL_MAP=${JSON.stringify(trackingMap)};
    var STD_EVENTS=${JSON.stringify([...STANDARD_EVENTS])};
    var _vpFired={};
    function _rand(){try{return crypto.getRandomValues(new Uint32Array(1))[0].toString(36);}catch(e){return Math.random().toString(36).slice(2);}}
    /* _fbp / _fbc — set by the pixel on this iframe's own domain, so they are
       readable here. _fbc is built from ?fbclid= when the cookie is absent. */
    function _cookie(n){try{var m=document.cookie.match('(^|;)\\\\s*'+n+'\\\\s*=\\\\s*([^;]+)');return m?m.pop():null;}catch(_){return null;}}
    function _fbc(){
      var c=_cookie('_fbc'); if(c)return c;
      var id=_readParam('fbclid'); return id?('fb.1.'+Date.now()+'.'+id):null;
    }
    function trackEvent(name){
      if(!TRACK_ENABLED)return;
      var eid=VID.slice(0,8)+'-'+Date.now().toString(36)+'-'+_rand();
      var names=PIXEL_MAP[name]||[];
      try{
        if(typeof window.fbq==='function'){
          for(var i=0;i<names.length;i++){
            var m=names[i];
            var method=STD_EVENTS.indexOf(m)>=0?'track':'trackCustom';
            window.fbq(method,m,{video_id:VID,vidapulse_event:name},{eventID:eid+':'+m});
          }
        }
      }catch(_){}
      try{ fetch(API+'/track',{method:'POST',keepalive:true,
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({video_id:VID,event:name,session_id:sid,event_id:eid,
          fbp:_cookie('_fbp'),fbc:_fbc(),page_url:document.referrer||location.href})}).catch(function(){}); }catch(_){}
    }
    function _checkThresholds(cur,d){
      if(!TRACK_ENABLED)return;
      if(cur>=5&&!_vpFired.vsl_view){_vpFired.vsl_view=1;trackEvent('vsl_view');}
      if(d>0){
        var pct=cur/d*100;
        if(pct>=25  &&!_vpFired.vsl_25 ){_vpFired.vsl_25=1; trackEvent('vsl_25');}
        if(pct>=50  &&!_vpFired.vsl_50 ){_vpFired.vsl_50=1; trackEvent('vsl_50');}
        if(pct>=75  &&!_vpFired.vsl_75 ){_vpFired.vsl_75=1; trackEvent('vsl_75');}
        if(pct>=99.5&&!_vpFired.vsl_100){_vpFired.vsl_100=1;trackEvent('vsl_100');}
      }
    }
    var dv=window.innerWidth<768?'mobile':window.innerWidth<1024?'tablet':'desktop';

    /* ── UTM capture ──────────────────────────────────────────────────────
       The iframe is cross-origin, so it cannot read the parent page's URL
       directly. UTM params reach us one of two ways:
         1. The embed snippet forwards them onto the iframe src → location.search
         2. The browser passes the full referrer (lenient Referrer-Policy)
       We read both and prefer whichever has a value. */
    function _getUTM(){
      var keys=['utm_source','utm_medium','utm_campaign','utm_term','utm_content'];
      var out={};
      function scan(url){
        if(!url)return;
        try{
          var qs=new URL(url,location.href).searchParams;
          keys.forEach(function(k){ if(!out[k]){var v=qs.get(k); if(v)out[k]=v;} });
        }catch(_){}
      }
      scan(location.href);       /* iframe's own URL (forwarded by snippet) */
      scan(document.referrer);   /* parent page URL when referrer is full */
      return out;
    }
    var UTM=_getUTM();
    console.log('[VidaPulse] UTM:', JSON.stringify(UTM));

    /* ── Viewer id capture (token is the source of truth) ─────────────────
       The embedding app (assessment/VSL) identifies a viewer by an opaque id,
       read from our OWN iframe URL first, then the parent referrer:
         - t / r = the assessment RESULT TOKEN. It is on EVERY VSL URL (fresh
                   completions AND every email/WhatsApp nurture link). r is the
                   SAME token delivered via the host page builder's built-in
                   URL-param forwarder, which appends it straight onto THIS
                   iframe src - so it lands in our own location and survives
                   in-app browsers (Facebook/Instagram) that strip the referrer.
         - cid   = legacy id, only for links that still carry ?cid=.
       _readParam matches ?name= OR &name= via regex, because that forwarder does
       src + "&r=" + value, which can leave a param with a leading & and no '?'
       (URLSearchParams would miss it). Opaque only - no PII. token -> viewer_token,
       cid -> customer_id. */
    function _readParam(name){
      function scan(url){
        if(!url)return null;
        try{
          var m=String(url).match(new RegExp('[?&]'+name+'=([^&#]*)'));
          return (m&&m[1])?decodeURIComponent(m[1]):null;
        }catch(_){return null;}
      }
      return scan(location.href)||scan(document.referrer)||null;
    }
    var TOK=_readParam('t')||_readParam('r');  /* assessment token: ?t= direct, or ?r= forwarded by the builder */
    var CID=_readParam('cid');                 /* legacy customer id (?cid=) */
    console.log('[VidaPulse] viewer ids — token:', TOK, 'cid:', CID);

    /* ── Stamp the ids onto a VidaPulse CTA tracking link ─────────────────
       A CTA click must carry the viewer id IN THE URL, because every other
       channel is unreliable: our own CTA anchors are rel="noreferrer", page
       builders set referrer policies, and FB/IG in-app webviews strip the
       Referer outright. A query param survives all three.
       Only our own tracking links are touched — a plain destination URL is
       left exactly as the owner typed it. */
    function _isCtaUrl(u){ return /\\/api\\/analytics\\/cta\\//i.test(u||''); }
    function _stampCta(u,src){
      if(!u||!_isCtaUrl(u)||(!TOK&&!CID))return u;
      try{
        var x=new URL(u,location.href);
        if(TOK&&!x.searchParams.get('t'))x.searchParams.set('t',TOK);
        if(CID&&!x.searchParams.get('cid'))x.searchParams.set('cid',CID);
        if(!x.searchParams.get('vpsrc'))x.searchParams.set('vpsrc',src||'iframe');
        return x.toString();
      }catch(_){return u;}
    }

    /* Publish the ids to the embedding page so its own CTA buttons can be
       stamped by /cta.js — the player often knows who the viewer is when the
       host page URL does not (the id rode in on the iframe's own src). Sent
       on load, and again on request for a /cta.js that loaded after us. */
    function _publishIds(){
      if(window.parent===window)return;
      try{window.parent.postMessage({type:'vidapulse_ids',t:TOK||null,cid:CID||null},'*');}catch(_){}
    }
    _publishIds();
    try{
      window.addEventListener('message',function(e){
        if(e&&e.data&&e.data.type==='vidapulse_request_ids')_publishIds();
      });
    }catch(_){}

    /* ── Publish watch progress to the embedding page ─────────────────────
       Third message on the pipe that already carries vidapulse_ids and
       vidapulse_session. The assessment app's result page listens for it so
       the owner can tell, before a booked call, whether this person actually
       heard the video. Agreed shape: docs/vidapulse-progress-contract.md in
       the assessment repo — type/field names are fixed there, so don't rename
       them here without changing both sides.

       🔴 scope:'session' is the truth and must stay. maxP and secs are
       declared with the other counters at the top of trackerCore and reset to
       0 on every page load, and nothing reads prior sessions back from the
       server — so these are this-visit figures, not lifetime ones. The
       receiver keys them by session_id and sums across visits; a lifetime
       total sent under this flag would be added to the visits it already
       contains (720, then 740 cumulative, stored as 1460). If this ever does
       start sending a cross-session total, the flag has to change with it.

       Called from ping(), so it inherits that cadence — play, pause, seek,
       end, the 15-second heartbeat and the unload flush — with no new timer
       and no second measurement: these are the same numbers that ping sends.
       The 25/50/75/100 pixel milestones are deliberately NOT a hook:
       _checkThresholds returns early unless the owner configured a pixel, so
       hanging progress off it would go silent for everyone else.

       Fires before the ping's fetch, so the parent still gets the figure when
       the network call fails. Target is '*' per the contract (the parent's
       origin isn't knowable from in here); the receiver checks event.origin,
       which is what makes that safe. */
    function _publishProgress(){
      if(window.parent===window||!sid)return;
      try{
        window.parent.postMessage({
          type           :'vidapulse_progress',
          video_id       :VID,
          session_id     :sid,
          max_pct        :Math.round(Math.min(100,Math.max(0,maxP))*10)/10,
          watched_seconds:Math.round(Math.max(0,secs)),
          duration       :dur>0?dur:null,
          cid            :CID||null,
          scope          :'session'
        },'*');
      }catch(_){}
    }

    function sess(){
      console.log('[VidaPulse] creating session...');
      fetch(API+'/analytics/session',{method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({video_id:VID,viewer_cookie:ck,
          page_url:document.referrer||location.href,
          referrer:document.referrer,device_type:dv,
          screen_width:screen.width,screen_height:screen.height,
          user_agent:navigator.userAgent,
          utm_source:UTM.utm_source||null,
          utm_medium:UTM.utm_medium||null,
          utm_campaign:UTM.utm_campaign||null,
          utm_term:UTM.utm_term||null,
          utm_content:UTM.utm_content||null,
          customer_id:CID||null,
          viewer_token:TOK||null})
      }).then(function(r){
        console.log('[VidaPulse] session HTTP status:', r.status);
        return r.json();
      }).then(function(d){
        if(!d||!d.session_id){
          console.error('[VidaPulse] session bad response — no session_id:', JSON.stringify(d));
          return;
        }
        sid=d.session_id;
        console.log('[VidaPulse] session created:', sid);
        /* Notify parent window so CTA-click tracking works on the embedding page */
        try{if(window.parent!==window)window.parent.postMessage(
          {type:'vidapulse_session',session_id:sid,video_id:VID},'*');}
        catch(_){}
        /* Flush any pings that fired before the session was ready.
           This is the normal case — play events almost always arrive
           before the async session fetch returns (~200-500 ms on Railway). */
        if(pq.length){
          console.log('[VidaPulse] flushing',pq.length,'queued ping(s):', pq.join(','));
          var q=pq.splice(0);
          q.forEach(function(ev){ping(ev);});
        }
      }).catch(function(e){
        console.error('[VidaPulse] session error:', e);
      });
    }

    function ping(ev){
      if(!sid){pq.push(ev);console.log('[VidaPulse] queued (no session yet):',ev);return;}
      /* Drain ivs so each ping only reports NEW intervals.
         On failure they are restored at the front so the next ping retries them.
         This prevents double-counting when heartbeats overlap with pause/end events. */
      var toSend=ivs.splice(0);
      var body=JSON.stringify({session_id:sid,video_id:VID,event:ev,
        max_pct:maxP,watch_seconds:secs,intervals:toSend,
        duration_seconds:dur>0?dur:undefined,
        position:curPos>0?curPos:undefined});
      console.log('[VidaPulse] ping →',ev,'| sid:',sid.slice(0,8),'| maxPct:',maxP.toFixed(1),'| secs:',secs.toFixed(1),'| ivs:',toSend.length);
      _publishProgress();
      /* 🔴 Re-publish the finished figure once the receiver's throttle lapses.
         Browsers fire 'pause' immediately before 'ended', so two progress
         messages leave here milliseconds apart — and the listener on the other
         side drops any report arriving within five seconds of the last one it
         wrote (vsl-watch-listener.tsx). The dropped one is precisely the
         message carrying maxP=100, so the stored percentage would settle just
         short of complete and stay there: the video was finished and the owner
         would never see it. A dropped report is not recorded as sent over
         there, so this later copy reads as new and is written; if the 'end'
         message did get through, this one dedups against it and costs nothing.
         Either way exactly one write lands. */
      if(ev==='end')setTimeout(_publishProgress,5500);
      /* Use fetch+keepalive — works mid-session AND on page unload.
         sendBeacon is NOT used: it returns false silently on failure
         (no exception), so the catch block never runs and pings vanish. */
      fetch(API+'/analytics/ping',{
        method:'POST',keepalive:true,
        headers:{'Content-Type':'application/json'},body:body
      }).then(function(r){
        console.log('[VidaPulse] ping ✓',ev,'→ HTTP',r.status);
      }).catch(function(e){
        console.warn('[VidaPulse] ping ✗',ev,'→',e.message);
        /* Restore intervals so next ping can retry */
        if(toSend.length>0)Array.prototype.unshift.apply(ivs,toSend);
        /* last-ditch fallback for unload scenario */
        try{navigator.sendBeacon&&navigator.sendBeacon(
          API+'/analytics/ping',new Blob([body],{type:'application/json'}));}
        catch(_){}
      });
    }

    /* Resume playback helper — localStorage wrapped for iOS Private mode */
    var rpKey='_vp_pos_'+VID.slice(0,8);
    function savePos(t){if(RESUME&&t>5){try{localStorage.setItem(rpKey,t);}catch(_){}}}
    function loadPos(){try{return RESUME?parseFloat(localStorage.getItem(rpKey)||'0'):0;}catch(_){return 0;}}

    /* Flush remaining watch data on page unload.
       iOS Safari does NOT reliably fire 'beforeunload' — it fires 'pagehide' instead.
       Desktop browsers fire both. The _ended guard prevents double-counting on
       browsers that fire both events (Chrome, Firefox, Edge on desktop).

       IMPORTANT: send 'heartbeat', NOT 'end'. Page-close is NOT completion —
       the video 'ended' event is the only authoritative signal for reached_end.
       Sending 'end' here was setting reached_end=true for every page-close,
       inflating the completion rate to ~100% regardless of watch depth. */
    var _ended=false;
    function _onUnload(){
      if(_ended)return;
      _ended=true;
      if(on&&typeof t0!=='undefined'){
        var now=(typeof player!=='undefined'&&player.getCurrentTime)
          ?player.getCurrentTime()
          :(document.getElementById('vp-vid')?document.getElementById('vp-vid').currentTime:t0);
        savePos(now);
        pushWatched(t0,now);secs+=Math.max(0,now-t0);
      }
      ping('heartbeat');
    }
    window.addEventListener('beforeunload',_onUnload);
    /* pagehide: fires reliably on iOS Safari (and all modern browsers).
       Use {capture:true} so it runs before any other handler can cancel it. */
    window.addEventListener('pagehide',_onUnload,{capture:true});
  `;

  // ── CTA overlay: markup, styles, runtime ────────────────────────────
  const ctaAccent = /^#[0-9a-fA-F]{6}$/.test(ps.accent_color || '') ? ps.accent_color : '#F59E0B';
  const ctaLayerHtml = ctaOverlays.length ? `
    <div id="vp-cta-layer">
      ${ctaOverlays.map(o => `<a class="vp-cta" data-cta-id="${esc(o.id)}"
          href="${esc(o.url)}" target="_blank" rel="noopener noreferrer nofollow"
          style="left:${o.x}%;top:${o.y}%;width:${o.w}%">${esc(o.label)}</a>`).join('')}
    </div>` : '';
  const ctaStyles = ctaOverlays.length ? `
    #vp-cta-layer{position:absolute;inset:0;pointer-events:none;z-index:20;}
    .vp-cta{
      position:absolute;transform:translate(-50%,-50%);box-sizing:border-box;
      max-width:92%;display:none;align-items:center;justify-content:center;
      text-align:center;padding:11px 18px;border-radius:9px;
      background:${ctaAccent};color:#fff;font-family:sans-serif;font-weight:700;
      font-size:15px;line-height:1.2;text-decoration:none;word-break:break-word;
      box-shadow:0 6px 22px rgba(0,0,0,.45);cursor:pointer;pointer-events:auto;
      opacity:0;transition:opacity .35s ease,filter .15s;
      -webkit-tap-highlight-color:transparent;touch-action:manipulation;}
    .vp-cta.vp-cta--show{display:flex;opacity:1;animation:vpCtaIn .35s ease;}
    .vp-cta.vp-cta--show.vp-cta--dim{opacity:.55;}
    .vp-cta.vp-cta--show:hover{opacity:1;filter:brightness(1.06);}
    .vp-cta.vp-cta--show:active{transform:translate(-50%,-50%) scale(.97);}
    @keyframes vpCtaIn{from{opacity:0;transform:translate(-50%,-42%);}to{opacity:1;transform:translate(-50%,-50%);}}
    @media (max-width:480px){.vp-cta{font-size:13px;padding:9px 14px;}}
  ` : '';
  const ctaRuntime = `
    /* ── Timed CTA overlays ─────────────────────────────────────────────
       Sticky buttons revealed at a start second; never hidden afterwards
       (they only dim, so subtitles/on-screen action stay visible). A click
       fires a placement-tagged cta_click event (so a booking attributes to
       CTA-1 / CTA-2 / CTA-3) then opens the destination. stopPropagation keeps
       the click off the video's play/pause handler — the one real gotcha. */
    var CTA_OVERLAYS=${JSON.stringify(ctaOverlays)};
    var _checkCtas=function(){};
    (function(){
      if(!CTA_OVERLAYS.length)return;
      var layer=document.getElementById('vp-cta-layer');
      if(!layer)return;
      var reg=[];
      CTA_OVERLAYS.forEach(function(o){
        var sel='[data-cta-id="'+((window.CSS&&CSS.escape)?CSS.escape(o.id):o.id)+'"]';
        var el=layer.querySelector(sel);
        if(!el)return;
        reg.push({cfg:o,el:el,shown:false});
        /* Stamp the viewer id onto the href up front — the anchor carries
           rel="noreferrer", so the id has to be in the URL or the click
           arrives anonymous. Re-stamped on click in case it resolved late. */
        try{el.href=_stampCta(el.href,'iframe');}catch(_){}
        el.addEventListener('click',function(e){
          e.stopPropagation();
          try{el.href=_stampCta(el.href,'iframe');}catch(_){}
          try{
            fetch(API+'/analytics/event',{method:'POST',keepalive:true,
              headers:{'Content-Type':'application/json'},
              body:JSON.stringify({video_id:VID,event_type:'cta_click',
                session_id:sid||null,cta_id:o.id,
                customer_id:CID||null,viewer_token:TOK||null,
                position:(typeof curPos==='number'&&curPos>0)?curPos:undefined})}).catch(function(){});
          }catch(_){}
          console.log('[VidaPulse] cta_click →',o.id);
        });
      });
      _checkCtas=function(cur){
        if(typeof cur==='number'&&cur>0)curPos=cur;
        for(var i=0;i<reg.length;i++){
          var n=reg[i];
          if(!n.shown&&cur>=n.cfg.start){
            n.shown=true;
            n.el.classList.add('vp-cta--show');
            if(n.cfg.dimAfter>0){
              (function(el){setTimeout(function(){el.classList.add('vp-cta--dim');},n.cfg.dimAfter*1000);})(n.el);
            }
          }
        }
      };
    })();
  `;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${esc(title ?? 'Video')}</title>
  <style>
    *{margin:0;padding:0;box-sizing:border-box}
    html,body{width:100%;height:100%;overflow:hidden;background:#000}
    #player-wrap{position:absolute;inset:0;overflow:hidden;
      /* Removes the 300ms click delay on iOS Safari for all tap interactions */
      touch-action:manipulation;}
    #player-wrap>iframe,#player-wrap>video{width:100%;height:100%;display:block}
    /* Only the YT player iframe fills the wrap. NOT a blanket #yt-wrap>div rule —
       that forced inset:0 (top:0) onto #vp-bar, stretching it full-height and
       centering the controls in the MIDDLE. #vp-bar/#vp-center carry their own
       positioning (#vp-bar = bottom:0, #vp-center = inset:0). */
    #yt-wrap{position:absolute;inset:0}
    #yt-player{position:absolute;inset:0}
    ${extraStyles}
    ${ctaStyles}
  </style>
</head>
<body>
  <div id="player-wrap">
    ${playerHtml}
    ${ctaLayerHtml}
  </div>
  <script>
    ${metaPixelInit}
    ${trackerCore}
    ${ctaRuntime}
    ${extraScript}
  </script>
</body>
</html>`;
}

// ─────────────────────────────────────────────────────────────────────────
// URL extractors
// ─────────────────────────────────────────────────────────────────────────

function extractYouTubeId(url) {
  try {
    const u = new URL(url);
    if (u.hostname === 'youtu.be') return u.pathname.slice(1).split(/[?&]/)[0];
    return u.searchParams.get('v') ?? '';
  } catch { return ''; }
}

function extractVimeoId(url) {
  try {
    return new URL(url).pathname.replace(/^\//, '').split('/')[0];
  } catch { return ''; }
}

function buildIframeSrc(sourceType, originalUrl) {
  // For known sources, convert to their embed URL format
  try {
    if (sourceType === 'loom') {
      // loom.com/share/ID → loom.com/embed/ID
      return originalUrl.replace('/share/', '/embed/');
    }
    if (sourceType === 'google_drive') {
      // drive.google.com/file/d/ID/view → drive.google.com/file/d/ID/preview
      return originalUrl.replace('/view', '/preview').replace('/edit', '/preview');
    }
  } catch (_) {}
  return originalUrl;
}

// ── Simple HTML escaping ─────────────────────────────────────────────────
function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// ─────────────────────────────────────────────────────────────────────────
// Error / loading pages
// ─────────────────────────────────────────────────────────────────────────

function errorPage(msg) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
  <style>*{margin:0}body{background:#111;color:#999;font-family:sans-serif;
    display:flex;align-items:center;justify-content:center;height:100vh;text-align:center}
  </style></head><body><p>${esc(msg)}</p></body></html>`;
}

function loadingPage(title) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
  <style>*{margin:0}body{background:#111;color:#666;font-family:sans-serif;
    display:flex;flex-direction:column;align-items:center;justify-content:center;
    height:100vh;gap:12px;text-align:center}
  .spin{width:24px;height:24px;border:2px solid #f59e0b;border-top-color:transparent;
    border-radius:50%;animation:s 0.8s linear infinite}
  @keyframes s{to{transform:rotate(360deg)}}
  </style></head><body>
  <div class="spin"></div>
  <p style="font-size:13px">${esc(title ?? 'Video')} · Processing…</p>
  </body></html>`;
}

module.exports = router;
