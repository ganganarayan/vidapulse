'use strict';

/**
 * keySwitch: how a saved key is disabled.
 *
 * A disabled key stays in its column behind an "off:" mark, so it can be enabled again.
 * Whatever USES a key reads it through live(), which gives null for a disabled one: it
 * then counts as not set. Whatever SHOWS a key to its owner uses plain().
 * The mark alone means the key was deleted (platformSettings.js keeps it for that).
 */

const OFF = 'off:';

const isOff     = (v) => typeof v === 'string' && v.startsWith(OFF);
const live      = (v) => (v && !isOff(v) ? v : null);
const plain     = (v) => (isOff(v) ? v.slice(OFF.length) : (v || '')) || null;
const switchOff = (v) => (isOff(v) ? v : OFF + v);

/** The column value after one step. Throws a readable error (status 400). */
function apply(stored, step) {
  const value = plain(stored);
  if (!value) throw Object.assign(new Error('No key is saved here.'), { status: 400 });
  if (step === 'disable') return switchOff(value);
  if (step === 'enable')  return value;
  if (step === 'delete')  return null;
  throw Object.assign(new Error('Unknown step.'), { status: 400 });
}

/** A form that sends back the value it was shown must not switch a disabled key on. */
const keepMark = (stored, incoming) => (isOff(stored) && plain(stored) === incoming ? stored : incoming);

module.exports = { OFF, isOff, live, plain, switchOff, apply, keepMark };
