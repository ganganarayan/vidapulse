'use strict';

/**
 * mailer: email sent by VidaPulse itself, over the SMTP login saved in
 * Settings (Super admin: email). Any provider works: SMTP_USER is the login,
 * SMTP_FROM is the sender, and the two can differ.
 *
 * Used for password reset links. When it is not set up, the caller falls back
 * to the password-reset webhook.
 */

const nodemailer = require('nodemailer');
const env        = require('../config/env');

const FROM_RE = /^(?:[^<>\r\n]*<[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>|[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)$/;
const ADDR_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/** What is still missing or wrong, in words for the admin; '' when ready. */
function problem() {
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) return 'Save the SMTP host, username and password first.';
  const port = Number(env.SMTP_PORT || 465);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'The SMTP port should be a number, usually 465 or 587.';
  if (!FROM_RE.test(String(env.SMTP_FROM || env.SMTP_USER).trim())) return 'Save a From address, for example VidaPulse <support@yourdomain.com>.';
  return '';
}

const isReady = () => !problem();

/** Sends one email. Throws with the provider's reason when it fails. */
async function sendMail({ to, subject, html, text }) {
  const why = problem();
  if (why) throw new Error(why);
  const port = Number(env.SMTP_PORT || 465);
  const transport = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port,
    secure    : port === 465,
    requireTLS: port !== 465,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    connectionTimeout: 12_000,
    greetingTimeout  : 12_000,
    socketTimeout    : 20_000,
  });
  await transport.sendMail({ from: String(env.SMTP_FROM || env.SMTP_USER).trim(), to, subject, html, text });
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function passwordResetMail(user, resetUrl) {
  const hi = `Hello ${String(user.name || '').trim().split(/\s+/)[0] || 'there'},`;
  const line = 'We got a request to reset your VidaPulse password. The link works once and expires in 1 hour.';
  const foot = "If you didn't ask for this, ignore this email. Your password stays the same.";
  return {
    to: user.email,
    subject: 'Reset your VidaPulse password',
    text: `${hi}\n\n${line}\n\nChoose a new password: ${resetUrl}\n\n${foot}`,
    html: `<div style="font-family:system-ui,sans-serif;max-width:520px;margin:auto;padding:24px;color:#222">
<h2 style="margin:0 0 16px">Reset your VidaPulse password</h2>
<p>${esc(hi)}</p><p style="line-height:1.5">${esc(line)}</p>
<p style="margin:24px 0"><a href="${esc(resetUrl)}" style="background:#b45309;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:600">Choose a new password</a></p>
<p style="color:#666;font-size:13px">${esc(foot)}</p></div>`,
  };
}

module.exports = { isReady, problem, sendMail, passwordResetMail, ADDR_RE };
