/**
 * What each plan includes, as shown on the upgrade page and in every upgrade
 * pop-up. One list, so they cannot disagree. Keep it in step with
 * backend/src/middleware/planGate.js and with the landing page.
 */
export const PLAN_FEATURES = {
  free: [
    '1 video',
    'Page views, plays, play rate and unique viewers',
    'Domains where your video is shown',
    'Player settings: autoplay, resume, speed, controls',
    'Up to 3 timed CTA buttons per video',
  ],
  starter: [
    'Up to 10 videos',
    'Everything in Free',
    'Retention curve with the peak drop-off marked',
    'Watch time, completion rate and re-watches',
    'Location, device and browser',
    'Mobile vs desktop story',
    'Email support',
  ],
  pro: [
    'Up to 20 videos',
    'Everything in Starter',
    'Automatic insights and all viewer stories',
    'Watch timeline for each viewer',
    'Visits by campaign, ad set, ad and referrer',
    'Watch funnel, events log and CTA click tracking',
    'Meta Pixel, Conversions API and webhooks',
    'Alerts in the app and in your browser',
    'CSV reports',
    'Priority support',
  ],
  scale: [
    'Everything in Growth',
    'More than 20 videos',
    'Team logins, API and white-label, built on request',
  ],
};
