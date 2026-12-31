'use strict';

/**
 * videoSource: works out where a pasted video link comes from and turns it
 * into something the player can show.
 *
 * There is no background worker: resolveSource() settles a video when it is
 * added, and resolvePendingVideos() (scheduledJobs, hourly) settles any row
 * still 'pending' from before that was true.
 *
 * processing_error values the app explains to the owner:
 *   not_public      the link needs a sign-in, or the file is gone
 *   not_embeddable  the host does not let this link show on other sites
 *   unsupported     not a link we can play
 */

const logger = require('../config/logger');

// Sources whose original URL IS the playable URL.
//   IFRAME_SOURCES: embedded via <iframe>
//   DIRECT_SOURCES: played by the browser (<video> or HLS.js)
const IFRAME_SOURCES  = new Set(['youtube', 'vimeo', 'loom', 'zoom', 'google_drive']);
const DIRECT_SOURCES  = new Set(['hls_stream', 'mp4_direct', 'amazon_s3', 'azure_blob']);

/**
 * Detect the source_type ENUM value from a video URL.
 * Must match the video_source_type ENUM in the database.
 */
function detectSourceType(rawUrl) {
  try {
    const { hostname, pathname } = new URL(rawUrl);
    const host = hostname.replace(/^www\./, '').toLowerCase();

    if (host === 'youtube.com' || host === 'youtu.be')      return 'youtube';
    if (host === 'vimeo.com')                                return 'vimeo';
    if (host === 'loom.com' || host.endsWith('.loom.com'))  return 'loom';
    if (host === 'zoom.us'  || host.endsWith('.zoom.us'))   return 'zoom';
    if (host === 'drive.google.com')                         return 'google_drive';
    if (host === 'dropbox.com')                              return 'dropbox';
    if (host === 'onedrive.live.com' || host === '1drv.ms') return 'onedrive';
    if (host.endsWith('.amazonaws.com') || host === 's3.amazonaws.com') return 'amazon_s3';
    if (host.endsWith('.blob.core.windows.net'))             return 'azure_blob';
    if (host === 'veed.io' || host.endsWith('.veed.io'))    return 'veed';
    if (host === 'mega.nz')                                  return 'mega';

    const ext = pathname.split('.').pop().toLowerCase();
    if (['mp4', 'webm', 'mov', 'avi', 'mkv', 'flv'].includes(ext)) return 'mp4_direct';
    if (['m3u8', 'm3u'].includes(ext))                               return 'hls_stream';

    return 'other';
  } catch {
    return 'other';
  }
}

// ─────────────────────────────────────────────────────────────────────────
// URL resolvers for Veed, Mega, Dropbox and OneDrive
// Return { playableUrl, error }; error null = playable
// ─────────────────────────────────────────────────────────────────────────

const RESOLVE_TIMEOUT_MS = 6000;

async function resolveVeedUrl(url) {
  try {
    const { pathname } = new URL(url);
    // Accept /view/UUID or /view/UUID/any-title-slug
    const match = pathname.match(/\/view\/([a-f0-9-]{8,})/i);
    if (!match) return { playableUrl: null, error: 'not_public' };

    const videoId  = match[1];
    const embedUrl = `https://www.veed.io/embed/${videoId}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RESOLVE_TIMEOUT_MS);
    try {
      const resp = await fetch(url, {
        method : 'GET',
        signal : controller.signal,
        redirect: 'follow',
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; VidaPulse/1.0; +https://vidapulse.com)' },
      });
      clearTimeout(timer);
      // Veed redirects private/workspace videos to /workspaces or /login
      const finalUrl = resp.url || '';
      const notPublic = !resp.ok || finalUrl.includes('/workspaces') || finalUrl.includes('/login');
      return { playableUrl: embedUrl, error: notPublic ? 'not_public' : null };
    } catch {
      clearTimeout(timer);
      // Network error or timeout — flag not_public so user sees the warning
      return { playableUrl: embedUrl, error: 'not_public' };
    }
  } catch {
    return { playableUrl: null, error: 'not_public' };
  }
}

function resolveMegaUrl(url) {
  try {
    const parsed = new URL(url);
    // Supported path forms: /file/HASH, /video/HASH, /embed/HASH
    const pathMatch = parsed.pathname.match(/\/(file|video|embed)\/([A-Za-z0-9_-]+)/);
    if (!pathMatch) return { playableUrl: null, error: 'not_public' };

    const fileId = pathMatch[2];
    const key    = parsed.hash; // '#KEY' — needed for client-side decryption

    // Without the decryption key the file is completely inaccessible
    if (!key || key.length < 5) return { playableUrl: null, error: 'not_public' };

    const embedUrl = `https://mega.nz/embed/${fileId}${key}`;
    return { playableUrl: embedUrl, error: null };
  } catch {
    return { playableUrl: null, error: 'not_public' };
  }
}

/**
 * Dropbox: raw=1 makes a share link answer with the file itself (Dropbox help,
 * "force a shared link to download or render"), so it plays in our own player
 * with full watch tracking. Folder links hold no single file.
 */
function dropboxFileUrl(url) {
  try {
    const u = new URL(url);
    if (!/^\/(s|scl\/fi)\/[^/]+/.test(u.pathname)) return null;
    u.protocol = 'https:';
    u.searchParams.delete('dl');
    u.searchParams.set('raw', '1');
    return u.toString();
  } catch { return null; }
}

async function resolveDropboxUrl(url) {
  const playableUrl = dropboxFileUrl(url);
  if (!playableUrl) return { playableUrl: null, error: 'unsupported' };
  const resp = await _head(playableUrl);
  // No answer from Dropbox says nothing about the link: let the player try it.
  if (!resp) return { playableUrl, error: null };
  const type = resp.headers.get('content-type') || '';
  if ([401, 403, 404, 410].includes(resp.status) || (resp.ok && type.includes('text/html'))) {
    return { playableUrl, error: 'not_public' };
  }
  if (resp.ok && /^(image|text)\/|application\/pdf/.test(type)) return { playableUrl: null, error: 'unsupported' };
  return { playableUrl, error: null };
}

/**
 * OneDrive has no lasting direct file URL any more, so the most we can do is
 * show its own player in an iframe (page visits only, like Google Drive).
 * Only links made with OneDrive's Embed option allow that; a normal share link
 * refuses to be framed, which its response headers say.
 */
async function resolveOneDriveUrl(url) {
  const resp = await _head(url);
  if (!resp) return { playableUrl: url, error: 'not_embeddable' };
  if ([401, 403, 404, 410].includes(resp.status) || /login\.(live|microsoftonline)\.com/.test(resp.url)) {
    return { playableUrl: url, error: 'not_public' };
  }
  return { playableUrl: url, error: resp.ok && allowsFraming(resp.headers) ? null : 'not_embeddable' };
}

/** Can any site show this response in an iframe? */
function allowsFraming(headers) {
  const csp = headers.get('content-security-policy') || '';
  const fa  = csp.match(/frame-ancestors([^;]*)/i);
  if (fa) return /(^|\s)(\*|https:)(\s|$)/.test(fa[1]); // CSP wins over X-Frame-Options
  return !headers.get('x-frame-options');
}

/** Headers of the final response after redirects; null when unreachable. */
async function _head(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESOLVE_TIMEOUT_MS);
  try {
    const resp = await fetch(url, {
      signal  : controller.signal,
      redirect: 'follow',
      headers : { 'User-Agent': 'Mozilla/5.0 (compatible; VidaPulse/1.0; +https://vidapulse.io)', Range: 'bytes=0-1' },
    });
    if (resp.body) resp.body.cancel().catch(() => {}); // headers are enough
    return resp;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────

/**
 * Settle a link. Always returns a final status, never 'pending'.
 * @returns {Promise<{processingStatus:'completed'|'failed', processingError:string|null,
 *                    playableUrl:string|null, usingIframe:boolean}>}
 */
async function resolveSource(url, sourceType) {
  let r;
  let iframe = true;
  if (IFRAME_SOURCES.has(sourceType))      r = { playableUrl: url, error: null };
  else if (DIRECT_SOURCES.has(sourceType)) { r = { playableUrl: url, error: null }; iframe = false; }
  else if (sourceType === 'dropbox')       { r = await resolveDropboxUrl(url); iframe = false; }
  else if (sourceType === 'onedrive')      r = await resolveOneDriveUrl(url);
  else if (sourceType === 'veed')          r = await resolveVeedUrl(url);
  else if (sourceType === 'mega')          r = resolveMegaUrl(url);
  else                                     r = { playableUrl: null, error: 'unsupported' };

  return {
    processingStatus: r.error ? 'failed' : 'completed',
    processingError : r.error,
    playableUrl     : r.playableUrl,
    usingIframe     : iframe && !r.error,
  };
}

/** Settle one 'pending' row. Returns the changed columns, or null if it already was. */
async function resolvePendingVideo(db, video) {
  const r = await resolveSource(video.original_url, video.source_type);
  const { rows: [row] } = await db.query(
    `UPDATE videos
     SET processing_status     = $1,
         processing_error      = $2,
         playable_url          = $3,
         using_iframe_fallback = $4,
         updated_at            = NOW()
     WHERE id = $5 AND processing_status = 'pending'
     RETURNING processing_status, processing_error, playable_url, updated_at`,
    [r.processingStatus, r.processingError, r.playableUrl, r.usingIframe, video.id]
  );
  if (row) logger.info(`[videoSource] settled ${video.id} (${video.source_type}): ${r.processingError || 'ok'}`);
  return row || null;
}

/** Settle every row left 'pending' (their embeds show "Processing" until then). */
async function resolvePendingVideos(db) {
  const { rows } = await db.query(
    `SELECT id, original_url, source_type FROM videos
     WHERE  processing_status = 'pending' AND is_active = TRUE
     ORDER  BY created_at LIMIT 100`
  );
  for (const v of rows) await resolvePendingVideo(db, v);
}

module.exports = {
  detectSourceType, resolveSource, resolvePendingVideo, resolvePendingVideos,
  dropboxFileUrl, allowsFraming,
};
