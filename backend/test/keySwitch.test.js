'use strict';

/** Disable, enable and delete on saved keys (no network, stubbed database). */
process.env.APP_URL      = process.env.APP_URL      || 'https://app.example.test';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://stub:stub@127.0.0.1:1/stub';
process.env.LOG_LEVEL    = 'error';
process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec-example';
process.env.JWT_SECRET   = 'jwt-example';

const { test } = require('node:test');
const assert   = require('node:assert/strict');
const { pool } = require('../src/config/database');
const env      = require('../src/config/env');
const keys     = require('../src/services/keySwitch');
const platform = require('../src/services/platformSettings');

const table = new Map();
pool.query = async (sql, args = []) => {
  if (/^\s*SELECT key, value/.test(sql)) return { rows: [...table].map(([key, value]) => ({ key, value })) };
  if (/DO NOTHING/.test(sql) && table.has(args[0])) return { rows: [] };
  table.set(args[0], args[1]);
  return { rows: [] };
};

test('a disabled key counts as not set but can still be shown and enabled', () => {
  const off = keys.apply('abc', 'disable');
  assert.equal(keys.live(off), null);
  assert.equal(keys.plain(off), 'abc');
  assert.equal(keys.apply(off, 'enable'), 'abc');
  assert.equal(keys.apply(off, 'delete'), null);
  assert.throws(() => keys.apply(null, 'enable'), /No key is saved/);
});

test('saving the form unchanged keeps a key disabled; a new value makes it active', () => {
  assert.equal(keys.keepMark('off:abc', 'abc'), 'off:abc');
  assert.equal(keys.keepMark('off:abc', 'new'), 'new');
  assert.equal(keys.keepMark('abc', 'abc'), 'abc');
  assert.equal(keys.keepMark(null, null), null);
});

test('platform keys: disable, enable, delete, and no return from the env var after a restart', async () => {
  const K = 'RAZORPAY_WEBHOOK_SECRET';
  await platform.load();
  assert.equal(env[K], 'whsec-example');

  const disabled = await platform.step(K, 'disable');
  assert.deepEqual([env[K], disabled.off, disabled.value, platform.isOff(K)], [null, true, 'whsec-example', true]);
  await platform.step(K, 'enable');
  assert.equal(env[K], 'whsec-example');

  const gone = await platform.step(K, 'delete');
  assert.deepEqual([env[K], gone.source, gone.value, gone.off], [null, 'none', '', false]);
  await platform.load();
  assert.equal(env[K], null);
  assert.equal(platform.isOff(K), true);

  await platform.set(K, 'fresh');
  assert.equal(env[K], 'fresh');
});

test('the sign-in secret cannot be switched off', async () => {
  await assert.rejects(platform.step('JWT_SECRET', 'disable'), /nobody could sign in/);
  await assert.rejects(platform.step('RAZORPAY_KEY_ID', 'delete'), /Unknown key/);
});
