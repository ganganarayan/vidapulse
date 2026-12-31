'use strict';

/**
 * Home page (vidapulse.io/) content that is used in more than one place.
 *
 * The page itself is backend/views/landing.ejs. It is rendered twice from the
 * same template: live by Express on Railway (backend/src/index.js) and once per
 * build by scripts/export-static.js for Cloudflare Pages. Everything both
 * renders must agree on lives here: the SEO title and description, the FAQ
 * (the visible list AND the FAQPage JSON-LD are built from this one array, so
 * they can never drift), and the JSON-LD graph with prices read from the
 * pricing service.
 *
 * Writing rules: no em dashes; any date a person reads is DD-MM-YYYY.
 */

const pricing = require('../services/pricing');

const SITE = 'https://vidapulse.io';
const APP  = 'https://app.vidapulse.io';

// Title under 60 characters, description under 155 (checked by the export).
const SEO = {
  title: 'Sales Video Analytics Without Re-hosting | VidaPulse',
  description: 'See where buyers stop watching your VSL, demo or sales video. Play rate, retention and drop-off on the video you already have. No re-hosting.',
};

// The one-sentence category definition shown in the hero.
const DEFINITION = 'VidaPulse is sales-video analytics for B2B SaaS teams, lead-gen agencies and demand-gen marketers running paid traffic to a VSL or demo.';

const FAQ = [
  {
    q: 'Is VidaPulse really free?',
    a: 'Yes. VidaPulse is free forever on 1 video: no trial clock, no expiry, no credit card required. The free plan shows page views, plays, play rate, unique viewers and the domains your video runs on. You upgrade for more videos, the retention curve and drop-off (Starter), or traffic sources, per-viewer timelines, alerts and ad pixels (Growth).',
  },
  {
    q: 'Do I have to move my video to VidaPulse?',
    a: "No. VidaPulse isn't a video host. Your file stays where it is (YouTube, Vimeo, Dropbox, Amazon S3, Azure Blob, or a direct MP4 or HLS link) and there is nothing to re-upload. You do swap one thing: the embed on your page is replaced with the VidaPulse embed, which plays the same video and measures it.",
  },
  {
    q: 'How does it track without hosting my video?',
    a: 'You add the video link in VidaPulse and get an embed code. That embed plays your video from where it already lives and records plays, watch time, drop-off and re-watches while people watch. Refresh the dashboard to see the latest numbers.',
  },
  {
    q: 'Do I need to install anything?',
    a: 'No. It is one embed code (an iframe, no script) that you paste where the video sits now. It works on any page builder that accepts custom HTML: ClickFunnels, GoHighLevel, WordPress, Webflow, or a plain HTML page.',
  },
  {
    q: 'Which video sources does it work with?',
    a: 'Full watch tracking (plays, watch time, retention, drop-off) works with YouTube, Vimeo, Dropbox, Amazon S3, Azure Blob, direct video files such as MP4, and HLS streams. For Google Drive, Loom, Zoom, Veed and Mega links, VidaPulse records page visits, locations and devices only, because those players do not share play data.',
  },
  {
    q: 'How is VidaPulse different from Wistia, Vidyard, or Vidalytics?',
    a: 'Those are video hosts: you upload your video to them to get their analytics. VidaPulse leaves the file where it is and shows where buyers drop off, at one flat price per account, by number of videos. If you need hosting, recording or a branded player, a host is the better choice.',
  },
  {
    q: "Is my viewers' data private?",
    a: 'Yes. Viewers are counted with an anonymous ID. VidaPulse does not ask for or store their names, emails or phone numbers. It does record the IP address and browser details to show location and device. Data is sent on to Meta or to a webhook only if you connect one.',
  },
  {
    q: 'Who is VidaPulse for?',
    a: 'B2B SaaS teams, lead-gen and performance agencies, and high-ticket service firms running paid or owned traffic to a VSL, demo, or application video: anyone whose pipeline depends on a video converting.',
  },
];

// Plans shown on the page, in order. key = pricing-service key.
const PLANS = [
  { key: 'starter', name: 'Starter', desc: 'Up to 10 videos: adds the retention curve with the peak drop-off marked, drop-off and completion rate, watch time, re-watches, and geo, device and browser breakdown.' },
  { key: 'pro',     name: 'Growth',  desc: 'Up to 20 videos: adds automatic insights, per-viewer watch timelines, UTM and traffic sources, funnel, CTA click tracking, CSV reports, Meta Pixel and Conversions API, webhooks, alerts, priority support.' },
  { key: 'scale',   name: 'Scale',   desc: 'Everything in Growth with more than 20 videos, for agencies. Team logins, API access and white-label are built on request.' },
];

/** Both currency tables, for pages that switch currency in the browser. */
function allPrices() {
  return { USD: pricing.table('USD'), INR: pricing.table('INR') };
}

/**
 * data-* attributes carrying a plan's price in both currencies and cycles,
 * e.g. data-usd-monthly="29" data-usd-yearly="290" data-inr-monthly="1,499" ...
 * Values are digits and commas only, so they need no escaping.
 */
function priceAttrs(all, key) {
  const out = [];
  for (const cur of ['USD', 'INR']) {
    for (const cycle of ['monthly', 'yearly']) {
      out.push(`data-${cur.toLowerCase()}-${cycle}="${all[cur].plans[key][cycle].label.slice(1)}"`);
    }
  }
  return out.join(' ');
}

/**
 * JSON-LD for the home page: Organization + SoftwareApplication (with the
 * prices the page shows, in USD, the default currency) + FAQPage built from
 * the FAQ above. Returned as a string that is safe inside <script>.
 */
function jsonLd() {
  const usd = pricing.table('USD');
  const offers = [
    {
      '@type': 'Offer',
      name: 'Free',
      price: '0',
      priceCurrency: 'USD',
      description: '1 video: page views, plays, play rate, unique viewers, domains, player settings and timed CTA buttons. Free forever, no credit card required.',
    },
    ...PLANS.map((p) => ({
      '@type': 'Offer',
      name: p.name,
      price: String(usd.plans[p.key].monthly.amount),
      priceCurrency: 'USD',
      description: p.desc,
      priceSpecification: [
        { '@type': 'UnitPriceSpecification', price: String(usd.plans[p.key].monthly.amount), priceCurrency: 'USD', billingDuration: 'P1M', unitText: 'month' },
        { '@type': 'UnitPriceSpecification', price: String(usd.plans[p.key].yearly.amount),  priceCurrency: 'USD', billingDuration: 'P1Y', unitText: 'year' },
      ],
    })),
  ];

  const graph = [
    {
      '@type': 'Organization',
      '@id': `${SITE}/#organization`,
      name: 'VidaPulse',
      url: SITE,
      email: 'support@vidapulse.io',
      description: 'VidaPulse provides sales-video analytics for B2B SaaS teams, lead-gen and performance agencies, and high-ticket service firms that run paid traffic to a VSL, demo, or application video. It measures engagement on the video you already have, without re-hosting.',
      contactPoint: { '@type': 'ContactPoint', email: 'support@vidapulse.io', contactType: 'customer support' },
    },
    {
      '@type': 'SoftwareApplication',
      '@id': `${SITE}/#software`,
      name: 'VidaPulse',
      description: DEFINITION + ' Paste the link to the video you already have (YouTube, Vimeo, Dropbox, Amazon S3, Azure Blob, or a direct MP4/HLS URL), put the embed on your page, and VidaPulse shows the play rate, how many viewers are still watching at every point, and where they drop off. No re-hosting, priced per account rather than per seat.',
      url: SITE,
      applicationCategory: 'BusinessApplication',
      applicationSubCategory: 'Video Analytics',
      operatingSystem: 'Web',
      installUrl: `${APP}/register`,
      featureList: [
        'Retention curve with the peak drop-off marked',
        'Automatic insights',
        'Alerts in the app and as browser notifications',
        'Play rate, watch time, completion rate and re-watches',
        'Unique viewers and per-viewer watch timelines',
        'UTM and traffic-source attribution',
        'Watch funnel and CTA click tracking',
        'Timed CTA buttons on the video',
        'Player settings: autoplay, resume playback, speed, controls',
        'Meta Pixel, Meta Conversions API and webhooks',
        'CSV reports',
        'Works with YouTube, Vimeo, Dropbox, Amazon S3, Azure Blob, MP4 and HLS',
        'No re-hosting of your video',
        'One flat price per account, not per seat',
      ],
      offers,
      publisher: { '@id': `${SITE}/#organization` },
    },
    {
      '@type': 'FAQPage',
      '@id': `${SITE}/#faq`,
      mainEntity: FAQ.map((f) => ({
        '@type': 'Question',
        name: f.q,
        acceptedAnswer: { '@type': 'Answer', text: f.a },
      })),
    },
  ];

  return JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }).replace(/</g, '\\u003c');
}

module.exports = { SITE, APP, SEO, DEFINITION, FAQ, PLANS, allPrices, priceAttrs, jsonLd };
