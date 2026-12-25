'use strict';

/** Tests for services/subscriptionOwner.js (no network, no database). */
const { test } = require('node:test');
const assert   = require('node:assert/strict');
const { isOwnSubscription } = require('../src/services/subscriptionOwner');

function deps({ subs = [], plans = [], planNotes = {} } = {}) {
  return {
    query: async (sql, [id]) => ({ rows: (/FROM users/.test(sql) ? subs : plans).includes(id) ? [{}] : [] }),
    fetchPlan: async (id) => ({ id, notes: planNotes[id] || [] }),
  };
}

test('a subscription this app created is its own', async () => {
  assert.equal(await isOwnSubscription({ id: 's', plan_id: 'p', notes: { user_id: 'u1', plan: 'pro' } }, deps()), true);
});

test('other apps on the same Razorpay account are not', async () => {
  for (const notes of [
    { plan: 'studio', bill: 'monthly', email: 'a@example.test' }, // Content360
    { tenant_id: '7', email: 'a@example.test' },                  // Video Router
    { tenantId: 't', plan: 'pro', term: 'monthly' },              // Assess360
    [],                                                           // Razorpay sends [] for no notes
  ]) {
    assert.equal(await isOwnSubscription({ id: 's', plan_id: 'p', notes }, deps()), false);
  }
  assert.equal(await isOwnSubscription(undefined, deps()), false);
});

test('without notes, a stored subscription or a known plan is its own', async () => {
  assert.equal(await isOwnSubscription({ id: 's', notes: [] }, deps({ subs: ['s'] })), true);
  assert.equal(await isOwnSubscription({ id: 's', plan_id: 'p' }, deps({ plans: ['p'] })), true);
  assert.equal(await isOwnSubscription({ id: 's', plan_id: 'p' }, deps({ planNotes: { p: { vidapulse_plan: 'pro' } } })), true);
});

test('a failed lookup throws, so the event is sent again', async () => {
  const d = { ...deps(), fetchPlan: async () => { throw new Error('down'); } };
  await assert.rejects(isOwnSubscription({ id: 's', plan_id: 'p' }, d), /down/);
});
