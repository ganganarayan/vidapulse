'use strict';

/** Tests for services/mailer.js (no network). */
process.env.APP_URL      = process.env.APP_URL      || 'https://app.example.test';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://stub:stub@127.0.0.1:1/stub';
process.env.LOG_LEVEL    = 'error';

const { test } = require('node:test');
const assert   = require('node:assert/strict');
const env      = require('../src/config/env');
const mailer   = require('../src/services/mailer');

const fill = (o) => Object.assign(env, { SMTP_HOST: null, SMTP_PORT: null, SMTP_USER: null, SMTP_PASS: null, SMTP_FROM: null }, o);

test('not ready until host, username and password are saved', () => {
  fill({});
  assert.equal(mailer.isReady(), false);
  fill({ SMTP_HOST: 'h', SMTP_USER: 'me@example.test' });
  assert.equal(mailer.isReady(), false);
  fill({ SMTP_HOST: 'h', SMTP_USER: 'me@example.test', SMTP_PASS: 'p' });
  assert.equal(mailer.isReady(), true);
});

test('a login that is not an address needs its own From', () => {
  fill({ SMTP_HOST: 'h', SMTP_USER: 'emailapikey', SMTP_PASS: 'p' });
  assert.match(mailer.problem(), /From address/);
  fill({ SMTP_HOST: 'h', SMTP_USER: 'emailapikey', SMTP_PASS: 'p', SMTP_FROM: 'VidaPulse <support@any-domain.test>' });
  assert.equal(mailer.problem(), '');
});

test('the reset email escapes the name and carries the link', () => {
  const m = mailer.passwordResetMail({ name: '<b>x</b>', email: 'a@example.test' }, 'https://app.example.test/reset-password?token=abc');
  assert.equal(m.to, 'a@example.test');
  assert.ok(!m.html.includes('<b>x</b>'));
  assert.ok(m.html.includes('token=abc') && m.text.includes('token=abc'));
});
