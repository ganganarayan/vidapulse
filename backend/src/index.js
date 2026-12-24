'use strict';

/**
 * VidaPulse Backend — Express application entry point.
 *
 * Startup sequence:
 *   1. Load and validate environment variables (exits if any missing)
 *   2. Apply Express middleware (security, CORS, logging, body parsing)
 *   3. Mount API routes
 *   4. In production: serve React frontend build as static files
 *   5. Register global error handler (must be last)
 *   6. Test database connection
 *   7. Run pending database migrations
 *   8. Start listening on PORT
 *
 * Railway.app deploys this file via: "startCommand": "cd backend && npm start"
 * Health check: GET /api/health (monitored by Railway)
 */

// env.js MUST be the first import — it validates all required env vars
// and exits immediately if any are missing, before any other code runs.
const env    = require('./config/env');
// App-managed keys (Razorpay, Google OAuth, JWT, ...): installs env getters.
const platformSettings   = require('./services/platformSettings');
const logger = require('./config/logger');

const express      = require('express');
const cors         = require('cors');
const helmet       = require('helmet');
const morgan       = require('morgan');
const redactUrl    = require('./middleware/redactUrl');
const cookieParser = require('cookie-parser');
const path         = require('path');
const fs           = require('fs');

const { testConnection } = require('./config/database');
const { runMigrations  } = require('./db/migrate');
const routes             = require('./routes');
const embedRoutes        = require('./routes/embed');
const { serveCtaScript } = require('./routes/ctaScript');
const { errorHandler   } = require('./middleware/errorHandler');
const webhookSender      = require('./services/webhookSender');
const scheduledJobs      = require('./services/scheduledJobs');

// ─────────────────────────────────────────────────────────────
// Express app configuration
// ─────────────────────────────────────────────────────────────

const app = express();

// ── Security headers (helmet sets Content-Security-Policy, etc.) ──
app.use(helmet({
  // Relax CSP in development so the React dev server works
  contentSecurityPolicy: env.NODE_ENV === 'production',
}));

// ── CORS ─────────────────────────────────────────────────────
// Derives allowed origins from APP_URL so no code change is needed
// when the domain changes. E.g. APP_URL=https://app.vidapulse.io
// → allows app / root / www / orbitq on that domain automatically.
// Also keeps .in origins during any transition period.
function buildAllowedOrigins() {
  try {
    const base = new URL(env.APP_URL); // e.g. https://app.vidapulse.io
    const host = base.hostname.replace(/^[^.]+\./, ''); // vidapulse.io
    const proto = base.protocol; // https:
    return [
      `${proto}//app.${host}`,
      `${proto}//${host}`,
      `${proto}//www.${host}`,
      `${proto}//orbitq.${host}`,
    ];
  } catch {
    return ['https://app.vidapulse.io', 'https://vidapulse.io'];
  }
}

// The static marketing site on Cloudflare Pages (project vidapulse-site) calls
// the app API for the signup form; its *.pages.dev preview hosts are allowed
// too so a preview build can be tested end to end against staging.
const PAGES_ORIGIN = /^https:\/\/([a-z0-9-]+\.)?vidapulse-site\.pages\.dev$/;
const allowedOrigins = env.NODE_ENV === 'production' ? [...buildAllowedOrigins(), PAGES_ORIGIN] : '*';

app.use(cors({
  origin     : allowedOrigins,
  credentials: true,
  methods    : ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-webhook-secret'],
}));

// ── Trust Railway's reverse proxy ────────────────────────────
// Required so req.ip returns the real client IP (not Railway's proxy IP).
app.set('trust proxy', 1);

// ─────────────────────────────────────────────────────────────
// Legacy domain redirect — vidapulse.in → vidapulse.io (301 permanent)
//
// The .in domain is being retired in favour of .io. Every request on any
// .in host (apex, www., app., orbitq.) is permanently redirected to the
// SAME subdomain + path + query on .io, so links and SEO consolidate onto
// the live domain. Runs before all routes/static so nothing on .in is
// served directly. (Requires the .in domains to point at this Railway
// service via custom domain + DNS; otherwise the request never arrives.)
// ─────────────────────────────────────────────────────────────
app.use((req, res, next) => {
  const host = req.hostname || '';
  if (host === 'vidapulse.in' || host.endsWith('.vidapulse.in')) {
    const sub = host.slice(0, host.length - 'vidapulse.in'.length); // '' | 'app.' | 'www.' | 'orbitq.'
    return res.redirect(301, `https://${sub}vidapulse.io${req.originalUrl}`);
  }
  next();
});

// ─────────────────────────────────────────────────────────────
// Google Search Console — HTML-file site verification.
// Returns the verification token for the verification filename at the
// site root (and under any path prefix, e.g. /sitemap.xml/...), so
// ownership of app.vidapulse.io verifies regardless of how the property
// URL was entered in Search Console. Keep this in place to stay verified.
// ─────────────────────────────────────────────────────────────
app.use((req, res, next) => {
  if (req.path.endsWith('/googleafbc734ffaa1db2d.html')) {
    return res.type('text/html').send('google-site-verification: googleafbc734ffaa1db2d.html');
  }
  next();
});

// ── HTTP request logging ──────────────────────────────────────
// 'combined' = Apache-style log (good for production log aggregation)
// 'dev'      = colorized short log (good for local development)
// Sign-in and password-reset links carry a token in the address, and the browser
// repeats that address as the referrer. Neither may reach the log.
morgan.token('url', (req) => redactUrl(req.originalUrl || req.url));
morgan.token('referrer', (req) => redactUrl(req.headers.referer || req.headers.referrer));
app.use(morgan(env.NODE_ENV === 'production' ? 'combined' : 'dev'));

// ── Cookie parsing ────────────────────────────────────────────
// Required for reading httpOnly JWT cookie (vp_token) and OAuth state cookie
app.use(cookieParser());

// Hold requests until app-managed keys are loaded (max 15 s; health exempt).
app.use(platformSettings.gate);

// ── Body parsing ──────────────────────────────────────────────
// verify captures the raw Buffer so Razorpay webhook signature
// validation can use req.rawBody (HMAC-SHA256 over the literal body bytes).
app.use(express.json({
  limit : '1mb',
  verify: (req, _res, buf) => { req.rawBody = buf; },
}));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// ── Crawler logging ───────────────────────────────────────────
// Records which bots/crawlers browse the app (KB, homepage, API) into
// crawler_log, aggregated per bot per day. Fire-and-forget; humans ignored.
const { crawlerLogger } = require('./services/crawlerLogger');
app.use(crawlerLogger);

// ─────────────────────────────────────────────────────────────
// Embed route — public, no auth, must come before API + static
// GET /embed/:videoId → self-contained HTML player + tracking
// ─────────────────────────────────────────────────────────────

app.use('/embed', embedRoutes);

// ─────────────────────────────────────────────────────────────
// Internal MCP endpoint: service-to-service only (X-Service-Secret =
// GATEWAY_SERVICE_SECRET). Mounted on every host, ahead of host routing and
// the SPA catch-all. See src/mcp/index.js.
// ─────────────────────────────────────────────────────────────

app.use('/mcp-internal', require('./mcp').createMcpRouter());

// ─────────────────────────────────────────────────────────────
// CTA id stamper — public, no auth, cached.
// GET /cta.js → the one-line snippet site owners paste on any page so its
// CTA tracking links carry the viewer id in the URL (see routes/ctaScript.js
// for why a URL param and not the Referer header). Mounted here, ahead of the
// SPA catch-all, so it is never swallowed by index.html.
// ─────────────────────────────────────────────────────────────

app.get('/cta.js', serveCtaScript);

// ─────────────────────────────────────────────────────────────
// API routes (always mounted, on all domains)
// ─────────────────────────────────────────────────────────────

app.use('/api', routes);

// ─────────────────────────────────────────────────────────────
// Static file serving in production
//
// Domain routing (checked via req.hostname):
//   vidapulse.io / www.vidapulse.io  →  landing/index.html (marketing page)
//   app.vidapulse.io                 →  frontend/dist/     (React dashboard)
//   localhost / unknown              →  React dashboard (dev fallback)
//
// Railway runs a single service on one port, so both domains point to the
// same process. We differentiate them by inspecting the Host header.
// ─────────────────────────────────────────────────────────────

if (env.NODE_ENV === 'production') {
  const landingDir     = path.join(__dirname, '../../landing');
  const frontendDist   = path.join(__dirname, '../../frontend/dist');

  // EJS view engine — the marketing landing is a server-rendered EJS view
  // (backend/views/landing.ejs) with all behaviour in external JS files under
  // landing/assets/. This replaces the old static landing/index.html so the
  // page carries no inline scripts (structurally CSP-clean) and can inject
  // live server data (prices in the visitor's currency) at render time.
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '../views'));
  // Build landing domains from APP_URL (e.g. vidapulse.io + www.vidapulse.io)
  // plus keep .in entries during transition
  const _appHost       = (() => { try { return new URL(env.APP_URL).hostname.replace(/^[^.]+\./, ''); } catch { return 'vidapulse.io'; } })();

  // Canonical marketing hostnames — HARDCODED so the landing page is served on
  // the apex regardless of what APP_URL is set to. (The old APP_URL-derived
  // value is fragile: e.g. APP_URL=https://vidapulse.io derives 'io'.) These are
  // the only landing hosts allowed to be indexed by search engines.
  const CANONICAL_LANDING = ['vidapulse.io', 'www.vidapulse.io'];
  const landingDomains = new Set([...CANONICAL_LANDING, _appHost, `www.${_appHost}`]);

  // Staging preview — let the staging Railway URL render the landing page for
  // pre-cutover / marketing-copy verification without touching live DNS. Never
  // indexed (not in CANONICAL_LANDING → noindex + Disallow robots below).
  // Gated to the staging service (APP_URL points at orbitq) so it is inert on
  // production and this file can promote to main unchanged.
  if (/orbitq|staging/i.test(env.APP_URL)) {
    landingDomains.add('vidapulse-staging.up.railway.app');
  }

  // Extra landing hosts (staging/preview) from env — lets us serve the
  // marketing page on a Railway/preview host for pre-cutover testing without
  // repointing the live apex. Comma-separated; matched against req.hostname.
  (env.LANDING_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
    .forEach((h) => landingDomains.add(h));

  // ── Landing-page CSP override ──────────────────────────────────────────────
  // The marketing pages (landingDomains) load the signup modal, the page-view
  // beacon, Clarity and the lead tracker, plus a beacon image to the app API.
  // The policy itself lives in config/landingCsp.js (shared with the static
  // Cloudflare build). helmet's default production
  // CSP (script-src 'self'; img-src 'self' data:) SILENTLY blocks all of that,
  // so none of the landing's JS runs (modal dead, counter stuck on the static
  // fallback, beacon dropped). Give landing hosts a landing-appropriate CSP that
  // allows inline scripts + https images/beacons; the app keeps helmet's strict
  // CSP untouched. (A marketing page reflects no user input, so 'unsafe-inline'
  // here is a low risk; moving the scripts to an external file would let us drop
  // it later.)
  const { LANDING_CSP } = require('./config/landingCsp');
  app.use((req, res, next) => {
    if (landingDomains.has(req.hostname)) {
      res.setHeader('Content-Security-Policy', LANDING_CSP);
    }
    next();
  });

  // ─────────────────────────────────────────────────────────────
  // Knowledge Base — static, AI-crawlable HTML on the APP domain
  //
  //   /video-analytics-guide            → hub
  //   /video-analytics-guide/<cat>      → category pages
  //   /video-analytics-guide/<cat>/<q>  → article pages (Phase 2)
  //   /robots.txt, /sitemap.xml         → crawler directives
  //   /questions, /learn                → 301 → the hub
  //
  // Pre-generated by `node knowledge-base/generate.js` into
  // knowledge-base/public/. Mounted BEFORE the React static handler so
  // these URLs return real HTML (not the SPA shell) for AI crawlers.
  // Only the production app host is indexable — staging/preview hosts
  // get a Disallow robots.txt + X-Robots-Tag:noindex so they never rank.
  // ─────────────────────────────────────────────────────────────
  const kbDir        = path.join(__dirname, '../../knowledge-base/public');
  const kbRoot       = path.resolve(kbDir);
  const kbAssets     = express.static(kbDir);
  const prodAppHost  = `app.${_appHost}`;            // e.g. app.vidapulse.io
  const KB_HUB       = '/video-analytics-guide';
  const KB_ALIASES   = new Set(['/questions', '/learn']);
  // Once the marketing site (home, comparisons, guide) is served elsewhere
  // (Cloudflare Pages on vidapulse.io), set MARKETING_ORIGIN on this service
  // and the app host 301s every public marketing path to the same path there.
  // Unset = today's behaviour (the app host serves the guide itself).
  // Production default is https://vidapulse.io: the landing hosts on this same
  // service serve the guide (see below), so the app host hands every guide URL
  // over with a 301. Staging keeps serving the guide on its app host too.
  const marketingOrigin = env.MARKETING_ORIGIN
    || (/orbitq|staging/i.test(env.APP_URL) ? '' : 'https://vidapulse.io');
  const sitemapUrl   = marketingOrigin
    ? `${marketingOrigin}/sitemap.xml`
    : `${env.APP_URL.replace(/\/+$/, '')}/sitemap.xml`;

  function kbRobotsTxt(indexable) {
    if (!indexable) return 'User-agent: *\nDisallow: /\n';
    const aiBots = ['GPTBot', 'ChatGPT-User', 'OAI-SearchBot', 'ClaudeBot',
      'anthropic-ai', 'PerplexityBot', 'CCBot', 'Google-Extended', 'Googlebot',
      'Applebot', 'Applebot-Extended', 'bingbot', 'DuckDuckBot', 'Bytespider', 'YouBot'];
    return [
      '# robots.txt — app.vidapulse.io',
      'User-agent: *',
      'Allow: /',
      'Disallow: /api/',
      '',
      '# AI / LLM crawlers — explicitly allowed',
      aiBots.map((b) => `User-agent: ${b}\nAllow: /`).join('\n\n'),
      '',
      `Sitemap: ${sitemapUrl}`,
      '',
    ].join('\n');
  }

  app.use((req, res, next) => {
    if (landingDomains.has(req.hostname)) return next();   // app domain only
    let p = req.path;
    if (p.length > 1) p = p.replace(/\/+$/, '');           // ignore trailing slash
    const indexable = req.hostname === prodAppHost;

    // robots.txt — host-aware so staging/preview hosts are never indexed.
    if (p === '/robots.txt') {
      return res.type('text/plain').send(kbRobotsTxt(indexable));
    }
    // Marketing moved off this host: 301 public pages to MARKETING_ORIGIN, same
    // path + query. App, auth, API, /embed, /cta.js and /tracker.js are never
    // matched here, so customer embeds keep working untouched.
    if (marketingOrigin) {
      const qs = req.originalUrl.slice(req.path.length);   // '' or '?...'
      if (KB_ALIASES.has(p)) return res.redirect(301, `${marketingOrigin}${KB_HUB}`);
      if (p === '/sitemap.xml' || p === KB_HUB || p.startsWith(KB_HUB + '/') || p.startsWith('/kb-assets/')
          || p === '/llms.txt' || require('./content/comparisons').BY_SLUG.has(p.slice(1).toLowerCase())) {
        return res.redirect(301, `${marketingOrigin}${p}${qs}`);
      }
    }

    // Alternate hub URLs 301 → the canonical guide hub.
    if (KB_ALIASES.has(p)) return res.redirect(301, KB_HUB);

    // Static KB assets + sitemap (no filename collisions here).
    if (p === '/sitemap.xml' || p.startsWith('/kb-assets/')) {
      if (!indexable) res.setHeader('X-Robots-Tag', 'noindex');
      return kbAssets(req, res, next);
    }

    // KB HTML pages — map clean URL → <path>.html with a containment guard.
    if (p === KB_HUB || p.startsWith(KB_HUB + '/')) {
      const rel = (p === KB_HUB ? 'video-analytics-guide' : decodeURIComponent(p.slice(1))) + '.html';
      const filePath = path.resolve(kbRoot, rel);
      if (filePath !== kbRoot && !filePath.startsWith(kbRoot + path.sep)) return next();
      if (!indexable) res.setHeader('X-Robots-Tag', 'noindex');
      return res.sendFile(filePath, (err) => {
        if (err) res.status(404).type('text/plain').send('Not found');
      });
    }

    next();
  });

  // Preview/staging landing hosts (from LANDING_HOSTS) must never be indexed —
  // only the canonical apex + www may rank. Send noindex + a Disallow robots.
  const canonicalLanding = new Set([...CANONICAL_LANDING, _appHost, `www.${_appHost}`]);
  app.use((req, res, next) => {
    if (landingDomains.has(req.hostname) && !canonicalLanding.has(req.hostname)) {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      if (req.path === '/robots.txt') {
        return res.type('text/plain').send('User-agent: *\nDisallow: /\n');
      }
    }
    next();
  });

  // The guide on the marketing hosts (vidapulse.io). Same files and URLs the
  // app host used to serve, so every relative link inside the guide keeps
  // working; the production app host 301s here (marketingOrigin above).
  app.use((req, res, next) => {
    if (!landingDomains.has(req.hostname)) return next();
    let p = req.path;
    if (p.length > 1) p = p.replace(/\/+$/, '');
    if (KB_ALIASES.has(p)) return res.redirect(301, KB_HUB);
    if (p.startsWith('/kb-assets/')) return kbAssets(req, res, next);
    if (p === KB_HUB || p.startsWith(KB_HUB + '/')) {
      const rel = (p === KB_HUB ? 'video-analytics-guide' : decodeURIComponent(p.slice(1))) + '.html';
      const filePath = path.resolve(kbRoot, rel);
      if (filePath !== kbRoot && !filePath.startsWith(kbRoot + path.sep)) return next();
      return res.sendFile(filePath, (err) => {
        if (err) res.status(404).type('text/plain').send('Not found');
      });
    }
    next();
  });

  // Landing sitemap: the static file plus the comparison pages (lastmod = each
  // page's updatedOn in src/content/comparisons.js) and every guide page.
  // Must run before the static handler.
  let kbSitemapXml = null;
  app.get('/sitemap.xml', (req, res, next) => {
    if (!landingDomains.has(req.hostname)) return next();
    fs.readFile(path.join(landingDir, 'sitemap.xml'), 'utf8', (err, xml) => {
      if (err) return next();
      if (kbSitemapXml === null) {
        try {
          kbSitemapXml = require('../../knowledge-base/generate').kbSitemapUrls().map((u) =>
            `  <url>\n    <loc>${u.loc}</loc>\n    <lastmod>${u.mod}</lastmod>\n    <changefreq>${u.freq}</changefreq>\n    <priority>${u.pri}</priority>\n  </url>\n`).join('');
        } catch (e) { kbSitemapXml = ''; }
      }
      const entries = require('./content/comparisons').sitemapEntries() + kbSitemapXml;
      res.type('application/xml').send(xml.replace(/^.*<!-- COMPARISONS:.*-->\r?\n/m, (m) => m + entries));
    });
  });

  // Serve landing page static assets (CSS, images, favicon, etc.)
  // Only for requests on the marketing domain
  app.use((req, res, next) => {
    if (landingDomains.has(req.hostname)) {
      return express.static(landingDir)(req, res, next);
    }
    next();
  });

  // Serve React dashboard static assets for app subdomain.
  // index.html gets no-cache so the browser always checks for the latest
  // version after a deploy. Hashed JS/CSS bundles can be cached long-term
  // (Vite embeds a content hash in every bundle filename).
  app.use((req, res, next) => {
    if (!landingDomains.has(req.hostname)) {
      return express.static(frontendDist, {
        setHeaders(res, filePath) {
          if (filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma',  'no-cache');
            res.setHeader('Expires', '0');
          }
        },
      })(req, res, next);
    }
    next();
  });

  // Locals shared by landing.ejs and comparison.ejs. The static export
  // (scripts/export-static.js) passes the same set, with currencyAuto on,
  // apiOrigin = the app URL and kbBase = '' (guide on the same host).
  function marketingLocals(req) {
    const pricing = require('./services/pricing');
    const landing = require('./content/landing');
    const all     = landing.allPrices();
    return {
      prices      : pricing.table(pricing.currencyForReq(req)),
      priceAttrs  : (key) => landing.priceAttrs(all, key),
      gstLabel    : pricing.GST_LABEL,
      currencyAuto: false,
      apiOrigin   : '',
      kbBase      : '',                       // the guide is served on this same host
      chrome      : require('./content/siteChrome'),
      // Changes every deploy, so browsers fetch new asset files instead of cached ones.
      assetVersion: encodeURIComponent(require('./config/serverInfo').startedAt),
    };
  }

  // Catch-all: serve the correct index.html based on the domain.
  // For React Router — any unmatched path on the app subdomain serves
  // index.html so client-side routing works (e.g. /login, /dashboard/videos).
  app.get('*', async (req, res) => {
    if (landingDomains.has(req.hostname)) {
      // Competitor comparison pages: vidapulse.io/<brand>-alternative.
      // Content lives in src/content/comparisons.js; one shared view.
      const cmp = require('./content/comparisons');
      const cmpSlug = req.path.replace(/^\/+|\/+$/g, '').toLowerCase();
      const c = cmp.BY_SLUG.get(cmpSlug);
      if (c) {
        res.setHeader('Cache-Control', 'private, no-cache');
        return res.render('comparison', {
          ...marketingLocals(req),
          c,
          others: cmp.COMPARISONS.filter((o) => o.slug !== c.slug),
          jsonLd: cmp.jsonLdFor(c),
        });
      }

      // Legal pages: /privacy-policy, /terms-of-use, /refund-policy,
      // /shipping-policy. Content in src/content/policies.js; one shared view.
      const pol = require('./content/policies');
      const policy = pol.BY_SLUG.get(cmpSlug);
      if (policy) {
        res.setHeader('Cache-Control', 'private, no-cache');
        return res.render('policy', {
          ...marketingLocals(req),
          p: policy,
          others: pol.POLICIES.filter((o) => o.slug !== policy.slug),
          jsonLd: pol.jsonLdFor(policy),
        });
      }

      // Server-render the home page. Prices in the visitor's currency: INR in
      // India (by IP), USD elsewhere. SEO, FAQ and JSON-LD: content/landing.js.
      const landing = require('./content/landing');
      res.setHeader('Cache-Control', 'private, no-cache');
      return res.render('landing', {
        ...marketingLocals(req),
        seo        : landing.SEO,
        definition : landing.DEFINITION,
        faq        : landing.FAQ,
        jsonLd     : landing.jsonLd(),
        comparisons: cmp.COMPARISONS,
      });
    } else {
      // No-cache so users always get the freshest entry point after a deploy
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma',  'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(frontendDist, 'index.html'));
    }
  });
}

// ── Global error handler (MUST be last middleware) ──────────
app.use(errorHandler);

// ─────────────────────────────────────────────────────────────
// Server startup
// ─────────────────────────────────────────────────────────────

async function start() {
  logger.info('');
  logger.info('[server] ══════════════════════════════════════');
  logger.info('[server]   VidaPulse Backend — Starting up...');
  logger.info('[server] ══════════════════════════════════════');
  logger.info(`[server] Environment : ${env.NODE_ENV}`);
  logger.info(`[server] App URL     : ${env.APP_URL}`);
  logger.info(`[server] Port        : ${env.PORT}`);
  logger.info('');

  try {
    // ── Step 1: Bind the HTTP port immediately ────────────────────────────
    // IMPORTANT: app.listen() MUST run before the DB connection test.
    //
    // Railway starts the healthcheck the moment the container boots and
    // marks the deploy failed if /api/health doesn't return 2xx within
    // the healthcheckTimeout window. If we wait for DB + migrations first
    // the process may crash (or simply not be listening) before the first
    // health probe fires, causing a "service unavailable" failure.
    //
    // With listen-first the health endpoint responds immediately:
    //   • 503 { database.connected: false } while DB/migrations are running
    //   • 200 { database.connected: true  } once everything is ready
    // Railway retries until it sees 200, or the window expires.
    logger.info('[server] Step 1/4 — Starting HTTP server...');
    await new Promise((resolve) => {
      app.listen(env.PORT, () => {
        logger.info(`[server] ✓ Listening on port ${env.PORT} — health check is now reachable`);
        resolve();
      });
    });

    // ── Steps 2–4: DB test → migrations → workers ────────────────────────
    // Run these in the background WITH RETRY. The HTTP port is already bound
    // (Step 1), so the app stays up and the healthcheck passes even if the
    // database is briefly unreachable (e.g. a platform connectivity incident).
    // Previously a DB blip here called process.exit(1) — crashing the whole
    // app, failing the deploy, and stranding traffic on the old instance.
    // Now the app survives and self-heals when the DB returns.
    initDatabaseAndWorkers();

  } catch (err) {
    logger.error('[server] ✗ FATAL: Could not bind HTTP port!');
    logger.error(`[server]   ${err.message}`);
    logger.error(err.stack);
    process.exit(1);
  }
}

// Whether background workers have been started (start them exactly once).
let _workersStarted = false;

/**
 * Test the DB, run migrations, and start workers — retrying forever on
 * failure. Never exits the process; the server keeps serving (health = 200)
 * and recovers automatically once the database is reachable again.
 */
async function initDatabaseAndWorkers(attempt = 1) {
  try {
    logger.info(`[server] Step 2/4 — Testing database connection... (attempt ${attempt})`);
    await testConnection();

    logger.info('[server] Step 3/4 — Running database migrations...');
    await runMigrations();

    // App-managed keys (needs the platform_settings table from migrations).
    await platformSettings.load();

    if (!_workersStarted) {
      logger.info('[server] Step 4/4 — Starting background workers...');
      webhookSender.start();
      scheduledJobs.start();
      _workersStarted = true;
    }

    logger.info('[server] ✓ Fully operational! DB connected, migrations applied, workers running.');
  } catch (err) {
    const retryMs = Math.min(30_000, 5_000 * attempt); // backoff, cap 30 s
    logger.error(`[server] DB init attempt ${attempt} failed: ${err.message} — retrying in ${retryMs / 1000}s (app stays up)`);
    setTimeout(() => initDatabaseAndWorkers(attempt + 1), retryMs);
  }
}

// ── Graceful shutdown (Railway sends SIGTERM before replacing the container) ─
process.on('SIGTERM', () => {
  logger.info('[server] SIGTERM received — shutting down gracefully');
  webhookSender.stop();
  scheduledJobs.stop();
  process.exit(0);
});

// ── Catch unhandled promise rejections (safety net) ─────────
// These should never happen — if they do, it means we missed a try/catch.
process.on('unhandledRejection', (reason) => {
  logger.error('[server] Unhandled Promise Rejection:', reason);
  // Don't crash the server — log and continue
});

process.on('uncaughtException', (err) => {
  logger.error('[server] Uncaught Exception:', err.message);
  logger.error(err.stack);
  // Crash on uncaught exceptions — the process is in an unknown state
  process.exit(1);
});

start();
