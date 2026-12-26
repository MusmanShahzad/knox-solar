import test from 'node:test';
import assert from 'node:assert/strict';
import { clock, moment } from './voice.js';
import { composePlan } from './plan.js';
import { clearDay, n, series, settings } from './helpers.test-util.js';
import { simulate, trimToAvoidGrid } from './planner.js';

const fc = [...clearDay('2026-12-25'), ...clearDay('2026-12-26'), ...clearDay('2026-12-27')];
const base = { yesterday: [], dayBefore: [], live: null, forecast: fc, location: null, weatherError: null };

test('clock times read the way people say them', () => {
  assert.deepEqual(['00:00', '12:00', '09:00', '22:05', '00:30'].map(clock), ['midnight', 'noon', '9 am', '10:05 pm', '12:30 am']);
  const now = n('2026-12-25 15:00:00'); // a Friday
  assert.equal(moment('2026-12-25 16:00', now), '4 pm');
  assert.equal(moment('2026-12-25 22:00', now), '10 pm tonight');
  assert.equal(moment('2026-12-26 02:00', now), '2 am tonight');
  assert.equal(moment('2026-12-26 11:00', now), '11 am tomorrow');
  assert.equal(moment('2026-12-27 11:00', now), '11 am Sunday');
});

test('headline: battery run-out time with a cut that really works', () => {
  const s = settings();
  const today = series('2026-12-25', 0, 18, (h) => [h >= 8 && h < 17 ? 2500 : 0, 500, 80, true]);
  const now = n('2026-12-25 18:00:00');
  const p = composePlan({ ...base, settings: s, now, today });
  assert.match(p.hero.title, /^Battery lasts until .* tonight$/);
  const cut = Number(/about (\d+) W less/.exec(p.hero.body)?.[1]);
  assert.ok(cut > 0, p.hero.body);
  // Living with that cut must actually avoid WAPDA in the same model.
  const sim = simulate(now, 80, fc, new Array(24).fill(500 - cut), p.calibration, s, 14);
  assert.ok(sim.every((h) => h.gridW < 50), `cut ${cut} W was not enough`);
});

test('trim is null when there is nothing to avoid or no cut can avoid it', () => {
  const s = settings(), now = n('2026-12-25 18:00:00');
  const light = new Array(24).fill(100);
  assert.equal(trimToAvoidGrid(now, 100, fc, light, 1, s, simulate(now, 100, fc, light, 1, s, 36)), null);
  const heavy = new Array(24).fill(900);
  assert.equal(trimToAvoidGrid(now, 21, fc, heavy, 1, s, simulate(now, 21, fc, heavy, 1, s, 36)), null, 'battery already empty');
});

test('headline: on WAPDA follows the stretch back over midnight and gives the reason', () => {
  const p = composePlan({ ...base, settings: settings(), now: n('2026-12-25 03:00:00'),
    today: series('2026-12-25', 0, 3, () => [0, 400, 20, false]), yesterday: series('2026-12-24', 0, 24, (h) => [0, 400, h >= 22 ? 20 : 60, h < 22]) });
  assert.equal(p.hero.state, 'wapda');
  assert.equal(p.hero.title, 'On WAPDA since yesterday, 10 pm');
  assert.match(p.hero.body, /down to 20%\. The sun should take over around/);
  assert.ok(p.actions.some((a) => a.title === 'WAPDA carries the house' && a.when.startsWith('Until')));
  assert.ok(!p.actions.some((a) => a.title === 'WAPDA takes over' && a.when.includes('3 am to')), 'not "takes over" when already on it');
});

test('headline: stale data, no data, and nothing to worry about', () => {
  const day = series('2026-12-25', 0, 10, () => [0, 300, 70, true]);
  assert.equal(composePlan({ ...base, settings: settings(), now: n('2026-12-25 12:00:00'), today: day }).hero.title, 'No reading since 9:55 am');
  assert.equal(composePlan({ ...base, settings: settings(), now: n('2026-12-25 12:00:00'), today: [] }).hero.state, 'waiting');
  const calm = composePlan({ ...base, settings: settings({ batteryKwh: 20 }), now: n('2026-12-25 15:00:00'), today: series('2026-12-25', 0, 15, (h) => [h >= 8 ? 2500 : 0, 150, 100, true]) });
  assert.equal(calm.hero.title, 'No WAPDA needed');
});

test('seven days of detail with hourly battery level and plain reasons', () => {
  const p = composePlan({ ...base, settings: settings({ tariffPerKwh: 50 }), now: n('2026-12-25 15:00:00'), today: series('2026-12-25', 0, 15, (h) => [0, 500, h < 6 ? 15 : 60, h >= 6]), older: [[], [], [], []] });
  assert.equal(p.days.length, 7);
  const d = p.days[6];
  assert.equal(d.date, '2026-12-25');
  assert.equal(d.hours[3].battPct, 15);
  assert.equal(d.hours[20].battPct, null);
  assert.equal(d.wapda[0].why, 'The battery was down to its reserve');
});
