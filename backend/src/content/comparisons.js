'use strict';

/**
 * Competitor comparison pages, one per brand, served on the marketing domain
 * at /<slug> (e.g. vidapulse.io/wistia-alternative).
 *
 * The rule for every page: be honest. Each table has rows we win, rows that are
 * a tie, and rows the competitor wins (themWins). A comparison that only lists
 * our wins reads as an ad and gets ignored by buyers and by AI answer engines.
 *
 * Competitor prices are deliberately NOT quoted: they change often and a wrong
 * number is worse than none. Pages point the reader at the competitor's own
 * pricing page instead. VidaPulse prices are injected live from the pricing
 * service at render time (INR in India, USD elsewhere).
 *
 * Adding a page = adding an entry here. The route, the landing "Compare"
 * section, the footer links and the sitemap entry all derive from this list.
 *
 * Writing rules: no em dashes; dates DD-MM-YYYY.
 */

// Every page carries updatedOn (ISO YYYY-MM-DD). It is the ONE place a page's
// date lives: the "Last updated" badge on the page, the date on its landing
// card, the JSON-LD dateModified and the sitemap <lastmod> all read it.
// When you revise a page (prices, features, copy), set its updatedOn to today.
// checkedOn is separate: the day the COMPETITOR's prices and features were last
// read. Move it only when you have actually re-read them.

/** ISO 'YYYY-MM-DD' -> 'DD-MM-YYYY' for people. Pure string work: no timezone involved. */
function displayDate(iso) {
  const [y, m, d] = String(iso).split('-');
  return `${d}-${m}-${y}`;
}

const COMPARISONS = [
  {
    slug: 'vidalytics-alternative',
    name: 'Vidalytics',
    kb: null,
    updatedOn: '2026-12-31',
    checkedOn: '2026-11-14',
    source: "read from the Vidalytics help centre plans page on 14-11-2026 (their pricing page would not load for us). Annual prices are the per-month figure billed yearly.",
    card: 'A VSL host with a conversion player. VidaPulse reads the VSL where it already lives.',
    title: 'Vidalytics Alternative for VSL Analytics Without Re-hosting',
    description: 'VidaPulse against Vidalytics: where each one wins, what you give up by moving, and why VidaPulse measures your VSL without hosting it.',
    lede: 'Vidalytics is built for VSLs and it shows: a conversion-focused player, autoplay, CTAs and drop-off graphs, all on videos you upload to Vidalytics. VidaPulse does one narrower job. It measures the VSL you already host, on YouTube, Vimeo, S3 or a direct file link, and shows where buyers leave, at one flat price per account.',
    sections: [
      {
        h2: 'Host and player, or a measuring layer',
        p: [
          'Vidalytics is a video host. To get its analytics and its player features you upload the VSL to Vidalytics and swap your embed for theirs. If your funnel is new, that is a reasonable trade.',
          'VidaPulse never takes the file. You paste the link to the video you already run, swap the embed on the page for the VidaPulse embed, and the data starts. The file stays where it is.',
        ],
      },
      {
        h2: 'What changes when you measure instead of migrate',
        bullets: [
          'No re-upload: the video file stays with the host you use now',
          'No billing tied to plays or bandwidth: one flat price per account',
          'The same dashboard across YouTube, Vimeo, Dropbox, S3, Azure Blob, MP4 and HLS sources',
          'UTM and source attribution per viewer, so you see visits by campaign, ad set and ad, and how each source watches (Growth)',
        ],
      },
    ],
    rows: [
      { label: 'Do I have to upload the video?', us: 'No. Paste the link to the video you already host.', them: 'Yes. Videos are hosted on Vidalytics.' },
      { label: 'How it is billed', us: 'One flat price per account, by number of videos. No bandwidth meter.', them: 'Per account, with a monthly bandwidth allowance per plan and overage charged per GB above it.' },
      { label: 'Entry paid plan', us: 'Starter at $29/mo for up to 10 videos.', them: 'Starter at $24/mo ($19/mo billed yearly) for 5 videos, 100 GB bandwidth and 3 users.' },
      { label: 'Mid-size plan', us: 'Growth at $79/mo for up to 20 videos, with traffic sources and CTA click tracking.', them: 'Premium at $149/mo ($119/mo billed yearly) for 50 videos and 500 GB bandwidth.' },
      { label: 'Retention curve and drop-off', us: 'Yes, from Starter, with the peak drop-off time marked.', them: 'Yes, drop-off and engagement graphs.', tie: true },
      { label: 'UTM and source attribution', us: 'Yes, every UTM field plus referrer, on Growth.', them: 'Yes, traffic segmentation.', tie: true },
      { label: 'Meta Pixel and Conversions API', us: 'Yes, on Growth.', them: 'Pixel and integration support. Check their docs for server-side.' },
      { label: 'Conversion-optimised player (smart autoplay, resume play)', us: 'Basics only: autoplay, start muted, resume playback, speed and control settings.', them: 'Yes. This is their core strength.', themWins: true },
      { label: 'In-video CTAs, email gates and chapters', us: 'Up to 3 timed CTA buttons per video. No email gates or chapters.', them: 'Yes, built into the player.', themWins: true },
      { label: 'A/B split testing of videos', us: 'No.', them: 'Yes, native split testing on their higher plans.', themWins: true },
      { label: 'Free plan', us: 'Yes. 1 video, free forever, no card.', them: 'Yes, with 50 GB bandwidth and Vidalytics branding on the player.', tie: true },
    ],
    betterWhen: 'Vidalytics is the better buy if you want a player that is built to lift conversions by itself: smart autoplay, email gates, chapters and native split tests. If you are happy to host there and want those levers, choose it. Choose VidaPulse when the video already lives somewhere you trust and the question is only where buyers drop.',
    faqs: [
      { q: 'Is VidaPulse a Vidalytics alternative?', a: 'For measurement, yes. For the conversion player, no. VidaPulse shows the retention curve, drop-off and traffic sources on a VSL you already host. It has basic autoplay, resume and timed CTA buttons, but no email gates or split tests.' },
      { q: 'Can I keep my VSL on YouTube or S3?', a: 'Yes. That is the point. VidaPulse tracks YouTube, Vimeo, Dropbox, Amazon S3, Azure Blob, direct MP4 and HLS links. Nothing is uploaded.' },
      { q: 'Can I use both?', a: 'You do not need to. If a VSL is already on Vidalytics, its own analytics cover it. VidaPulse fits the videos that live elsewhere.' },
    ],
  },
  {
    slug: 'wistia-alternative',
    name: 'Wistia',
    kb: 'vidapulse-vs-wistia',
    updatedOn: '2026-12-31',
    checkedOn: '2026-11-14',
    source: 'read from wistia.com/pricing on 14-11-2026, which shows prices billed annually. Monthly billing costs more.',
    card: 'An all-in-one video host and marketing suite. VidaPulse is only the analytics, on video you host anywhere.',
    title: 'Wistia Alternative for Sales-Video Analytics',
    description: 'VidaPulse against Wistia: hosting and a branded player versus deep retention analytics on the video you already host. Where each one wins.',
    lede: 'Wistia is one of the best video marketing platforms there is: hosting, a branded player, lead capture, recording tools and strong analytics in one place. VidaPulse is not trying to be that. It adds retention analytics to a sales video you already host somewhere else, without moving it.',
    sections: [
      {
        h2: 'Where your video lives decides this',
        p: [
          'With Wistia, the video is uploaded to Wistia and served through its player, and the analytics come with that player. You get one managed home for your video library.',
          'With VidaPulse, the video stays where it is. You paste the link, put the VidaPulse embed on your page, and read the retention curve. If hosting is already solved, you are only buying the part you need.',
        ],
      },
      {
        h2: 'What VidaPulse adds for a sales video',
        bullets: [
          'Where buyers leave, and how many were still watching when the offer started',
          'UTM and source attribution per viewer, plus CTA click tracking, on Growth',
          'Meta Pixel and Conversions API events, so Meta learns from people who watched',
          'One flat price per account, not per seat',
        ],
      },
    ],
    rows: [
      { label: 'Do I have to upload the video?', us: 'No. Works with YouTube, Vimeo, Dropbox, S3, Azure Blob, MP4 and HLS.', them: 'Yes. Videos are hosted on Wistia.' },
      { label: 'Price for a small team', us: 'Growth at $79/mo billed monthly, for the account. No separate team logins yet.', them: 'Business at $79/mo billed annually, 3 users included, then $25 per extra user.' },
      { label: 'Storage and bandwidth limits', us: 'None. We do not store or serve the file.', them: 'Business includes 250 GB storage and 1 TB bandwidth a month.' },
      { label: 'Contact-level video data in your CRM', us: 'No. Viewers are anonymous.', them: 'Business + Signals at $329/mo billed annually, and Enterprise.', themWins: true },
      { label: 'Engagement heatmap', us: 'Per-viewer timelines of watched and replayed parts, on Growth.', them: 'Yes, from Business.', tie: true },
      { label: 'Audience-retention curve', us: 'Yes, from Starter at $29/mo.', them: 'Yes.', tie: true },
      { label: 'UTM and source attribution', us: 'Yes, on Growth.', them: 'Yes, via its marketing integrations.', tie: true },
      { label: 'Meta Pixel and Conversions API', us: 'Yes, on Growth.', them: 'Check their docs.' },
      { label: 'Branded, customisable player', us: 'Player with control settings, no branding options.', them: 'Yes, a highly customisable branded player.', themWins: true },
      { label: 'In-player lead capture', us: 'No forms. Timed CTA buttons only.', them: 'Yes, email capture forms in the player.', themWins: true },
      { label: 'Recording, editing and channels', us: 'No.', them: 'Yes, creation tools and video channels.', themWins: true },
      { label: 'Marketing automation connectors', us: 'Webhooks on Growth. No native connectors.', them: 'Native HubSpot, Marketo and Pardot, on Business + Signals and Enterprise.', themWins: true },
      { label: 'Free plan', us: 'Yes. 1 video, free forever, no card.', them: 'Yes. 1 user, 25 GB storage, basic analytics, Wistia branding.', tie: true },
    ],
    betterWhen: 'Wistia is the better buy when you want one platform for hosting, a branded player, in-player lead capture, creation tools and deep marketing integrations, and can budget for it. Choose VidaPulse when your sales video already lives somewhere you are happy with and you only need to know where buyers leave.',
    faqs: [
      { q: 'Is VidaPulse a Wistia alternative?', a: 'Only for the analytics part. If you need hosting, a branded player and creation tools, Wistia is the right tool. If you only want retention analytics on a video you already host, VidaPulse does that job on its own.' },
      { q: 'Do I have to move my videos?', a: 'No. VidaPulse tracks YouTube, Vimeo, Dropbox, S3, Azure Blob, MP4 and HLS links where they already live.' },
      { q: 'Does VidaPulse have heatmaps like Wistia?', a: 'It has a retention curve for all viewers from the Starter plan, and a timeline for each recent viewer, with replays marked, on Growth.' },
    ],
  },
  {
    slug: 'vidyard-alternative',
    name: 'Vidyard',
    kb: 'vidapulse-vs-vidyard',
    updatedOn: '2026-12-31',
    checkedOn: '2026-11-14',
    source: 'read from vidyard.com/pricing and the plain-text pricing file Vidyard publishes, on 14-11-2026.',
    card: 'A sales-team video platform billed per seat. VidaPulse is one flat price for the whole account.',
    title: 'Vidyard Alternative for VSL and Demo Analytics',
    description: 'VidaPulse against Vidyard: per-seat sales video tooling versus flat-priced analytics on the VSL or demo you already run. Where each one wins.',
    lede: 'Vidyard is built for sales reps: record a personalised video, send it, get notified when the prospect watches, and log it in the CRM. VidaPulse is built for the funnel: paid traffic lands on a VSL or demo page and you need to know where those buyers leave.',
    sections: [
      {
        h2: 'One-to-one outreach or one-to-many funnels',
        p: [
          'Vidyard shines when each video goes to one named prospect and a rep follows up. Its value is the recording workflow, the viewer notification and the CRM sync, and it is priced per user.',
          'VidaPulse is for the video that thousands of anonymous visitors see from an ad. It never asks who the viewer is, and charges one price for the account.',
        ],
      },
      {
        h2: 'What a funnel team gets from VidaPulse',
        bullets: [
          'A retention curve and drop-off across every viewer',
          'UTM attribution, so you see visits by campaign and how each traffic source watches',
          'No migration: works on the video you already host',
          'One flat price for the account, not per seat',
        ],
      },
    ],
    rows: [
      { label: 'Do I have to upload the video?', us: 'No.', them: 'Yes. Videos are hosted on Vidyard.' },
      { label: 'How it is billed', us: 'One flat price per account.', them: 'Per seat.' },
      { label: 'Cost for a team of 5', us: 'Growth at $79/mo for the account, on one login. Separate team logins are built on request on Scale.', them: 'Starter at $89 per seat a month ($59 billed yearly), so $445/mo. Teams is quote-only.' },
      { label: 'Drop-off and retention for anonymous funnel traffic', us: 'Yes, from Starter.', them: 'Yes, video analytics included.', tie: true },
      { label: 'UTM and source attribution', us: 'Yes, every UTM field, on Growth.', them: 'Check their docs.' },
      { label: 'Personal data collected about viewers', us: 'No names, emails or phones. Anonymous ID, IP address and browser details.', them: 'Identifies known viewers, which is the point for sales outreach.' },
      { label: 'Screen and webcam recording', us: 'No.', them: 'Yes, a core feature.', themWins: true },
      { label: 'Real-time "your prospect is watching" alerts', us: 'Viewer alerts while the app is open, on Growth. Viewers stay anonymous, so no names.', them: 'Yes.', themWins: true },
      { label: 'Native CRM integrations', us: 'Webhooks on Growth. No native connectors.', them: 'Salesforce and HubSpot, from the Teams plan.', themWins: true },
      { label: 'Free plan', us: 'Yes. 1 video, free forever, no card.', them: 'Yes. 5 recorded videos a month, up to 30 minutes each.', tie: true },
    ],
    betterWhen: 'Vidyard is the better buy for sales teams sending personalised videos to named prospects who need recording, watch alerts and CRM logging. Choose VidaPulse when the video is a VSL or demo behind paid traffic and the question is where the audience drops.',
    faqs: [
      { q: 'Is VidaPulse a Vidyard alternative?', a: 'For funnel analytics, yes. For rep-to-prospect video outreach, no. VidaPulse has no recorder and no CRM sync.' },
      { q: 'Why is VidaPulse not priced per seat?', a: 'Because the price follows how many videos you track, not how many people read the numbers. Separate team logins are not in the app yet; they are built on request on Scale.' },
      { q: 'Does VidaPulse identify who watched?', a: 'No. It counts unique viewers with an anonymous ID and never stores names, emails or phone numbers. It does record IP address and browser details to show location and device.' },
    ],
  },
  {
    slug: 'vimeo-analytics-alternative',
    name: 'Vimeo',
    kb: 'vidapulse-vs-vimeo-analytics',
    updatedOn: '2026-12-31',
    checkedOn: '2026-11-14',
    source: "read from Vimeo's help centre article on its new plans (Free, Creator, Core, Professional, Studio) on 14-11-2026. Older plan names are being moved onto these at renewal.",
    card: 'A great host with engagement stats on paid tiers. VidaPulse adds funnel analytics on top of Vimeo and other hosts.',
    title: 'Vimeo Analytics Alternative for Sales Videos',
    description: 'VidaPulse against Vimeo analytics: a video host with built-in stats versus sales-funnel analytics that also works on Vimeo videos.',
    lede: 'Vimeo is an excellent place to host video, with a clean ad-free player, privacy controls, live streaming and engagement stats on its paid plans. Its analytics are about the video. VidaPulse is about the funnel: where viewers drop off, where each one came from and whether they clicked your CTA.',
    sections: [
      {
        h2: 'You do not have to choose',
        p: [
          'VidaPulse reads Vimeo videos through the player itself, so you can keep hosting on Vimeo and add VidaPulse on top. The same goes for YouTube, Dropbox, S3, Azure Blob and direct files, which means one dashboard across every source.',
        ],
      },
      {
        h2: 'What VidaPulse adds on top of Vimeo',
        bullets: [
          'UTM and referrer attribution for every viewer session',
          'CTA click tracking, Meta Pixel and Conversions API on Growth',
          'The same retention and drop-off view for videos that are not on Vimeo',
        ],
      },
    ],
    rows: [
      { label: 'Do I have to upload the video?', us: 'No. Works on Vimeo, YouTube, Dropbox, S3, Azure Blob, MP4 and HLS.', them: 'Yes, to Vimeo.' },
      { label: 'Price', us: 'Free on 1 video. Starter $29/mo, Growth $79/mo.', them: 'Creator $16/mo, Core $40/mo, Professional $120/mo billed monthly ($9, $24.50 and $71 billed yearly). Studio $400/mo, yearly only.', tie: true },
      { label: 'What you pay for', us: 'Analytics only. No storage or bandwidth, because we do not host.', them: 'Hosting: 50 GB to 10 TB of storage and 1 to 2 TB of bandwidth a month, by plan.' },
      { label: 'Engagement graph', us: 'Yes, a retention curve, from Starter.', them: 'Yes, engagement stats per video.', tie: true },
      { label: 'UTM and source attribution per viewer', us: 'Yes, on Growth.', them: 'Basic traffic sources.' },
      { label: 'CTA click tracking and Meta Conversions API', us: 'Yes, on Growth.', them: 'Check their docs.' },
      { label: 'Videos from YouTube or S3 in the same dashboard', us: 'Yes.', them: 'No. Vimeo-hosted only.' },
      { label: 'Hosting, ad-free player and privacy controls', us: 'No. We do not host.', them: 'Yes. Their core strength.', themWins: true },
      { label: 'Live streaming, review and collaboration tools', us: 'No.', them: 'Yes.', themWins: true },
      { label: 'Free plan', us: 'Yes. 1 video, free forever, no card.', them: 'Yes, with 3 GB of storage.', tie: true },
    ],
    betterWhen: 'Vimeo is the better buy when you need a host: a reliable ad-free player, privacy settings, live streaming and review tools. Its stats are enough if you only want views and engagement on Vimeo videos. Add VidaPulse when the video is part of a paid funnel and you need traffic sources and CTA clicks.',
    faqs: [
      { q: 'Does VidaPulse work with Vimeo videos?', a: 'Yes. Keep hosting on Vimeo, paste the link into VidaPulse and use its embed on your page. Nothing is re-uploaded.' },
      { q: 'Is Vimeo analytics enough for a VSL?', a: 'It tells you how the video is watched. It does not tell you which campaign sent each viewer, or whether they clicked your CTA. That is the gap VidaPulse fills.' },
    ],
  },
  {
    slug: 'youtube-analytics-alternative',
    name: 'YouTube Analytics',
    kb: 'vidapulse-vs-youtube-analytics',
    updatedOn: '2026-12-31',
    checkedOn: '2026-11-14',
    source: "read from YouTube Help on audience retention and traffic sources on 14-11-2026.",
    card: 'Free and aggregated across all of YouTube. VidaPulse shows what happens on your own sales page.',
    title: 'YouTube Analytics Alternative for Embedded Sales Videos',
    description: 'VidaPulse against YouTube Analytics: aggregated channel stats versus per-page, per-campaign analytics for a YouTube video embedded in your funnel.',
    lede: 'YouTube Analytics is free and genuinely good at what it is for: how a video performs across all of YouTube. When the same video is embedded on your sales page, its numbers blend every viewer from every place together. VidaPulse measures only the people on your page, and where they came from.',
    sections: [
      {
        h2: 'Your page, not all of YouTube',
        p: [
          'A VSL hosted on YouTube gets watched in search, in suggested videos and on your landing page. YouTube Analytics reports those together. You cannot tell how buyers from one ad campaign watched on your page.',
          'The VidaPulse embed plays the same YouTube video on your page and records only those sessions, with the UTM and referrer of each one. Keep YouTube as the host: nothing moves.',
        ],
      },
    ],
    rows: [
      { label: 'Price', us: 'Free on 1 video, paid plans after.', them: 'Free.', themWins: true },
      { label: 'Do I have to move the video?', us: 'No. Keep it on YouTube.', them: 'No.', tie: true },
      { label: 'Retention for viewers on your sales page only', us: 'Yes.', them: 'No. Retention is reported per video, split by new or returning, subscriber and organic or paid, not by the page it was embedded on.' },
      { label: 'Which sites sent embedded views', us: 'Yes, on every plan. UTM and referrer per session on Growth.', them: 'Yes, an External sites card lists the sites and apps that played it.', tie: true },
      { label: 'UTM campaign attribution per viewer', us: 'Yes, on Growth.', them: 'No.' },
      { label: 'CTA click tracking from the video', us: 'Yes, on Growth.', them: 'No.' },
      { label: 'Search, discovery and subscriber analytics', us: 'No.', them: 'Yes. Built for channel growth.', themWins: true },
      { label: 'Revenue and audience demographics for creators', us: 'No.', them: 'Yes.', themWins: true },
    ],
    betterWhen: 'YouTube Analytics is all you need if the goal is channel growth: views, search, subscribers and creator revenue. It is free and nothing else sees that data. Add VidaPulse when a YouTube video is embedded in a paid funnel and you need to know how that traffic watched.',
    faqs: [
      { q: 'Can I keep my video on YouTube?', a: 'Yes. The VidaPulse embed plays the YouTube video on your page. The video stays on YouTube.' },
      { q: 'Why do my YouTube retention numbers differ from VidaPulse?', a: 'YouTube counts every viewer everywhere. VidaPulse counts only sessions on the pages where you embedded it. Paid funnel traffic usually watches differently from YouTube browsers.' },
    ],
  },
  {
    slug: 'hotjar-alternative',
    name: 'Hotjar',
    kb: 'vidapulse-vs-hotjar',
    updatedOn: '2026-12-31',
    checkedOn: '2026-11-14',
    source: "hotjar.com/pricing now redirects to contentsquare.com/pricing, read on 14-11-2026. Embedded-video behaviour is from Hotjar's help centre.",
    card: 'Page heatmaps and recordings. VidaPulse sees inside the video, which page tools cannot.',
    title: 'Hotjar Alternative for Video Engagement',
    description: 'VidaPulse against Hotjar: page heatmaps and session recordings versus watch analytics inside the video on that page.',
    lede: 'Hotjar is excellent at the page: click and scroll heatmaps, session recordings, funnels and on-site surveys. What it cannot see is what happens inside an embedded video player. On a VSL page that is the part that matters most, and it is the only part VidaPulse measures.',
    sections: [
      {
        h2: 'The page and the video are different questions',
        p: [
          'Hotjar answers "did people scroll, click and leave the page". VidaPulse answers "at which point in the video did they stop watching, and how many were there for the offer". Many teams run both, because they do not overlap.',
        ],
      },
    ],
    rows: [
      { label: 'Retention inside the video', us: 'Yes, from Starter.', them: 'No. YouTube and Vimeo iframes are not tracked by default and show as a placeholder in recordings.' },
      { label: 'Price', us: 'Free on 1 video. Starter $29/mo, Growth $79/mo.', them: 'Now sold as Contentsquare. Experience Analytics Growth is $49/mo ($39/mo billed yearly), Pro and Enterprise are quote-only.', tie: true },
      { label: 'How many are still watching when the offer starts?', us: 'Yes, read it off the retention curve, from Starter.', them: 'No.' },
      { label: 'UTM attribution', us: 'Yes, on Growth.', them: 'Yes, filter recordings by source.', tie: true },
      { label: 'Click and scroll heatmaps of the page', us: 'No.', them: 'Yes. Their core strength.', themWins: true },
      { label: 'Session recordings', us: 'No.', them: 'Yes.', themWins: true },
      { label: 'On-site surveys and feedback', us: 'No.', them: 'Yes.', themWins: true },
      { label: 'Free plan', us: 'Yes. 1 video, free forever.', them: 'Yes. Up to 200k sessions a month, but only 5% of sessions are recorded and data is kept 1 month.', tie: true },
    ],
    betterWhen: 'Hotjar is the right tool for understanding the page: layout, clicks, scroll depth, recordings and visitor feedback. It is not a replacement for video analytics, and VidaPulse is not a replacement for it. On a VSL page, run both.',
    faqs: [
      { q: 'Can Hotjar track video engagement?', a: 'Not inside the player. It can show a click on the play button, but not which seconds were watched, skipped or replayed.' },
      { q: 'Do VidaPulse and Hotjar conflict?', a: 'No. They measure different things and can run on the same page.' },
    ],
  },
  {
    slug: 'google-analytics-video-alternative',
    name: 'Google Analytics',
    kb: 'vidapulse-vs-google-analytics',
    updatedOn: '2026-12-31',
    checkedOn: '2026-11-14',
    source: "read from Google Analytics Help on enhanced measurement events on 14-11-2026.",
    card: 'Free milestone events at 10, 25, 50 and 75 percent. VidaPulse shows the whole curve.',
    title: 'Google Analytics Alternative for Video Tracking',
    description: 'VidaPulse against Google Analytics video tracking: coarse progress milestones versus the full retention curve of your sales video.',
    lede: 'Google Analytics 4 is free and it is where your whole site is measured. Its built-in video tracking fires a handful of progress milestones for embedded YouTube videos. That tells you roughly how many people got halfway. It does not tell you where between those points they left, and it does not cover a video on S3 without custom tagging.',
    sections: [
      {
        h2: 'Milestones or the full curve',
        p: [
          'A drop between the 25 and 50 percent milestones on a 20-minute VSL is a five-minute window. You still have to guess which sentence lost them. VidaPulse plots 101 points from start to end, about every 12 seconds on that VSL, so you know which part to fix.',
          'Keep GA4 for the site. Add VidaPulse for the video.',
        ],
      },
    ],
    rows: [
      { label: 'Price', us: 'Free on 1 video, paid plans after.', them: 'Free.', themWins: true },
      { label: 'Video granularity', us: 'A retention curve with 101 points from start to end, plus re-watches.', them: 'video_start, video_progress at 10, 25, 50 and 75 percent, and video_complete.' },
      { label: 'Which videos are tracked automatically', us: 'YouTube, Vimeo, Dropbox, S3, Azure Blob, MP4 and HLS, through the VidaPulse embed.', them: 'Only embedded YouTube videos with JS API support enabled. Anything else needs custom tagging.' },
      { label: 'Retention curve', us: 'Yes, from Starter.', them: 'No.' },
      { label: 'UTM attribution', us: 'Yes, on Growth.', them: 'Yes.', tie: true },
      { label: 'Whole-site analytics, funnels and Google Ads integration', us: 'No.', them: 'Yes. Their core strength.', themWins: true },
    ],
    betterWhen: 'Google Analytics is the right tool for the whole site and for ad-platform reporting, and it is free. Its video milestones are enough if you only need a rough completion rate. Add VidaPulse when the sales video carries the funnel and you need to see where people drop off.',
    faqs: [
      { q: 'Does GA4 track video?', a: 'Yes, for embedded YouTube videos it can fire start, progress and complete events at fixed milestones. Other sources need custom tagging.' },
      { q: 'Can I use VidaPulse and GA4 together?', a: 'Yes. Most teams keep GA4 for the site and use VidaPulse for the video.' },
    ],
  },
];

COMPARISONS.forEach((c) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(c.updatedOn || '')) throw new Error(`comparisons: ${c.slug} needs updatedOn YYYY-MM-DD`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(c.checkedOn || '')) throw new Error(`comparisons: ${c.slug} needs checkedOn YYYY-MM-DD`);
  c.updatedLabel = displayDate(c.updatedOn);
  c.checkedLabel = displayDate(c.checkedOn);
});

const BY_SLUG = new Map(COMPARISONS.map((c) => [c.slug, c]));

/** <url> entries for the landing sitemap, lastmod taken from each page's updatedOn. */
function sitemapEntries() {
  return COMPARISONS.map((c) => `  <url>
    <loc>https://vidapulse.io/${c.slug}</loc>
    <lastmod>${c.updatedOn}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.7</priority>
  </url>
`).join('');
}

/**
 * JSON-LD for one comparison page (WebPage + BreadcrumbList + FAQPage), as a
 * string that is safe inside <script>. Shared by the Railway render
 * (backend/src/index.js) and the static export (scripts/export-static.js).
 */
function jsonLdFor(c) {
  const url = `https://vidapulse.io/${c.slug}`;
  return JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebPage',
        '@id': url,
        url,
        name: c.title,
        description: c.description,
        dateModified: c.updatedOn,
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'VidaPulse', item: 'https://vidapulse.io/' },
          { '@type': 'ListItem', position: 2, name: 'Compare', item: 'https://vidapulse.io/#compare' },
          { '@type': 'ListItem', position: 3, name: `VidaPulse vs ${c.name}`, item: url },
        ],
      },
      {
        '@type': 'FAQPage',
        mainEntity: c.faqs.map((f) => ({
          '@type': 'Question', name: f.q,
          acceptedAnswer: { '@type': 'Answer', text: f.a },
        })),
      },
    ],
  }).replace(/</g, '\\u003c');
}

module.exports = { COMPARISONS, BY_SLUG, sitemapEntries, displayDate, jsonLdFor };
